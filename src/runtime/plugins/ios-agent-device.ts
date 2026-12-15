import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { join } from 'path';
import type { RepositoryRecord } from '../../core/repository/types';
import { iosSimulatorScreenshot } from '../safe-tooling/ios-development';
import { AssistantPluginError, toAssistantPluginError } from './errors';
import { ensureIosDeviceOwnership, releaseIosDeviceOwnership } from './ios-device-ownership';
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
import type { AssistantPluginActionExecutionInput } from './types';
import { compilePressCommand, appendSettleFlag } from './ios/agent-device-capabilities';
import { configuredAgentDeviceBackendMode, type AgentDeviceSnapshotRequest } from './ios/agent-device-provider';
import { iosAgentDeviceActions, iosAgentDeviceCapabilities, isIosAgentDeviceAction } from './ios/agent-device-manifest';
import {
  batchInteger,
  DEVICE_PROVIDER,
  optionalString,
  prepareAgentDeviceBatch,
  requireString,
  SENSITIVE_SEMANTICS,
  SIMULATOR_PROVIDER,
} from './ios/agent-device-batch';
import {
  artifactDir,
  bounded,
  capabilityProfile,
  getIosAgentDeviceHooks,
  IOS_AGENT_DEVICE_VERSION,
  iosAgentDeviceActionStatus,
  iosAgentDeviceStatus,
  providerForDevice,
  reclaimClosedSimulatorInteractionState,
  redactEventEvidence,
  redactExactText,
  requireDependencyAsync,
  resetIosAgentDeviceRuntimeHooksForTest,
  runJsonAsync,
  runPhysicalDeviceCommand,
  sanitize,
  selectTarget,
  SESSION_EXPIRY_MS,
  setIosAgentDeviceRuntimeHooksForTest,
  signingFromArgs,
  targetRuntimeStateDir,
  timestamp,
  writeSigningConfig,
  type IosAgentDeviceRuntimeHooks,
} from './ios/agent-device-runtime';
import {
  bestEffortClose,
  closeProviderSession,
  ensureSimulatorInteractionLease,
  failSession,
  listAgentDeviceInteractions,
  providerSessionConfirmedAbsent,
  reconcileExpiredSessions,
  releaseIdleSimulatorInteractionLease,
  releaseIdleSimulatorInteractionLeaseIfQuiescent,
  releaseSimulatorInteractionLease,
  requireRecord,
  runSessionBatch,
  runSessionCommand,
  runSessionSnapshot,
  serializeInteractionCommand,
  SIMULATOR_IDLE_TIMEOUT_MS,
} from './ios/agent-device-sessions';
import { executeJdSearch } from './ios/agent-device-jd-search';

export {
  iosAgentDeviceActions,
  iosAgentDeviceCapabilities,
  isIosAgentDeviceAction,
  IOS_AGENT_DEVICE_VERSION,
  iosAgentDeviceStatus,
  setIosAgentDeviceRuntimeHooksForTest,
  resetIosAgentDeviceRuntimeHooksForTest,
  type IosAgentDeviceRuntimeHooks,
};

