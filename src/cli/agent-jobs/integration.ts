import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join, relative, resolve } from 'path';
import type { EditOperation } from '../../runtime/editing/edit-operation-contract';
import { applySessionlessMutationBatch } from '../../runtime/repositories/safe-patch';
import { DEFAULT_SAFE_PATCH_LEASE_WAIT_MS } from '../../runtime/repositories/safe-patch-contract';
import { resolveRepositorySelection } from '../../runtime/repositories/registry';
import { resolveRepoPreferredControllerHome } from '../../effects/controller-home';
import { claimPathWrites } from '../../runtime/execution/process-runtime/resource-claims';
import { extractPatchPaths } from '../../runtime/execution/thin-harness/execution-router';
import { withRepositoryMutationExclusion } from '../../runtime/resources/leases/store';
import { resolveMcpPath } from '../../runtime/safe-tooling/path-policy';
import type { ToolPolicy } from '../../runtime/control-plane/tool-policy';
import { getAgentJob, markAgentJobClosure, markAgentJobIntegrated, markAgentJobIntegrationReview } from './job-manager';
import type { AgentJobMeta, AgentJobPreservationReason } from './types';
import { assertRuntimeMayWriteOrThrow, isRuntimeWriteFenceError } from '../../runtime/root/write-fence';

type IntegrationChangeOutcome = 'changed' | 'already_integrated';

export interface WorktreeCleanupResult {
  removed: boolean;
  branchDeleted: boolean;
  preserved?: boolean;
  preservationReason?: AgentJobPreservationReason;
  message?: string;
  cleanupRequestId?: string;
}

interface IntegrationPlan {
  changedPaths: string[];
  operations: EditOperation[];
  conflicts: IntegrationReviewConflict[];
}

interface IntegrationReviewConflict {
  path: string;
  reason: string;
  baseExists: boolean;
  mainExists: boolean;
  worktreeExists: boolean;
  baseSha256?: string;
  mainSha256?: string;
  worktreeSha256?: string;
  mainPreview?: string;
  worktreePreview?: string;
  mergePreview?: string;
}

interface IntegrationReviewPacket {
  schemaVersion: 1;
  kind: 'concurrent_main_conflict';
  createdAt: string;
  runId: string;
  issueId: string;
  taskId: string;
  baseRevision: string;
  repoHead?: string;
  worktreeHead?: string;
  changedPaths: string[];
  conflicts: IntegrationReviewConflict[];
}

export class IntegrationReviewRequiredError extends Error {
  readonly packet: IntegrationReviewPacket;
  readonly reviewPath: string;

  constructor(message: string, reviewPath: string, packet: IntegrationReviewPacket) {
    super(message);
    this.name = 'IntegrationReviewRequiredError';
    this.reviewPath = reviewPath;
    this.packet = packet;
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function binary(value: Buffer): boolean {
  return value.subarray(0, Math.min(value.length, 8192)).includes(0);
}

function gitBuffer(cwd: string, args: string[]): { ok: boolean; stdout: Buffer; stderr: string } {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'buffer',
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    ok: result.status === 0 && !result.error,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf-8') : String(result.error?.message ?? ''),
  };
}

function gitRevision(cwd: string): string | undefined {
  const result = gitBuffer(cwd, ['rev-parse', 'HEAD']);
  if (!result.ok) return undefined;
  const revision = result.stdout.toString('utf-8').trim();
  return revision || undefined;
}

function preview(value: string, maxChars = 400): string | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

function plannedChangePaths(worktree: string, baseRevision: string): string[] {
  const diff = gitBuffer(worktree, [
    'diff',
    '--name-status',
    '-z',
    '--find-renames',
    '--find-copies',
    baseRevision,
    '--',
  ]);
  if (!diff.ok) throw new Error(`failed to inspect task worktree delta: ${diff.stderr}`);
  const diffChunks = diff.stdout.toString('utf-8').split('\0').filter(Boolean);
  const paths: string[] = [];
  for (let index = 0; index < diffChunks.length; ) {
    const status = diffChunks[index++] ?? '';
    const code = status[0] ?? '';
    if (code === 'R' || code === 'C') {
      const fromPath = diffChunks[index++] ?? '';
      const toPath = diffChunks[index++] ?? '';
      throw new Error(`rename or copy status is not supported for integration: ${status} ${fromPath} ${toPath}`.trim());
    }
    const path = diffChunks[index++] ?? '';
    if (!path) throw new Error('unexpected git diff entry');
    if ('UTXB'.includes(code)) throw new Error(`unsupported git diff status for integration: ${status} ${path}`);
    if (!'ADM'.includes(code)) throw new Error(`unsupported git diff status for integration: ${status} ${path}`);
    paths.push(path);
  }

  const result = gitBuffer(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!result.ok) throw new Error(`failed to inspect task worktree: ${result.stderr}`);
  const chunks = result.stdout.toString('utf-8').split('\0').filter(Boolean);
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (chunk.length < 4) throw new Error('unexpected git status entry');
    const status = chunk.slice(0, 2);
    if (/[RCU]/.test(status))
      throw new Error(`rename, copy, or unresolved merge status is not supported for integration: ${status}`);
    if (status === '??') paths.push(chunk.slice(3));
  }

