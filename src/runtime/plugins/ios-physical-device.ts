import { randomUUID } from 'crypto';
import { readdirSync, statSync } from 'fs';
import { basename, join, relative } from 'path';
import { performance } from 'perf_hooks';
import { AssistantPluginError, toAssistantPluginError } from './errors';
import { ensureIosDeviceOwnership, iosCoreDeviceOwnershipId, releaseIosDeviceOwnership } from './ios-device-ownership';
import {
  interactionAutomationEngine,
  interactionMayOwnTarget,
  isInteractionSessionActive,
  listInteractionSessions,
  patchInteractionSession,
  pruneInteractionSessions,
  writeInteractionSession,
  type InteractionSessionRecord,
} from './interaction-session';
import type { AssistantPluginActionExecutionInput, AssistantPluginAuthorizationContext } from './types';
import { stopRemoteXpcHidForDevice } from './ios/remote-xpc-hid';
import {
  bounded,
  hasPdfEofMarkerAtTail,
  optionalString,
  requireBundleId,
  requireString,
} from './ios/physical-device-validation';
import {
  iosPhysicalDeviceActions,
  iosPhysicalDeviceCapabilities,
  isIosPhysicalDeviceAction,
} from './ios/physical-device-manifest';
import {
  appendEvent,
  cachedIosPhysicalDeviceActionStatus,
  finishTimedResult,
  INPUT_FOREGROUND_OBSERVATION_TTL_MS,
  iosPhysicalDeviceActionStatus,
  iosPhysicalDeviceStatus,
  type IosPhysicalDeviceRuntimeHooks,
  MAX_EVENTS,
  objectValue,
  type PhysicalSessionState,
  PROVIDER,
  readState,
  recordTiming,
  resetIosPhysicalDeviceRuntimeHooksForTest,
  runCoreJson,
  runtimeHooks,
  sanitize,
  SESSION_EXPIRY_MS,
  setIosPhysicalDeviceRuntimeHooksForTest,
  timestamp,
  type TimingStages,
  writeState,
} from './ios/physical-device-runtime';
import {
  authorizationTargetMatches,
  deviceOwnershipError,
  expirePhysicalDeviceSessions,
  installedApps,
  physicalDeviceAuthorizationTarget,
  physicalDeviceInfo,
  physicalDevices,
  physicalDisplayGeometry,
  productionInstallAuthorizationTarget,
  repositoryProductionBundleId,
  requireBoundedPhysicalAppBundle,
  requirePhysicalDeviceUnlocked,
  requireRecord,
  reusablePhysicalSession,
  selectDevice,
  signedPhysicalAppIdentity,
} from './ios/physical-device-coredevice';
import {
  capturePhysicalScreen,
  optionalPostActionCapture,
  recentScreenshotObservation,
} from './ios/physical-device-observation';
import {
  executePhysicalDeviceDocumentExport,
  executePhysicalDeviceDocumentsList,
} from './ios/physical-device-documents';
import {
  executePhysicalDeviceBatch,
  executePhysicalDeviceObservedInput,
  executePhysicalDeviceSwipe,
  executePhysicalDeviceTap,
  executePhysicalDeviceTypeText,
} from './ios/physical-device-input';

export {
  hasPdfEofMarkerAtTail,
  iosPhysicalDeviceActions,
  iosPhysicalDeviceCapabilities,
  iosPhysicalDeviceStatus,
  isIosPhysicalDeviceAction,
  resetIosPhysicalDeviceRuntimeHooksForTest,
  setIosPhysicalDeviceRuntimeHooksForTest,
};
export type { IosPhysicalDeviceRuntimeHooks };

/**
 * Resolve authorization against the exact CoreDevice identity. Interaction ids are
 * intentionally never grant identities: follow-up input actions must recover and
 * verify the immutable device target stored when the session was opened.
 */
