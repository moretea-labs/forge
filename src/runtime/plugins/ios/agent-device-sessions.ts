import { AssistantPluginError, toAssistantPluginError } from '../errors';
import { ensureIosDeviceOwnership, releaseIosDeviceOwnership } from '../ios-device-ownership';
import {
  acquireExecutionLeases,
  listActiveLeases,
  releaseExecutionLeases,
  renewExecutionLeases,
} from '../../resources/leases/store';
import { IOS_SIMULATOR_TEST_RESOURCE, iosSimulatorResourceKey } from '../../resources/claims/conflicts';
import {
  interactionAutomationEngine,
  isInteractionSessionActive,
  listInteractionSessions,
  patchInteractionSession,
  readInteractionSession,
  type InteractionSessionRecord,
} from '../interaction-session';
import type { AssistantPluginActionExecutionInput } from '../types';
import { compileBatchCommand, compileSnapshotCommand } from './agent-device-capabilities';
import { classifyAgentDeviceFailure, preserveSessionFailure } from './agent-device-failures';
import {
  agentDeviceProviderVersionsMatch,
  configuredAgentDeviceBackendMode,
  type AgentDeviceSnapshotRequest,
} from './agent-device-provider';
import {
  isTypedProviderUnavailable,
  TypedAgentDeviceReadProvider,
  typedAgentDeviceIdentity,
} from './agent-device-typed-provider';
import { MAX_BATCH_STEPS } from './agent-device-manifest';
import {
  DEVICE_PROVIDER,
  requireString,
  SIMULATOR_PROVIDER,
  type PreparedAgentDeviceBatch,
} from './agent-device-batch';
import {
  actionTimeoutError,
  capabilityProfile,
  effectiveCommandTimeout,
  executable,
  getIosAgentDeviceHooks,
  interactionCommandTails,
  parseJsonResult,
  PROVIDERS,
  reclaimClosedSimulatorInteractionState,
  redactExactText,
  remainingActionTimeout,
  requireDependency,
  runJsonAsync,
  runtimeStateDir,
  SESSION_EXPIRY_MS,
  sessionEnv,
  type CommandResult,
} from './agent-device-runtime';

export function isAgentDeviceInteraction(record: InteractionSessionRecord): boolean {
  return interactionAutomationEngine(record) === 'agent-device';
}

export function readAgentDeviceInteraction(
  repoRoot: string,
  interactionId: string,
): InteractionSessionRecord | undefined {
  for (const provider of PROVIDERS) {
    const record = readInteractionSession(repoRoot, provider, interactionId);
    if (record && isAgentDeviceInteraction(record)) return record;
  }
  return undefined;
}

export function listAgentDeviceInteractions(repoRoot: string): InteractionSessionRecord[] {
  return PROVIDERS.flatMap((provider) => listInteractionSessions(repoRoot, provider)).filter(isAgentDeviceInteraction);
}

// A paused Simulator interaction must not fence every repository's XCTest for
// the full two-hour physical-device session lifetime. Real activity renews it.
export const SIMULATOR_IDLE_TIMEOUT_MS = 10 * 60_000;
// The provider may still be finishing an admitted command when idle expiry hits.
const SIMULATOR_LEASE_CLEANUP_GRACE_MS = 4 * 60_000;

function simulatorInteractionLeaseOwner(record: InteractionSessionRecord): string {
  return `ios-agent-device:${record.interactionId}`;
}

function simulatorInteractionLeaseTtl(record: InteractionSessionRecord): number {
  const expiryMs = Date.parse(record.expiresAt);
  const remainingMs = Number.isFinite(expiryMs)
    ? expiryMs - getIosAgentDeviceHooks().now().getTime()
    : SESSION_EXPIRY_MS;
  return Math.max(5_000, remainingMs + SIMULATOR_LEASE_CLEANUP_GRACE_MS);
}

function simulatorInteractionLeaseRefs(input: AssistantPluginActionExecutionInput, record: InteractionSessionRecord) {
  const ownerJobId = simulatorInteractionLeaseOwner(record);
  const scoped = iosSimulatorResourceKey(record.targetId);
  return (
    listActiveLeases(input.controllerHome, record.owner.repoId)
      // A live session created before the upgrade may own the legacy global
      // resource. Renew that same receipt rather than minting a second owner.
      .filter(
        (lease) =>
          lease.ownerJobId === ownerJobId &&
          (lease.resourceKey === scoped || lease.resourceKey === IOS_SIMULATOR_TEST_RESOURCE),
      )
      .map((lease) => ({
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken,
        repoId: lease.repoId,
        resourceKey: lease.resourceKey,
        ownerIdentityDigest: lease.ownerIdentityDigest,
      }))
  );
}

