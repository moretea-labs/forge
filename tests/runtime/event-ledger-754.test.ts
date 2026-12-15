import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  appendJobEvent,
  appendRuntimeEvent,
  readJobEvents,
  readJobEventsWithStatus,
  readRuntimeEvents,
  rebuildJobEventProjection,
} from '../../src/runtime/evidence/event-ledger';
import { summarizeJobEventsWithStatus } from '../../adapters/mcp/runtime-gateway/runtime-tool-shared';
import { deriveExecutionJobTimingSnapshots } from '../../src/runtime/diagnostics/connectivity-observability';
import type { ExecutionJob } from '../../src/runtime/execution/jobs/types';
import { repositoryControllerRoot } from '../../src/effects/controller-home';
import type { MultiRepositoryMcpToolContext } from '../../adapters/mcp/multi-repository';

const tempDirs: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-event-ledger-754-'));
  tempDirs.push(dir);
  return dir;
}

function makeJob(repoId: string, jobId: string): ExecutionJob {
  return {
    schemaVersion: 1,
    jobId,
    repoId,
    type: 'repository-command',
    priority: 'P1',
    status: 'running',
    revision: 1,
    requestId: `req-${jobId}`,
    origin: {
      source: 'test',
      correlationId: 'corr-1',
    },
    payload: {
      operation: 'test_op',
    },
    resourceClaims: [],
    queuedAt: '2026-12-11T00:00:00.000Z',
    startedAt: '2026-12-11T00:00:01.000Z',
  } as unknown as ExecutionJob;
}

