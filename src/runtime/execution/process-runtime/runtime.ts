/**
 * Unified Process Runtime.
 *
 * One spawn path serves Direct (wait briefly then return result) and Managed
 * (return handle when still running). Commands are never re-executed after spawn.
 *
 * Architecture:
 *   Controller → Process Runner (independent) → Actual Command
 *
 * Exit receipts are written by the Process Runner, so Controller crash/SIGKILL
 * does not lose the true exit code. Controller only attaches / polls / reads
 * receipt after restart — never re-spawns the command.
 */

import { createHash, randomUUID } from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { capProcessOutput } from '../../../effects/process-runner';
import { ControllerLockContentionError } from '../../../effects/controller-locks';
import { getRepository, selectRepositoryCheckout } from '../../repositories/registry';
import { recordProcessHandleIndexEntry } from './handle-index';
import { processScopeExecutionTarget, processScopeFromKey } from './process-scope';
import { redactSensitiveText, sanitizeSensitiveTextFileInPlace } from '../../evidence/sensitive-output';
import { isProcessAlive, terminateProcessTree } from '../../shared/process-tree';
import { repositoryChildProcessEnvironment, resolveBunExecutable } from '../../shared/process-environment';
import {
  acquireExecutionLeases,
  listActiveLeases,
  releaseExecutionLeases,
  releaseTerminalProcessLeases,
  renewExecutionLeases,
} from '../../resources/leases/store';
import { assertRuntimeMayWrite, assertRuntimeMayWriteOrThrow, getRuntimeWriteClaim } from '../../root/write-fence';
import { defaultProcessIdentityProbe, executableFingerprint } from '../../shared/process-identity';
import { findOrphanedPreRecordRequestIds, reconcilePreSpawnRestartRecord } from './crash-window-recovery';
import {
  claimProcessCheckExecution,
  claimProcessRequest,
  createProcessRecord,
  getProcessRequestBinding,
  getProcessRecord,
  listProcessRecords,
  listRecoverableProcessRecords,
  processLogDir,
  tryCompleteProcessRecord,
  updateProcessRecord,
} from './store';
import { assertExecutionIdentity } from '../../control-plane/execution/execution-identity';
import { recordProcessXcodeTestEvidenceOwner } from '../../control-plane/generated-cache-retention';
import {
  DEFAULT_INTERACTIVE_WAIT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_PROCESS_TIMEOUT_MS,
  PROCESS_LOG_TAIL_BYTES,
  effectiveProcessStatus,
  isManagedProcessActive,
  isManagedProcessTerminal,
  isTerminalProcessStatus,
  type ExecutionConcurrencyWaitProjection,
  type ManagedProcessRecord,
  type ProcessHandle,
  type ProcessLeaseRef,
  type ProcessLogSlice,
  type ProcessResourceClaim,
  type SpawnManagedProcessInput,
  type WaitProcessOptions,
  processContractStatus,
} from './types';
import type { ProcessCommandDescriptor, ProcessRunnerExitReceipt } from './process-runner-entry';
import type { ResourceClaimSpec } from '../jobs/types';
import { scopeResourceClaims, toProcessClaims } from './resource-claims';

interface LiveMonitor {
  processId: string;
  repoId: string;
  controllerHome: string;
  /** Runner process (not the actual command). */
  child: ChildProcess;
  fenceToken: number;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutStoredBytes: number;
  stderrStoredBytes: number;
  stdoutTail: Buffer;
  stderrTail: Buffer;
  maxTailBytes: number;
  maxDiskBytes: number;
  logTruncated: boolean;
  settled: boolean;
  terminalIntent?: 'timed_out' | 'cancelled';
  timeoutHandle?: NodeJS.Timeout;
  waiters: Array<(record: ManagedProcessRecord) => void>;
  stdoutPath: string;
  stderrPath: string;
  exitReceiptPath: string;
  descriptorPath: string;
  commandFingerprint: string;
}

const liveMonitors = new Map<string, LiveMonitor>();
const PROCESS_RECOVERY_RECEIPT_GRACE_MS = 500;
const PROCESS_RECOVERY_RECEIPT_POLL_MS = 25;

function nowIso(): string {
  return new Date().toISOString();
}

function processConcurrencyWaitProjection(
  input: Omit<ExecutionConcurrencyWaitProjection, 'schemaVersion' | 'observedAt'>,
): ExecutionConcurrencyWaitProjection {
  return { schemaVersion: 1, ...input, observedAt: nowIso() };
}

