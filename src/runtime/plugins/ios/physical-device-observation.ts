import { createHash, randomUUID } from 'crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { performance } from 'perf_hooks';
import { AssistantPluginError, toAssistantPluginError } from '../errors';
import type { AssistantPluginActionExecutionInput } from '../types';
import { tryRemoteXpcDaemonScreenshot } from './remote-xpc-hid';
import { bounded, pngDisplayGeometry } from './physical-device-validation';
import {
  appendEvent,
  artifactDir,
  cacheAgeMs,
  INPUT_FOREGROUND_OBSERVATION_TTL_MS,
  isTestHooksActive,
  MAX_EVENTS,
  MAX_SCREENSHOT_BYTES,
  type PhysicalForegroundObservation,
  type PhysicalScreenshotObservation,
  type PhysicalSessionState,
  recordTiming,
  runCoreJson,
  runtimeHooks,
  sanitize,
  timestamp,
  type TimingStages,
  writeState,
} from './physical-device-runtime';

export function recentScreenshotObservation(
  state: PhysicalSessionState,
  observationId: string,
): { observation: PhysicalScreenshotObservation; ageMs: number } {
  const observation = state.lastScreenshot;
  const ageMs = cacheAgeMs(observation?.observedAt);
  if (
    !observation ||
    observation.observationId !== observationId ||
    ageMs === undefined ||
    ageMs > INPUT_FOREGROUND_OBSERVATION_TTL_MS
  ) {
    throw new AssistantPluginError(
      'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED',
      'A fresh matching CoreDevice screenshot observation is required before screen-relative physical input.',
      {
        retryable: true,
        details: {
          deviceIdentifier: state.device.identifier,
          expectedObservationId: observation?.observationId,
          providedObservationId: observationId,
          observationAgeMs: ageMs,
          observationTtlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
          hidMutationDispatched: false,
        },
      },
    );
  }
  return { observation, ageMs };
}

export function requireObservedPhysicalTargetForeground(state: PhysicalSessionState): PhysicalForegroundObservation {
  const confirmation = state.foregroundObservation;
  const screenshot = state.lastScreenshot;
  const screenshotAgeMs = cacheAgeMs(screenshot?.observedAt);
  const confirmationAgeMs = cacheAgeMs(confirmation?.confirmedAt);
  const valid = Boolean(
    confirmation &&
      screenshot &&
      confirmation.bundleId === state.bundleId &&
      confirmation.observationId === screenshot.observationId &&
      confirmation.screenshotObservedAt === screenshot.observedAt &&
      screenshotAgeMs !== undefined &&
      screenshotAgeMs <= INPUT_FOREGROUND_OBSERVATION_TTL_MS &&
      confirmationAgeMs !== undefined &&
      confirmationAgeMs <= INPUT_FOREGROUND_OBSERVATION_TTL_MS,
  );
  if (!valid || !confirmation) {
    throw new AssistantPluginError(
      'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED',
      `A recent screenshot explicitly confirmed by the Controller as ${state.bundleId} foreground is required before HID input.`,
      {
        retryable: true,
        details: {
          bundleId: state.bundleId,
          deviceIdentifier: state.device.identifier,
          screenshotObservationId: screenshot?.observationId,
          screenshotAgeMs,
          confirmationObservationId: confirmation?.observationId,
          confirmationAgeMs,
          observationTtlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
          hidMutationDispatched: false,
        },
      },
    );
  }
  return confirmation;
}

export function resolvePhysicalBatchForegroundObservation(
  state: PhysicalSessionState,
  observationId: string | undefined,
): { foregroundObservation: PhysicalForegroundObservation; source: 'explicit_confirmation'; screenshotAgeMs?: number } {
  // Observation freshness proves only that the screen was captured. It never proves
  // the target app was foreground. Require a separate, model-reviewed confirmation.
  const observed = observationId ? recentScreenshotObservation(state, observationId) : undefined;
  const confirmed = requireObservedPhysicalTargetForeground(state);
  if (observationId && confirmed.observationId !== observationId) {
    throw new AssistantPluginError(
      'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED',
      'The batch observation must match the separately confirmed target-app foreground.',
      { retryable: true, details: { hidMutationDispatched: false } },
    );
  }
  return {
    foregroundObservation: confirmed,
    source: 'explicit_confirmation',
    ...(observed ? { screenshotAgeMs: observed.ageMs } : {}),
  };
}

export function consumePhysicalScreenObservation(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
): void {
  state.lastScreenshot = undefined;
  state.foregroundObservation = undefined;
  writeState(input, state);
}

