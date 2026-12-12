import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { controllerSystemRoot } from '../../src/effects/controller-home';
import {
  cleanupExecutionArtifactsForJob,
  cleanupOrphanedExecutionArtifacts,
  readExecutionArtifact,
  writeExecutionArtifact,
} from '../../src/runtime/evidence/artifact-store';
import { deleteOutputHandleIndexEntry, readOutputHandleIndexEntry } from '../../src/runtime/evidence/output-handle-index';
import {
  cleanupControllerResultStore,
  readControllerResult,
  writeControllerResult,
} from '../../src/runtime/evidence/result-store';
import type { ExecutionJob } from '../../src/runtime/execution/jobs/types';

const homes: string[] = [];

function createHome(prefix = 'forge-evidence-754-'): string {
  const value = mkdtempSync(join(tmpdir(), prefix));
  homes.push(value);
  return value;
}

function makeJob(overrides: Partial<ExecutionJob> = {}): ExecutionJob {
  return {
    jobId: 'job-754-a08',
    repoId: 'repo-754',
    origin: { actor: 'owner-754' },
    payload: {},
    ...overrides,
  } as ExecutionJob;
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true });
});

describe('Evidence stores crash windows, orphan retention, fingerprint, and redaction (#754 A08)', () => {
  test('crash window 1: orphan data without record fails closed on read and is reclaimed after TTL', () => {
    const controllerHome = createHome();
    const resultDataDir = join(controllerSystemRoot(controllerHome), 'outputs', 'results', 'data');
    const artifactDataDir = join(controllerSystemRoot(controllerHome), 'outputs', 'artifacts', 'data');
    mkdirSync(resultDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(artifactDataDir, { recursive: true, mode: 0o700 });

    const orphanResultId = 'res_orphan_crash_1';
    const protectedOrphanId = 'res_orphan_protected';
    const orphanArtifactId = 'ART-orphan-crash-1';

    writeFileSync(join(resultDataDir, `${orphanResultId}.json`), JSON.stringify({ ok: true }));
    writeFileSync(join(resultDataDir, `${protectedOrphanId}.json`), JSON.stringify({ keep: true }));
    writeFileSync(join(artifactDataDir, `${orphanArtifactId}.json`), JSON.stringify({ partial: true }));

    expect(() =>
      readControllerResult({
        controllerHome,
        resultRef: `result://${orphanResultId}`,
        sessionId: 'sess-1',
        principalId: 'owner-754',
      }),
    ).toThrow('RESULT_LOCATOR_NOT_FOUND');
    expect(() => readExecutionArtifact(controllerHome, orphanArtifactId, 65_536, { principalId: 'owner-754' })).toThrow(
      'ARTIFACT_LOCATOR_NOT_FOUND',
    );

    const futureNow = Date.now() + 10 * 24 * 60 * 60_000;
    const ttlMs = 7 * 24 * 60 * 60_000;
    const resultCleanup = cleanupControllerResultStore(controllerHome, {
      nowMs: futureNow,
      ttlMs,
      protectedResultIds: [protectedOrphanId],
    });
    expect(resultCleanup.removedResultIds).toContain(orphanResultId);
    expect(resultCleanup.protectedSkipped).toBe(1);
    expect(existsSync(join(resultDataDir, `${orphanResultId}.json`))).toBe(false);
    expect(existsSync(join(resultDataDir, `${protectedOrphanId}.json`))).toBe(true);

    const artifactCleanup = cleanupOrphanedExecutionArtifacts(controllerHome, {
      nowMs: futureNow,
      ttlMs,
    });
    expect(artifactCleanup.removedArtifactIds).toContain(orphanArtifactId);
    expect(existsSync(join(artifactDataDir, `${orphanArtifactId}.json`))).toBe(false);
  });

  test('crash window 2: missing output_handle_index lazily re-indexes on canonical read and detects subsequent tampering', () => {
    const controllerHome = createHome();
    const job = makeJob();

    const result = writeControllerResult({
      controllerHome,
      repoId: 'repo-754',
      sessionId: 'sess-1',
      principalId: 'owner-754',
      kind: 'command',
      value: { status: 'ok', count: 1 },
    });
    expect(deleteOutputHandleIndexEntry(controllerHome, { handleId: result.resultId, kind: 'result' })).toBe(true);
    expect(readOutputHandleIndexEntry(controllerHome, result.resultId)).toBeUndefined();

    const loadedResult = readControllerResult({
      controllerHome,
      resultRef: result.resultRef,
      sessionId: 'sess-1',
      principalId: 'owner-754',
    });
    expect(JSON.parse(String(loadedResult.items))).toEqual({ status: 'ok', count: 1 });
    expect(readOutputHandleIndexEntry(controllerHome, result.resultId)?.fingerprint).toBeTruthy();

    const artifact = writeExecutionArtifact(controllerHome, job, 'job-result', { status: 'done', count: 2 });
    expect(deleteOutputHandleIndexEntry(controllerHome, { handleId: artifact.artifactId, kind: 'artifact' })).toBe(true);
    expect(readOutputHandleIndexEntry(controllerHome, artifact.artifactId)).toBeUndefined();

    const loadedArtifact = readExecutionArtifact(controllerHome, artifact.artifactId, 65_536, {
      principalId: 'owner-754',
    });
    expect(loadedArtifact.content).toEqual({ status: 'done', count: 2 });
    expect(readOutputHandleIndexEntry(controllerHome, artifact.artifactId)?.fingerprint).toBeTruthy();

    // Tamper with artifact data after lazy re-index -> must fail closed.
    writeFileSync(artifact.path, JSON.stringify({ status: 'tampered' }));
    expect(() =>
      readExecutionArtifact(controllerHome, artifact.artifactId, 65_536, { principalId: 'owner-754' }),
    ).toThrow('OUTPUT_HANDLE_FINGERPRINT_MISMATCH');
  });

  test('cleanupExecutionArtifactsForJob recovers cleanly when data file is already missing', () => {
    const controllerHome = createHome();
    const job = makeJob({ jobId: 'job-missing-data' });
    const artifact = writeExecutionArtifact(controllerHome, job, 'job-result', { ok: true });
    rmSync(artifact.path, { force: true });

    const report = cleanupExecutionArtifactsForJob(controllerHome, 'repo-754', 'job-missing-data');
    expect(report.matched).toBe(1);
    expect(report.removed).toBe(1);
    expect(report.blockers).toEqual([]);
    expect(readOutputHandleIndexEntry(controllerHome, artifact.artifactId)).toBeUndefined();
    const recordPath = join(controllerSystemRoot(controllerHome), 'outputs', 'artifacts', 'records', `${artifact.artifactId}.json`);
    expect(existsSync(recordPath)).toBe(false);
  });

  test('artifact-store redacts secrets on write, enforces 0o700/0o600 permissions, and sanitizes legacy unredacted instance artifacts on read', () => {
    const controllerHome = createHome();
    const job = makeJob({ jobId: 'job-redact' });
    const artifact = writeExecutionArtifact(controllerHome, job, 'job-error', {
      message: 'Request failed with Authorization: Bearer super-secret-token-value',
      apiKey: 'sk-1234567890abcdef1234567890',
    });

    expect(artifact.redaction?.redactionCount).toBeGreaterThanOrEqual(2);
    const rawOnDisk = readFileSync(artifact.path, 'utf8');
    expect(rawOnDisk).not.toContain('super-secret-token-value');
    expect(rawOnDisk).not.toContain('sk-1234567890abcdef1234567890');

    if (process.platform !== 'win32') {
      const dataMode = statSync(artifact.path).mode & 0o777;
      const rootDataDirMode = statSync(join(controllerSystemRoot(controllerHome), 'outputs', 'artifacts', 'data')).mode & 0o777;
      expect(dataMode).toBe(0o600);
      expect(rootDataDirMode).toBe(0o700);
    }

    // Simulate a pre-existing unredacted canonical artifact written before redaction enforcement.
    const unredacted = writeExecutionArtifact(controllerHome, job, 'evidence', { note: 'clean' });
    writeFileSync(unredacted.path, JSON.stringify({ note: 'leaked', token: 'ghp_1234567890abcdefghij123456' }));
    // Re-register with the unredacted fingerprint so resolveArtifact accepts it, then readExecutionArtifact must sanitize in-place.
    deleteOutputHandleIndexEntry(controllerHome, { handleId: unredacted.artifactId, kind: 'artifact' });

    const firstRead = readExecutionArtifact(controllerHome, unredacted.artifactId, 65_536, {
      principalId: 'owner-754',
    });
    expect(JSON.stringify(firstRead.content)).not.toContain('ghp_1234567890abcdefghij123456');
    expect(firstRead.artifact.redaction?.redactionCount).toBeGreaterThanOrEqual(1);

    // Subsequent read must pass fingerprint verification against the refreshed index entry.
    const secondRead = readExecutionArtifact(controllerHome, unredacted.artifactId, 65_536, {
      principalId: 'owner-754',
    });
    expect(secondRead.content).toEqual(firstRead.content);
  });
});
