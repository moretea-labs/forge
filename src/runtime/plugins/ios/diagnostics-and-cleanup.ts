import { existsSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const IOS_ALLOWED_ARTIFACT_BUCKETS = [
  'DerivedData',
  'screenshots',
  'logs',
  'build-reports',
  'test-results',
] as const;

export type IosArtifactBucket = (typeof IOS_ALLOWED_ARTIFACT_BUCKETS)[number];

export interface IosPerformanceDiagnosticsInput {
  logText: string;
  launchElapsedMs?: number;
  slowLaunchThresholdMs?: number;
  hitchThresholdMs?: number;
  memoryWarningMb?: number;
  maxSampleLines?: number;
}

export interface IosPerformanceFinding {
  category: 'launch' | 'memory' | 'hitch';
  severity: 'warning' | 'critical';
  message: string;
  evidence?: string;
}

export interface IosPerformanceDiagnosticsReport {
  ok: true;
  health: 'healthy' | 'warning' | 'critical';
  launchDurationMs: number | null;
  slowLaunch: boolean;
  peakMemoryMb: number | null;
  memoryWarningCount: number;
  jetsamOrOomCount: number;
  hitchCount: number;
  maxHitchMs: number | null;
  findings: IosPerformanceFinding[];
  sampleLines: string[];
}

export interface IosArtifactPruneInput {
  artifactRoot: string;
  buckets?: readonly IosArtifactBucket[];
  maxAgeHours?: number;
  keepNewestPerBucket?: number;
  dryRun?: boolean;
  nowMs?: number;
}

export interface IosArtifactPruneCandidate {
  bucket: IosArtifactBucket;
  name: string;
  path: string;
  sizeBytes: number;
  ageHours: number;
}

export interface IosArtifactPruneReport {
  ok: true;
  artifactRoot: string;
  dryRun: boolean;
  scannedBuckets: IosArtifactBucket[];
  keptCount: number;
  candidates: IosArtifactPruneCandidate[];
  deletedPaths: string[];
  reclaimableBytes: number;
  reclaimedBytes: number;
}

export type IosVerificationIntent = 'ui_preview' | 'functional_change' | 'release_gate';

export interface IosVerificationPolicy {
  intent: IosVerificationIntent;
  runBuild: boolean;
  runPreviewScreenshot: boolean;
  runXcTest: boolean;
  requireExactShaReceipt: boolean;
  reason: string;
}

export function selectIosVerificationMode(intent: IosVerificationIntent): IosVerificationPolicy {
  switch (intent) {
    case 'ui_preview':
      return {
        intent,
        runBuild: true,
        runPreviewScreenshot: true,
        runXcTest: false,
        requireExactShaReceipt: false,
        reason: 'UI development prioritizes incremental build and real preview screenshot without mandatory XCTest.',
      };
    case 'functional_change':
      return {
        intent,
        runBuild: true,
        runPreviewScreenshot: false,
        runXcTest: true,
        requireExactShaReceipt: false,
        reason: 'Functional changes execute focused XCTest verification on demand.',
      };
    case 'release_gate':
      return {
        intent,
        runBuild: true,
        runPreviewScreenshot: true,
        runXcTest: true,
        requireExactShaReceipt: true,
        reason: 'Release acceptance runs full build, preview, XCTest, and exact SHA delivery identity verification.',
      };
  }
}

interface IosPerformanceScanState {
  launchDurationMs: number | null;
  peakMemoryMb: number | null;
  memoryWarningCount: number;
  jetsamOrOomCount: number;
  hitchCount: number;
  maxHitchMs: number | null;
}

function extractLaunchDurationMs(line: string): number | null {
  const msMatch = /(?:app\s+launch|first\s+frame|didFinishLaunchingWithOptions)[^0-9]*(\d+(?:\.\d+)?)\s*ms/i.exec(line);
  if (msMatch) return Math.round(Number(msMatch[1]));

  const secMatch = /(?:app\s+launch|first\s+frame|didFinishLaunchingWithOptions)[^0-9]*(\d+(?:\.\d+)?)\s*s\b/i.exec(
    line,
  );
  if (secMatch) return Math.round(Number(secMatch[1]) * 1000);

  return null;
}

function inspectMemoryMarkers(
  line: string,
  memoryWarningMb: number,
  state: IosPerformanceScanState,
  pushSample: (line: string) => void,
): void {
  const memMatch = /(?:memory|footprint|resident|rss)[^0-9]*(\d+(?:\.\d+)?)\s*mb\b/i.exec(line);
  if (memMatch) {
    const mb = Number(memMatch[1]);
    if (Number.isFinite(mb) && (state.peakMemoryMb === null || mb > state.peakMemoryMb)) {
      state.peakMemoryMb = Number(mb.toFixed(1));
    }
    if (mb >= memoryWarningMb) {
      pushSample(line);
    }
  }
  if (/didReceiveMemoryWarning|memory\s+warning|memory\s+pressure/i.test(line)) {
    state.memoryWarningCount += 1;
    pushSample(line);
  }
  if (/jetsam|EXC_RESOURCE.*MEMORY|out\s+of\s+memory|\bOOM\b/i.test(line)) {
    state.jetsamOrOomCount += 1;
    pushSample(line);
  }
}

function inspectHitchMarkers(
  line: string,
  hitchThresholdMs: number,
  state: IosPerformanceScanState,
  pushSample: (line: string) => void,
): void {
  const hitchMsMatch = /(?:hitch|hang|main\s+thread\s+blocked|frame\s+stall)[^0-9]*(\d+(?:\.\d+)?)\s*ms/i.exec(line);
  if (hitchMsMatch) {
    const ms = Math.round(Number(hitchMsMatch[1]));
    if (ms >= hitchThresholdMs) {
      state.hitchCount += 1;
      state.maxHitchMs = state.maxHitchMs === null ? ms : Math.max(state.maxHitchMs, ms);
      pushSample(line);
    }
    return;
  }
  if (/watchdog\s+timeout|main\s+thread\s+hang|dropped\s+frames/i.test(line)) {
    state.hitchCount += 1;
    pushSample(line);
  }
}

function buildPerformanceFindings(
  state: IosPerformanceScanState,
  slowLaunchThresholdMs: number,
  memoryWarningMb: number,
): { slowLaunch: boolean; findings: IosPerformanceFinding[] } {
  const findings: IosPerformanceFinding[] = [];
  const slowLaunch = state.launchDurationMs !== null && state.launchDurationMs >= slowLaunchThresholdMs;

  if (slowLaunch && state.launchDurationMs !== null) {
    findings.push({
      category: 'launch',
      severity: state.launchDurationMs >= slowLaunchThresholdMs * 2 ? 'critical' : 'warning',
      message: `Launch time ${state.launchDurationMs}ms exceeded threshold ${slowLaunchThresholdMs}ms.`,
    });
  }
  if (state.jetsamOrOomCount > 0) {
    findings.push({
      category: 'memory',
      severity: 'critical',
      message: `Detected ${state.jetsamOrOomCount} Jetsam/OOM memory termination signal(s).`,
    });
  } else if (state.memoryWarningCount > 0 || (state.peakMemoryMb !== null && state.peakMemoryMb >= memoryWarningMb)) {
    findings.push({
      category: 'memory',
      severity: 'warning',
      message: `Memory pressure detected (warnings=${state.memoryWarningCount}, peakMb=${state.peakMemoryMb ?? 'unknown'}).`,
    });
  }
  if (state.hitchCount > 0) {
    findings.push({
      category: 'hitch',
      severity: (state.maxHitchMs ?? 0) >= 500 ? 'critical' : 'warning',
      message: `Detected ${state.hitchCount} UI hitch/hang event(s)${state.maxHitchMs !== null ? ` (max ${state.maxHitchMs}ms)` : ''}.`,
    });
  }
  return { slowLaunch, findings };
}

export function analyzeIosRuntimePerformance(input: IosPerformanceDiagnosticsInput): IosPerformanceDiagnosticsReport {
  const slowLaunchThresholdMs = input.slowLaunchThresholdMs ?? 2_000;
  const hitchThresholdMs = input.hitchThresholdMs ?? 100;
  const memoryWarningMb = input.memoryWarningMb ?? 512;
  const maxSampleLines = Math.min(Math.max(1, input.maxSampleLines ?? 12), 40);

  const state: IosPerformanceScanState = {
    launchDurationMs:
      typeof input.launchElapsedMs === 'number' && Number.isFinite(input.launchElapsedMs)
        ? Math.max(0, Math.round(input.launchElapsedMs))
        : null,
    peakMemoryMb: null,
    memoryWarningCount: 0,
    jetsamOrOomCount: 0,
    hitchCount: 0,
    maxHitchMs: null,
  };

  const sampleLines: string[] = [];
  const pushSample = (line: string) => {
    const trimmed = line.trim();
    if (trimmed && sampleLines.length < maxSampleLines) {
      sampleLines.push(trimmed.slice(0, 240));
    }
  };

  for (const line of input.logText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (state.launchDurationMs === null) {
      const detectedLaunch = extractLaunchDurationMs(line);
      if (detectedLaunch !== null) {
        state.launchDurationMs = detectedLaunch;
        pushSample(line);
      }
    }
    inspectMemoryMarkers(line, memoryWarningMb, state, pushSample);
    inspectHitchMarkers(line, hitchThresholdMs, state, pushSample);
  }

  const { slowLaunch, findings } = buildPerformanceFindings(state, slowLaunchThresholdMs, memoryWarningMb);
  const health: IosPerformanceDiagnosticsReport['health'] = findings.some((f) => f.severity === 'critical')
    ? 'critical'
    : findings.length > 0
      ? 'warning'
      : 'healthy';

  return {
    ok: true,
    health,
    launchDurationMs: state.launchDurationMs,
    slowLaunch,
    peakMemoryMb: state.peakMemoryMb,
    memoryWarningCount: state.memoryWarningCount,
    jetsamOrOomCount: state.jetsamOrOomCount,
    hitchCount: state.hitchCount,
    maxHitchMs: state.maxHitchMs,
    findings,
    sampleLines,
  };
}

function directorySizeBytes(targetPath: string): number {
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const entry of readdirSync(targetPath)) {
    total += directorySizeBytes(join(targetPath, entry));
  }
  return total;
}