export function ensureSimulatorInteractionLease(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
): void {
  if (record.provider !== SIMULATOR_PROVIDER) return;
  const ownerJobId = simulatorInteractionLeaseOwner(record);
  const ttlMs = simulatorInteractionLeaseTtl(record);
  const existing = simulatorInteractionLeaseRefs(input, record);
  if (existing.length > 0) {
    renewExecutionLeases(input.controllerHome, record.owner.repoId, ownerJobId, ttlMs, existing);
    return;
  }
  const acquisition = acquireExecutionLeases(
    input.controllerHome,
    record.owner.repoId,
    ownerJobId,
    [{ resourceKey: iosSimulatorResourceKey(record.targetId), mode: 'write' }],
    { ttlMs, visibility: 'durable' },
  );
  if (!acquisition.acquired) {
    throw new AssistantPluginError(
      'PLUGIN_RESOURCE_BUSY',
      'The selected iOS Simulator is already owned by another Forge XCTest/AgentDevice flow.',
      {
        retryable: true,
        details: {
          interactionId: record.interactionId,
          targetId: record.targetId,
          resourceKey: iosSimulatorResourceKey(record.targetId),
          blockers: acquisition.blockers,
        },
      },
    );
  }
}

export function releaseSimulatorInteractionLease(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
): void {
  if (record.provider !== SIMULATOR_PROVIDER) return;
  releaseExecutionLeases(input.controllerHome, record.owner.repoId, simulatorInteractionLeaseOwner(record));
}

export function releaseIdleSimulatorInteractionLease(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
): void {
  if (record.provider !== SIMULATOR_PROVIDER) return;
  const refs = simulatorInteractionLeaseRefs(input, record);
  // Preserve a pre-upgrade host-wide owner conservatively until explicit close or expiry.
  if (refs.some((lease) => lease.resourceKey === IOS_SIMULATOR_TEST_RESOURCE)) return;
  if (refs.some((lease) => lease.resourceKey === iosSimulatorResourceKey(record.targetId))) {
    releaseSimulatorInteractionLease(input, record);
  }
}

export function releaseIdleSimulatorInteractionLeaseIfQuiescent(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
): void {
  if (record.provider !== SIMULATOR_PROVIDER) return;
  // A queued or running command still depends on this interaction's lease.
  // The serializer releases the lease when the last admitted command exits.
  if (interactionCommandTails.has(interactionCommandKey(record))) return;
  const current = readAgentDeviceInteraction(input.repoRoot, record.interactionId);
  if (current?.status === 'waiting_for_user') releaseIdleSimulatorInteractionLease(input, current);
}

