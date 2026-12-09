import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { collectRuntimePerformanceDiagnostics } from '../../src/runtime/diagnostics/performance';
import { cleanupControllerResultStore, writeControllerResult } from '../../src/runtime/evidence/result-store';
import {
  assertStorageHeadroom,
  collectStorageBaseline,
  readStorageCapacity,
  withStorageCapacityProbeOverride,
} from '../../src/runtime/shared/storage-capacity';

const GIB = 1024 ** 3;
const homes: string[] = [];

function createTempDir(prefix = 'forge-storage-742-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  homes.push(dir);
  return dir;
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe('Storage baseline, low-disk fixture, and bounded convergence (#742)', () => {
  test('collects storage baseline by volume/project/class with explicit unknowns', () => {
    const root = createTempDir();
    const resultsDir = join(root, 'results');
    const logsDir = join(root, 'logs');
    const missingDir = join(root, 'does-not-exist');
    mkdirSync(resultsDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });

    writeFileSync(join(resultsDir, 'r1.json'), 'x'.repeat(2048));
    writeFileSync(join(resultsDir, 'r2.json'), 'y'.repeat(1024));
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(join(logsDir, `build-${i}.log`), 'z'.repeat(512));
    }

    const baseline = collectStorageBaseline({
      volumePath: root,
      maxEntriesPerClass: 3,
      statfsReader: () => ({ bsize: 4096, bavail: Math.floor((80 * GIB) / 4096) }),
      targets: [
        { project: 'forge', storageClass: 'results', path: resultsDir },
        { project: 'forge', storageClass: 'logs', path: logsDir },
        { project: 'avela', storageClass: 'derived_data', path: missingDir },
      ],
    });

    expect(baseline.volume.pressure).toBe('normal');
    expect(baseline.volume.availableGiB).toBe(80);
    expect(baseline.classes.find((c) => c.storageClass === 'results')).toMatchObject({
      project: 'forge',
      status: 'measured',
      logicalBytes: 3072,
      scannedEntries: 2,
    });
    expect(baseline.classes.find((c) => c.storageClass === 'logs')?.status).toBe('truncated');
    expect(baseline.classes.find((c) => c.storageClass === 'derived_data')?.status).toBe('absent');
    expect(baseline.unknowns).toContain('forge:logs:truncated');

    const unknownVolume = collectStorageBaseline({
      volumePath: root,
      statfsReader: () => {
        throw new Error('EACCES');
      },
      targets: [{ project: 'forge', storageClass: 'results', path: resultsDir }],
    });
    expect(unknownVolume.volume.pressure).toBe('unknown');
    expect(unknownVolume.unknowns.some((item) => item.startsWith('volume_capacity_unknown:'))).toBe(true);
  });

  test('injects controlled low-disk conditions without filling host disk and fails closed on insufficient headroom', () => {
    const repoRoot = createTempDir('forge-lowdisk-742-');

    // Warning tier (< 50 GiB, >= 30 GiB)
    const warning = withStorageCapacityProbeOverride(
      () => ({ bsize: 4096, bavail: Math.floor((40 * GIB) / 4096) }),
      () =>
        collectRuntimePerformanceDiagnostics({
          repoId: 'repo_742',
          repoRoot,
          includeProcesses: false,
          includeTempDirs: false,
        }),
    );
    expect(warning.storage.pressure).toBe('warning');
    expect(warning.findings.some((f) => f.code === 'LOW_DISK_SPACE' && f.severity === 'warning')).toBe(true);

    // Critical tier (< 30 GiB) + headroom guard rejection (near-zero free space: 4 MiB)
    const critical = withStorageCapacityProbeOverride(
      () => ({ bsize: 4096, bavail: 1024 }), // 4 MiB
      () => {
        const diag = collectRuntimePerformanceDiagnostics({
          repoId: 'repo_742',
          repoRoot,
          includeProcesses: false,
          includeTempDirs: false,
        });
        expect(() =>
          assertStorageHeadroom(repoRoot, {
            operation: 'runtime_maintenance_state_write',
            requiredBytes: 64 * 1024,
            reserveBytes: 16 * 1024 * 1024,
          }),
        ).toThrow('FORGE_STORAGE_HEADROOM_LOW');
        return diag;
      },
    );
    expect(critical.storage.pressure).toBe('critical');
    expect(critical.findings.some((f) => f.code === 'LOW_DISK_SPACE' && f.severity === 'critical')).toBe(true);
    expect(critical.recommendations.some((rec) => rec.includes('generated-cache retention'))).toBe(true);

    // Unknown statfs observation remains non-blocking for headroom check (underlying write remains authoritative)
    const unknownSnap = withStorageCapacityProbeOverride(
      () => {
        throw new Error('statfs unavailable');
      },
      () => {
        expect(readStorageCapacity(repoRoot).pressure).toBe('unknown');
        return assertStorageHeadroom(repoRoot, {
          operation: 'fallback_check',
          requiredBytes: 1024,
          reserveBytes: 1024,
        });
      },
    );
    expect(unknownSnap.pressure).toBe('unknown');
  });

  test('proves bounded maintenance converges across backlog/starvation passes while protecting active references', () => {
    const controllerHome = createTempDir('forge-converge-742-');
    const resultsRoot = join(controllerHome, 'system', 'outputs', 'results');
    const createdIds: string[] = [];

    for (let i = 0; i < 12; i += 1) {
      const rec = writeControllerResult({
        controllerHome,
        repoId: 'repo_742',
        sessionId: 'sess_742',
        principalId: 'principal_742',
        kind: i % 2 === 0 ? 'command' : 'validation',
        value: { wave: i, payload: 'd'.repeat(4096) },
      });
      createdIds.push(rec.resultId);
    }

    const protectedIds = new Set([createdIds[0]!, createdIds[11]!]);
    const before = collectStorageBaseline({
      volumePath: controllerHome,
      targets: [{ project: 'forge', storageClass: 'results', path: resultsRoot }],
    });
    expect(before.totalMeasuredBytes).toBeGreaterThan(40_000);

    const futureNow = Date.now() + 10 * 24 * 60 * 60_000;
    const ttlMs = 7 * 24 * 60 * 60_000;

    // Pass 1 under tight removal budget: must honor maxRemovals, report backlog exhaustion, and skip protected refs.
    const pass1 = cleanupControllerResultStore(controllerHome, {
      nowMs: futureNow,
      ttlMs,
      maxRemovals: 3,
      protectedResultIds: protectedIds,
    });
    expect(pass1.removed).toBe(3);
    expect(pass1.eligible).toBe(10);
    expect(pass1.protectedSkipped).toBe(2);
    expect(pass1.budgetExhausted).toBe(true);

    // Run bounded passes until convergence (must terminate in <= 5 passes for 10 eligible items at budget 3).
    let passes = 1;
    let last = pass1;
    while (last.budgetExhausted && passes < 10) {
      last = cleanupControllerResultStore(controllerHome, {
        nowMs: futureNow,
        ttlMs,
        maxRemovals: 3,
        protectedResultIds: protectedIds,
      });
      passes += 1;
    }
    expect(passes).toBeLessThanOrEqual(5);
    expect(last.budgetExhausted).toBe(false);

    // Steady-state pass must show zero remaining eligible items and both protected references intact.
    const steady = cleanupControllerResultStore(controllerHome, {
      nowMs: futureNow,
      ttlMs,
      maxRemovals: 3,
      protectedResultIds: protectedIds,
    });
    expect(steady.eligible).toBe(0);
    expect(steady.removed).toBe(0);
    expect(steady.protectedSkipped).toBe(2);
    expect(steady.budgetExhausted).toBe(false);

    const after = collectStorageBaseline({
      volumePath: controllerHome,
      targets: [{ project: 'forge', storageClass: 'results', path: resultsRoot }],
    });
    expect(after.totalMeasuredBytes).toBeLessThan(before.totalMeasuredBytes / 3);
  });
});
