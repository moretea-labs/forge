import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { isAbsolute, resolve } from 'path';
import { capProcessOutput, redactProcessOutput } from '../../effects/process-runner';
import { executeRepositoryGitCommand, type RepositoryGitExecution } from './git-command-executor';
import {
  branchRef,
  isForgeSourceRemote,
  isProtectedRemoteBranchDeletionTarget,
  validateBranchName,
} from '../../core/git-branch-policy';
import type { RepositoryRecord } from '../../core/repository/types';
import { withRepositoryBranchCreation } from './branch-governance';
import type { AuthorizationDecision } from '../control-plane/governance/authorization';

const MAX_GIT_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_GIT_OUTPUT_BYTES = 128 * 1024;
const MAX_COMMIT_MESSAGE_LENGTH = 4096;
const MAX_PATHS = 256;

export interface RepositoryGitStatusSnapshot {
  repoId: string;
  checkoutId: string;
  observedAt: string;
  staleAgeMs: number;
  sampleSource: 'live' | 'daemon-sample';
  branch: string | null;
  head: string | null;
  upstream: string | null;
  porcelain: string;
  shortStatus: string;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  clean: boolean;
}

export interface RepositoryGitDiffResult {
  repoId: string;
  checkoutId: string;
  branch: string | null;
  head: string | null;
  staged: boolean;
  paths: string[];
  nameOnly: string[];
  stat: string;
  patch: string;
  truncated: boolean;
}

export interface RepositoryGitRemoteDeleteResult {
  branch: string;
  remote: 'origin';
  expectedRemoteSha: string;
  beforeRemoteSha?: string;
  afterRemoteSha?: string;
  execution?: RepositoryGitExecution;
  deleted: boolean | null;
  outcome: 'deleted' | 'already_absent' | 'approval_required' | 'not_deleted' | 'remote_ref_changed' | 'unknown';
  reconciled: boolean;
  error?: { code: string; message: string };
}

export interface RepositoryGitCommitResult {
  repoId: string;
  checkoutId: string;
  before: RepositoryGitStatusSnapshot;
  stage?: RepositoryGitExecution;
  commit?: RepositoryGitExecution;
  after: RepositoryGitStatusSnapshot;
  committed: boolean;
  error?: { code: string; message: string };
}

export interface RepositoryGitCommitScope {
  source: 'explicit_paths' | 'staged_index';
  paths: string[];
}

export interface RepositoryGitFinishResult {
  repoId: string;
  checkoutId: string;
  featureBranch: string;
  targetBranch: string;
  before: RepositoryGitStatusSnapshot;
  steps: Array<{ name: string; execution: RepositoryGitExecution }>;
  after: RepositoryGitStatusSnapshot;
  completed: boolean;
  error?: { code: string; message: string };
}

function boundedOutputBytes(value: unknown): number {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : DEFAULT_GIT_OUTPUT_BYTES;
  if (!Number.isFinite(parsed)) return DEFAULT_GIT_OUTPUT_BYTES;
  return Math.max(1024, Math.min(Math.trunc(parsed), MAX_GIT_OUTPUT_BYTES));
}

function runGit(
  repository: RepositoryRecord,
  args: string[],
  maxOutputBytes = MAX_GIT_OUTPUT_BYTES,
): { ok: boolean; status: number; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-C', repository.canonicalRoot, ...args], {
    cwd: repository.canonicalRoot,
    encoding: 'utf-8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: Math.max(maxOutputBytes, 1024 * 1024),
  });
  const stdout = capProcessOutput(
    redactProcessOutput(typeof result.stdout === 'string' ? result.stdout : ''),
    maxOutputBytes,
  );
  const stderr = capProcessOutput(
    redactProcessOutput(
      [
        typeof result.stderr === 'string' ? result.stderr : '',
        result.error instanceof Error ? result.error.message : '',
      ]
        .filter(Boolean)
        .join('\n'),
    ),
    maxOutputBytes,
  );
  return { ok: result.status === 0 && !result.error, status: result.status ?? 1, stdout, stderr };
}

function gitText(repository: RepositoryRecord, args: string[]): string | null {
  const result = runGit(repository, args, 64 * 1024);
  return result.ok && result.stdout.trim() ? result.stdout.trim() : null;
}

function stashSelectorForOid(repository: RepositoryRecord, oid: string): string | null {
  const result = runGit(repository, ['stash', 'list', '--format=%H%x00%gd'], 64 * 1024);
  if (!result.ok) return null;
  for (const line of result.stdout.split(/\r?\n/)) {
    const [candidateOid, selector] = line.split('\0');
    if (candidateOid === oid && selector) return selector;
  }
  return null;
}

