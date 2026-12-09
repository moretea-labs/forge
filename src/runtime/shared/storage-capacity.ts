import { type Dirent, existsSync, lstatSync, readdirSync, statfsSync } from 'fs';
import { dirname, join, resolve } from 'path';

const GIB = 1024 ** 3;
export const STORAGE_WARNING_BYTES = 50 * GIB;
export const STORAGE_CRITICAL_BYTES = 30 * GIB;

export interface StorageStatfsLike {
  bavail: number | bigint;
  bsize: number | bigint;
}

export type StorageCapacityProbeReader = (probePath: string) => StorageStatfsLike;

let activeProbeOverride: StorageCapacityProbeReader | undefined;

/**
 * Scoped controlled low-disk fixture helper for deterministic tests.
 * Allows injecting warning, critical, ENOSPC-headroom, or unknown statfs
 * observations without ever filling the host filesystem (#742).
 */
export function withStorageCapacityProbeOverride<T>(reader: StorageCapacityProbeReader, run: () => T): T {
  const previous = activeProbeOverride;
  activeProbeOverride = reader;
  try {
    return run();
  } finally {
    activeProbeOverride = previous;
  }
}

export interface StorageCapacitySnapshot {
  probePath: string;
  availableBytes?: number;
  availableGiB?: number;
  pressure: 'normal' | 'warning' | 'critical' | 'unknown';
}

export interface StorageHeadroomRequirement {
  operation: string;
  requiredBytes?: number;
  reserveBytes?: number;
}

export interface StorageBaselineClassEntry {
  project: string;
  storageClass: string;
  path: string;
  status: 'measured' | 'absent' | 'truncated' | 'unreadable';
  logicalBytes?: number;
  scannedEntries: number;
}

export interface StorageBaselineSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  volume: StorageCapacitySnapshot;
  classes: StorageBaselineClassEntry[];
  totalMeasuredBytes: number;
  unknowns: string[];
}

function nearestExistingPath(path: string): string {
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export function readStorageCapacity(
  path: string,
  options?: { statfsReader?: StorageCapacityProbeReader },
): StorageCapacitySnapshot {
  const probePath = nearestExistingPath(path);
  const reader = options?.statfsReader ?? activeProbeOverride ?? statfsSync;
  let availableBytes: number | undefined;
  try {
    const fs = reader(probePath);
    availableBytes = Number(fs.bavail) * Number(fs.bsize);
  } catch {
    return { probePath, pressure: 'unknown' };
  }
  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    return { probePath, pressure: 'unknown' };
  }
  const availableGiB = Math.round((availableBytes / GIB) * 10) / 10;
  const pressure: StorageCapacitySnapshot['pressure'] =
    availableBytes < STORAGE_CRITICAL_BYTES
      ? 'critical'
      : availableBytes < STORAGE_WARNING_BYTES
        ? 'warning'
        : 'normal';
  return { probePath, availableBytes, availableGiB, pressure };
}

/**
 * Fail before a multi-step storage mutation when the filesystem can already
 * prove that required bytes plus rollback/emergency reserve do not fit. An
 * unavailable statfs observation does not create a second liveness authority;
 * the underlying atomic write remains authoritative and may still report
 * ENOSPC normally.
 */
export function assertStorageHeadroom(
  path: string,
  requirement: StorageHeadroomRequirement,
  options?: { statfsReader?: StorageCapacityProbeReader },
): StorageCapacitySnapshot {
  const snapshot = readStorageCapacity(path, options);
  if (snapshot.availableBytes === undefined) return snapshot;
  const requiredBytes = Math.max(0, Math.ceil(requirement.requiredBytes ?? 0));
  const reserveBytes = Math.max(0, Math.ceil(requirement.reserveBytes ?? 0));
  const minimumBytes = requiredBytes + reserveBytes;
  if (snapshot.availableBytes < minimumBytes) {
    throw new Error(
      `FORGE_STORAGE_HEADROOM_LOW: operation=${requirement.operation}; availableBytes=${snapshot.availableBytes}; requiredBytes=${requiredBytes}; reserveBytes=${reserveBytes}; probePath=${snapshot.probePath}`,
    );
  }
  return snapshot;
}

function measureBoundedPath(
  rootPath: string,
  maxEntries: number,
  maxDepth: number,
): Omit<StorageBaselineClassEntry, 'project' | 'storageClass' | 'path'> {
  if (!existsSync(rootPath)) return { status: 'absent', scannedEntries: 0 };
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(rootPath);
  } catch {
    return { status: 'unreadable', scannedEntries: 0 };
  }
  if (rootStat.isFile()) return { status: 'measured', logicalBytes: rootStat.size, scannedEntries: 1 };
  if (!rootStat.isDirectory()) return { status: 'unreadable', scannedEntries: 0 };

  let logicalBytes = 0;
  let scannedEntries = 0;
  let truncated = false;
  const queue: Array<{ path: string; depth: number }> = [{ path: rootPath, depth: 0 }];

  while (queue.length > 0 && scannedEntries < maxEntries) {
    const current = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(current.path, { withFileTypes: true });
    } catch {
      truncated = true;
      continue;
    }
    for (const entry of entries) {
      if (scannedEntries >= maxEntries) {
        truncated = true;
        break;
      }
      scannedEntries += 1;
      if (entry.isSymbolicLink()) continue;
      const child = join(current.path, entry.name);
      if (entry.isDirectory()) {
        if (current.depth >= maxDepth) truncated = true;
        else queue.push({ path: child, depth: current.depth + 1 });
      } else if (entry.isFile()) {
        try {
          logicalBytes += lstatSync(child).size;
        } catch {
          truncated = true;
        }
      }
    }
  }
  if (queue.length > 0) truncated = true;
  return { status: truncated ? 'truncated' : 'measured', logicalBytes, scannedEntries };
}

/**
 * Collects a bounded storage baseline grouped by volume, project, and storage
 * class while recording explicit unknowns for unavailable volumes, missing
 * roots, or scan-budget truncation (#742).
 */
export function collectStorageBaseline(input: {
  volumePath: string;
  targets: ReadonlyArray<{ project: string; storageClass: string; path: string }>;
  maxEntriesPerClass?: number;
  maxDepth?: number;
  statfsReader?: StorageCapacityProbeReader;
}): StorageBaselineSnapshot {
  const maxEntries = Math.max(1, Math.trunc(input.maxEntriesPerClass ?? 5_000));
  const maxDepth = Math.max(1, Math.trunc(input.maxDepth ?? 12));
  const volume = readStorageCapacity(input.volumePath, { statfsReader: input.statfsReader });
  const unknowns: string[] = [];
  if (volume.pressure === 'unknown') {
    unknowns.push(`volume_capacity_unknown:${volume.probePath}`);
  }

  let totalMeasuredBytes = 0;
  const classes: StorageBaselineClassEntry[] = input.targets.map((target) => {
    const measured = measureBoundedPath(target.path, maxEntries, maxDepth);
    if (measured.logicalBytes !== undefined) totalMeasuredBytes += measured.logicalBytes;
    if (measured.status === 'truncated' || measured.status === 'unreadable') {
      unknowns.push(`${target.project}:${target.storageClass}:${measured.status}`);
    }
    return {
      project: target.project,
      storageClass: target.storageClass,
      path: target.path,
      ...measured,
    };
  });

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    volume,
    classes,
    totalMeasuredBytes,
    unknowns,
  };
}
