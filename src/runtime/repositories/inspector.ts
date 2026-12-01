import { createHash } from 'crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { lstat, readFile } from 'fs/promises';
import { delimiter, join, resolve } from 'path';
import { runProcess } from '../../effects/process-runner';
import { runBoundedChild } from '../shared/bounded-child-supervisor';
import { redactSensitiveText } from '../evidence/sensitive-output';
import { globMatches, resolveMcpPath } from '../safe-tooling/path-policy';
import type { ToolPolicy } from '../control-plane/tool-policy';
import {
  collectSessionIdentity,
  getOrCreateSessionCache,
  invalidateSessionCachesForRepository,
  type RepositorySessionCache,
  type SessionIdentity,
} from './session-cache';

// Status/readiness storms call gitSnapshot repeatedly; 1s still re-ran 4 git
// processes per second per repo. 3s is short enough for interactive UX.
const GIT_SNAPSHOT_CACHE_TTL_MS = 3_000;

export interface GitSnapshotPerformanceSnapshot {
  cacheHits: number;
  refreshes: number;
  subprocesses: number;
}

interface GitSnapshotResult {
  branch: string | null;
  head: string | null;
  status: string;
  diffStat: string;
  dirty: boolean;
}

const GIT_SNAPSHOT_CACHE_MAX_ENTRIES = 128;
const gitSnapshotCache = new Map<string, { createdAt: number; value: GitSnapshotResult }>();
const gitSnapshotInFlight = new Map<string, Promise<GitSnapshotResult>>();
const gitSnapshotInvalidationEpoch = new Map<string, number>();

export interface CachedGitIdentity {
  sampledAt: number;
  head: string | null;
  branch: string | null;
  /** Dirty state comes from the same porcelain-v2 sample as branch/HEAD. */
  dirty: boolean;
  workingTreeFingerprint?: string;
  /** Short status derived from the same porcelain-v2 sample when paths are unambiguous. */
  snapshotStatus?: string;
}

export interface GitIdentityPerformanceSnapshot {
  cacheHits: number;
  samples: number;
  subprocesses: number;
}

/** Git identity sampling TTL: one bounded subprocess, then cheap reads. */
const GIT_IDENTITY_SAMPLE_TTL_MS = Math.max(1_000, Number(process.env.FORGE_GIT_IDENTITY_SAMPLE_TTL_MS ?? 3_000));
const GIT_IDENTITY_CACHE_MAX_ENTRIES = 128;
const gitIdentityCache = new Map<string, CachedGitIdentity>();
const gitIdentityInFlight = new Map<string, Promise<CachedGitIdentity>>();
const gitIdentityInvalidationEpoch = new Map<string, number>();
const gitIdentityPerformance: GitIdentityPerformanceSnapshot = {
  cacheHits: 0,
  samples: 0,
  subprocesses: 0,
};

function pruneGitIdentityCache(): void {
  while (gitIdentityCache.size > GIT_IDENTITY_CACHE_MAX_ENTRIES) {
    const oldest = gitIdentityCache.keys().next().value as string | undefined;
    if (!oldest) break;
    gitIdentityCache.delete(oldest);
  }
}

interface GitStatusBranchMetadata {
  branch?: string;
  branchOid?: string;
  upstream?: string;
  ahead: number;
  behind: number;
}

function parseGitStatusBranchMetadata(lines: readonly string[]): GitStatusBranchMetadata | undefined {
  let branch: string | undefined;
  let branchOid: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;

  for (const line of lines) {
    if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim();
      branch = value && value !== '(detached)' && value !== '(unknown)' ? value : undefined;
    } else if (line.startsWith('# branch.oid ')) {
      branchOid = line.slice('# branch.oid '.length).trim();
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice('# branch.upstream '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
      if (!match) return undefined;
      ahead = Number(match[1]);
      behind = Number(match[2]);
    }
  }

  if (!branch && branchOid !== '(initial)') return undefined;
  return { branch, branchOid, upstream, ahead, behind };
}

function isPlainGitStatusPath(path: string): boolean {
  return /^[A-Za-z0-9._/+@%-]+$/.test(path);
}

function formatPorcelainV2Change(line: string): string | undefined {
  if (line.startsWith('1 ')) {
    const fields = line.split(' ');
    const code = fields[1];
    const path = fields.slice(8).join(' ');
    return code && isPlainGitStatusPath(path) ? code.replaceAll('.', ' ') + ' ' + path : undefined;
  }
  if (line.startsWith('2 ')) {
    const fields = line.split(' ');
    const code = fields[1];
    const paths = fields.slice(9).join(' ').split('\t');
    const newPath = paths[0] ?? '';
    const originalPath = paths[1] ?? '';
    return code && paths.length === 2 && isPlainGitStatusPath(newPath) && isPlainGitStatusPath(originalPath)
      ? code.replaceAll('.', ' ') + ' ' + originalPath + ' -> ' + newPath
      : undefined;
  }
  if (line.startsWith('u ')) {
    const fields = line.split(' ');
    const code = fields[1];
    const path = fields.slice(10).join(' ');
    return code && isPlainGitStatusPath(path) ? code.replaceAll('.', ' ') + ' ' + path : undefined;
  }
  if (line.startsWith('? ') || line.startsWith('! ')) {
    const path = line.slice(2);
    if (!isPlainGitStatusPath(path)) return undefined;
    return (line.startsWith('? ') ? '?? ' : '!! ') + path;
  }
  return undefined;
}

function formatGitStatusBranchHeader(metadata: GitStatusBranchMetadata): string {
  const branchLabel = metadata.branch ?? 'HEAD (no branch)';
  let header = metadata.branchOid === '(initial)' ? '## No commits yet on ' + branchLabel : '## ' + branchLabel;
  if (metadata.upstream) header += '...' + metadata.upstream;
  const divergence: string[] = [];
  if (metadata.ahead > 0) divergence.push('ahead ' + metadata.ahead);
  if (metadata.behind > 0) divergence.push('behind ' + metadata.behind);
  return divergence.length > 0 ? header + ' [' + divergence.join(', ') + ']' : header;
}

function snapshotStatusFromPorcelainV2(stdout: string): string | undefined {
  const lines = stdout.split(/\r?\n/);
  const metadata = parseGitStatusBranchMetadata(lines);
  if (!metadata) return undefined;
  const changes: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith('# ')) continue;
    const change = formatPorcelainV2Change(line);
    if (change === undefined) return undefined;
    changes.push(change);
  }
  const status = [formatGitStatusBranchHeader(metadata), ...changes].join('\n');
  return Buffer.byteLength(status, 'utf8') <= 64 * 1024 ? status : undefined;
}

function gitIdentityFromStatus(repoRoot: string, stdout: string): Omit<CachedGitIdentity, 'sampledAt'> {
  let head: string | null = null;
  let branch: string | null = null;
  const statusLines: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('# branch.oid ')) {
      const value = line.slice('# branch.oid '.length).trim();
      head = value && value !== '(initial)' ? value : null;
    } else if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim();
      branch = value && value !== '(detached)' && value !== '(unknown)' ? value : null;
    } else if (line && !line.startsWith('# ')) {
      statusLines.push(line);
    }
  }
  const status = statusLines.join('\n');
  let dirtyBytes = 0;
  const dirtyContentIdentity = statusLines
    .slice(0, 500)
    .map((line) => {
      const path =
        line.startsWith('? ') || line.startsWith('! ')
          ? line.slice(2)
          : line.startsWith('1 ')
            ? line.split(' ').slice(8).join(' ')
            : line.startsWith('2 ')
              ? line.split(' ').slice(9).join(' ').split('\t')[0]
              : line.startsWith('u ')
                ? line.split(' ').slice(10).join(' ')
                : '';
      if (!path) return line;
      try {
        const absolute = join(repoRoot, path);
        const stat = lstatSync(absolute);
        if (!stat.isFile()) return `${path}:${stat.mode}:${stat.size}:${stat.mtimeMs}`;
        if (stat.size <= 256 * 1024 && dirtyBytes + stat.size <= 4 * 1024 * 1024) {
          dirtyBytes += stat.size;
          return `${path}:${createHash('sha256').update(readFileSync(absolute)).digest('hex')}`;
        }
        return `${path}:${stat.size}:${stat.mtimeMs}`;
      } catch {
        return `${path}:missing`;
      }
    })
    .join('\n');
  const workingTreeFingerprint = createHash('sha256')
    .update(`${head ?? ''}\n${branch ?? ''}\n${status}\n${dirtyContentIdentity}`)
    .digest('hex')
    .slice(0, 24);
  return {
    head,
    branch,
    dirty: statusLines.length > 0,
    workingTreeFingerprint: head || status ? workingTreeFingerprint : undefined,
    snapshotStatus: snapshotStatusFromPorcelainV2(stdout),
  };
}