function assertSafeBranchName(raw: unknown): string {
  try {
    return validateBranchName(raw, { purpose: 'GIT_BRANCH' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('branch name is required')) throw new Error('GIT_BRANCH_REQUIRED: branch name is required');
    throw new Error(`GIT_BRANCH_INVALID: unsafe branch name: ${String(raw ?? '').trim()}`);
  }
}

function normalizeCommitMessage(raw: unknown): string {
  const message = String(raw ?? '').trim();
  if (!message) throw new Error('GIT_COMMIT_MESSAGE_REQUIRED: message is required');
  if (message.length > MAX_COMMIT_MESSAGE_LENGTH || message.includes('\0'))
    throw new Error('GIT_COMMIT_MESSAGE_INVALID: message is empty, too long, or contains a null byte');
  return message;
}

function normalizePaths(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('GIT_PATHS_INVALID: paths must be an array');
  if (input.length > MAX_PATHS) throw new Error(`GIT_PATHS_INVALID: at most ${MAX_PATHS} paths are allowed`);
  return [
    ...new Set(
      input
        .map((entry) =>
          String(entry ?? '')
            .trim()
            .replace(/\\/g, '/'),
        )
        .filter(Boolean),
    ),
  ].sort();
}

export function repositoryGitStagedPaths(repository: RepositoryRecord): string[] {
  const staged = runGit(repository, ['diff', '--cached', '--name-only', '-z'], 128 * 1024);
  if (!staged.ok) {
    throw new Error(
      `GIT_COMMIT_SCOPE_INSPECTION_FAILED: ${staged.stderr || 'Unable to inspect the staged Git index.'}`,
    );
  }
  return staged.stdout
    .split('\0')
    .map((path) => path.trim())
    .filter(Boolean)
    .sort();
}

/**
 * Commit scope has one repository authority. Explicit pathspecs narrow the
 * transaction; otherwise the exact staged Git index is the scope. Callers do
 * not need to restate the same staged paths merely to satisfy routing policy.
 */
export function resolveRepositoryGitCommitScope(
  repository: RepositoryRecord,
  input: { paths?: unknown },
): RepositoryGitCommitScope {
  const explicitPaths = normalizePaths(input.paths);
  if (explicitPaths.length > 0) return { source: 'explicit_paths', paths: explicitPaths };
  return { source: 'staged_index', paths: repositoryGitStagedPaths(repository) };
}

export function splitRepositoryGitStatus(porcelain: string): {
  staged: string[];
  unstaged: string[];
  untracked: string[];
} {
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  for (const line of porcelain.split(/\r?\n/)) {
    if (!line || line.startsWith('## ')) continue;
    const code = line.slice(0, 2);
    const path = line.slice(3).trim();
    if (code === '??') untracked.push(path);
    else {
      if (code[0] !== ' ' && code[0] !== '?') staged.push(path);
      if (code[1] !== ' ' && code[1] !== '?') unstaged.push(path);
    }
  }
  return { staged, unstaged, untracked };
}

/**
 * The porcelain v1 --branch header contains current branch and upstream.
 * Reuse it rather than launching git branch and git rev-parse @{u} again.
 * On an unexpected header fail back to Git itself; never invent identity.
 */
export function porcelainBranchIdentity(
  porcelain: string,
): { branch: string | null; upstream: string | null } | undefined {
  const header = porcelain.split(/\r?\n/, 1)[0];
  if (!header?.startsWith('## ')) return undefined;
  const value = header.slice(3);
  if (value === 'HEAD (no branch)' || value.startsWith('HEAD (detached ')) {
    return { branch: null, upstream: null };
  }
  for (const prefix of ['No commits yet on ', 'Initial commit on ']) {
    if (value.startsWith(prefix)) {
      const branch = value.slice(prefix.length);
      return branch && !/\s/.test(branch) ? { branch, upstream: null } : undefined;
    }
  }
  // Ref names cannot contain whitespace or '..'; the ahead/behind/gone
  // decoration is not part of either ref. Reject ambiguous headers.
  const token = value.split(' ', 1)[0] ?? '';
  if (!token || token.includes('"') || token.includes('(') || token.includes(')')) return undefined;
  const separator = token.indexOf('...');
  const branch = separator < 0 ? token : token.slice(0, separator);
  const upstream = separator < 0 ? null : token.slice(separator + 3);
  if (!branch || (separator >= 0 && !upstream)) return undefined;
  return { branch, upstream };
}

export function repositoryGitStatus(repository: RepositoryRecord): RepositoryGitStatusSnapshot {
  const observedAt = new Date().toISOString();
  const porcelain = runGit(repository, [
    'status',
    '--porcelain=v1',
    '--branch',
    '--untracked-files=all',
    '--',
    '.',
    ':(exclude).ai/harness/**',
  ]).stdout;
  const split = splitRepositoryGitStatus(porcelain);
  const identity = porcelainBranchIdentity(porcelain);
  return {
    repoId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
    observedAt,
    staleAgeMs: 0,
    sampleSource: 'live',
    branch: identity ? identity.branch : gitText(repository, ['branch', '--show-current']),
    head: gitText(repository, ['rev-parse', '--verify', 'HEAD']),
    upstream: identity
      ? identity.upstream
      : gitText(repository, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']),
    porcelain,
    // Git porcelain v1 with --branch uses the same short-status layout. Reuse
    // the authoritative status snapshot instead of spawning Git a second time.
    shortStatus: porcelain,
    ...split,
    clean: split.staged.length === 0 && split.unstaged.length === 0 && split.untracked.length === 0,
  };
}

function repositoryGitDiffWithIdentity(
  repository: RepositoryRecord,
  input: { staged?: unknown; paths?: unknown; maxBytes?: unknown },
  identity?: Pick<RepositoryGitStatusSnapshot, 'branch' | 'head'>,
): RepositoryGitDiffResult {
  const maxBytes = boundedOutputBytes(input.maxBytes);
  const staged = input.staged === true;
  const paths = normalizePaths(input.paths);
  const argsPrefix = ['diff', ...(staged ? ['--cached'] : [])];
  const separator = paths.length > 0 ? ['--', ...paths] : [];
  const nameOnly = runGit(repository, [...argsPrefix, '--name-only', ...separator], maxBytes)
    .stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const stat = runGit(repository, [...argsPrefix, '--stat', ...separator], maxBytes).stdout;
  const patch = runGit(repository, [...argsPrefix, ...separator], maxBytes).stdout;
  return {
    repoId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
    branch: identity ? identity.branch : gitText(repository, ['branch', '--show-current']),
    head: identity ? identity.head : gitText(repository, ['rev-parse', '--verify', 'HEAD']),
    staged,
    paths,
    nameOnly,
    stat,
    patch,
    truncated: patch.length >= maxBytes,
  };
}

export function repositoryGitDiff(
  repository: RepositoryRecord,
  input: { staged?: unknown; paths?: unknown; maxBytes?: unknown } = {},
): RepositoryGitDiffResult {
  return repositoryGitDiffWithIdentity(repository, input);
}

/**
 * One Git-index/worktree candidate view for Work inspection and check selection.
 * Untracked paths are explicit evidence; Git cannot provide their patch before add.
 * Keep both index slices visible while bounding the aggregate patch size.
 */
export function repositoryGitWorkspaceChanges(
  repository: RepositoryRecord,
  maxBytes = 64 * 1024,
  options: { detail?: 'summary' | 'detail' } = {},
): {
  status: RepositoryGitStatusSnapshot;
  staged: RepositoryGitDiffResult;
  unstaged: RepositoryGitDiffResult;
  changedPaths: string[];
  diff: { nameOnly: string[]; stat: string; patch: string; truncated: boolean; omitted?: boolean };
} {
  const status = repositoryGitStatus(repository);
  const sliceBytes = Math.max(1024, Math.floor(boundedOutputBytes(maxBytes) / 2));
  // Summary needs changed paths, not six synchronous Git diff invocations.
  // The status snapshot is already the authority for these path categories.
  const statusOnlySlice = (staged: boolean): RepositoryGitDiffResult => ({
    repoId: status.repoId,
    checkoutId: status.checkoutId,
    branch: status.branch,
    head: status.head,
    staged,
    paths: [],
    nameOnly: staged ? status.staged : status.unstaged,
    stat: '',
    patch: '',
    truncated: false,
  });
  const detailed = options.detail !== 'summary';
  // A detailed snapshot reuses the same branch and HEAD. Without this, both
  // staged and unstaged diffs each repeat two synchronous Git subprocesses.
  const staged = detailed
    ? repositoryGitDiffWithIdentity(repository, { staged: true, maxBytes: sliceBytes }, status)
    : statusOnlySlice(true);
  const unstaged = detailed
    ? repositoryGitDiffWithIdentity(repository, { maxBytes: sliceBytes }, status)
    : statusOnlySlice(false);
  const changedPaths = [...new Set([...staged.nameOnly, ...unstaged.nameOnly, ...status.untracked])].sort();
  return {
    status,
    staged,
    unstaged,
    changedPaths,
    diff: {
      nameOnly: changedPaths,
      stat: [staged.stat, unstaged.stat].filter(Boolean).join('\n'),
      patch: [staged.patch, unstaged.patch].filter(Boolean).join('\n'),
      truncated: staged.truncated || unstaged.truncated,
      ...(detailed ? {} : { omitted: true }),
    },
  };
}

export function repositoryGitCreateBranch(
  controllerHome: string,
  repository: RepositoryRecord,
  input: { branch: unknown; startPoint?: unknown; switchTo?: unknown },
): { branch: string; execution: RepositoryGitExecution } {
  const branch = assertSafeBranchName(input.branch);
  const startPoint =
    typeof input.startPoint === 'string' && input.startPoint.trim() ? input.startPoint.trim() : undefined;
  const args = [
    input.switchTo === false ? 'branch' : 'switch',
    ...(input.switchTo === false ? [] : ['-c']),
    branch,
    ...(startPoint ? [startPoint] : []),
  ];
  const execution = withRepositoryBranchCreation(
    controllerHome,
    repository,
    branch,
    'repository-git-create-branch:' + branch,
    () => executeRepositoryGitCommand(controllerHome, repository, { args, authorization: 'explicit_user_request' }),
  );
  return { branch, execution };
}

export function repositoryGitSwitchBranch(
  controllerHome: string,
  repository: RepositoryRecord,
  input: { branch: unknown },
): { branch: string; execution: RepositoryGitExecution } {
  const branch = assertSafeBranchName(input.branch);
  if (
    isForgeSourceRemote(repository.canonicalRemote ?? repository.remoteUrl) &&
    branch !== (repository.defaultBranch?.trim() || 'main')
  ) {
    throw new Error('SOURCE_BRANCH_POLICY_MAIN_ONLY: Forge source checkouts may only switch to protected main.');
  }
  return {
    branch,
    execution: executeRepositoryGitCommand(controllerHome, repository, {
      args: ['switch', branch],
      authorization: 'explicit_user_request',
    }),
  };
}

export function repositoryGitMergeBranch(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    branch: unknown;
    noFf?: unknown;
    abortOnFailure?: unknown;
    authorizationDecision?: AuthorizationDecision;
    sessionId?: string;
    principalId?: string;
    goalId?: string;
  },
): {
  branch: string;
  before: RepositoryGitStatusSnapshot;
  execution: RepositoryGitExecution;
  abort?: RepositoryGitExecution;
  after: RepositoryGitStatusSnapshot;
} {
  const branch = assertSafeBranchName(input.branch);
  const before = repositoryGitStatus(repository);
  if (isForgeSourceRemote(repository.canonicalRemote ?? repository.remoteUrl)) {
    const main = repository.defaultBranch?.trim() || 'main';
    if (before.branch !== main || branch === main || input.noFf === true || !before.clean) {
      throw new Error(
        'SOURCE_BRANCH_POLICY_MAIN_ONLY: legacy branch integration is allowed only as a clean fast-forward into protected main.',
      );
    }
  }
  const args = ['merge', ...(input.noFf === true ? ['--no-ff'] : ['--ff-only']), branch];
  const execution = executeRepositoryGitCommand(controllerHome, repository, {
    args,
    authorization: 'explicit_user_request',
    ...input,
  });
  let abort: RepositoryGitExecution | undefined;
  if ((execution.status !== 'executed' || execution.ok !== true) && input.abortOnFailure === true) {
    const mergeHead = runGit(repository, ['rev-parse', '--verify', 'MERGE_HEAD'], 64 * 1024);
    if (mergeHead.ok) {
      abort = executeRepositoryGitCommand(controllerHome, repository, {
        args: ['merge', '--abort'],
        authorization: 'explicit_user_request',
        ...input,
      });
    }
  }
  return { branch, before, execution, ...(abort ? { abort } : {}), after: repositoryGitStatus(repository) };
}

export function repositoryGitRebaseOnto(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    onto: string;
    upstream: string;
    abortOnFailure?: unknown;
    authorizationDecision?: AuthorizationDecision;
    sessionId?: string;
    principalId?: string;
    goalId?: string;
  },
): {
  before: RepositoryGitStatusSnapshot;
  execution: RepositoryGitExecution;
  abort?: RepositoryGitExecution;
  after: RepositoryGitStatusSnapshot;
  rebased: boolean;
  restored: boolean;
} {
  const before = repositoryGitStatus(repository);
  if (!before.clean)
    throw new Error('GIT_REBASE_WORKTREE_NOT_CLEAN: target advancement rebase requires a clean checkout');
  const onto = gitText(repository, ['rev-parse', '--verify', `${input.onto}^{commit}`]);
  const upstream = gitText(repository, ['rev-parse', '--verify', `${input.upstream}^{commit}`]);
  if (!onto || !upstream) throw new Error('GIT_REBASE_REVISION_INVALID: onto and upstream must resolve to commits');
  const execution = executeRepositoryGitCommand(controllerHome, repository, {
    args: ['rebase', '--onto', onto, upstream],
    authorization: 'explicit_user_request',
    ...input,
  });
  let abort: RepositoryGitExecution | undefined;
  if ((execution.status !== 'executed' || execution.ok !== true) && input.abortOnFailure === true) {
    abort = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['rebase', '--abort'],
      authorization: 'explicit_user_request',
      ...input,
    });
  }
  const after = repositoryGitStatus(repository);
  const rebased = execution.status === 'executed' && execution.ok === true && after.clean;
  const restored = after.clean && after.head === before.head && after.branch === before.branch;
  return { before, execution, ...(abort ? { abort } : {}), after, rebased, restored };
}