  return Array.from(new Set(paths)).sort((left, right) => left.localeCompare(right));
}

function baseContent(worktree: string, revision: string, path: string): { exists: boolean; content: string } {
  const result = gitBuffer(worktree, ['show', `${revision}:${path}`]);
  if (!result.ok) return { exists: false, content: '' };
  if (binary(result.stdout)) throw new Error(`binary file integration is not supported: ${path}`);
  return { exists: true, content: result.stdout.toString('utf-8') };
}

function threeWayMergeText(input: { base: string; current: string; incoming: string; path: string }): {
  ok: boolean;
  output: string;
  stderr: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'forge-merge-'));
  try {
    const currentPath = join(dir, 'current');
    const basePath = join(dir, 'base');
    const incomingPath = join(dir, 'incoming');
    writeFileSync(currentPath, input.current, 'utf-8');
    writeFileSync(basePath, input.base, 'utf-8');
    writeFileSync(incomingPath, input.incoming, 'utf-8');
    const result = spawnSync('git', ['merge-file', '-p', currentPath, basePath, incomingPath], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 8 * 1024 * 1024,
    });
    if (![0, 1].includes(result.status ?? 0) || result.error) {
      const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
      throw new Error(`failed to 3-way merge ${input.path}${stderr ? `: ${stderr}` : ''}`);
    }
    const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
    return {
      ok: result.status === 0,
      output: String(result.stdout ?? ''),
      stderr,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function conflictEntry(input: {
  path: string;
  reason: string;
  baseExists: boolean;
  baseText?: string;
  mainExists: boolean;
  mainText?: string;
  worktreeExists: boolean;
  worktreeText?: string;
  mergePreview?: string;
}): IntegrationReviewConflict {
  return {
    path: input.path,
    reason: input.reason,
    baseExists: input.baseExists,
    mainExists: input.mainExists,
    worktreeExists: input.worktreeExists,
    baseSha256: input.baseExists ? sha256(input.baseText ?? '') : undefined,
    mainSha256: input.mainExists ? sha256(input.mainText ?? '') : undefined,
    worktreeSha256: input.worktreeExists ? sha256(input.worktreeText ?? '') : undefined,
    mainPreview: input.mainExists ? preview(input.mainText ?? '') : undefined,
    worktreePreview: input.worktreeExists ? preview(input.worktreeText ?? '') : undefined,
    mergePreview: input.mergePreview ? preview(input.mergePreview, 1200) : undefined,
  };
}

function createReviewPacket(
  repoRoot: string,
  run: AgentJobMeta,
  changedPaths: string[],
  conflicts: IntegrationReviewConflict[],
): IntegrationReviewRequiredError {
  const packet: IntegrationReviewPacket = {
    schemaVersion: 1,
    kind: 'concurrent_main_conflict',
    createdAt: new Date().toISOString(),
    runId: run.runId,
    issueId: run.issueId,
    taskId: run.taskId,
    baseRevision: run.baseRevision ?? '',
    repoHead: gitRevision(repoRoot),
    worktreeHead: gitRevision(run.worktree),
    changedPaths,
    conflicts,
  };
  const absolutePath = join(repoRoot, '.ai/harness/jobs', run.runId, 'integration-review.json');
  writeFileSync(absolutePath, `${JSON.stringify(packet, null, 2)}\n`, 'utf-8');
  const reviewPath = relative(repoRoot, absolutePath).replace(/\\/g, '/');
  markAgentJobIntegrationReview(repoRoot, run.runId, reviewPath);
  return new IntegrationReviewRequiredError(
    `main changed concurrently; preserved the isolated worktree and wrote a review packet at ${reviewPath}`,
    reviewPath,
    packet,
  );
}

function buildIntegrationPlan(
  repoRoot: string,
  worktreeRoot: string,
  baseRevision: string,
  policy: ToolPolicy,
  changedPaths: string[],
): IntegrationPlan {
  const operations: EditOperation[] = [];
  const conflicts: IntegrationReviewConflict[] = [];
  const normalizedPaths: string[] = [];
  for (const changedPath of changedPaths) {
    const decision = resolveMcpPath(repoRoot, changedPath, policy, 'write');
    if (!decision.ok || !decision.absolutePath || !decision.relativePath)
      throw new Error(decision.reason ?? `path denied: ${changedPath}`);
    normalizedPaths.push(decision.relativePath);
    const worktreePath = join(worktreeRoot, decision.relativePath);
    const base = baseContent(worktreeRoot, baseRevision, decision.relativePath);
    const rootExists = existsSync(decision.absolutePath);
    const rootContent = rootExists ? readFileSync(decision.absolutePath) : Buffer.alloc(0);
    if (binary(rootContent)) throw new Error(`binary file integration is not supported: ${decision.relativePath}`);
    const rootText = rootContent.toString('utf-8');
    const rootChangedFromDispatch = base.exists ? !rootExists || sha256(rootText) !== sha256(base.content) : rootExists;

    const workerExists = existsSync(worktreePath) && statSync(worktreePath).isFile();
    if (!workerExists) {
      if (!base.exists) throw new Error(`cannot integrate missing untracked file: ${decision.relativePath}`);
      if (rootChangedFromDispatch) {
        conflicts.push(
          conflictEntry({
            path: decision.relativePath,
            reason: 'main_changed_during_delete',
            baseExists: base.exists,
            baseText: base.content,
            mainExists: rootExists,
            mainText: rootText,
            worktreeExists: false,
          }),
        );
        continue;
      }
      operations.push({
        type: 'delete',
        path: decision.relativePath,
        expectedSha256: sha256(rootText),
      });
      continue;
    }

    const workerBytes = readFileSync(worktreePath);
    if (binary(workerBytes)) throw new Error(`binary file integration is not supported: ${decision.relativePath}`);
    const workerText = workerBytes.toString('utf-8');
    if (base.exists) {
      if (!rootExists) {
        conflicts.push(
          conflictEntry({
            path: decision.relativePath,
            reason: 'main_missing',
            baseExists: base.exists,
            baseText: base.content,
            mainExists: false,
            worktreeExists: true,
            worktreeText: workerText,
          }),
        );
        continue;
      }
      if (workerText === rootText) continue;
      if (rootChangedFromDispatch) {
        const merge = threeWayMergeText({
          base: base.content,
          current: rootText,
          incoming: workerText,
          path: decision.relativePath,
        });
        if (!merge.ok) {
          conflicts.push(
            conflictEntry({
              path: decision.relativePath,
              reason: 'merge_conflict',
              baseExists: base.exists,
              baseText: base.content,
              mainExists: true,
              mainText: rootText,
              worktreeExists: true,
              worktreeText: workerText,
              mergePreview: merge.output,
            }),
          );
          continue;
        }
        operations.push({
          type: 'write',
          path: decision.relativePath,
          expectedSha256: sha256(rootText),
          content: merge.output,
        });
        continue;
      }
      operations.push({
        type: 'write',
        path: decision.relativePath,
        expectedSha256: sha256(rootText),
        content: workerText,
      });
      continue;
    }

    if (rootExists) {
      if (rootText === workerText) continue;
      conflicts.push(
        conflictEntry({
          path: decision.relativePath,
          reason: 'main_created_different_content',
          baseExists: false,
          mainExists: true,
          mainText: rootText,
          worktreeExists: true,
          worktreeText: workerText,
        }),
      );
      continue;
    }
    operations.push({
      type: 'create',
      path: decision.relativePath,
      content: workerText,
    });
  }
  return {
    changedPaths: Array.from(new Set(normalizedPaths)),
    operations,
    conflicts,
  };
}

function planFromCurrentWorkspace(repoRoot: string, run: AgentJobMeta, policy: ToolPolicy): IntegrationPlan {
  if (!run.baseRevision) throw new Error('isolated Task Run is missing a base revision');
  const changedPaths = plannedChangePaths(run.worktree, run.baseRevision);
  return buildIntegrationPlan(repoRoot, run.worktree, run.baseRevision, policy, changedPaths);
}

type IntegrationApplyOutcome = {
  changedFiles: string[];
  changeOutcome: IntegrationChangeOutcome;
};

const RETRYABLE_INTEGRATION_FAILURE_CODES = new Set([
  'STALE_FILE_SHA',
  'TARGET_MISSING',
  'CREATE_TARGET_EXISTS',
  'MOVE_TARGET_EXISTS',
  'NO_CHANGE',
]);

function integrationApplyFailureConflicts(
  repoRoot: string,
  run: AgentJobMeta,
  paths: string[],
  reason: string,
): IntegrationReviewConflict[] {
  return Array.from(new Set(paths.filter(Boolean))).map((path) => {
    const mainPath = join(repoRoot, path);
    const worktreePath = join(run.worktree, path);
    const mainExists = existsSync(mainPath) && statSync(mainPath).isFile();
    const worktreeExists = existsSync(worktreePath) && statSync(worktreePath).isFile();
    return conflictEntry({
      path,
      reason,
      baseExists: false,
      mainExists,
      mainText: mainExists ? readFileSync(mainPath, 'utf-8') : undefined,
      worktreeExists,
      worktreeText: worktreeExists ? readFileSync(worktreePath, 'utf-8') : undefined,
    });
  });
}

function applyIntegrationPlan(
  repoRoot: string,
  run: AgentJobMeta,
  policy: ToolPolicy,
  initialPlan: IntegrationPlan,
  allowedPaths: string[],
): IntegrationApplyOutcome {
  const controllerHome = resolveRepoPreferredControllerHome(repoRoot);
  const repository = resolveRepositorySelection({
    repoId: run.repoId,
    checkoutId: run.checkoutId,
    explicitPath: repoRoot,
    controllerHome,
  });
  const changedFiles = new Set<string>();
  let plan = initialPlan;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (plan.operations.length > 0) {
      const mutation = withRepositoryMutationExclusion(
        controllerHome,
        repository.repoId,
        'agent-job-integration:' + run.runId,
        () =>
          applySessionlessMutationBatch(repository, {
            operations: plan.operations,
            allowedPaths,
          }),
        DEFAULT_SAFE_PATCH_LEASE_WAIT_MS,
        claimPathWrites(extractPatchPaths(plan.operations), repository.activeCheckoutId, repository.repoId),
      );
      for (const path of mutation.changedFiles) changedFiles.add(path);
      if (mutation.status !== 'applied') {
        const refreshedPlan = planFromCurrentWorkspace(repoRoot, run, policy);
        const retryable =
          mutation.failures.length > 0 &&
          mutation.failures.every((failure) => RETRYABLE_INTEGRATION_FAILURE_CODES.has(failure.code));
        if (attempt === 0 && retryable) {
          plan = refreshedPlan;
          continue;
        }
        const failurePaths = mutation.failures.map((failure) => failure.path);
        const conflicts =
          refreshedPlan.conflicts.length > 0
            ? refreshedPlan.conflicts
            : integrationApplyFailureConflicts(
                repoRoot,
                run,
                failurePaths.length > 0 ? failurePaths : refreshedPlan.operations.map((operation) => operation.path),
                'main_changed_during_apply',
              );
        throw createReviewPacket(
          repoRoot,
          run,
          refreshedPlan.changedPaths.length > 0 ? refreshedPlan.changedPaths : plan.changedPaths,
          conflicts,
        );
      }
    }

    // Non-conflicting semantic groups are applied even when another path needs
    // review. Their successful writes are never rolled back as a batch.
    if (plan.conflicts.length > 0) throw createReviewPacket(repoRoot, run, plan.changedPaths, plan.conflicts);

    return {
      changedFiles: [...changedFiles],
      changeOutcome: changedFiles.size > 0 ? 'changed' : 'already_integrated',
    };
  }

  const refreshedPlan = planFromCurrentWorkspace(repoRoot, run, policy);
  const conflicts =
    refreshedPlan.conflicts.length > 0
      ? refreshedPlan.conflicts
      : integrationApplyFailureConflicts(
          repoRoot,
          run,
          refreshedPlan.operations.map((operation) => operation.path),
          'main_changed_during_apply',
        );
  throw createReviewPacket(repoRoot, run, refreshedPlan.changedPaths, conflicts);
}

