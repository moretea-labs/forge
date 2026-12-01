import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import { capProcessOutput, redactProcessOutput } from '../../effects/process-runner';
import { MAX_AGENT_TIMEOUT_MS, MIN_AGENT_TIMEOUT_MS } from '../shared/runtime-config';
import { scopedOperationRoot } from '../../effects/controller-home';
import {
  classifyRepositoryCommand,
  type RepositoryCommandAuthorization,
  type RepositoryCommandClassification,
} from '../../core/repository-command/classification';
import {
  assertCommandPathOperandsStayInRepository,
  assertRepositoryCommandInputAllowed,
  commandExecutionScopeKey,
  type RepositoryCommandScopeTarget,
  type RepositoryCommandExternalPathUsage,
  resolveRepositoryCommandCwd,
} from './command-scope';
import {
  commandValue,
  type CanonicalRepositoryCommand,
  type RepositoryCommandValue,
} from '../../core/repository-command/normalization';
import { loadExternalFilesystemGrants } from '../safe-tooling/external-filesystem';
import type { RepositoryRecord } from '../../core/repository/types';
import { isForgeSourceRemote } from '../../core/git-branch-policy';
import { assertRepositorySourcePolicyCommandTarget, effectiveRepositorySourcePolicy } from './source-policy';
import { readRepositoryAccessPolicy } from '../control-plane/governance/access-policy';
import { invalidateRepositoryReadCaches } from './inspector';
import {
  assertResolvedAuthorization,
  decideAuthorization,
  type AuthorizationDecision,
} from '../control-plane/governance/authorization';
import { assertRuntimeMayWriteOrThrow, isRuntimeWriteFenceError } from '../root/write-fence';
import {
  commandEnvironment,
  runCanonicalCommand,
  type RepositoryCommandAsyncHooks,
  type SpawnCommandResult,
} from './command-process';
import {
  changedSnapshotPaths,
  emptyWorkspaceSnapshot,
  readonlyUnobservedRepositorySnapshot,
  repositorySnapshot,
  repositorySnapshotAsync,
  snapshotChanged,
  type RepositoryCommandSnapshot,
} from './repository-snapshot';

export type { RepositoryCommandSnapshot } from './repository-snapshot';
export type { RepositoryCommandAsyncHooks, SpawnCommandResult } from './command-process';
// Compatibility exports for supported callers; implementations live in their
// responsibility-owned modules.
export { runCanonicalCommand } from './command-process';
export { repositorySnapshotAsync } from './repository-snapshot';

export { classifyRepositoryCommand } from '../../core/repository-command/classification';
export type {
  RepositoryCommandAuthorization,
  RepositoryCommandClassification,
  RepositoryCommandConfirmation,
  RepositoryCommandRisk,
} from '../../core/repository-command/classification';

export interface ExecuteRepositoryCommandInput {
  command: string | readonly string[];
  cwd?: string;
  /** Model-declared repository-relative paths/directories this command may mutate. */
  mutationPaths?: readonly string[];
  authorization?: RepositoryCommandAuthorization;
  approvalToken?: string;
  dryRun?: boolean;
  timeoutMs?: number;
  maxOutputBytes?: number;
  authorizationDecision?: AuthorizationDecision;
  approvalRequestId?: string;
  sessionId?: string;
  principalId?: string;
  /** When set, cancel spawn via process-tree kill. Async path only. */
  signal?: AbortSignal;
  /**
   * Reuse a precomputed snapshot (e.g. from preview) so Fast Path does not
   * re-run multiple sync/async git snapshots for the same command.
   */
  reuseSnapshot?: RepositoryCommandSnapshot;
  /** Internal: explicit ephemeral workspace authority may operate without a Git repository. */
  allowNonGitWorkspace?: boolean;
  /** Internal: command-facade already classified this as a bounded local script; retain policy/snapshot/audit without durable Process state. */
  allowOpaqueLocalScript?: boolean;
  /** Internal/test seam: bound selected-path fingerprint enrichment independently from child execution lifetime. */
  snapshotFingerprintTimeoutMs?: number;
}

export type { RepositoryCommandScopeTarget as RepositoryCommandExecutionTarget };

