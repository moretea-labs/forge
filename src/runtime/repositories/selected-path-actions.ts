import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative, resolve } from 'path';
import { capProcessOutput, redactProcessOutput } from '../../effects/process-runner';
import { buildPatchHandoffArtifact } from '../../runtime/recovery/patch-handoff';
import {
  executeRepositoryGitCommand,
  type RepositoryGitExecution,
} from '../../runtime/repositories/git-command-executor';
import { repositoryGitStatus, resolveRepositoryGitCommitScope } from '../../runtime/repositories/structured-git';
import { withRepositoryMutationExclusion } from '../../runtime/resources/leases/store';
import { normalizeClaims } from '../../runtime/resources/claims/conflicts';
import {
  claimGitIndex,
  claimGitIndexRead,
  claimGitRefs,
  claimGitRefsRead,
  claimPathReads,
  claimPathWrites,
} from '../execution/process-runtime/resource-claims';
import type { ResourceClaimSpec } from '../../runtime/execution/jobs/types';
import type { RepositoryRecord } from '../../core/repository/types';
import { exactStagedIndexCandidate, executeStagePaths, executeUnstagePaths } from './selected-path-stage-actions';

const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_SELECTED_PATHS = 128;
const MAX_PATH_LENGTH = 4096;
const MAX_EXACT_PATCH_BYTES = 4 * 1024 * 1024;
const EXACT_PATCH_REF_RETRIES = 3;
const SHORT_GIT_RESOURCE_WAIT_MS = 2_000;
const SHORT_GIT_RESOURCE_RETRY_MS = 10;
const SHORT_GIT_RESOURCE_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

export interface SelectedPathDiffResult {
  repoId: string;
  checkoutId: string;
  head: string | null;
  branch: string | null;
  paths: string[];
  staged: boolean;
  status: string;
  diffStat: string;
  diff: string;
}

export interface SelectedPatchCommitResult {
  paths: string[];
  patchPaths: string[];
  headRef: string;
  baseHead: string;
  committedHead: string;
  attempts: number;
  indexReset: { ok: boolean; exitCode: number; stdout: string; stderr: string };
  error?: { code: string; message: string };
}

export interface SelectedPathCommitResult extends SelectedPatchCommitResult {
  stage: {
    status: 'executed';
    ok: true;
    privateIndex: true;
    paths: string[];
    stdout: string;
    stderr: string;
  };
  stagedPaths: string[];
  commit: {
    status: 'executed';
    ok: true;
    committedHead: string;
    stdout: string;
    stderr: string;
  };
}

export interface SelectedPatchBeforeRefUpdateInput {
  repository: RepositoryRecord;
  attempt: number;
  baseHead: string;
  candidateHead: string;
  headRef: string;
}

export interface SelectedPathRestoreResult {
  paths: string[];
  execution?: RepositoryGitExecution;
  error?: { code: string; message: string };
}

export interface SelectedPathBeforeCommitGuardInput {
  repository: RepositoryRecord;
  requestedPaths: string[];
  stagedPaths: string[];
  /** Exact HEAD observed after staging and immediately before the physical commit. */
  currentHead: string | null;
}

export type SelectedPathBeforeCommitGuard = (input: SelectedPathBeforeCommitGuardInput) => void;

interface SelectedWorkingTreeCommitHooks {
  beforeStageGuard?: () => void;
  beforeCommitGuard?: SelectedPathBeforeCommitGuard;
  afterCommit?: () => void;
  beforeRefUpdateGuard?: (input: SelectedPatchBeforeRefUpdateInput) => void;
}

export interface TransferArtifactPreview {
  path: string;
  exists: boolean;
  preview?: string;
}

export interface PreparedTransferArtifacts {
  reason: string;
  usedScript: boolean;
  fallbackUsed: boolean;
  ok: boolean;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  artifacts: TransferArtifactPreview[];
}

function boundedOutputBytes(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isFinite(value)) throw new Error('SELECTED_PATH_OPTION_INVALID: max_bytes must be finite');
  const normalized = Math.trunc(value);
  if (normalized < 1024 || normalized > MAX_OUTPUT_BYTES) {
    throw new Error(`SELECTED_PATH_OPTION_INVALID: max_bytes must be between 1024 and ${MAX_OUTPUT_BYTES}`);
  }
  return normalized;
}

function normalizeSelectedPaths(repository: RepositoryRecord, input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('SELECTED_PATHS_REQUIRED: provide one or more repository-relative paths');
  }
  if (input.length > MAX_SELECTED_PATHS) {
    throw new Error(`SELECTED_PATHS_INVALID: at most ${MAX_SELECTED_PATHS} paths are allowed`);
  }
  const root = resolve(repository.canonicalRoot);
  const normalized = new Set<string>();
  for (const raw of input) {
    const value = String(raw ?? '').trim();
    if (!value || value === '.' || value === './') {
      throw new Error('SELECTED_PATHS_INVALID: explicit file or directory paths are required');
    }
    if (value.length > MAX_PATH_LENGTH || value.includes('\0')) {
      throw new Error('SELECTED_PATHS_INVALID: path is empty, too long, or contains a null byte');
    }
    const candidate = value.replace(/\\/g, '/').replace(/^\.\//, '');
    const resolved = resolve(root, candidate);
    const rel = relative(root, resolved).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../')) {
      throw new Error(`SELECTED_PATH_SCOPE_DENIED: ${value} escapes the selected repository`);
    }
    normalized.add(rel);
  }
  return [...normalized].sort();
}

