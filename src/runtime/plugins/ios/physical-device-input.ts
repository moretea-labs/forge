import { performance } from 'perf_hooks';
import { AssistantPluginError, toAssistantPluginError } from '../errors';
import type { InteractionSessionRecord } from '../interaction-session';
import type { AssistantPluginActionExecutionInput } from '../types';
import { executeRemoteXpcHidInput, REMOTE_XPC_HID_ROTATIONS, type RemoteXpcHidRotation } from './remote-xpc-hid';

function optionalHidRotation(value: unknown): RemoteXpcHidRotation | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && (REMOTE_XPC_HID_ROTATIONS as readonly string[]).includes(value)) {
    return value as RemoteXpcHidRotation;
  }
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    `Unsupported rotation: ${String(value)}. Expected one of ${REMOTE_XPC_HID_ROTATIONS.join(', ')}.`,
    { retryable: false },
  );
}
import {
  bounded,
  type DisplayGeometry,
  optionalString,
  physicalInputBatchSteps,
  requireFiniteNumber,
  requireString,
  validatePhysicalInputBatchCoordinates,
} from './physical-device-validation';
import {
  appendEvent,
  elapsedMs,
  finishTimedResult,
  objectValue,
  type PhysicalSessionState,
  recordTiming,
  type TimingStages,
} from './physical-device-runtime';
import { requireSessionUnlocked, sessionDisplayGeometry } from './physical-device-coredevice';
import {
  consumePhysicalScreenObservation,
  optionalPostActionCapture,
  recentScreenshotObservation,
  requireObservedPhysicalTargetForeground,
  resolvePhysicalBatchForegroundObservation,
  waitPhysicalInputBatch,
} from './physical-device-observation';

export async function executePhysicalDeviceObservedInput(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  state: PhysicalSessionState,
  actionStartedAt: number,
  timingStages: TimingStages,
): Promise<Record<string, unknown>> {
  const lockStartedAt = performance.now();
  const unlock = await requireSessionUnlocked(input, state);
  recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
  if (!state.device.udid)
    throw new AssistantPluginError(
      'IOS_HID_UDID_MISSING',
      'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
      { retryable: false },
    );
  const observationId = requireString(input.args.observation_id, 'observation_id');
  const observationStartedAt = performance.now();
  const { observation, ageMs } = recentScreenshotObservation(state, observationId);
  recordTiming(timingStages, 'screenObservation', observationStartedAt, true);
  const displayStartedAt = performance.now();
  const geometry = await sessionDisplayGeometry(input, state);
  recordTiming(timingStages, 'displayInfo', displayStartedAt, geometry.cached);
  const display = geometry.display;
  const x = requireFiniteNumber(input.args.x, 'x');
  const y = requireFiniteNumber(input.args.y, 'y');
  const swipe = input.actionId === 'physical_device_observed_swipe';
  const x2 = swipe ? requireFiniteNumber(input.args.to_x, 'to_x') : undefined;
  const y2 = swipe ? requireFiniteNumber(input.args.to_y, 'to_y') : undefined;
  const durationMs = swipe && typeof input.args.duration_ms === 'number' ? Math.trunc(input.args.duration_ms) : 250;
  const rotation = optionalHidRotation(input.args.rotation);
  consumePhysicalScreenObservation(input, state);
  const hidStartedAt = performance.now();
  const result = await executeRemoteXpcHidInput({
    controllerHome: input.controllerHome,
    deviceIdentifier: state.device.identifier,
    udid: state.device.udid,
    width: display.width,
    height: display.height,
    ...(rotation ? { rotation } : {}),
    action: swipe ? 'swipe' : 'tap',
    x,
    y,
    ...(swipe ? { x2, y2, durationMs } : {}),
  });
  timingStages.hidWorkerReady = {
    ms: result.timings.workerStartupMs + result.timings.workerReadyMs,
    cached: result.reusedWorker,
  };
  timingStages.hidWriteAck = { ms: result.timings.hidMs ?? result.timings.requestMs, cached: false };
  timingStages.hidRequestTotal = { ms: elapsedMs(hidStartedAt), cached: result.reusedWorker };
  appendEvent(input, record.interactionId, swipe ? 'observed_swipe' : 'observed_tap', {
    requestId: input.requestId,
    observationId: observation.observationId,
    observationAgeMs: ageMs,
    x,
    y,
    ...(swipe ? { x2, y2, durationMs } : {}),
    reusedWorker: result.reusedWorker,
  });
  const nextObservation =
    input.args.capture_after === true
      ? await optionalPostActionCapture(input, state, swipe ? 'swipe' : 'tap', timingStages, 250)
      : {};
  return finishTimedResult(actionStartedAt, timingStages, {
    ...nextObservation,
    provider: 'coredevice',
    inputBackend: 'remote-xpc-hid',
    interaction: record,
    display,
    result: bounded(result),
    observationConsumed: true,
  });
}