export interface RepositoryCommandExecution {
  status: 'preview' | 'approval_required' | 'executed';
  repoId: string;
  checkoutId?: string;
  cwd: string;
  command: RepositoryCommandValue;
  classification: RepositoryCommandClassification;
  approvalToken: string;
  authorization?: RepositoryCommandAuthorization;
  ok?: boolean;
  exitCode?: number;
  timedOut?: boolean;
  cancelled?: boolean;
  stdout?: string;
  stderr?: string;
  before: RepositoryCommandSnapshot;
  after?: RepositoryCommandSnapshot;
  repositoryChanged?: boolean;
  changedPaths?: string[];
  policyDecision?: 'allowed' | 'approval_required' | 'rejected';
  authorizationDecision?: AuthorizationDecision;
  approvalRequestId?: string;
  infrastructureError?: { code: string; message: string };
  /** Child execution completed, but post-execution repository evidence could not be proven. Mutation state is unknown until a later authoritative inspection. */
  evidenceError?: { code: string; message: string };
  externalPathUsages?: RepositoryCommandExternalPathUsage[];
}

export interface PreparedRepositoryCommandExecution {
  before: RepositoryCommandSnapshot;
  executable: boolean;
  execution: RepositoryCommandExecution;
}

/** Sensible interactive default for ordinary repository commands. */
const DEFAULT_TIMEOUT_MS = 120_000;
/**
 * Explicit repository-command timeouts share agent bounds so Local Job
 * deadline resolution and process kill agree (min 5s, max 12h, no silent clamp).
 */
const MIN_TIMEOUT_MS = MIN_AGENT_TIMEOUT_MS;
const MAX_TIMEOUT_MS = MAX_AGENT_TIMEOUT_MS;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;

export const REPOSITORY_COMMAND_DEFAULT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
export const REPOSITORY_COMMAND_MIN_TIMEOUT_MS = MIN_TIMEOUT_MS;
export const REPOSITORY_COMMAND_MAX_TIMEOUT_MS = MAX_TIMEOUT_MS;

function boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) throw new Error('COMMAND_OPTION_INVALID: numeric command option must be finite');
  const normalized = Math.trunc(value);
  if (normalized < minimum || normalized > maximum) {
    throw new Error(`COMMAND_OPTION_INVALID: value must be between ${minimum} and ${maximum}`);
  }
  return normalized;
}

function normalizedRepositoryMutationPaths(root: string, paths?: readonly string[]): string[] | undefined {
  if (!paths?.length) return undefined;
  const normalized: string[] = [];
  for (const candidate of paths) {
    const value = candidate.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (
      !value ||
      value.includes('\0') ||
      isAbsolute(value) ||
      value.startsWith(':') ||
      value.split('/').includes('..') ||
      /[*?\[\]]/.test(value)
    )
      return undefined;
    const absolute = resolve(root, value);
    const path = relative(root, absolute).replace(/\\/g, '/');
    if (!path || path === '..' || path.startsWith('../')) return undefined;
    normalized.push(path);
  }
  return [...new Set(normalized)].sort();
}