export function requireRecord(
  input: AssistantPluginActionExecutionInput,
  allowTerminal = false,
  ensureSimulatorLease = true,
): InteractionSessionRecord {
  const interactionId = requireString(input.args.interaction_id, 'interaction_id');
  const record = readAgentDeviceInteraction(input.repoRoot, interactionId);
  if (!record) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `Unknown iOS agent-device interaction: ${interactionId}`,
      { retryable: false },
    );
  }
  if (record.status === 'unknown' && !allowTerminal) {
    throw new AssistantPluginError(
      'AGENT_DEVICE_OUTCOME_UNKNOWN',
      'The previous device mutation has an unknown outcome. Do not retry it; explicitly close or reconcile this interaction first.',
      {
        retryable: false,
        details: { interactionId, status: record.status, sessionRetained: true },
      },
    );
  }
  if (!isInteractionSessionActive(record.status)) {
    if (allowTerminal) return record;
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `iOS agent-device interaction is ${record.status}.`,
      {
        retryable: false,
        details: { interactionId, status: record.status },
      },
    );
  }
  if (getIosAgentDeviceHooks().now().getTime() >= Date.parse(record.expiresAt)) {
    if (record.provider === SIMULATOR_PROVIDER) ensureSimulatorInteractionLease(input, record);
    const closed = bestEffortClose(input, record);
    patchInteractionSession(
      input.repoRoot,
      record.provider,
      interactionId,
      closed
        ? {
            status: 'failed',
            error: {
              code: 'AGENT_DEVICE_SESSION_EXPIRED',
              message: 'The agent-device session expired and was closed.',
            },
          }
        : {
            status: 'closing',
            error: {
              code: 'AGENT_DEVICE_CLEANUP_FAILED',
              message: 'The expired agent-device session could not be closed; ownership remains fenced.',
            },
          },
    );
    if (closed) {
      if (record.provider === DEVICE_PROVIDER)
        releaseIosDeviceOwnership(input.controllerHome, record.owner.repoId, interactionId, record.targetId);
      releaseSimulatorInteractionLease(input, record);
    }
    throw new AssistantPluginError(
      closed ? 'AGENT_DEVICE_SESSION_EXPIRED' : 'AGENT_DEVICE_CLEANUP_FAILED',
      closed
        ? 'The agent-device session expired and was closed.'
        : 'The expired agent-device session could not be closed; retry agent_device_close.',
      { retryable: !closed },
    );
  }
  if (record.provider === SIMULATOR_PROVIDER) {
    const expiresAt = new Date(getIosAgentDeviceHooks().now().getTime() + SIMULATOR_IDLE_TIMEOUT_MS).toISOString();
    if (ensureSimulatorLease) ensureSimulatorInteractionLease(input, { ...record, expiresAt });
    return patchInteractionSession(input.repoRoot, record.provider, interactionId, { expiresAt }) ?? record;
  }
  if (record.provider === DEVICE_PROVIDER) {
    const ownership = ensureIosDeviceOwnership(input.controllerHome, input.repoId, interactionId, record.targetId);
    if (!ownership.acquired) {
      throw new AssistantPluginError(
        'PLUGIN_RESOURCE_BUSY',
        'The selected iPhone is already owned by another active Forge interaction.',
        {
          retryable: true,
          details: { interactionId, targetId: record.targetId, blocker: ownership.blocker },
        },
      );
    }
    const active = patchInteractionSession(input.repoRoot, record.provider, interactionId, {
      expiresAt: new Date(getIosAgentDeviceHooks().now().getTime() + SESSION_EXPIRY_MS).toISOString(),
    });
    if (active) return active;
  }
  return record;
}

function providerErrorCode(result: CommandResult): string | undefined {
  try {
    const parsed = JSON.parse(result.stdout.trim()) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === 'string' ? parsed.error.code : undefined;
  } catch {
    return undefined;
  }
}

function providerSessionAlreadyAbsent(result: CommandResult): boolean {
  return providerErrorCode(result) === 'SESSION_NOT_FOUND';
}

export function bestEffortClose(input: AssistantPluginActionExecutionInput, record: InteractionSessionRecord): boolean {
  const result = getIosAgentDeviceHooks().runCommand(
    executable(input.repoRoot),
    ['close', '--session', record.sessionId, '--platform', 'ios', '--json'],
    {
      cwd: input.repoRoot,
      timeoutMs: 30_000,
      env: sessionEnv(input, record),
    },
  );
  if (providerSessionAlreadyAbsent(result)) {
    reclaimClosedSimulatorInteractionState(input, record);
    return true;
  }
  if (!result.ok) return false;
  try {
    const parsed = JSON.parse(result.stdout.trim()) as { success?: unknown };
    if (parsed.success !== true) return false;
  } catch {
    return false;
  }
  // A successful close response is not proof that its daemon/Runner released
  // the provider session. Preserve the existing Forge interaction owner until
  // the same scoped provider inventory confirms that session is absent.
  const inventory = getIosAgentDeviceHooks().runCommand(
    executable(input.repoRoot),
    ['session', '--platform', 'ios', '--json'],
    {
      cwd: input.repoRoot,
      timeoutMs: 10_000,
      env: sessionEnv(input, record),
    },
  );
  const absent = providerSessionAbsentFromInventory(inventory, record.sessionId);
  if (absent) reclaimClosedSimulatorInteractionState(input, record);
  return absent;
}

/** A Forge interaction is not live authority after its provider session is gone.
 * Confirm absence through the provider's scoped state directory; a failed or
 * unfamiliar response must not take ownership from a possibly live session.
 */