async function gitIdentityFromStatusAsync(
  repoRoot: string,
  stdout: string,
): Promise<Omit<CachedGitIdentity, 'sampledAt'>> {
  let head: string | null = null;
  let branch: string | null = null;
  const statusLines: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('# branch.oid ')) {
      const value = line.slice('# branch.oid '.length).trim();
      head = value && value !== '(initial)' ? value : null;
    } else if (line.startsWith('# branch.head ')) {
      const value = line.slice('# branch.head '.length).trim();
      branch = value && value !== '(detached)' && value !== '(unknown)' ? value : null;
    } else if (line && !line.startsWith('# ')) {
      statusLines.push(line);
    }
  }

  const statEntries = await Promise.all(
    statusLines.slice(0, 500).map(async (line) => {
      const path =
        line.startsWith('? ') || line.startsWith('! ')
          ? line.slice(2)
          : line.startsWith('1 ')
            ? line.split(' ').slice(8).join(' ')
            : line.startsWith('2 ')
              ? line.split(' ').slice(9).join(' ').split('\t')[0]
              : line.startsWith('u ')
                ? line.split(' ').slice(10).join(' ')
                : '';
      if (!path) return { line, path, stat: undefined };
      try {
        return { line, path, stat: await lstat(join(repoRoot, path)) };
      } catch {
        return { line, path, stat: undefined };
      }
    }),
  );

  let dirtyBytes = 0;
  const identityParts = statEntries.map(async ({ line, path, stat }) => {
    if (!path) return line;
    if (!stat) return `${path}:missing`;
    if (!stat.isFile()) return `${path}:${stat.mode}:${stat.size}:${stat.mtimeMs}`;
    if (stat.size > 256 * 1024 || dirtyBytes + stat.size > 4 * 1024 * 1024) {
      return `${path}:${stat.size}:${stat.mtimeMs}`;
    }
    dirtyBytes += stat.size;
    try {
      const content = await readFile(join(repoRoot, path));
      return `${path}:${createHash('sha256').update(content).digest('hex')}`;
    } catch {
      return `${path}:missing`;
    }
  });
  const dirtyContentIdentity = (await Promise.all(identityParts)).join('\n');
  const status = statusLines.join('\n');
  const workingTreeFingerprint = createHash('sha256')
    .update(`${head ?? ''}\n${branch ?? ''}\n${status}\n${dirtyContentIdentity}`)
    .digest('hex')
    .slice(0, 24);
  return {
    head,
    branch,
    dirty: statusLines.length > 0,
    workingTreeFingerprint: head || status ? workingTreeFingerprint : undefined,
    snapshotStatus: snapshotStatusFromPorcelainV2(stdout),
  };
}

function sampleGitIdentity(repoRoot: string): Omit<CachedGitIdentity, 'sampledAt'> {
  // Porcelain v2 branch headers carry HEAD and branch identity together with
  // the worktree status. One Git process therefore replaces the previous
  // rev-parse + branch + status subprocess burst while preserving a coherent
  // point-in-time fingerprint.
  gitIdentityPerformance.samples += 1;
  gitIdentityPerformance.subprocesses += 1;
  try {
    const result = runProcess('git', ['status', '--porcelain=v2', '--branch', '--untracked-files=all'], {
      cwd: repoRoot,
      timeoutMs: 10_000,
      maxOutputBytes: 4 * 1024 * 1024,
    });
    if (!result.ok) return { head: null, branch: null, dirty: false };

    return gitIdentityFromStatus(repoRoot, result.stdout);
  } catch {
    return { head: null, branch: null, dirty: false };
  }
}

/**
 * Cheap, short-lived Git identity cache. Sampling runs at most once per TTL
 * per repository; repeat hot reads reuse the sampled HEAD/fingerprint so the
 * identity phase does not spawn git subprocesses on every MCP call. The
 * fingerprint is content-based (stable across reads) and the short TTL window
 * keeps checkout routing safe while real mutations invalidate through markers.
 */
export function freshGitIdentity(repoRoot: string): CachedGitIdentity {
  const root = resolve(repoRoot);
  const sampled = sampleGitIdentity(root);
  const entry: CachedGitIdentity = { ...sampled, sampledAt: Date.now() };
  gitIdentityCache.set(root, entry);
  pruneGitIdentityCache();
  return entry;
}

/** Fresh source fence for asynchronous Runtime callers. Concurrent callers in the same
 * repository epoch share one bounded Git sample instead of spawning duplicate processes. */
export async function freshGitIdentityAsync(repoRoot: string): Promise<CachedGitIdentity> {
  const root = resolve(repoRoot);
  const existing = gitIdentityInFlight.get(root);
  if (existing) {
    gitIdentityPerformance.cacheHits += 1;
    return existing;
  }
  const epoch = gitIdentityInvalidationEpoch.get(root) ?? 0;
  const sample = (async (): Promise<CachedGitIdentity> => {
    gitIdentityPerformance.samples += 1;
    gitIdentityPerformance.subprocesses += 1;
    let sampled: Omit<CachedGitIdentity, 'sampledAt'>;
    try {
      const result = await runBoundedChild('git', ['status', '--porcelain=v2', '--branch', '--untracked-files=all'], {
        cwd: root,
        timeoutMs: 10_000,
        maxOutputBytes: 4 * 1024 * 1024,
      });
      sampled =
        result.status === 0 && !result.timedOut && !result.failureCode
          ? await gitIdentityFromStatusAsync(root, result.stdout)
          : { head: null, branch: null, dirty: false };
    } catch {
      sampled = { head: null, branch: null, dirty: false };
    }
    const entry: CachedGitIdentity = { ...sampled, sampledAt: Date.now() };
    if ((gitIdentityInvalidationEpoch.get(root) ?? 0) === epoch) {
      gitIdentityCache.set(root, entry);
      pruneGitIdentityCache();
    }
    return entry;
  })();
  gitIdentityInFlight.set(root, sample);
  try {
    return await sample;
  } finally {
    if (gitIdentityInFlight.get(root) === sample) gitIdentityInFlight.delete(root);
  }
}

export function cachedGitIdentity(repoRoot: string): CachedGitIdentity {
  const root = resolve(repoRoot);
  const now = Date.now();
  const existing = gitIdentityCache.get(root);
  if (existing && now - existing.sampledAt < GIT_IDENTITY_SAMPLE_TTL_MS) {
    gitIdentityPerformance.cacheHits += 1;
    return existing;
  }
  return freshGitIdentity(root);
}

/** Async cache-aware identity read for event-loop-sensitive MCP hot paths. */
export async function cachedGitIdentityAsync(repoRoot: string): Promise<CachedGitIdentity> {
  const root = resolve(repoRoot);
  const now = Date.now();
  const existing = gitIdentityCache.get(root);
  if (existing && now - existing.sampledAt < GIT_IDENTITY_SAMPLE_TTL_MS) {
    gitIdentityPerformance.cacheHits += 1;
    return existing;
  }
  return freshGitIdentityAsync(root);
}

