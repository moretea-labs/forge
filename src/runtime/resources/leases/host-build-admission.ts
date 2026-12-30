import { cpus, loadavg, totalmem } from 'os';
import { spawnSync } from 'child_process';

/** Shared native-work capacity; leave headroom for the interactive Runtime. */
type Sample = { cpus: number; load: number; memoryFreePercent?: number; totalMemoryBytes?: number };
let testProbe: (() => Sample) | undefined;
export function setHostBuildCpuProbeForTest(probe?: () => Sample): void {
  testProbe = probe;
}
export type HostCapacityOptions = {
  priority?: 'critical' | 'high' | 'normal' | 'low';
  preemptible?: boolean;
  bypassCpuPressure?: boolean;
};

export function checkHostBuildCpu(
  options?: HostCapacityOptions,
): { allowed: boolean; reason: string; ratio: number | null } {
  if (process.platform !== 'darwin' && !testProbe) return { allowed: true, reason: 'non_macos', ratio: null };
  try {
    const sample = testProbe?.() ?? { cpus: cpus().length, load: loadavg()[0] ?? NaN };
    if (!Number.isInteger(sample.cpus) || sample.cpus < 1 || !Number.isFinite(sample.load) || sample.load < 0)
      return { allowed: false, reason: 'probe_unavailable', ratio: null };
    const ratio = sample.load / sample.cpus;
    const measuredRatio = Number(ratio.toFixed(3));
    const isCriticalPreempt =
      options?.priority === 'critical' && (options.bypassCpuPressure ?? options.preemptible === false);
    // Admission is host-wide, independent of repository or Writer identity.
    if (ratio >= 0.8 && !isCriticalPreempt) return { allowed: false, reason: 'cpu_overloaded', ratio: measuredRatio };
    const memory = testProbe ? (sample.memoryFreePercent ?? 100) : readHostMemoryFreePercent();
    if (memory === undefined) return { allowed: false, reason: 'probe_unavailable', ratio: measuredRatio };
    if (memory < 12) return { allowed: false, reason: 'memory_pressure', ratio: measuredRatio };
    return {
      allowed: true,
      reason: ratio >= 0.8 && isCriticalPreempt ? 'critical_preempt' : 'headroom',
      ratio: measuredRatio,
    };
  } catch {
    return { allowed: false, reason: 'probe_unavailable', ratio: null };
  }
}

function readHostMemoryFreePercent(): number | undefined {
  const result = spawnSync('/usr/bin/memory_pressure', ['-Q'], {
    encoding: 'utf8',
    timeout: 500,
    maxBuffer: 4096,
  });
  const match = result.stdout?.match(/System-wide memory free percentage:\s*([\d.]+)\s*%/);
  const value = match ? Number(match[1]) : NaN;
  return result.status === 0 && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

export function assertHostWorkCapacity(options?: HostCapacityOptions): void {
  const capacity = checkHostBuildCpu(options);
  if (!capacity.allowed) {
    throw new Error(`HOST_RESOURCE_PRESSURE: ${capacity.reason}; defer heavy work until host headroom recovers`);
  }
}

const MEMORY_CONSTRAINED_HOST_BYTES = 24 * 1024 * 1024 * 1024;
const MEMORY_CONSTRAINED_MAX_BUILD_JOBS = 4;

/** Bound Xcode's workers by current CPU headroom and host RAM cap (<=4 jobs on <=24GB hosts). */
export function hostBuildParallelism(): number {
  const sample = testProbe?.() ?? { cpus: cpus().length, load: loadavg()[0] ?? NaN, totalMemoryBytes: totalmem() };
  if (!Number.isFinite(sample.load) || !Number.isInteger(sample.cpus) || sample.cpus < 1) return 1;
  const cpuBounded = Math.max(1, Math.floor(sample.cpus * 0.8 - Math.max(0, sample.load)));
  if (
    typeof sample.totalMemoryBytes === 'number' &&
    Number.isFinite(sample.totalMemoryBytes) &&
    sample.totalMemoryBytes > 0 &&
    sample.totalMemoryBytes <= MEMORY_CONSTRAINED_HOST_BYTES
  ) {
    return Math.min(cpuBounded, MEMORY_CONSTRAINED_MAX_BUILD_JOBS);
  }
  return cpuBounded;
}