function providerSessionAbsentFromInventory(result: CommandResult, sessionId: string): boolean {
  if (!result.ok) return false;
  try {
    const response = JSON.parse(result.stdout) as { success?: unknown; data?: { sessions?: unknown } };
    if (response.success !== true || !Array.isArray(response.data?.sessions)) return false;
    const ids = response.data.sessions.map((entry): string | undefined => {
      if (typeof entry === 'string') return entry;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
      const value = entry as Record<string, unknown>;
      return [value.session, value.sessionId, value.name, value.id].find(
        (item): item is string => typeof item === 'string' && item.length > 0,
      );
    });
    return ids.every((id) => id !== undefined && id !== sessionId);
  } catch {
    return false;
  }
}

export async function providerSessionConfirmedAbsent(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
): Promise<boolean> {
  const result = await getIosAgentDeviceHooks().runCommandAsync(
    executable(input.repoRoot),
    ['session', '--platform', 'ios', '--json'],
    {
      cwd: input.repoRoot,
      env: sessionEnv(input, record),
      timeoutMs: effectiveCommandTimeout(input, 10_000),
      signal: input.signal,
    },
  );
  return providerSessionAbsentFromInventory(result, record.sessionId);
}

export async function closeProviderSession(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  args: string[],
): Promise<{ result: Record<string, unknown>; providerAlreadyAbsent: boolean }> {
  const commandResult = await getIosAgentDeviceHooks().runCommandAsync(
    executable(input.repoRoot),
    [...args, '--session', record.sessionId, '--platform', 'ios', '--json'],
    {
      cwd: input.repoRoot,
      timeoutMs: effectiveCommandTimeout(input, 60_000),
      env: sessionEnv(input, record),
      signal: input.signal,
    },
  );
  if (providerSessionAlreadyAbsent(commandResult)) {
    return {
      providerAlreadyAbsent: true,
      result: { success: true, data: { alreadyClosed: true, providerCode: 'SESSION_NOT_FOUND' } },
    };
  }
  return {
    providerAlreadyAbsent: false,
    result: parseJsonResult(commandResult, 'AGENT_DEVICE_CLOSE_FAILED'),
  };
}

export function reconcileExpiredSessions(input: AssistantPluginActionExecutionInput): void {
  const nowMs = getIosAgentDeviceHooks().now().getTime();
  for (const record of listAgentDeviceInteractions(input.repoRoot)) {
    if (!isInteractionSessionActive(record.status) || nowMs < Date.parse(record.expiresAt)) continue;
    if (record.provider === SIMULATOR_PROVIDER) ensureSimulatorInteractionLease(input, record);
    const closed = bestEffortClose(input, record);
    patchInteractionSession(
      input.repoRoot,
      record.provider,
      record.interactionId,
      closed
        ? {
            status: 'failed',
            error: {
              code: 'AGENT_DEVICE_SESSION_EXPIRED',
              message: 'The agent-device session expired and was closed before opening another session.',
            },
          }
        : {
            status: 'closing',
            error: {
              code: 'AGENT_DEVICE_CLEANUP_FAILED',
              message: 'The expired agent-device session could not be closed; ownership remains fenced.',
            },
          },
    );
    if (closed) {
      if (record.provider === DEVICE_PROVIDER)
        releaseIosDeviceOwnership(input.controllerHome, record.owner.repoId, record.interactionId, record.targetId);
      releaseSimulatorInteractionLease(input, record);
    }
  }
}

export function failSession(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  error: unknown,
): never {
  const closed = bestEffortClose(input, record);
  const normalized = toAssistantPluginError(error, {
    code: 'AGENT_DEVICE_COMMAND_FAILED',
    message: 'The agent-device command failed.',
    retryable: false,
  });
  patchInteractionSession(
    input.repoRoot,
    record.provider,
    record.interactionId,
    closed
      ? {
          status: 'failed',
          error: { code: normalized.code, message: normalized.message },
        }
      : {
          status: 'closing',
          error: {
            code: 'AGENT_DEVICE_CLEANUP_FAILED',
            message: `${normalized.message}; cleanup failed and ownership remains fenced.`,
          },
        },
  );
  if (closed) {
    if (record.provider === DEVICE_PROVIDER)
      releaseIosDeviceOwnership(input.controllerHome, record.owner.repoId, record.interactionId, record.targetId);
    releaseSimulatorInteractionLease(input, record);
  }
  if (!closed) {
    throw new AssistantPluginError(
      'AGENT_DEVICE_CLEANUP_FAILED',
      'The agent-device action failed and its session could not be closed; retry agent_device_close.',
      {
        retryable: true,
        details: { originalCode: normalized.code, interactionId: record.interactionId },
      },
    );
  }
  throw normalized;
}

