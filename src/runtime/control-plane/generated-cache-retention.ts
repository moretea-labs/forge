import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, lstatSync, opendirSync, readdirSync, realpathSync, readFileSync, rmSync, statfsSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { repositoryControllerRoot } from '../../effects/controller-home';
import { stableCheckoutId } from '../../core/repository/identity';
import { measureReclaimablePath } from './lifecycle-retention-metrics';
import {
  assertOwnedResourceCleanupTarget,
  getOwnedResource,
  listOwnedResources,
  markOwnedResourceCleaned,
  recordOwnedResource,
  ownedFilesystemIdentityFingerprint,
  type OwnedResource,
} from '../../../packages/kernel/identity/api/index';
import { fixedShellWrapperCommand, shellSegments, shellWordsPreservingQuotes } from '../../core/shell-command';

const DEFAULT_GENERATED_CACHE_GRACE_MS = 6 * 60 * 60_000;
const DEFAULT_IOS_XCODE_CACHE_GRACE_MS = 60 * 60_000;
const DEFAULT_BROWSER_UPLOAD_GRACE_MS = 24 * 60 * 60_000;
const DEFAULT_BROWSER_SCREENSHOT_GRACE_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_BROWSER_ARTIFACT_ACTIVE_GRACE_MS = 60 * 60_000;
const DEFAULT_SCAN_BUDGET = 1_000;
const DEFAULT_REMOVAL_BUDGET = 8;
const DEFAULT_BROWSER_ARTIFACT_SCAN_BUDGET = 1_000;
const DEFAULT_BROWSER_ARTIFACT_REMOVAL_BUDGET = 16;

export interface GeneratedCacheRetentionOptions {
  nowMs?: number;
  graceMs?: number;
  maxEntries?: number;
  maxRemovals?: number;
  processCommands?: string[];
  rootStartIndex?: number;
  scanStartIndex?: number;
}

export interface GeneratedCacheRetentionReport {
  /** Bounded per-class accounting; retained = scanned - removed. Bytes are logical, not disk-free delta. */
  byClass: Record<
    string,
    { scanned: number; eligible: number; retained: number; removed: number; reclaimedBytes: number }
  >;
  /** Observed statfs available-byte delta on the report root's filesystem; concurrent I/O is not attributable to cleanup. */
  filesystemAvailableBytesDelta?: number | null;
  inspected: number;
  eligible: number;
  removedPaths: string[];
  /** Logical file bytes in removed paths with a complete bounded scan; not disk-free delta. */
  reclaimedBytes: number;
  /** Successfully removed paths whose size exceeded the bounded measurement. */
  unknownReclaimedByteCount: number;
  retainedPaths: string[];
  skippedByReason: Record<string, number>;
  errors: string[];
  budgetExhausted: boolean;
}

export interface GeneratedCacheRepositoryRootSet {
  canonicalRoot: string;
  checkouts: ReadonlyArray<{
    localRoot: string;
    worktree: boolean;
    lifecycle?: 'active' | 'removed' | 'archived';
  }>;
}

export interface GeneratedCacheRepositoryCheckoutSet {
  repoId: string;
  canonicalRoot: string;
  checkouts: ReadonlyArray<{
    checkoutId: string;
    localRoot: string;
    canonicalRoot: string;
    worktree: boolean;
    lifecycle?: 'active' | 'removed' | 'archived';
  }>;
}

export interface GeneratedCacheRepositoryRetentionOptions extends GeneratedCacheRetentionOptions {
  controllerHome: string;
}

export interface RepositoryGeneratedCacheRetentionReport extends GeneratedCacheRetentionReport {
  rootsInspected: number;
  /** Per-root statfs delta during that root's cleanup window; roots on one volume are sequential observations, not independent totals. */
  filesystemAvailableBytesDeltaByRoot: Record<string, number | null>;
}

export type BrowserDisposableArtifactKind = 'screenshots' | 'downloads' | 'diagnostics';

export interface BrowserArtifactRetentionOptions {
  nowMs?: number;
  activeGraceMs?: number;
  graceMs?: number;
  maxEntries?: number;
  maxRemovals?: number;
  maxCountPerClass?: number;
  maxBytesPerClass?: number;
}

export interface BrowserArtifactClassRetentionReport {
  inspected: number;
  eligible: number;
  removedCount: number;
  removedBytes: number;
  retainedCount: number;
  totalBytesBefore: number;
  totalBytesAfter: number;
  overCapacity: boolean;
  blockers: string[];
}

export interface BrowserArtifactRetentionReport {
  policyVersion: 'browser-disposable-artifact-retention-v1';
  inspected: number;
  removedPaths: string[];
  removedBytes: number;
  skippedByReason: Record<string, number>;
  errors: string[];
  budgetExhausted: boolean;
  classes: Record<BrowserDisposableArtifactKind, BrowserArtifactClassRetentionReport>;
}

export interface XCTestDeviceCleanupReport {
  attempted: boolean;
  removedDevices: number;
  skippedReason?: string;
  error?: string;
}

interface Candidate {
  path: string;
  cacheRoot?: string;
  kind:
    | 'forge_ios_derived_data'
    | 'forge_ios_derived_data_sibling'
    | 'project_build_derived_data'
    | 'toolchain_scan'
    | 'swiftpm_build'
    | 'cargo_build'
    | 'next_build'
    | 'harness_derived_data'
    | 'repo_harness_derived_data'
    | 'tmp_derived_data'
    | 'forge_browser_upload'
    | 'forge_browser_screenshot';
}

function increment(counts: Record<string, number>, reason: string): void {
  counts[reason] = (counts[reason] ?? 0) + 1;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function pathInside(root: string, path: string): boolean {
  const base = canonical(root);
  const target = canonical(path);
  const rel = relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function collectProcessCommands(): string[] | undefined {
  try {
    return execFileSync('ps', ['-axo', 'command='], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 2 * 1024 * 1024,
    })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    // Missing process evidence is not proof that a cache is idle.
    return undefined;
  }
}

function commandReferencesPath(commands: readonly string[], repoRoot: string, path: string): boolean {
  const rawAbsolute = resolve(path);
  const canonicalAbsolute = canonical(path);
  const rawRelative = relative(resolve(repoRoot), rawAbsolute).replace(/\\/g, '/');
  const canonicalRelative = relative(canonical(repoRoot), canonicalAbsolute).replace(/\\/g, '/');
  return commands.some(
    (command) =>
      command.includes(rawAbsolute) ||
      command.includes(canonicalAbsolute) ||
      (rawRelative && command.includes(rawRelative)) ||
      (canonicalRelative && command.includes(canonicalRelative)),
  );
}

function hasSymlinkAncestor(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) return true;
  let current = resolve(root);
  try {
    for (const part of rel.split(sep)) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function containsTrackedFiles(repoRoot: string, path: string): boolean {
  const rel = relative(resolve(repoRoot), resolve(path));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) return true;
  try {
    const output = execFileSync('git', ['-C', repoRoot, 'ls-files', '--', rel], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 256 * 1024,
    });
    return output.trim().length > 0;
  } catch {
    // If repository identity cannot be proven, fail closed.
    return true;
  }
}

const REBUILDABLE_XCODE_CHILDREN = [
  'Build',
  'ModuleCache.noindex',
  'Index.noindex',
  'CompilationCache.noindex',
  'SDKExplicitPrecompiledModules',
  'SDKStatCaches.noindex',
] as const;

function rotatedEntries(root: string, round: number) {
  try {
    const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) =>
      String(a.name).localeCompare(String(b.name)),
    );
    if (entries.length > 1) {
      const offset = ((Math.trunc(round) % entries.length) + entries.length) % entries.length;
      entries.push(...entries.splice(0, offset));
    }
    return entries;
  } catch {
    return [];
  }
}

function directChildDirectories(
  root: string,
  predicate: (name: string) => boolean,
  budget: { remaining: number },
  round = 0,
): string[] {
  const found: string[] = [];
  if (budget.remaining <= 0) return found;
  for (const entry of rotatedEntries(root, round)) {
    if (budget.remaining <= 0) break;
    budget.remaining -= 1;
    if (entry.isDirectory() && predicate(String(entry.name))) found.push(join(root, String(entry.name)));
  }
  return found;
}

// iOS cache buckets share a directory with non-cache entries (the canonical
// `DerivedData` root, worktree scratch dirs). Rotate only entries that are valid
// Xcode cache roots RIGHT NOW, so a cleaned or invalid bucket cannot consume the
// bounded budget and pin the rotation.
function directChildValidCacheRoots(
  root: string,
  predicate: (name: string) => boolean,
  budget: { remaining: number },
  round = 0,
): string[] {
  const found: string[] = [];
  if (budget.remaining <= 0) return found;
  let entries: import('fs').Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  const valid = entries
    .filter((entry) => entry.isDirectory() && predicate(String(entry.name)))
    .map((entry) => join(root, String(entry.name)))
    .filter(isXcodeCacheRoot)
    .sort((left, right) => left.localeCompare(right));
  if (valid.length > 1) {
    const offset = ((Math.trunc(round) % valid.length) + valid.length) % valid.length;
    valid.push(...valid.splice(0, offset));
  }
  for (const path of valid) {
    if (budget.remaining <= 0) break;
    budget.remaining -= 1;
    found.push(path);
  }
  return found;
}

function directChildFiles(root: string, budget: { remaining: number }): string[] {
  const found: string[] = [];
  if (budget.remaining <= 0) return found;
  for (const entry of rotatedEntries(root, 0)) {
    if (budget.remaining <= 0) break;
    budget.remaining -= 1;
    if (entry.isFile()) found.push(join(root, String(entry.name)));
  }
  return found;
}

function isXcodeCacheRoot(root: string): boolean {
  try {
    const info = lstatSync(join(root, 'info.plist'));
    return (
      info.isFile() &&
      !info.isSymbolicLink() &&
      REBUILDABLE_XCODE_CHILDREN.some((name) => {
        try {
          const stat = lstatSync(join(root, name));
          return stat.isDirectory() && !stat.isSymbolicLink();
        } catch {
          return false;
        }
      })
    );
  } catch {
    return false;
  }
}