function gitAddSnapshotFingerprintPaths(
  root: string,
  cwd: string,
  command: CanonicalRepositoryCommand,
): string[] | undefined {
  if (command.kind !== 'argv') return undefined;
  const program = (command.executable ?? '')
    .split(/[\\/]/)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/, '');
  const args = [...(command.args ?? [])];
  if (program !== 'git' || args[0]?.toLowerCase() !== 'add') return undefined;
  const separator = args.indexOf('--');
  if (separator < 0 || separator === args.length - 1) return undefined;
  const operands = args.slice(separator + 1);
  if (operands.length > 32) return undefined;

  const paths: string[] = [];
  for (const operand of operands) {
    if (!operand || operand.includes('\0') || operand.startsWith(':') || /[*?\[\]]/.test(operand)) return undefined;
    const absolute = resolve(cwd, operand);
    const path = relative(root, absolute).replace(/\\/g, '/');
    if (!path || path === '..' || path.startsWith('../')) return undefined;
    try {
      if (existsSync(absolute) && lstatSync(absolute).isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    paths.push(path);
  }
  return [...new Set(paths)].sort();
}

function boundedSnapshotFingerprintPaths(
  root: string,
  cwd: string,
  command: CanonicalRepositoryCommand,
  mutationPaths?: readonly string[],
): string[] | undefined {
  const declared = normalizedRepositoryMutationPaths(root, mutationPaths);
  if (mutationPaths?.length && !declared) {
    throw new Error(
      'COMMAND_MUTATION_PATHS_INVALID: mutation_paths must be repository-relative file or directory paths',
    );
  }
  const gitAdd = gitAddSnapshotFingerprintPaths(root, cwd, command);
  const paths = [...(declared ?? []), ...(gitAdd ?? [])];
  return paths.length > 0 ? [...new Set(paths)].sort() : undefined;
}

function snapshotMetadataChanged(before: RepositoryCommandSnapshot, after: RepositoryCommandSnapshot): boolean {
  return before.head !== after.head || before.branch !== after.branch || before.refsHash !== after.refsHash;
}

function commandMutatesGitMetadata(command: CanonicalRepositoryCommand): boolean {
  const metadataCommands = new Set([
    'commit',
    'merge',
    'rebase',
    'cherry-pick',
    'revert',
    'checkout',
    'switch',
    'branch',
    'tag',
    'reset',
    'stash',
    'update-ref',
  ]);
  if (command.kind === 'argv') {
    const program = (command.executable ?? '')
      .split(/[\\/]/)
      .at(-1)
      ?.toLowerCase()
      .replace(/\.exe$/, '');
    return program === 'git' && metadataCommands.has((command.args ?? [])[0]?.toLowerCase() ?? '');
  }
  return Boolean(
    command.shellCommand?.match(
      /^\s*git\s+(commit|merge|rebase|cherry-pick|revert|checkout|switch|branch|tag|reset|stash|update-ref)\b/i,
    ),
  );
}

function snapshotEvidenceError(
  before: RepositoryCommandSnapshot,
  after: RepositoryCommandSnapshot,
  fingerprintPaths: readonly string[] | undefined,
  command: CanonicalRepositoryCommand,
): { code: string; message: string } | undefined {
  const fingerprintError = before.pathFingerprintError ?? after.pathFingerprintError;
  if (fingerprintError) return fingerprintError;

  const metadataChanged = snapshotMetadataChanged(before, after);
  if (fingerprintPaths?.length) {
    if (before.fingerprintScope !== 'selected' || after.fingerprintScope !== 'selected') {
      return {
        code: 'SNAPSHOT_SCOPE_MISMATCH',
        message: 'The before/after snapshots did not retain the declared mutation-path fingerprint scope.',
      };
    }
    // Exact mutation-path fingerprints own attribution for ordinary source writes.
    // Another Writer may legitimately advance HEAD/refs while this command runs;
    // that metadata change is unrelated evidence unless this command itself owns
    // Git metadata. Same-path interference remains visible in the selected path
    // fingerprints and is independently fenced by exact source resource claims.
    return undefined;
  }

  if (before.paths.length > 0 || after.paths.length > 0) {
    return {
      code: 'SNAPSHOT_SCOPE_UNDECLARED',
      message:
        'The command had no exact mutation-path scope while the checkout contained dirty paths; status-only evidence cannot attribute edits safely.',
    };
  }
  if (metadataChanged && !commandMutatesGitMetadata(command)) {
    return {
      code: 'SNAPSHOT_METADATA_SCOPE_UNDECLARED',
      message: 'Git HEAD, branch, or refs changed during a command without a declared Git metadata effect.',
    };
  }
  return undefined;
}

function commandRepositoryChanged(
  before: RepositoryCommandSnapshot,
  after: RepositoryCommandSnapshot,
  fingerprintPaths: readonly string[] | undefined,
  command: CanonicalRepositoryCommand,
): boolean {
  return (
    changedSnapshotPaths(before, after, fingerprintPaths).length > 0 ||
    (snapshotMetadataChanged(before, after) && commandMutatesGitMetadata(command))
  );
}

function approvalToken(
  repository: RepositoryCommandScopeTarget,
  relativeCwd: string,
  command: RepositoryCommandValue,
  classification: RepositoryCommandClassification,
  snapshot: RepositoryCommandSnapshot,
  externalPathUsages: RepositoryCommandExternalPathUsage[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: 2,
        repoId: commandExecutionScopeKey(repository),
        checkoutId: repository.activeCheckoutId,
        cwd: relativeCwd,
        command,
        classification,
        snapshot,
        externalPathUsages,
      }),
    )
    .digest('hex');
}