/**
 * Successful Forge-owned mutations invalidate observations derived from the
 * previous source state. This is intentionally lazy: no graph rebuild, check,
 * or language server is started here; the next read re-samples Git/current bytes.
 */
export function invalidateRepositoryReadCaches(repoRoot: string): void {
  const root = resolve(repoRoot);
  gitIdentityInvalidationEpoch.set(root, (gitIdentityInvalidationEpoch.get(root) ?? 0) + 1);
  gitIdentityInFlight.delete(root);
  gitIdentityCache.delete(root);
  gitSnapshotInvalidationEpoch.set(root, (gitSnapshotInvalidationEpoch.get(root) ?? 0) + 1);
  gitSnapshotInFlight.delete(root);
  gitSnapshotCache.delete(root);
  for (const key of [...searchFileInventoryCache.keys()]) {
    try {
      const identity = JSON.parse(key) as { repoRoot?: unknown };
      if (typeof identity.repoRoot === 'string' && resolve(identity.repoRoot) === root) {
        searchFileInventoryCache.delete(key);
      }
    } catch {
      // Cache keys are internal JSON identities. Ignore legacy/unparseable entries.
    }
  }
  invalidateSessionCachesForRepository(root);
}

export function clearGitIdentityCacheForTest(): void {
  gitIdentityCache.clear();
  gitIdentityInFlight.clear();
  gitIdentityInvalidationEpoch.clear();
  gitIdentityPerformance.cacheHits = 0;
  gitIdentityPerformance.samples = 0;
  gitIdentityPerformance.subprocesses = 0;
}

export function gitIdentityPerformanceSnapshot(): GitIdentityPerformanceSnapshot {
  return { ...gitIdentityPerformance };
}

function pruneGitSnapshotCache(): void {
  while (gitSnapshotCache.size > GIT_SNAPSHOT_CACHE_MAX_ENTRIES) {
    const oldest = gitSnapshotCache.keys().next().value as string | undefined;
    if (!oldest) break;
    gitSnapshotCache.delete(oldest);
  }
}
const gitSnapshotPerformance: GitSnapshotPerformanceSnapshot = {
  cacheHits: 0,
  refreshes: 0,
  subprocesses: 0,
};
const SEARCH_FILE_INVENTORY_CACHE_TTL_MS = 5_000;
const searchFileInventoryCache = new Map<string, { createdAt: number; files: string[] }>();

/** Optional per-call session cache binding for MCP sessions. */
export interface RepositoryReadSession {
  sessionId: string;
  repoId: string;
  checkoutId: string;
}

function bindSessionCache(repoRoot: string, session?: RepositoryReadSession): RepositorySessionCache | null {
  if (!session?.sessionId || !session.repoId || !session.checkoutId) return null;
  const sampled = cachedGitIdentity(repoRoot);
  const identity: SessionIdentity = {
    repoId: session.repoId,
    checkoutId: session.checkoutId,
    branch: sampled.branch,
    head: sampled.head,
    workingTreeFingerprint:
      sampled.workingTreeFingerprint ??
      createHash('sha256')
        .update(`${sampled.head ?? ''}\n${sampled.branch ?? ''}`)
        .digest('hex')
        .slice(0, 24),
  };
  return getOrCreateSessionCache(session.sessionId, repoRoot, identity);
}

/** Shared non-durable cache binding for progressive Context Plane providers. */
export function getRepositoryReadSessionCache(
  repoRoot: string,
  session?: RepositoryReadSession,
): RepositorySessionCache | null {
  return bindSessionCache(repoRoot, session);
}

export function resolveSessionIdentity(repoRoot: string, repoId: string, checkoutId: string): SessionIdentity {
  return collectSessionIdentity({ repoRoot, repoId, checkoutId });
}

const DEFAULT_EXCLUDES = [
  '.git/**',
  'node_modules/**',
  'dist/**',
  'build/**',
  'coverage/**',
  '.build/**',
  'DerivedData/**',
  '.ai/harness/backups/**',
  '.ai/harness/jobs/**',
  '.ai/harness/local-jobs/**',
  '.ai/harness/controller/**',
  '.ai/harness/controller-context-invalidation.json',
];

function isExcluded(path: string, excludes: string[]): boolean {
  return excludes.some((pattern) => globMatches(pattern, path));
}

function isIncluded(path: string, includes: string[]): boolean {
  return includes.length === 0 || includes.some((pattern) => globMatches(pattern, path));
}

const SEARCH_GIT_INVENTORY_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * Prefer Git's own tracked+untracked inventory for Git worktrees. This avoids
 * walking generated/runtime directories and, critically, lets include globs be
 * applied before maxFiles is charged. Return null when Git is unavailable or
 * output is truncated so non-Git/ephemeral workspaces retain the filesystem
 * fallback below.
 */
function parseGitSearchFileInventory(stdout: string): string[] {
  return (
    stdout
      .split('\0')
      // NUL framing already gives exact Git paths; do not trim because leading
      // or trailing whitespace is legal in a repository filename.
      .filter((path) => path.length > 0)
      .sort((left, right) => left.localeCompare(right))
  );
}

function gitSearchFileInventory(repoRoot: string): string[] | null {
  try {
    const result = runProcess('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: repoRoot,
      timeoutMs: 10_000,
      maxOutputBytes: SEARCH_GIT_INVENTORY_MAX_OUTPUT_BYTES,
    });
    if (!result.ok || result.stdout.includes('[output truncated after')) return null;
    return parseGitSearchFileInventory(result.stdout);
  } catch {
    return null;
  }
}

function binary(bytes: Buffer): boolean {
  return bytes.subarray(0, Math.min(bytes.length, 8000)).includes(0);
}

function walk(repoRoot: string, root: string, maxFiles: number, excludes: string[], output: string[]): void {
  if (output.length >= maxFiles) return;
  const absolute = join(repoRoot, root);
  if (!existsSync(absolute)) return;
  const info = lstatSync(absolute);
  if (info.isSymbolicLink()) return;
  if (info.isFile()) {
    output.push(root);
    return;
  }
  if (!info.isDirectory()) return;
  for (const entry of readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (output.length >= maxFiles) break;
    const child = root ? `${root}/${entry.name}` : entry.name;
    if (isExcluded(child, excludes) || isExcluded(`${child}/`, excludes)) continue;
    if (entry.isDirectory()) walk(repoRoot, child, maxFiles, excludes, output);
    else if (entry.isFile()) output.push(child);
  }
}

export interface SearchRepositoryOptions {
  query: string;
  includeGlobs?: string[];
  excludeGlobs?: string[];
  maxResults?: number;
  maxFiles?: number;
  caseSensitive?: boolean;
  /** Source fingerprint supplied by a caller that already sampled Git state. */
  cacheKey?: string;
}

export interface SearchRepositoryManyOptions {
  queries: string[];
  /** Pre-resolved exact candidate files. Skips repository inventory discovery. */
  files?: string[];
  includeGlobs?: string[];
  excludeGlobs?: string[];
  maxResultsPerQuery?: number;
  maxFiles?: number;
  caseSensitive?: boolean;
  cacheKey?: string;
  /**
   * Strict search remains the default. Broad Context discovery may stop once it
   * has enough distinct candidate files across several query hints; guessed
   * natural-language terms are evidence hints, not completeness obligations.
   */
  completionMode?: 'per_query' | 'discovery';
  discoveryTargetFiles?: number;
  discoveryMinQueryCoverage?: number;
  /** Exact caller-supplied needles that discovery must not skip. */
  requiredQueries?: string[];
  /** MCP/controller session identity used for progressive follow-up reuse. */
  session?: RepositoryReadSession;
}