function nestedDerivedDataDirectories(
  root: string,
  maxDepth: number,
  budget: { remaining: number },
  round: number,
): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number, visitRound: number): void => {
    if (depth > maxDepth || budget.remaining <= 0) return;
    // Rotate only traversable directories. Evidence file cardinality must not
    // consume the cache discovery budget or delay fair selection of siblings.
    const entries = rotatedEntries(dir, 0).filter((entry) => {
      const name = String(entry.name);
      return (
        entry.isDirectory() &&
        !['.git', 'node_modules', 'SourcePackages', 'Logs', ...REBUILDABLE_XCODE_CHILDREN].includes(name) &&
        !name.endsWith('.xcresult')
      );
    });
    if (entries.length > 1) {
      const offset = ((Math.trunc(visitRound) % entries.length) + entries.length) % entries.length;
      entries.push(...entries.splice(0, offset));
    }
    const childRound = Math.floor(visitRound / Math.max(1, entries.length));
    for (const entry of entries) {
      if (budget.remaining <= 0) return;
      budget.remaining -= 1;
      const path = join(dir, String(entry.name));
      if (isXcodeCacheRoot(path)) found.push(path);
      else visit(path, depth + 1, childRound);
    }
  };
  visit(root, 0, round);
  return found;
}

function regularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function directoryNotSymlink(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function filesystemAvailableBytes(path: string): number | null {
  try {
    const stats = statfsSync(path);
    const bytes = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

function nextBuildManifestValid(project: string): boolean {
  const path = join(project, 'package.json');
  if (!regularFile(path)) return false;
  try {
    if (lstatSync(path).size > 128 * 1024) return false;
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return typeof (manifest.dependencies?.next ?? manifest.devDependencies?.next) === 'string';
  } catch {
    return false;
  }
}

function verifiedToolchainCandidate(candidate: Candidate): boolean {
  if (!candidate.cacheRoot) return false;
  const project = dirname(candidate.cacheRoot);
  if (candidate.kind === 'swiftpm_build') {
    if (!regularFile(join(project, 'Package.swift'))) return false;
    if (!['debug', 'release'].includes(basename(candidate.path))) return false;
    if (!directoryNotSymlink(candidate.cacheRoot)) return false;
    return ['Modules', 'build.db', 'description.json'].some((name) => existsSync(join(candidate.path, name)));
  }
  if (candidate.kind === 'cargo_build') {
    return (
      regularFile(join(project, 'Cargo.toml')) &&
      regularFile(join(candidate.cacheRoot, 'CACHEDIR.TAG')) &&
      ['debug', 'release'].includes(basename(candidate.path)) &&
      directoryNotSymlink(join(candidate.path, 'deps')) &&
      directoryNotSymlink(join(candidate.path, '.fingerprint'))
    );
  }
  if (candidate.kind === 'next_build') {
    return (
      nextBuildManifestValid(project) &&
      candidate.path === join(candidate.cacheRoot, 'cache') &&
      regularFile(join(candidate.cacheRoot, 'BUILD_ID'))
    );
  }
  return false;
}

function registeredCheckoutIdentityMatches(
  repository: GeneratedCacheRepositoryCheckoutSet,
  checkout: GeneratedCacheRepositoryCheckoutSet['checkouts'][number],
): boolean {
  try {
    const root = resolve(checkout.localRoot);
    const canonicalRoot = realpathSync(root);
    if (
      !checkout.checkoutId ||
      checkout.worktree !== true ||
      canonicalRoot !== checkout.canonicalRoot ||
      checkout.checkoutId !== stableCheckoutId(repository.repoId, canonicalRoot) ||
      lstatSync(root).isSymbolicLink() ||
      !lstatSync(root).isDirectory()
    )
      return false;
    const topLevel = realpathSync(
      execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        timeout: 2_000,
        maxBuffer: 8 * 1024,
      }).trim(),
    );
    if (topLevel !== canonicalRoot) return false;
    const checkoutCommon = realpathSync(
      execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8',
        timeout: 2_000,
        maxBuffer: 8 * 1024,
      }).trim(),
    );
    const repositoryCommon = realpathSync(
      execFileSync('git', ['-C', repository.canonicalRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8',
        timeout: 2_000,
        maxBuffer: 8 * 1024,
      }).trim(),
    );
    return checkoutCommon === repositoryCommon;
  } catch {
    return false;
  }
}

function ownedWorktreeIdentityMatches(
  repository: GeneratedCacheRepositoryCheckoutSet,
  checkout: GeneratedCacheRepositoryCheckoutSet['checkouts'][number],
  resources: readonly OwnedResource[],
): boolean {
  const root = canonical(checkout.canonicalRoot);
  const matches = resources.filter(
    (resource) =>
      resource.kind === 'worktree' &&
      (canonical(resource.targetRef) === root ||
        (resource.locator?.kind === 'filesystem_path' && canonical(resource.locator.value) === root)),
  );
  if (matches.length === 0) return true;
  if (matches.length !== 1) return false;
  const resource = matches[0]!;
  if (
    resource.provenance.repoId !== repository.repoId ||
    resource.targetRef !== checkout.canonicalRoot ||
    resource.locator?.kind !== 'filesystem_path' ||
    resource.locator.value !== checkout.canonicalRoot ||
    !resource.ownerForgeInstanceId ||
    !resource.identityFingerprint
  )
    return false;
  try {
    return (
      ownedFilesystemIdentityFingerprint(resource.ownerForgeInstanceId, resource.locator.value) ===
      resource.identityFingerprint
    );
  } catch {
    return false;
  }
}

function cleanIntegratedWorktree(root: string, canonicalRoot: string): boolean {
  try {
    const status = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=normal'], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 128 * 1024,
    });
    if (status.trim() !== '') return false;
    const head = execFileSync('git', ['-C', canonicalRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', 'HEAD', head], {
      stdio: 'ignore',
      timeout: 2_000,
    });
    return true;
  } catch {
    return false;
  }
}

function generatedToolchainCandidates(root: string, budget: { remaining: number }, round: number): Candidate[] {
  const found: Candidate[] = [];
  const projectRoots = [root];
  // Discover bounded project roots, including apps/desktop-native/bridge and
  // integrations/<package>. Never follow symlinks, node_modules or worktrees.
  for (const namespace of ['apps', 'integrations', 'packages']) {
    const parents = directChildDirectories(join(root, namespace), () => true, budget, round);
    for (const parent of parents) {
      projectRoots.push(parent);
      projectRoots.push(
        ...directChildDirectories(
          parent,
          (name) => !['.git', '.build', '.next', 'target', 'node_modules', 'build', 'dist'].includes(name),
          budget,
          round,
        ),
      );
    }
  }
  if (projectRoots.length > 1) {
    const offset = ((Math.trunc(round) % projectRoots.length) + projectRoots.length) % projectRoots.length;
    projectRoots.push(...projectRoots.splice(0, offset));
  }
  for (const project of projectRoots) {
    if (budget.remaining <= 0) break;
    const swiftRoot = join(project, '.build');
    if (regularFile(join(project, 'Package.swift')) && !hasSymlinkAncestor(root, swiftRoot) && existsSync(swiftRoot)) {
      for (const variant of directChildDirectories(
        swiftRoot,
        (name) => name === 'debug' || name === 'release' || /^[a-z0-9_]+-apple-(macosx|ios[a-z]*)$/.test(name),
        budget,
        round,
      )) {
        const configurations =
          basename(variant) === 'debug' || basename(variant) === 'release'
            ? [variant]
            : directChildDirectories(variant, (name) => name === 'debug' || name === 'release', budget, round);
        for (const output of configurations) {
          if (!regularFile(join(project, 'Package.swift'))) continue;
          if (
            !existsSync(join(output, 'Modules')) &&
            !existsSync(join(output, 'build.db')) &&
            !existsSync(join(output, 'description.json'))
          )
            continue;
          found.push({ kind: 'swiftpm_build', path: output, cacheRoot: swiftRoot });
        }
      }
    }
    const cargoRoot = join(project, 'target');
    if (
      regularFile(join(project, 'Cargo.toml')) &&
      regularFile(join(cargoRoot, 'CACHEDIR.TAG')) &&
      !hasSymlinkAncestor(root, cargoRoot)
    ) {
      for (const output of directChildDirectories(
        cargoRoot,
        (name) => name === 'debug' || name === 'release',
        budget,
        round,
      )) {
        if (existsSync(join(output, '.fingerprint')) && existsSync(join(output, 'deps'))) {
          found.push({ kind: 'cargo_build', path: output, cacheRoot: cargoRoot });
        }
      }
    }
    const nextRoot = join(project, '.next');
    const nextCache = join(nextRoot, 'cache');
    // Server/chunk output in .next may serve a live deployment: only its
    // documented rebuildable cache subdirectory is disposable.
    if (
      regularFile(join(nextRoot, 'BUILD_ID')) &&
      nextBuildManifestValid(project) &&
      directoryNotSymlink(nextCache) &&
      !hasSymlinkAncestor(root, nextCache) &&
      budget.remaining > 0
    ) {
      budget.remaining -= 1;
      found.push({ kind: 'next_build', path: nextCache, cacheRoot: nextRoot });
    }
  }
  return found;
}

function toolchainProcessActive(commands: readonly string[], candidate: Candidate): boolean {
  const executable =
    candidate.kind === 'swiftpm_build'
      ? /(?:^|[\s/])(?:swiftc|swift-frontend|swift|xcodebuild)(?:\s|$)/
      : candidate.kind === 'cargo_build'
        ? /(?:^|[\s/])(?:cargo|rustc|rustdoc)(?:\s|$)/
        : /(?:^|[\s/])(?:next|next-server)(?:\s|$)/;
  // ps does not reliably expose cwd. A language compiler without an exact
  // checkout path is not proof that this particular build output is idle.
  return commands.some((command) => executable.test(command));
}