export function fenceUnknownSession(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  error: unknown,
): never {
  const normalized = toAssistantPluginError(error, {
    code: 'AGENT_DEVICE_COMMAND_FAILED',
    message: 'The agent-device mutation ended without a trustworthy outcome.',
    retryable: false,
  });
  patchInteractionSession(input.repoRoot, record.provider, record.interactionId, {
    status: 'unknown',
    error: {
      code: 'AGENT_DEVICE_OUTCOME_UNKNOWN',
      message: 'A device mutation may have completed, but the provider did not return trustworthy completion evidence.',
    },
  });
  throw new AssistantPluginError(
    'AGENT_DEVICE_OUTCOME_UNKNOWN',
    'The device mutation may have completed, but its outcome is unknown. Do not retry it; explicitly close or reconcile this interaction first.',
    {
      retryable: false,
      details: {
        originalCode: normalized.code,
        interactionId: record.interactionId,
        outcome: 'unknown',
        sessionRetained: true,
      },
    },
  );
}

function isPotentiallyMutatingAgentDeviceCommand(args: string[]): boolean {
  return ['press', 'fill', 'scroll', 'swipe', 'gesture', 'keyboard', 'back', 'batch'].includes(args[0] ?? '');
}

export function failWorkflowSession(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  error: unknown,
  keepSession: boolean,
): never {
  const classification = classifyAgentDeviceFailure(error);
  if (keepSession && classification.disposition === 'preserve_session') return preserveSessionFailure(error);
  if (classification.disposition === 'fence_unknown') return fenceUnknownSession(input, record, error);
  return failSession(input, record, error);
}

function interactionCommandKey(record: InteractionSessionRecord): string {
  return `${record.provider}:${record.interactionId}`;
}

function interactionCancelledError(): AssistantPluginError {
  return new AssistantPluginError(
    'AGENT_DEVICE_COMMAND_CANCELLED',
    'The agent-device action was cancelled before it acquired the interaction session.',
    {
      retryable: true,
    },
  );
}

async function waitForInteractionTurn(
  previous: Promise<void>,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<void> {
  if (signal?.aborted) throw interactionCancelledError();
  if (timeoutMs !== undefined && timeoutMs <= 0) {
    throw actionTimeoutError('The agent-device action timed out while waiting for the interaction session.');
  }
  if (!signal && timeoutMs === undefined) {
    await previous.catch(() => undefined);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      signal?.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(interactionCancelledError()));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timeoutHandle = setTimeout(
        () =>
          finish(() =>
            reject(actionTimeoutError('The agent-device action timed out while waiting for the interaction session.')),
          ),
        Math.max(1, timeoutMs),
      );
      timeoutHandle.unref?.();
    }
    void previous.catch(() => undefined).then(() => finish(resolve));
  });
}