export interface SearchRepositoryManyResult {
  queries: string[];
  results: Array<{ query: string; path: string; line: number; text: string }>;
  scannedFiles: number;
  policyDeniedFiles: number;
  skippedLargeFiles: number;
  skippedBinaryFiles: number;
  truncated: boolean;
  truncationReason?: 'max_results' | 'max_files' | 'discovery_budget';
  cacheHit?: boolean;
}

export interface SearchRepositoryManyCacheIdentity {
  queries: string[];
  maxResultsPerQuery: number;
  maxFiles: number;
  includes: string[];
  excludes: string[];
  directCandidates?: string[];
  completionMode: 'per_query' | 'discovery';
  discoveryTargetFiles: number;
  discoveryMinQueryCoverage: number;
  requiredQueries: string[];
  includeKey: string;
  batchQueryKey: string;
}

/** Shared normalization/cache identity for sync search and worker-prefetched search. */
export function searchRepositoryManyCacheIdentity(
  opts: SearchRepositoryManyOptions,
): SearchRepositoryManyCacheIdentity {
  const queries = Array.from(new Set(opts.queries.map((query) => query.trim()).filter(Boolean)));
  if (queries.length === 0) throw new Error('at least one search query is required');
  const maxResultsPerQuery = Math.min(Math.max(opts.maxResultsPerQuery ?? 100, 1), 500);
  const maxFiles = Math.min(Math.max(opts.maxFiles ?? 5000, 1), 20_000);
  const includes = opts.includeGlobs ?? [];
  const excludes = [...(includes.length === 0 ? DEFAULT_EXCLUDES : []), ...(opts.excludeGlobs ?? [])];
  const directFiles = opts.files?.map((path) => path.trim()).filter(Boolean);
  const directCandidates = directFiles
    ? Array.from(new Set(directFiles)).filter((path) => !isExcluded(path, excludes))
    : undefined;
  const completionMode = opts.completionMode === 'discovery' ? 'discovery' : 'per_query';
  const discoveryTargetFiles =
    completionMode === 'discovery'
      ? Math.min(Math.max(opts.discoveryTargetFiles ?? Math.max(12, Math.ceil(maxResultsPerQuery / 2)), 1), maxFiles)
      : maxFiles;
  const discoveryMinQueryCoverage =
    completionMode === 'discovery'
      ? Math.min(Math.max(opts.discoveryMinQueryCoverage ?? Math.min(3, queries.length), 1), queries.length)
      : queries.length;
  const requiredQueries = Array.from(
    new Set((opts.requiredQueries ?? []).map((query) => query.trim()).filter((query) => queries.includes(query))),
  );
  const includeKey = JSON.stringify({
    files: directCandidates,
    includes,
    excludes,
    maxResultsPerQuery,
    maxFiles,
    caseSensitive: opts.caseSensitive === true,
    cacheKey: opts.cacheKey,
    completionMode,
    discoveryTargetFiles,
    discoveryMinQueryCoverage,
    requiredQueries,
  });
  return {
    queries,
    maxResultsPerQuery,
    maxFiles,
    includes,
    excludes,
    directCandidates,
    completionMode,
    discoveryTargetFiles,
    discoveryMinQueryCoverage,
    requiredQueries,
    includeKey,
    batchQueryKey: queries.join('\u0000'),
  };
}

function searchInventory(
  repoRoot: string,
  includes: string[],
  excludes: string[],
  cacheKey?: string,
): { files: string[]; candidateCount: number; cacheHit: boolean } {
  const inventoryKey = JSON.stringify({ repoRoot, excludes, cacheKey });
  const now = Date.now();
  const cachedInventory = searchFileInventoryCache.get(inventoryKey);
  const cacheHit = Boolean(cachedInventory && now - cachedInventory.createdAt < SEARCH_FILE_INVENTORY_CACHE_TTL_MS);
  const inventory = cacheHit
    ? cachedInventory!.files
    : (() => {
        const gitFiles = gitSearchFileInventory(repoRoot);
        const files =
          gitFiles ??
          (() => {
            const walked: string[] = [];
            walk(repoRoot, '', 20_000, excludes, walked);
            return walked;
          })();
        searchFileInventoryCache.set(inventoryKey, { createdAt: now, files });
        return files;
      })();
  const candidates = inventory.filter((path) => isIncluded(path, includes) && !isExcluded(path, excludes));
  // A lexical hit beyond the first N alphabetic Git paths is not optional.
  // The bounded rg matcher owns result limits; inventory must retain all
  // eligible source paths rather than silently losing the rest of the repo.
  return { files: candidates, candidateCount: candidates.length, cacheHit };
}

interface SearchManyMatchState {
  queries: string[];
  needles: Array<{ query: string; needle: string }>;
  counts: Map<string, number>;
  results: SearchRepositoryManyResult['results'];
  matchedPaths: Set<string>;
  maxResultsPerQuery: number;
  completionMode: 'per_query' | 'discovery';
  discoveryTargetFiles: number;
  discoveryMinQueryCoverage: number;
  requiredQueries: string[];
  caseSensitive: boolean;
}

function createSearchManyMatchState(
  queries: string[],
  maxResultsPerQuery: number,
  completionMode: 'per_query' | 'discovery',
  discoveryTargetFiles: number,
  discoveryMinQueryCoverage: number,
  requiredQueries: string[],
  caseSensitive: boolean,
): SearchManyMatchState {
  return {
    queries,
    needles: queries.map((query) => ({ query, needle: caseSensitive ? query : query.toLowerCase() })),
    counts: new Map(queries.map((query) => [query, 0])),
    results: [],
    matchedPaths: new Set<string>(),
    maxResultsPerQuery,
    completionMode,
    discoveryTargetFiles,
    discoveryMinQueryCoverage,
    requiredQueries,
    caseSensitive,
  };
}

function searchManyComplete(state: SearchManyMatchState): boolean {
  if (state.completionMode === 'per_query') {
    return state.needles.every(({ query }) => (state.counts.get(query) ?? 0) >= state.maxResultsPerQuery);
  }
  if (state.requiredQueries.some((query) => (state.counts.get(query) ?? 0) === 0)) return false;
  const coveredQueries = state.needles.reduce(
    (count, { query }) => count + ((state.counts.get(query) ?? 0) > 0 ? 1 : 0),
    0,
  );
  return state.matchedPaths.size >= state.discoveryTargetFiles && coveredQueries >= state.discoveryMinQueryCoverage;
}

function escapeCodeNeedle(needle: string): string {
  return needle.replace(/[.*+?^${}()|[\]\\]/g, (match) => '\\' + match);
}