function discoverCandidates(
  repoRoot: string,
  maxEntries: number,
  scanRound: number,
): { candidates: Candidate[]; inspected: number; truncated: boolean } {
  const root = resolve(repoRoot);
  const budget = { remaining: Math.max(1, maxEntries) };
  const initial = budget.remaining;
  const candidates: Candidate[] = [];
  // Preserve browser staging priority. Cache namespace and nested entry rotations
  // use independent visit ordinals, so protected early entries cannot starve peers.
  for (const path of directChildFiles(join(root, '.forge', 'browser', 'uploads'), budget))
    candidates.push({ path, kind: 'forge_browser_upload' });
  for (const path of directChildFiles(join(root, '.forge', 'browser', 'screenshots'), budget))
    candidates.push({ path, kind: 'forge_browser_screenshot' });
  const namespaces: Array<{ root: string; kind: Candidate['kind']; depth?: number }> = [
    { root: join(root, '.forge', 'ios', 'DerivedData'), kind: 'forge_ios_derived_data' },
    { root: join(root, 'build'), kind: 'project_build_derived_data' },
    { root, kind: 'toolchain_scan' },
    { root: join(root, '.ai', 'harness'), kind: 'harness_derived_data' },
    { root: join(root, '.repo-harness'), kind: 'repo_harness_derived_data', depth: 5 },
    { root: join(root, '.tmp'), kind: 'tmp_derived_data', depth: 6 },
  ];
  const offset = ((Math.trunc(scanRound) % namespaces.length) + namespaces.length) % namespaces.length;
  namespaces.push(...namespaces.splice(0, offset));
  const entryRound = Math.floor(scanRound / namespaces.length);
  for (const namespace of namespaces) {
    if (namespace.kind === 'toolchain_scan') {
      candidates.push(...generatedToolchainCandidates(root, budget, entryRound));
      continue;
    }
    const iosNamespace = namespace.kind === 'forge_ios_derived_data';
    const projectBuildNamespace = namespace.kind === 'project_build_derived_data';
    const roots: Array<{ path: string; kind: Candidate['kind']; matches: (name: string) => boolean }> = iosNamespace
      ? [
          { path: namespace.root, kind: namespace.kind, matches: () => true },
          {
            path: join(root, '.forge', 'ios'),
            kind: 'forge_ios_derived_data_sibling',
            matches: (name) => name.startsWith('DerivedData-') && name.length > 'DerivedData-'.length,
          },
        ]
      : projectBuildNamespace
        ? [
            {
              path: namespace.root,
              kind: namespace.kind,
              matches: (name) => name === 'DerivedData' || name.startsWith('DerivedData-'),
            },
          ]
        : [{ path: namespace.root, kind: namespace.kind, matches: () => true }];
    // Keep the existing namespace rotation stable; alternate iOS bucket priority
    // so a busy nested DerivedData directory cannot starve sibling caches. The
    // entry ordinal advances once per priority cycle, independently of the
    // parity bit, so an even-length bucket list still visits every entry.
    const groupRound = iosNamespace ? Math.floor(entryRound / 2) : entryRound;
    if (roots.length > 1 && entryRound % 2 === 1) roots.reverse();
    for (const group of roots) {
      const cacheRoots =
        namespace.depth === undefined
          ? iosNamespace || projectBuildNamespace
            ? directChildValidCacheRoots(group.path, group.matches, budget, groupRound)
            : directChildDirectories(group.path, group.matches, budget, groupRound).filter(isXcodeCacheRoot)
          : nestedDerivedDataDirectories(group.path, namespace.depth, budget, groupRound);
      for (const cacheRoot of cacheRoots) {
        // Never remove the bucket: Logs, results, SourcePackages and unknown files
        // are evidence/dependencies, not disposable build cache.
        for (const name of REBUILDABLE_XCODE_CHILDREN) {
          const path = join(cacheRoot, name);
          if (existsSync(path)) candidates.push({ path, kind: group.kind, cacheRoot });
        }
      }
    }
  }
  return { candidates, inspected: initial - budget.remaining, truncated: budget.remaining <= 0 };
}

function retentionGraceMs(candidate: Candidate, explicitGraceMs: number | undefined): number {
  if (explicitGraceMs !== undefined) return Math.max(60_000, Math.floor(explicitGraceMs));
  if (candidate.kind === 'forge_ios_derived_data' || candidate.kind === 'forge_ios_derived_data_sibling') {
    return DEFAULT_IOS_XCODE_CACHE_GRACE_MS;
  }
  if (candidate.kind === 'forge_browser_upload') return DEFAULT_BROWSER_UPLOAD_GRACE_MS;
  if (candidate.kind === 'forge_browser_screenshot') return DEFAULT_BROWSER_SCREENSHOT_GRACE_MS;
  return DEFAULT_GENERATED_CACHE_GRACE_MS;
}

function candidateOwnedRoot(repoRoot: string, candidate: Candidate): string {
  switch (candidate.kind) {
    case 'forge_ios_derived_data':
      return join(repoRoot, '.forge', 'ios', 'DerivedData');
    case 'forge_ios_derived_data_sibling':
      return join(repoRoot, '.forge', 'ios');
    case 'project_build_derived_data':
      return join(repoRoot, 'build');
    case 'toolchain_scan':
    case 'swiftpm_build':
    case 'cargo_build':
    case 'next_build':
      return repoRoot;
    case 'harness_derived_data':
      return join(repoRoot, '.ai', 'harness');
    case 'repo_harness_derived_data':
      return join(repoRoot, '.repo-harness');
    case 'tmp_derived_data':
      return join(repoRoot, '.tmp');
    case 'forge_browser_upload':
      return join(repoRoot, '.forge', 'browser', 'uploads');
    case 'forge_browser_screenshot':
      return join(repoRoot, '.forge', 'browser', 'screenshots');
  }
}

/**
 * Reclaim only rebuildable DerivedData and bounded browser artifacts under
 * Forge-owned namespaces. Browser uploads are temporary staging (24 hours);
 * screenshots remain review evidence for seven days. Result bundles, logs,
 * profiles, downloads, edit-session metadata, and all tracked files remain
 * deliberately outside this cleanup surface.
 */