export async function serializeInteractionCommand<T>(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  command: (current: InteractionSessionRecord) => Promise<T>,
  options: { allowTerminal?: boolean } = {},
): Promise<T> {
  const key = interactionCommandKey(record);
  const previous = interactionCommandTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  interactionCommandTails.set(key, tail);
  try {
    // The admitted command owns the scoped Simulator lease from queue entry
    // through its own exit, so a preceding action cannot release it early.
    if (record.provider === SIMULATOR_PROVIDER) ensureSimulatorInteractionLease(input, record);
    await waitForInteractionTurn(previous, input.signal, remainingActionTimeout(input));
    if (input.signal?.aborted) throw interactionCancelledError();
    const current = readAgentDeviceInteraction(input.repoRoot, record.interactionId);
    if (!current || current.sessionId !== record.sessionId) {
      throw new AssistantPluginError(
        'AGENT_DEVICE_SESSION_NOT_ACTIVE',
        'The interaction session changed or disappeared while this command was queued.',
        {
          retryable: false,
          details: { interactionId: record.interactionId, status: current?.status ?? 'missing' },
        },
      );
    }
    if (current.status === 'unknown' && options.allowTerminal !== true) {
      throw new AssistantPluginError(
        'AGENT_DEVICE_OUTCOME_UNKNOWN',
        'The previous device mutation has an unknown outcome. Do not retry it; explicitly close or reconcile this interaction first.',
        {
          retryable: false,
          details: { interactionId: record.interactionId, status: current.status, sessionRetained: true },
        },
      );
    }
    if (!isInteractionSessionActive(current.status) && options.allowTerminal !== true) {
      throw new AssistantPluginError(
        'AGENT_DEVICE_SESSION_NOT_ACTIVE',
        'The interaction session became terminal while this command was queued.',
        {
          retryable: false,
          details: { interactionId: record.interactionId, status: current.status },
        },
      );
    }
    return await command(current);
  } finally {
    release();
    if (interactionCommandTails.get(key) === tail) {
      // Only the last admitted command may release an idle interaction's lease.
      if (record.provider === SIMULATOR_PROVIDER) {
        const latest = readAgentDeviceInteraction(input.repoRoot, record.interactionId);
        if (latest?.status === 'waiting_for_user') releaseIdleSimulatorInteractionLease(input, latest);
      }
      void tail.finally(() => {
        if (interactionCommandTails.get(key) === tail) interactionCommandTails.delete(key);
      });
    }
  }
}

export async function runSessionCommand(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  args: string[],
  failureCode: string,
  timeoutMs = 60_000,
): Promise<Record<string, unknown>> {
  return serializeInteractionCommand(input, record, async () => {
    try {
      return await runJsonAsync(input, [...args, '--session', record.sessionId, '--platform', 'ios', '--json'], {
        record,
        timeoutMs,
        failureCode,
      });
    } catch (error) {
      const classification = classifyAgentDeviceFailure(error);
      if (classification.disposition === 'preserve_session') {
        return preserveSessionFailure(error);
      }
      if (classification.disposition === 'fence_unknown' && isPotentiallyMutatingAgentDeviceCommand(args)) {
        return fenceUnknownSession(input, record, error);
      }
      return failSession(input, record, error);
    }
  });
}

export async function runSessionCommandAttempt(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  args: string[],
  failureCode: string,
  timeoutMs = 60_000,
): Promise<Record<string, unknown>> {
  return serializeInteractionCommand(input, record, async () =>
    runJsonAsync(input, [...args, '--session', record.sessionId, '--platform', 'ios', '--json'], {
      record,
      timeoutMs,
      failureCode,
    }),
  );
}

function boundedProviderTimeout(input: AssistantPluginActionExecutionInput, requested: number): number {
  const remaining = remainingActionTimeout(input);
  if (remaining !== undefined && remaining <= 0) throw actionTimeoutError();
  return Math.max(1, Math.min(requested, remaining ?? requested));
}