function newProcessId(): string {
  return `proc_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}

function safeProcessText(value: string): string {
  return redactSensitiveText(value).text;
}

function cleanupTerminalRunnerReceipts(record: ManagedProcessRecord): void {
  // Unknown is an observation, not proof that the Runner can never finish.
  if (record.status === 'completed_unknown') return;
  if (!isManagedProcessTerminal(record) || record.terminalWritten !== true || record.leasesReleased !== true) return;
  const exitReceiptPath =
    record.exitReceiptPath ?? receiptPathFor(record.controllerHome, record.repoId, record.processId);
  for (const path of [exitReceiptPath, `${exitReceiptPath}.started.json`]) {
    if (!path || !existsSync(path)) continue;
    try {
      rmSync(path, { force: true });
    } catch {
      // Best-effort only. The durable terminal record is authoritative and
      // fallback Process GC reconciles stale runner artifacts later.
    }
  }
}

function sanitizeTerminalProcessArtifacts(record: ManagedProcessRecord): ManagedProcessRecord {
  if (!isManagedProcessTerminal(record)) return record;
  let filesExamined = 0;
  let filesChanged = 0;
  let redactionCount = 0;
  for (const path of [record.stdoutPath, record.stderrPath]) {
    if (!path || !existsSync(path)) continue;
    filesExamined += 1;
    try {
      const sanitized = sanitizeSensitiveTextFileInPlace(path);
      if (sanitized.changed) filesChanged += 1;
      redactionCount += sanitized.redactions.reduce((total, entry) => total + entry.count, 0);
    } catch {
      /* Keep the original artifact untouched; a later read/recovery may retry. */
    }
  }
  const descriptorPath =
    record.commandDescriptorPath ?? descriptorPathFor(record.controllerHome, record.repoId, record.processId);
  let descriptorRemoved = false;
  if (descriptorPath && existsSync(descriptorPath)) {
    try {
      rmSync(descriptorPath, { force: true });
      descriptorRemoved = true;
    } catch {
      /* best-effort; never expose descriptor content in an error */
    }
  }
  if (filesChanged === 0 && !descriptorRemoved && record.outputRedaction) return record;
  let updated: ManagedProcessRecord | undefined;
  try {
    updated = updateProcessRecord(
      record.controllerHome,
      record.repoId,
      record.processId,
      {
        outputRedaction: {
          schemaVersion: 1,
          sanitizedAt: nowIso(),
          filesExamined,
          filesChanged,
          redactionCount,
          descriptorRemoved: descriptorRemoved || record.outputRedaction?.descriptorRemoved === true,
        },
      },
      { allowTerminal: true },
    );
  } catch (error) {
    if (!(error instanceof ControllerLockContentionError)) throw error;
    // The log/descriptor sanitation above has already run; a competing Writer
    // cannot make its optional metadata receipt block the Process terminal
    // result. The next observation can persist the bounded redaction summary.
  }
  // A non-authoritative Controller can still have a trustworthy local terminal
  // outcome from its live Runner waiter while the durable record remains
  // writer-fenced in `running`. Persist redaction metadata best-effort, but never
  // let that metadata update replace the terminal projection we are returning.
  return updated ? { ...record, outputRedaction: updated.outputRedaction } : record;
}

function canonicalizeCommandCwd(cwd: string | undefined): string | null {
  if (!cwd) return null;
  try {
    // Align request-id fingerprints with pre-spawn execution-identity realpath
    // so callers that claim before spawn do not conflict after cwd normalization.
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

function canonicalProcessCommand(command: SpawnManagedProcessInput['command']): Record<string, unknown> {
  return {
    kind: command.kind,
    executable: command.executable ?? null,
    args: command.args ?? [],
    shellCommand: command.shellCommand ?? null,
    cwd: canonicalizeCommandCwd(command.cwd),
    env: command.env
      ? Object.fromEntries(Object.entries(command.env).sort(([left], [right]) => left.localeCompare(right)))
      : null,
  };
}

/** Stable semantic command fingerprint used by request-id idempotency. */
export function fingerprintProcessCommand(command: SpawnManagedProcessInput['command']): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalProcessCommand(command)))
    .digest('hex');
}

function processClaimsFingerprint(claims: readonly ProcessResourceClaim[]): string {
  const normalized = claims
    .map((claim) => ({
      resourceKey: claim.resourceKey,
      mode: claim.mode,
      repoId: claim.repoId ?? null,
      checkoutId: claim.checkoutId ?? null,
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function executionIdentityFingerprint(identity: SpawnManagedProcessInput['executionIdentity']): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        authority: identity.authority ?? 'repository',
        repositoryId: identity.repositoryId,
        checkoutId: identity.checkoutId,
        canonicalRoot: identity.canonicalRoot,
        branch: identity.branch ?? null,
        expectedHead: identity.expectedHead ?? null,
        allowArchived: identity.allowArchived === true,
      }),
    )
    .digest('hex');
}

function tailText(buffer: Buffer, maxBytes: number): string {
  if (buffer.length <= maxBytes) return safeProcessText(buffer.toString('utf8'));
  // Drop incomplete leading UTF-8 sequence after offset cut.
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return safeProcessText(buffer.subarray(start).toString('utf8'));
}

function appendTail(current: Buffer, chunk: Buffer, maxBytes: number): Buffer {
  if (chunk.length >= maxBytes) return Buffer.from(chunk.subarray(chunk.length - maxBytes));
  const nextLen = current.length + chunk.length;
  if (nextLen <= maxBytes) return Buffer.concat([current, chunk]);
  const keep = maxBytes - chunk.length;
  return Buffer.concat([current.subarray(current.length - keep), chunk]);
}

/**
 * Read only the last maxBytes of a file without loading the whole file.
 * Tolerates incomplete leading UTF-8 sequences.
 */
export function readFileTailBytes(path: string, maxBytes: number): { text: string; fileBytes: number } {
  if (!path || !existsSync(path)) return { text: '', fileBytes: 0 };
  const size = statSync(path).size;
  if (size <= 0) return { text: '', fileBytes: 0 };
  const readSize = Math.min(size, Math.max(1, maxBytes));
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(readSize);
    const offset = size - readSize;
    const bytesRead = readSync(fd, buf, 0, readSize, offset);
    let start = 0;
    // Skip incomplete leading UTF-8 continuation bytes when we started mid-sequence.
    if (offset > 0) {
      while (start < bytesRead && (buf[start]! & 0xc0) === 0x80) start += 1;
    }
    const text = safeProcessText(buf.subarray(start, bytesRead).toString('utf8'));
    return { text, fileBytes: size };
  } finally {
    closeSync(fd);
  }
}

function captureIdentity(pid: number | undefined): {
  identity?: ManagedProcessRecord['identity'];
  identityUntrusted?: boolean;
} {
  if (!pid || pid <= 0) return {};
  const probe = defaultProcessIdentityProbe;
  // The combined inspect probe already proves the PID exists on the normal
  // POSIX path. Avoid an immediately preceding ps(stat) child process; only
  // fall back to the separate alive/command/start-time probes when the combined
  // observation is unavailable or incomplete.
  const inspected = probe.inspect?.(pid);
  if (inspected?.command && inspected.startTime) {
    return {
      identity: {
        pid,
        processStartTime: inspected.startTime,
        executableFingerprint: executableFingerprint(inspected.command),
        processGroupId: process.platform !== 'win32' ? pid : undefined,
      },
      identityUntrusted: false,
    };
  }
  if (!probe.isAlive(pid)) return {};
  const command = inspected?.command ?? probe.command(pid);
  const startTime = inspected?.startTime ?? probe.startTime(pid);
  if (!command || !startTime) {
    return {
      identity: {
        pid,
        processStartTime: `untrusted:${Date.now()}`,
        executableFingerprint: createHash('sha256').update(`pid:${pid}`).digest('hex').slice(0, 24),
        processGroupId: process.platform !== 'win32' ? pid : undefined,
      },
      identityUntrusted: true,
    };
  }
  return {
    identity: {
      pid,
      processStartTime: startTime,
      executableFingerprint: executableFingerprint(command),
      processGroupId: process.platform !== 'win32' ? pid : undefined,
    },
    identityUntrusted: false,
  };
}

function identityStillMatches(identity: ManagedProcessRecord['identity'] | undefined, untrusted?: boolean): boolean {
  if (!identity) return false;
  if (
    untrusted ||
    identity.processStartTime.startsWith('untrusted:') ||
    identity.processStartTime.startsWith('fallback:')
  ) {
    return false;
  }
  if (!isProcessAlive(identity.pid)) return false;
  const probe = defaultProcessIdentityProbe;
  const inspected = probe.inspect?.(identity.pid);
  const startTime = inspected?.startTime ?? probe.startTime(identity.pid);
  const command = inspected?.command ?? probe.command(identity.pid);
  if (!startTime || !command) return false;
  if (startTime !== identity.processStartTime) return false;
  if (executableFingerprint(command) !== identity.executableFingerprint) return false;
  return true;
}

export interface ProcessExitReceipt {
  schemaVersion: 1;
  processId: string;
  exitCode: number | null;
  signal?: string;
  finishedAt: string;
  startedAt?: string;
  timedOut?: boolean;
  cancelled?: boolean;
  stdoutBytes?: number;
  stderrBytes?: number;
  stdoutStoredBytes?: number;
  stderrStoredBytes?: number;
  logTruncated?: boolean;
  runnerPid?: number;
  commandExecutedOnce?: boolean;
}

function receiptPathFor(controllerHome: string, repoId: string, processId: string): string {
  return join(processLogDir(controllerHome, repoId), `${processId}.exit.json`);
}

function descriptorPathFor(controllerHome: string, repoId: string, processId: string): string {
  return join(processLogDir(controllerHome, repoId), `${processId}.command.json`);
}

function writeExitReceipt(path: string, receipt: ProcessExitReceipt): void {
  try {
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    renameSync(temporary, path);
  } catch {
    /* best-effort receipt */
  }
}

function readExitReceipt(path: string | undefined): ProcessExitReceipt | undefined {
  if (!path || !existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as ProcessExitReceipt;
    if (value?.schemaVersion !== 1) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function statusFromReceipt(receipt: ProcessExitReceipt): ManagedProcessRecord['status'] {
  if (receipt.cancelled) return 'cancelled';
  if (receipt.timedOut) return 'timed_out';
  const code = receipt.exitCode ?? 1;
  return code === 0 ? 'succeeded' : 'failed';
}

function processOwnerJobId(processId: string): string {
  return `process:${processId}`;
}

function toResourceClaimSpecs(claims: ProcessResourceClaim[]): ResourceClaimSpec[] {
  return claims.map((claim) => ({
    resourceKey: claim.resourceKey,
    mode: claim.mode,
    ...(claim.repoId ? { repoId: claim.repoId } : {}),
    ...(claim.checkoutId ? { checkoutId: claim.checkoutId } : {}),
  }));
}

function processRuntimeIdentityMatches(record: ManagedProcessRecord): boolean {
  const expected = {
    runtimeInstanceId: record.runtimeInstanceId,
    releaseAuthorityRevision: record.releaseAuthorityRevision,
    releaseId: record.releaseId,
    artifactIdentity: record.artifactIdentity,
    workerProtocolVersion: record.workerProtocolVersion,
  };
  if (Object.values(expected).every((value) => value === undefined)) return true;
  const claim = getRuntimeWriteClaim();
  if (!claim) return false;
  if (expected.runtimeInstanceId && expected.runtimeInstanceId !== claim.runtimeInstanceId) return false;
  if (
    expected.releaseAuthorityRevision !== undefined &&
    expected.releaseAuthorityRevision !== claim.releaseAuthorityRevision
  )
    return false;
  if (expected.releaseId && expected.releaseId !== claim.releaseId) return false;
  if (expected.artifactIdentity && expected.artifactIdentity !== claim.artifactIdentity) return false;
  if (expected.workerProtocolVersion !== undefined && expected.workerProtocolVersion !== claim.workerProtocolVersion)
    return false;
  return true;
}

function expectedLeaseRefsForProcess(
  record: ManagedProcessRecord,
  repoId: string,
): Array<{
  leaseId: string;
  fencingToken: number;
  repoId: string;
  checkoutId?: string;
  resourceKey: string;
}> {
  return (record.leaseRefs ?? []).flatMap((ref) => {
    // A malformed or cross-repository reference is never eligible for cleanup.
    if (!ref.leaseId || !ref.resourceKey || (ref.repoId && ref.repoId !== repoId)) return [];
    if (ref.checkoutId && record.checkoutId && ref.checkoutId !== record.checkoutId) return [];
    return [
      {
        leaseId: ref.leaseId,
        fencingToken: ref.fencingToken,
        repoId,
        ...(ref.checkoutId ? { checkoutId: ref.checkoutId } : {}),
        resourceKey: ref.resourceKey,
      },
    ];
  });
}

function recordLeaseReleaseFailure(
  controllerHome: string,
  repoId: string,
  record: ManagedProcessRecord,
  error: unknown,
): ManagedProcessRecord {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = redactSensitiveText(rawMessage).text;
  const separator = message.indexOf(':');
  const code = separator > 0 ? message.slice(0, separator) : 'TERMINAL_PROCESS_LEASE_RELEASE_FAILED';
  return (
    updateProcessRecord(
      controllerHome,
      repoId,
      record.processId,
      {
        leasesReleased: false,
        leaseReleaseState: 'pending',
        leaseReleaseFailure: {
          code,
          message,
          attemptedAt: nowIso(),
          attempts: (record.leaseReleaseFailure?.attempts ?? 0) + 1,
        },
      },
      { allowTerminal: true },
    ) ?? record
  );
}

/**
 * Release terminal Process leases exactly once. Safe under recovery/cancel races.
 * Authorization is the durable terminal record plus exact owner/scope/token refs,
 * not the writer generation that happened to spawn the Process.
 */
export function releaseProcessLeasesOnce(
  controllerHome: string,
  repoId: string,
  processId: string,
): ManagedProcessRecord | undefined {
  const record = getProcessRecord(controllerHome, repoId, processId);
  if (!record) return undefined;
  if (record.leasesReleased === true || record.leaseReleaseState === 'released') return record;
  if (!isManagedProcessTerminal(record)) return record;
  const refs = record.leaseRefs ?? [];
  if (refs.length === 0) {
    return updateProcessRecord(
      controllerHome,
      repoId,
      processId,
      { leasesReleased: true, leaseReleaseState: 'released', leaseReleaseFailure: undefined },
      { allowTerminal: true },
    );
  }
  const expectedRefs = expectedLeaseRefsForProcess(record, repoId);
  if (expectedRefs.length !== refs.length) {
    return recordLeaseReleaseFailure(
      controllerHome,
      repoId,
      record,
      new Error(`TERMINAL_PROCESS_LEASE_REF_INVALID: ${processId} contains malformed or cross-scope lease references`),
    );
  }
  try {
    releaseTerminalProcessLeases(controllerHome, repoId, processId, expectedRefs, {
      visibility: 'ephemeral',
      notifyScheduler: false,
      invalidateProjection: false,
      emitRuntimeEvent: false,
    });
  } catch (error) {
    // Exact-set or token mismatch remains pending and retryable. Failed cleanup
    // must never become a durable released claim.
    return recordLeaseReleaseFailure(controllerHome, repoId, record, error);
  }
  const remaining = listActiveLeases(controllerHome, repoId).some(
    (lease) => lease.ownerJobId === processOwnerJobId(processId),
  );
  if (remaining) {
    return recordLeaseReleaseFailure(
      controllerHome,
      repoId,
      record,
      new Error(`TERMINAL_PROCESS_LEASES_REMAIN_ACTIVE: ${processId} still owns active leases after cleanup`),
    );
  }
  return (
    updateProcessRecord(
      controllerHome,
      repoId,
      processId,
      { leasesReleased: true, leaseReleaseState: 'released', leaseReleaseFailure: undefined },
      { allowTerminal: true },
    ) ?? getProcessRecord(controllerHome, repoId, processId)
  );
}

/**
 * Central terminal completion path used by finalizeMonitor, getProcessHandle,
 * waitForProcess, recoverManagedProcesses, and cancelProcess.
 * Durable terminal record writes require active writer fencing.
 * Receipt itself is independent evidence and is never blocked by fencing.
 * Terminal persistence records a retryable pending-release phase. Exact lease
 * cleanup then converges independently of the spawning runtime generation.
 */
function recordTerminalProcessXcodeEvidenceOwner(record: ManagedProcessRecord): void {
  const identity = record.executionIdentity;
  if (!identity || identity.authority === 'forge_instance' || identity.repositoryId !== record.repoId) return;
  // OwnedResource creation is a producer-side mutation. A durable receipt may
  // terminalize a Process independently, but it must not create new cleanup
  // authority unless the current Runtime writer is still authorized.
  if (!assertRuntimeMayWrite('write_process_terminal', record.controllerHome).allowed) return;
  try {
    recordProcessXcodeTestEvidenceOwner({
      controllerHome: record.controllerHome,
      repoId: record.repoId,
      repoRoot: identity.canonicalRoot,
      command: record.command,
      processId: record.processId,
    });
  } catch {
    // Process terminal truth remains authoritative. Failure to authenticate the
    // result bundle only means retention must continue to fail closed.
  }
}

export function completeProcessFromEvidence(
  controllerHome: string,
  repoId: string,
  processId: string,
  fenceToken: number,
  evidence: {
    status: ManagedProcessRecord['status'];
    exitCode?: number | null;
    timedOut?: boolean;
    cancelled?: boolean;
    finishedAt?: string;
    errorMessage?: string;
    stdoutBytes?: number;
    stderrBytes?: number;
    stdoutStoredBytes?: number;
    stderrStoredBytes?: number;
    logTruncated?: boolean;
    exitReceiptPath?: string;
    stdoutTail?: string;
    stderrTail?: string;
  },
  options: {
    authority?:
      | 'runtime_writer'
      | 'durable_exit_receipt'
      | 'durable_pre_spawn_abandonment'
      | 'durable_stale_active_reconciliation';
  } = {},
): ManagedProcessRecord | undefined {
  // Validated independent evidence may only perform the monotonic,
  // fence-token-bound terminal CAS below. It does not grant general writer
  // authority, queue access, process signalling, or arbitrary record updates.
  let mayWriteTerminal =
    options.authority === 'durable_exit_receipt' || options.authority === 'durable_pre_spawn_abandonment';
  if (!mayWriteTerminal) {
    mayWriteTerminal = assertRuntimeMayWrite('write_process_terminal', controllerHome).allowed;
  }

  if (!mayWriteTerminal) {
    return getProcessRecord(controllerHome, repoId, processId);
  }

  const completion = tryCompleteProcessRecord(
    controllerHome,
    repoId,
    processId,
    fenceToken,
    {
      status: evidence.status,
      exitCode: evidence.exitCode ?? undefined,
      timedOut: evidence.timedOut,
      cancelled: evidence.cancelled,
      finishedAt: evidence.finishedAt ?? nowIso(),
      exitReceiptPath: evidence.exitReceiptPath,
      stdoutBytes: evidence.stdoutBytes,
      stderrBytes: evidence.stderrBytes,
      stdoutStoredBytes: evidence.stdoutStoredBytes,
      stderrStoredBytes: evidence.stderrStoredBytes,
      logTruncated: evidence.logTruncated,
      stdoutTail: evidence.stdoutTail,
      stderrTail: evidence.stderrTail,
      ...(options.authority === 'durable_exit_receipt' ? { error: undefined } : {}),
      ...(evidence.errorMessage
        ? { error: { code: evidence.status.toUpperCase(), message: evidence.errorMessage } }
        : {}),
    },
    { validatedExitReceipt: options.authority === 'durable_exit_receipt' },
  );

  // Always attempt exactly-once lease release after terminal evidence, including
  // already-terminal races (second caller still needs to clear leases once).
  const afterTerminal = completion.record ?? getProcessRecord(controllerHome, repoId, processId);
  if (
    afterTerminal &&
    (completion.ok || completion.reason === 'already_terminal' || afterTerminal.terminalWritten === true)
  ) {
    const released = releaseProcessLeasesOnce(controllerHome, repoId, processId) ?? afterTerminal;
    recordTerminalProcessXcodeEvidenceOwner(released);
    cleanupTerminalRunnerReceipts(released);
    return released;
  }
  return afterTerminal;
}

const DEFAULT_PRE_SPAWN_ABANDONMENT_MS = 5 * 60_000;

/**
 * Reconcile a Process record that was durably created but provably never
 * crossed the OS-spawn boundary. This is intentionally narrower than generic
 * orphan recovery: a candidate must remain `starting`, have no captured
 * identity or leases, have no descriptor and no exit receipt, and exceed a
 * bounded startup grace period. Fresh or ambiguous records remain active.
 */
export function reconcileAbandonedPreSpawnProcess(
  controllerHome: string,
  repoId: string,
  processId: string,
  options: { nowMs?: number; minAgeMs?: number } = {},
): ManagedProcessRecord | undefined {
  const record = getProcessRecord(controllerHome, repoId, processId);
  if (!record || isManagedProcessTerminal(record) || record.status !== 'starting') return record;
  if (record.identity || (record.leaseRefs?.length ?? 0) > 0) return record;
  const updatedAtMs = Date.parse(record.updatedAt || record.startedAt);
  const nowMs = options.nowMs ?? Date.now();
  const minAgeMs = Math.max(1_000, options.minAgeMs ?? DEFAULT_PRE_SPAWN_ABANDONMENT_MS);
  if (!Number.isFinite(updatedAtMs) || nowMs - updatedAtMs < minAgeMs) return record;
  const descriptorPath = record.commandDescriptorPath ?? descriptorPathFor(controllerHome, repoId, processId);
  const exitReceiptPath = record.exitReceiptPath ?? receiptPathFor(controllerHome, repoId, processId);
  if (existsSync(descriptorPath) || existsSync(exitReceiptPath)) return record;
  return completeProcessFromEvidence(
    controllerHome,
    repoId,
    processId,
    record.terminalFenceToken,
    {
      status: 'failed',
      exitCode: 1,
      finishedAt: new Date(nowMs).toISOString(),
      errorMessage: 'PROCESS_PRESPAWN_ABANDONED: no lease, descriptor, receipt, or PID after startup grace period',
    },
    { authority: 'durable_pre_spawn_abandonment' },
  );
}

/**
 * Bounded maintenance reconciliation for stale active Process records that are
 * no longer reachable through the v2 recovery index. This never deletes an
 * active record and never re-executes a command: it first consumes any durable
 * Runner receipt, preserves live monitors / matching process identities, and
 * only then commits a monotonic terminal state for a provably dead identity.
 */
export function reconcileStaleManagedProcessForMaintenance(
  controllerHome: string,
  repoId: string,
  processId: string,
  options: { nowMs?: number; minAgeMs?: number } = {},
): ManagedProcessRecord | undefined {
  let record = getProcessRecord(controllerHome, repoId, processId);
  if (!record || !isManagedProcessActive(record)) return record;

  const nowMs = options.nowMs ?? Date.now();
  const minAgeMs = Math.max(1_000, options.minAgeMs ?? DEFAULT_PRE_SPAWN_ABANDONMENT_MS);
  const updatedAtMs = Date.parse(record.updatedAt || record.startedAt);
  if (!Number.isFinite(updatedAtMs) || nowMs - updatedAtMs < minAgeMs) return record;

  const fromReceipt = applyReceiptIfPresent(controllerHome, repoId, processId, record);
  if (fromReceipt) return fromReceipt;

  if (record.status === 'starting' && !record.identity) {
    return reconcileAbandonedPreSpawnProcess(controllerHome, repoId, processId, { nowMs, minAgeMs });
  }

  record = getProcessRecord(controllerHome, repoId, processId) ?? record;
  if (!isManagedProcessActive(record) || liveMonitors.has(processId)) return record;
  if (identityStillMatches(record.identity, record.identityUntrusted)) return record;

  return completeProcessFromEvidence(
    controllerHome,
    repoId,
    processId,
    record.terminalFenceToken,
    {
      status: 'completed_unknown',
      finishedAt: new Date(nowMs).toISOString(),
      errorMessage:
        'PROCESS_STALE_ACTIVE_RECONCILED: stale active record has no live matching process identity or durable exit receipt',
    },
    { authority: 'durable_stale_active_reconciliation' },
  );
}

async function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    } else {
      child.kill();
    }
  } catch {
    /* already exited */
  }
  await terminateProcessTree(pid, { gracePeriodMs: 200, killAfterMs: 1_500, pollIntervalMs: 25 });
}

export function resolveProcessRunnerEntryPath(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const configured = env.FORGE_PROCESS_RUNNER_ENTRY?.trim();
  if (configured && existsSync(configured)) return configured;

  // macOS launchd runs the immutable Runtime through a stable mirrored
  // executable path for TCC identity. In that mode process.execPath is not a
  // sibling of the active release sidecars, so use the release authority path
  // exported by the launch contract before any executable/source fallback.
  const releaseRoot = env.FORGE_RELEASE_PATH?.trim();
  if (releaseRoot) {
    const releaseRunner = join(releaseRoot, 'process-runner.js');
    if (existsSync(releaseRunner)) return releaseRunner;
  }

  // Compiled daemon/Gateway entrypoints and process-runner.js are siblings in
  // every immutable release. Prefer that closed release surface before looking
  // at source paths recorded only for diagnostics and development fallback.
  const releaseSibling = join(dirname(execPath), 'process-runner.js');
  if (existsSync(releaseSibling)) return releaseSibling;

  try {
    const here = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
    const installed = join(here, 'process-runner.js');
    if (existsSync(installed)) return installed;
    const sourceSibling = join(here, 'process-runner-entry.ts');
    if (existsSync(sourceSibling)) return sourceSibling;
  } catch {
    /* continue to source-root fallback */
  }
  const sourceRoot = env.FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT?.trim() || cwd;
  const sourceEntry = join(sourceRoot, 'src/runtime/execution/process-runtime/process-runner-entry.ts');
  if (existsSync(sourceEntry)) return sourceEntry;
  throw new Error('PROCESS_RUNNER_ENTRY_NOT_FOUND: immutable release is missing process-runner.js');
}
/**
 * A compiled Bun executable reports the bundled forge binary through
 * process.execPath. TypeScript runner entries must instead be launched by Bun.
 */
export function resolveProcessRunnerRuntime(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveBunExecutable(execPath, env);
}

export function resolveProcessRunnerInvocation(
  entry: string,
  descriptorPath: string,
): { command: string; args: string[] } {
  const scriptEntry = /\.(?:[cm]?js|tsx?)$/i.test(entry);
  let standalone = !scriptEntry && process.env.FORGE_RUNTIME_EXECUTION === 'standalone-binary';
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(entry), 'manifest.json'), 'utf8')) as {
      executionMode?: unknown;
    };
    if (manifest.executionMode === 'standalone-binary') standalone = true;
  } catch {
    /* source and legacy script releases have no execution manifest */
  }
  const args = ['--descriptor', descriptorPath];
  return standalone ? { command: entry, args } : { command: resolveProcessRunnerRuntime(), args: [entry, ...args] };
}

function commandFingerprint(command: ManagedProcessRecord['command']): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        kind: command.kind,
        executable: command.executable,
        args: command.args,
        shellCommand: command.shellCommand,
        cwd: command.cwd,
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

/**
 * finalizeMonitor order (required):
 * 1. close log fds (runner owns disk logs; controller may only have tails)
 * 2. write/read independent exit receipt
 * 3. update in-memory waiters
 * 4. clear live monitor
 * 5. attempt durable terminal record (writer-fenced)
 */
function finalizeMonitor(
  monitor: LiveMonitor,
  status: ManagedProcessRecord['status'],
  exitCode: number,
  timedOut: boolean,
  cancelled: boolean,
  errorMessage?: string,
): ManagedProcessRecord | undefined {
  if (monitor.settled) {
    return getProcessRecord(monitor.controllerHome, monitor.repoId, monitor.processId);
  }
  monitor.settled = true;
  if (monitor.timeoutHandle) clearTimeout(monitor.timeoutHandle);

  // Prefer runner-written receipt; fall back to controller-written receipt only
  // when runner died without writing one (legacy / crash of both).
  let receipt = readExitReceipt(monitor.exitReceiptPath);
  if (!receipt) {
    // Controller-side receipt only when runner did not produce one.
    writeExitReceipt(monitor.exitReceiptPath, {
      schemaVersion: 1,
      processId: monitor.processId,
      exitCode,
      finishedAt: nowIso(),
      timedOut,
      cancelled,
      stdoutBytes: monitor.stdoutBytes,
      stderrBytes: monitor.stderrBytes,
      stdoutStoredBytes: monitor.stdoutStoredBytes,
      stderrStoredBytes: monitor.stderrStoredBytes,
      logTruncated: monitor.logTruncated,
    });
    receipt = readExitReceipt(monitor.exitReceiptPath);
  }

  const finalStatus = receipt ? statusFromReceipt(receipt) : status;
  const finalExit = receipt?.exitCode ?? exitCode;
  const finalTimedOut = receipt?.timedOut ?? timedOut;
  const finalCancelled = receipt?.cancelled ?? cancelled;

  const stdoutBuf = monitor.stdoutTail;
  const stderrBuf = monitor.stderrTail;
  const stdout = capProcessOutput(safeProcessText(stdoutBuf.toString('utf8')), DEFAULT_MAX_OUTPUT_BYTES);
  const stderrParts = [
    safeProcessText(stderrBuf.toString('utf8')),
    finalTimedOut ? 'process timed out' : '',
    finalCancelled ? 'process cancelled' : '',
    errorMessage ? safeProcessText(errorMessage) : '',
  ].filter(Boolean);
  const stderr = capProcessOutput(stderrParts.join('\n'), DEFAULT_MAX_OUTPUT_BYTES);

  const enrichedPatch = {
    status: finalStatus,
    exitCode: finalExit ?? undefined,
    timedOut: finalTimedOut,
    cancelled: finalCancelled,
    finishedAt: receipt?.finishedAt ?? nowIso(),
    exitReceiptPath: monitor.exitReceiptPath,
    stdoutBytes: receipt?.stdoutBytes ?? monitor.stdoutBytes,
    stderrBytes: receipt?.stderrBytes ?? monitor.stderrBytes,
    stdoutStoredBytes: receipt?.stdoutStoredBytes ?? monitor.stdoutStoredBytes,
    stderrStoredBytes: receipt?.stderrStoredBytes ?? monitor.stderrStoredBytes,
    logTruncated: receipt?.logTruncated ?? monitor.logTruncated,
    stdoutTail: tailText(stdoutBuf, PROCESS_LOG_TAIL_BYTES),
    stderrTail: tailText(Buffer.from(stderr, 'utf8'), PROCESS_LOG_TAIL_BYTES),
    errorMessage,
  };

  // Durable terminal write is fenced; waiters still get local outcome.
  let record: ManagedProcessRecord | undefined;
  try {
    record = completeProcessFromEvidence(
      monitor.controllerHome,
      monitor.repoId,
      monitor.processId,
      monitor.fenceToken,
      enrichedPatch,
    );
  } catch (error) {
    if (!(error instanceof ControllerLockContentionError)) throw error;
    // Another Process Writer has this record's exact CAS lock. The Runner's
    // durable exit receipt remains authoritative and survives the Connector;
    // resolve already-attached waiters from that receipt instead of throwing
    // out of the child "exit" event and stranding them. A later get/wait
    // reattaches the same receipt and commits the canonical terminal record.
    record = getProcessRecord(monitor.controllerHome, monitor.repoId, monitor.processId);
  }

  const forWaiters: ManagedProcessRecord = {
    ...(record ?? getProcessRecord(monitor.controllerHome, monitor.repoId, monitor.processId)!),
    status: finalStatus,
    exitCode: finalExit ?? undefined,
    timedOut: finalTimedOut,
    cancelled: finalCancelled,
    stdoutTail: stdout.slice(-PROCESS_LOG_TAIL_BYTES),
    stderrTail: stderr.slice(-PROCESS_LOG_TAIL_BYTES),
    terminalWritten: record?.terminalWritten === true,
  };
  for (const waiter of monitor.waiters.splice(0)) waiter(forWaiters);
  liveMonitors.delete(monitor.processId);
  return record ?? forWaiters;
}

function attachRunnerMonitor(
  record: ManagedProcessRecord,
  runner: ChildProcess,
  options: {
    timeoutMs: number;
    maxOutputBytes: number;
    stdoutPath: string;
    stderrPath: string;
    exitReceiptPath: string;
    descriptorPath: string;
  },
): LiveMonitor {
  const maxDisk = options.maxOutputBytes;
  const monitor: LiveMonitor = {
    processId: record.processId,
    repoId: record.repoId,
    controllerHome: record.controllerHome,
    child: runner,
    fenceToken: record.terminalFenceToken,
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutStoredBytes: 0,
    stderrStoredBytes: 0,
    stdoutTail: Buffer.alloc(0),
    stderrTail: Buffer.alloc(0),
    maxTailBytes: Math.min(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES),
    maxDiskBytes: maxDisk,
    logTruncated: false,
    settled: false,
    waiters: [],
    stdoutPath: options.stdoutPath,
    stderrPath: options.stderrPath,
    exitReceiptPath: options.exitReceiptPath,
    descriptorPath: options.descriptorPath,
    commandFingerprint: commandFingerprint(record.command),
  };

  const appendStreamChunk = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
    const tailKey = stream === 'stdout' ? 'stdoutTail' : 'stderrTail';
    const bytesKey = stream === 'stdout' ? 'stdoutBytes' : 'stderrBytes';
    const storedBytesKey = stream === 'stdout' ? 'stdoutStoredBytes' : 'stderrStoredBytes';
    const currentTail = monitor[tailKey];
    monitor[bytesKey] += chunk.length;
    monitor[storedBytesKey] = Math.min(maxDisk, monitor[bytesKey]);
    if (monitor[bytesKey] > maxDisk) monitor.logTruncated = true;
    monitor[tailKey] = Buffer.concat([currentTail, chunk]).subarray(-monitor.maxTailBytes);
  };

  // Attached monitors receive redacted chunks directly from the independent
  // Runner. After a Controller restart there is no pipe, so the receipt/file
  // fallback remains authoritative.
  const streaming = Boolean(runner.stdout || runner.stderr);
  runner.stdout?.on('data', (chunk: Buffer) => appendStreamChunk('stdout', Buffer.from(chunk)));
  runner.stderr?.on('data', (chunk: Buffer) => appendStreamChunk('stderr', Buffer.from(chunk)));

  // Legacy runners without the optional stream transport retain a coarse file
  // fallback. New runners never enter this timer while attached.
  const pollLogs = () => {
    if (monitor.settled) return;
    try {
      if (existsSync(options.stdoutPath)) {
        const st = statSync(options.stdoutPath);
        monitor.stdoutStoredBytes = st.size;
        monitor.stdoutBytes = Math.max(monitor.stdoutBytes, st.size);
        if (st.size >= maxDisk) monitor.logTruncated = true;
        const tail = readFileTailBytes(options.stdoutPath, monitor.maxTailBytes);
        monitor.stdoutTail = Buffer.from(tail.text, 'utf8');
      }
      if (existsSync(options.stderrPath)) {
        const st = statSync(options.stderrPath);
        monitor.stderrStoredBytes = st.size;
        monitor.stderrBytes = Math.max(monitor.stderrBytes, st.size);
        if (st.size >= maxDisk) monitor.logTruncated = true;
        const tail = readFileTailBytes(options.stderrPath, monitor.maxTailBytes);
        monitor.stderrTail = Buffer.from(tail.text, 'utf8');
      }
    } catch {
      /* best-effort */
    }
  };
  const pollTimer = streaming ? undefined : setInterval(pollLogs, 1_000);
  pollTimer?.unref?.();

  // Controller-side timeout is a safety net; runner also enforces timeout.
  monitor.timeoutHandle = setTimeout(
    () => {
      monitor.terminalIntent = 'timed_out';
      void killTree(runner).finally(() => {
        if (pollTimer) clearInterval(pollTimer);
        finalizeMonitor(monitor, 'timed_out', 1, true, false, `process timed out after ${options.timeoutMs}ms`);
      });
    },
    Math.max(1, options.timeoutMs + 2_000),
  );
  monitor.timeoutHandle.unref?.();

  const finalizeFromRunnerExit = () => {
    if (monitor.settled) return;
    if (pollTimer) clearInterval(pollTimer);
    // The Runner writes and closes its bounded log files before writing the
    // terminal receipt and exiting. Its `exit` event is therefore authoritative;
    // waiting for `close` can strand the Process when an inherited descendant
    // keeps the Runner's stdout/stderr pipe descriptors open.
    pollLogs();
    const receipt = readExitReceipt(options.exitReceiptPath);
    if (receipt) {
      finalizeMonitor(
        monitor,
        statusFromReceipt(receipt),
        receipt.exitCode ?? 1,
        receipt.timedOut === true,
        receipt.cancelled === true,
      );
      return;
    }
    // A controller-owned cancel/timeout is still writing its terminal receipt.
    // Let that authority finish instead of racing it with completed_unknown.
    if (monitor.terminalIntent) return;
    // Runner exited without receipt. The actual command may have succeeded or
    // failed, so do not fabricate a deterministic failure.
    finalizeMonitor(
      monitor,
      'completed_unknown',
      1,
      false,
      false,
      'process runner exited without receipt; outcome unknown',
    );
  };

  runner.on('error', (error) => {
    if (pollTimer) clearInterval(pollTimer);
    finalizeMonitor(monitor, 'failed', 1, false, false, error.message);
  });
  runner.on('exit', finalizeFromRunnerExit);
  runner.on('close', finalizeFromRunnerExit);

  liveMonitors.set(record.processId, monitor);
  // A very short command may let the Runner exit while Controller identity and
  // record setup are still in progress, before these listeners were attached.
  if (runner.exitCode !== null || runner.signalCode !== null) finalizeFromRunnerExit();
  return monitor;
}

function recordToHandle(
  record: ManagedProcessRecord,
  extras?: {
    stdout?: string;
    stderr?: string;
    completed?: boolean;
    deduplicated?: boolean;
    semanticDeduplicated?: boolean;
    observationInterrupted?: boolean;
  },
): ProcessHandle {
  const hintedStatus = effectiveProcessStatus(record, extras?.completed === true);
  const completed = isTerminalProcessStatus(hintedStatus) || record.terminalWritten === true;
  const coherentRecord = hintedStatus === record.status ? record : { ...record, status: hintedStatus };
  const safeRecord = completed ? sanitizeTerminalProcessArtifacts(coherentRecord) : coherentRecord;
  // Short-lived runner output can be fully buffered by the streaming redactor,
  // leaving the Controller-side pipe tail empty even though the authoritative
  // bounded log file was persisted before the exit receipt. A terminal handle
  // must therefore fall back to the durable log, including after Controller
  // recreation, for both output and its compact tail projection.
  const persistedStdout =
    completed && !(extras?.stdout || safeRecord.stdoutTail) && safeRecord.stdoutPath
      ? readFileTailBytes(safeRecord.stdoutPath, PROCESS_LOG_TAIL_BYTES).text
      : undefined;
  const persistedStderr =
    completed && !(extras?.stderr || safeRecord.stderrTail) && safeRecord.stderrPath
      ? readFileTailBytes(safeRecord.stderrPath, PROCESS_LOG_TAIL_BYTES).text
      : undefined;
  const stdout = extras?.stdout
    ? safeProcessText(extras.stdout)
    : completed
      ? safeProcessText(safeRecord.stdoutTail || persistedStdout || '')
      : undefined;
  const stderr = extras?.stderr
    ? safeProcessText(extras.stderr)
    : completed
      ? safeProcessText(safeRecord.stderrTail || persistedStderr || '')
      : undefined;
  return {
    processId: safeRecord.processId,
    commandId: safeRecord.commandId ?? safeRecord.processId,
    status: safeRecord.status,
    contractStatus: processContractStatus(safeRecord.status),
    route: safeRecord.route,
    pid: safeRecord.identity?.pid,
    startedAt: safeRecord.startedAt,
    interactiveWaitMs: safeRecord.interactiveWaitMs,
    timeoutMs: safeRecord.timeoutMs,
    completed,
    observationInterrupted: extras?.observationInterrupted,
    deduplicated: extras?.deduplicated,
    semanticDeduplicated: extras?.semanticDeduplicated,
    requestId: safeRecord.origin?.requestId,
    ok: completed ? safeRecord.status === 'succeeded' : undefined,
    exitCode: safeRecord.exitCode,
    timedOut: safeRecord.timedOut,
    cancelled: safeRecord.status === 'completed_unknown' ? false : safeRecord.cancelled,
    stdout,
    stderr,
    stdoutTail: stdout === undefined ? undefined : tailText(Buffer.from(stdout, 'utf8'), PROCESS_LOG_TAIL_BYTES),
    stderrTail: stderr === undefined ? undefined : tailText(Buffer.from(stderr, 'utf8'), PROCESS_LOG_TAIL_BYTES),
    concurrencyWait: safeRecord.concurrencyWait,
    durableSideEffects: {
      executionJobCount: 0,
      localJobCount: 0,
      workerSpawnCount: 0,
      projectionUpdateCount: 0,
    },
  };
}

export function processRunnerEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return repositoryChildProcessEnvironment(env);
}

function spawnProcessRunner(descriptor: ProcessCommandDescriptor, descriptorPath: string): ChildProcess {
  mkdirSync(dirname(descriptorPath), { recursive: true });
  writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  const entry = resolveProcessRunnerEntryPath();
  const useProcessGroup = process.platform !== 'win32';
  const invocation = resolveProcessRunnerInvocation(entry, descriptorPath);
  // Detached so Controller crash does not kill the runner.
  return spawn(invocation.command, invocation.args, {
    cwd: descriptor.command.cwd,
    env: {
      ...processRunnerEnvironment(),
      FORGE_PROCESS_RUNNER: '1',
    },
    // The Runner always keeps bounded durable files. While Controller is
    // attached, also stream redacted chunks over pipes so it does not stat and
    // reread both log files every 100ms.
    stdio: ['ignore', descriptor.streamLogs ? 'pipe' : 'ignore', descriptor.streamLogs ? 'pipe' : 'ignore'],
    detached: useProcessGroup,
  });
}

/**
 * Spawn once via independent Process Runner.
 * If the process finishes within interactiveWaitMs, return a completed Direct handle.
 * Otherwise return a Managed handle for the same process (no re-exec).
 *
 * Ordering:
 *   classify claims → acquire execution leases → spawn Runner
 * Terminal:
 *   receipt / cancel / timeout / failure → release leases exactly once
 */
export async function spawnManagedProcess(input: SpawnManagedProcessInput): Promise<ProcessHandle> {
  const callerAbortedBeforeAcceptance = input.signal?.aborted === true;
  if (!input.executionIdentity) {
    throw new Error('EXECUTION_IDENTITY_REQUIRED: spawnManagedProcess requires an immutable executionIdentity');
  }
  if (input.executionIdentity.repositoryId !== input.repoId) {
    throw new Error(
      `EXECUTION_IDENTITY_MISMATCH: process repo ${input.repoId} differs from identity ${input.executionIdentity.repositoryId}`,
    );
  }
  if (input.checkoutId && input.executionIdentity.checkoutId !== input.checkoutId) {
    throw new Error(
      `CHECKOUT_ROUTE_MISMATCH: process checkout ${input.checkoutId} differs from identity ${input.executionIdentity.checkoutId}`,
    );
  }
  const guardedIdentity = assertExecutionIdentity({
    controllerHome: input.controllerHome,
    identity: input.executionIdentity,
    cwd: input.command.cwd,
    requestedRepoId: input.repoId,
    requestedCheckoutId: input.checkoutId,
  });
  const command = { ...input.command, cwd: guardedIdentity.resolvedCwd };
  const interactiveWaitMs = Math.max(0, Math.min(input.interactiveWaitMs ?? DEFAULT_INTERACTIVE_WAIT_MS, 120_000));
  const timeoutMs = Math.max(
    interactiveWaitMs + 1,
    Math.min(input.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS, 24 * 60 * 60_000),
  );
  const maxOutputBytes = Math.max(4_096, Math.min(input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, 8 * 1024 * 1024));
  const candidateProcessId = newProcessId();
  const requestId = input.origin?.requestId?.trim() || undefined;
  const commandFingerprint = fingerprintProcessCommand(command);
  const resourceClaims = toProcessClaims(
    scopeResourceClaims(toResourceClaimSpecs(input.resourceClaims ?? []), input.repoId, input.checkoutId),
  );
  const normalizedPrincipalId = input.principalId?.trim() || undefined;
  const identityKey = executionIdentityFingerprint(input.executionIdentity);
  const claimsKey = processClaimsFingerprint(resourceClaims);

  // Request-id idempotency is stronger than active-command reuse.
  if (requestId) {
    const existingBinding = getProcessRequestBinding(input.controllerHome, input.repoId, input.checkoutId, requestId);
    if (existingBinding) {
      if (
        existingBinding.commandFingerprint !== commandFingerprint ||
        (existingBinding.principalId?.trim() || undefined) !== normalizedPrincipalId ||
        (existingBinding.executionIdentityFingerprint !== undefined &&
          existingBinding.executionIdentityFingerprint !== identityKey) ||
        (existingBinding.resourceClaimsFingerprint !== undefined &&
          existingBinding.resourceClaimsFingerprint !== claimsKey)
      ) {
        const existingForMsg = getProcessHandle(input.controllerHome, input.repoId, existingBinding.processId);
        const detail = existingForMsg
          ? ` (bound to processId=${existingBinding.processId}, status=${existingForMsg.status})`
          : ` (bound to processId=${existingBinding.processId})`;
        throw new Error(`PROCESS_REQUEST_ID_CONFLICT: ${requestId}${detail}`);
      }
      const existing = getProcessHandle(input.controllerHome, input.repoId, existingBinding.processId);
      if (!existing) {
        throw new Error(
          `PROCESS_REQUEST_INCOMPLETE: request ${requestId} is bound to missing process ${existingBinding.processId}; refusing re-execution`,
        );
      }
      const existingRecord = getProcessRecord(input.controllerHome, input.repoId, existingBinding.processId);
      if (
        existingRecord &&
        ((existingRecord.principalId?.trim() || undefined) !== normalizedPrincipalId ||
          (existingRecord.executionIdentity !== undefined &&
            executionIdentityFingerprint(existingRecord.executionIdentity) !== identityKey) ||
          processClaimsFingerprint(existingRecord.resourceClaims) !== claimsKey)
      ) {
        throw new Error(`PROCESS_REQUEST_ID_CONFLICT: ${requestId} (bound to processId=${existingBinding.processId}, status=${existing.status})`);
      }
      return { ...existing, deduplicated: true, requestId };
    }
  }

  // Build/test single-flight belongs to Process Runtime, not Work. Reuse only
  // an exact active Process with identical source identity, principal, command
  // and physical resource claims.
  if (input.reuseActiveEquivalent === true && !input.checkExecution) {
    // The latest 100 records can all be terminal while an older build still runs.
    // Use the existing active recovery index, not a bounded history page.
    const equivalent = listRecoverableProcessRecords(input.controllerHome, input.repoId).find(
      (record) =>
        isManagedProcessActive(record) &&
        record.checkoutId === input.checkoutId &&
        (record.principalId ?? undefined) === (input.principalId ?? undefined) &&
        record.origin?.surface === 'command' &&
        record.origin?.toolName === 'execute_command' &&
        record.executionIdentity !== undefined &&
        executionIdentityFingerprint(record.executionIdentity) === identityKey &&
        fingerprintProcessCommand(record.command) === commandFingerprint &&
        processClaimsFingerprint(record.resourceClaims) === claimsKey,
    );
    if (equivalent) {
      let selectedProcessId = equivalent.processId;
      if (requestId) {
        const claim = claimProcessRequest({
          controllerHome: input.controllerHome,
          repoId: input.repoId,
          checkoutId: input.checkoutId,
          requestId,
          commandFingerprint,
          principalId: normalizedPrincipalId,
          executionIdentityFingerprint: identityKey,
          resourceClaimsFingerprint: claimsKey,
          processId: equivalent.processId,
        });
        selectedProcessId = claim.binding.processId;
      }
      const existing = getProcessHandle(input.controllerHome, input.repoId, selectedProcessId);
      if (!existing) {
        throw new Error(
          `PROCESS_ACTIVE_EQUIVALENT_INCOMPLETE: process ${selectedProcessId} disappeared before attachment`,
        );
      }
      return { ...existing, deduplicated: true, requestId };
    }
  }

  const logDir = processLogDir(input.controllerHome, input.repoId);
  mkdirSync(logDir, { recursive: true });
  let processId = candidateProcessId;
  let semanticExisting = false;
  if (input.checkExecution) {
    const semantic = claimProcessCheckExecution({
      controllerHome: input.controllerHome,
      repoId: input.repoId,
      sourceCheckoutId: input.checkoutId,
      scopeKey: input.checkExecution.scopeKey,
      cacheKey: input.checkExecution.cacheKey,
      processId: candidateProcessId,
    });
    processId = semantic.binding.processId;
    semanticExisting = semantic.status === 'existing';
  }
  if (requestId) {
    const claim = claimProcessRequest({
      controllerHome: input.controllerHome,
      repoId: input.repoId,
      checkoutId: input.checkoutId,
      requestId,
      commandFingerprint,
      principalId: normalizedPrincipalId,
      executionIdentityFingerprint: identityKey,
      resourceClaimsFingerprint: claimsKey,
      processId,
    });
    processId = claim.binding.processId;
    if (claim.status === 'existing') {
      const existing = getProcessHandle(input.controllerHome, input.repoId, processId);
      if (!existing) {
        throw new Error(
          `PROCESS_REQUEST_INCOMPLETE: request ${requestId} is bound to missing process ${processId}; refusing re-execution`,
        );
      }
      const existingRecord = getProcessRecord(input.controllerHome, input.repoId, processId);
      if (
        existingRecord &&
        ((existingRecord.principalId?.trim() || undefined) !== normalizedPrincipalId ||
          (existingRecord.executionIdentity !== undefined &&
            executionIdentityFingerprint(existingRecord.executionIdentity) !== identityKey) ||
          processClaimsFingerprint(existingRecord.resourceClaims) !== claimsKey)
      ) {
        throw new Error(`PROCESS_REQUEST_ID_CONFLICT: ${requestId} (bound to processId=${processId}, status=${existing.status})`);
      }
      return {
        ...existing,
        deduplicated: true,
        semanticDeduplicated: semanticExisting || existing.semanticDeduplicated,
        requestId,
      };
    }
  }
  if (semanticExisting) {
    let existing = getProcessHandle(input.controllerHome, input.repoId, processId);
    for (let attempt = 0; !existing && attempt < 20; attempt += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
      existing = getProcessHandle(input.controllerHome, input.repoId, processId);
    }
    if (!existing) {
      throw new Error(
        `PROCESS_CHECK_EXECUTION_INCOMPLETE: semantic Check binding points to missing process ${processId}; refusing duplicate execution`,
      );
    }
    return { ...existing, deduplicated: true, semanticDeduplicated: true, requestId };
  }
  const fenceToken = 1;
  const startedAt = nowIso();
  const stdoutPath = join(logDir, `${processId}.stdout.log`);
  const stderrPath = join(logDir, `${processId}.stderr.log`);
  const exitReceiptPath = receiptPathFor(input.controllerHome, input.repoId, processId);
  const descriptorPath = descriptorPathFor(input.controllerHome, input.repoId, processId);
  const runtimeClaim = getRuntimeWriteClaim();
  const record: ManagedProcessRecord = {
    schemaVersion: 1,
    processId,
    repoId: input.repoId,
    checkoutId: input.checkoutId,
    ...(input.principalId ? { principalId: input.principalId } : {}),
    executionIdentity: input.executionIdentity,
    commandId: input.commandId?.trim() || processId,
    requestFingerprint: requestId ? commandFingerprint : undefined,
    checkExecution: input.checkExecution,
    controllerHome: input.controllerHome,
    status: 'starting',
    route: input.returnHandleImmediately || interactiveWaitMs === 0 ? 'managed' : 'direct',
    command,
    resourceClaims,
    interactiveWaitMs,
    timeoutMs,
    maxOutputBytes,
    startedAt,
    updatedAt: startedAt,
    terminalFenceToken: fenceToken,
    runtimeInstanceId: input.runtimeInstanceId ?? runtimeClaim?.runtimeInstanceId,
    releaseAuthorityRevision: input.releaseAuthorityRevision ?? runtimeClaim?.releaseAuthorityRevision,
    releaseId: input.releaseId ?? runtimeClaim?.releaseId,
    artifactIdentity: input.artifactIdentity ?? runtimeClaim?.artifactIdentity,
    workerProtocolVersion: input.workerProtocolVersion ?? runtimeClaim?.workerProtocolVersion,
    origin: input.origin,
    exitReceiptPath,
    stdoutPath,
    stderrPath,
    commandDescriptorPath: descriptorPath,
    logPath: stdoutPath,
  };
  createProcessRecord(record);
  // Instance-level locator so attachment resolves the target from the handle
  // instead of replaying placement inputs or scanning repository partitions.
  const processScope = processScopeFromKey(input.repoId);
  if (processScope.kind === 'repository' && input.checkoutId) {
    processScope.checkoutId = input.checkoutId;
  }
  recordProcessHandleIndexEntry(input.controllerHome, {
    processId,
    lane: 'managed',
    target: processScopeExecutionTarget(input.controllerHome, processScope),
    principalId: input.principalId,
    commandId: record.commandId,
  });

  if (callerAbortedBeforeAcceptance) {
    completeProcessFromEvidence(input.controllerHome, input.repoId, processId, fenceToken, {
      status: 'cancelled',
      exitCode: 1,
      cancelled: true,
      errorMessage: 'cancelled before spawn',
      exitReceiptPath,
    });
    const cancelled = getProcessRecord(input.controllerHome, input.repoId, processId)!;
    return recordToHandle(cancelled, { completed: true, stdout: '', stderr: 'cancelled before spawn' });
  }

  // Refuse to re-exec if receipt already exists (exactly-once).
  if (existsSync(exitReceiptPath)) {
    const receipt = readExitReceipt(exitReceiptPath);
    if (receipt) {
      const completed = completeProcessFromEvidence(input.controllerHome, input.repoId, processId, fenceToken, {
        status: statusFromReceipt(receipt),
        exitCode: receipt.exitCode,
        timedOut: receipt.timedOut,
        cancelled: receipt.cancelled,
        finishedAt: receipt.finishedAt,
        exitReceiptPath,
        stdoutBytes: receipt.stdoutBytes,
        stderrBytes: receipt.stderrBytes,
        logTruncated: receipt.logTruncated,
      });
      return recordToHandle(completed!, { completed: true });
    }
    // Corrupt receipt present: do not re-exec; surface completed_unknown.
    const completed = completeProcessFromEvidence(input.controllerHome, input.repoId, processId, fenceToken, {
      status: 'completed_unknown',
      exitCode: 1,
      exitReceiptPath,
      errorMessage: 'exit receipt exists but is corrupt; refusing re-exec',
    });
    return recordToHandle(completed!, { completed: true });
  }

  // Lease admission is independent from the interactive response budget. Live
  // device checks may remain queued longer than 30 seconds; the caller owns
  // the bounded queue budget (up to one day), not a hidden Runtime clamp.
  const leaseWaitMs = Number.isFinite(input.leaseWaitMs)
    ? Math.max(0, Math.min(Math.trunc(input.leaseWaitMs!), 24 * 60 * 60_000))
    : 0;
  // Acquire real execution leases BEFORE spawning the runner. Fail closed on conflict.
  let leaseRefs: ProcessLeaseRef[] = [];
  if (resourceClaims.length > 0) {
    let acquisition: ReturnType<typeof acquireExecutionLeases>;
    try {
      acquisition = acquireExecutionLeases(
        input.controllerHome,
        input.repoId,
        processOwnerJobId(processId),
        toResourceClaimSpecs(resourceClaims),
        {
          ttlMs: Math.max(30_000, timeoutMs + 30_000),
          visibility: 'ephemeral',
          notifyScheduler: false,
          invalidateProjection: false,
          emitRuntimeEvent: false,
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = completeProcessFromEvidence(
        input.controllerHome,
        input.repoId,
        processId,
        fenceToken,
        {
          status: 'failed',
          exitCode: 1,
          errorMessage: `PROCESS_LEASE_ACQUISITION_FAILED_BEFORE_SPAWN: ${message}`,
          exitReceiptPath,
        },
        { authority: 'durable_pre_spawn_abandonment' },
      );
      return recordToHandle(failed ?? record, { completed: true, stdout: '', stderr: message });
    }
    if (!acquisition.acquired) {
      // A Runtime cutover can outlive the Controller monitor for the command
      // that requested the cutover: the independent Process Runner writes its
      // durable receipt after the new Runtime has already completed startup
      // recovery. Reconcile only the exact Process owners that block this
      // acquisition, then retry once. Live/identity-matching processes remain
      // active and keep their leases; no fence is bypassed.
      const blockingProcessIds = [
        ...new Set(
          acquisition.blockers
            .map((blocker) =>
              blocker.ownerJobId.startsWith('process:') ? blocker.ownerJobId.slice('process:'.length) : '',
            )
            .filter(Boolean),
        ),
      ];
      if (blockingProcessIds.length > 0) {
        for (const blockingProcessId of blockingProcessIds) {
          getProcessHandle(input.controllerHome, input.repoId, blockingProcessId);
        }
        acquisition = acquireExecutionLeases(
          input.controllerHome,
          input.repoId,
          processOwnerJobId(processId),
          toResourceClaimSpecs(resourceClaims),
          {
            ttlMs: Math.max(30_000, timeoutMs + 30_000),
            visibility: 'ephemeral',
            notifyScheduler: false,
            invalidateProjection: false,
            emitRuntimeEvent: false,
          },
        );
      }
    }
    // Minimal bounded queue behavior: when the caller opts in, wait for
    // conflicting leases to release instead of failing immediately. The Lease
    // store remains the single conflict authority; this loop only polls it.
    if (!acquisition.acquired && leaseWaitMs > 0) {
      const resourceKeys = [...new Set(acquisition.blockers.map((blocker) => blocker.resourceKey))].sort();
      const wait = processConcurrencyWaitProjection({
        source: 'resource_lease',
        blockerCode: 'resource_claim_conflict',
        disposition: 'wait',
        semanticScopeKeys: [],
        resourceKeys,
        wakeTrigger: { kind: 'resource_release', resourceKeys },
      });
      // The Process record is the existing admission receipt. The caller can
      // return a managed handle while this original request continues waiting.
      // No second Job/Queue/Controller is created.
      const queued = updateProcessRecord(input.controllerHome, input.repoId, processId, {
        route: 'managed',
        concurrencyWait: wait,
      });
      if (queued) input.onAdmissionWait?.(recordToHandle(queued, { completed: false }));
      const leaseDeadline = Date.now() + leaseWaitMs;
      let lastHeartbeat = Date.now();
      while (!acquisition.acquired && Date.now() < leaseDeadline) {
        const current = getProcessRecord(input.controllerHome, input.repoId, processId);
        if (current?.terminalWritten) return recordToHandle(current, { completed: true });
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
        const afterSleep = getProcessRecord(input.controllerHome, input.repoId, processId);
        if (afterSleep?.terminalWritten) return recordToHandle(afterSleep, { completed: true });
        // An active waiter must not look like an abandoned pre-spawn request
        // to Process maintenance. Abandoned waiters still reconcile normally.
        if (Date.now() - lastHeartbeat >= 30_000) {
          updateProcessRecord(input.controllerHome, input.repoId, processId, { concurrencyWait: wait });
          lastHeartbeat = Date.now();
        }
        acquisition = acquireExecutionLeases(
          input.controllerHome,
          input.repoId,
          processOwnerJobId(processId),
          toResourceClaimSpecs(resourceClaims),
          {
            ttlMs: Math.max(30_000, timeoutMs + 30_000),
            visibility: 'ephemeral',
            notifyScheduler: false,
            invalidateProjection: false,
            emitRuntimeEvent: false,
          },
        );
      }
    }
    if (!acquisition.acquired) {
      const resourceKeys = [...new Set(acquisition.blockers.map((blocker) => blocker.resourceKey))].sort();
      // One owner may hold several claims. Expose a joinable Process only when
      // every conflict belongs to that one exact owner, never a guessed first.
      const ownerIds = [...new Set(acquisition.blockers.map((blocker) => blocker.ownerJobId))];
      const ownerId = ownerIds.length === 1 ? ownerIds[0] : undefined;
      const isProcessOwner = Boolean(ownerId?.startsWith('process:'));
      const blockingProcessId = isProcessOwner ? ownerId!.slice('process:'.length) : undefined;
      const blockingProcess = blockingProcessId
        ? getProcessRecord(input.controllerHome, input.repoId, blockingProcessId)
        : undefined;
      // A missing or terminal Process record cannot be joined. Keep unknown
      // ownership distinct from a known non-Work owner; only a live Process
      // may be projected as the exact join target.
      const activeBlockingProcess =
        blockingProcess && isManagedProcessActive(blockingProcess) ? blockingProcess : undefined;
      const blockingOwnerRelation: ExecutionConcurrencyWaitProjection['blockingOwnerRelation'] = !ownerId
        ? 'unknown'
        : !isProcessOwner
          ? 'non_process_owner'
          : !blockingProcess || !activeBlockingProcess
            ? 'unknown'
            : 'process_owner';
      const wait = processConcurrencyWaitProjection({
        source: 'resource_lease',
        blockerCode: 'resource_claim_conflict',
        disposition: 'wait',
        blockingProcessId: activeBlockingProcess ? blockingProcessId : undefined,
        blockingOwnerRelation,
        semanticScopeKeys: [],
        resourceKeys,
        wakeTrigger: { kind: 'resource_release', resourceKeys },
      });
      // The rejected request never spawned; the Process record itself is the
      // durable admission receipt. Do not mirror this conflict into semantic state.
      updateProcessRecord(input.controllerHome, input.repoId, processId, { concurrencyWait: wait });
      const blockers = acquisition.blockers.map((b) => `${b.resourceKey}@${b.ownerJobId}`).join(', ');
      completeProcessFromEvidence(input.controllerHome, input.repoId, processId, fenceToken, {
        status: 'failed',
        exitCode: 1,
        errorMessage: `PROCESS_LEASE_CONFLICT: ${blockers || 'resource busy'}`,
        exitReceiptPath,
      });
      const failed = getProcessRecord(input.controllerHome, input.repoId, processId)!;
      return recordToHandle(failed, {
        completed: true,
        stdout: '',
        stderr: failed.error?.message ?? `PROCESS_LEASE_CONFLICT: ${blockers}`,
      });
    }
    const afterAdmission = getProcessRecord(input.controllerHome, input.repoId, processId);
    if (afterAdmission?.terminalWritten) {
      // Cancellation can race the precise moment the final conflicting owner
      // releases. Release only the newly obtained fenced set, never dispatch.
      releaseExecutionLeases(
        input.controllerHome,
        input.repoId,
        processOwnerJobId(processId),
        acquisition.leases.map((lease) => ({
          leaseId: lease.leaseId,
          fencingToken: lease.fencingToken,
          repoId: lease.repoId,
          checkoutId: lease.checkoutId,
          resourceKey: lease.resourceKey,
        })),
        { visibility: 'ephemeral', notifyScheduler: false, invalidateProjection: false, emitRuntimeEvent: false },
      );
      return recordToHandle(afterAdmission, { completed: true });
    }
    leaseRefs = acquisition.leases.map((lease) => ({
      leaseId: lease.leaseId,
      resourceKey: lease.resourceKey,
      fencingToken: lease.fencingToken,
      expiresAt: lease.expiresAt,
      repoId: lease.repoId,
      checkoutId: lease.checkoutId,
    }));
    updateProcessRecord(input.controllerHome, input.repoId, processId, { leaseRefs, concurrencyWait: undefined });
  }

  // A checkout may change while a device admission waits in another session.
  // Revalidate its physical identity and original HEAD before crossing spawn.
  // Never silently test newer source under the queued Check's old evidence ID.
  if (input.executionIdentity.expectedHead || leaseWaitMs > 0) {
    try {
      const resumedIdentity = assertExecutionIdentity({
        controllerHome: input.controllerHome,
        identity: input.executionIdentity,
        cwd: command.cwd,
        requestedRepoId: input.repoId,
        requestedCheckoutId: input.checkoutId,
      });
      if (
        leaseWaitMs > 0 &&
        guardedIdentity.currentHead &&
        resumedIdentity.currentHead !== guardedIdentity.currentHead
      ) {
        throw new Error('PROCESS_QUEUED_CHECK_SOURCE_CHANGED: checkout HEAD changed while waiting for device');
      }
    } catch (error) {
      releaseProcessLeasesOnce(input.controllerHome, input.repoId, processId);
      const message = error instanceof Error ? error.message : String(error);
      const failed = completeProcessFromEvidence(
        input.controllerHome,
        input.repoId,
        processId,
        fenceToken,
        {
          status: 'failed',
          exitCode: 1,
          errorMessage: message,
          exitReceiptPath,
        },
        { authority: 'durable_pre_spawn_abandonment' },
      );
      return recordToHandle(failed ?? record, { completed: true, stderr: message });
    }
  }
  const descriptor: ProcessCommandDescriptor = {
    schemaVersion: 1,
    processId,
    repoId: input.repoId,
    controllerHome: input.controllerHome,
    command,
    ...(input.trustedRuntimeChild ? { trustedRuntimeChild: input.trustedRuntimeChild } : {}),
    timeoutMs,
    maxStdoutBytes: maxOutputBytes,
    maxStderrBytes: maxOutputBytes,
    stdoutPath,
    stderrPath,
    exitReceiptPath,
    startedAt,
    streamLogs: true,
  };

  let runner: ChildProcess;
  try {
    runner = spawnProcessRunner(descriptor, descriptorPath);
  } catch (error) {
    // Spawn failed — release any leases acquired above.
    releaseProcessLeasesOnce(input.controllerHome, input.repoId, processId);
    const message = error instanceof Error ? error.message : String(error);
    completeProcessFromEvidence(input.controllerHome, input.repoId, processId, fenceToken, {
      status: 'failed',
      exitCode: 1,
      errorMessage: message,
      exitReceiptPath,
    });
    const failed = getProcessRecord(input.controllerHome, input.repoId, processId)!;
    return recordToHandle(failed, { completed: true, stdout: '', stderr: message });
  }

  // Unref so controller event loop can exit independently of long-lived runners
  // only after we have identity — keep ref while monitoring.
  try {
    runner.unref?.();
  } catch {
    /* ignore */
  }

  // Immediate spawn failure (no PID) → release leases.
  if (!runner.pid) {
    releaseProcessLeasesOnce(input.controllerHome, input.repoId, processId);
    completeProcessFromEvidence(input.controllerHome, input.repoId, processId, fenceToken, {
      status: 'failed',
      exitCode: 1,
      errorMessage: 'process runner failed to spawn (no pid)',
      exitReceiptPath,
    });
    const failed = getProcessRecord(input.controllerHome, input.repoId, processId)!;
    return recordToHandle(failed, { completed: true, stdout: '', stderr: 'process runner failed to spawn' });
  }

  const captured = captureIdentity(runner.pid);
  const runningRecord = updateProcessRecord(input.controllerHome, input.repoId, processId, {
    status: 'running',
    identity: captured.identity,
    identityUntrusted: captured.identityUntrusted === true,
    exitReceiptPath,
    logPath: stdoutPath,
    stdoutPath,
    stderrPath,
    leaseRefs,
  })!;

  const monitor = attachRunnerMonitor(
    { ...record, status: 'running', identity: captured.identity, leaseRefs },
    runner,
    {
      timeoutMs,
      maxOutputBytes,
      stdoutPath,
      stderrPath,
      exitReceiptPath,
      descriptorPath,
    },
  );

  if (input.returnHandleImmediately || interactiveWaitMs === 0) {
    // The initial record already chose route=managed for this branch; reuse the
    // running-state write above instead of performing another durable write+read.
    return recordToHandle({ ...runningRecord, route: 'managed' }, { completed: false });
  }

  const completed = await new Promise<ManagedProcessRecord | 'timeout' | 'interrupted'>((resolve) => {
    let settled = false;
    const finish = (done: ManagedProcessRecord | 'timeout' | 'interrupted') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      const index = monitor.waiters.indexOf(finish);
      if (index >= 0) monitor.waiters.splice(index, 1);
      resolve(done);
    };
    const timer = setTimeout(() => finish('timeout'), interactiveWaitMs);
    timer.unref?.();
    const onAbort = () => finish('interrupted');
    monitor.waiters.push(finish);
    if (input.signal?.aborted) onAbort();
    else input.signal?.addEventListener('abort', onAbort, { once: true });
    if (monitor.settled) {
      const current = getProcessRecord(input.controllerHome, input.repoId, processId);
      if (current?.terminalWritten) {
        finish(current);
      }
    }
  });

  if (completed === 'timeout' || completed === 'interrupted') {
    const current = getProcessRecord(input.controllerHome, input.repoId, processId)!;
    if (current.terminalWritten) return recordToHandle(current, { completed: true });
    updateProcessRecord(input.controllerHome, input.repoId, processId, { route: 'managed' });
    const managed = getProcessRecord(input.controllerHome, input.repoId, processId)!;
    return recordToHandle(
      { ...managed, route: 'managed' },
      {
        completed: false,
        ...(completed === 'interrupted' ? { observationInterrupted: true } : {}),
      },
    );
  }

  const stdout = monitor.stdoutTail.length
    ? capProcessOutput(safeProcessText(monitor.stdoutTail.toString('utf8')), maxOutputBytes)
    : (completed.stdoutTail ?? '');
  const stderr = monitor.stderrTail.length
    ? capProcessOutput(safeProcessText(monitor.stderrTail.toString('utf8')), maxOutputBytes)
    : (completed.stderrTail ?? '');
  return recordToHandle(completed, { completed: true, stdout, stderr });
}

/**
 * The same Process and lease admission continue after an interactive caller
 * receives a managed handle. This is not a second queue or execution owner.
 */
export async function spawnWithQueuedAdmission(
  input: SpawnManagedProcessInput,
  usesLiveDevice: boolean,
): Promise<ProcessHandle> {
  if (!usesLiveDevice) return spawnManagedProcess(input);
  let notifyQueued: (handle: ProcessHandle) => void = () => {};
  const queuedHandle = new Promise<ProcessHandle>((resolve) => {
    notifyQueued = resolve;
  });
  const execution = spawnManagedProcess({ ...input, onAdmissionWait: notifyQueued });
  return Promise.race([execution, queuedHandle]);
}

function applyReceiptIfPresent(
  controllerHome: string,
  repoId: string,
  processId: string,
  record: ManagedProcessRecord,
): ManagedProcessRecord | undefined {
  const receipt =
    readExitReceipt(record.exitReceiptPath) ?? readExitReceipt(receiptPathFor(controllerHome, repoId, processId));
  if (!receipt) return undefined;
  if (receipt.processId !== processId) return undefined;
  if (!receipt.finishedAt || !Number.isFinite(Date.parse(receipt.finishedAt))) return undefined;
  if (receipt.commandExecutedOnce === false) return undefined;
  if (record.status === 'completed_unknown' && record.terminalWritten === true && receipt.commandExecutedOnce !== true)
    return undefined;
  if (receipt.exitCode !== null && !Number.isInteger(receipt.exitCode)) return undefined;
  return completeProcessFromEvidence(
    controllerHome,
    repoId,
    processId,
    record.terminalFenceToken,
    {
      status: statusFromReceipt(receipt),
      exitCode: receipt.exitCode,
      timedOut: receipt.timedOut,
      cancelled: receipt.cancelled,
      finishedAt: receipt.finishedAt,
      exitReceiptPath: record.exitReceiptPath ?? receiptPathFor(controllerHome, repoId, processId),
      stdoutBytes: receipt.stdoutBytes,
      stderrBytes: receipt.stderrBytes,
      stdoutStoredBytes: receipt.stdoutStoredBytes,
      stderrStoredBytes: receipt.stderrStoredBytes,
      logTruncated: receipt.logTruncated,
    },
    { authority: 'durable_exit_receipt' },
  );
}

function reconcileObservedTerminalProcess(
  controllerHome: string,
  repoId: string,
  record: ManagedProcessRecord,
): ManagedProcessRecord {
  if (!isManagedProcessTerminal(record)) return record;
  if (record.status === 'completed_unknown') {
    const fromReceipt = applyReceiptIfPresent(controllerHome, repoId, record.processId, record);
    if (fromReceipt && fromReceipt.status !== 'completed_unknown') return fromReceipt;
  }
  const reconciled = releaseProcessLeasesOnce(controllerHome, repoId, record.processId) ?? record;
  cleanupTerminalRunnerReceipts(reconciled);
  return reconciled;
}

export function getProcessHandle(controllerHome: string, repoId: string, processId: string): ProcessHandle | undefined {
  const record = getProcessRecord(controllerHome, repoId, processId);
  if (!record) return undefined;
  if (record.terminalWritten === true) {
    return recordToHandle(reconcileObservedTerminalProcess(controllerHome, repoId, record), { completed: true });
  }
  if (isManagedProcessActive(record) && !liveMonitors.has(processId)) {
    // A lease-waiting Process has not spawned an OS child yet. It is a valid
    // joinable managed request, not a dead PID / completed_unknown.
    if (record.status === 'starting' && record.concurrencyWait?.source === 'resource_lease') {
      return recordToHandle(record, { completed: false });
    }
    const fromReceipt = applyReceiptIfPresent(controllerHome, repoId, processId, record);
    if (fromReceipt) return recordToHandle(fromReceipt, { completed: true });
    if (!identityStillMatches(record.identity, record.identityUntrusted)) {
      const completed = completeProcessFromEvidence(controllerHome, repoId, processId, record.terminalFenceToken, {
        status: 'completed_unknown',
        errorMessage: 'process no longer matches stored identity; exit code unknown',
      });
      return completed ? recordToHandle(completed, { completed: true }) : undefined;
    }
  }
  return recordToHandle(getProcessRecord(controllerHome, repoId, processId)!);
}

/** Read the canonical Process record's managed lane and exact checkout binding. */
export function getManagedProcessExecutionBinding(
  controllerHome: string,
  repoId: string,
  processId: string,
): { checkoutId?: string } | undefined {
  const record = getProcessRecord(controllerHome, repoId, processId);
  if (!record || record.route !== 'managed') return undefined;
  return { checkoutId: record.checkoutId };
}

export async function waitForProcess(
  controllerHome: string,
  repoId: string,
  processId: string,
  options: WaitProcessOptions = {},
): Promise<ProcessHandle> {
  const existing = getProcessRecord(controllerHome, repoId, processId);
  if (!existing) throw new Error(`PROCESS_NOT_FOUND: ${processId}`);
  if (existing.terminalWritten) {
    return recordToHandle(reconcileObservedTerminalProcess(controllerHome, repoId, existing), { completed: true });
  }

  const monitor = liveMonitors.get(processId);
  if (monitor) {
    const waitMs = options.timeoutMs ?? existing.timeoutMs;
    const done = await new Promise<ManagedProcessRecord | 'timeout' | 'interrupted'>((resolve) => {
      let settled = false;
      const finish = (record: ManagedProcessRecord | 'timeout' | 'interrupted') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        const index = monitor.waiters.indexOf(finish);
        if (index >= 0) monitor.waiters.splice(index, 1);
        resolve(record);
      };
      const timer = setTimeout(() => finish('timeout'), Math.max(1, waitMs));
      timer.unref?.();
      const onAbort = () => finish('interrupted');
      options.signal?.addEventListener('abort', onAbort, { once: true });
      monitor.waiters.push(finish);
      if (options.signal?.aborted) onAbort();
      if (monitor.settled) {
        const current = getProcessRecord(controllerHome, repoId, processId);
        if (current?.terminalWritten) {
          finish(current);
        }
      }
    });
    if (done === 'timeout') {
      return recordToHandle(getProcessRecord(controllerHome, repoId, processId)!, { completed: false });
    }
    if (done === 'interrupted') {
      const current = getProcessRecord(controllerHome, repoId, processId);
      if (!current) throw new Error(`PROCESS_NOT_FOUND: ${processId}`);
      if (current.terminalWritten) {
        return recordToHandle(reconcileObservedTerminalProcess(controllerHome, repoId, current), { completed: true });
      }
      return recordToHandle(current, { completed: false, observationInterrupted: true });
    }
    // A validated Runner exit may arrive while another Process writer holds the
    // exact record CAS lock. Return that receipt-backed outcome to this waiter;
    // only durable terminal records may run lease/receipt cleanup. A later
    // get/wait reconciles the same receipt after the lock is released.
    return recordToHandle(
      done.terminalWritten ? reconcileObservedTerminalProcess(controllerHome, repoId, done) : done,
      { completed: true },
    );
  }

  // No live monitor — poll receipt / identity (Controller restart attach path).
  const deadline = Date.now() + Math.max(1, options.timeoutMs ?? 15_000);
  let pollIntervalMs = 100;
  while (Date.now() < deadline) {
    const current = getProcessRecord(controllerHome, repoId, processId);
    if (!current) throw new Error(`PROCESS_NOT_FOUND: ${processId}`);
    const remainingLockBudgetMs = Math.min(PROCESS_RECORD_LOCK_RETRY_BUDGET_MS, Math.max(0, deadline - Date.now()));
    if (current.terminalWritten) {
      const reconciled = await runWithProcessRecordLockRetry(
        () => reconcileObservedTerminalProcess(controllerHome, repoId, current),
        remainingLockBudgetMs,
      );
      return recordToHandle(reconciled, { completed: true });
    }
    const fromReceipt = await runWithProcessRecordLockRetry(
      () => applyReceiptIfPresent(controllerHome, repoId, processId, current),
      remainingLockBudgetMs,
    );
    if (fromReceipt) return recordToHandle(fromReceipt, { completed: true });
    if (options.signal?.aborted) return recordToHandle(current, { completed: false, observationInterrupted: true });
    if (current.status === 'starting' && current.concurrencyWait?.source === 'resource_lease') {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      continue;
    }
    if (!identityStillMatches(current.identity, current.identityUntrusted)) {
      // The independent Runner atomically writes its durable receipt before it
      // exits, but process identity observation and filesystem visibility can
      // cross during restart attach. Give the receipt a short bounded grace
      // window before committing the irreversible completed_unknown fallback.
      const receiptGraceDeadline = Math.min(deadline, Date.now() + PROCESS_RECOVERY_RECEIPT_GRACE_MS);
      let identityRecovered = false;
      while (Date.now() < receiptGraceDeadline) {
        await new Promise((r) => setTimeout(r, PROCESS_RECOVERY_RECEIPT_POLL_MS));
        const latest = getProcessRecord(controllerHome, repoId, processId);
        if (!latest) throw new Error(`PROCESS_NOT_FOUND: ${processId}`);
        if (latest.terminalWritten)
          return recordToHandle(reconcileObservedTerminalProcess(controllerHome, repoId, latest), { completed: true });
        const delayedReceipt = applyReceiptIfPresent(controllerHome, repoId, processId, latest);
        if (delayedReceipt) return recordToHandle(delayedReceipt, { completed: true });
        if (options.signal?.aborted) return recordToHandle(latest, { completed: false, observationInterrupted: true });
        if (identityStillMatches(latest.identity, latest.identityUntrusted)) {
          identityRecovered = true;
          break;
        }
      }
      if (identityRecovered) continue;
      const latest = getProcessRecord(controllerHome, repoId, processId)!;
      const delayedReceipt = applyReceiptIfPresent(controllerHome, repoId, processId, latest);
      if (delayedReceipt) return recordToHandle(delayedReceipt, { completed: true });
      if (options.signal?.aborted) return recordToHandle(latest, { completed: false, observationInterrupted: true });
      if (identityStillMatches(latest.identity, latest.identityUntrusted)) continue;
      const completed = completeProcessFromEvidence(controllerHome, repoId, processId, latest.terminalFenceToken, {
        status: 'completed_unknown',
        errorMessage:
          'process exited while controller was offline and no exit receipt was found after receipt grace period',
      });
      return recordToHandle(completed!, { completed: true });
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    pollIntervalMs = Math.min(1_000, pollIntervalMs * 2);
  }
  const finalRecord = getProcessRecord(controllerHome, repoId, processId);
  if (!finalRecord) throw new Error(`PROCESS_NOT_FOUND: ${processId}`);
  if (finalRecord.terminalWritten)
    return recordToHandle(reconcileObservedTerminalProcess(controllerHome, repoId, finalRecord), { completed: true });
  const finalReceipt = applyReceiptIfPresent(controllerHome, repoId, processId, finalRecord);
  if (finalReceipt) return recordToHandle(finalReceipt, { completed: true });
  return recordToHandle(finalRecord, {
    completed: false,
    ...(options.signal?.aborted ? { observationInterrupted: true } : {}),
  });
}

const PROCESS_RECORD_LOCK_RETRY_INTERVAL_MS = 10;
const PROCESS_RECORD_LOCK_RETRY_BUDGET_MS = 1_500;

async function runWithProcessRecordLockRetry<T>(
  action: () => T,
  budgetMs = PROCESS_RECORD_LOCK_RETRY_BUDGET_MS,
): Promise<T> {
  const deadline = Date.now() + Math.max(0, budgetMs);
  while (true) {
    try {
      return action();
    } catch (error) {
      if (!(error instanceof ControllerLockContentionError) || Date.now() >= deadline) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(PROCESS_RECORD_LOCK_RETRY_INTERVAL_MS, Math.max(1, deadline - Date.now()))),
      );
    }
  }
}

export async function cancelProcess(controllerHome: string, repoId: string, processId: string): Promise<ProcessHandle> {
  const record = getProcessRecord(controllerHome, repoId, processId);
  if (!record) throw new Error(`PROCESS_NOT_FOUND: ${processId}`);
  if (record.terminalWritten) {
    const reconciled = await runWithProcessRecordLockRetry(() =>
      reconcileObservedTerminalProcess(controllerHome, repoId, record),
    );
    return recordToHandle(reconciled, { completed: true });
  }

  // Process control is itself a writer mutation. Fence BEFORE sending any
  // signal so a passive/stale runtime cannot kill the active runtime's work.
  assertRuntimeMayWriteOrThrow('cancel_process', controllerHome);

  // A cancellation request cannot replace an outcome the Runner already proved.
  const fromReceipt = await runWithProcessRecordLockRetry(() =>
    applyReceiptIfPresent(controllerHome, repoId, processId, record),
  );
  if (fromReceipt) return recordToHandle(fromReceipt, { completed: true });

  const monitor = liveMonitors.get(processId);
  if (monitor) {
    monitor.terminalIntent = 'cancelled';
    await killTree(monitor.child);
    await new Promise((r) => setTimeout(r, 100));
    const after = getProcessRecord(controllerHome, repoId, processId);
    if (after && !after.terminalWritten) {
      // Write controller-side cancel receipt if runner did not.
      const path = after.exitReceiptPath ?? receiptPathFor(controllerHome, repoId, processId);
      if (!existsSync(path)) {
        writeExitReceipt(path, {
          schemaVersion: 1,
          processId,
          exitCode: 1,
          finishedAt: nowIso(),
          cancelled: true,
        });
      }
      finalizeMonitor(monitor, 'cancelled', 1, false, true);
    }
    const latest = getProcessRecord(controllerHome, repoId, processId);
    if (latest && !latest.terminalWritten) {
      const committed = await runWithProcessRecordLockRetry(() =>
        applyReceiptIfPresent(controllerHome, repoId, processId, latest),
      );
      if (committed) return recordToHandle(committed, { completed: true });
    }
    return recordToHandle(getProcessRecord(controllerHome, repoId, processId)!, { completed: true });
  }

  let verifiedCancellation = record.status === 'starting' && !record.identity;
  if (record.identity && !record.identityUntrusted && identityStillMatches(record.identity, false)) {
    const termination = await terminateProcessTree(record.identity.pid, {
      gracePeriodMs: 200,
      killAfterMs: 1_500,
      pollIntervalMs: 25,
    });
    // Cross-process cancel races with the owning monitor's terminal CAS when
    // the Runner exits on SIGTERM. Yield briefly on per-record lock contention
    // and prefer any already-committed terminal record before writing a fallback.
    const receiptAfterSignal = await runWithProcessRecordLockRetry(() =>
      applyReceiptIfPresent(controllerHome, repoId, processId, record),
    );
    if (receiptAfterSignal) return recordToHandle(receiptAfterSignal, { completed: true });
    const latestAfterSignal = getProcessRecord(controllerHome, repoId, processId);
    if (latestAfterSignal?.terminalWritten) {
      const reconciled = await runWithProcessRecordLockRetry(() =>
        reconcileObservedTerminalProcess(controllerHome, repoId, latestAfterSignal),
      );
      return recordToHandle(reconciled, { completed: true });
    }
    if (!termination.exited) {
      return recordToHandle(latestAfterSignal ?? getProcessRecord(controllerHome, repoId, processId)!, {
        completed: false,
      });
    }
    verifiedCancellation = termination.signaled;
  }
  if (!verifiedCancellation) {
    await runWithProcessRecordLockRetry(() =>
      completeProcessFromEvidence(controllerHome, repoId, processId, record.terminalFenceToken, {
        status: 'completed_unknown',
        cancelled: false,
        errorMessage: 'cancellation not verified; process identity or termination evidence unavailable',
      }),
    );
    return recordToHandle(getProcessRecord(controllerHome, repoId, processId)!, { completed: true });
  }

  const path = record.exitReceiptPath ?? receiptPathFor(controllerHome, repoId, processId);
  if (!existsSync(path)) {
    writeExitReceipt(path, {
      schemaVersion: 1,
      processId,
      exitCode: 1,
      finishedAt: nowIso(),
      cancelled: true,
    });
  }
  await runWithProcessRecordLockRetry(() =>
    completeProcessFromEvidence(controllerHome, repoId, processId, record.terminalFenceToken, {
      status: 'cancelled',
      exitCode: 1,
      cancelled: true,
      exitReceiptPath: path,
    }),
  );
  return recordToHandle(getProcessRecord(controllerHome, repoId, processId)!, { completed: true });
}

export function readProcessLogs(
  controllerHome: string,
  repoId: string,
  processId: string,
  maxBytes = PROCESS_LOG_TAIL_BYTES,
): ProcessLogSlice | undefined {
  let record = getProcessRecord(controllerHome, repoId, processId);
  if (!record) return undefined;
  record = sanitizeTerminalProcessArtifacts(record);
  const stdout = readFileTailBytes(record.stdoutPath ?? '', maxBytes);
  const stderr = readFileTailBytes(record.stderrPath ?? '', maxBytes);
  return {
    processId,
    stdout: stdout.text || safeProcessText(record.stdoutTail ?? ''),
    stderr: stderr.text || safeProcessText(record.stderrTail ?? ''),
    stdoutBytes: stdout.fileBytes || record.stdoutBytes || 0,
    stderrBytes: stderr.fileBytes || record.stderrBytes || 0,
    truncated: stdout.fileBytes > maxBytes || stderr.fileBytes > maxBytes || record.logTruncated === true,
  };
}

/**
 * Sanitize bounded historical Process Runtime artifacts without returning any
 * command output. Active processes are left alone because their runner may
 * still be appending; new runners redact before persistence.
 */
export function sanitizeHistoricalProcessArtifacts(
  controllerHome: string,
  repoId: string,
  limit = 10_000,
): { scanned: number; eligible: number; changed: number; failed: number; processIds: string[] } {
  const records = listProcessRecords(controllerHome, repoId, Math.max(1, limit));
  let eligible = 0;
  let changed = 0;
  let failed = 0;
  const processIds: string[] = [];
  for (const record of records) {
    if (!isManagedProcessTerminal(record)) continue;
    eligible += 1;
    try {
      const before = record.outputRedaction?.sanitizedAt;
      const sanitized = sanitizeTerminalProcessArtifacts(record);
      if (sanitized.outputRedaction?.sanitizedAt && sanitized.outputRedaction.sanitizedAt !== before) {
        changed += 1;
        processIds.push(record.processId);
      }
    } catch {
      failed += 1;
    }
  }
  return { scanned: records.length, eligible, changed, failed, processIds };
}

/**
 * Re-discover running processes after Controller restart.
 * Does not re-spawn; only re-validates identity and applies runner receipts.
 * Releases leases for terminal processes (exactly once) when this runtime may write.
 */
export function recoverManagedProcesses(
  controllerHome: string,
  repoId: string,
): {
  recovered: string[];
  orphaned: string[];
  orphanedRequestBindings: string[];
  completedUnknown: string[];
  completedFromReceipt: string[];
  leasesReleased: string[];
} {
  const recovered: string[] = [];
  const orphaned: string[] = [];
  const completedUnknown: string[] = [];
  const completedFromReceipt: string[] = [];
  const leasesReleased: string[] = [];
  for (const record of listRecoverableProcessRecords(controllerHome, repoId)) {
    const processId = record.processId;
    if (liveMonitors.has(processId)) { recovered.push(processId); continue; }
    if (isManagedProcessTerminal(record)) {
      const reconciled = reconcileObservedTerminalProcess(controllerHome, repoId, record);
      sanitizeTerminalProcessArtifacts(reconciled);
      if (record.status === 'completed_unknown' && reconciled.status !== 'completed_unknown') completedFromReceipt.push(processId);
      if (record.leasesReleased !== true && (record.leaseRefs?.length ?? 0) > 0 && reconciled.leasesReleased) leasesReleased.push(processId);
      continue;
    }
    const fromReceipt = applyReceiptIfPresent(controllerHome, repoId, processId, record);
    if (fromReceipt) {
      sanitizeTerminalProcessArtifacts(fromReceipt);
      completedFromReceipt.push(processId);
      if (fromReceipt.leasesReleased) leasesReleased.push(processId);
      continue;
    }
    if (identityStillMatches(record.identity, record.identityUntrusted) && !processRuntimeIdentityMatches(record)) continue;
    if (identityStillMatches(record.identity, record.identityUntrusted)) {
      updateProcessRecord(controllerHome, repoId, processId, { status: 'running_recovered', route: 'managed' }, { allowTerminal: false });
      if ((record.leaseRefs?.length ?? 0) > 0) {
        try {
          renewExecutionLeases(controllerHome, repoId, processOwnerJobId(processId), Math.max(30_000, record.timeoutMs), record.leaseRefs!.map((ref) => ({ leaseId: ref.leaseId, fencingToken: ref.fencingToken, resourceKey: ref.resourceKey })));
        } catch { /* fenced or missing — leave for active writer */ }
      }
      recovered.push(processId);
      continue;
    }
    if (record.identityUntrusted || record.identity?.processStartTime?.startsWith('untrusted:') || record.identity?.processStartTime?.startsWith('fallback:')) {
      const completed = completeProcessFromEvidence(controllerHome, repoId, processId, record.terminalFenceToken, { status: 'completed_unknown', errorMessage: 'process identity was untrusted; exit code cannot be recovered after restart' });
      if (completed) sanitizeTerminalProcessArtifacts(completed);
      completedUnknown.push(processId);
      continue;
    }
    const preSpawn = reconcilePreSpawnRestartRecord({
      record,
      descriptorPath: record.commandDescriptorPath ?? descriptorPathFor(controllerHome, repoId, processId),
      exitReceiptPath: record.exitReceiptPath ?? receiptPathFor(controllerHome, repoId, processId),
      completePreSpawnAbandoned: () =>
        completeProcessFromEvidence(controllerHome, repoId, processId, record.terminalFenceToken, { status: 'failed', exitCode: 1, errorMessage: 'PROCESS_PRESPAWN_ABANDONED: controller restarted before spawn (no descriptor, receipt, or PID); refusing blind replay' }, { authority: 'durable_pre_spawn_abandonment' }),
      sanitizeArtifacts: (completed) => sanitizeTerminalProcessArtifacts(completed),
    });
    if (preSpawn.handled) {
      if (preSpawn.leaseReleased) leasesReleased.push(processId);
      orphaned.push(processId);
      continue;
    }
    const completed = completeProcessFromEvidence(controllerHome, repoId, processId, record.terminalFenceToken, { status: 'completed_unknown', errorMessage: 'process no longer running and no exit receipt after controller restart' });
    if (completed) sanitizeTerminalProcessArtifacts(completed);
    completedUnknown.push(processId);
  }
  const orphanedRequestBindings = findOrphanedPreRecordRequestIds(controllerHome, repoId, (pid) => ({
    descriptorPath: descriptorPathFor(controllerHome, repoId, pid),
    exitReceiptPath: receiptPathFor(controllerHome, repoId, pid),
  }));
  return { recovered, orphaned, orphanedRequestBindings, completedUnknown, completedFromReceipt, leasesReleased };
}

export function listLiveMonitorIds(): string[] {
  return [...liveMonitors.keys()];
}

export function processRuntimeResourceDiagnostics(): {
  monitorCount: number;
  logPollerCount: number;
  timeoutCount: number;
  waiterCount: number;
  activeProcessIds: string[];
} {
  const monitors = [...liveMonitors.values()];
  return {
    monitorCount: monitors.length,
    // Attached monitors stream redacted chunks over pipes; the disk-log poller
    // is only a legacy fallback and is never active for new runners.
    logPollerCount: 0,
    timeoutCount: monitors.filter((monitor) => Boolean(monitor.timeoutHandle)).length,
    waiterCount: monitors.reduce((total, monitor) => total + monitor.waiters.length, 0),
    activeProcessIds: monitors.map((monitor) => monitor.processId),
  };
}

/** Test helper: drop in-memory monitors without killing OS processes / runners. */
export function __resetLiveMonitorsForTests(): void {
  for (const monitor of liveMonitors.values()) {
    if (monitor.timeoutHandle) clearTimeout(monitor.timeoutHandle);
  }
  liveMonitors.clear();
}

/** Test helper: simulate controller crash by dropping monitors while runners keep running. */
export function __detachMonitorsKeepRunnersForTests(): string[] {
  const ids = [...liveMonitors.keys()];
  for (const monitor of liveMonitors.values()) {
    if (monitor.timeoutHandle) clearTimeout(monitor.timeoutHandle);
    // Detach close listeners so this controller process no longer finalizes.
    try {
      monitor.child.removeAllListeners('close');
      monitor.child.removeAllListeners('error');
      monitor.child.unref?.();
    } catch {
      /* ignore */
    }
  }
  liveMonitors.clear();
  return ids;
}

// silence unused helpers retained for local tail buffering paths
void openSync;
void appendTail;
type _RunnerReceipt = ProcessRunnerExitReceipt;