function jobLedgerFile(home: string, repoId: string, jobId: string): string {
  return join(repositoryControllerRoot(home, repoId), 'events', 'jobs', `${jobId}.jsonl`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('event-ledger bounded reader and status (#754 A07)', () => {
  test('distinguishes absent ledger from ok and io_error', () => {
    const home = makeHome();
    const repoId = 'repo-a07';

    const absent = readJobEventsWithStatus(home, repoId, 'job-missing');
    expect(absent.status).toBe('absent');
    expect(absent.events).toEqual([]);
    expect(absent.truncated).toBe(false);
    expect(absent.partialTail).toBe(false);
    expect(absent.corruptLineCount).toBe(0);

    // Create a directory at the job ledger path to trigger EISDIR
    const dirPath = jobLedgerFile(home, repoId, 'job-eisdir');
    mkdirSync(dirPath, { recursive: true });
    const ioErr = readJobEventsWithStatus(home, repoId, 'job-eisdir');
    expect(ioErr.status).toBe('io_error');
    expect(ioErr.events).toEqual([]);
    expect(ioErr.errorCode).toBe('EISDIR');
  });

  test('preserves valid events on partial tail and malformed lines', () => {
    const home = makeHome();
    const repoId = 'repo-a07';
    const job = makeJob(repoId, 'job-partial');

    const e1 = appendJobEvent(home, job, 'job_dispatched', { step: 1 });
    const e2 = appendJobEvent(home, job, 'job_running', { step: 2 });

    // Append an unterminated partial JSON tail
    const path = jobLedgerFile(home, repoId, job.jobId);
    const partialLine = '{"schemaVersion":1,"eventId":"EVT-partial"';
    writeFileSync(path, `${JSON.stringify(e1)}\n${JSON.stringify(e2)}\n${partialLine}`, 'utf8');

    const partialResult = readJobEventsWithStatus(home, repoId, job.jobId);
    expect(partialResult.status).toBe('partial_tail');
    expect(partialResult.partialTail).toBe(true);
    expect(partialResult.corruptLineCount).toBe(0);
    expect(partialResult.events.map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId]);
    expect(readJobEvents(home, repoId, job.jobId).map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId]);

    // Now write a malformed line in the middle and keep valid lines around it
    writeFileSync(path, `${JSON.stringify(e1)}\n{not-valid-json\n${JSON.stringify(e2)}\n`, 'utf8');

    const corruptResult = readJobEventsWithStatus(home, repoId, job.jobId);
    expect(corruptResult.status).toBe('corrupt');
    expect(corruptResult.corruptLineCount).toBe(1);
    expect(corruptResult.errorCode).toBe('JOB_EVENT_LEDGER_CORRUPT');
    expect(corruptResult.events.map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId]);
  });

  test('bounds large (>1MiB) job event ledgers to the tail window and preserves recent valid events', () => {
    const home = makeHome();
    const repoId = 'repo-a07';
    const job = makeJob(repoId, 'job-large');
    const path = jobLedgerFile(home, repoId, job.jobId);
    mkdirSync(join(repositoryControllerRoot(home, repoId), 'events', 'jobs'), { recursive: true });

    const pad = 'x'.repeat(2048);
    const lines: string[] = [];
    for (let i = 0; i < 650; i += 1) {
      lines.push(
        JSON.stringify({
          schemaVersion: 1,
          eventId: `EVT-${i}`,
          eventType: 'job_progress',
          repoId,
          entityType: 'job',
          entityId: job.jobId,
          requestId: job.requestId,
          revision: 1,
          occurredAt: '2026-12-11T00:00:05.000Z',
          data: { index: i, pad },
        }),
      );
    }
    writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');

    const result = readJobEventsWithStatus(home, repoId, job.jobId, 50);
    expect(result.status).toBe('truncated');
    expect(result.truncated).toBe(true);
    expect(result.partialTail).toBe(false);
    expect(result.corruptLineCount).toBe(0);
    expect(result.events).toHaveLength(50);
    expect(result.events[0]?.eventId).toBe('EVT-600');
    expect(result.events[49]?.eventId).toBe('EVT-649');
  });

  test('maintains consumers: runtime-tool-shared and connectivity-observability surface ledger status while preserving valid events', () => {
    const home = makeHome();
    const repoId = 'repo-a07';
    const job = makeJob(repoId, 'job-consumers');

    const e1 = appendJobEvent(home, job, 'job_dispatched', { ok: true });
    const e2 = appendJobEvent(home, job, 'job_running', { ok: true });
    const path = jobLedgerFile(home, repoId, job.jobId);
    writeFileSync(path, `${JSON.stringify(e1)}\n{corrupt\n${JSON.stringify(e2)}\n`, 'utf8');

    const fakeCtx = {
      controllerHome: home,
      repositoryAccess: {
        list: () => [],
      },
    } as unknown as MultiRepositoryMcpToolContext;

    const summary = summarizeJobEventsWithStatus(fakeCtx, repoId, job.jobId);
    expect(summary.eventLedgerStatus).toBe('corrupt');
    expect(summary.eventLedgerCorruptLineCount).toBe(1);
    expect(summary.events).toHaveLength(2);

    const timings = deriveExecutionJobTimingSnapshots(home, repoId, [job], '2026-12-11T00:00:10.000Z');
    expect(timings).toHaveLength(1);
    expect(timings[0]?.evidence.some((line) => line.includes('job_dispatched @'))).toBe(true);
    expect(
      timings[0]?.evidence.some((line) => line.includes('job event ledger corrupt (JOB_EVENT_LEDGER_CORRUPT)')),
    ).toBe(true);
  });

  test('readRuntimeEvents keeps throwing RUNTIME_EVENT_LEDGER_CORRUPT on malformed runtime ledger', () => {
    const home = makeHome();
    const repoId = 'repo-a07';
    appendRuntimeEvent(home, {
      eventType: 'lease_acquired',
      repoId,
      entityType: 'lease',
      entityId: 'lease-1',
      requestId: 'req-1',
      revision: 1,
    });
    const runtimePath = join(repositoryControllerRoot(home, repoId), 'events', 'ledger.jsonl');
    writeFileSync(runtimePath, '{"bad-json"\n', { flag: 'a' });
    expect(() => readRuntimeEvents(home, repoId)).toThrow('RUNTIME_EVENT_LEDGER_CORRUPT');
  });

  test('reconciles missing or lagging per-job projection from canonical repo ledger after crash between writes (#754 A06)', () => {
    const home = makeHome();
    const repoId = 'repo-a06';
    const job = makeJob(repoId, 'job-crash');
    const otherJob = makeJob(repoId, 'job-other');

    const e1 = appendJobEvent(home, job, 'job_dispatched', { step: 1 });
    appendJobEvent(home, otherJob, 'job_dispatched', { step: 0 });
    const e2 = appendJobEvent(home, job, 'job_running', { step: 2 });

    // Simulate crash between canonical ledgerPath write and jobEventPath write by
    // truncating jobEventPath back to only e1 (or deleting it completely).
    const path = jobLedgerFile(home, repoId, job.jobId);
    writeFileSync(path, `${JSON.stringify(e1)}\n`, 'utf8');

    const lagging = readJobEventsWithStatus(home, repoId, job.jobId);
    expect(lagging.status).toBe('ok');
    expect(lagging.events.map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId]);

    // Simulate complete absence of per-job projection file while canonical ledger has both events.
    rmSync(path, { force: true });
    const recovered = readJobEventsWithStatus(home, repoId, job.jobId);
    expect(recovered.status).toBe('ok');
    expect(recovered.events.map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId]);

    // Explicit rebuild restores the per-job projection file on disk without mixing other jobs.
    const rebuilt = rebuildJobEventProjection(home, repoId, job.jobId);
    expect(rebuilt).toEqual({ rebuilt: true, eventCount: 2, sourceStatus: 'ok' });

    // Remove canonical ledger to prove the rebuilt projection file on disk now holds both events.
    const runtimePath = join(repositoryControllerRoot(home, repoId), 'events', 'ledger.jsonl');
    rmSync(runtimePath, { force: true });
    const fromRebuiltFile = readJobEventsWithStatus(home, repoId, job.jobId);
    expect(fromRebuiltFile.status).toBe('ok');
    expect(fromRebuiltFile.events.map((e) => e.eventId)).toEqual([e1.eventId, e2.eventId]);
  });
});