export function pruneIosArtifactHistory(input: IosArtifactPruneInput): IosArtifactPruneReport {
  const resolvedRoot = resolve(input.artifactRoot);
  const dryRun = input.dryRun ?? true;
  const maxAgeHours = Math.max(1, input.maxAgeHours ?? 72);
  const keepNewestPerBucket = Math.max(1, input.keepNewestPerBucket ?? 2);
  const nowMs = input.nowMs ?? Date.now();
  const requestedBuckets = input.buckets ?? IOS_ALLOWED_ARTIFACT_BUCKETS;
  const allowedSet = new Set<string>(IOS_ALLOWED_ARTIFACT_BUCKETS);
  const scannedBuckets = requestedBuckets.filter((b): b is IosArtifactBucket => allowedSet.has(b));

  const candidates: IosArtifactPruneCandidate[] = [];
  const deletedPaths: string[] = [];
  let keptCount = 0;
  let reclaimableBytes = 0;
  let reclaimedBytes = 0;

  if (!existsSync(resolvedRoot) || !statSync(resolvedRoot).isDirectory()) {
    return {
      ok: true,
      artifactRoot: resolvedRoot,
      dryRun,
      scannedBuckets,
      keptCount: 0,
      candidates: [],
      deletedPaths: [],
      reclaimableBytes: 0,
      reclaimedBytes: 0,
    };
  }

  for (const bucket of scannedBuckets) {
    const bucketDir = join(resolvedRoot, bucket);
    if (!existsSync(bucketDir) || lstatSync(bucketDir).isSymbolicLink() || !statSync(bucketDir).isDirectory()) {
      continue;
    }

    const entries = readdirSync(bucketDir)
      .map((name) => {
        const fullPath = join(bucketDir, name);
        const lst = lstatSync(fullPath);
        if (lst.isSymbolicLink()) return null;
        return {
          name,
          fullPath,
          mtimeMs: lst.mtimeMs,
        };
      })
      .filter((e): e is { name: string; fullPath: string; mtimeMs: number } => e !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    entries.forEach((entry, index) => {
      const ageHours = Math.max(0, (nowMs - entry.mtimeMs) / 3_600_000);
      if (index < keepNewestPerBucket || ageHours < maxAgeHours) {
        keptCount += 1;
        return;
      }

      const sizeBytes = directorySizeBytes(entry.fullPath);
      candidates.push({
        bucket,
        name: entry.name,
        path: entry.fullPath,
        sizeBytes,
        ageHours: Number(ageHours.toFixed(1)),
      });
      reclaimableBytes += sizeBytes;

      if (!dryRun) {
        rmSync(entry.fullPath, { recursive: true, force: true });
        deletedPaths.push(entry.fullPath);
        reclaimedBytes += sizeBytes;
      }
    });
  }

  return {
    ok: true,
    artifactRoot: resolvedRoot,
    dryRun,
    scannedBuckets,
    keptCount,
    candidates,
    deletedPaths,
    reclaimableBytes,
    reclaimedBytes,
  };
}