/** Scope the brief Git transaction to reviewed paths and real index/ref
 * atomicity. An unrelated Process source writer must not block integration.
 * Unknown path identity remains conservative rather than silently bypassing.
 */
function selectedPathMutationClaims(
  repository: RepositoryRecord,
  paths: string[],
  action: 'commit' | 'restore',
): ResourceClaimSpec[] {
  const mutatesGit = action === 'commit';
  return normalizeClaims([
    ...claimPathWrites(paths, repository.activeCheckoutId, repository.repoId),
    ...(mutatesGit
      ? [claimGitIndex(repository.activeCheckoutId, repository.repoId), claimGitRefs(repository.repoId)]
      : [claimGitIndexRead(repository.activeCheckoutId, repository.repoId), claimGitRefsRead(repository.repoId)]),
  ]);
}

function selectedPatchSourceClaims(repository: RepositoryRecord, paths: string[]): ResourceClaimSpec[] {
  return normalizeClaims(claimPathWrites(paths, repository.activeCheckoutId, repository.repoId));
}

function withShortGitResourceLease<T>(
  controllerHome: string,
  repository: RepositoryRecord,
  owner: string,
  claims: ResourceClaimSpec[],
  mutate: () => T,
): T {
  const deadline = Date.now() + SHORT_GIT_RESOURCE_WAIT_MS;
  for (;;) {
    try {
      return withRepositoryMutationExclusion(
        controllerHome,
        repository.repoId,
        owner,
        mutate,
        undefined,
        normalizeClaims(claims),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith('REPOSITORY_PROCESS_LEASE_HELD:')) throw error;
      if (Date.now() >= deadline) {
        throw new Error(`GIT_RESOURCE_WAIT_TIMEOUT: ${message}`);
      }
      Atomics.wait(
        SHORT_GIT_RESOURCE_WAIT_BUFFER,
        0,
        0,
        Math.min(SHORT_GIT_RESOURCE_RETRY_MS, Math.max(1, deadline - Date.now())),
      );
    }
  }
}

function runGit(
  repository: RepositoryRecord,
  args: string[],
  maxOutputBytes: number,
  options: { input?: string; env?: Record<string, string> } = {},
): { ok: boolean; exitCode: number; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-C', repository.canonicalRoot, ...args], {
    cwd: repository.canonicalRoot,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      CI: '1',
      ...options.env,
    },
    ...(options.input !== undefined ? { input: options.input } : {}),
    stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    maxBuffer: Math.max(maxOutputBytes, 1024 * 1024),
  });
  const stderr = [
    typeof result.stderr === 'string' ? result.stderr : '',
    result.error instanceof Error ? result.error.message : '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    ok: result.status === 0 && !result.error,
    exitCode: result.status ?? 1,
    stdout: capProcessOutput(
      redactProcessOutput(typeof result.stdout === 'string' ? result.stdout : ''),
      maxOutputBytes,
    ),
    stderr: capProcessOutput(redactProcessOutput(stderr), maxOutputBytes),
  };
}

function gitText(repository: RepositoryRecord, args: string[]): string {
  const result = runGit(repository, args, 64 * 1024);
  return result.ok ? result.stdout.trim() : '';
}

function stagedPaths(repository: RepositoryRecord, paths: string[]): string[] {
  const result = runGit(repository, ['diff', '--cached', '--name-only', '--', ...paths], 64 * 1024);
  if (!result.ok) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .sort();
}

function unstagedPaths(repository: RepositoryRecord, paths: string[]): string[] {
  const result = runGit(repository, ['diff', '--name-only', '--', ...paths], 64 * 1024);
  if (!result.ok) throw new Error('SELECTED_PATH_RESTORE_DIFF_FAILED: unable to inspect selected working-tree paths');
  return result.stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .sort();
}

function artifactPreview(repository: RepositoryRecord, path: string): TransferArtifactPreview {
  const absolute = join(repository.canonicalRoot, path);
  if (!existsSync(absolute)) return { path, exists: false };
  const content = redactProcessOutput(readFileSync(absolute, 'utf-8'));
  return {
    path,
    exists: true,
    preview: content.split(/\r?\n/).slice(0, 24).join('\n'),
  };
}