export async function resolveIosPhysicalDeviceAuthorizationContext(
  input: AssistantPluginActionExecutionInput,
): Promise<AssistantPluginAuthorizationContext | undefined> {
  const action = iosPhysicalDeviceActions().find((entry) => entry.actionId === input.actionId);
  if (action?.confirmation !== 'authorization') return undefined;

  if (input.actionId === 'physical_device_open' || input.actionId === 'physical_device_install') {
    const selected = await selectDevice(input, input.args.device);
    if (input.actionId === 'physical_device_install') {
      const appPath = requireBoundedPhysicalAppBundle(input, input.args.app_path);
      const identity = signedPhysicalAppIdentity(input, appPath);
      const productionBundleId = repositoryProductionBundleId(input);
      if (productionBundleId && identity.bundleId === productionBundleId) {
        return {
          target: productionInstallAuthorizationTarget(selected, identity),
          expiresInMinutes: 24 * 60,
        };
      }
    }
    return {
      target: physicalDeviceAuthorizationTarget(selected),
      expiresInMinutes: 30 * 24 * 60,
    };
  }

  const { record, state } = requireRecord(input, input.actionId === 'physical_device_close');
  const aliases = new Set([record.targetId, ...(record.targetAliases ?? [])]);
  if (
    record.targetId !== state.device.identifier ||
    !aliases.has(state.device.identifier) ||
    (state.device.udid && !aliases.has(state.device.udid))
  ) {
    throw new AssistantPluginError(
      'IOS_DEVICE_AUTHORIZATION_TARGET_MISMATCH',
      'The persisted physical iOS session no longer matches its exact device authorization identity.',
      {
        retryable: false,
        details: {
          interactionId: record.interactionId,
          sessionTargetId: record.targetId,
          stateDeviceIdentifier: state.device.identifier,
        },
      },
    );
  }
  return {
    target: physicalDeviceAuthorizationTarget(state.device),
    expiresInMinutes: 30 * 24 * 60,
  };
}

export async function executeIosPhysicalDeviceAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  const actionStartedAt = performance.now();
  const timingStages: TimingStages = {};
  if (input.actionId === 'physical_device_status') {
    const startedAt = performance.now();
    const status = await iosPhysicalDeviceActionStatus(input);
    recordTiming(timingStages, 'coreDeviceStatus', startedAt, false);
    return finishTimedResult(actionStartedAt, timingStages, { provider: 'coredevice', ...status });
  }
  const statusStartedAt = performance.now();
  const readiness = await cachedIosPhysicalDeviceActionStatus(input);
  recordTiming(timingStages, 'coreDeviceStatus', statusStartedAt, readiness.cached);
  const status = readiness.status;
  if (!status.coreDeviceReady) {
    throw new AssistantPluginError('PLUGIN_DEPENDENCY_MISSING', status.reason ?? 'Xcode CoreDevice is unavailable.', {
      retryable: false,
      details: { ...status },
    });
  }
  if (input.actionId === 'physical_device_list') {
    return { provider: 'coredevice', devices: await physicalDevices(input) };
  }
  if (input.actionId === 'physical_device_info') {
    const selected = await selectDevice(input, input.args.device);
    return { provider: 'coredevice', ...(await physicalDeviceInfo(input, selected)) };
  }
  if (input.actionId === 'physical_device_apps') {
    const selected = await selectDevice(input, input.args.device);
    const bundleId = requireBundleId(input.args.bundle_id);
    return { provider: 'coredevice', device: selected, apps: await installedApps(input, selected, bundleId) };
  }
  if (input.actionId === 'physical_device_install') {
    const selectStartedAt = performance.now();
    const selected = await selectDevice(input, input.args.device);
    recordTiming(timingStages, 'deviceSelection', selectStartedAt, false);
    if (!selected.connected) {
      throw new AssistantPluginError(
        'IOS_DEVICE_NOT_CONNECTED',
        'The selected paired iPhone has no usable CoreDevice connection; app installation was not attempted.',
        { retryable: true },
      );
    }
    const appPath = requireBoundedPhysicalAppBundle(input, input.args.app_path);
    const identity = signedPhysicalAppIdentity(input, appPath);
    const productionBundleId = repositoryProductionBundleId(input);
    if (productionBundleId && identity.bundleId === productionBundleId) {
      const requiredTarget = productionInstallAuthorizationTarget(selected, identity);
      if (!authorizationTargetMatches(input.authorizedTarget, requiredTarget)) {
        throw new AssistantPluginError(
          'IOS_DEVICE_PRODUCTION_INSTALL_AUTHORIZATION_REQUIRED',
          'Replacing the repository production Bundle ID requires authorization bound to this exact signed app artifact.',
          {
            retryable: false,
            details: { bundleId: identity.bundleId, cdHash: identity.cdHash },
          },
        );
      }
    }
    const installStartedAt = performance.now();
    const response = await runCoreJson(
      input,
      ['device', 'install', 'app', '--device', selected.identifier, appPath],
      'IOS_DEVICE_INSTALL_FAILED',
      3 * 60_000,
    );
    recordTiming(timingStages, 'appInstall', installStartedAt, false);
    const binaryModifiedAt = (() => {
      try {
        let newestMs = statSync(appPath).mtimeMs;
        for (const entry of readdirSync(appPath)) {
          if (entry.endsWith('.debug.dylib') || entry === basename(appPath, '.app')) {
            const entryStat = statSync(join(appPath, entry));
            if (entryStat.mtimeMs > newestMs) newestMs = entryStat.mtimeMs;
          }
        }
        return new Date(newestMs).toISOString();
      } catch {
        return undefined;
      }
    })();
    return finishTimedResult(actionStartedAt, timingStages, {
      provider: 'coredevice',
      device: selected,
      installed: true,
      appPath: relative(input.repoRoot, appPath),
      bundleId: identity.bundleId,
      cdHash: identity.cdHash,
      binaryModifiedAt,
      result: objectValue(response.result),
    });
  }
  if (input.actionId === 'physical_device_open') {
    const selectStartedAt = performance.now();
    const selected = await selectDevice(input, input.args.device);
    recordTiming(timingStages, 'deviceSelection', selectStartedAt, false);
    if (!selected.connected) {
      throw new AssistantPluginError(
        'IOS_DEVICE_NOT_CONNECTED',
        'The selected paired iPhone has no usable CoreDevice connection; app activation was not attempted.',
        { retryable: true },
      );
    }
    const bundleId = requireBundleId(input.args.bundle_id);
    const appsStartedAt = performance.now();
    const lockStartedAt = performance.now();
    const appsPromise = installedApps(input, selected, bundleId).finally(() =>
      recordTiming(timingStages, 'installedAppLookup', appsStartedAt, false),
    );
    const lockPromise = requirePhysicalDeviceUnlocked(input, selected).finally(() =>
      recordTiming(timingStages, 'lockState', lockStartedAt, false),
    );
    const [apps] = await Promise.all([appsPromise, lockPromise]);
    if (apps.length !== 1) {
      throw new AssistantPluginError(
        'IOS_DEVICE_APP_NOT_INSTALLED',
        `The app ${bundleId} is not installed on the selected iPhone.`,
        { retryable: false },
      );
    }
    const selectedAliases = [selected.identifier, selected.udid];
    const sessionLookupStartedAt = performance.now();
    const expiredSessionCount = expirePhysicalDeviceSessions(input);
    pruneInteractionSessions(input.repoRoot, PROVIDER, 100);
    const reusable = reusablePhysicalSession(input, selected, bundleId);
    const conflict = listInteractionSessions(input.repoRoot, PROVIDER).find(
      (entry) => isInteractionSessionActive(entry.status) && interactionMayOwnTarget(entry, selectedAliases),
    );
    recordTiming(timingStages, 'sessionLookup', sessionLookupStartedAt, false);
    if (expiredSessionCount > 0) timingStages.sessionReconcile = { ms: timingStages.sessionLookup.ms, cached: false };
    if (reusable) {
      const ownership = ensureIosDeviceOwnership(
        input.controllerHome,
        input.repoId,
        reusable.interactionId,
        iosCoreDeviceOwnershipId(selected),
      );
      if (!ownership.acquired) throw deviceOwnershipError(selected, ownership);
      const existingState = readState(input, reusable.interactionId);
      if (!existingState) {
        patchInteractionSession(input.repoRoot, PROVIDER, reusable.interactionId, {
          status: 'failed',
          error: {
            code: 'IOS_DEVICE_SESSION_STATE_MISSING',
            message: 'The existing physical iPhone session has no recoverable state.',
          },
        });
        appendEvent(input, reusable.interactionId, 'session_state_missing');
        releaseIosDeviceOwnership(
          input.controllerHome,
          input.repoId,
          reusable.interactionId,
          iosCoreDeviceOwnershipId(selected),
        );
        throw new AssistantPluginError(
          'IOS_DEVICE_SESSION_STATE_MISSING',
          'The existing physical iPhone session has no recoverable state.',
          { retryable: false },
        );
      }
      // Owning a session never proves the target app remains in the foreground.
      // Invalidate the old observation BEFORE activating another foreground app.
      existingState.lastScreenshot = undefined;
      existingState.foregroundObservation = undefined;
      writeState(input, existingState);
      const activationArgs = ['device', 'process', 'launch', '--device', selected.identifier, '--activate'];
      if (input.args.relaunch === true) activationArgs.push('--terminate-existing');
      activationArgs.push(bundleId);
      const activationStartedAt = performance.now();
      const activation = await runCoreJson(input, activationArgs, 'IOS_DEVICE_LAUNCH_FAILED', 60_000).finally(() =>
        recordTiming(timingStages, 'activationRequest', activationStartedAt, false),
      );
      appendEvent(input, reusable.interactionId, 'app_activated', { bundleId, relaunch: input.args.relaunch === true });
      const active =
        patchInteractionSession(input.repoRoot, PROVIDER, reusable.interactionId, {
          expiresAt: new Date(runtimeHooks().now().getTime() + SESSION_EXPIRY_MS).toISOString(),
        }) ?? reusable;
      const nextObservation =
        input.args.observe_after_open === true
          ? await optionalPostActionCapture(input, existingState, 'resume', timingStages, 700)
          : {};
      return finishTimedResult(actionStartedAt, timingStages, {
        ...nextObservation,
        provider: 'coredevice',
        interaction: active,
        device: selected,
        app: apps[0],
        launch: bounded(activation),
        foregroundVerification: { authority: 'screenshot_observation', required: true },
        reusedSession: true,
        controlPlane: {
          lifecycle: 'coredevice',
          observation: 'coredevice',
          input: 'remote-xpc-hid',
          semanticFallback: 'agent-device',
          runnerOwned: false,
        },
      });
    }
    if (conflict) {
      throw new AssistantPluginError(
        'PLUGIN_RESOURCE_BUSY',
        'The selected iPhone already has an active forge interaction.',
        {
          retryable: true,
          details: {
            interactionId: conflict.interactionId,
            targetId: conflict.targetId,
            resourceProvider: conflict.provider,
            automationEngine: interactionAutomationEngine(conflict),
          },
        },
      );
    }
    const interactionId = `ios_device_${randomUUID()}`;
    const ownership = ensureIosDeviceOwnership(
      input.controllerHome,
      input.repoId,
      interactionId,
      iosCoreDeviceOwnershipId(selected),
    );
    if (!ownership.acquired) throw deviceOwnershipError(selected, ownership);
    const createdAt = timestamp();
    const record: InteractionSessionRecord = {
      schemaVersion: 1,
      interactionId,
      provider: PROVIDER,
      engine: 'coredevice',
      sessionId: `forge-${sanitize(interactionId).slice(-40)}`,
      targetId: selected.identifier,
      targetAliases: selectedAliases.filter((value): value is string => Boolean(value)),
      status: 'starting',
      reason: 'ios_physical_device_automation',
      instructions: bundleId,
      owner: { repoId: input.repoId, requestId: input.requestId, jobId: input.jobId },
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date(runtimeHooks().now().getTime() + SESSION_EXPIRY_MS).toISOString(),
    };
    writeInteractionSession(input.repoRoot, record);
    const state: PhysicalSessionState = {
      schemaVersion: 1,
      interactionId,
      device: selected,
      bundleId,
      unlockVerifiedAt: createdAt,
      events: [
        { at: createdAt, type: 'session_created', details: { bundleId, deviceIdentifier: selected.identifier } },
      ],
    };
    const statePersistStartedAt = performance.now();
    writeState(input, state);
    recordTiming(timingStages, 'eventPersistence', statePersistStartedAt, false);
    try {
      const args = ['device', 'process', 'launch', '--device', selected.identifier, '--activate'];
      if (input.args.relaunch === true) args.push('--terminate-existing');
      args.push(bundleId);
      const prewarmStartedAt = performance.now();
      // Separate plugin actions run in isolated processes. Starting a HID worker
      // here cannot accelerate the next input; defer startup to the input action.
      const inputPrewarm: Record<string, unknown> =
        input.args.prewarm_input === true
          ? { backend: 'remote-xpc-hid', state: 'deferred_to_first_input', runnerOwned: false }
          : { backend: 'remote-xpc-hid', state: 'not_requested', runnerOwned: false };
      recordTiming(
        timingStages,
        'hidPrewarm',
        prewarmStartedAt,
        inputPrewarm.state === 'ready' || inputPrewarm.state === 'test' || input.args.prewarm_input !== true,
      );
      const displayStartedAt = performance.now();
      const display =
        input.args.prewarm_input === true && input.args.observe_after_open !== true
          ? await physicalDisplayGeometry(input, selected).then(
              (result) => {
                recordTiming(timingStages, 'displayInfo', displayStartedAt, false);
                return result;
              },
              (error) => {
                recordTiming(timingStages, 'displayInfo', displayStartedAt, false);
                throw error;
              },
            )
          : undefined;
      if (input.args.prewarm_input !== true || input.args.observe_after_open === true)
        recordTiming(timingStages, 'displayInfo', displayStartedAt, true);
      if (display) {
        state.display = { ...display, observedAt: createdAt };
        writeState(input, state);
      }
      const launchStartedAt = performance.now();
      const launchPromise = runCoreJson(input, args, 'IOS_DEVICE_LAUNCH_FAILED', 60_000).finally(() =>
        recordTiming(timingStages, 'activationRequest', launchStartedAt, false),
      );
      const launch = await launchPromise;
      const launchEventStartedAt = performance.now();
      appendEvent(input, interactionId, 'app_launched', { bundleId, relaunch: input.args.relaunch === true });
      recordTiming(timingStages, 'eventPersistence', launchEventStartedAt, false);
      if (input.args.prewarm_input === true) {
        appendEvent(input, interactionId, 'input_prewarm', {
          state: inputPrewarm.state,
          ...(typeof inputPrewarm.waitMs === 'number' ? { waitMs: inputPrewarm.waitMs } : {}),
          ...(typeof inputPrewarm.errorCode === 'string' ? { errorCode: inputPrewarm.errorCode } : {}),
          ...(typeof inputPrewarm.phase === 'string' ? { phase: inputPrewarm.phase } : {}),
        });
      }
      // CoreDevice is the default physical-device substrate. Never probe, start,
      // build, install, or attach an XCTest/WDA runner during ordinary app open.
      // Semantic automation is an explicit opt-in action so repeated computer-use
      // workflows cannot accidentally create fresh Runner lifecycles.
      const active =
        patchInteractionSession(input.repoRoot, PROVIDER, interactionId, { status: 'waiting_for_user' }) ?? record;
      const nextObservation =
        input.args.observe_after_open === true
          ? await optionalPostActionCapture(input, state, 'open', timingStages, 700)
          : {};
      return finishTimedResult(actionStartedAt, timingStages, {
        ...nextObservation,
        provider: 'coredevice',
        interaction: active,
        device: selected,
        app: apps[0],
        launch: bounded(launch),
        foregroundVerification: {
          authority: 'screenshot_observation',
          required: true,
          coreDeviceActivatedWhenStartedHint:
            objectValue(objectValue(launch.result).launchOptions).activatedWhenStarted === true,
        },
        inputPrewarm,
        controlPlane: {
          lifecycle: 'coredevice',
          observation: 'coredevice',
          input: 'remote-xpc-hid',
          semanticFallback: 'agent-device',
          runnerOwned: false,
        },
      });
    } catch (error) {
      stopRemoteXpcHidForDevice(selected.identifier);
      const normalized = toAssistantPluginError(error, {
        code: 'IOS_DEVICE_OPEN_FAILED',
        message: 'The physical iOS app could not be opened.',
        retryable: false,
      });
      patchInteractionSession(input.repoRoot, PROVIDER, interactionId, {
        status: 'failed',
        error: { code: normalized.code, message: normalized.message },
      });
      appendEvent(input, interactionId, 'open_failed', { code: normalized.code, message: normalized.message });
      releaseIosDeviceOwnership(input.controllerHome, input.repoId, interactionId, iosCoreDeviceOwnershipId(selected));
      throw normalized;
    }
  }

  const sessionLookupStartedAt = performance.now();
  const { record, state } = requireRecord(input, input.actionId === 'physical_device_close');
  recordTiming(timingStages, 'sessionLookup', sessionLookupStartedAt, false);
  switch (input.actionId) {
    case 'physical_device_documents_list':
      return executePhysicalDeviceDocumentsList(input, record, state);
    case 'physical_device_document_export':
      return executePhysicalDeviceDocumentExport(input, record, state);
    case 'physical_device_screenshot': {
      const captured = await capturePhysicalScreen(
        input,
        state,
        sanitize(optionalString(input.args.label) ?? 'screenshot'),
      );
      const { screenshotResult, ...observation } = captured;
      return finishTimedResult(actionStartedAt, timingStages, {
        provider: 'coredevice',
        interaction: record,
        result: screenshotResult,
        ...observation,
      });
    }
    case 'physical_device_confirm_foreground': {
      const observationId = requireString(input.args.observation_id, 'observation_id');
      const bundleId = requireString(input.args.bundle_id, 'bundle_id');
      if (bundleId !== state.bundleId) {
        throw new AssistantPluginError(
          'IOS_DEVICE_FOREGROUND_OBSERVATION_MISMATCH',
          `Foreground confirmation bundle ${bundleId} does not match session target ${state.bundleId}.`,
          {
            retryable: false,
            details: { expectedBundleId: state.bundleId, providedBundleId: bundleId, hidMutationDispatched: false },
          },
        );
      }
      const { observation, ageMs } = recentScreenshotObservation(state, observationId);
      const confirmedAt = timestamp();
      state.foregroundObservation = {
        observationId: observation.observationId,
        screenshotObservedAt: observation.observedAt,
        confirmedAt,
        bundleId,
      };
      writeState(input, state);
      appendEvent(input, record.interactionId, 'foreground_confirmed', {
        observationId,
        bundleId,
        screenshotAgeMs: ageMs,
      });
      return {
        provider: 'coredevice',
        interaction: record,
        foregroundObservation: {
          observationId,
          bundleId,
          screenshotObservedAt: observation.observedAt,
          confirmedAt,
          ttlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
        },
        deviceUnmodified: true,
      };
    }
    case 'physical_device_observed_tap':
    case 'physical_device_observed_swipe':
      return executePhysicalDeviceObservedInput(input, record, state, actionStartedAt, timingStages);
    case 'physical_device_batch':
      return executePhysicalDeviceBatch(input, record, state, actionStartedAt, timingStages);
    case 'physical_device_tap':
      return executePhysicalDeviceTap(input, record, state, actionStartedAt, timingStages);
    case 'physical_device_swipe':
      return executePhysicalDeviceSwipe(input, record, state, actionStartedAt, timingStages);
    case 'physical_device_type_text':
      return executePhysicalDeviceTypeText(input, record, state, actionStartedAt, timingStages);
    case 'physical_device_events': {
      const limit = Math.max(
        1,
        Math.min(MAX_EVENTS, typeof input.args.limit === 'number' ? Math.trunc(input.args.limit) : 50),
      );
      return { provider: 'coredevice', interaction: record, events: bounded(state.events.slice(-limit)) };
    }
    case 'physical_device_close': {
      const inputWorkerRelease = stopRemoteXpcHidForDevice(state.device.identifier);
      const wasActive = isInteractionSessionActive(record.status);
      if (!wasActive)
        return {
          provider: 'coredevice',
          interaction: record,
          alreadyClosed: true,
          deviceUnmodified: true,
          inputWorkerRelease,
        };
      patchInteractionSession(input.repoRoot, PROVIDER, record.interactionId, { status: 'closing' });
      appendEvent(input, record.interactionId, 'session_closed', { inputWorkerRelease });
      const finalRecord =
        patchInteractionSession(input.repoRoot, PROVIDER, record.interactionId, {
          status: 'closed',
          error: undefined,
        }) ?? record;
      const deviceOwnershipReleased = releaseIosDeviceOwnership(
        input.controllerHome,
        input.repoId,
        record.interactionId,
        iosCoreDeviceOwnershipId(state.device),
      );
      return {
        provider: 'coredevice',
        interaction: finalRecord,
        deviceUnmodified: true,
        inputWorkerRelease,
        deviceOwnershipReleased,
      };
    }
    default:
      throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `ios/${input.actionId} is not supported.`, {
        retryable: false,
      });
  }
}
