import type { RepositoryCommandExecution } from '../../repositories/command-executor';
import type { ExpectedProcessIdentity } from '../../shared/process-identity';

export interface LightweightExecutionResult {
  execution?: RepositoryCommandExecution;
  ok?: boolean;
  exitCode?: number;
  timedOut?: boolean;
  cancelled?: boolean;
  stdout?: string;
  stderr?: string;
  /** Child execution completed, but repository mutation evidence could not be proven. */
  evidenceError?: { code: string; message: string };
}

export interface LightweightExitObservation {
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
}

export interface LightweightEntry {
  processId: string;
  controllerHome: string;
  /** Canonical Process scope partition key (`repo_*` repository id, or the ForgeInstance scope key). */
  scopeKey: string;
  /** Repository placement when this handle targets a repository; absent for ForgeInstance targets. */
  repoId?: string;
  /** Owning principal recorded from the invoking MCP/Runtime context. */
  principalId?: string;
  commandId: string;
  requestFingerprint: string;
  startedAt: string;
  startedAtMs: number;
  interactiveWaitMs: number;
  timeoutMs: number;
  maxOutputBytes: number;
  pid?: number;
  spawnedAtMs?: number;
  identity?: ExpectedProcessIdentity;
  runningReceiptUpdatedAtMs?: number;
  exitObservation?: LightweightExitObservation;
  stdout: string;
  stderr: string;
  stdoutTail: string;
  stderrTail: string;
  abort: AbortController;
  promise: Promise<LightweightExecutionResult>;
  result?: LightweightExecutionResult;
  finishedAtMs?: number;
  cancelRequested?: boolean;
}