export async function waitPhysicalInputBatch(durationMs: number, signal?: AbortSignal): Promise<void> {
  if (durationMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () =>
      finish(
        new AssistantPluginError(
          'PLUGIN_ACTION_CANCELLED',
          'Physical iOS input batch was cancelled during a wait step.',
          { retryable: true },
        ),
      );
    timer = setTimeout(() => finish(), durationMs);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

/** CoreDevice screenshot is the one observation authority for the device. */
export async function capturePhysicalScreen(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
  label: string,
): Promise<Record<string, unknown>> {
  const path = join(
    artifactDir(input, state.interactionId),
    `${sanitize(label)}-${runtimeHooks().now().getTime()}-${randomUUID()}.png`,
  );
  // A new capture supersedes the old screen. A failed observation cannot leave
  // an earlier foreground confirmation available to authorize subsequent HID.
  state.lastScreenshot = undefined;
  state.foregroundObservation = undefined;
  writeState(input, state);
  try {
    const daemonCapture = isTestHooksActive()
      ? undefined
      : await tryRemoteXpcDaemonScreenshot({
          controllerHome: input.controllerHome,
          deviceIdentifier: state.device.identifier,
          destination: path,
          timeoutMs: 8_000,
        });
    const screenshotResult = daemonCapture
      ? {
          backend: daemonCapture.backend,
          reusedWorker: daemonCapture.reusedWorker,
          bytes: daemonCapture.bytes,
          requestMs: daemonCapture.requestMs,
          ...(daemonCapture.captureMs === undefined ? {} : { captureMs: daemonCapture.captureMs }),
        }
      : await runCoreJson(
          input,
          ['device', 'capture', 'screenshot', '--device', state.device.identifier, '--destination', path],
          'IOS_DEVICE_SCREENSHOT_FAILED',
          60_000,
        );
    if (!existsSync(path)) {
      throw new AssistantPluginError(
        'IOS_DEVICE_SCREENSHOT_MISSING',
        'CoreDevice succeeded without creating the requested screenshot.',
        { retryable: false },
      );
    }
    const file = lstatSync(path);
    // The enclosing directory is 0700 during CoreDevice's write; the finished
    // screenshot itself must also be private before it is read or returned.
    if (file.isFile()) chmodSync(path, 0o600);
    const image = file.isFile() && file.size <= MAX_SCREENSHOT_BYTES && file.size > 0 ? readFileSync(path) : undefined;
    const screenshotDisplay = image ? pngDisplayGeometry(image, state.display?.pointScale) : undefined;
    if (!screenshotDisplay || !image) {
      throw new AssistantPluginError(
        'IOS_DEVICE_SCREENSHOT_INVALID',
        'CoreDevice did not provide a bounded PNG screenshot with valid image dimensions and terminal marker.',
        { retryable: false },
      );
    }
    const screenshotSha256 = createHash('sha256').update(image).digest('hex');
    const observedAt = timestamp();
    const observationId = randomUUID();
    state.display = { ...screenshotDisplay, observedAt };
    state.lastScreenshot = { observationId, observedAt, label };
    state.foregroundObservation = undefined;
    state.events.push({ at: observedAt, type: 'screenshot', details: { label, observationId } });
    state.events = state.events.slice(-MAX_EVENTS);
    writeState(input, state);
    return {
      screenshotResult: bounded(screenshotResult),
      observation: {
        observationId,
        observedAt,
        label,
        ttlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
        screenshotSha256,
        screenshotBytes: image.length,
        width: screenshotDisplay.width,
        height: screenshotDisplay.height,
      },
      foregroundConfirmation: {
        actionId: 'physical_device_confirm_foreground',
        arguments: { interaction_id: state.interactionId, observation_id: observationId, bundle_id: state.bundleId },
        requires: ['independent visual confirmation of target app'],
        ttlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
      },
      artifactCandidates: [
        {
          kind: 'ios_physical_device_screenshot',
          mediaType: 'image/png',
          path,
          sha256: screenshotSha256,
          bytes: image.length,
        },
      ],
    };
  } catch (error) {
    // A partially written or invalid image is not an observation artifact.
    if (existsSync(path)) {
      try {
        unlinkSync(path);
      } catch {
        /* Preserve the original capture failure. */
      }
    }
    throw error;
  }
}

/** After a mutation, screenshot failures are observations, never a reason to retry input. */
export async function optionalPostActionCapture(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
  label: string,
  timingStages: TimingStages,
  settleMs = 0,
): Promise<Record<string, unknown>> {
  if (settleMs > 0) {
    const settleStartedAt = performance.now();
    await runtimeHooks().sleep(settleMs, input.signal);
    recordTiming(timingStages, 'postActionSettle', settleStartedAt, false);
  }
  const startedAt = performance.now();
  try {
    const capture = await capturePhysicalScreen(input, state, label);
    recordTiming(timingStages, 'postActionScreenshot', startedAt, false);
    const { screenshotResult: _ignored, ...observation } = capture;
    return { ...observation, postActionCapture: { status: 'captured' } };
  } catch (error) {
    recordTiming(timingStages, 'postActionScreenshot', startedAt, false);
    const normalized = toAssistantPluginError(error, {
      code: 'IOS_DEVICE_SCREENSHOT_FAILED',
      message: 'The physical iPhone input completed, but its follow-up screenshot could not be captured.',
      retryable: false,
    });
    // A secondary diagnostic write must not turn a completed HID effect into a replayable error.
    try {
      appendEvent(input, state.interactionId, 'post_action_screenshot_failed', { code: normalized.code });
    } catch {
      /* observation failure remains explicit */
    }
    return {
      postActionCapture: {
        status: 'failed',
        code: normalized.code,
        mutationAlreadyApplied: true,
        retryOnly: 'physical_device_screenshot',
      },
    };
  }
}
