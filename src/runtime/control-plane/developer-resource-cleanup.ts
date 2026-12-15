import { execFileSync } from 'child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';

export const DEFAULT_IOS_XCODE_CACHE_GRACE_MS = 60 * 60_000;
const DEFAULT_WORKTREE_GRACE_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_ARCHIVE_GRACE_MS = 14 * 24 * 60 * 60_000;
const DEFAULT_DEV_CACHE_GRACE_MS = 3 * 24 * 60 * 60_000;
const ACTIVE_BUILD_BINARY_PATTERN =
  /(?:^|\/)(?:xcodebuild|swift-frontend|actool|clang|ibtoold|ibtool|codesign|simctl)(?:\s|$)/;
const PROJECT_BUILD_ARTIFACT_NAMES = ['.build', '.next', 'dist', 'target', '__pycache__', '.pytest_cache'] as const;

export function collectProcessCommands(): string[] | undefined {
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