function finalizePreparedExecution(
  repository: RepositoryCommandScopeTarget,
  input: ExecuteRepositoryCommandInput,
  controllerHome: string | undefined,
  root: string,
  cwd: string,
  relativeCwd: string,
  command: CanonicalRepositoryCommand,
  externalPathUsages: RepositoryCommandExternalPathUsage[],
  classification: RepositoryCommandClassification,
  before: RepositoryCommandSnapshot,
): {
  root: string;
  cwd: string;
  command: CanonicalRepositoryCommand;
  timeoutMs: number;
  maxOutputBytes: number;
  before: RepositoryCommandSnapshot;
  execution: RepositoryCommandExecution;
  executable: boolean;
  externalPathUsages: RepositoryCommandExternalPathUsage[];
} {
  const commandForPersistence = commandValue(command);
  const token = approvalToken(
    repository,
    relativeCwd,
    commandForPersistence,
    classification,
    before,
    externalPathUsages,
  );
  const permission = controllerHome
    ? readRepositoryAccessPolicy(controllerHome, commandExecutionScopeKey(repository))
    : undefined;
  const isGit =
    command.kind === 'argv'
      ? command.executable?.split(/[\\/]/).at(-1)?.toLowerCase() === 'git'
      : /^\s*git\s+/i.test(command.shellCommand!);
  // Command classification is observability/replay metadata, not execution
  // authority. Raw repository commands follow the host AI permission model once
  // repository/cwd/external-path scope has been resolved. Typed catastrophic
  // Forge operations retain their own explicit confirmation contracts.
  const risk = isGit ? 'local_git' : 'local_command';
  const delegated =
    input.authorizationDecision ??
    (controllerHome
      ? decideAuthorization({
          controllerHome,
          accessMode: permission?.mode ?? 'request',
          risk,
          repositoryId: commandExecutionScopeKey(repository),
          currentRepositoryId: commandExecutionScopeKey(repository),
          permissionSnapshotVersion: permission?.revision ?? 1,
          approvalToken: token,
          command: commandForPersistence,
          cwd: relativeCwd,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.principalId ? { principalId: input.principalId } : {}),
        })
      : undefined);
  const resolved =
    controllerHome && input.approvalRequestId
      ? assertResolvedAuthorization({
          controllerHome,
          repositoryId: commandExecutionScopeKey(repository),
          approvalRequestId: input.approvalRequestId,
          sessionId: input.sessionId,
          principalId: input.principalId,
          permissionSnapshotVersion: permission?.revision ?? 1,
          command: commandForPersistence,
        })
      : undefined;
  const effectiveDecision: AuthorizationDecision | undefined = resolved
    ? {
        decision: 'allow',
        source: 'user_confirmation',
        reason: 'Resolved approval request matches the exact command and current permission snapshot.',
      }
    : delegated;
  const execution: RepositoryCommandExecution = {
    status: input.dryRun === true ? 'preview' : 'approval_required',
    repoId: commandExecutionScopeKey(repository),
    checkoutId: repository.activeCheckoutId,
    cwd: relativeCwd,
    command: commandForPersistence,
    classification,
    approvalToken: token,
    authorization: input.authorization,
    before,
    policyDecision:
      input.dryRun === true || !controllerHome || effectiveDecision?.decision === 'allow'
        ? 'allowed'
        : 'approval_required',
    ...(effectiveDecision ? { authorizationDecision: effectiveDecision } : {}),
    ...(effectiveDecision?.decision === 'user_confirmation_required'
      ? { approvalRequestId: effectiveDecision.approvalRequestId }
      : {}),
    externalPathUsages: externalPathUsages.length > 0 ? externalPathUsages : undefined,
  };
  const confirmed = input.authorization === 'confirmed_plan' && input.approvalToken === token;
  const delegatedAllowed = !controllerHome || effectiveDecision?.decision === 'allow';
  const executable = input.dryRun === true || confirmed || delegatedAllowed;
  execution.policyDecision = executable ? 'allowed' : 'approval_required';
  return {
    root,
    cwd,
    command,
    timeoutMs: boundedInteger(input.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    maxOutputBytes: boundedInteger(input.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1_024, MAX_OUTPUT_BYTES),
    before,
    execution,
    executable,
    externalPathUsages,
  };
}