export interface AgentJobIntegrationResult {
  status: 'applied' | 'already_integrated';
  changedPaths: string[];
  changedFiles: string[];
  changeOutcome: IntegrationChangeOutcome;
}

export function integrateAgentJob(repoRoot: string, policy: ToolPolicy, runId: string): AgentJobIntegrationResult {
  // Active-writer fencing before any integration mutation (workspace, git index,
  // task/run state, worktree, branch). Preview/diff paths do not call this.
  try {
    const controllerHome = process.env.FORGE_CONTROLLER_HOME ?? process.env.CONTROLLER_HOME ?? undefined;
    assertRuntimeMayWriteOrThrow('integrate_worktree', controllerHome);
  } catch (error) {
    if (isRuntimeWriteFenceError(error)) throw error;
    /* unbound legacy single-runtime */
  }
  let run: AgentJobMeta = getAgentJob(repoRoot, runId);
  const preservedIntegrationRetry =
    run.status === 'waiting_for_user' &&
    run.executionMode === 'worktree' &&
    (run.closureState === 'preserved' || run.closureState === 'integration_blocked') &&
    Boolean(run.autoIntegrationError || run.preservationReason);
  if (run.status !== 'succeeded' && !preservedIntegrationRetry)
    throw new Error(
      'only a succeeded Run (or an explicitly preserved integration attempt) can be integrated (current: ' +
        run.status +
        ')',
    );
  if (run.provider !== 'local')
    throw new Error(
      'GitHub cloud Runs are integrated through their pull request, not the local worktree integration path',
    );
  if (run.worktree === repoRoot || !run.branch || !run.baseRevision)
    throw new Error('Run did not use an isolated Git worktree; its changes are already in the dispatch checkout');
  // integratedSessionId is read only for historical metadata compatibility.
  if (run.integratedAt || run.integratedSessionId) {
    const changeOutcome = run.changeOutcome === 'already_integrated' ? 'already_integrated' : 'changed';
    return {
      status: 'already_integrated',
      changedPaths: run.changedFiles ?? [],
      changedFiles: run.changedFiles ?? [],
      changeOutcome,
    };
  }
  if (!existsSync(run.worktree)) throw new Error('task worktree no longer exists: ' + run.worktree);

  run = markAgentJobClosure(repoRoot, runId, {
    state: 'integrating',
    details: 'Applying isolated Run changes to the dispatch checkout.',
  });

  const initialPlan = planFromCurrentWorkspace(repoRoot, run, policy);
  if (initialPlan.changedPaths.length === 0) throw new Error('task worktree has no changes to integrate');

  const allowedPaths = run.allowedPaths?.length ? run.allowedPaths : initialPlan.changedPaths;
  const applied = applyIntegrationPlan(repoRoot, run, policy, initialPlan, allowedPaths);
  markAgentJobIntegrated(repoRoot, runId, {
    changedFiles: initialPlan.changedPaths,
    changeOutcome: applied.changeOutcome,
  });
  return {
    status: applied.changeOutcome === 'already_integrated' ? 'already_integrated' : 'applied',
    changedPaths: initialPlan.changedPaths,
    changedFiles: applied.changedFiles,
    changeOutcome: applied.changeOutcome,
  };
}