export function cleanupGeneratedRepositoryCaches(
  repoRoot: string,
  options: GeneratedCacheRetentionOptions = {},
): GeneratedCacheRetentionReport {
  const nowMs = options.nowMs ?? Date.now();
  const diskFreeBefore = filesystemAvailableBytes(repoRoot);
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_SCAN_BUDGET));
  let remainingRemovals = Math.max(1, Math.floor(options.maxRemovals ?? DEFAULT_REMOVAL_BUDGET));
  const commands = options.processCommands ?? collectProcessCommands();
  const discovered = discoverCandidates(repoRoot, maxEntries, options.scanStartIndex ?? 0);
  const report: GeneratedCacheRetentionReport = {
    inspected: discovered.inspected,
    byClass: {},
    filesystemAvailableBytesDelta: null,
    eligible: 0,
    removedPaths: [],
    reclaimedBytes: 0,
    unknownReclaimedByteCount: 0,
    retainedPaths: [],
    skippedByReason: {},
    errors: [],
    budgetExhausted: discovered.truncated,
  };

  const recordDiskFreeDelta = (): void => {
    const after = filesystemAvailableBytes(repoRoot);
    report.filesystemAvailableBytesDelta = diskFreeBefore === null || after === null ? null : after - diskFreeBefore;
  };
  if (commands === undefined) {
    report.errors.push('process_inventory_unavailable: generated-cache reclamation skipped');
    report.skippedByReason.process_inventory_unavailable = 1;
    recordDiskFreeDelta();
    return report;
  }
  for (const candidate of discovered.candidates) {
    let classReport = report.byClass[candidate.kind];
    if (!classReport) {
      classReport = { scanned: 0, eligible: 0, retained: 0, removed: 0, reclaimedBytes: 0 };
      report.byClass[candidate.kind] = classReport;
    }
    classReport.scanned += 1;
    classReport.retained += 1;
    const ownedRoot = candidateOwnedRoot(repoRoot, candidate);
    const fileCandidate = candidate.kind === 'forge_browser_upload' || candidate.kind === 'forge_browser_screenshot';
    try {
      const stat = lstatSync(candidate.path);
      if (
        (fileCandidate ? !stat.isFile() : !stat.isDirectory()) ||
        stat.isSymbolicLink() ||
        hasSymlinkAncestor(repoRoot, candidate.path) ||
        !pathInside(ownedRoot, candidate.path)
      ) {
        increment(report.skippedByReason, 'ownership_unproven');
        report.retainedPaths.push(relative(repoRoot, candidate.path));
        continue;
      }
      // Build tools rewrite files inside a stable output directory without
      // updating its parent mtime. Include bounded toolchain marker activity.
      const marker =
        candidate.kind === 'swiftpm_build' ? 'Modules' : candidate.kind === 'cargo_build' ? 'deps' : undefined;
      const markerMtime =
        marker && directoryNotSymlink(join(candidate.path, marker))
          ? lstatSync(join(candidate.path, marker)).mtimeMs
          : 0;
      const usedAt = Math.max(
        stat.mtimeMs,
        candidate.cacheRoot ? lstatSync(candidate.cacheRoot).mtimeMs : 0,
        markerMtime,
      );
      if (nowMs - usedAt < retentionGraceMs(candidate, options.graceMs)) {
        increment(report.skippedByReason, 'retention_grace');
        continue;
      }
      if (
        ['swiftpm_build', 'cargo_build', 'next_build'].includes(candidate.kind) &&
        !verifiedToolchainCandidate(candidate)
      ) {
        increment(report.skippedByReason, 'ownership_unproven');
        report.retainedPaths.push(relative(repoRoot, candidate.path));
        continue;
      }
      if (
        commandReferencesPath(commands, repoRoot, candidate.cacheRoot ?? candidate.path) ||
        (['swiftpm_build', 'cargo_build', 'next_build'].includes(candidate.kind) &&
          toolchainProcessActive(commands, candidate)) ||
        (candidate.cacheRoot &&
          commands.some(
            (command) =>
              /(?:^|[/\s])xcodebuild(?:\s|$)/.test(command) && !/(?:^|\s)-derivedDataPath(?:\s|=)/.test(command),
          ))
      ) {
        increment(report.skippedByReason, 'active_process');
        report.retainedPaths.push(relative(repoRoot, candidate.path));
        continue;
      }
      if (containsTrackedFiles(repoRoot, candidate.cacheRoot ?? candidate.path)) {
        increment(report.skippedByReason, 'tracked_content');
        report.retainedPaths.push(relative(repoRoot, candidate.path));
        continue;
      }
      report.eligible += 1;
      classReport.eligible += 1;
      if (remainingRemovals <= 0) {
        report.budgetExhausted = true;
        increment(report.skippedByReason, 'cleanup_budget_exhausted');
        continue;
      }
      // Recheck last-use immediately before removal: discovery and Git probes
      // may overlap a cache reuse that refreshed the bucket after our first stat.
      if (
        candidate.cacheRoot &&
        lstatSync(candidate.cacheRoot).mtimeMs !== usedAt &&
        nowMs - lstatSync(candidate.cacheRoot).mtimeMs < retentionGraceMs(candidate, options.graceMs)
      ) {
        increment(report.skippedByReason, 'retention_grace');
        continue;
      }
      if (
        ['swiftpm_build', 'cargo_build', 'next_build'].includes(candidate.kind) &&
        !verifiedToolchainCandidate(candidate)
      ) {
        increment(report.skippedByReason, 'ownership_unproven');
        continue;
      }
      // Size accounting must never turn cleanup into an unbounded tree walk or
      // claim exact reclaimed bytes when the scan was truncated.
      const measured = measureReclaimablePath(candidate.path);
      remainingRemovals -= 1;
      rmSync(candidate.path, { recursive: true, force: true });
      report.removedPaths.push(relative(repoRoot, candidate.path).replace(/\\/g, '/'));
      classReport.removed += 1;
      classReport.retained -= 1;
      if (measured.complete) classReport.reclaimedBytes += measured.bytes;
      if (measured.complete) report.reclaimedBytes += measured.bytes;
      else report.unknownReclaimedByteCount += 1;
    } catch (error) {
      report.errors.push(
        `${candidate.kind}:${relative(repoRoot, candidate.path)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  recordDiskFreeDelta();
  return report;
}

/**
 * Apply one policy to the canonical and registered linked checkouts. Revalidate
 * stable Checkout ID, shared Git common dir, optional Owner inode witness, and
 * clean/integrated source before scanning any linked root.
 */
export function cleanupGeneratedRepositoryCheckoutCaches(
  repository: GeneratedCacheRepositoryCheckoutSet,
  options: GeneratedCacheRepositoryRetentionOptions,
): RepositoryGeneratedCacheRetentionReport {
  const diskFreeBefore = filesystemAvailableBytes(repository.canonicalRoot);
  const { controllerHome, ...retentionOptions } = options;
  let remainingEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_SCAN_BUDGET));
  let remainingRemovals = Math.max(1, Math.floor(options.maxRemovals ?? DEFAULT_REMOVAL_BUDGET));
  const processCommands = options.processCommands ?? collectProcessCommands();
  const activeCheckouts = repository.checkouts.filter(
    (checkout) => checkout.worktree && (checkout.lifecycle ?? 'active') === 'active',
  );
  const roots = [repository.canonicalRoot, ...activeCheckouts.map((checkout) => checkout.localRoot)].filter(
    (root, index, values) => values.findIndex((item) => canonical(item) === canonical(root)) === index,
  );
  if (roots.length > 1) {
    const offset = ((Math.trunc(options.rootStartIndex ?? 0) % roots.length) + roots.length) % roots.length;
    roots.push(...roots.splice(0, offset));
  }
  const rawRoots = roots.map((root) => resolve(root));
  const canonicalRoots = roots.map((root) => canonical(root));
  const processCommandsForRoot = (root: string): string[] | undefined => {
    const rawRoot = resolve(root);
    const canonicalRoot = canonical(root);
    return processCommands?.filter((command) => {
      const referencedRootIndexes = rawRoots
        .map((candidate, index) =>
          command.includes(candidate) || command.includes(canonicalRoots[index]!) ? index : -1,
        )
        .filter((index) => index >= 0);
      if (referencedRootIndexes.length === 0) return true;
      return referencedRootIndexes.some(
        (index) => rawRoots[index] === rawRoot || canonicalRoots[index] === canonicalRoot,
      );
    });
  };

  const aggregate: RepositoryGeneratedCacheRetentionReport = {
    rootsInspected: 0,
    byClass: {},
    filesystemAvailableBytesDelta: null,
    filesystemAvailableBytesDeltaByRoot: {},
    inspected: 0,
    eligible: 0,
    removedPaths: [],
    reclaimedBytes: 0,
    unknownReclaimedByteCount: 0,
    retainedPaths: [],
    skippedByReason: {},
    errors: [],
    budgetExhausted: false,
  };

  const recordDiskFreeDelta = (): void => {
    const after = filesystemAvailableBytes(repository.canonicalRoot);
    aggregate.filesystemAvailableBytesDelta = diskFreeBefore === null || after === null ? null : after - diskFreeBefore;
  };
  if (processCommands === undefined) {
    aggregate.errors.push('process_inventory_unavailable: generated-cache reclamation skipped');
    aggregate.skippedByReason.process_inventory_unavailable = 1;
    recordDiskFreeDelta();
    return aggregate;
  }
  let ownedWorktreeResources: OwnedResource[] = [];
  let ownedWorktreeInventoryAvailable = true;
  try {
    ownedWorktreeResources = listOwnedResources(controllerHome, { kind: 'worktree' });
  } catch (error) {
    ownedWorktreeInventoryAvailable = false;
    aggregate.errors.push(
      `owned_resource_inventory_unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const skipRoot = (root: string, reason: string): void => {
    aggregate.rootsInspected += 1;
    aggregate.filesystemAvailableBytesDeltaByRoot[canonical(root)] = null;
    increment(aggregate.skippedByReason, reason);
  };
  for (const root of roots) {
    if (remainingEntries <= 0 || remainingRemovals <= 0) {
      aggregate.budgetExhausted = true;
      break;
    }
    if (canonical(root) !== canonical(repository.canonicalRoot)) {
      const matchingCheckouts = activeCheckouts.filter((checkout) => canonical(checkout.localRoot) === canonical(root));
      if (matchingCheckouts.length !== 1 || !registeredCheckoutIdentityMatches(repository, matchingCheckouts[0]!)) {
        skipRoot(root, 'checkout_identity_unproven');
        continue;
      }
      const checkout = matchingCheckouts[0]!;
      if (!ownedWorktreeInventoryAvailable) {
        skipRoot(root, 'owned_resource_inventory_unavailable');
        continue;
      }
      if (!ownedWorktreeIdentityMatches(repository, checkout, ownedWorktreeResources)) {
        skipRoot(root, 'owned_resource_identity_mismatch');
        continue;
      }
      if (!cleanIntegratedWorktree(root, repository.canonicalRoot)) {
        skipRoot(root, 'worktree_source_protected');
        continue;
      }
    }
    const report = cleanupGeneratedRepositoryCaches(root, {
      ...retentionOptions,
      processCommands: processCommandsForRoot(root),
      scanStartIndex: options.scanStartIndex ?? Math.floor((options.rootStartIndex ?? 0) / Math.max(1, roots.length)),
      maxEntries: remainingEntries,
      maxRemovals: remainingRemovals,
    });
    aggregate.rootsInspected += 1;
    aggregate.filesystemAvailableBytesDeltaByRoot[canonical(root)] = report.filesystemAvailableBytesDelta ?? null;
    aggregate.inspected += report.inspected;
    aggregate.eligible += report.eligible;
    for (const [kind, classReport] of Object.entries(report.byClass)) {
      let total = aggregate.byClass[kind];
      if (!total) {
        total = { scanned: 0, eligible: 0, retained: 0, removed: 0, reclaimedBytes: 0 };
        aggregate.byClass[kind] = total;
      }
      total.scanned += classReport.scanned;
      total.eligible += classReport.eligible;
      total.retained += classReport.retained;
      total.removed += classReport.removed;
      total.reclaimedBytes += classReport.reclaimedBytes;
    }
    aggregate.removedPaths.push(...report.removedPaths.map((path) => `${root}:${path}`));
    aggregate.reclaimedBytes += report.reclaimedBytes;
    aggregate.unknownReclaimedByteCount += report.unknownReclaimedByteCount;
    aggregate.retainedPaths.push(...report.retainedPaths.map((path) => `${root}:${path}`));
    for (const [reason, count] of Object.entries(report.skippedByReason)) {
      aggregate.skippedByReason[reason] = (aggregate.skippedByReason[reason] ?? 0) + count;
    }
    aggregate.errors.push(...report.errors.map((error) => `${root}:${error}`));
    remainingEntries = Math.max(0, remainingEntries - report.inspected);
    remainingRemovals = Math.max(0, remainingRemovals - report.removedPaths.length);
    aggregate.budgetExhausted ||= report.budgetExhausted;
  }
  if (remainingEntries <= 0 || remainingRemovals <= 0) aggregate.budgetExhausted = true;
  recordDiskFreeDelta();
  return aggregate;
}

/**
 * The producer records a filesystem-inode-bound OwnedResource only after Xcode
 * actually creates a result bundle. This is provenance, not deletion approval:
 * XCTest/review evidence remains retained until an explicit release policy.
 */
type XcodeEvidenceProcessCommand = {
  kind: 'argv' | 'shell';
  executable?: string;
  args?: string[];
  shellCommand?: string;
  cwd: string;
};

function nestedGitMarkerBetween(root: string, target: string): boolean {
  const repositoryRoot = resolve(root);
  let current = resolve(dirname(target));
  if (!pathInside(repositoryRoot, target)) return true;
  try {
    while (current !== repositoryRoot) {
      if (existsSync(join(current, '.git'))) return true;
      const parent = dirname(current);
      if (parent === current || !pathInside(repositoryRoot, current)) return true;
      current = parent;
    }
    return existsSync(join(target, '.git'));
  } catch {
    return true;
  }
}

function trustedIosTestEvidenceTarget(repoRoot: string, target: string): boolean {
  const repositoryRoot = canonical(repoRoot);
  const resolvedTarget = canonical(target);
  if (
    !basename(resolvedTarget).endsWith('.xcresult') ||
    !pathInside(repositoryRoot, resolvedTarget) ||
    !existsSync(resolvedTarget) ||
    hasSymlinkAncestor(repositoryRoot, resolvedTarget) ||
    containsTrackedFiles(repositoryRoot, resolvedTarget)
  )
    return false;
  try {
    const stat = lstatSync(resolvedTarget);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch {
    return false;
  }

  const canonicalResultRoot = resolve(repositoryRoot, '.forge', 'ios', 'test-results');
  if (dirname(resolvedTarget) === canonicalResultRoot) return true;

  const repoHarnessRoot = resolve(repositoryRoot, '.repo-harness');
  return pathInside(repoHarnessRoot, resolvedTarget) && !nestedGitMarkerBetween(repositoryRoot, resolvedTarget);
}

function literalXcodeResultBundleTarget(command: XcodeEvidenceProcessCommand): string | undefined {
  let cwd: string;
  try {
    cwd = realpathSync(command.cwd);
  } catch {
    return undefined;
  }

  const parseShell = (shell: string): string[] | undefined => {
    if (/[\`$<>\n\r*?{}]/.test(shell)) return undefined;
    const segments = shellSegments(shell);
    if (segments.length === 2) {
      const cd = shellWordsPreservingQuotes(segments[0]!);
      if (!shell.includes('&&') || /[;|]/.test(shell) || cd.length !== 2 || cd[0] !== 'cd') return undefined;
      const nextCwd = cd[1]!;
      if (nextCwd.startsWith('~') || nextCwd.split(/[\\/]/).includes('..')) return undefined;
      try {
        cwd = realpathSync(resolve(cwd, nextCwd));
      } catch {
        return undefined;
      }
      return shellWordsPreservingQuotes(segments[1]!);
    }
    if (segments.length !== 1) return undefined;
    return shellWordsPreservingQuotes(segments[0]!);
  };

  let words: string[] | undefined;
  if (command.kind === 'shell') {
    if (!command.shellCommand?.trim()) return undefined;
    words = parseShell(command.shellCommand);
  } else {
    const argv = [command.executable ?? '', ...(command.args ?? [])];
    if (!argv[0]) return undefined;
    const wrapped = fixedShellWrapperCommand(argv);
    words = wrapped ? parseShell(wrapped) : argv;
  }
  if (!words?.length) return undefined;
  if (basename(words[0] ?? '').toLowerCase() === 'xcrun' && words[1]?.toLowerCase() === 'xcodebuild') {
    words = words.slice(1);
  }
  if (basename(words[0] ?? '').toLowerCase() !== 'xcodebuild') return undefined;

  const indexes = words.flatMap((word, index) => (word === '-resultBundlePath' ? [index] : []));
  if (indexes.length !== 1) return undefined;
  const raw = words[indexes[0]! + 1];
  if (!raw || raw.startsWith('-') || raw.startsWith('~') || /[\0\r\n]/.test(raw)) return undefined;
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
}

/**
 * Post-terminal producer hook for Process Runtime. This authenticates only one
 * literal xcodebuild result path; scripts with substitution/compound effects
 * remain unowned rather than gaining cleanup authority by inference.
 */
export function recordProcessXcodeTestEvidenceOwner(input: {
  controllerHome: string;
  repoId: string;
  repoRoot: string;
  command: XcodeEvidenceProcessCommand;
  processId: string;
}): { recorded: boolean; resourceId?: string; reason?: string } {
  const resultBundlePath = literalXcodeResultBundleTarget(input.command);
  if (!resultBundlePath) return { recorded: false, reason: 'unsupported_or_dynamic_xcode_result_path' };
  return recordIosTestEvidenceOwner({
    controllerHome: input.controllerHome,
    repoId: input.repoId,
    repoRoot: input.repoRoot,
    resultBundlePath,
    producerRequestId: 'process:' + input.processId,
  });
}

export function iosTestEvidenceResourceId(repoId: string, resultPath: string): string {
  return (
    'ios-xcresult-' +
    createHash('sha256')
      .update(repoId + '\0' + canonical(resultPath))
      .digest('hex')
  );
}

export function recordIosTestEvidenceOwner(input: {
  controllerHome: string;
  repoId: string;
  repoRoot: string;
  resultBundlePath: string;
  producerRequestId: string;
}): { recorded: boolean; resourceId?: string; reason?: string } {
  const target = canonical(resolve(input.repoRoot, input.resultBundlePath));
  if (!trustedIosTestEvidenceTarget(input.repoRoot, target)) {
    return { recorded: false, reason: 'missing_or_untrusted_result_path' };
  }
  const record = recordOwnedResource(input.controllerHome, {
    resourceId: iosTestEvidenceResourceId(input.repoId, target),
    kind: 'temp_dir',
    targetRef: target,
    creator: 'forge:ios.xcode_test:' + input.producerRequestId,
    repoId: input.repoId,
    retentionIntent: 'persistent_until_explicit_release',
    cleanupCapable: true,
  });
  return { recorded: true, resourceId: record.resourceId };
}

function verifiedIosTestEvidenceOwner(controllerHome: string, repoId: string, path: string): OwnedResource | undefined {
  const target = canonical(path);
  const resource = getOwnedResource(controllerHome, iosTestEvidenceResourceId(repoId, target));
  if (
    !resource ||
    resource.provenance.repoId !== repoId ||
    !resource.provenance.creator.startsWith('forge:ios.xcode_test:') ||
    resource.retention.intent !== 'persistent_until_explicit_release'
  )
    return undefined;
  try {
    return assertOwnedResourceCleanupTarget(controllerHome, {
      resourceId: resource.resourceId,
      kind: 'temp_dir',
      targetRef: target,
      locator: { kind: 'filesystem_path', value: target },
    });
  } catch {
    return undefined;
  }
}

function hasVerifiedIosTestEvidenceOwner(controllerHome: string, repoId: string, path: string): boolean {
  return Boolean(verifiedIosTestEvidenceOwner(controllerHome, repoId, path));
}

/**
 * Read-only accounting for Forge's iOS test result namespace. A conventional
 * Xcode result filename is not an ownership receipt, so this deliberately
 * cannot authorize deletion: active review/evidence ownership may still reference
 * a bundle long after its last filesystem write.
 */
export interface IosTestEvidenceInventoryReport {
  policyVersion: 'ios-test-evidence-inventory-v1';
  inspectionOnly: true;
  rootsInspected: number;
  bundlesObserved: number;
  producerNamedBundles: number;
  ownershipUnverified: number;
  verifiedOwnerCount: number;
  observedBytesLowerBound: number;
  verifiedOwnerBytesLowerBound: number;
  unverifiedOwnerBytesLowerBound: number;
  incompleteSizeCount: number;
  oldestObservedAgeMs: number;
  budgetExhausted: boolean;
  errors: string[];
}

export function inspectRepositoryIosTestEvidence(
  repository: GeneratedCacheRepositoryRootSet,
  options: Pick<GeneratedCacheRetentionOptions, 'nowMs' | 'maxEntries' | 'rootStartIndex'> & {
    owner?: { controllerHome: string; repoId: string };
  } = {},
): IosTestEvidenceInventoryReport {
  const nowMs = options.nowMs ?? Date.now();
  let budget = Math.max(1, Math.floor(options.maxEntries ?? 4_096));
  const report: IosTestEvidenceInventoryReport = {
    policyVersion: 'ios-test-evidence-inventory-v1',
    inspectionOnly: true,
    rootsInspected: 0,
    bundlesObserved: 0,
    producerNamedBundles: 0,
    ownershipUnverified: 0,
    verifiedOwnerCount: 0,
    observedBytesLowerBound: 0,
    verifiedOwnerBytesLowerBound: 0,
    unverifiedOwnerBytesLowerBound: 0,
    incompleteSizeCount: 0,
    oldestObservedAgeMs: 0,
    budgetExhausted: false,
    errors: [],
  };
  const roots = [
    repository.canonicalRoot,
    ...repository.checkouts
      .filter((checkout) => checkout.worktree && (checkout.lifecycle ?? 'active') === 'active')
      .map((checkout) => checkout.localRoot),
  ].filter((root, index, values) => values.findIndex((item) => canonical(item) === canonical(root)) === index);
  if (roots.length > 1) {
    const offset = ((Math.trunc(options.rootStartIndex ?? 0) % roots.length) + roots.length) % roots.length;
    roots.push(...roots.splice(0, offset));
  }

  for (const root of roots) {
    if (budget <= 0) {
      report.budgetExhausted = true;
      break;
    }
    const evidenceRoot = join(root, '.forge', 'ios', 'test-results');
    if (!existsSync(evidenceRoot)) continue;
    if (hasSymlinkAncestor(root, evidenceRoot) || !pathInside(root, evidenceRoot)) {
      report.errors.push('untrusted_ios_test_evidence_root');
      continue;
    }
    let directory: ReturnType<typeof opendirSync>;
    try {
      directory = opendirSync(evidenceRoot);
    } catch (error) {
      report.errors.push('ios_test_evidence_scan_failed:' + (error instanceof Error ? error.message : String(error)));
      continue;
    }
    report.rootsInspected += 1;
    try {
      for (;;) {
        if (budget <= 0) {
          report.budgetExhausted = true;
          break;
        }
        const entry = directory.readSync();
        if (!entry) break;
        budget -= 1;
        const name = String(entry.name);
        if (!name.endsWith('.xcresult')) continue;
        const path = join(evidenceRoot, name);
        try {
          const stat = lstatSync(path);
          if (!entry.isDirectory() || !stat.isDirectory() || stat.isSymbolicLink()) {
            report.ownershipUnverified += 1;
            continue;
          }
          report.bundlesObserved += 1;
          const verifiedOwner = Boolean(
            options.owner && hasVerifiedIosTestEvidenceOwner(options.owner.controllerHome, options.owner.repoId, path),
          );
          if (verifiedOwner) report.verifiedOwnerCount += 1;
          else report.ownershipUnverified += 1;
          // A name matching iosXcodeTest's artifactStamp is not an
          // authenticated producer identity or retention grant.
          if (/^\d{8}T\d{6}Z-\d+-\d+-[A-Za-z0-9._-]+\.xcresult$/.test(name)) report.producerNamedBundles += 1;
          report.oldestObservedAgeMs = Math.max(report.oldestObservedAgeMs, Math.max(0, nowMs - stat.mtimeMs));
          if (budget <= 0) {
            report.budgetExhausted = true;
            report.incompleteSizeCount += 1;
            break;
          }
          const size = measureReclaimablePath(path, budget);
          budget = Math.max(0, budget - size.entries);
          report.observedBytesLowerBound += size.bytes;
          if (verifiedOwner) report.verifiedOwnerBytesLowerBound += size.bytes;
          else report.unverifiedOwnerBytesLowerBound += size.bytes;
          if (!size.complete) report.incompleteSizeCount += 1;
        } catch (error) {
          report.ownershipUnverified += 1;
          report.errors.push(
            'ios_test_evidence_entry_failed:' + (error instanceof Error ? error.message : String(error)),
          );
        }
      }
    } finally {
      directory.closeSync();
    }
  }
  return report;
}

/**
 * Raw XCTest bundles are mechanical evidence, not semantic Work authority.
 * Exact producer-owned bundles enter the bounded retention policy after grace;
 * identity-unverified or explicitly retained evidence still fails closed.
 */
export interface IosTestEvidenceRetentionReport extends GeneratedCacheRetentionReport {
  policyVersion: 'ios-test-evidence-retention-v1';
  rootsInspected: number;
  retainedOwnedCount: number;
  retainedOwnedBytesLowerBound: number;
  overCapacity: boolean;
}

/**
 * Reclaim only exact inode-backed XCTest evidence admitted by the bounded
 * evidence-retention policy. Opaque/unverified bundles and explicitly retained
 * resources fail closed; historical Work provenance never grants or vetoes cleanup.
 */
export function cleanupReleasableIosTestEvidence(
  repository: GeneratedCacheRepositoryRootSet,
  options: Pick<GeneratedCacheRetentionOptions, 'nowMs' | 'maxEntries' | 'maxRemovals' | 'rootStartIndex'> & {
    owner: { controllerHome: string; repoId: string };
    graceMs?: number;
    maxAgeMs?: number;
    maxCount?: number;
    maxBytes?: number;
  },
): IosTestEvidenceRetentionReport {
  const nowMs = options.nowMs ?? Date.now();
  const graceMs = Math.max(0, options.graceMs ?? 24 * 60 * 60_000);
  const maxAgeMs = Math.max(graceMs, options.maxAgeMs ?? 7 * 24 * 60 * 60_000);
  const maxCount = Math.max(0, Math.floor(options.maxCount ?? 12));
  const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? 8 * 1024 * 1024 * 1024));
  let budget = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_SCAN_BUDGET));
  let removals = Math.max(0, Math.floor(options.maxRemovals ?? DEFAULT_REMOVAL_BUDGET));
  const report: IosTestEvidenceRetentionReport = {
    policyVersion: 'ios-test-evidence-retention-v1',
    rootsInspected: 0,
    byClass: {},
    inspected: 0,
    eligible: 0,
    removedPaths: [],
    reclaimedBytes: 0,
    unknownReclaimedByteCount: 0,
    retainedPaths: [],
    skippedByReason: {},
    errors: [],
    budgetExhausted: false,
    retainedOwnedCount: 0,
    retainedOwnedBytesLowerBound: 0,
    overCapacity: false,
  };
  const candidates: Array<{ path: string; ageMs: number; bytes: number; resource: OwnedResource }> = [];
  const roots = [
    repository.canonicalRoot,
    ...repository.checkouts
      .filter((checkout) => checkout.worktree && (checkout.lifecycle ?? 'active') === 'active')
      .map((checkout) => checkout.localRoot),
  ].filter((root, index, values) => values.findIndex((item) => canonical(item) === canonical(root)) === index);
  if (roots.length > 1) {
    const offset = ((Math.trunc(options.rootStartIndex ?? 0) % roots.length) + roots.length) % roots.length;
    roots.push(...roots.splice(0, offset));
  }
  const skip = (reason: string) => {
    report.skippedByReason[reason] = (report.skippedByReason[reason] ?? 0) + 1;
  };

  for (const root of roots) {
    if (budget <= 0) {
      report.budgetExhausted = true;
      break;
    }
    const evidenceRoot = join(root, '.forge', 'ios', 'test-results');
    if (!existsSync(evidenceRoot)) continue;
    if (hasSymlinkAncestor(root, evidenceRoot) || !pathInside(root, evidenceRoot)) {
      report.errors.push('untrusted_ios_test_evidence_root');
      continue;
    }
    let directory: ReturnType<typeof opendirSync>;
    try {
      directory = opendirSync(evidenceRoot);
    } catch (error) {
      report.errors.push('ios_test_evidence_scan_failed:' + (error instanceof Error ? error.message : String(error)));
      continue;
    }
    report.rootsInspected += 1;
    try {
      for (;;) {
        if (budget <= 0) {
          report.budgetExhausted = true;
          break;
        }
        const entry = directory.readSync();
        if (!entry) break;
        budget -= 1;
        if (!String(entry.name).endsWith('.xcresult')) continue;
        report.inspected += 1;
        const path = join(evidenceRoot, String(entry.name));
        try {
          const stat = lstatSync(path);
          if (!entry.isDirectory() || !stat.isDirectory() || stat.isSymbolicLink()) {
            skip('unverified_owner');
            report.retainedPaths.push(path);
            continue;
          }
          const resource = verifiedIosTestEvidenceOwner(options.owner.controllerHome, options.owner.repoId, path);
          if (!resource) {
            skip('unverified_owner');
            report.retainedPaths.push(path);
            continue;
          }
          const size = measureReclaimablePath(path, budget);
          budget = Math.max(0, budget - size.entries);
          report.retainedOwnedCount += 1;
          report.retainedOwnedBytesLowerBound += size.bytes;
          if (!size.complete) {
            skip('size_incomplete');
            report.retainedPaths.push(path);
            continue;
          }
          if (resource.status === 'retained') {
            skip('explicit_retained');
            report.retainedPaths.push(path);
            continue;
          }
          const ageMs = Math.max(0, nowMs - stat.mtimeMs);
          if (ageMs < graceMs) {
            skip('grace');
            report.retainedPaths.push(path);
            continue;
          }
          candidates.push({ path, ageMs, bytes: size.bytes, resource });
        } catch (error) {
          skip('entry_error');
          report.errors.push(
            'ios_test_evidence_entry_failed:' + (error instanceof Error ? error.message : String(error)),
          );
          report.retainedPaths.push(path);
        }
      }
    } finally {
      directory.closeSync();
    }
  }

  // .repo-harness can contain both active Git worktrees and large test
  // evidence aggregations. Never recursively infer ownership there. Instead,
  // consume only exact producer-recorded OwnedResource paths and re-validate
  // each path against the most-specific active repository root.
  let ownedEvidenceResources: OwnedResource[] = [];
  try {
    ownedEvidenceResources = listOwnedResources(options.owner.controllerHome, {
      kind: 'temp_dir',
      repoId: options.owner.repoId,
    });
  } catch (error) {
    report.errors.push(
      'ios_test_evidence_owner_scan_failed:' + (error instanceof Error ? error.message : String(error)),
    );
  }
  for (const resource of ownedEvidenceResources) {
    if (budget <= 0) {
      report.budgetExhausted = true;
      break;
    }
    if (
      resource.status === 'released' ||
      !resource.provenance.creator.startsWith('forge:ios.xcode_test:') ||
      resource.retention.intent !== 'persistent_until_explicit_release' ||
      !resource.targetRef.endsWith('.xcresult')
    )
      continue;
    const path = canonical(resource.targetRef);
    const root = roots
      .filter((candidateRoot) => pathInside(candidateRoot, path))
      .sort((left, right) => canonical(right).length - canonical(left).length)[0];
    if (!root || !pathInside(resolve(root, '.repo-harness'), path)) continue;
    budget -= 1;
    report.inspected += 1;
    try {
      if (!trustedIosTestEvidenceTarget(root, path)) {
        skip('unverified_owner');
        report.retainedPaths.push(path);
        continue;
      }
      const verified = verifiedIosTestEvidenceOwner(options.owner.controllerHome, options.owner.repoId, path);
      if (!verified || verified.resourceId !== resource.resourceId) {
        skip('unverified_owner');
        report.retainedPaths.push(path);
        continue;
      }
      const stat = lstatSync(path);
      const size = measureReclaimablePath(path, budget);
      budget = Math.max(0, budget - size.entries);
      report.retainedOwnedCount += 1;
      report.retainedOwnedBytesLowerBound += size.bytes;
      if (!size.complete) {
        skip('size_incomplete');
        report.retainedPaths.push(path);
        continue;
      }
      if (verified.status === 'retained') {
        skip('explicit_retained');
        report.retainedPaths.push(path);
        continue;
      }
      const ageMs = Math.max(0, nowMs - stat.mtimeMs);
      if (ageMs < graceMs) {
        skip('grace');
        report.retainedPaths.push(path);
        continue;
      }
      candidates.push({ path, ageMs, bytes: size.bytes, resource: verified });
    } catch (error) {
      skip('entry_error');
      report.errors.push(
        'ios_test_evidence_owned_entry_failed:' + (error instanceof Error ? error.message : String(error)),
      );
      report.retainedPaths.push(path);
    }
  }

  candidates.sort((a, b) => b.ageMs - a.ageMs || a.path.localeCompare(b.path));
  for (const candidate of candidates) {
    const overCapacity = report.retainedOwnedCount > maxCount || report.retainedOwnedBytesLowerBound > maxBytes;
    if (!overCapacity && candidate.ageMs < maxAgeMs) {
      skip('within_policy');
      report.retainedPaths.push(candidate.path);
      continue;
    }
    if (removals <= 0) {
      report.budgetExhausted = true;
      skip('removal_budget');
      report.retainedPaths.push(candidate.path);
      continue;
    }
    report.eligible += 1;
    try {
      const verified = verifiedIosTestEvidenceOwner(options.owner.controllerHome, options.owner.repoId, candidate.path);
      if (!verified || verified.resourceId !== candidate.resource.resourceId || verified.status === 'retained') {
        skip('ownership_changed');
        report.retainedPaths.push(candidate.path);
        continue;
      }
      rmSync(candidate.path, { recursive: true });
      markOwnedResourceCleaned(options.owner.controllerHome, verified.resourceId, 'forge:ios-test-evidence-retention');
      report.removedPaths.push(candidate.path);
      report.reclaimedBytes += candidate.bytes;
      report.retainedOwnedCount = Math.max(0, report.retainedOwnedCount - 1);
      report.retainedOwnedBytesLowerBound = Math.max(0, report.retainedOwnedBytesLowerBound - candidate.bytes);
      removals -= 1;
    } catch (error) {
      report.errors.push(
        'ios_test_evidence_cleanup_failed:' + (error instanceof Error ? error.message : String(error)),
      );
      report.retainedPaths.push(candidate.path);
    }
  }
  report.overCapacity = report.retainedOwnedCount > maxCount || report.retainedOwnedBytesLowerBound > maxBytes;
  return report;
}

function emptyBrowserArtifactClassReport(): BrowserArtifactClassRetentionReport {
  return {
    inspected: 0,
    eligible: 0,
    removedCount: 0,
    removedBytes: 0,
    retainedCount: 0,
    totalBytesBefore: 0,
    totalBytesAfter: 0,
    overCapacity: false,
    blockers: [],
  };
}

function browserArtifactPolicy(kind: BrowserDisposableArtifactKind): {
  graceMs: number;
  maxCount: number;
  maxBytes: number;
} {
  switch (kind) {
    case 'screenshots':
      return { graceMs: 7 * 24 * 60 * 60_000, maxCount: 500, maxBytes: 512 * 1024 * 1024 };
    case 'downloads':
      return { graceMs: 7 * 24 * 60 * 60_000, maxCount: 200, maxBytes: 2 * 1024 * 1024 * 1024 };
    case 'diagnostics':
      return { graceMs: 24 * 60 * 60_000, maxCount: 200, maxBytes: 256 * 1024 * 1024 };
  }
}

/**
 * Bound disposable Browser provider artifacts below the Controller Home repository
 * namespace. Session/profile authority is deliberately excluded: this cleanup is
 * only for screenshots, downloads and diagnostics that can disappear without
 * changing provider-effect semantics.
 */
export function cleanupControllerHomeBrowserArtifacts(
  controllerHome: string,
  repoId: string,
  options: BrowserArtifactRetentionOptions = {},
): BrowserArtifactRetentionReport {
  const nowMs = options.nowMs ?? Date.now();
  const activeGraceMs = Math.max(60_000, Math.floor(options.activeGraceMs ?? DEFAULT_BROWSER_ARTIFACT_ACTIVE_GRACE_MS));
  let remainingScan = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_BROWSER_ARTIFACT_SCAN_BUDGET));
  let remainingRemovals = Math.max(0, Math.floor(options.maxRemovals ?? DEFAULT_BROWSER_ARTIFACT_REMOVAL_BUDGET));
  const browserRoot = join(repositoryControllerRoot(controllerHome, repoId), 'browser');
  const report: BrowserArtifactRetentionReport = {
    policyVersion: 'browser-disposable-artifact-retention-v1',
    inspected: 0,
    removedPaths: [],
    removedBytes: 0,
    skippedByReason: {},
    errors: [],
    budgetExhausted: false,
    classes: {
      screenshots: emptyBrowserArtifactClassReport(),
      downloads: emptyBrowserArtifactClassReport(),
      diagnostics: emptyBrowserArtifactClassReport(),
    },
  };

  for (const kind of ['screenshots', 'downloads', 'diagnostics'] as const) {
    const classReport = report.classes[kind];
    const root = join(browserRoot, kind);
    const defaults = browserArtifactPolicy(kind);
    const graceMs = Math.max(activeGraceMs, Math.floor(options.graceMs ?? defaults.graceMs));
    const maxCount = Math.max(1, Math.floor(options.maxCountPerClass ?? defaults.maxCount));
    const maxBytes = Math.max(1, Math.floor(options.maxBytesPerClass ?? defaults.maxBytes));
    if (!existsSync(root) || remainingScan <= 0) continue;

    let entries: import('fs').Dirent[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      report.errors.push(`${kind}:scan: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const candidates: Array<{ path: string; mtimeMs: number; size: number; ageMs: number }> = [];
    for (const entry of entries) {
      if (remainingScan <= 0) {
        report.budgetExhausted = true;
        increment(report.skippedByReason, 'scan_budget_exhausted');
        break;
      }
      remainingScan -= 1;
      report.inspected += 1;
      classReport.inspected += 1;
      const path = join(root, String(entry.name));
      try {
        const stat = lstatSync(path);
        if (!entry.isFile() || !stat.isFile() || stat.isSymbolicLink() || !pathInside(root, path)) {
          increment(report.skippedByReason, 'ownership_unproven');
          classReport.blockers.push(`ownership_unproven:${String(entry.name)}`);
          continue;
        }
        const size = Math.max(0, stat.size);
        candidates.push({ path, mtimeMs: stat.mtimeMs, size, ageMs: Math.max(0, nowMs - stat.mtimeMs) });
        classReport.totalBytesBefore += size;
      } catch (error) {
        report.errors.push(`${kind}:${String(entry.name)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    candidates.sort((left, right) => left.mtimeMs - right.mtimeMs || left.path.localeCompare(right.path));
    let projectedCount = candidates.length;
    let projectedBytes = classReport.totalBytesBefore;
    for (const candidate of candidates) {
      const ttlExpired = candidate.ageMs >= graceMs;
      const countPressure = projectedCount > maxCount;
      const bytePressure = projectedBytes > maxBytes;
      if (!ttlExpired && !countPressure && !bytePressure) continue;
      if (candidate.ageMs < activeGraceMs) {
        increment(report.skippedByReason, 'active_grace');
        classReport.blockers.push(`active_grace:${basename(candidate.path)}`);
        continue;
      }
      classReport.eligible += 1;
      if (remainingRemovals <= 0) {
        report.budgetExhausted = true;
        increment(report.skippedByReason, 'cleanup_budget_exhausted');
        continue;
      }
      try {
        rmSync(candidate.path, { force: true });
        remainingRemovals -= 1;
        projectedCount -= 1;
        projectedBytes = Math.max(0, projectedBytes - candidate.size);
        classReport.removedCount += 1;
        classReport.removedBytes += candidate.size;
        report.removedBytes += candidate.size;
        report.removedPaths.push(relative(browserRoot, candidate.path).replace(/\\/g, '/'));
      } catch (error) {
        report.errors.push(
          `${kind}:${basename(candidate.path)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    classReport.retainedCount = projectedCount;
    classReport.totalBytesAfter = projectedBytes;
    classReport.overCapacity = projectedCount > maxCount || projectedBytes > maxBytes;
    if (classReport.overCapacity) classReport.blockers.push('capacity_remains_above_limit');
  }

  return report;
}

/**
 * XCTest's private device set is separate from the user's normal CoreSimulator
 * devices. When Forge is idle, delete only that dedicated set through simctl so
 * XCTest clones cannot accumulate indefinitely. Never rm the device set.
 */
export function cleanupIdleXCTestDevices(controllerHome: string): XCTestDeviceCleanupReport {
  if (process.platform !== 'darwin') return { attempted: false, removedDevices: 0, skippedReason: 'not_darwin' };
  const normalizedControllerHome = resolve(controllerHome).replace(/\\/g, '/');
  if (!normalizedControllerHome.includes('/.forge/controller')) {
    return { attempted: false, removedDevices: 0, skippedReason: 'nonstandard_controller_home' };
  }
  const deviceSet = join(homedir(), 'Library', 'Developer', 'XCTestDevices');
  if (!existsSync(deviceSet)) return { attempted: false, removedDevices: 0, skippedReason: 'device_set_missing' };
  let deviceDirectories = 0;
  try {
    deviceDirectories = readdirSync(deviceSet, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
  } catch (error) {
    return { attempted: false, removedDevices: 0, error: error instanceof Error ? error.message : String(error) };
  }
  if (deviceDirectories <= 4) return { attempted: false, removedDevices: 0, skippedReason: 'below_cleanup_threshold' };

  const commands = collectProcessCommands();
  if (commands === undefined)
    return { attempted: false, removedDevices: 0, skippedReason: 'process_inventory_unavailable' };
  if (commands.some((command) => /(?:^|\/)(?:xcodebuild|xctest|swiftc)(?:\s|$)/.test(command))) {
    return { attempted: false, removedDevices: 0, skippedReason: 'active_xcode_process' };
  }
  try {
    const listed = execFileSync('xcrun', ['simctl', '--set', deviceSet, 'list', 'devices', '--json'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const parsed = JSON.parse(listed) as { devices?: Record<string, Array<{ state?: string }>> };
    const devices = Object.values(parsed.devices ?? {}).flat();
    if (devices.some((device) => device.state === 'Booted')) {
      return { attempted: false, removedDevices: 0, skippedReason: 'booted_xctest_device' };
    }
    execFileSync('xcrun', ['simctl', '--set', deviceSet, 'shutdown', 'all'], { timeout: 15_000, stdio: 'ignore' });
    execFileSync('xcrun', ['simctl', '--set', deviceSet, 'delete', 'all'], { timeout: 30_000, stdio: 'ignore' });
    return { attempted: true, removedDevices: devices.length };
  } catch (error) {
    return { attempted: true, removedDevices: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

export type DeveloperCleanupCategory =
  | 'forge_worktrees'
  | 'forge_runtime_artifacts'
  | 'xcode_derived_data'
  | 'xcode_archives'
  | 'xcode_device_support'
  | 'package_and_compiler_caches'
  | 'project_build_artifacts';

export interface DeveloperResourceCleanupOptions {
  controllerHome: string;
  homeDir?: string;
  registeredProjectRoots?: readonly string[];
  activeWorktreePaths?: readonly string[];
  nowMs?: number;
  dryRun?: boolean;
  worktreeGraceMs?: number;
  xcodeGraceMs?: number;
  archiveGraceMs?: number;
  cacheGraceMs?: number;
  keepRecentArchives?: number;
  keepRecentDeviceSupport?: number;
  maxRemovals?: number;
  processCommands?: string[];
}

export interface DeveloperResourceCleanupReport {
  dryRun: boolean;
  byCategory: Record<
    DeveloperCleanupCategory,
    { scanned: number; eligible: number; removed: number; reclaimedBytes: number }
  >;
  removedPaths: string[];
  plannedPaths: string[];
  reclaimedBytes: number;
  skippedByReason: Record<string, number>;
  errors: string[];
}

const DEFAULT_WORKTREE_GRACE_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_ARCHIVE_GRACE_MS = 14 * 24 * 60 * 60_000;
const DEFAULT_DEV_CACHE_GRACE_MS = 3 * 24 * 60 * 60_000;
const ACTIVE_BUILD_BINARY_PATTERN = /(?:^|\/)(?:xcodebuild|swift-frontend|actool|clang|ibtoold|ibtool|codesign|simctl)(?:\s|$)/;
const PROJECT_BUILD_ARTIFACT_NAMES = ['.build', '.next', 'dist', 'target', '__pycache__', '.pytest_cache'] as const;

function safeMtimeMs(targetPath: string): number | null {
  try {
    return lstatSync(targetPath).mtimeMs;
  } catch {
    return null;
  }
}

function measureBoundedBytes(targetPath: string): number {
  try {
    const stat = lstatSync(targetPath);
    if (!stat.isDirectory()) return stat.size;
    let total = 0;
    const queue = [targetPath];
    let visited = 0;
    while (queue.length > 0 && visited < 2_000) {
      const current = queue.shift()!;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        visited += 1;
        if (visited > 2_000) break;
        const child = join(current, entry.name);
        try {
          if (entry.isSymbolicLink()) continue;
          const childStat = lstatSync(child);
          if (childStat.isDirectory()) queue.push(child);
          else total += childStat.size;
        } catch {
          /* ignore */
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Mole-inspired developer-only & Forge-owned resource retention.
 * Strictly targets Forge runtime artifacts/worktrees, Xcode/Apple dev caches,
 * global package/compiler caches, and build artifacts inside registered project
 * roots. Never scans consumer app containers (e.g. WeChat) or personal folders.
 */
export function cleanupDeveloperAndForgeResources(
  options: DeveloperResourceCleanupOptions,
): DeveloperResourceCleanupReport {
  const nowMs = options.nowMs ?? Date.now();
  const dryRun = options.dryRun ?? false;
  const homeDir = resolve(options.homeDir ?? homedir());
  const controllerHome = resolve(options.controllerHome);
  const worktreeGraceMs = options.worktreeGraceMs ?? DEFAULT_WORKTREE_GRACE_MS;
  const xcodeGraceMs = options.xcodeGraceMs ?? DEFAULT_IOS_XCODE_CACHE_GRACE_MS;
  const archiveGraceMs = options.archiveGraceMs ?? DEFAULT_ARCHIVE_GRACE_MS;
  const cacheGraceMs = options.cacheGraceMs ?? DEFAULT_DEV_CACHE_GRACE_MS;
  const keepRecentArchives = Math.max(0, options.keepRecentArchives ?? 2);
  const keepRecentDeviceSupport = Math.max(0, options.keepRecentDeviceSupport ?? 2);
  const maxRemovals = Math.max(1, options.maxRemovals ?? 32);

  const report: DeveloperResourceCleanupReport = {
    dryRun,
    byCategory: {
      forge_worktrees: { scanned: 0, eligible: 0, removed: 0, reclaimedBytes: 0 },
      forge_runtime_artifacts: { scanned: 0, eligible: 0, removed: 0, reclaimedBytes: 0 },
      xcode_derived_data: { scanned: 0, eligible: 0, removed: 0, reclaimedBytes: 0 },
      xcode_archives: { scanned: 0, eligible: 0, removed: 0, reclaimedBytes: 0 },
      xcode_device_support: { scanned: 0, eligible: 0, removed: 0, reclaimedBytes: 0 },
      package_and_compiler_caches: { scanned: 0, eligible: 0, removed: 0, reclaimedBytes: 0 },
      project_build_artifacts: { scanned: 0, eligible: 0, removed: 0, reclaimedBytes: 0 },
    },
    removedPaths: [],
    plannedPaths: [],
    reclaimedBytes: 0,
    skippedByReason: {},
    errors: [],
  };

  const skip = (reason: string) => {
    report.skippedByReason[reason] = (report.skippedByReason[reason] ?? 0) + 1;
  };

  const activeProcesses = options.processCommands ?? collectProcessCommands() ?? [];
  const hasActiveXcodeBuild = activeProcesses.some((cmd) => ACTIVE_BUILD_BINARY_PATTERN.test(cmd));
  const activeWorktreeSet = new Set(
    (options.activeWorktreePaths ?? []).map((p) => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p);
      }
    }),
  );

  let totalActions = 0;
  const tryReclaim = (category: DeveloperCleanupCategory, targetPath: string): boolean => {
    if (totalActions >= maxRemovals) {
      skip('removal_budget_exhausted');
      return false;
    }
    try {
      const stat = lstatSync(targetPath);
      if (stat.isSymbolicLink()) {
        skip('symlink_skipped');
        return false;
      }
      const bytes = measureBoundedBytes(targetPath);
      report.byCategory[category].eligible += 1;
      report.plannedPaths.push(targetPath);
      if (!dryRun) {
        rmSync(targetPath, { recursive: true, force: true });
        report.removedPaths.push(targetPath);
      }
      report.byCategory[category].removed += 1;
      report.byCategory[category].reclaimedBytes += bytes;
      report.reclaimedBytes += bytes;
      totalActions += 1;
      return true;
    } catch (error) {
      report.errors.push(`${targetPath}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const listDirEntries = (dirPath: string): string[] => {
    if (!existsSync(dirPath)) return [];
    try {
      if (lstatSync(dirPath).isSymbolicLink()) return [];
      return readdirSync(dirPath).map((name) => join(dirPath, name));
    } catch {
      return [];
    }
  };

  // 1. Forge managed worktrees
  const worktreeDirs = [join(controllerHome, 'managed-worktrees'), join(homeDir, '.forge', 'managed-worktrees')];
  const seenWorktrees = new Set<string>();
  for (const wtRoot of worktreeDirs) {
    for (const entry of listDirEntries(wtRoot)) {
      const resolved = resolve(entry);
      if (seenWorktrees.has(resolved)) continue;
      seenWorktrees.add(resolved);
      report.byCategory.forge_worktrees.scanned += 1;
      let canonical = resolved;
      try {
        canonical = realpathSync(entry);
      } catch {
        /* ignore */
      }
      if (activeWorktreeSet.has(canonical)) {
        skip('active_worktree');
        continue;
      }
      const mtime = safeMtimeMs(entry);
      if (mtime === null || nowMs - mtime < worktreeGraceMs) {
        skip('within_grace_window');
        continue;
      }
      tryReclaim('forge_worktrees', entry);
    }
  }

  // 2. Forge runtime artifacts (tmp / backups / logs)
  for (const sub of ['tmp', 'backups', 'logs']) {
    for (const entry of listDirEntries(join(controllerHome, sub))) {
      report.byCategory.forge_runtime_artifacts.scanned += 1;
      const mtime = safeMtimeMs(entry);
      if (mtime === null || nowMs - mtime < cacheGraceMs) {
        skip('within_grace_window');
        continue;
      }
      tryReclaim('forge_runtime_artifacts', entry);
    }
  }

  // 3. Xcode DerivedData, Archives, iOS DeviceSupport
  const xcodeDir = join(homeDir, 'Library', 'Developer', 'Xcode');
  if (hasActiveXcodeBuild) {
    skip('active_xcode_process');
  } else {
    for (const entry of listDirEntries(join(xcodeDir, 'DerivedData'))) {
      report.byCategory.xcode_derived_data.scanned += 1;
      const mtime = safeMtimeMs(entry);
      if (mtime === null || nowMs - mtime < xcodeGraceMs) {
        skip('within_grace_window');
        continue;
      }
      tryReclaim('xcode_derived_data', entry);
    }

    const archives = listDirEntries(join(xcodeDir, 'Archives'))
      .map((p) => ({ path: p, mtime: safeMtimeMs(p) ?? 0 }))
      .sort((a, b) => b.mtime - a.mtime);
    report.byCategory.xcode_archives.scanned += archives.length;
    for (const item of archives.slice(keepRecentArchives)) {
      if (nowMs - item.mtime < archiveGraceMs) {
        skip('within_grace_window');
        continue;
      }
      tryReclaim('xcode_archives', item.path);
    }

    const deviceSupport = listDirEntries(join(xcodeDir, 'iOS DeviceSupport'))
      .map((p) => ({ path: p, mtime: safeMtimeMs(p) ?? 0 }))
      .sort((a, b) => b.mtime - a.mtime);
    report.byCategory.xcode_device_support.scanned += deviceSupport.length;
    for (const item of deviceSupport.slice(keepRecentDeviceSupport)) {
      tryReclaim('xcode_device_support', item.path);
    }
  }

  // 4. Developer package & compiler caches (Mole dev.sh allowlist)
  const devCacheRoots = [
    join(homeDir, '.gradle', 'caches'),
    join(homeDir, '.npm', '_cacache'),
    join(homeDir, '.pnpm-store'),
    join(homeDir, 'Library', 'Caches', 'Homebrew'),
    join(homeDir, 'Library', 'Caches', 'CocoaPods'),
    join(homeDir, 'Library', 'Caches', 'pip'),
    join(homeDir, 'Library', 'Caches', 'uv'),
    join(homeDir, '.cache', 'pip'),
    join(homeDir, '.cache', 'uv'),
    join(homeDir, '.cache', 'clang'),
    join(homeDir, '.cache', 'swift'),
  ];
  for (const cacheRoot of devCacheRoots) {
    for (const entry of listDirEntries(cacheRoot)) {
      report.byCategory.package_and_compiler_caches.scanned += 1;
      const mtime = safeMtimeMs(entry);
      if (mtime === null || nowMs - mtime < cacheGraceMs) {
        skip('within_grace_window');
        continue;
      }
      tryReclaim('package_and_compiler_caches', entry);
    }
  }

  // 5. Registered project build artifacts (Mole project.sh allowlist, strictly scoped)
  for (const projectRoot of options.registeredProjectRoots ?? []) {
    if (!existsSync(projectRoot)) continue;
    for (const artifactName of PROJECT_BUILD_ARTIFACT_NAMES) {
      const candidate = join(projectRoot, artifactName);
      if (!existsSync(candidate)) continue;
      report.byCategory.project_build_artifacts.scanned += 1;
      if (hasActiveXcodeBuild && artifactName === '.build') {
        skip('active_xcode_process');
        continue;
      }
      const mtime = safeMtimeMs(candidate);
      if (mtime === null || nowMs - mtime < cacheGraceMs) {
        skip('within_grace_window');
        continue;
      }
      tryReclaim('project_build_artifacts', candidate);
    }
  }

  return report;
}