async function executeSessionSnapshotBackend(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  request: AgentDeviceSnapshotRequest,
  failureCode: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const mode = configuredAgentDeviceBackendMode();
  let backendFallbackReason: 'typed_unavailable' | 'typed_cli_version_mismatch' | undefined;
  let fallbackTypedVersion: string | undefined;
  let fallbackCliVersion: string | undefined;
  if (mode !== 'cli') {
    const dependency = requireDependency(input.repoRoot);
    const typed = new TypedAgentDeviceReadProvider(typedAgentDeviceIdentity({ repoRoot: input.repoRoot }));
    const versionsMatch = agentDeviceProviderVersionsMatch(typed.identity.version, dependency.detectedVersion);
    if (typed.identity.available && !versionsMatch) {
      fallbackTypedVersion = typed.identity.version;
      fallbackCliVersion = dependency.detectedVersion;
      if (mode === 'typed') {
        throw new AssistantPluginError(
          'AGENT_DEVICE_TYPED_PROVIDER_VERSION_MISMATCH',
          `The typed agent-device module (${typed.identity.version ?? 'unknown'}) does not match the active CLI (${dependency.detectedVersion ?? 'unknown'}).`,
          {
            retryable: false,
            details: {
              providerBackend: 'typed',
              providerCode: 'UNSUPPORTED_OPERATION',
              typedVersion: typed.identity.version,
              cliVersion: dependency.detectedVersion,
            },
          },
        );
      }
      backendFallbackReason = 'typed_cli_version_mismatch';
    } else if (typed.identity.available || mode === 'typed') {
      try {
        return (await typed.snapshot(
          {
            stateDir: runtimeStateDir(input, record),
            session: record.sessionId,
            platform: 'ios',
            requestId: input.requestId,
            cwd: input.repoRoot,
            timeoutMs: boundedProviderTimeout(input, timeoutMs),
          },
          request,
        )) as unknown as Record<string, unknown>;
      } catch (error) {
        if (mode === 'auto' && isTypedProviderUnavailable(error)) {
          // The optional package was removed or became unloadable after the
          // synchronous status probe. CLI remains the compatibility fallback.
          backendFallbackReason = 'typed_unavailable';
          fallbackTypedVersion = typed.identity.version;
          fallbackCliVersion = dependency.detectedVersion;
        } else if (isTypedProviderUnavailable(error)) {
          throw new AssistantPluginError(
            'AGENT_DEVICE_TYPED_PROVIDER_UNAVAILABLE',
            error instanceof Error ? error.message : 'The typed agent-device provider is unavailable.',
            {
              retryable: false,
              details: {
                providerBackend: 'typed',
                sessionPreserved: true,
                identity: typed.identity,
              },
            },
          );
        } else {
          throw error;
        }
      }
    } else if (mode === 'auto') {
      backendFallbackReason = 'typed_unavailable';
      fallbackTypedVersion = typed.identity.version;
      fallbackCliVersion = dependency.detectedVersion;
    }
  }

  const args = compileSnapshotCommand(capabilityProfile(input.repoRoot), request);
  const result = await runJsonAsync(input, [...args, '--session', record.sessionId, '--platform', 'ios', '--json'], {
    record,
    timeoutMs,
    failureCode,
  });
  return {
    ...result,
    provider: 'cli',
    ...(backendFallbackReason
      ? {
          backendFallbackReason,
          typedVersion: fallbackTypedVersion,
          cliVersion: fallbackCliVersion,
        }
      : {}),
  };
}

export async function runSessionSnapshotAttempt(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  request: AgentDeviceSnapshotRequest,
  failureCode = 'AGENT_DEVICE_SNAPSHOT_FAILED',
  timeoutMs = 60_000,
): Promise<Record<string, unknown>> {
  return serializeInteractionCommand(input, record, async () =>
    executeSessionSnapshotBackend(input, record, request, failureCode, timeoutMs),
  );
}

export async function runSessionSnapshot(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  request: AgentDeviceSnapshotRequest,
  failureCode = 'AGENT_DEVICE_SNAPSHOT_FAILED',
  timeoutMs = 60_000,
): Promise<Record<string, unknown>> {
  try {
    return await runSessionSnapshotAttempt(input, record, request, failureCode, timeoutMs);
  } catch (error) {
    if (isTypedProviderUnavailable(error)) throw error;
    const classification = classifyAgentDeviceFailure(error);
    // Snapshot is observation-only. A timeout/cancel cannot create an unknown
    // device-side mutation, so retain the session unless the provider supplied
    // concrete Runner/transport-death evidence.
    if (classification.disposition !== 'terminate_session') return preserveSessionFailure(error);
    return failSession(input, record, error);
  }
}

export function isStaleAccessibilityRefError(error: unknown): boolean {
  const normalized = toAssistantPluginError(error, {
    code: 'AGENT_DEVICE_COMMAND_FAILED',
    message: 'The agent-device command failed.',
    retryable: false,
  });
  const evidence = `${normalized.message}\n${JSON.stringify(normalized.details ?? {})}`;
  return (
    /(?:accessibility|element|ref|@e\d+)/i.test(evidence) &&
    /(?:stale|expired|missing|not[\s_-]*found|no[\s_-]*such)/i.test(evidence)
  );
}

export function isExactEvidenceWaitMiss(error: unknown): boolean {
  const normalized = toAssistantPluginError(error, {
    code: 'AGENT_DEVICE_COMMAND_FAILED',
    message: 'The agent-device command failed.',
    retryable: false,
  });
  const evidence = `${normalized.message}\n${JSON.stringify(normalized.details ?? {})}`;
  const waitFailure =
    /(?:wait|expected\s+(?:text|selector)|text\s+match|selector\s+match)/i.test(evidence) &&
    /(?:timed?\s*out|timeout|not[\s_-]*found|no\s+match|missing)/i.test(evidence);
  const infrastructureFailure =
    /(?:runner|transport|connection|socket|daemon|xctest|device\s+disconnect|spawn|broken\s+pipe)/i.test(evidence);
  return waitFailure && !infrastructureFailure;
}