function preserveCleanup(
  repoRoot: string,
  runId: string,
  reason: AgentJobPreservationReason,
  message: string,
): WorktreeCleanupResult {
  markAgentJobClosure(repoRoot, runId, {
    state: 'preserved',
    preservationReason: reason,
    details: message,
  });
  return { removed: false, branchDeleted: false, preserved: true, preservationReason: reason, message };
}

function canonicalExistingPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function worktreeCleanupBlocker(
  repoRoot: string,
  run: AgentJobMeta,
): { reason: AgentJobPreservationReason; message: string } | undefined {
  const runWorktreePath = canonicalExistingPath(run.worktree);
  if (runWorktreePath === canonicalExistingPath(repoRoot)) {
    return { reason: 'canonical_main_occupied', message: 'Refusing to clean the canonical repository workspace.' };
  }
  // Verify worktree path matches the durable record for this Run.
  if (run.worktreePath && canonicalExistingPath(run.worktreePath) !== runWorktreePath && existsSync(run.worktreePath)) {
    return {
      reason: 'worktree_path_mismatch',
      message: `Worktree path mismatch: durable record says ${run.worktreePath} but Run worktree is ${run.worktree}.`,
    };
  }
  // If run is waiting for user input, preserve everything.
  if (run.status === 'waiting_for_user') {
    return {
      reason: 'waiting_for_user',
      message: 'Run is waiting for user input; preserving worktree until resolved.',
    };
  }
  const worktrees = gitBuffer(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!worktrees.ok) {
    return {
      reason: 'unknown_worktree_state',
      message: `Unable to inspect Git worktree ownership: ${worktrees.stderr}`,
    };
  }
  const records = worktrees.stdout
    .toString('utf-8')
    .split(/\n\n+/)
    .map((record) => record.trim())
    .filter(Boolean);
  const selected = records.find((record) => {
    const listedPath = record
      .split(/\r?\n/)
      .find((line) => line.startsWith('worktree '))
      ?.slice('worktree '.length);
    return listedPath ? canonicalExistingPath(listedPath) === runWorktreePath : false;
  });
  if (existsSync(run.worktree) && !selected) {
    return {
      reason: 'unknown_worktree_state',
      message: `Worktree is not registered with Git; preserving ${run.worktree}.`,
    };
  }
  if (existsSync(run.worktree)) {
    const status = gitBuffer(run.worktree, ['status', '--porcelain', '--untracked-files=all']);
    if (!status.ok) {
      return { reason: 'unknown_worktree_state', message: `Unable to verify worktree cleanliness: ${status.stderr}` };
    }
    const statusLines = status.stdout.toString('utf-8').trim();
    if (statusLines) {
      // Separate untracked (??) files from tracked changes
      const untrackedFiles = statusLines
        .split('\n')
        .filter((line) => line.startsWith('??'))
        .map((line) => line.slice(3).trim());
      if (!run.integratedSessionId || !run.baseRevision || !run.changedFiles || run.changedFiles.length === 0) {
        if (untrackedFiles.length > 0 && statusLines.split('\n').every((line) => line.startsWith('??'))) {
          return {
            reason: 'untracked_user_files',
            message: `Worktree contains untracked user files (${untrackedFiles.join(', ')}); preserving ${run.worktree}.`,
          };
        }
        return {
          reason: 'dirty_worktree',
          message: `Worktree contains changes that are not covered by durable integration evidence; preserving ${run.worktree}.`,
        };
      }
      let actualPaths: string[];
      try {
        actualPaths = plannedChangePaths(run.worktree, run.baseRevision);
      } catch (error) {
        return {
          reason: 'unknown_worktree_state',
          message: `Unable to verify integrated worktree paths: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const expectedPaths = new Set(run.changedFiles);
      const unexpectedPaths = actualPaths.filter((path) => !expectedPaths.has(path));
      if (unexpectedPaths.length > 0) {
        return {
          reason: 'dirty_worktree',
          message: `Worktree contains changes outside durable integration evidence (${unexpectedPaths.join(', ')}); preserving ${run.worktree}.`,
        };
      }
    }
  }
  if (run.branch) {
    const rootBranch = gitBuffer(repoRoot, ['branch', '--show-current']);
    if (!rootBranch.ok) {
      return {
        reason: 'unknown_worktree_state',
        message: `Unable to inspect the canonical branch: ${rootBranch.stderr}`,
      };
    }
    const canonicalBranch = rootBranch.stdout.toString('utf-8').trim();
    if (canonicalBranch === run.branch) {
      return {
        reason: 'protected_branch',
        message: `Temporary branch ${run.branch} is active in the canonical workspace; preserving it.`,
      };
    }
    // Check if branch is a protected branch name (main/master/default).
    const protectedBranches = ['main', 'master', 'default'];
    if (protectedBranches.includes(run.branch)) {
      return {
        reason: 'protected_branch',
        message: `Branch ${run.branch} is a protected branch name and must not be deleted automatically.`,
      };
    }
    // Check if branch HEAD is reachable from the target branch.
    if (canonicalBranch) {
      const reachable = gitBuffer(repoRoot, ['merge-base', '--is-ancestor', run.branch, canonicalBranch]);
      if (!reachable.ok) {
        // Check if the branch has unique unmerged commits
        const unmergedCommits = gitBuffer(repoRoot, ['log', `${canonicalBranch}..${run.branch}`, '--oneline']);
        if (unmergedCommits.ok && unmergedCommits.stdout.toString('utf-8').trim()) {
          return {
            reason: 'unmerged_branch',
            message: `Branch ${run.branch} has unique commits not reachable from ${canonicalBranch}; preserving it.`,
          };
        }
      }
    }
    const branchMarker = `branch refs/heads/${run.branch}`;
    const activeElsewhere = records.some((record) => {
      const lines = record.split(/\r?\n/);
      const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
      return path && canonicalExistingPath(path) !== runWorktreePath && lines.includes(branchMarker);
    });
    if (activeElsewhere) {
      return {
        reason: 'active_worktree',
        message: `Branch ${run.branch} is checked out by another worktree; preserving it.`,
      };
    }
  }
  return undefined;
}

function cleanupVerifiedWorktree(repoRoot: string, runId: string, cleanupRequestId?: string): WorktreeCleanupResult {
  const run = getAgentJob(repoRoot, runId);
  const requestId = cleanupRequestId ?? `cleanup-${runId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Idempotency: if the worktree is already gone and branch is deleted, succeed immediately.
  if (!existsSync(run.worktree) && (!run.branch || !gitBranchExists(repoRoot, run.branch))) {
    return { removed: true, branchDeleted: true, cleanupRequestId: requestId };
  }

  const blocker = worktreeCleanupBlocker(repoRoot, run);
  if (blocker)
    return { ...preserveCleanup(repoRoot, runId, blocker.reason, blocker.message), cleanupRequestId: requestId };
  markAgentJobClosure(repoRoot, runId, {
    state: 'cleaning',
    details: `Removing the verified isolated worktree and temporary branch. [${requestId}]`,
  });
  const cleanupPath = canonicalExistingPath(run.worktree);
  let removed = !existsSync(run.worktree);
  if (!removed) {
    const removal = gitBuffer(repoRoot, ['worktree', 'remove', '--force', cleanupPath]);
    if (!removal.ok || existsSync(run.worktree)) {
      return {
        ...preserveCleanup(
          repoRoot,
          runId,
          'cleanup_failed',
          `Git could not remove the verified worktree: ${removal.stderr || run.worktree}`,
        ),
        cleanupRequestId: requestId,
      };
    }
    removed = true;
    // Prune git worktree metadata
    gitBuffer(repoRoot, ['worktree', 'prune', '--expire', 'now']);
  }
  let branchDeleted = !run.branch;
  if (run.branch) {
    // Idempotent branch deletion: skip if already deleted
    if (!gitBranchExists(repoRoot, run.branch)) {
      branchDeleted = true;
    } else {
      const deleted = gitBuffer(repoRoot, ['branch', '-D', run.branch]);
      if (!deleted.ok && !deleted.stderr.includes('not found')) {
        return {
          ...preserveCleanup(
            repoRoot,
            runId,
            'cleanup_failed',
            `Worktree was removed but branch ${run.branch} could not be deleted: ${deleted.stderr}`,
          ),
          cleanupRequestId: requestId,
        };
      }
      branchDeleted = true;
    }
  }
  markAgentJobClosure(repoRoot, runId, {
    state: 'cleanup_pending',
    details: `Verified worktree cleanup completed; Run completion is pending. [${requestId}]`,
    worktreeCleaned: removed,
    branchDeleted,
  });
  return { removed, branchDeleted, cleanupRequestId: requestId };
}

function gitBranchExists(repoRoot: string, branch: string): boolean {
  const result = gitBuffer(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`]);
  return result.ok;
}

export function cleanupIntegratedWorktree(
  repoRoot: string,
  runId: string,
  cleanupRequestId?: string,
): WorktreeCleanupResult {
  const run = getAgentJob(repoRoot, runId);
  if (run.provider !== 'local' || run.executionMode !== 'worktree') return { removed: false, branchDeleted: false };
  if (!run.integratedSessionId)
    return {
      ...preserveCleanup(
        repoRoot,
        runId,
        'unmerged_branch',
        'Cannot clean an isolated worktree before its integration is durably recorded.',
      ),
      cleanupRequestId,
    };
  return cleanupVerifiedWorktree(repoRoot, runId, cleanupRequestId);
}

export function cleanupNoChangeWorktree(repoRoot: string, runId: string): WorktreeCleanupResult {
  const run = getAgentJob(repoRoot, runId);
  if (run.provider !== 'local' || run.executionMode !== 'worktree') return { removed: false, branchDeleted: false };
  const diff = taskRunDiff(repoRoot, runId);
  if (diff.status || diff.diff || diff.untracked.length > 0) {
    return preserveCleanup(
      repoRoot,
      runId,
      'dirty_worktree',
      'Cannot discard a no-change worktree because it contains repository changes.',
    );
  }
  return cleanupVerifiedWorktree(repoRoot, runId);
}

export function taskRunDiff(
  repoRoot: string,
  runId: string,
  maxBytes = 256 * 1024,
): {
  runId: string;
  worktree: string;
  status: string;
  diff: string;
  untracked: string[];
  truncated: boolean;
} {
  const run = getAgentJob(repoRoot, runId);
  if (run.provider !== 'local') throw new Error('GitHub cloud Run diffs are reviewed in the linked pull request');
  if (!existsSync(run.worktree)) {
    if (run.diffArtifactPath && existsSync(`${repoRoot}/${run.diffArtifactPath}`)) {
      return JSON.parse(readFileSync(`${repoRoot}/${run.diffArtifactPath}`, 'utf-8')) as {
        runId: string;
        worktree: string;
        status: string;
        diff: string;
        untracked: string[];
        truncated: boolean;
      };
    }
    throw new Error(`task worktree no longer exists: ${run.worktree}`);
  }
  const status = gitBuffer(run.worktree, ['status', '--short', '--untracked-files=all']);
  const diff = gitBuffer(run.worktree, ['diff', '--no-ext-diff', '--binary', run.baseRevision ?? 'HEAD', '--']);
  if (!status.ok || !diff.ok) throw new Error(status.stderr || diff.stderr || 'failed to inspect task diff');
  const untrackedResult = gitBuffer(run.worktree, ['ls-files', '--others', '--exclude-standard']);
  const raw = diff.stdout.toString('utf-8');
  const clipped =
    Buffer.byteLength(raw, 'utf-8') > maxBytes
      ? Buffer.from(raw, 'utf-8').subarray(0, maxBytes).toString('utf-8')
      : raw;
  return {
    runId,
    worktree: relative(repoRoot, run.worktree).replace(/\\/g, '/') || '.',
    status: status.stdout.toString('utf-8').trim(),
    diff: clipped,
    untracked: untrackedResult.ok ? untrackedResult.stdout.toString('utf-8').split(/\r?\n/).filter(Boolean) : [],
    truncated: clipped.length < raw.length,
  };
}
