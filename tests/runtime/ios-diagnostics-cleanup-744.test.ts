import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeIosRuntimePerformance,
  pruneIosArtifactHistory,
  selectIosVerificationMode,
} from '../../src/runtime/plugins/ios/diagnostics-and-cleanup.js';

describe('iOS Diagnostics, Cleanup & Verification Policy (#744 item 08)', () => {
  test('selectIosVerificationMode avoids mandatory XCTest for UI previews and enforces full checks for release gate', () => {
    const ui = selectIosVerificationMode('ui_preview');
    expect(ui.runPreviewScreenshot).toBe(true);
    expect(ui.runXcTest).toBe(false);

    const functional = selectIosVerificationMode('functional_change');
    expect(functional.runXcTest).toBe(true);

    const release = selectIosVerificationMode('release_gate');
    expect(release.runBuild).toBe(true);
    expect(release.runPreviewScreenshot).toBe(true);
    expect(release.runXcTest).toBe(true);
    expect(release.requireExactShaReceipt).toBe(true);
  });

  test('analyzeIosRuntimePerformance detects launch latency, memory pressure/Jetsam, and main-thread hitches', () => {
    const log = [
      '2026-12-09 18:00:01 App launch completed in 2450ms',
      '2026-12-09 18:00:04 Memory footprint 620.5 MB',
      '2026-12-09 18:00:05 Received didReceiveMemoryWarning',
      '2026-12-09 18:00:06 Main thread blocked for 610ms during table reload',
      '2026-12-09 18:00:08 EXC_RESOURCE RESOURCE_TYPE_MEMORY jetsam killed process',
    ].join('\n');

    const report = analyzeIosRuntimePerformance({ logText: log });
    expect(report.health).toBe('critical');
    expect(report.launchDurationMs).toBe(2450);
    expect(report.slowLaunch).toBe(true);
    expect(report.peakMemoryMb).toBe(620.5);
    expect(report.memoryWarningCount).toBe(1);
    expect(report.jetsamOrOomCount).toBe(1);
    expect(report.hitchCount).toBe(1);
    expect(report.maxHitchMs).toBe(610);
    expect(report.findings.map((f) => f.category)).toEqual(['launch', 'memory', 'hitch']);

    const healthy = analyzeIosRuntimePerformance({
      logText: 'App launch completed in 420ms\nMemory footprint 118 MB',
    });
    expect(healthy.health).toBe('healthy');
    expect(healthy.findings).toEqual([]);
  });

  test('pruneIosArtifactHistory preserves newest incremental DerivedData buckets and defaults to dryRun', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-ios-prune-'));
    try {
      const dd = join(root, 'DerivedData');
      const shots = join(root, 'screenshots');
      mkdirSync(join(dd, 'build-warm-1'), { recursive: true });
      mkdirSync(join(dd, 'build-warm-2'), { recursive: true });
      mkdirSync(join(dd, 'build-old-3'), { recursive: true });
      mkdirSync(shots, { recursive: true });

      writeFileSync(join(dd, 'build-warm-1', 'a.bin'), 'x'.repeat(100));
      writeFileSync(join(dd, 'build-warm-2', 'b.bin'), 'y'.repeat(100));
      writeFileSync(join(dd, 'build-old-3', 'c.bin'), 'z'.repeat(256));
      writeFileSync(join(shots, 'old-shot.png'), 'p'.repeat(64));

      const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
      const oldSec = (nowMs - 100 * 3_600_000) / 1000;
      const midSec = (nowMs - 20 * 3_600_000) / 1000;
      const freshSec = (nowMs - 1 * 3_600_000) / 1000;

      utimesSync(join(dd, 'build-warm-1'), freshSec, freshSec);
      utimesSync(join(dd, 'build-warm-2'), midSec, midSec);
      utimesSync(join(dd, 'build-old-3'), oldSec, oldSec);
      utimesSync(join(shots, 'old-shot.png'), oldSec, oldSec);

      const preview = pruneIosArtifactHistory({
        artifactRoot: root,
        maxAgeHours: 72,
        keepNewestPerBucket: 2,
        nowMs,
      });
      expect(preview.dryRun).toBe(true);
      expect(preview.candidates.map((c) => c.name)).toEqual(['build-old-3']);
      expect(preview.deletedPaths).toEqual([]);
      expect(preview.reclaimableBytes).toBe(256);
      expect(existsSync(join(dd, 'build-old-3'))).toBe(true);

      const applied = pruneIosArtifactHistory({
        artifactRoot: root,
        maxAgeHours: 72,
        keepNewestPerBucket: 2,
        dryRun: false,
        nowMs,
      });
      expect(applied.dryRun).toBe(false);
      expect(applied.deletedPaths).toEqual([join(dd, 'build-old-3')]);
      expect(applied.reclaimedBytes).toBe(256);
      expect(existsSync(join(dd, 'build-old-3'))).toBe(false);
      expect(existsSync(join(dd, 'build-warm-1'))).toBe(true);
      expect(existsSync(join(dd, 'build-warm-2'))).toBe(true);
      expect(existsSync(join(shots, 'old-shot.png'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