function prepareRepositoryCommandExecution(
  repository: RepositoryCommandScopeTarget,
  input: ExecuteRepositoryCommandInput,
  controllerHome?: string,
): {
  root: string;
  cwd: string;
  command: CanonicalRepositoryCommand;
  timeoutMs: number;
  maxOutputBytes: number;
  before: RepositoryCommandSnapshot;
  execution: RepositoryCommandExecution;
  executable: boolean;
  externalPathUsages: RepositoryCommandExternalPathUsage[];
} {
  const { root, cwd, relativeCwd } = resolveRepositoryCommandCwd(repository, input.cwd);
  const sourcePolicy = effectiveRepositorySourcePolicy(controllerHome, { sourceId: repository.sourceId?.trim() ?? '' });
  const command = assertRepositoryCommandInputAllowed(input.command, {
    allowOpaqueLocalScript: input.allowOpaqueLocalScript,
    managedBranchCreationOnly: true,
    defaultBranch: sourcePolicy.developmentBranch?.trim() || repository.defaultBranch?.trim() || 'main',
    singleCanonicalBranchOnly:
      isForgeSourceRemote(repository.canonicalRemote ?? repository.remoteUrl) ||
      (sourcePolicy.persisted && sourcePolicy.mode === 'canonical'),
  });
  const externalGrants = loadExternalFilesystemGrants(root).grants;
  const externalPathUsages = assertCommandPathOperandsStayInRepository(command, cwd, root, externalGrants, {
    controllerHome,
    repositoryId: commandExecutionScopeKey(repository),
  });
  const classification = classifyRepositoryCommand(command, repository.defaultBranch);
  assertRepositorySourcePolicyCommandTarget({ controllerHome, repository, classification });
  const fingerprintPaths = boundedSnapshotFingerprintPaths(root, cwd, command, input.mutationPaths);
  const before =
    input.reuseSnapshot ??
    (input.allowNonGitWorkspace ? emptyWorkspaceSnapshot() : repositorySnapshot(root, { fingerprintPaths }));
  return finalizePreparedExecution(
    repository,
    input,
    controllerHome,
    root,
    cwd,
    relativeCwd,
    command,
    externalPathUsages,
    classification,
    before,
  );
}

async function prepareRepositoryCommandExecutionAsync(
  repository: RepositoryCommandScopeTarget,
  input: ExecuteRepositoryCommandInput,
  controllerHome?: string,
  mode: 'standard' | 'readonly_direct' = 'standard',
): Promise<{
  root: string;
  cwd: string;
  command: CanonicalRepositoryCommand;
  timeoutMs: number;
  maxOutputBytes: number;
  before: RepositoryCommandSnapshot;
  execution: RepositoryCommandExecution;
  executable: boolean;
  externalPathUsages: RepositoryCommandExternalPathUsage[];
}> {
  const { root, cwd, relativeCwd } = resolveRepositoryCommandCwd(repository, input.cwd);
  const sourcePolicy = effectiveRepositorySourcePolicy(controllerHome, { sourceId: repository.sourceId?.trim() ?? '' });
  const command = assertRepositoryCommandInputAllowed(input.command, {
    allowOpaqueLocalScript: input.allowOpaqueLocalScript,
    managedBranchCreationOnly: true,
    defaultBranch: sourcePolicy.developmentBranch?.trim() || repository.defaultBranch?.trim() || 'main',
    singleCanonicalBranchOnly:
      isForgeSourceRemote(repository.canonicalRemote ?? repository.remoteUrl) ||
      (sourcePolicy.persisted && sourcePolicy.mode === 'canonical'),
  });
  const externalGrants = loadExternalFilesystemGrants(root).grants;
  const externalPathUsages = assertCommandPathOperandsStayInRepository(command, cwd, root, externalGrants, {
    controllerHome,
    repositoryId: commandExecutionScopeKey(repository),
  });
  const classification = classifyRepositoryCommand(command, repository.defaultBranch);
  assertRepositorySourcePolicyCommandTarget({ controllerHome, repository, classification });
  if (mode === 'readonly_direct' && classification.risk !== 'readonly') {
    throw new Error(`READONLY_DIRECT_ROUTE_REQUIRED: received ${classification.risk}`);
  }
  // The readonly-direct lane has already resolved repository identity, cwd/path
  // scope, command input and readonly classification. Mutation snapshots are not
  // authorization authority, so do not launch rev-parse/branch/status/show-ref
  // merely to prove that a command selected for this lane did not mutate state.
  // Write-capable lanes collect Git status plus opt-in mutation-path fingerprints; incomplete evidence never blocks an authorized command.
  const fingerprintPaths = boundedSnapshotFingerprintPaths(root, cwd, command, input.mutationPaths);
  const before =
    input.reuseSnapshot ??
    (input.allowNonGitWorkspace
      ? emptyWorkspaceSnapshot()
      : mode === 'readonly_direct'
        ? readonlyUnobservedRepositorySnapshot()
        : await repositorySnapshotAsync(root, input.signal, {
            fingerprintTimeoutMs: input.snapshotFingerprintTimeoutMs,
            fingerprintPaths,
          }));
  return finalizePreparedExecution(
    repository,
    input,
    controllerHome,
    root,
    cwd,
    relativeCwd,
    command,
    externalPathUsages,
    classification,
    before,
  );
}