function hasAccessibilityEvidence(value: unknown): boolean {
  return stringEvidence(value).some((text) =>
    /(?:@e\d+|\b(?:StaticText|SearchField|TextField|Button|Cell|Image|Switch|Link)\b|(?:label|identifier)=)/i.test(
      text,
    ),
  );
}

function stringEvidence(value: unknown, output: string[] = []): string[] {
  if (typeof value === 'string') {
    output.push(value);
  } else if (Array.isArray(value)) {
    for (const entry of value) stringEvidence(entry, output);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) stringEvidence(entry, output);
  }
  return output;
}

export function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) return true;
  }
  return false;
}

export function interactiveRef(value: unknown, terms: RegExp): string | undefined {
  for (const text of stringEvidence(value)) {
    for (const line of text.split('\n')) {
      if (!terms.test(line)) continue;
      const match = line.match(/@e\d+(?:~s\d+)?/);
      if (match) return match[0];
    }
  }
  return undefined;
}

export function boundedVisibleText(value: unknown, query: string): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const text of stringEvidence(value)) {
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim().split(query).join('<query>');
      if (!line || line.length > 500 || seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
      if (Buffer.byteLength(lines.join('\n'), 'utf8') >= 8_000) return lines;
    }
  }
  return lines;
}

export async function runSessionBatch(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  prepared: PreparedAgentDeviceBatch,
  timeoutMs = 120_000,
): Promise<Record<string, unknown>> {
  let result: unknown = await runSessionCommand(
    input,
    record,
    compileBatchCommand(capabilityProfile(input.repoRoot), prepared.nativeSteps, MAX_BATCH_STEPS, {
      includeCost: true,
    }),
    'AGENT_DEVICE_BATCH_FAILED',
    timeoutMs,
  );
  for (const text of prepared.redactions) result = redactExactText(result, text);
  return result as Record<string, unknown>;
}

export async function runSessionBatchAttempt(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  prepared: PreparedAgentDeviceBatch,
  timeoutMs = 120_000,
): Promise<Record<string, unknown>> {
  let result: unknown = await runSessionCommandAttempt(
    input,
    record,
    compileBatchCommand(capabilityProfile(input.repoRoot), prepared.nativeSteps, MAX_BATCH_STEPS, {
      includeCost: true,
    }),
    'AGENT_DEVICE_BATCH_FAILED',
    timeoutMs,
  );
  for (const text of prepared.redactions) result = redactExactText(result, text);
  return result as Record<string, unknown>;
}

export async function recoverExactWaitEvidence(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
  scope: string | undefined,
  depth: number,
  keepSession: boolean,
): Promise<{
  snapshot: Record<string, unknown>;
  tier: 'scoped_snapshot' | 'full_snapshot';
  snapshotRequests: number;
}> {
  let snapshotRequests = 0;
  if (scope) {
    snapshotRequests += 1;
    try {
      const scoped = await runSessionSnapshotAttempt(
        input,
        record,
        {
          interactiveOnly: true,
          depth,
          scope,
        },
        'AGENT_DEVICE_SNAPSHOT_FAILED',
        30_000,
      );
      if (hasAccessibilityEvidence(scoped)) {
        return { snapshot: scoped, tier: 'scoped_snapshot', snapshotRequests };
      }
    } catch (error) {
      if (!isExactEvidenceWaitMiss(error)) {
        return failWorkflowSession(input, record, error, keepSession);
      }
    }
  }

  snapshotRequests += 1;
  try {
    const full = await runSessionSnapshotAttempt(
      input,
      record,
      {
        interactiveOnly: true,
        depth,
        forceFull: true,
      },
      'AGENT_DEVICE_SNAPSHOT_FAILED',
      45_000,
    );
    return { snapshot: full, tier: 'full_snapshot', snapshotRequests };
  } catch (error) {
    return failWorkflowSession(input, record, error, keepSession);
  }
}