function normalizeExpectedRemoteSha(raw: unknown): string {
  const sha = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(sha))
    throw new Error('GIT_REMOTE_BRANCH_EXPECTED_SHA_REQUIRED: expected_remote_sha must be an exact 40-hex commit SHA');
  return sha;
}

function observeOriginBranch(
  repository: RepositoryRecord,
  branch: string,
): { ok: boolean; sha?: string; message?: string } {
  const ref = branchRef(branch, { purpose: 'GIT_REMOTE_BRANCH_DELETE' });
  const observed = runGit(repository, ['ls-remote', '--heads', 'origin', ref], 64 * 1024);
  if (!observed.ok) return { ok: false, message: observed.stderr || 'git ls-remote failed' };
  const rows = observed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (rows.length === 0) return { ok: true };
  const exact = rows.filter((line) => line.split(/\s+/)[1] === ref);
  if (exact.length !== 1)
    return { ok: false, message: `expected exactly one ${ref} observation, found ${exact.length}` };
  const sha = exact[0]!.split(/\s+/)[0]?.toLowerCase();
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) return { ok: false, message: `invalid remote SHA for ${ref}` };
  return { ok: true, sha };
}

function repositoryGitDeleteRemoteBranch(
  controllerHome: string,
  repository: RepositoryRecord,
  branch: string,
  input: {
    expectedRemoteSha?: unknown;
    approvalRequestId?: string;
    authorizationDecision?: AuthorizationDecision;
    sessionId?: string;
    principalId?: string;
    goalId?: string;
  },
): RepositoryGitRemoteDeleteResult {
  if (isProtectedRemoteBranchDeletionTarget(branch, repository.defaultBranch)) {
    throw new Error(`GIT_REMOTE_BRANCH_PROTECTED: remote branch is not eligible for typed deletion: ${branch}`);
  }
  const expectedRemoteSha = normalizeExpectedRemoteSha(input.expectedRemoteSha);
  const before = observeOriginBranch(repository, branch);
  if (!before.ok) throw new Error(`GIT_REMOTE_BRANCH_OBSERVATION_FAILED: ${before.message ?? branch}`);
  if (!before.sha)
    return { branch, remote: 'origin', expectedRemoteSha, deleted: true, outcome: 'already_absent', reconciled: true };
  if (before.sha !== expectedRemoteSha)
    throw new Error(`GIT_REMOTE_BRANCH_SHA_MISMATCH: expected ${expectedRemoteSha}, observed ${before.sha}`);

  const ref = branchRef(branch, { purpose: 'GIT_REMOTE_BRANCH_DELETE' });
  const execution = executeRepositoryGitCommand(controllerHome, repository, {
    args: ['push', '--porcelain', `--force-with-lease=${ref}:${expectedRemoteSha}`, 'origin', `:${ref}`],
    authorization: 'explicit_user_request',
    ...input,
  });
  const after = observeOriginBranch(repository, branch);
  if (execution.status === 'approval_required') {
    return {
      branch,
      remote: 'origin',
      expectedRemoteSha,
      beforeRemoteSha: before.sha,
      afterRemoteSha: after.ok ? after.sha : undefined,
      execution,
      deleted: false,
      outcome: 'approval_required',
      reconciled: after.ok,
      error: {
        code: 'GIT_REMOTE_BRANCH_APPROVAL_REQUIRED',
        message: 'Resolve the returned approvalRequestId and retry this exact typed deletion.',
      },
    };
  }
  if (!after.ok) {
    return {
      branch,
      remote: 'origin',
      expectedRemoteSha,
      beforeRemoteSha: before.sha,
      execution,
      deleted: null,
      outcome: 'unknown',
      reconciled: false,
      error: { code: 'GIT_REMOTE_BRANCH_POSTCONDITION_UNKNOWN', message: after.message ?? 'remote readback failed' },
    };
  }
  if (!after.sha) {
    return {
      branch,
      remote: 'origin',
      expectedRemoteSha,
      beforeRemoteSha: before.sha,
      execution,
      deleted: true,
      outcome: 'deleted',
      reconciled: true,
    };
  }
  if (after.sha !== expectedRemoteSha) {
    return {
      branch,
      remote: 'origin',
      expectedRemoteSha,
      beforeRemoteSha: before.sha,
      afterRemoteSha: after.sha,
      execution,
      deleted: false,
      outcome: 'remote_ref_changed',
      reconciled: true,
      error: {
        code: 'GIT_REMOTE_BRANCH_CHANGED',
        message: 'Remote branch moved to a different SHA during deletion reconciliation.',
      },
    };
  }
  return {
    branch,
    remote: 'origin',
    expectedRemoteSha,
    beforeRemoteSha: before.sha,
    afterRemoteSha: after.sha,
    execution,
    deleted: false,
    outcome: 'not_deleted',
    reconciled: true,
    error: {
      code: 'GIT_REMOTE_BRANCH_DELETE_FAILED',
      message: execution.stderr || 'Remote branch remains at the expected SHA.',
    },
  };
}