/** @deprecated Use the async preview for request/transport dispatch to avoid blocking the Runtime event loop. */
export function previewRepositoryCommandExecution(
  repository: RepositoryCommandScopeTarget,
  input: ExecuteRepositoryCommandInput,
  controllerHome?: string,
): PreparedRepositoryCommandExecution {
  const prepared = prepareRepositoryCommandExecution(repository, input, controllerHome);
  return {
    before: prepared.before,
    executable: prepared.executable,
    execution: prepared.execution,
  };
}

/** Async preview — preferred on Fast Path to avoid blocking Gateway with sync git snapshots. */
export async function previewRepositoryCommandExecutionAsync(
  repository: RepositoryCommandScopeTarget,
  input: ExecuteRepositoryCommandInput,
  controllerHome?: string,
): Promise<PreparedRepositoryCommandExecution> {
  const prepared = await prepareRepositoryCommandExecutionAsync(repository, input, controllerHome);
  return {
    before: prepared.before,
    executable: prepared.executable,
    execution: prepared.execution,
  };
}

export function auditRepositoryCommand(
  controllerHome: string,
  repository: RepositoryCommandScopeTarget,
  execution: RepositoryCommandExecution,
): void {
  // A workspace target has no repository semantics; its command audit belongs to
  // the workspace partition, not a synthetic repository partition.
  const path = join(
    scopedOperationRoot(controllerHome, commandExecutionScopeKey(repository)),
    'audit',
    'commands.jsonl',
  );
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      ...execution,
      stdout: execution.stdout ? `[${Buffer.byteLength(execution.stdout, 'utf8')} bytes returned]` : undefined,
      stderr: execution.stderr ? `[${Buffer.byteLength(execution.stderr, 'utf8')} bytes returned]` : undefined,
    })}\n`,
    'utf-8',
  );
}

const auditCommand = auditRepositoryCommand;

export function executeRepositoryCommand(
  controllerHome: string,
  repository: RepositoryCommandScopeTarget,
  input: ExecuteRepositoryCommandInput,
): RepositoryCommandExecution {
  const prepared = prepareRepositoryCommandExecution(repository, input, controllerHome);
  const {
    root,
    cwd,
    command,
    timeoutMs,
    maxOutputBytes,
    before,
    execution: base,
    executable,
    externalPathUsages,
  } = prepared;

  if (input.dryRun === true) {
    auditCommand(controllerHome, repository, base);
    return base;
  }

  if (!executable) {
    auditCommand(controllerHome, repository, base);
    return base;
  }

  // Final effect executor fencing for remote / destructive writes.
  // Classifier alone is not sufficient — passive runtimes must not execute side effects.
  const risk = base.classification?.risk;
  if (risk === 'remote_write' || risk === 'destructive') {
    try {
      assertRuntimeMayWriteOrThrow('remote_side_effect', controllerHome);
    } catch (error) {
      if (isRuntimeWriteFenceError(error)) throw error;
      /* unbound legacy */
    }
  }
  const executableName =
    command.kind === 'argv' ? command.executable! : process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const commandArgs =
    command.kind === 'argv'
      ? [...(command.args ?? [])]
      : process.platform === 'win32'
        ? ['/d', '/s', '/c', command.shellCommand!]
        : ['-c', command.shellCommand!];
  const result = spawnSync(executableName, commandArgs, {
    cwd,
    env: commandEnvironment(),
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    maxBuffer: Math.max(maxOutputBytes, 1024 * 1024),
  });
  const error = result.error instanceof Error ? result.error.message : '';
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const fingerprintPaths = boundedSnapshotFingerprintPaths(root, cwd, command, input.mutationPaths);
  const after = input.allowNonGitWorkspace ? before : repositorySnapshot(root, { fingerprintPaths });
  const evidenceError = input.allowNonGitWorkspace
    ? undefined
    : snapshotEvidenceError(before, after, fingerprintPaths, command);
  const observedRepositoryChanged = !input.allowNonGitWorkspace && snapshotChanged(before, after);
  const execution: RepositoryCommandExecution = {
    ...base,
    status: 'executed',
    ok: result.status === 0 && !result.error,
    exitCode: result.status ?? 1,
    timedOut,
    stdout: capProcessOutput(
      redactProcessOutput(typeof result.stdout === 'string' ? result.stdout : ''),
      maxOutputBytes,
    ),
    stderr: capProcessOutput(
      redactProcessOutput([typeof result.stderr === 'string' ? result.stderr : '', error].filter(Boolean).join('\n')),
      maxOutputBytes,
    ),
    after,
    repositoryChanged: evidenceError ? undefined : commandRepositoryChanged(before, after, fingerprintPaths, command),
    changedPaths: evidenceError ? undefined : changedSnapshotPaths(before, after, fingerprintPaths),
    evidenceError,
    policyDecision: 'allowed',
    externalPathUsages: externalPathUsages.length > 0 ? externalPathUsages : undefined,
    infrastructureError: result.error
      ? {
          code: timedOut ? 'COMMAND_TIMED_OUT' : 'COMMAND_SPAWN_FAILED',
          message: error || 'repository command failed with exit ' + String(result.status ?? 1),
        }
      : undefined,
  };
  if (observedRepositoryChanged || evidenceError) invalidateRepositoryReadCaches(root);
  auditCommand(controllerHome, repository, execution);
  return execution;
}

/**
 * Bounded readonly execution that deliberately owns no Controller mutation.
 *
 * This path exists for short repository reads that must remain available while
 * Runtime writer authority is fenced or rotating. It reuses the exact command
 * input/scope classifier, bounded async process runner, cancellation,
 * environment allowlist, output caps and redaction. It deliberately owns no
 * mutation snapshot or Controller write state, Process records, Leases, Jobs or receipts.
 */
export async function executeRepositoryReadOnlyCommandDirect(
  repository: RepositoryCommandScopeTarget,
  input: ExecuteRepositoryCommandInput,
  hooks: RepositoryCommandAsyncHooks = {},
): Promise<RepositoryCommandExecution> {
  const prepared = await prepareRepositoryCommandExecutionAsync(
    repository,
    { ...input, dryRun: false },
    undefined,
    'readonly_direct',
  );
  const { root, cwd, command, timeoutMs, maxOutputBytes, before, execution: base, externalPathUsages } = prepared;
  if (base.classification.risk !== 'readonly') {
    throw new Error(`READONLY_DIRECT_ROUTE_REQUIRED: received ${base.classification.risk}`);
  }
  if (!prepared.executable) {
    throw new Error('READONLY_DIRECT_ROUTE_REJECTED: readonly command was not executable after policy evaluation');
  }
  const signal = hooks.signal ?? input.signal;
  if (signal?.aborted) {
    return {
      ...base,
      status: 'executed',
      ok: false,
      exitCode: 1,
      timedOut: false,
      cancelled: true,
      stdout: '',
      stderr: 'cancelled before spawn',
      after: before,
      repositoryChanged: false,
      changedPaths: [],
      policyDecision: 'allowed',
      infrastructureError: { code: 'COMMAND_CANCELLED', message: 'cancelled before spawn' },
    };
  }

  const result = await runCanonicalCommand(command, cwd, timeoutMs, maxOutputBytes, { ...hooks, signal });
  // This entry point is reachable only after the bounded classifier has proven
  // the command readonly. Mutation evidence is explicitly unobserved rather than
  // fabricated: no before/after Git snapshot is taken, while write-capable lanes
  // still take independent observed before/after snapshots.
  const after = before;
  return {
    ...base,
    status: 'executed',
    ok: result.ok,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    stdout: result.stdout,
    stderr: result.stderr,
    after,
    repositoryChanged: false,
    changedPaths: [],
    policyDecision: 'allowed',
    externalPathUsages: externalPathUsages.length > 0 ? externalPathUsages : undefined,
    infrastructureError: result.timedOut
      ? { code: 'COMMAND_TIMED_OUT', message: result.stderr || `repository command timed out after ${timeoutMs}ms` }
      : result.cancelled
        ? { code: 'COMMAND_CANCELLED', message: result.stderr || 'repository command cancelled' }
        : undefined,
  };
}

export async function executeRepositoryCommandAsync(
  controllerHome: string,
  repository: RepositoryCommandScopeTarget,
  input: ExecuteRepositoryCommandInput,
  hooks: RepositoryCommandAsyncHooks = {},
): Promise<RepositoryCommandExecution> {
  const signal = hooks.signal ?? input.signal;
  const prepared = await prepareRepositoryCommandExecutionAsync(repository, { ...input, signal }, controllerHome);
  const {
    root,
    cwd,
    command,
    timeoutMs,
    maxOutputBytes,
    before,
    execution: base,
    executable,
    externalPathUsages,
  } = prepared;

  if (input.dryRun === true) {
    auditCommand(controllerHome, repository, base);
    return base;
  }

  if (!executable) {
    auditCommand(controllerHome, repository, base);
    return base;
  }

  const asyncRisk = base.classification?.risk;
  if (asyncRisk === 'remote_write' || asyncRisk === 'destructive') {
    assertRuntimeMayWriteOrThrow('remote_side_effect', controllerHome);
  }

  if (signal?.aborted) {
    const cancelled: RepositoryCommandExecution = {
      ...base,
      status: 'executed',
      ok: false,
      exitCode: 1,
      timedOut: false,
      cancelled: true,
      stdout: '',
      stderr: 'cancelled before spawn',
      after: before,
      repositoryChanged: false,
      changedPaths: [],
      policyDecision: 'allowed',
      infrastructureError: { code: 'COMMAND_CANCELLED', message: 'cancelled before spawn' },
    };
    auditCommand(controllerHome, repository, cancelled);
    return cancelled;
  }

  const result = await runCanonicalCommand(command, cwd, timeoutMs, maxOutputBytes, {
    ...hooks,
    signal,
  });
  let after: RepositoryCommandSnapshot | undefined = input.allowNonGitWorkspace ? before : undefined;
  let evidenceError: RepositoryCommandExecution['evidenceError'];
  const fingerprintPaths = boundedSnapshotFingerprintPaths(root, cwd, command, input.mutationPaths);
  if (!input.allowNonGitWorkspace) {
    try {
      after = await repositorySnapshotAsync(root, signal?.aborted ? undefined : signal, {
        fingerprintTimeoutMs: input.snapshotFingerprintTimeoutMs,
        fingerprintPaths,
      });
      evidenceError = snapshotEvidenceError(before, after, fingerprintPaths, command);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = message.includes(':') ? message.slice(0, message.indexOf(':')) : 'POST_EXECUTION_EVIDENCE_FAILED';
      evidenceError = { code, message };
    }
  }
  const observedRepositoryChanged = after ? snapshotChanged(before, after) : false;
  const execution: RepositoryCommandExecution = {
    ...base,
    status: 'executed',
    ok: result.ok,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    stdout: result.stdout,
    stderr: result.stderr,
    after,
    repositoryChanged:
      after && !evidenceError ? commandRepositoryChanged(before, after, fingerprintPaths, command) : undefined,
    changedPaths: after && !evidenceError ? changedSnapshotPaths(before, after, fingerprintPaths) : undefined,
    evidenceError,
    policyDecision: 'allowed',
    externalPathUsages: externalPathUsages.length > 0 ? externalPathUsages : undefined,
    infrastructureError: result.timedOut
      ? {
          code: 'COMMAND_TIMED_OUT',
          message: result.stderr || 'repository command timed out after ' + timeoutMs + 'ms',
        }
      : result.cancelled
        ? {
            code: 'COMMAND_CANCELLED',
            message: result.stderr || 'repository command cancelled',
          }
        : undefined,
  };
  // Unknown evidence is cache-invalidating; do not report it as an unchanged repository.
  if (observedRepositoryChanged || execution.evidenceError) invalidateRepositoryReadCaches(root);
  auditCommand(controllerHome, repository, execution);
  return execution;
}