export async function executePhysicalDeviceBatch(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  state: PhysicalSessionState,
  actionStartedAt: number,
  timingStages: TimingStages,
): Promise<Record<string, unknown>> {
  const lockStartedAt = performance.now();
  const unlock = await requireSessionUnlocked(input, state);
  recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
  if (!state.device.udid)
    throw new AssistantPluginError(
      'IOS_HID_UDID_MISSING',
      'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
      { retryable: false },
    );
  const rotation = optionalHidRotation(input.args.rotation);
  const steps = physicalInputBatchSteps(input.args.steps);
  let display: DisplayGeometry | undefined;
  if (steps.some((step) => step.kind === 'tap' || step.kind === 'swipe')) {
    const displayStartedAt = performance.now();
    const geometry = await sessionDisplayGeometry(input, state);
    recordTiming(timingStages, 'displayInfo', displayStartedAt, geometry.cached);
    display = geometry.display;
  }
  validatePhysicalInputBatchCoordinates(steps, display);
  const foregroundStartedAt = performance.now();
  const observationId =
    input.args.observation_id === undefined ? undefined : requireString(input.args.observation_id, 'observation_id');
  const foreground = resolvePhysicalBatchForegroundObservation(state, observationId);
  const foregroundObservation = foreground.foregroundObservation;
  recordTiming(timingStages, 'foregroundObservation', foregroundStartedAt, true);
  consumePhysicalScreenObservation(input, state);
  const batchStartedAt = performance.now();
  const completed: Array<Record<string, unknown>> = [];
  let completedMutations = 0;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    try {
      if (step.kind === 'wait') {
        await waitPhysicalInputBatch(step.durationMs ?? 0, input.signal);
        completed.push({ index, kind: step.kind, durationMs: step.durationMs ?? 0 });
        continue;
      }
      let result: Awaited<ReturnType<typeof executeRemoteXpcHidInput>>;
      if (step.kind === 'tap') {
        result = await executeRemoteXpcHidInput({
          controllerHome: input.controllerHome,
          deviceIdentifier: state.device.identifier,
          udid: state.device.udid,
          width: display?.width,
          height: display?.height,
          ...(rotation ? { rotation } : {}),
          action: 'tap',
          x: step.x,
          y: step.y,
        });
      } else if (step.kind === 'swipe') {
        result = await executeRemoteXpcHidInput({
          controllerHome: input.controllerHome,
          deviceIdentifier: state.device.identifier,
          udid: state.device.udid,
          width: display?.width,
          height: display?.height,
          ...(rotation ? { rotation } : {}),
          action: 'swipe',
          x: step.x,
          y: step.y,
          x2: step.toX,
          y2: step.toY,
          durationMs: step.durationMs,
        });
      } else {
        result = await executeRemoteXpcHidInput({
          controllerHome: input.controllerHome,
          deviceIdentifier: state.device.identifier,
          udid: state.device.udid,
          action: 'type',
          text: step.text,
          textMode: step.textMode,
          replaceExisting: step.replaceExisting,
        });
      }
      completedMutations += 1;
      completed.push({
        index,
        kind: step.kind,
        reusedWorker: result.reusedWorker,
        requestMs: result.timings.requestMs,
        hidMs: result.timings.hidMs,
        ...(step.kind === 'type' ? { inputMode: objectValue(result.result).inputMode } : {}),
      });
    } catch (error) {
      const normalized = toAssistantPluginError(error, {
        code: 'IOS_HID_BATCH_FAILED',
        message: `Physical iOS input batch failed at step ${index}.`,
        retryable: false,
      });
      const eventStartedAt = performance.now();
      const causeDetails =
        normalized.details && typeof normalized.details === 'object' && !Array.isArray(normalized.details)
          ? (normalized.details as Record<string, unknown>)
          : {};
      const retryWholeBatch = completedMutations === 0 && causeDetails.mutationDispatched === false;
      const causePhase = typeof causeDetails.phase === 'string' ? causeDetails.phase : undefined;
      const causeMutationDispatched =
        typeof causeDetails.mutationDispatched === 'boolean' ? causeDetails.mutationDispatched : undefined;
      const causeMessage = normalized.message.startsWith(`${normalized.code}: `)
        ? normalized.message.slice(normalized.code.length + 2, normalized.code.length + 514)
        : normalized.message.slice(0, 512);
      appendEvent(input, record.interactionId, 'batch_failed', {
        requestId: input.requestId,
        failedStepIndex: index,
        failedStepKind: step.kind,
        completedSteps: completed.length,
        completedMutations,
        retryWholeBatch,
        causeCode: normalized.code,
        ...(causePhase ? { causePhase } : {}),
        ...(causeMutationDispatched === undefined ? {} : { mutationDispatched: causeMutationDispatched }),
        causeMessage,
      });
      recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
      throw new AssistantPluginError(
        'IOS_HID_BATCH_FAILED',
        retryWholeBatch
          ? `Physical iOS input batch stopped at step ${index} before any HID mutation was sent; retrying the whole batch is safe.`
          : `Physical iOS input batch stopped at step ${index}; do not retry the whole batch because an earlier or in-flight step may already have mutated the app.`,
        {
          retryable: retryWholeBatch,
          details: {
            failedStepIndex: index,
            failedStepKind: step.kind,
            completedSteps: completed.length,
            completedMutations,
            retryWholeBatch,
            causeCode: normalized.code,
            ...(causePhase ? { causePhase } : {}),
            ...(causeMutationDispatched === undefined ? {} : { mutationDispatched: causeMutationDispatched }),
            causeMessage,
          },
        },
      );
    }
  }
  recordTiming(timingStages, 'hidBatchTotal', batchStartedAt, false);
  const eventStartedAt = performance.now();
  appendEvent(input, record.interactionId, 'batch_input', {
    requestId: input.requestId,
    stepCount: steps.length,
    mutationCount: completedMutations,
    kinds: steps.map((step) => step.kind),
  });
  recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
  const nextObservation =
    input.args.capture_after === true ? await optionalPostActionCapture(input, state, 'batch', timingStages, 250) : {};
  return finishTimedResult(actionStartedAt, timingStages, {
    ...nextObservation,
    provider: 'coredevice',
    inputBackend: 'remote-xpc-hid',
    interaction: record,
    ...(display ? { display } : {}),
    completed,
    foregroundObservation: {
      ...foregroundObservation,
      consumed: true,
      source: foreground.source,
      ...(foreground.screenshotAgeMs === undefined ? {} : { screenshotAgeMs: foreground.screenshotAgeMs }),
    },
    executionPlan: {
      foregroundActivations: 0,
      foregroundObservationChecks: 1,
      foregroundObservationSource: foreground.source,
      unlockChecks: unlock.cached ? 0 : 1,
      displayLookups: display ? 1 : 0,
      pluginRoundTrips: 1,
      runnerOwned: false,
    },
  });
}