export async function executeIosAgentDeviceAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  if (input.deadlineAtMs === undefined && typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)) {
    input = { ...input, deadlineAtMs: Date.now() + Math.max(1, Math.trunc(input.timeoutMs)) };
  }
  if (input.actionId === 'agent_device_status') {
    const status = await iosAgentDeviceActionStatus(input);
    // This is a read-only projection of the canonical repository interaction
    // records, not a second lease or an assertion of provider Runner ownership.
    const activeInteractions = listAgentDeviceInteractions(input.repoRoot)
      .filter((record) => isInteractionSessionActive(record.status))
      .map((record) => ({
        interactionId: record.interactionId,
        provider: record.provider,
        targetId: record.targetId,
        status: record.status,
        owner: {
          repoId: record.owner.repoId,
          ...(record.owner.jobId ? { jobId: record.owner.jobId } : {}),
        },
        expiresAt: record.expiresAt,
      }));
    return { provider: 'agent-device', ...status, activeInteractions };
  }
  const dependency = await requireDependencyAsync(input);

  if (input.actionId === 'agent_device_jd_search') return executeJdSearch(input, executeIosAgentDeviceAction);

  if (input.actionId === 'agent_device_doctor') {
    const selected = selectTarget(input, optionalString(input.args.device));
    const args = ['doctor', '--platform', 'ios', '--device', selected.name];
    const app = optionalString(input.args.app);
    if (app) args.push('--app', app);
    args.push('--json');
    return {
      provider: 'agent-device',
      version: dependency.detectedVersion ?? IOS_AGENT_DEVICE_VERSION,
      contractFingerprint: dependency.capabilityProfile.contractFingerprint,
      device: selected,
      physicalDeviceSupported: selected.kind === 'device',
      result: bounded(
        await runPhysicalDeviceCommand(input, selected, () =>
          runJsonAsync(input, args, {
            signing: signingFromArgs(input.args),
            stateDir: targetRuntimeStateDir(input, selected),
            failureCode: 'AGENT_DEVICE_DOCTOR_FAILED',
            timeoutMs: 4 * 60_000,
          }),
        ),
      ),
    };
  }

  if (input.actionId === 'agent_device_prepare') {
    const selected = selectTarget(input, requireString(input.args.device, 'device'));
    const signing = signingFromArgs(input.args);
    return {
      provider: 'agent-device',
      version: dependency.detectedVersion ?? IOS_AGENT_DEVICE_VERSION,
      contractFingerprint: dependency.capabilityProfile.contractFingerprint,
      device: selected,
      physicalDeviceSupported: selected.kind === 'device',
      result: bounded(
        await runPhysicalDeviceCommand(input, selected, () =>
          runJsonAsync(
            input,
            ['prepare', 'ios-runner', '--platform', 'ios', '--device', selected.name, '--timeout', '600000', '--json'],
            {
              signing,
              stateDir: targetRuntimeStateDir(input, selected),
              failureCode: 'AGENT_DEVICE_PREPARE_FAILED',
              timeoutMs: 10 * 60_000,
            },
          ),
        ),
      ),
    };
  }

  if (input.actionId === 'agent_device_open') {
    reconcileExpiredSessions(input);
    const app = requireString(input.args.app, 'app');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(app)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'agent_device_open accepts an app name or bundle identifier, not a URL or tokenized deep link.',
        { retryable: false },
      );
    }
    const selected = selectTarget(input, optionalString(input.args.device));
    const provider = providerForDevice(selected);
    let conflict = listInteractionSessions(input.repoRoot, provider).find(
      (entry) => isInteractionSessionActive(entry.status) && interactionMayOwnTarget(entry, selected.aliases),
    );
    // A dropped interaction can leave the Forge record active after agent-device
    // lost its session. Reconcile only provider-confirmed absence; never steal a
    // live or unobservable provider session.
    if (
      conflict &&
      interactionAutomationEngine(conflict) === 'agent-device' &&
      (await providerSessionConfirmedAbsent(input, conflict)) &&
      bestEffortClose(input, conflict)
    ) {
      patchInteractionSession(input.repoRoot, provider, conflict.interactionId, { status: 'closed' });
      if (provider === DEVICE_PROVIDER) {
        releaseIosDeviceOwnership(
          input.controllerHome,
          conflict.owner.repoId,
          conflict.interactionId,
          conflict.targetId,
        );
      }
      releaseSimulatorInteractionLease(input, conflict);
      conflict = undefined;
    }
    if (conflict) {
      if (
        selected.kind === 'device' &&
        provider === DEVICE_PROVIDER &&
        conflict.instructions === app &&
        input.args.relaunch !== true
      ) {
        const ownership = ensureIosDeviceOwnership(
          input.controllerHome,
          input.repoId,
          conflict.interactionId,
          selected.id,
        );
        if (!ownership.acquired) {
          throw new AssistantPluginError(
            'PLUGIN_RESOURCE_BUSY',
            'The selected iPhone is already owned by another active Forge interaction.',
            {
              retryable: true,
              details: {
                interactionId: conflict.interactionId,
                targetId: conflict.targetId,
                blocker: ownership.blocker,
              },
            },
          );
        }
        const active =
          patchInteractionSession(input.repoRoot, provider, conflict.interactionId, {
            expiresAt: new Date(getIosAgentDeviceHooks().now().getTime() + SESSION_EXPIRY_MS).toISOString(),
          }) ?? conflict;
        return {
          provider: 'agent-device',
          version: dependency.detectedVersion ?? IOS_AGENT_DEVICE_VERSION,
          contractFingerprint: dependency.capabilityProfile.contractFingerprint,
          interaction: active,
          device: selected,
          physicalDeviceSupported: true,
          reusedSession: true,
        };
      }
      throw new AssistantPluginError(
        'PLUGIN_RESOURCE_BUSY',
        'The selected iOS target already has an active interaction.',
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
    pruneInteractionSessions(input.repoRoot, provider, 100);
    const interactionId = `ios_agent_device_${randomUUID()}`;
    if (selected.kind === 'device') {
      const ownership = ensureIosDeviceOwnership(input.controllerHome, input.repoId, interactionId, selected.id);
      if (!ownership.acquired) {
        throw new AssistantPluginError(
          'PLUGIN_RESOURCE_BUSY',
          'The selected iPhone is already owned by another active Forge interaction.',
          {
            retryable: true,
            details: { interactionId, targetId: selected.id, blocker: ownership.blocker },
          },
        );
      }
    }
    const createdAt = timestamp();
    const record: InteractionSessionRecord = {
      schemaVersion: 1,
      interactionId,
      provider,
      engine: 'agent-device',
      sessionId: `forge-${sanitize(interactionId).slice(-40)}`,
      targetId: selected.id,
      targetAliases: selected.aliases,
      status: 'starting',
      reason: selected.kind === 'simulator' ? 'ios_simulator_automation' : 'ios_physical_device_automation',
      instructions: app,
      owner: { repoId: input.repoId, requestId: input.requestId, jobId: input.jobId },
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date(
        getIosAgentDeviceHooks().now().getTime() +
          (provider === SIMULATOR_PROVIDER ? SIMULATOR_IDLE_TIMEOUT_MS : SESSION_EXPIRY_MS),
      ).toISOString(),
    };
    writeInteractionSession(input.repoRoot, record);
    try {
      ensureSimulatorInteractionLease(input, record);
    } catch (error) {
      const normalized = toAssistantPluginError(error, {
        code: 'PLUGIN_RESOURCE_BUSY',
        message: 'The selected iOS Simulator is busy.',
        retryable: true,
      });
      patchInteractionSession(input.repoRoot, provider, interactionId, {
        status: 'failed',
        error: { code: normalized.code, message: normalized.message },
      });
      if (selected.kind === 'device')
        releaseIosDeviceOwnership(input.controllerHome, input.repoId, interactionId, selected.id);
      throw normalized;
    }
    writeSigningConfig(input, interactionId, signingFromArgs(input.args));
    const args = ['open', app, '--device', selected.name];
    if (input.args.relaunch === true) args.push('--relaunch');
    try {
      const result = await runJsonAsync(
        input,
        [...args, '--session', record.sessionId, '--platform', 'ios', '--json'],
        {
          record,
          timeoutMs: 4 * 60_000,
          failureCode: 'AGENT_DEVICE_OPEN_FAILED',
        },
      );
      const active =
        patchInteractionSession(input.repoRoot, provider, interactionId, {
          status: 'waiting_for_user',
          ...(provider === SIMULATOR_PROVIDER
            ? {
                expiresAt: new Date(getIosAgentDeviceHooks().now().getTime() + SIMULATOR_IDLE_TIMEOUT_MS).toISOString(),
              }
            : {}),
        }) ?? record;
      if (provider === SIMULATOR_PROVIDER) releaseIdleSimulatorInteractionLease(input, active);
      return {
        provider: 'agent-device',
        version: dependency.detectedVersion ?? IOS_AGENT_DEVICE_VERSION,
        contractFingerprint: dependency.capabilityProfile.contractFingerprint,
        interaction: active,
        device: selected,
        physicalDeviceSupported: selected.kind === 'device',
        result: bounded(result),
      };
    } catch (error) {
      if (selected.kind === 'device')
        releaseIosDeviceOwnership(input.controllerHome, input.repoId, interactionId, selected.id);
      return failSession(input, record, error);
    }
  }

  const record = requireRecord(input, input.actionId === 'agent_device_close', true);
  try {
    switch (input.actionId) {
      case 'agent_device_batch': {
        const prepared = prepareAgentDeviceBatch(input.args.steps, record);
        const timeoutMs = batchInteger(input.args.timeout_ms, 120_000, 1_000, 180_000);
        return {
          provider: 'agent-device',
          interaction: record,
          batched: true,
          stepCount: prepared.nativeSteps.length,
          result: bounded(await runSessionBatch(input, record, prepared, timeoutMs)),
        };
      }
      case 'agent_device_snapshot': {
        const request: AgentDeviceSnapshotRequest = {
          interactiveOnly: input.args.interactive === true,
          raw: input.args.raw === true,
          depth: typeof input.args.depth === 'number' ? input.args.depth : undefined,
          scope: optionalString(input.args.scope),
          forceFull: input.args.force_full === true,
        };
        const result = await runSessionSnapshot(input, record, request);
        return {
          provider: 'agent-device',
          backend: result.provider === 'typed' ? 'typed' : 'cli',
          configuredBackend: configuredAgentDeviceBackendMode(),
          interaction: record,
          result: bounded(result),
        };
      }
      case 'agent_device_press': {
        const target = optionalString(input.args.target);
        const hasPoint = typeof input.args.x === 'number' && typeof input.args.y === 'number';
        if (!target && !hasPoint)
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'target or x/y is required.', {
            retryable: false,
          });
        if (record.provider === DEVICE_PROVIDER && target && SENSITIVE_SEMANTICS.test(target)) {
          throw new AssistantPluginError(
            'IOS_DEVICE_SENSITIVE_ACTION_BLOCKED',
            'Press targets involving credentials, verification, biometrics, checkout, purchase or payment require human interaction.',
            { retryable: false },
          );
        }
        const doubleTap = input.args.double_tap === true;
        const profile = target || doubleTap ? capabilityProfile(input.repoRoot) : undefined;
        if (doubleTap && !profile?.press.doubleTapFlag) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_NOT_SUPPORTED',
            'The detected agent-device contract does not support VoiceOver double-tap.',
            { retryable: false },
          );
        }
        const baseArgs = ['press', ...(target ? [target] : [String(input.args.x), String(input.args.y)])];
        // Explicit coordinate presses are the bounded fallback for screens whose
        // accessibility tree is too heavy or animated to snapshot reliably.
        // Settling forces an AX snapshot after the mutation, defeating that
        // fallback and can recycle/wedge the XCTest runner. Keep semantic target
        // presses settled, but let explicit points complete without AX capture.
        const args = profile
          ? compilePressCommand(profile, baseArgs, { doubleTap, settle: Boolean(target) })
          : baseArgs;
        return {
          provider: 'agent-device',
          interaction: record,
          result: bounded(await runSessionCommand(input, record, args, 'AGENT_DEVICE_PRESS_FAILED')),
        };
      }
      case 'agent_device_fill': {
        const target = requireString(input.args.target, 'target');
        const text = typeof input.args.text === 'string' ? input.args.text : undefined;
        if (text === undefined)
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'text is required.', { retryable: false });
        if (
          record.provider === DEVICE_PROVIDER &&
          (SENSITIVE_SEMANTICS.test(target) || SENSITIVE_SEMANTICS.test(text))
        ) {
          throw new AssistantPluginError(
            'IOS_DEVICE_SENSITIVE_ACTION_BLOCKED',
            'Sensitive text and credential, verification, checkout, purchase or payment targets require human interaction.',
            { retryable: false },
          );
        }
        const profile = capabilityProfile(input.repoRoot);
        const args = appendSettleFlag(profile, ['fill', target, text]);
        if (typeof input.args.delay_ms === 'number') {
          if (!profile.fill.delayFlag) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_NOT_SUPPORTED',
              'The detected agent-device contract does not support delayed fill.',
              { retryable: false },
            );
          }
          args.push(profile.fill.delayFlag, String(Math.max(0, Math.min(5_000, Math.trunc(input.args.delay_ms)))));
        }
        const result = await runSessionCommand(input, record, args, 'AGENT_DEVICE_FILL_FAILED');
        return { provider: 'agent-device', interaction: record, result: bounded(redactExactText(result, text)) };
      }
      case 'agent_device_scroll': {
        const direction = requireString(input.args.direction, 'direction');
        if (!['up', 'down', 'left', 'right', 'top', 'bottom'].includes(direction)) {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported scroll direction.', {
            retryable: false,
          });
        }
        const args = ['scroll', direction];
        if (typeof input.args.amount === 'number')
          args.push(String(Math.max(1, Math.min(100, Math.trunc(input.args.amount)))));
        return {
          provider: 'agent-device',
          interaction: record,
          result: bounded(await runSessionCommand(input, record, args, 'AGENT_DEVICE_SCROLL_FAILED')),
        };
      }
      case 'agent_device_swipe': {
        const coordinate = (name: 'x1' | 'y1' | 'x2' | 'y2'): number => {
          const value = input.args[name];
          if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 16_384) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              `${name} must be an integer screen coordinate from 0 to 16384.`,
              { retryable: false },
            );
          }
          return value;
        };
        const x1 = coordinate('x1'),
          y1 = coordinate('y1'),
          x2 = coordinate('x2'),
          y2 = coordinate('y2');
        const args = ['gesture', 'pan', String(x1), String(y1), String(x2 - x1), String(y2 - y1)];
        if (input.args.duration_ms !== undefined) {
          const duration = input.args.duration_ms;
          if (typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration < 1 || duration > 5_000) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              'duration_ms must be an integer from 1 to 5000.',
              { retryable: false },
            );
          }
          args.push(String(duration));
        }
        return {
          provider: 'agent-device',
          interaction: record,
          result: bounded(await runSessionCommand(input, record, args, 'AGENT_DEVICE_SWIPE_FAILED')),
        };
      }
      case 'agent_device_screenshot': {
        const label = sanitize(optionalString(input.args.label) ?? 'screenshot');
        const simulatorCapture =
          record.provider === SIMULATOR_PROVIDER &&
          input.args.overlay_refs !== true &&
          input.args.max_size === undefined;
        if (simulatorCapture || input.args.display !== undefined) {
          if (record.provider !== SIMULATOR_PROVIDER) {
            if (input.args.display !== undefined) {
              throw new AssistantPluginError(
                'PLUGIN_ACTION_ARGUMENT_INVALID',
                'display is supported only for Simulator sessions.',
                { retryable: false },
              );
            }
          } else if (
            input.args.display !== undefined &&
            (!Number.isInteger(input.args.display) ||
              (input.args.display as number) < 0 ||
              (input.args.display as number) > 16)
          ) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              'display must be a Simulator display ID from 0 to 16.',
              { retryable: false },
            );
          }
          if (
            input.args.display !== undefined &&
            (input.args.overlay_refs === true || input.args.max_size !== undefined)
          ) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              'A display-addressed Simulator screenshot cannot use agent-device overlays or resizing.',
              { retryable: false },
            );
          }
          // Simulator screenshots use the existing simctl authority by default.
          // agent-device remains the opt-in path for overlay/resize features.
          const captured = iosSimulatorScreenshot(
            {
              repoId: input.repoId,
              canonicalRoot: input.repoRoot,
              activeCheckoutId: 'active',
            } as RepositoryRecord,
            {
              udid: record.targetId,
              label,
              display: input.args.display as number | undefined,
              artifactRoot: artifactDir(input, record.interactionId),
            },
          );
          if (!('absolutePath' in captured) || typeof captured.absolutePath !== 'string') {
            throw new AssistantPluginError('AGENT_DEVICE_SCREENSHOT_FAILED', 'Simulator screenshot failed.', {
              retryable: false,
            });
          }
          return {
            provider: 'agent-device',
            interaction: record,
            result: bounded(captured),
            artifactCandidates: [
              { kind: 'ios_agent_device_screenshot', mediaType: 'image/png', path: captured.absolutePath },
            ],
          };
        }
        const path = join(
          artifactDir(input, record.interactionId),
          `${label}-${getIosAgentDeviceHooks().now().getTime()}.png`,
        );
        const args = ['screenshot', path];
        if (input.args.overlay_refs === true) args.push('--overlay-refs');
        if (typeof input.args.max_size === 'number')
          args.push('--max-size', String(Math.max(320, Math.min(4_096, Math.trunc(input.args.max_size)))));
        const result = await runSessionCommand(input, record, args, 'AGENT_DEVICE_SCREENSHOT_FAILED');
        if (!existsSync(path)) {
          return failSession(
            input,
            record,
            new AssistantPluginError(
              'AGENT_DEVICE_SCREENSHOT_MISSING',
              'agent-device succeeded without creating the requested screenshot.',
              { retryable: false },
            ),
          );
        }
        return {
          provider: 'agent-device',
          interaction: record,
          result: bounded(result),
          artifactCandidates: [{ kind: 'ios_agent_device_screenshot', mediaType: 'image/png', path }],
        };
      }
      case 'agent_device_events': {
        const args = ['events'];
        if (typeof input.args.limit === 'number')
          args.push(String(Math.max(1, Math.min(200, Math.trunc(input.args.limit)))));
        const cursor = optionalString(input.args.cursor);
        if (cursor) args.push(cursor);
        const result = await runSessionCommand(input, record, args, 'AGENT_DEVICE_EVENTS_FAILED', 30_000);
        return { provider: 'agent-device', interaction: record, result: bounded(redactEventEvidence(result)) };
      }
      case 'agent_device_close': {
        // A terminal Forge record is not proof that the provider daemon/Runner is
        // gone. Reconcile the exact provider session even for failed/unknown/closed
        // records so explicit close cannot strand XCTest resources (#735).
        return await serializeInteractionCommand(
          input,
          record,
          async (current) => {
            const args = ['close'];
            if (current.provider === SIMULATOR_PROVIDER && input.args.shutdown_simulator === true) {
              args.push('--shutdown');
            }
            patchInteractionSession(input.repoRoot, current.provider, current.interactionId, { status: 'closing' });
            try {
              const closedProvider = await closeProviderSession(input, current, args);
              const providerAbsent =
                closedProvider.providerAlreadyAbsent || (await providerSessionConfirmedAbsent(input, current));
              if (!providerAbsent) {
                throw new AssistantPluginError(
                  'AGENT_DEVICE_CLEANUP_UNVERIFIED',
                  'The provider accepted close but still reports the session or cannot verify its absence; ownership remains fenced.',
                  {
                    retryable: true,
                    details: { interactionId: current.interactionId, sessionId: current.sessionId },
                  },
                );
              }
              const closed =
                patchInteractionSession(input.repoRoot, current.provider, current.interactionId, {
                  status: 'closed',
                }) ?? current;
              if (current.provider === DEVICE_PROVIDER) {
                releaseIosDeviceOwnership(
                  input.controllerHome,
                  current.owner.repoId,
                  current.interactionId,
                  current.targetId,
                );
              }
              releaseSimulatorInteractionLease(input, current);
              reclaimClosedSimulatorInteractionState(input, current);
              return {
                provider: 'agent-device',
                interaction: closed,
                result: bounded(closedProvider.result),
                providerAlreadyAbsent: closedProvider.providerAlreadyAbsent,
              };
            } catch (error) {
              const normalized = toAssistantPluginError(error, {
                code: 'AGENT_DEVICE_CLEANUP_FAILED',
                message: 'The provider session could not be confirmed closed.',
                retryable: true,
              });
              patchInteractionSession(input.repoRoot, current.provider, current.interactionId, {
                status: 'closing',
                error: { code: normalized.code, message: normalized.message },
              });
              throw normalized;
            }
          },
          { allowTerminal: true },
        );
      }
      default:
        throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `ios/${input.actionId} is not supported.`, {
          retryable: false,
        });
    }
  } finally {
    releaseIdleSimulatorInteractionLeaseIfQuiescent(input, record);
  }
}