export function exactCodeNeedleMatches(haystack: string, needle: string): boolean {
  const escaped = escapeCodeNeedle(needle);
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_$])${escaped}(?=$|[^\\p{L}\\p{N}_$])`, 'u').test(haystack);
}

function searchQueryMatches(haystack: string, needle: string, exact: boolean): boolean {
  return exact ? exactCodeNeedleMatches(haystack, needle) : haystack.includes(needle);
}

/**
 * Discovery already has match evidence for the full authorized inventory from
 * the single ripgrep pass. Rank that evidence before the bounded path budget;
 * stopping on inventory order lets early, generic matches hide a later file
 * that covers the actual query.
 */
function rankDiscoveryPaths(
  paths: readonly string[],
  hitsByPath: ReadonlyMap<string, Array<{ line: number; text: string }>>,
  state: SearchManyMatchState,
): string[] {
  const matchedQueriesByPath = new Map<string, Set<string>>();
  const documentFrequency = new Map(state.queries.map((query) => [query, 0]));
  for (const path of paths) {
    const matchedQueries = new Set<string>();
    for (const hit of hitsByPath.get(path) ?? []) {
      const haystack = state.caseSensitive ? hit.text : hit.text.toLowerCase();
      for (const { query, needle } of state.needles) {
        if (matchedQueries.has(query)) continue;
        if (searchQueryMatches(haystack, needle, state.requiredQueries.includes(query))) matchedQueries.add(query);
      }
    }
    matchedQueriesByPath.set(path, matchedQueries);
    for (const query of matchedQueries) documentFrequency.set(query, (documentFrequency.get(query) ?? 0) + 1);
  }
  const documentCount = paths.length;
  const scores = new Map(
    paths.map((path) => {
      const queries = matchedQueriesByPath.get(path) ?? new Set<string>();
      const weightedCoverage = [...queries].reduce(
        (score, query) => score + 1 + Math.log((documentCount + 1) / ((documentFrequency.get(query) ?? 0) + 1)),
        0,
      );
      return [
        path,
        {
          weightedCoverage,
          queryCoverage: queries.size,
          primaryMatch: Number(queries.has(state.queries[0]!)),
          hitCount: Math.min((hitsByPath.get(path) ?? []).length, state.maxResultsPerQuery),
        },
      ] as const;
    }),
  );
  return [...paths].sort((left, right) => {
    const leftScore = scores.get(left)!;
    const rightScore = scores.get(right)!;
    return (
      rightScore.weightedCoverage - leftScore.weightedCoverage ||
      rightScore.queryCoverage - leftScore.queryCoverage ||
      rightScore.primaryMatch - leftScore.primaryMatch ||
      rightScore.hitCount - leftScore.hitCount ||
      left.localeCompare(right)
    );
  });
}

function matchSearchManyLine(state: SearchManyMatchState, path: string, line: number, text: string): void {
  const haystack = state.caseSensitive ? text : text.toLowerCase();
  for (const { query, needle } of state.needles) {
    if ((state.counts.get(query) ?? 0) >= state.maxResultsPerQuery) continue;
    if (!searchQueryMatches(haystack, needle, state.requiredQueries.includes(query))) continue;
    state.results.push({ query, path, line, text: text.slice(0, 500) });
    state.matchedPaths.add(path);
    state.counts.set(query, (state.counts.get(query) ?? 0) + 1);
  }
}

function finalizeSearchManyResult(input: {
  state: SearchManyMatchState;
  scannedFiles: number;
  policyDeniedFiles: number;
  skippedLargeFiles: number;
  skippedBinaryFiles: number;
  candidateCount: number;
  inventoryFileCount: number;
  inventoryCacheHit: boolean;
}): SearchRepositoryManyResult {
  const { state } = input;
  const queryPriority = new Map(state.queries.map((query, index) => [query, index]));
  state.results.sort((left, right) => {
    const priority =
      (queryPriority.get(left.query) ?? state.queries.length) -
      (queryPriority.get(right.query) ?? state.queries.length);
    if (priority !== 0) return priority;
    const pathOrder = left.path.localeCompare(right.path);
    return pathOrder !== 0 ? pathOrder : left.line - right.line;
  });
  const discoveryBudgetReached = state.completionMode === 'discovery' && searchManyComplete(state);
  const hitResultLimit = state.needles.some(({ query }) => (state.counts.get(query) ?? 0) >= state.maxResultsPerQuery);
  const truncationReason = discoveryBudgetReached
    ? ('discovery_budget' as const)
    : hitResultLimit
      ? ('max_results' as const)
      : input.candidateCount > input.inventoryFileCount
        ? ('max_files' as const)
        : undefined;
  return {
    queries: state.queries,
    results: state.results,
    scannedFiles: input.scannedFiles,
    policyDeniedFiles: input.policyDeniedFiles,
    skippedLargeFiles: input.skippedLargeFiles,
    skippedBinaryFiles: input.skippedBinaryFiles,
    truncated: Boolean(truncationReason),
    truncationReason,
    cacheHit: input.inventoryCacheHit,
  };
}

interface RipgrepJsonLine {
  text?: unknown;
  bytes?: unknown;
}

interface RipgrepJsonEvent {
  type?: unknown;
  data?: {
    path?: RipgrepJsonLine;
    lines?: RipgrepJsonLine;
    line_number?: unknown;
    binary_offset?: unknown;
  };
}

function decodeRipgrepJsonValue(value: RipgrepJsonLine | undefined): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.bytes === 'string') return Buffer.from(value.bytes, 'base64').toString('utf8');
  return undefined;
}

/**
 * ripgrep owns literal recall and boundary-aware exact code symbol matching.
 * The caller supplies only policy-checked paths; neither a repository-wide
 * scan nor a second JavaScript file-content scan is permitted.
 *
 * The machine protocol is `rg --json`, parsed before any generic text
 * redaction. The previous NUL/line framing was safe only until the shared
 * process runner clipped or redacted stdout: an over-cap query produced a
 * plain truncation marker inside the frame stream and was misreported as
 * malformed output. Structured events let us name overflow explicitly and
 * redact only the retained source text.
 */
function ripgrepCandidateLines(
  repoRoot: string,
  allowedPaths: readonly string[],
  queries: readonly string[],
  caseSensitive: boolean,
  maxResultsPerQuery: number,
  skippedBinaryPaths?: Set<string>,
  maxMatchesPerFile = Math.min(Math.max(maxResultsPerQuery, 32), 500),
  exactCodeSymbols = false,
): Map<string, Array<{ line: number; text: string }>> {
  const found = new Map<string, Array<{ line: number; text: string }>>();
  const allowed = new Set(allowedPaths);
  const binaryPaths = new Set<string>();
  const searchDeadline = Date.now() + 15_000;
  for (let offset = 0; offset < allowedPaths.length; offset += 128) {
    const paths = allowedPaths.slice(offset, offset + 128);
    const remainingMs = searchDeadline - Date.now();
    if (remainingMs <= 0) throw new Error('RIPGREP_SEARCH_TIMEOUT: source discovery exceeded 15s total budget');
    const result = runProcess(
      'rg',
      [
        '--json',
        '--with-filename',
        '--line-number',
        '--no-heading',
        '--color',
        'never',
        '--no-ignore',
        '--no-config',
        '--no-messages',
        ...(exactCodeSymbols ? [] : ['--fixed-strings']),
        '--max-count',
        String(maxMatchesPerFile),
        ...(caseSensitive ? [] : ['--ignore-case']),
        ...queries.flatMap((query) => [
          '-e',
          exactCodeSymbols ? `(?:^|[^\\p{L}\\p{N}_$])${escapeCodeNeedle(query)}(?:$|[^\\p{L}\\p{N}_$])` : query,
        ]),
        '--',
        ...paths,
      ],
      {
        cwd: repoRoot,
        // launchd/systemd often omit package-manager bins from PATH. A missing
        // executable must never masquerade as rg exit 1 (no matches).
        env: {
          PATH: [process.env.PATH, ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])]
            .filter(Boolean)
            .join(delimiter),
        },
        timeoutMs: Math.min(remainingMs, 5_000),
        maxOutputBytes: 16 * 1024 * 1024,
        // Keep JSON frames intact until validation; source text is redacted below.
        structuredStdout: true,
      },
    );
    if (result.stdoutTruncated) {
      throw new Error(
        'RIPGREP_SEARCH_OUTPUT_TRUNCATED: source discovery exceeded 16MB; narrow the query or include_globs',
      );
    }
    if (result.error || (result.status !== 0 && result.status !== 1) || result.timedOut) {
      throw new Error('RIPGREP_SEARCH_FAILED: ' + (result.error || result.stderr || String(result.status)));
    }
    for (const [index, line] of result.stdout.split('\n').entries()) {
      if (!line.trim()) continue;
      let event: RipgrepJsonEvent;
      try {
        event = JSON.parse(line) as RipgrepJsonEvent;
      } catch {
        throw new Error(`RIPGREP_SEARCH_INVALID_OUTPUT: malformed JSON event at line ${index + 1}`);
      }
      if (event.type === 'begin' || event.type === 'end' || event.type === 'summary') {
        if (event.type === 'end' && event.data?.binary_offset !== null && event.data?.binary_offset !== undefined) {
          const binaryPath = decodeRipgrepJsonValue(event.data.path);
          if (binaryPath && allowed.has(binaryPath)) binaryPaths.add(binaryPath);
        }
        continue;
      }
      if (event.type !== 'match') {
        throw new Error('RIPGREP_SEARCH_INVALID_OUTPUT: unsupported event type');
      }
      const path = decodeRipgrepJsonValue(event.data?.path);
      if (!path || !allowed.has(path)) {
        throw new Error(
          `RIPGREP_SEARCH_UNAUTHORIZED_PATH: ${path ? path.slice(0, 300) : '<missing>'} is not an authorized candidate`,
        );
      }
      const lineNumber = Number(event.data?.line_number);
      if (!Number.isSafeInteger(lineNumber) || lineNumber <= 0) {
        throw new Error('RIPGREP_SEARCH_INVALID_OUTPUT: malformed source line number');
      }
      const rawText = decodeRipgrepJsonValue(event.data?.lines);
      if (rawText === undefined) {
        throw new Error('RIPGREP_SEARCH_INVALID_OUTPUT: match event has no line text or bytes');
      }
      // Source text is the only retained free-form field, so it is redacted
      // after the protocol has been validated.
      const text = redactSensitiveText(rawText.replace(/\r?\n$/, '')).text;
      const lines = found.get(path) ?? [];
      lines.push({ line: lineNumber, text });
      found.set(path, lines);
    }
  }
  for (const path of binaryPaths) {
    if (!found.has(path)) continue;
    found.delete(path);
    skippedBinaryPaths?.add(path);
  }
  for (const lines of found.values()) lines.sort((a, b) => a.line - b.line);
  return found;
}

/**
 * Optional Workbench search: the caller explicitly selects queries and authorized
 * files; this path returns bounded literal matches for that batch action. It is not
 * the default Agent source-discovery path.
 */
export function searchRepositoryMany(
  repoRoot: string,
  policy: ToolPolicy,
  opts: SearchRepositoryManyOptions,
): SearchRepositoryManyResult {
  const {
    queries,
    maxResultsPerQuery,
    maxFiles,
    includes,
    excludes,
    directCandidates,
    completionMode,
    discoveryTargetFiles,
    discoveryMinQueryCoverage,
    requiredQueries,
    includeKey,
    batchQueryKey,
  } = searchRepositoryManyCacheIdentity(opts);
  const sessionCache = bindSessionCache(repoRoot, opts.session);
  if (sessionCache) {
    const cached = sessionCache.getSearch(batchQueryKey, includeKey);
    if (cached?.result && typeof cached.result === 'object') {
      return { ...(cached.result as SearchRepositoryManyResult), cacheHit: true };
    }
  }
  const inventory =
    directCandidates !== undefined
      ? { files: directCandidates.slice(0, maxFiles), candidateCount: directCandidates.length, cacheHit: false }
      : searchInventory(repoRoot, includes, excludes, opts.cacheKey);
  const matchState = createSearchManyMatchState(
    queries,
    maxResultsPerQuery,
    completionMode,
    discoveryTargetFiles,
    discoveryMinQueryCoverage,
    requiredQueries,
    opts.caseSensitive === true,
  );
  let scannedFiles = 0;
  let policyDeniedFiles = 0;
  let skippedLargeFiles = 0;
  const skippedBinaryPaths = new Set<string>();
  const canonicalRepoRoot = realpathSync(repoRoot);

  const authorizedCandidatePaths: string[] = [];
  // No external search process may inspect a file before MCP read authorization.
  for (const path of inventory.files) {
    const decision = resolveMcpPath(repoRoot, path, policy, 'read', canonicalRepoRoot);
    if (!decision.ok || !decision.absolutePath) {
      policyDeniedFiles += 1;
      continue;
    }
    const info = statSync(decision.absolutePath);
    if (!info.isFile()) continue;
    if (info.size > policy.maxFileBytes) {
      skippedLargeFiles += 1;
      continue;
    }
    authorizedCandidatePaths.push(path);
  }
  // Known-file queries can use one rg pass for both broad recall and exact
  // symbols. Only re-scan exact needles when a file saturates rg's per-file
  // hit cap, since broad terms could otherwise hide later symbol evidence.
  const boundedScopedSearch =
    directCandidates !== undefined &&
    authorizedCandidatePaths.length <= 4 &&
    completionMode === 'per_query' &&
    requiredQueries.length > 0 &&
    requiredQueries.length <= 2;
  // Keep lexical retrieval at the normal bounded per-file budget. Exact owner
  // windows are selected from the authorized full source by Source Materializer,
  // so dense references cannot hide a late declaration or justify a large rg cap.
  const scopedHits =
    boundedScopedSearch && authorizedCandidatePaths.length
      ? ripgrepCandidateLines(
          repoRoot,
          authorizedCandidatePaths,
          queries,
          opts.caseSensitive === true,
          maxResultsPerQuery,
          skippedBinaryPaths,
        )
      : null;
  const exactHits =
    authorizedCandidatePaths.length && requiredQueries.length
      ? (() => {
          const exact =
            scopedHits !== null
              ? (() => {
                  const selected = new Map<string, Array<{ line: number; text: string }>>();
                  for (const [path, lines] of scopedHits) {
                    const requiredLines = lines.filter(({ text }) =>
                      requiredQueries.some((needle) =>
                        exactCodeNeedleMatches(
                          opts.caseSensitive ? text : text.toLowerCase(),
                          opts.caseSensitive ? needle : needle.toLowerCase(),
                        ),
                      ),
                    );
                    if (requiredLines.length > 0) selected.set(path, requiredLines);
                  }
                  return selected;
                })()
              : ripgrepCandidateLines(
                  repoRoot,
                  authorizedCandidatePaths,
                  requiredQueries,
                  opts.caseSensitive === true,
                  maxResultsPerQuery,
                  skippedBinaryPaths,
                  undefined,
                  true,
                );
          return exact;
        })()
      : null;
  const hasRequiredHit = (needle: string): boolean =>
    exactHits !== null &&
    [...exactHits.values()].some((lines) =>
      lines.some(({ text }) =>
        exactCodeNeedleMatches(
          opts.caseSensitive ? text : text.toLowerCase(),
          opts.caseSensitive ? needle : needle.toLowerCase(),
        ),
      ),
    );
  // Exact hits in a caller-selected file already preserve their source owner.
  // When one of at most two authored symbols is missing, do not pay for a
  // second broad rg pass that cannot recover that absent symbol and can bury
  // the present one behind earlier natural-language matches.
  const exactSearchSatisfied = exactHits !== null && requiredQueries.every(hasRequiredHit);
  const partialKnownScopeSatisfied =
    !exactSearchSatisfied &&
    directCandidates !== undefined &&
    completionMode === 'per_query' &&
    requiredQueries.length > 0 &&
    requiredQueries.length <= 2 &&
    requiredQueries.some(hasRequiredHit);
  const hitsByPath =
    exactSearchSatisfied || partialKnownScopeSatisfied
      ? exactHits!
      : (scopedHits ??
        (authorizedCandidatePaths.length
          ? ripgrepCandidateLines(
              repoRoot,
              authorizedCandidatePaths,
              queries,
              opts.caseSensitive === true,
              maxResultsPerQuery,
              skippedBinaryPaths,
            )
          : new Map<string, Array<{ line: number; text: string }>>()));
  if (exactHits && !exactSearchSatisfied && !partialKnownScopeSatisfied) {
    // Missing one required symbol must not let broad matches erase another.
    for (const [path, requiredLines] of exactHits) {
      const exactLineNumbers = new Set(requiredLines.map((hit) => hit.line));
      hitsByPath.set(
        path,
        [...requiredLines, ...(hitsByPath.get(path) ?? []).filter((hit) => !exactLineNumbers.has(hit.line))].slice(
          0,
          Math.max(maxResultsPerQuery, 32),
        ),
      );
    }
  }
  // Exact symbol needles must not lose to broad recall-token matches that
  // occur in earlier alphabetic paths.
  const exactHit = (path: string): boolean =>
    requiredQueries.some((needle) =>
      (hitsByPath.get(path) ?? []).some((hit) =>
        exactCodeNeedleMatches(
          opts.caseSensitive ? hit.text : hit.text.toLowerCase(),
          opts.caseSensitive ? needle : needle.toLowerCase(),
        ),
      ),
    );
  // Prefer the public source owner over same-named local wrappers. A bare
  // declaration and an exported declaration are both exact hits, but they
  // are not equally useful when only a few source files can be returned.
  const declarationRankCache = new Map<string, number>();
  const declarationRank = (path: string): number => {
    const cached = declarationRankCache.get(path);
    if (cached !== undefined) return cached;
    let rank = 0;
    for (const hit of hitsByPath.get(path) ?? []) {
      const source = hit.text.trimStart();
      const declared =
        /^(?:(?:export|declare|default|async)\s+)*(?:function|class|interface|type|const|let|enum)\s+([\w$]+)/.exec(
          source,
        )?.[1];
      if (
        declared === undefined ||
        !requiredQueries.some((needle) =>
          opts.caseSensitive ? declared === needle : declared.toLowerCase() === needle.toLowerCase(),
        )
      )
        continue;
      rank = Math.max(rank, source.startsWith('export ') ? 2 : 1);
      if (rank === 2) break;
    }
    declarationRankCache.set(path, rank);
    return rank;
  };
  // Sorting only paths with evidence preserves the authorized inventory order
  // while avoiding comparisons across thousands of guaranteed no-hit files.
  const pathsWithHits = authorizedCandidatePaths.filter((path) => hitsByPath.has(path));
  const orderedPaths = exactSearchSatisfied
    ? pathsWithHits.sort(
        (left, right) =>
          declarationRank(right) - declarationRank(left) || Number(exactHit(right)) - Number(exactHit(left)),
      )
    : completionMode === 'discovery'
      ? rankDiscoveryPaths(pathsWithHits, hitsByPath, matchState)
      : pathsWithHits;
  for (const path of orderedPaths) {
    if (searchManyComplete(matchState) || matchState.matchedPaths.size >= maxFiles) break;
    const hits = hitsByPath.get(path);
    if (!hits) continue;
    for (const hit of hits) matchSearchManyLine(matchState, path, hit.line, hit.text);
    if (matchState.matchedPaths.has(path)) scannedFiles += 1;
  }

  // Consumers may bound distinct candidate files after this call. Preserve the
  // caller's query priority so an exact symbol/phrase cannot be displaced by
  // earlier alphabetic files that only matched broad recall tokens.
  const payload = finalizeSearchManyResult({
    state: matchState,
    scannedFiles,
    policyDeniedFiles,
    skippedLargeFiles,
    skippedBinaryFiles: skippedBinaryPaths.size,
    candidateCount: inventory.candidateCount,
    inventoryFileCount: inventory.files.length,
    inventoryCacheHit: inventory.cacheHit,
  });
  if (sessionCache) {
    sessionCache.putSearch({
      query: batchQueryKey,
      includeKey,
      result: payload,
      scannedFiles,
    });
  }
  return payload;
}

/**
 * The optional Workbench search action shares this bounded ripgrep implementation;
 * normal source discovery is direct Shell/Read.
 * A second filesystem scanning implementation would diverge in policy, matching
 * and ranking; this short-lived sidecar does not own a separate search engine.
 */
export async function searchRepositoryManyAsync(
  repoRoot: string,
  policy: ToolPolicy,
  opts: SearchRepositoryManyOptions,
): Promise<SearchRepositoryManyResult> {
  return searchRepositoryMany(repoRoot, policy, opts);
}

/** Single-query facade delegates to the canonical policy-checked rg engine. */
export function searchRepository(
  repoRoot: string,
  policy: ToolPolicy,
  opts: SearchRepositoryOptions & {
    session?: RepositoryReadSession;
  },
): {
  query: string;
  results: Array<{ path: string; line: number; text: string }>;
  scannedFiles: number;
  policyDeniedFiles: number;
  skippedLargeFiles: number;
  skippedBinaryFiles: number;
  truncated: boolean;
  truncationReason?: 'max_results' | 'max_files';
  cacheHit?: boolean;
} {
  const results = searchRepositoryMany(repoRoot, policy, {
    queries: [opts.query],
    includeGlobs: opts.includeGlobs,
    excludeGlobs: opts.excludeGlobs,
    maxResultsPerQuery: opts.maxResults,
    maxFiles: opts.maxFiles,
    caseSensitive: opts.caseSensitive,
    cacheKey: opts.cacheKey,
    session: opts.session,
  });
  return {
    ...results,
    query: opts.query,
    results: results.results.map(({ path, line, text }) => ({ path, line, text })),
    truncationReason: results.truncationReason === 'discovery_budget' ? undefined : results.truncationReason,
  };
}

export function clearSearchFileInventoryCacheForTest(): void {
  searchFileInventoryCache.clear();
}

export function readRepositoryRange(
  repoRoot: string,
  policy: ToolPolicy,
  path: string,
  startLine = 1,
  endLine = startLine + 199,
  session?: RepositoryReadSession,
): {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
  sha256: string;
  cacheHit?: boolean;
} {
  const decision = resolveMcpPath(repoRoot, path, policy, 'read');
  if (!decision.ok || !decision.absolutePath || !decision.relativePath)
    throw new Error(decision.reason ?? 'path denied');
  const info = statSync(decision.absolutePath);
  if (!info.isFile()) throw new Error(`path is not a file: ${decision.relativePath}`);
  if (info.size > policy.maxFileBytes) throw new Error(`file exceeds ${policy.maxFileBytes} bytes`);
  const requestedStart = Math.max(Math.trunc(startLine), 1);
  const requestedEnd = Math.max(Math.trunc(endLine), requestedStart);

  const sessionCache = bindSessionCache(repoRoot, session);
  if (sessionCache) {
    const cached = sessionCache.getRange(decision.relativePath, requestedStart, requestedEnd);
    if (cached) {
      return {
        path: cached.path,
        startLine: cached.startLine,
        endLine: cached.endLine,
        totalLines: cached.totalLines,
        content: cached.content,
        sha256: cached.fileSha,
        cacheHit: true,
      };
    }
  }

  const bytes = readFileSync(decision.absolutePath);
  if (binary(bytes)) throw new Error('binary files are not supported');
  const raw = bytes.toString('utf-8');
  const lines = raw.split(/\r?\n/);
  const resolvedStart = Math.min(Math.max(Math.trunc(startLine), 1), Math.max(lines.length, 1));
  const resolvedEnd = Math.min(Math.max(Math.trunc(endLine), resolvedStart), lines.length);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const content = lines
    .slice(resolvedStart - 1, resolvedEnd)
    .map((line, index) => `${resolvedStart + index}: ${line}`)
    .join('\n');
  if (sessionCache) {
    sessionCache.putRange({
      path: decision.relativePath,
      fileSha: sha256,
      startLine: resolvedStart,
      endLine: resolvedEnd,
      content,
      totalLines: lines.length,
      bytes: Buffer.byteLength(content, 'utf8'),
    });
  }
  return {
    path: decision.relativePath,
    startLine: resolvedStart,
    endLine: resolvedEnd,
    totalLines: lines.length,
    sha256,
    content,
    cacheHit: false,
  };
}

export function clearGitSnapshotCacheForTest(): void {
  gitSnapshotCache.clear();
  gitSnapshotInFlight.clear();
  gitSnapshotInvalidationEpoch.clear();
  gitSnapshotPerformance.cacheHits = 0;
  gitSnapshotPerformance.refreshes = 0;
  gitSnapshotPerformance.subprocesses = 0;
}

export function gitSnapshotPerformanceSnapshot(): GitSnapshotPerformanceSnapshot {
  return { ...gitSnapshotPerformance };
}

async function bindSessionCacheAsync(
  repoRoot: string,
  session?: RepositoryReadSession,
): Promise<RepositorySessionCache | null> {
  if (!session?.sessionId || !session.repoId || !session.checkoutId) return null;
  const sampled = await cachedGitIdentityAsync(repoRoot);
  const identity: SessionIdentity = {
    repoId: session.repoId,
    checkoutId: session.checkoutId,
    branch: sampled.branch,
    head: sampled.head,
    workingTreeFingerprint:
      sampled.workingTreeFingerprint ??
      createHash('sha256')
        .update(`${sampled.head ?? ''}\n${sampled.branch ?? ''}`)
        .digest('hex')
        .slice(0, 24),
  };
  return getOrCreateSessionCache(session.sessionId, repoRoot, identity);
}

/** Async Git snapshot for MCP hot paths; concurrent cold reads share one refresh. */
export async function gitSnapshotAsync(repoRoot: string, session?: RepositoryReadSession): Promise<GitSnapshotResult> {
  const root = resolve(repoRoot);
  const sessionCache = await bindSessionCacheAsync(root, session);
  if (sessionCache) {
    const hit = sessionCache.getGitSnapshot();
    if (hit && typeof hit === 'object') {
      gitSnapshotPerformance.cacheHits += 1;
      return hit as GitSnapshotResult;
    }
  }

  const now = Date.now();
  const cached = gitSnapshotCache.get(root);
  if (cached && now - cached.createdAt <= GIT_SNAPSHOT_CACHE_TTL_MS) {
    gitSnapshotPerformance.cacheHits += 1;
    if (sessionCache) sessionCache.putGitSnapshot(cached.value);
    return cached.value;
  }

  const existing = gitSnapshotInFlight.get(root);
  if (existing) {
    gitSnapshotPerformance.cacheHits += 1;
    const value = await existing;
    if (sessionCache) sessionCache.putGitSnapshot(value);
    return value;
  }

  const epoch = gitSnapshotInvalidationEpoch.get(root) ?? 0;
  const refresh = (async (): Promise<GitSnapshotResult> => {
    gitSnapshotPerformance.refreshes += 1;
    const identity = await cachedGitIdentityAsync(root);
    let status = identity.snapshotStatus;
    if (status === undefined) {
      gitSnapshotPerformance.subprocesses += 1;
      const statusResult = await runBoundedChild('git', ['status', '--short', '--branch'], {
        cwd: root,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      });
      status =
        statusResult.status === 0 && !statusResult.timedOut && !statusResult.failureCode
          ? statusResult.stdout.trim()
          : statusResult.error || statusResult.stderr.trim();
    }
    const changeLines = status.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('##'));
    const dirty = identity.snapshotStatus !== undefined ? identity.dirty : changeLines.length > 0;
    const hasWorktreeDiff = changeLines.some((line) => {
      const code = line.slice(0, 2);
      return code !== '??' && code !== '!!' && code.length === 2 && code[1] !== ' ';
    });
    let diffStat = '';
    if (hasWorktreeDiff) {
      gitSnapshotPerformance.subprocesses += 1;
      const diffResult = await runBoundedChild('git', ['diff', '--stat'], {
        cwd: root,
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
      });
      diffStat =
        diffResult.status === 0 && !diffResult.timedOut && !diffResult.failureCode
          ? diffResult.stdout.trim()
          : diffResult.error || diffResult.stderr.trim();
    }
    const value: GitSnapshotResult = {
      branch: identity.branch,
      head: identity.head,
      status,
      diffStat,
      dirty,
    };
    if ((gitSnapshotInvalidationEpoch.get(root) ?? 0) === epoch) {
      gitSnapshotCache.set(root, { createdAt: Date.now(), value });
      pruneGitSnapshotCache();
    }
    return value;
  })();

  gitSnapshotInFlight.set(root, refresh);
  try {
    const value = await refresh;
    if (sessionCache) sessionCache.putGitSnapshot(value);
    return value;
  } finally {
    if (gitSnapshotInFlight.get(root) === refresh) gitSnapshotInFlight.delete(root);
  }
}

export function gitSnapshot(repoRoot: string, session?: RepositoryReadSession): GitSnapshotResult {
  const sessionCache = bindSessionCache(repoRoot, session);
  if (sessionCache) {
    const hit = sessionCache.getGitSnapshot();
    if (hit && typeof hit === 'object') {
      gitSnapshotPerformance.cacheHits += 1;
      return hit as GitSnapshotResult;
    }
  }
  const cached = gitSnapshotCache.get(repoRoot);
  const now = Date.now();
  if (cached && now - cached.createdAt <= GIT_SNAPSHOT_CACHE_TTL_MS) {
    gitSnapshotPerformance.cacheHits += 1;
    if (sessionCache) sessionCache.putGitSnapshot(cached.value);
    return cached.value;
  }
  gitSnapshotPerformance.refreshes += 1;
  // Reuse the identity sampled by controller_context (or sample it once here)
  // and keep only the two outputs unique to the full snapshot.
  const identity = cachedGitIdentity(repoRoot);
  let status = identity.snapshotStatus;
  if (status === undefined) {
    gitSnapshotPerformance.subprocesses += 1;
    const statusResult = runProcess('git', ['status', '--short', '--branch'], {
      cwd: repoRoot,
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    status = statusResult.ok ? statusResult.stdout.trim() : statusResult.error || statusResult.stderr.trim();
  }
  const changeLines = status.split(/\r?\n/).filter((line) => line.trim() && !line.startsWith('##'));
  const dirty = identity.snapshotStatus !== undefined ? identity.dirty : changeLines.length > 0;
  // `git diff --stat` reports only worktree (unstaged/unmerged) changes. For a
  // clean, untracked-only, or staged-only status its output is guaranteed empty,
  // so avoid spawning a second Git process just to rediscover that fact.
  const hasWorktreeDiff = changeLines.some((line) => {
    const code = line.slice(0, 2);
    return code !== '??' && code !== '!!' && code.length === 2 && code[1] !== ' ';
  });
  let diffStat = '';
  if (hasWorktreeDiff) {
    gitSnapshotPerformance.subprocesses += 1;
    const diffResult = runProcess('git', ['diff', '--stat'], {
      cwd: repoRoot,
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    });
    diffStat = diffResult.ok ? diffResult.stdout.trim() : diffResult.error || diffResult.stderr.trim();
  }
  const value: GitSnapshotResult = {
    branch: identity.branch,
    head: identity.head,
    status,
    diffStat,
    dirty,
  };
  gitSnapshotCache.set(repoRoot, { createdAt: now, value });
  pruneGitSnapshotCache();
  if (sessionCache) sessionCache.putGitSnapshot(value);
  return value;
}

export function gitDiff(
  repoRoot: string,
  path?: string,
  maxBytes = 128 * 1024,
): { path?: string; diff: string; truncated: boolean } {
  const args = ['diff', '--'];
  if (path?.trim()) args.push(path.trim());
  const result = runProcess('git', args, { cwd: repoRoot, timeoutMs: 20_000, maxOutputBytes: maxBytes });
  if (!result.ok && result.status !== 0) throw new Error(result.error || result.stderr || 'git diff failed');
  return { path: path?.trim() || undefined, diff: result.stdout, truncated: result.stdout.length >= maxBytes };
}