export async function executePhysicalDeviceTap(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  state: PhysicalSessionState,
  actionStartedAt: number,
  timingStages: TimingStages,
): Promise<Record<string, unknown>> {
  const lockStartedAt = performance.now();
  const unlock = await requireSessionUnlocked(input, state);
  recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
  if (!state.device.udid)
    throw new AssistantPluginError(
      'IOS_HID_UDID_MISSING',
      'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
      { retryable: false },
    );
  const displayStartedAt = performance.now();
  const geometry = await sessionDisplayGeometry(input, state);
  recordTiming(timingStages, 'displayInfo', displayStartedAt, geometry.cached);
  const display = geometry.display;
  const x = requireFiniteNumber(input.args.x, 'x');
  const y = requireFiniteNumber(input.args.y, 'y');
  const rotation = optionalHidRotation(input.args.rotation);
  const foregroundStartedAt = performance.now();
  const foregroundObservation = requireObservedPhysicalTargetForeground(state);
  recordTiming(timingStages, 'foregroundObservation', foregroundStartedAt, true);
  consumePhysicalScreenObservation(input, state);
  const hidStartedAt = performance.now();
  const result = await executeRemoteXpcHidInput({
    controllerHome: input.controllerHome,
    deviceIdentifier: state.device.identifier,
    udid: state.device.udid,
    width: display.width,
    height: display.height,
    ...(rotation ? { rotation } : {}),
    action: 'tap',
    x,
    y,
  });
  timingStages.hidWorkerReady = {
    ms: result.timings.workerStartupMs + result.timings.workerReadyMs,
    cached: result.reusedWorker,
  };
  timingStages.hidWriteAck = { ms: result.timings.hidMs ?? result.timings.requestMs, cached: false };
  timingStages.hidRequestTotal = { ms: elapsedMs(hidStartedAt), cached: result.reusedWorker };
  const eventStartedAt = performance.now();
  appendEvent(input, record.interactionId, 'tap', {
    requestId: input.requestId,
    x,
    y,
    width: display.width,
    height: display.height,
    reusedWorker: result.reusedWorker,
  });
  recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
  return finishTimedResult(actionStartedAt, timingStages, {
    provider: 'coredevice',
    inputBackend: 'remote-xpc-hid',
    interaction: record,
    display,
    result: bounded(result),
    foregroundObservation: { ...foregroundObservation, consumed: true },
  });
}