export function repositoryGitDeleteBranch(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    branch: unknown;
    force?: unknown;
    remote?: unknown;
    expectedRemoteSha?: unknown;
    approvalRequestId?: string;
    authorizationDecision?: AuthorizationDecision;
    sessionId?: string;
    principalId?: string;
    goalId?: string;
  },
): { branch: string; execution: RepositoryGitExecution } | RepositoryGitRemoteDeleteResult {
  const branch = assertSafeBranchName(input.branch);
  if (input.remote === true) {
    if (input.force === true)
      throw new Error('GIT_REMOTE_BRANCH_FORCE_INVALID: remote deletion uses exact expected_remote_sha CAS, not force');
    return repositoryGitDeleteRemoteBranch(controllerHome, repository, branch, input);
  }
  const current = repositoryGitStatus(repository).branch;
  if (current === branch)
    throw new Error(`GIT_DELETE_CURRENT_BRANCH_DENIED: cannot delete the checked-out branch: ${branch}`);
  return {
    branch,
    execution: executeRepositoryGitCommand(controllerHome, repository, {
      args: ['branch', input.force === true ? '-D' : '-d', branch],
      authorization: 'explicit_user_request',
      ...input,
    }),
  };
}

export function repositoryGitCommit(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    message: unknown;
    paths?: unknown;
    allowEmpty?: unknown;
    authorizationDecision?: AuthorizationDecision;
    sessionId?: string;
    principalId?: string;
    goalId?: string;
  },
): RepositoryGitCommitResult {
  const before = repositoryGitStatus(repository);
  const message = normalizeCommitMessage(input.message);
  const scope = resolveRepositoryGitCommitScope(repository, { paths: input.paths });
  const paths = scope.source === 'explicit_paths' ? scope.paths : [];
  let stage: RepositoryGitExecution | undefined;
  let explicitIndexSnapshot: { path: string; existed: boolean; contents?: Buffer } | undefined;
  const restoreExplicitIndex = (): { ok: boolean; message?: string } => {
    if (!explicitIndexSnapshot) return { ok: true };
    // Never overwrite .git/index with a pre-HEAD-move binary snapshot if another
    // writer advanced HEAD concurrently; reset only our requested paths against
    // the new HEAD so the concurrent commit and index remain intact (#725).
    const currentHead = gitText(repository, ['rev-parse', '--verify', 'HEAD']);
    if (before.head && currentHead && currentHead !== before.head) {
      const reset =
        paths.length > 0
          ? runGit(repository, ['reset', '-q', 'HEAD', '--', ...paths], 64 * 1024)
          : { ok: true, stderr: '' };
      return reset.ok
        ? { ok: true }
        : { ok: false, message: reset.stderr || 'git reset HEAD -- paths failed after concurrent HEAD advance' };
    }
    const restorePath = `${explicitIndexSnapshot.path}.forge-restore-${randomUUID()}`;
    try {
      if (!explicitIndexSnapshot.existed) {
        rmSync(explicitIndexSnapshot.path, { force: true });
        return { ok: true };
      }
      if (!explicitIndexSnapshot.contents) return { ok: false, message: 'pre-stage index contents are unavailable' };
      writeFileSync(restorePath, explicitIndexSnapshot.contents, { flag: 'wx' });
      renameSync(restorePath, explicitIndexSnapshot.path);
      return { ok: true };
    } catch (error) {
      rmSync(restorePath, { force: true });
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  };
  const failedAfterExplicitStage = (
    code: string,
    message: string,
    commit?: RepositoryGitExecution,
  ): RepositoryGitCommitResult => {
    const restored = restoreExplicitIndex();
    return {
      repoId: repository.repoId,
      checkoutId: repository.activeCheckoutId,
      before,
      ...(stage ? { stage } : {}),
      ...(commit ? { commit } : {}),
      after: repositoryGitStatus(repository),
      committed: false,
      error: restored.ok
        ? { code, message }
        : {
            code: `${code}_INDEX_RESTORE_FAILED`,
            message: `${message}; failed to restore the exact pre-stage index: ${restored.message}`,
          },
    };
  };
  if (scope.source === 'explicit_paths') {
    const rawIndexPath = gitText(repository, ['rev-parse', '--git-path', 'index']);
    if (!rawIndexPath) {
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        before,
        after: repositoryGitStatus(repository),
        committed: false,
        error: {
          code: 'GIT_INDEX_SNAPSHOT_FAILED',
          message: 'Unable to resolve the Git index path before an explicit-path commit.',
        },
      };
    }
    const indexPath = isAbsolute(rawIndexPath) ? rawIndexPath : resolve(repository.canonicalRoot, rawIndexPath);
    try {
      const existed = existsSync(indexPath);
      explicitIndexSnapshot = {
        path: indexPath,
        existed,
        ...(existed ? { contents: readFileSync(indexPath) } : {}),
      };
    } catch (error) {
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        before,
        after: repositoryGitStatus(repository),
        committed: false,
        error: { code: 'GIT_INDEX_SNAPSHOT_FAILED', message: error instanceof Error ? error.message : String(error) },
      };
    }
    stage = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['add', '--all', '--', ...paths],
      authorization: 'explicit_user_request',
      ...input,
    });
    if (stage.status !== 'executed' || stage.ok !== true) {
      return failedAfterExplicitStage('GIT_STAGE_FAILED', stage.stderr || 'git add failed');
    }
  }
  const diffCheck = runGit(repository, ['diff', '--cached', '--quiet'], 64 * 1024);
  if (diffCheck.status === 0 && input.allowEmpty !== true) {
    return failedAfterExplicitStage(
      'GIT_NOTHING_STAGED',
      'No staged changes to commit. Pass paths to stage, or allow_empty=true for an empty commit.',
    );
  }
  const mergeInProgress = runGit(repository, ['rev-parse', '--verify', 'MERGE_HEAD'], 64 * 1024).ok;
  if (mergeInProgress) {
    const unresolved = runGit(repository, ['diff', '--name-only', '--diff-filter=U', '-z'], 128 * 1024);
    const unresolvedPaths = unresolved.stdout
      .split('\0')
      .map((path) => path.trim())
      .filter(Boolean);
    if (!unresolved.ok || unresolvedPaths.length > 0) {
      return failedAfterExplicitStage(
        'GIT_MERGE_UNRESOLVED',
        unresolvedPaths.length > 0
          ? `Merge still has unresolved path(s): ${unresolvedPaths.join(', ')}`
          : unresolved.stderr || 'Unable to inspect unresolved merge paths.',
      );
    }
    if (paths.length > 0) {
      const stagedNames = runGit(repository, ['diff', '--cached', '--name-only', '-z'], 128 * 1024);
      if (!stagedNames.ok) {
        return failedAfterExplicitStage(
          'GIT_MERGE_STAGED_SCOPE_INSPECTION_FAILED',
          stagedNames.stderr || 'Unable to inspect the merge index.',
        );
      }
      const allowed = new Set(paths);
      const stagedPaths = stagedNames.stdout
        .split('\0')
        .map((path) => path.trim())
        .filter(Boolean);
      const outsideScope = stagedPaths.filter((path) => !allowed.has(path));
      if (outsideScope.length > 0) {
        return failedAfterExplicitStage(
          'GIT_MERGE_STAGED_SCOPE_MISMATCH',
          `Resolved merge index contains staged path(s) outside the requested commit scope: ${outsideScope.join(', ')}`,
        );
      }
    }
  }
  const commitArgs = [
    'commit',
    '-m',
    message,
    ...(input.allowEmpty === true ? ['--allow-empty'] : []),
    ...(!mergeInProgress && paths.length > 0 ? ['--only', '--', ...paths] : []),
  ];
  const commit = executeRepositoryGitCommand(controllerHome, repository, {
    args: commitArgs,
    authorization: 'explicit_user_request',
    ...input,
  });
  const ok = commit.status === 'executed' && commit.ok === true;
  if (!ok) return failedAfterExplicitStage('GIT_COMMIT_FAILED', commit.stderr || 'git commit failed', commit);
  return {
    repoId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
    before,
    ...(stage ? { stage } : {}),
    commit,
    after: repositoryGitStatus(repository),
    committed: true,
  };
}

