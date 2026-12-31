import { execFile } from 'node:child_process';
import os from 'node:os';
import type { HostResourceSnapshot } from './types';

const DARWIN_MEM_CACHE_TTL_MS = 5_000;
let darwinAvailableMemCache: { value: number; sampledAt: number } | null = null;
let darwinAvailableMemRefreshInFlight = false;

/**
 * Parse macOS `vm_stat` output to compute genuinely available bytes
 * (free + inactive + speculative + purgeable), avoiding false-positive
 * memory pressure from file cache that `os.freemem()` excludes.
 */
export function parseDarwinAvailableMemoryBytes(vmStatOutput: string): number | null {
  const pageSizeMatch = vmStatOutput.match(/page size of\s+(\d+)\s+bytes/i);
  if (!pageSizeMatch) return null;
  const pageSize = Number(pageSizeMatch[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const readPages = (label: string): number => {
    const match = vmStatOutput.match(new RegExp(`^Pages ${label}:\\s+(\\d+)\\.?`, 'mi'));
    return match ? Number(match[1]) : 0;
  };
  const freePages = readPages('free');
  const inactivePages = readPages('inactive');
  const speculativePages = readPages('speculative');
  const purgeablePages = readPages('purgeable');
  const totalPages = freePages + inactivePages + speculativePages + purgeablePages;
  if (!Number.isFinite(totalPages) || totalPages <= 0) return null;
  return totalPages * pageSize;
}

export function sampleAvailableMemoryBytes(totalMem: number): number {
  const osFree = os.freemem?.() || totalMem;
  if (process.platform !== 'darwin') return osFree;
  if (
    !darwinAvailableMemRefreshInFlight &&
    (!darwinAvailableMemCache || Date.now() - darwinAvailableMemCache.sampledAt >= DARWIN_MEM_CACHE_TTL_MS)
  ) {
    darwinAvailableMemRefreshInFlight = true;
    try {
      execFile('vm_stat', [], { encoding: 'utf8', timeout: 500 }, (err, stdout) => {
        darwinAvailableMemRefreshInFlight = false;
        const parsed = !err && typeof stdout === 'string' ? parseDarwinAvailableMemoryBytes(stdout) : null;
        if (parsed !== null) {
          darwinAvailableMemCache = { value: Math.min(totalMem, Math.max(osFree, parsed)), sampledAt: Date.now() };
        }
      });
    } catch {
      darwinAvailableMemRefreshInFlight = false;
    }
  }
  return darwinAvailableMemCache?.value ?? osFree;
}

export function sampleHostResourceSnapshot(overrides?: Partial<HostResourceSnapshot>): HostResourceSnapshot {
  const cpus = Math.max(1, os.cpus()?.length || 1);
  const load1m = os.loadavg?.()[0] ?? 0;
  const loadPerCore = Number((load1m / cpus).toFixed(2));
  const totalMem = os.totalmem?.() || 1;
  const availableMem = sampleAvailableMemoryBytes(totalMem);
  const freeMemoryRatio = Number((availableMem / totalMem).toFixed(3));
  const autoHeavyBusy = loadPerCore >= 1.05 || freeMemoryRatio < 0.08;
  const autoWriteHigh = loadPerCore >= 1.5 || freeMemoryRatio < 0.04;
  const heavyLocalBusy = overrides?.heavyLocalBusy ?? autoHeavyBusy;
  const writePressureHigh = overrides?.writePressureHigh ?? autoWriteHigh;
  const reasons: string[] = [];
  if (overrides?.reason) reasons.push(overrides.reason);
  if (autoHeavyBusy) reasons.push(`load=${loadPerCore}/core,freeMem=${Math.round(freeMemoryRatio * 100)}%`);
  return {
    loadPerCore: overrides?.loadPerCore ?? loadPerCore,
    freeMemoryRatio: overrides?.freeMemoryRatio ?? freeMemoryRatio,
    heavyLocalBusy,
    writePressureHigh,
    ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
  };
}