export async function executePhysicalDeviceSwipe(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  state: PhysicalSessionState,
  actionStartedAt: number,
  timingStages: TimingStages,
): Promise<Record<string, unknown>> {
  const lockStartedAt = performance.now();
  const unlock = await requireSessionUnlocked(input, state);
  recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
  if (!state.device.udid)
    throw new AssistantPluginError(
      'IOS_HID_UDID_MISSING',
      'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
      { retryable: false },
    );
  const displayStartedAt = performance.now();
  const geometry = await sessionDisplayGeometry(input, state);
  recordTiming(timingStages, 'displayInfo', displayStartedAt, geometry.cached);
  const display = geometry.display;
  const x = requireFiniteNumber(input.args.x, 'x');
  const y = requireFiniteNumber(input.args.y, 'y');
  const x2 = requireFiniteNumber(input.args.to_x, 'to_x');
  const y2 = requireFiniteNumber(input.args.to_y, 'to_y');
  const durationMs = typeof input.args.duration_ms === 'number' ? Math.trunc(input.args.duration_ms) : 250;
  const rotation = optionalHidRotation(input.args.rotation);
  const foregroundStartedAt = performance.now();
  const foregroundObservation = requireObservedPhysicalTargetForeground(state);
  recordTiming(timingStages, 'foregroundObservation', foregroundStartedAt, true);
  consumePhysicalScreenObservation(input, state);
  const hidStartedAt = performance.now();
  const result = await executeRemoteXpcHidInput({
    controllerHome: input.controllerHome,
    deviceIdentifier: state.device.identifier,
    udid: state.device.udid,
    width: display.width,
    height: display.height,
    ...(rotation ? { rotation } : {}),
    action: 'swipe',
    x,
    y,
    x2,
    y2,
    durationMs,
  });
  timingStages.hidWorkerReady = {
    ms: result.timings.workerStartupMs + result.timings.workerReadyMs,
    cached: result.reusedWorker,
  };
  timingStages.hidWriteAck = { ms: result.timings.hidMs ?? result.timings.requestMs, cached: false };
  timingStages.hidRequestTotal = { ms: elapsedMs(hidStartedAt), cached: result.reusedWorker };
  const eventStartedAt = performance.now();
  appendEvent(input, record.interactionId, 'swipe', {
    requestId: input.requestId,
    from: [x, y],
    to: [x2, y2],
    durationMs,
    reusedWorker: result.reusedWorker,
  });
  recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
  return finishTimedResult(actionStartedAt, timingStages, {
    provider: 'coredevice',
    inputBackend: 'remote-xpc-hid',
    interaction: record,
    display,
    result: bounded(result),
    foregroundObservation: { ...foregroundObservation, consumed: true },
  });
}

export async function executePhysicalDeviceTypeText(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  state: PhysicalSessionState,
  actionStartedAt: number,
  timingStages: TimingStages,
): Promise<Record<string, unknown>> {
  const lockStartedAt = performance.now();
  const unlock = await requireSessionUnlocked(input, state);
  recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
  if (!state.device.udid)
    throw new AssistantPluginError(
      'IOS_HID_UDID_MISSING',
      'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
      { retryable: false },
    );
  const text = requireString(input.args.text, 'text');
  const textMode = optionalString(input.args.input_mode) ?? 'auto';
  if (!['auto', 'keys', 'pasteboard'].includes(textMode)) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Unsupported input_mode: ${textMode}.`, {
      retryable: false,
    });
  }
  const foregroundStartedAt = performance.now();
  const foregroundObservation = requireObservedPhysicalTargetForeground(state);
  recordTiming(timingStages, 'foregroundObservation', foregroundStartedAt, true);
  consumePhysicalScreenObservation(input, state);
  const hidStartedAt = performance.now();
  const result = await executeRemoteXpcHidInput({
    controllerHome: input.controllerHome,
    deviceIdentifier: state.device.identifier,
    udid: state.device.udid,
    action: 'type',
    text,
    textMode: textMode as 'auto' | 'keys' | 'pasteboard',
    replaceExisting: input.args.replace_existing === true,
  });
  timingStages.hidWorkerReady = {
    ms: result.timings.workerStartupMs + result.timings.workerReadyMs,
    cached: result.reusedWorker,
  };
  timingStages.hidWriteAck = { ms: result.timings.hidMs ?? result.timings.requestMs, cached: false };
  timingStages.hidRequestTotal = { ms: elapsedMs(hidStartedAt), cached: result.reusedWorker };
  const eventStartedAt = performance.now();
  appendEvent(input, record.interactionId, 'type_text', {
    requestId: input.requestId,
    length: text.length,
    reusedWorker: result.reusedWorker,
  });
  recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
  return finishTimedResult(actionStartedAt, timingStages, {
    provider: 'coredevice',
    inputBackend: 'remote-xpc-hid',
    interaction: record,
    result: bounded(result),
    text: '<redacted>',
    foregroundObservation: { ...foregroundObservation, consumed: true },
  });
}