export function repositoryGitFinishWorkflow(
  controllerHome: string,
  repository: RepositoryRecord,
  input: {
    targetBranch?: unknown;
    featureBranch?: unknown;
    deleteBranch?: unknown;
    noFf?: unknown;
    preserveDirtyTargetPaths?: unknown;
    authorizationDecision?: AuthorizationDecision;
    sessionId?: string;
    principalId?: string;
    goalId?: string;
  },
): RepositoryGitFinishResult {
  const before = repositoryGitStatus(repository);
  const featureBranch = assertSafeBranchName(input.featureBranch ?? before.branch);
  const targetBranch = assertSafeBranchName(input.targetBranch ?? repository.defaultBranch ?? 'main');
  if (isForgeSourceRemote(repository.canonicalRemote ?? repository.remoteUrl)) {
    const main = repository.defaultBranch?.trim() || 'main';
    if (targetBranch !== main || featureBranch === main || input.noFf === true || !before.clean) {
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps: [],
        after: before,
        completed: false,
        error: {
          code: 'SOURCE_BRANCH_POLICY_MAIN_ONLY',
          message:
            'Legacy branches may be retired only by a clean fast-forward into protected main; dirty source is preserved.',
        },
      };
    }
  }
  const steps: RepositoryGitFinishResult['steps'] = [];
  const alreadyOnTarget = before.branch === targetBranch;
  const requestedPreservedDirtyPaths = normalizePaths(input.preserveDirtyTargetPaths);
  const currentDirtyPaths = [...new Set([...before.staged, ...before.unstaged, ...before.untracked])].sort();
  const preserveDirtyTargetInPlace = alreadyOnTarget && requestedPreservedDirtyPaths.length > 0;
  let equivalentOverlappingDirtyPaths: string[] = [];
  if (preserveDirtyTargetInPlace) {
    const requested = new Set(requestedPreservedDirtyPaths);
    if (requested.size !== currentDirtyPaths.length || currentDirtyPaths.some((path) => !requested.has(path))) {
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: before,
        completed: false,
        error: {
          code: 'GIT_DIRTY_TARGET_OWNERSHIP_MISMATCH',
          message:
            'The exact current dirty target paths no longer match the explicitly preserved set; retry source inspection before integration.',
        },
      };
    }
    const candidateDiff = runGit(repository, ['diff', '--name-only', `${targetBranch}..${featureBranch}`], 128 * 1024);
    if (!candidateDiff.ok) {
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: before,
        completed: false,
        error: {
          code: 'GIT_DIRTY_TARGET_PREFLIGHT_FAILED',
          message: candidateDiff.stderr || 'Unable to inspect candidate paths before dirty-target integration.',
        },
      };
    }
    const candidatePaths = new Set(
      candidateDiff.stdout
        .split(/\r?\n/)
        .map((path) => path.trim())
        .filter(Boolean),
    );
    const overlapping = currentDirtyPaths.filter((path) => candidatePaths.has(path));
    if (overlapping.length > 0) {
      const staged = new Set(before.staged);
      const unstaged = new Set(before.unstaged);
      const untracked = new Set(before.untracked);
      const equivalent = overlapping.every((path) => {
        if (untracked.has(path) || (!staged.has(path) && !unstaged.has(path))) return false;
        if (
          staged.has(path) &&
          !runGit(repository, ['diff', '--cached', '--quiet', featureBranch, '--', path], 8 * 1024).ok
        )
          return false;
        if (unstaged.has(path) && !runGit(repository, ['diff', '--quiet', featureBranch, '--', path], 8 * 1024).ok)
          return false;
        return true;
      });
      if (!equivalent) {
        return {
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          featureBranch,
          targetBranch,
          before,
          steps,
          after: before,
          completed: false,
          error: {
            code: 'GIT_DIRTY_TARGET_PATH_CONFLICT',
            message: `Preserved dirty target path(s) overlap the integration candidate: ${overlapping.join(', ')}`,
          },
        };
      }
      equivalentOverlappingDirtyPaths = overlapping;
    }
  }
  if (!before.clean && !alreadyOnTarget) {
    return {
      repoId: repository.repoId,
      checkoutId: repository.activeCheckoutId,
      featureBranch,
      targetBranch,
      before,
      steps,
      after: before,
      completed: false,
      error: {
        code: 'GIT_WORKTREE_NOT_CLEAN',
        message: 'Commit or revert changes before switching branches to finish a workflow.',
      },
    };
  }
  if (featureBranch === targetBranch) {
    return {
      repoId: repository.repoId,
      checkoutId: repository.activeCheckoutId,
      featureBranch,
      targetBranch,
      before,
      steps,
      after: before,
      completed: false,
      error: {
        code: 'GIT_ALREADY_ON_TARGET',
        message: 'Current/feature branch equals target branch; nothing to merge or delete.',
      },
    };
  }
  if (!alreadyOnTarget) {
    const switchTarget = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['switch', targetBranch],
      authorization: 'explicit_user_request',
      ...input,
    });
    steps.push({ name: 'switch_target', execution: switchTarget });
    if (switchTarget.status !== 'executed' || switchTarget.ok !== true)
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: { code: 'GIT_SWITCH_TARGET_FAILED', message: switchTarget.stderr || 'git switch failed' },
      };
  }
  const protectTrackedChanges =
    alreadyOnTarget && !preserveDirtyTargetInPlace && (before.staged.length > 0 || before.unstaged.length > 0);
  const finishAuthorization = 'explicit_user_request' as const;
  let equivalentOverlapStashRef: string | null = null;
  if (equivalentOverlappingDirtyPaths.length > 0) {
    const stash = executeRepositoryGitCommand(controllerHome, repository, {
      args: [
        'stash',
        'push',
        '-m',
        `forge-finish-equivalent:${featureBranch}`,
        '--',
        ...equivalentOverlappingDirtyPaths,
      ],
      authorization: finishAuthorization,
      ...input,
    });
    steps.push({ name: 'stash_equivalent_target_overlap', execution: stash });
    if (stash.status !== 'executed' || stash.ok !== true) {
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: {
          code: 'GIT_EQUIVALENT_TARGET_STASH_FAILED',
          message: stash.stderr || 'Unable to preserve candidate-equivalent dirty target paths before integration.',
        },
      };
    }
    equivalentOverlapStashRef = gitText(repository, ['rev-parse', 'refs/stash']);
    if (!equivalentOverlapStashRef) {
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: {
          code: 'GIT_EQUIVALENT_TARGET_STASH_REFERENCE_MISSING',
          message:
            'Candidate-equivalent target paths were stashed but the recovery stash reference could not be resolved.',
        },
      };
    }
  }
  const restoreEquivalentOverlap = (name: string): RepositoryGitExecution | undefined => {
    if (!equivalentOverlapStashRef) return undefined;
    const execution = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['stash', 'apply', '--index', equivalentOverlapStashRef],
      authorization: finishAuthorization,
      ...input,
    });
    steps.push({ name, execution });
    return execution;
  };
  const dropEquivalentOverlapStash = (): void => {
    if (!equivalentOverlapStashRef) return;
    const selector = stashSelectorForOid(repository, equivalentOverlapStashRef) ?? equivalentOverlapStashRef;
    const execution = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['stash', 'drop', selector],
      authorization: finishAuthorization,
      ...input,
    });
    steps.push({ name: 'drop_equivalent_target_stash', execution });
  };
  let stashRef: string | null = null;
  if (protectTrackedChanges) {
    const stash = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['stash', 'push', '-m', `forge-finish:${featureBranch}`],
      authorization: finishAuthorization,
      ...input,
    });
    steps.push({ name: 'stash_target_changes', execution: stash });
    if (stash.status !== 'executed' || stash.ok !== true)
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: { code: 'GIT_STASH_LOCAL_CHANGES_FAILED', message: stash.stderr || 'git stash push failed' },
      };
    stashRef = gitText(repository, ['rev-parse', 'refs/stash']);
    if (!stashRef)
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: {
          code: 'GIT_STASH_REFERENCE_MISSING',
          message: 'Tracked changes were stashed but the stash reference could not be resolved.',
        },
      };
    const workingTreeMerge = runGit(repository, ['merge-tree', '--write-tree', featureBranch, stashRef], 128 * 1024);
    const indexTreeMerge = runGit(
      repository,
      ['merge-tree', '--write-tree', featureBranch, `${stashRef}^2`],
      128 * 1024,
    );
    if (!workingTreeMerge.ok || !indexTreeMerge.ok) {
      const restore = executeRepositoryGitCommand(controllerHome, repository, {
        args: ['stash', 'apply', '--index', stashRef],
        authorization: finishAuthorization,
        ...input,
      });
      steps.push({ name: 'restore_target_changes_after_preflight_conflict', execution: restore });
      if (restore.status !== 'executed' || restore.ok !== true)
        return {
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          featureBranch,
          targetBranch,
          before,
          steps,
          after: repositoryGitStatus(repository),
          completed: false,
          error: {
            code: 'GIT_LOCAL_CHANGES_RESTORE_FAILED',
            message:
              restore.stderr ||
              'Tracked target changes could not be restored after integration preflight; recovery stash was retained.',
          },
        };
      const drop = executeRepositoryGitCommand(controllerHome, repository, {
        args: ['stash', 'drop', stashRef],
        authorization: finishAuthorization,
        ...input,
      });
      steps.push({ name: 'drop_target_stash', execution: drop });
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: {
          code: 'GIT_LOCAL_CHANGES_REAPPLY_CONFLICT',
          message:
            workingTreeMerge.stderr ||
            indexTreeMerge.stderr ||
            'Tracked target changes conflict with the feature branch; target branch was left unchanged and local changes were restored.',
        },
      };
    }
  }
  const applyTrackedStash = (name: string): RepositoryGitExecution | undefined => {
    if (!stashRef) return undefined;
    const execution = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['stash', 'apply', '--index', stashRef],
      authorization: finishAuthorization,
      ...input,
    });
    steps.push({ name, execution });
    return execution;
  };
  const dropTrackedStash = (): void => {
    if (!stashRef) return;
    const selector = stashSelectorForOid(repository, stashRef) ?? stashRef;
    const execution = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['stash', 'drop', selector],
      authorization: finishAuthorization,
      ...input,
    });
    steps.push({ name: 'drop_target_stash', execution });
  };
  const merge = executeRepositoryGitCommand(controllerHome, repository, {
    args: ['merge', ...(input.noFf === true ? ['--no-ff'] : ['--ff-only']), featureBranch],
    authorization: finishAuthorization,
    ...input,
  });
  steps.push({ name: 'merge_feature', execution: merge });
  if (merge.status !== 'executed' || merge.ok !== true) {
    const restoreEquivalent = restoreEquivalentOverlap('restore_equivalent_target_overlap_after_merge_failure');
    if (restoreEquivalent && (restoreEquivalent.status !== 'executed' || restoreEquivalent.ok !== true))
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: {
          code: 'GIT_EQUIVALENT_TARGET_RESTORE_FAILED',
          message:
            restoreEquivalent.stderr ||
            'Candidate-equivalent target paths could not be restored after merge failure; recovery stash was retained.',
        },
      };
    dropEquivalentOverlapStash();
    const restore = applyTrackedStash('restore_target_changes_after_merge_failure');
    if (restore && (restore.status !== 'executed' || restore.ok !== true))
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: {
          code: 'GIT_LOCAL_CHANGES_RESTORE_FAILED',
          message: restore.stderr || 'git stash apply failed while restoring the pre-merge target state',
        },
      };
    dropTrackedStash();
    return {
      repoId: repository.repoId,
      checkoutId: repository.activeCheckoutId,
      featureBranch,
      targetBranch,
      before,
      steps,
      after: repositoryGitStatus(repository),
      completed: false,
      error: { code: 'GIT_MERGE_FAILED', message: merge.stderr || 'git merge failed' },
    };
  }
  if (equivalentOverlappingDirtyPaths.length > 0) {
    const afterMerge = repositoryGitStatus(repository);
    const remainingDirty = new Set([...afterMerge.staged, ...afterMerge.unstaged, ...afterMerge.untracked]);
    const contentMatchesCandidate = runGit(
      repository,
      ['diff', '--quiet', featureBranch, '--', ...equivalentOverlappingDirtyPaths],
      32 * 1024,
    ).ok;
    if (!contentMatchesCandidate || equivalentOverlappingDirtyPaths.some((path) => remainingDirty.has(path))) {
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: afterMerge,
        completed: false,
        error: {
          code: 'GIT_EQUIVALENT_TARGET_POSTCONDITION_FAILED',
          message:
            'Integrated target did not retain the exact candidate content for a reconciled dirty overlap; recovery stash was retained.',
        },
      };
    }
    dropEquivalentOverlapStash();
  }
  const reapply = applyTrackedStash('reapply_target_changes');
  if (reapply && (reapply.status !== 'executed' || reapply.ok !== true))
    return {
      repoId: repository.repoId,
      checkoutId: repository.activeCheckoutId,
      featureBranch,
      targetBranch,
      before,
      steps,
      after: repositoryGitStatus(repository),
      completed: false,
      error: {
        code: 'GIT_LOCAL_CHANGES_RESTORE_FAILED',
        message:
          reapply.stderr ||
          'Tracked target changes passed merge-tree preflight but could not be reapplied after merge; recovery stash was retained.',
      },
    };
  dropTrackedStash();
  if (input.deleteBranch !== false) {
    const del = executeRepositoryGitCommand(controllerHome, repository, {
      args: ['branch', '-d', featureBranch],
      authorization: 'explicit_user_request',
      ...input,
    });
    steps.push({ name: 'delete_feature_branch', execution: del });
    if (del.status !== 'executed' || del.ok !== true)
      return {
        repoId: repository.repoId,
        checkoutId: repository.activeCheckoutId,
        featureBranch,
        targetBranch,
        before,
        steps,
        after: repositoryGitStatus(repository),
        completed: false,
        error: { code: 'GIT_DELETE_FEATURE_FAILED', message: del.stderr || 'git branch -d failed' },
      };
  }
  return {
    repoId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
    featureBranch,
    targetBranch,
    before,
    steps,
    after: repositoryGitStatus(repository),
    completed: true,
  };
}