function repositoryChangedPaths(repository: RepositoryRecord): string[] {
  const tracked = runGit(repository, ['diff', '--name-only'], 64 * 1024).stdout;
  const staged = runGit(repository, ['diff', '--cached', '--name-only'], 64 * 1024).stdout;
  const untracked = runGit(repository, ['ls-files', '--others', '--exclude-standard'], 64 * 1024).stdout;
  return [
    ...new Set(
      [tracked, staged, untracked]
        .join('\n')
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ].sort();
}

function writePatchTransferArtifact(
  repository: RepositoryRecord,
  transferDir: string,
  reason: string,
): TransferArtifactPreview {
  const diff = runGit(repository, ['diff', '--binary'], 512 * 1024).stdout;
  const stagedDiff = runGit(repository, ['diff', '--cached', '--binary'], 512 * 1024).stdout;
  const touchedPaths = repositoryChangedPaths(repository);
  const artifact = buildPatchHandoffArtifact({
    baseHead: gitText(repository, ['rev-parse', '--verify', 'HEAD']) || 'unknown',
    branch: gitText(repository, ['branch', '--show-current']) || 'detached',
    diff: [diff, stagedDiff].filter(Boolean).join('\n'),
    touchedPaths,
    checks: [],
    actor: 'forge',
    source: `patch-transfer:${reason}`,
    notes: [
      'Integration must revalidate the exact selected paths and current conflict state before applying this patch.',
      'Do not overwrite unrelated dirty files; rerun conflict detection before applying this patch.',
    ],
  });
  const patchPath = join(transferDir, 'patch.json');
  writeFileSync(patchPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf-8');
  return artifactPreview(repository, '.ai/harness/transfers/patch.json');
}

function ensureFallbackArtifact(repository: RepositoryRecord, reason: string): TransferArtifactPreview {
  const transferDir = join(repository.canonicalRoot, '.ai', 'harness', 'transfers');
  const sessionDir = join(repository.canonicalRoot, '.ai', 'harness', 'session');
  mkdirSync(transferDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  const patchArtifact = writePatchTransferArtifact(repository, transferDir, reason);
  const timestamp = new Date().toISOString();
  const currentPath = join(sessionDir, 'continuation.md');
  const resumePath = join(sessionDir, 'resume.md');
  if (!existsSync(currentPath)) {
    writeFileSync(
      currentPath,
      [
        '# Forge Session Continuation Snapshot',
        '',
        `> **Generated**: ${timestamp}`,
        `> **Reason**: ${reason}`,
        '> **Mode**: selected-path fallback',
        '',
        '## Exact Next Step',
        '',
        '- Inspect the selected-path Git diff and continue from this repository state.',
        '- Review `.ai/harness/transfers/patch.json` before any integration attempt.',
        '',
      ].join('\n'),
      'utf-8',
    );
  }
  if (!existsSync(resumePath)) {
    writeFileSync(
      resumePath,
      [
        '# Codex Resume Packet',
        '',
        `- Repository: \`${repository.canonicalRoot}\``,
        `- Reason: \`${reason}\``,
        '- Patch artifact: `.ai/harness/transfers/patch.json`',
        '- Next: open `.ai/harness/session/continuation.md` and continue from the recorded state.',
        '',
      ].join('\n'),
      'utf-8',
    );
  }
  return patchArtifact;
}

export function selectedPathDiff(
  repository: RepositoryRecord,
  input: { paths: unknown; staged?: boolean; maxBytes?: number },
): SelectedPathDiffResult {
  const paths = normalizeSelectedPaths(repository, input.paths);
  const maxOutputBytes = boundedOutputBytes(input.maxBytes);
  const staged = input.staged === true;
  const status = runGit(
    repository,
    ['status', '--porcelain=v1', '--branch', '--untracked-files=all', '--', ...paths],
    maxOutputBytes,
  );
  const diffStat = runGit(
    repository,
    ['diff', ...(staged ? ['--cached'] : []), '--stat', '--', ...paths],
    maxOutputBytes,
  );
  const diff = runGit(repository, ['diff', ...(staged ? ['--cached'] : []), '--', ...paths], maxOutputBytes);
  return {
    repoId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
    head: gitText(repository, ['rev-parse', '--verify', 'HEAD']) || null,
    branch: gitText(repository, ['branch', '--show-current']) || null,
    paths,
    staged,
    status: status.stdout,
    diffStat: diffStat.stdout,
    diff: diff.stdout,
  };
}

export function stageSelectedPaths(controllerHome: string, repository: RepositoryRecord, input: { paths: unknown }): { paths: string[]; execution: RepositoryGitExecution } {
  return executeStagePaths(controllerHome, repository, normalizeSelectedPaths(repository, input.paths));
}
export function unstageSelectedPaths(controllerHome: string, repository: RepositoryRecord, input: { paths: unknown }): { paths: string[]; execution: RepositoryGitExecution } {
  return executeUnstagePaths(controllerHome, repository, normalizeSelectedPaths(repository, input.paths), runGit);
}

function currentHeadRef(repository: RepositoryRecord): string {
  return gitText(repository, ['symbolic-ref', '-q', 'HEAD']) || 'HEAD';
}

function patchPathInScope(path: string, selectedPaths: string[]): boolean {
  return selectedPaths.some((selected) => path === selected || path.startsWith(`${selected}/`));
}

function nulSeparatedPaths(output: string): string[] {
  return output
    .split('\0')
    .map((value) => value.trim())
    .filter(Boolean)
    .sort();
}

function exactWorkingTreeCandidate(
  repository: RepositoryRecord,
  baseHead: string,
  selectedPaths: string[],
  message: string,
): { candidateHead: string; paths: string[] } {
  const tempRoot = mkdtempSync(join(tmpdir(), 'forge-exact-working-tree-index-'));
  const indexPath = join(tempRoot, 'index');
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    const readTree = runGit(repository, ['read-tree', baseHead], 64 * 1024, { env });
    if (!readTree.ok) {
      throw new Error(`SELECTED_COMMIT_INDEX_INIT_FAILED: ${readTree.stderr || `exit ${readTree.exitCode}`}`);
    }
    const staged = runGit(repository, ['add', '--all', '--', ...selectedPaths], 128 * 1024, { env });
    if (!staged.ok) {
      throw new Error(`SELECTED_COMMIT_STAGE_FAILED: ${staged.stderr || `exit ${staged.exitCode}`}`);
    }
    const names = runGit(
      repository,
      ['diff', '--cached', '--no-renames', '--name-only', '-z', baseHead, '--'],
      128 * 1024,
      { env },
    );
    if (!names.ok) {
      throw new Error(`SELECTED_COMMIT_SCOPE_READ_FAILED: ${names.stderr || `exit ${names.exitCode}`}`);
    }
    const paths = nulSeparatedPaths(names.stdout);
    if (paths.length === 0) throw new Error('GIT_NOTHING_STAGED: selected paths contain no changes to commit');
    const outOfScope = paths.filter((path) => !patchPathInScope(path, selectedPaths));
    if (outOfScope.length > 0) {
      throw new Error(`SELECTED_COMMIT_SCOPE_DENIED: candidate touches unselected paths: ${outOfScope.join(', ')}`);
    }
    const tree = runGit(repository, ['write-tree'], 64 * 1024, { env });
    if (!tree.ok || !tree.stdout.trim()) {
      throw new Error(`SELECTED_COMMIT_WRITE_TREE_FAILED: ${tree.stderr || `exit ${tree.exitCode}`}`);
    }
    const commit = runGit(repository, ['commit-tree', tree.stdout.trim(), '-p', baseHead], 64 * 1024, {
      env,
      input: `${message}
`,
    });
    if (!commit.ok || !commit.stdout.trim()) {
      throw new Error(`SELECTED_COMMIT_TREE_FAILED: ${commit.stderr || `exit ${commit.exitCode}`}`);
    }
    return { candidateHead: commit.stdout.trim(), paths };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function exactPatchCandidate(
  repository: RepositoryRecord,
  baseHead: string,
  patch: string,
  selectedPaths: string[],
  message: string,
): { candidateHead: string; patchPaths: string[] } {
  const tempRoot = mkdtempSync(join(tmpdir(), 'forge-exact-index-'));
  const indexPath = join(tempRoot, 'index');
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    const readTree = runGit(repository, ['read-tree', baseHead], 64 * 1024, { env });
    if (!readTree.ok) {
      throw new Error(`SELECTED_PATCH_INDEX_INIT_FAILED: ${readTree.stderr || `exit ${readTree.exitCode}`}`);
    }
    const applied = runGit(repository, ['apply', '--cached', '--whitespace=nowarn', '-'], 128 * 1024, {
      env,
      input: patch,
    });
    if (!applied.ok) {
      throw new Error(`SELECTED_PATCH_CONFLICT: ${applied.stderr || `exit ${applied.exitCode}`}`);
    }
    const names = runGit(
      repository,
      ['diff', '--cached', '--no-renames', '--name-only', '-z', baseHead, '--'],
      128 * 1024,
      { env },
    );
    if (!names.ok) {
      throw new Error(`SELECTED_PATCH_SCOPE_READ_FAILED: ${names.stderr || `exit ${names.exitCode}`}`);
    }
    const patchPaths = nulSeparatedPaths(names.stdout);
    if (patchPaths.length === 0) throw new Error('SELECTED_PATCH_EMPTY: patch produced no staged changes');
    const outOfScope = patchPaths.filter((path) => !patchPathInScope(path, selectedPaths));
    if (outOfScope.length > 0) {
      throw new Error(`SELECTED_PATCH_SCOPE_DENIED: patch touches unselected paths: ${outOfScope.join(', ')}`);
    }
    const tree = runGit(repository, ['write-tree'], 64 * 1024, { env });
    if (!tree.ok || !tree.stdout.trim()) {
      throw new Error(`SELECTED_PATCH_WRITE_TREE_FAILED: ${tree.stderr || `exit ${tree.exitCode}`}`);
    }
    const commit = runGit(repository, ['commit-tree', tree.stdout.trim(), '-p', baseHead], 64 * 1024, {
      env,
      input: `${message}\n`,
    });
    if (!commit.ok || !commit.stdout.trim()) {
      throw new Error(`SELECTED_PATCH_COMMIT_TREE_FAILED: ${commit.stderr || `exit ${commit.exitCode}`}`);
    }
    return { candidateHead: commit.stdout.trim(), patchPaths };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function assertPatchPresentInWorkingTree(repository: RepositoryRecord, patch: string): void {
  const reverse = runGit(repository, ['apply', '--reverse', '--check', '--whitespace=nowarn', '-'], 128 * 1024, {
    input: patch,
  });
  if (!reverse.ok) {
    throw new Error(
      `SELECTED_PATCH_WORKTREE_CHANGED: reviewed patch is not the current working-tree after-image: ${reverse.stderr || `exit ${reverse.exitCode}`}`,
    );
  }
}

type SelectedPatchAttemptResult =
  | {
      status: 'retry';
      baseHead: string;
      patchPaths: string[];
    }
  | {
      status: 'committed';
      baseHead: string;
      patchPaths: string[];
      committedHead: string;
      indexReset: { ok: boolean; exitCode: number; stdout: string; stderr: string };
      error?: { code: string; message: string };
    };

function selectedPatchCommitAttempt(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    paths: string[];
    patch: string;
    message: string;
    headRef: string;
    attempt: number;
    beforeRefUpdateGuard?: (input: SelectedPatchBeforeRefUpdateInput) => void;
  },
): SelectedPatchAttemptResult {
  const currentRef = currentHeadRef(repository);
  if (currentRef !== input.headRef) {
    throw new Error(`SELECTED_PATCH_BRANCH_CHANGED: expected ${input.headRef}, found ${currentRef}`);
  }
  const baseHead = gitText(repository, ['rev-parse', '--verify', 'HEAD']);
  if (!baseHead) throw new Error('SELECTED_PATCH_HEAD_MISSING: HEAD could not be resolved');

  assertPatchPresentInWorkingTree(repository, input.patch);
  const candidate = exactPatchCandidate(repository, baseHead, input.patch, input.paths, input.message);
  input.beforeRefUpdateGuard?.({
    repository,
    attempt: input.attempt,
    baseHead,
    candidateHead: candidate.candidateHead,
    headRef: input.headRef,
  });

  const refUpdate = withShortGitResourceLease(
    controllerHome,
    repository,
    'selected-patch-ref-update:' + repository.activeCheckoutId,
    [claimGitRefs(repository.repoId)],
    () => {
      const activeRef = currentHeadRef(repository);
      if (activeRef !== input.headRef) {
        throw new Error('SELECTED_PATCH_BRANCH_CHANGED: expected ' + input.headRef + ', found ' + activeRef);
      }
      return runGit(repository, ['update-ref', input.headRef, candidate.candidateHead, baseHead], 64 * 1024);
    },
  );
  if (!refUpdate.ok) {
    const latestHead = gitText(repository, ['rev-parse', '--verify', 'HEAD']);
    if (latestHead && latestHead !== baseHead && input.attempt < EXACT_PATCH_REF_RETRIES) {
      return { status: 'retry', baseHead, patchPaths: candidate.patchPaths };
    }
    throw new Error(`SELECTED_PATCH_REF_UPDATE_FAILED: ${refUpdate.stderr || `exit ${refUpdate.exitCode}`}`);
  }

  const indexReset = withShortGitResourceLease(
    controllerHome,
    repository,
    `selected-patch-index-reconcile:${repository.activeCheckoutId}`,
    [claimGitIndex(repository.activeCheckoutId, repository.repoId)],
    () => runGit(repository, ['reset', candidate.candidateHead, '--', ...input.paths], 64 * 1024),
  );
  return {
    status: 'committed',
    baseHead,
    patchPaths: candidate.patchPaths,
    committedHead: candidate.candidateHead,
    indexReset,
    ...(!indexReset.ok
      ? {
          error: {
            code: 'SELECTED_PATCH_INDEX_RECONCILE_FAILED',
            message: indexReset.stderr || 'commit succeeded but selected-path index reconciliation failed',
          },
        }
      : {}),
  };
}

function commitSelectedPatchUnderLease(
  controllerHome: string,
  repository: RepositoryRecord,
  paths: string[],
  patch: string,
  message: string,
  beforeRefUpdateGuard?: (input: SelectedPatchBeforeRefUpdateInput) => void,
): SelectedPatchCommitResult {
  const initiallyStaged = stagedPaths(repository, paths);
  if (initiallyStaged.length > 0) {
    throw new Error(
      `SELECTED_PATCH_TARGET_STAGED: selected paths already contain staged changes: ${initiallyStaged.join(', ')}`,
    );
  }
  const headRef = currentHeadRef(repository);
  let firstBaseHead = '';

  for (let attempt = 1; attempt <= EXACT_PATCH_REF_RETRIES; attempt++) {
    const result = selectedPatchCommitAttempt(controllerHome, repository, {
      paths,
      patch,
      message,
      headRef,
      attempt,
      beforeRefUpdateGuard,
    });
    if (!firstBaseHead) firstBaseHead = result.baseHead;
    if (result.status === 'retry') continue;
    return {
      paths,
      patchPaths: result.patchPaths,
      headRef,
      baseHead: firstBaseHead,
      committedHead: result.committedHead,
      attempts: attempt,
      indexReset: result.indexReset,
      ...(result.error ? { error: result.error } : {}),
    };
  }
  throw new Error('SELECTED_PATCH_REF_RETRY_EXHAUSTED');
}

function selectedWorkingTreeCommitHeadRef(repository: RepositoryRecord, hooks: SelectedWorkingTreeCommitHooks): string {
  const headRef = currentHeadRef(repository);
  if (!hooks.beforeStageGuard) return headRef;

  const initial = repositoryGitStatus(repository);
  hooks.beforeStageGuard();
  const afterStageGuard = repositoryGitStatus(repository);
  if (afterStageGuard.branch !== initial.branch) {
    throw new Error(
      'SELECTED_PATH_COMMIT_BRANCH_CHANGED: phase=before_stage; expected ' +
        String(initial.branch ?? 'detached') +
        ', found ' +
        String(afterStageGuard.branch ?? 'detached'),
    );
  }
  if (afterStageGuard.head !== initial.head) {
    throw new Error(
      'SELECTED_PATH_COMMIT_HEAD_CHANGED: phase=before_stage; expected ' +
        String(initial.head ?? 'missing') +
        ', found ' +
        String(afterStageGuard.head ?? 'missing'),
    );
  }
  return headRef;
}

function buildSelectedWorkingTreeCandidate(controllerHome: string, repository: RepositoryRecord, baseHead: string, paths: string[], message: string, stagedOnly = false): ReturnType<typeof exactWorkingTreeCandidate> & { indexSnapshot: string } {
  return withRepositoryMutationExclusion(
    controllerHome, repository.repoId, 'selected-working-tree-snapshot:' + repository.activeCheckoutId,
    () => {
      const index = runGit(repository, ['ls-files', '--stage', '-z', '--', ...paths], 128 * 1024);
      if (!index.ok) throw new Error('SELECTED_COMMIT_INDEX_SNAPSHOT_FAILED: ' + (index.stderr || 'exit ' + index.exitCode));
      const candidate = stagedOnly
        ? exactStagedIndexCandidate(repository, baseHead, paths, message, runGit)
        : exactWorkingTreeCandidate(repository, baseHead, paths, message);
      return { ...candidate, indexSnapshot: index.stdout };
    },
    undefined, claimPathReads(paths, repository.activeCheckoutId, repository.repoId),
  );
}

function updateSelectedWorkingTreeHead(
  controllerHome: string,
  repository: RepositoryRecord,
  headRef: string,
  candidateHead: string,
  baseHead: string,
): ReturnType<typeof runGit> {
  return withShortGitResourceLease(
    controllerHome,
    repository,
    'selected-working-tree-ref-update:' + repository.activeCheckoutId,
    [claimGitRefs(repository.repoId)],
    () => {
      const currentRef = currentHeadRef(repository);
      if (currentRef !== headRef) {
        throw new Error('SELECTED_COMMIT_BRANCH_CHANGED: expected ' + headRef + ', found ' + currentRef);
      }
      return runGit(repository, ['update-ref', headRef, candidateHead, baseHead], 64 * 1024);
    },
  );
}

function reconcileSelectedWorkingTreeIndex(
  controllerHome: string,
  repository: RepositoryRecord,
  candidateHead: string,
  paths: string[],
  expectedIndexSnapshot: string,
): SelectedPatchCommitResult['indexReset'] {
  try {
    return withShortGitResourceLease(
      controllerHome,
      repository,
      'selected-working-tree-index-reconcile:' + repository.activeCheckoutId,
      [claimGitIndex(repository.activeCheckoutId, repository.repoId)],
      () => {
        const currentIndex = runGit(repository, ['ls-files', '--stage', '-z', '--', ...paths], 128 * 1024);
        if (!currentIndex.ok) {
          return {
            ok: false,
            exitCode: currentIndex.exitCode,
            stdout: currentIndex.stdout,
            stderr:
              'SELECTED_COMMIT_INDEX_RECONCILE_READ_FAILED: ' +
              (currentIndex.stderr || 'exit ' + currentIndex.exitCode),
          };
        }
        if (currentIndex.stdout !== expectedIndexSnapshot) {
          return {
            ok: false,
            exitCode: 1,
            stdout: '',
            stderr:
              'SELECTED_COMMIT_INDEX_CONCURRENT_CHANGE: selected-path index entries changed after the candidate snapshot; current staged work was preserved',
          };
        }
        return runGit(repository, ['reset', candidateHead, '--', ...paths], 64 * 1024);
      },
    );
  } catch (error) {
    return {
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

function shouldRetrySelectedWorkingTreeRefUpdate(
  repository: RepositoryRecord,
  baseHead: string,
  attempt: number,
  refUpdate: ReturnType<typeof runGit>,
): boolean {
  if (refUpdate.ok) return false;
  const latestHead = gitText(repository, ['rev-parse', '--verify', 'HEAD']);
  if (latestHead && latestHead !== baseHead && attempt < EXACT_PATCH_REF_RETRIES) return true;
  throw new Error('SELECTED_COMMIT_REF_UPDATE_FAILED: ' + (refUpdate.stderr || 'exit ' + refUpdate.exitCode));
}

function selectedWorkingTreeCommitError(
  indexReset: SelectedPatchCommitResult['indexReset'],
  callbackError?: string,
): SelectedPatchCommitResult['error'] {
  const messages = [
    ...(!indexReset.ok ? [indexReset.stderr || 'commit succeeded but selected-path index reconciliation failed'] : []),
    ...(callbackError ? ['after-commit callback failed: ' + callbackError] : []),
  ];
  if (messages.length === 0) return undefined;
  return {
    code: !indexReset.ok ? 'SELECTED_COMMIT_INDEX_RECONCILE_FAILED' : 'SELECTED_COMMIT_AFTER_COMMIT_CALLBACK_FAILED',
    message: messages.join('; '),
  };
}

function commitSelectedWorkingTreePathsUnderLease(controllerHome: string, repository: RepositoryRecord, paths: string[], message: string, hooks: SelectedWorkingTreeCommitHooks = {}, stagedOnly = false): SelectedPatchCommitResult {
  const headRef = selectedWorkingTreeCommitHeadRef(repository, hooks);
  let firstBaseHead = '';

  for (let attempt = 1; attempt <= EXACT_PATCH_REF_RETRIES; attempt++) {
    const currentRef = currentHeadRef(repository);
    if (currentRef !== headRef) {
      throw new Error('SELECTED_COMMIT_BRANCH_CHANGED: expected ' + headRef + ', found ' + currentRef);
    }
    const baseHead = gitText(repository, ['rev-parse', '--verify', 'HEAD']);
    if (!baseHead) throw new Error('SELECTED_COMMIT_HEAD_MISSING: HEAD could not be resolved');
    if (!firstBaseHead) firstBaseHead = baseHead;

    const candidate = buildSelectedWorkingTreeCandidate(controllerHome, repository, baseHead, paths, message, stagedOnly);
    hooks.beforeCommitGuard?.({
      repository,
      requestedPaths: paths,
      stagedPaths: candidate.paths,
      currentHead: baseHead,
    });
    hooks.beforeRefUpdateGuard?.({
      repository,
      attempt,
      baseHead,
      candidateHead: candidate.candidateHead,
      headRef,
    });

    const refUpdate = updateSelectedWorkingTreeHead(
      controllerHome,
      repository,
      headRef,
      candidate.candidateHead,
      baseHead,
    );
    if (shouldRetrySelectedWorkingTreeRefUpdate(repository, baseHead, attempt, refUpdate)) continue;

    const indexReset = reconcileSelectedWorkingTreeIndex(
      controllerHome,
      repository,
      candidate.candidateHead,
      paths,
      candidate.indexSnapshot,
    );
    let callbackError: string | undefined;
    try {
      hooks.afterCommit?.();
    } catch (error) {
      callbackError = error instanceof Error ? error.message : String(error);
    }
    const error = selectedWorkingTreeCommitError(indexReset, callbackError);

    return {
      paths,
      patchPaths: candidate.paths,
      headRef,
      baseHead: firstBaseHead,
      committedHead: candidate.candidateHead,
      attempts: attempt,
      indexReset,
      ...(error ? { error } : {}),
    };
  }
  throw new Error('SELECTED_COMMIT_REF_RETRY_EXHAUSTED');
}

/**
 * Commit the complete current after-image of selected working-tree paths.
 * A private index stages only those paths, so staged/unstaged/new/deleted
 * selected content is committed without pulling in unrelated staged work.
 * Source ownership is path-scoped; shared refs/index are leased only around
 * their short physical mutation windows.
 */
export function commitSelectedWorkingTreePaths(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    paths: unknown;
    message: unknown;
    stagedOnly?: boolean;
    beforeStageGuard?: () => void;
    beforeCommitGuard?: SelectedPathBeforeCommitGuard;
    afterCommit?: () => void;
    beforeRefUpdateGuard?: (input: SelectedPatchBeforeRefUpdateInput) => void;
  },
): SelectedPatchCommitResult {
  const paths = normalizeSelectedPaths(repository, input.paths);
  const message = String(input.message ?? '').trim();
  if (!message) throw new Error('COMMIT_MESSAGE_REQUIRED: message is required');
  return commitSelectedWorkingTreePathsUnderLease(controllerHome, repository, paths, message, {
    beforeStageGuard: input.beforeStageGuard, beforeCommitGuard: input.beforeCommitGuard,
    afterCommit: input.afterCommit, beforeRefUpdateGuard: input.beforeRefUpdateGuard,
  }, input.stagedOnly === true);
}
/**
 * Commit only the reviewed patch hunks. A private temporary index builds the
 * candidate tree. Source-path leases cover only the reviewed working-tree
 * evidence; git refs and the shared index are leased only for their physical
 * update windows. update-ref(oldHead) remains the ref CAS and rebuilds on a
 * concurrent advance. Unrelated dirty hunks stay in the working tree.
 */
export function commitSelectedPatch(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    paths: unknown;
    patch: unknown;
    message: unknown;
    beforeRefUpdateGuard?: (input: SelectedPatchBeforeRefUpdateInput) => void;
  },
): SelectedPatchCommitResult {
  const paths = normalizeSelectedPaths(repository, input.paths);
  const patch = String(input.patch ?? '');
  const message = String(input.message ?? '').trim();
  if (!message) throw new Error('COMMIT_MESSAGE_REQUIRED: message is required');
  if (!patch.trim()) throw new Error('SELECTED_PATCH_REQUIRED: patch is required');
  if (Buffer.byteLength(patch, 'utf8') > MAX_EXACT_PATCH_BYTES) {
    throw new Error(`SELECTED_PATCH_TOO_LARGE: patch exceeds ${MAX_EXACT_PATCH_BYTES} bytes`);
  }

  return withRepositoryMutationExclusion(
    controllerHome,
    repository.repoId,
    `selected-patch-commit:${repository.activeCheckoutId}`,
    () => commitSelectedPatchUnderLease(controllerHome, repository, paths, patch, message, input.beforeRefUpdateGuard),
    undefined,
    selectedPatchSourceClaims(repository, paths),
  );
}

export function restoreSelectedPaths(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    paths: unknown;
    expectedHead: unknown;
    expectedBranch: unknown;
    expectedPatch: unknown;
    confirmAuthorization: unknown;
  },
): SelectedPathRestoreResult {
  const paths = normalizeSelectedPaths(repository, input.paths);
  const expectedHead = String(input.expectedHead ?? '').trim();
  const expectedBranch = String(input.expectedBranch ?? '').trim();
  const expectedPatch = String(input.expectedPatch ?? '');
  if (!expectedHead || !expectedBranch || !expectedPatch || Buffer.byteLength(expectedPatch, 'utf8') > MAX_OUTPUT_BYTES) {
    throw new Error(
      'SELECTED_PATH_RESTORE_REVIEW_REQUIRED: expected head, branch, and bounded non-empty patch are required',
    );
  }
  if (input.confirmAuthorization !== true) {
    throw new Error('SELECTED_PATH_RESTORE_CONFIRMATION_REQUIRED: confirm_authorization=true is required');
  }

  return withRepositoryMutationExclusion(
    controllerHome,
    repository.repoId,
    `selected-path-restore:${repository.activeCheckoutId}`,
    () => {
      const current = repositoryGitStatus(repository);
      if (current.head !== expectedHead) {
        throw new Error(
          `SELECTED_PATH_RESTORE_HEAD_CHANGED: expected ${expectedHead}, found ${current.head ?? 'missing'}`,
        );
      }
      if (current.branch !== expectedBranch) {
        throw new Error(
          `SELECTED_PATH_RESTORE_BRANCH_CHANGED: expected ${expectedBranch}, found ${current.branch ?? 'detached'}`,
        );
      }
      const staged = stagedPaths(repository, paths);
      if (staged.length > 0) {
        throw new Error(
          `SELECTED_PATH_RESTORE_STAGED_CHANGES: selected paths contain staged changes: ${staged.join(', ')}`,
        );
      }
      const changed = unstagedPaths(repository, paths);
      if (changed.length !== paths.length || changed.some((path, index) => path !== paths[index])) {
        throw new Error(
          'SELECTED_PATH_RESTORE_SCOPE_CHANGED: selected paths are no longer the exact tracked unstaged change set',
        );
      }
      const patch = runGit(repository, ['diff', '--', ...paths], MAX_OUTPUT_BYTES);
      if (!patch.ok) {
        throw new Error('SELECTED_PATH_RESTORE_DIFF_FAILED: unable to re-read selected working-tree patch');
      }
      if (patch.stdout !== expectedPatch) {
        throw new Error(
          'SELECTED_PATH_RESTORE_PATCH_CHANGED: selected working-tree patch no longer matches the reviewed patch',
        );
      }

      const execution = executeRepositoryGitCommand(controllerHome, repository, {
        args: ['restore', '--worktree', '--', ...paths],
        authorization: 'user_confirmation',
        authorizationDecision: {
          decision: 'allow',
          source: 'user_confirmation',
          reason: 'The user explicitly confirmed discarding this exact reviewed unstaged patch.',
        },
      });
      if (execution.status !== 'executed' || execution.ok !== true) {
        return {
          paths,
          execution,
          error: {
            code: 'SELECTED_PATH_RESTORE_FAILED',
            message: execution.stderr || 'git restore failed for selected paths',
          },
        };
      }
      if (unstagedPaths(repository, paths).length > 0 || stagedPaths(repository, paths).length > 0) {
        return {
          paths,
          execution,
          error: {
            code: 'SELECTED_PATH_RESTORE_UNCONFIRMED',
            message: 'Selected paths still contain Git changes after restore.',
          },
        };
      }
      return { paths, execution };
    },
    undefined,
    selectedPathMutationClaims(repository, paths, 'restore'),
  );
}

export function commitSelectedPaths(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    paths: unknown;
    message: unknown;
    stagedOnly?: boolean;
    beforeStageGuard?: () => void;
    beforeCommitGuard?: SelectedPathBeforeCommitGuard;
    afterCommit?: () => void;
  },
): SelectedPathCommitResult {
  const selectedPaths = normalizeSelectedPaths(repository, input.paths);
  const scope = resolveRepositoryGitCommitScope(repository, { paths: selectedPaths });
  if (scope.source !== 'explicit_paths') {
    throw new Error('SELECTED_PATH_COMMIT_SCOPE_INVALID: selected-path commit requires explicit path scope');
  }
  const committed = commitSelectedWorkingTreePaths(controllerHome, repository, {
    paths: scope.paths, message: input.message, stagedOnly: input.stagedOnly === true,
    beforeStageGuard: input.beforeStageGuard, beforeCommitGuard: input.beforeCommitGuard, afterCommit: input.afterCommit,
  });
  return {
    ...committed,
    stage: {
      status: 'executed',
      ok: true,
      privateIndex: true,
      paths: committed.patchPaths,
      stdout: committed.patchPaths.join('\n'),
      stderr: '',
    },
    stagedPaths: committed.patchPaths,
    commit: {
      status: 'executed',
      ok: true,
      committedHead: committed.committedHead,
      stdout: committed.committedHead,
      stderr: '',
    },
  };
}

export function prepareTransferArtifacts(
  repository: RepositoryRecord,
  input: { reason?: unknown },
): PreparedTransferArtifacts {
  const reason = String(input.reason ?? 'manual').trim() || 'manual';
  const script = join(repository.canonicalRoot, 'scripts', 'prepare-handoff.sh');
  const usedScript = existsSync(script);
  let ok = true;
  let exitCode: number | undefined;
  let stdout = '';
  let stderr = '';

  if (usedScript) {
    const result = spawnSync('bash', ['scripts/prepare-handoff.sh', '--reason', reason], {
      cwd: repository.canonicalRoot,
      encoding: 'utf-8',
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        CI: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 512 * 1024,
    });
    exitCode = result.status ?? 1;
    stdout = capProcessOutput(redactProcessOutput(typeof result.stdout === 'string' ? result.stdout : ''), 64 * 1024);
    stderr = capProcessOutput(redactProcessOutput(typeof result.stderr === 'string' ? result.stderr : ''), 64 * 1024);
    ok = exitCode === 0 && !result.error;
  }

  const beforeCurrent = existsSync(join(repository.canonicalRoot, '.ai', 'harness', 'session', 'continuation.md'));
  const beforeResume = existsSync(join(repository.canonicalRoot, '.ai', 'harness', 'session', 'resume.md'));
  const patchArtifact = ensureFallbackArtifact(repository, reason);
  const fallbackUsed = !usedScript || !ok || !beforeCurrent || !beforeResume;

  return {
    reason,
    usedScript,
    fallbackUsed,
    ok: usedScript ? ok : true,
    ...(usedScript ? { exitCode, stdout, stderr } : {}),
    artifacts: [
      artifactPreview(repository, '.ai/harness/session/continuation.md'),
      artifactPreview(repository, '.ai/harness/session/resume.md'),
      patchArtifact,
    ],
  };
}
