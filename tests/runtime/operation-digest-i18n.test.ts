import { describe, expect, test } from 'bun:test';
import { buildJobOperationDigest } from '../../src/runtime/control-plane/facade/operation-digest';
import type { ExecutionJob } from '../../src/runtime/execution/jobs/types';

function makeJob(overrides: Partial<ExecutionJob>): ExecutionJob {
  return {
    jobId: 'job-1',
    type: 'run_check',
    status: 'succeeded',
    payload: { operation: 'run_check' },
    createdAt: '2026-12-22T00:00:00.000Z',
    queuedAt: '2026-12-22T00:00:00.000Z',
    ...overrides,
  } as ExecutionJob;
}

describe('operation-digest i18n codes', () => {
  test('emits completed_with_files and completed summaryCode', () => {
    const withFiles = buildJobOperationDigest(
      makeJob({ result: { changedFiles: ['src/a.ts', 'src/b.ts'] } }),
    );
    expect(withFiles.summaryCode).toBe('completed_with_files');
    expect(withFiles.summaryParams).toEqual({ operation: 'run_check', fileCount: 2 });

    const plain = buildJobOperationDigest(makeJob({ result: {} }));
    expect(plain.summaryCode).toBe('completed');
    expect(plain.summaryParams).toEqual({ operation: 'run_check' });
  });

  test('emits still_in_phase, in_phase, and failed_with_error summaryCode', () => {
    const waiting = buildJobOperationDigest(makeJob({ status: 'running' }), { waited: true });
    expect(waiting.summaryCode).toBe('still_in_phase');
    expect(waiting.summaryParams).toEqual({ operation: 'run_check', phase: 'running' });

    const queued = buildJobOperationDigest(makeJob({ status: 'queued' }));
    expect(queued.summaryCode).toBe('in_phase');
    expect(queued.summaryParams).toEqual({ operation: 'run_check', phase: 'queued' });

    const failed = buildJobOperationDigest(
      makeJob({ status: 'failed', error: { code: 'CHECK_FAILED', message: 'tests failed', retryable: false } }),
    );
    expect(failed.summaryCode).toBe('failed_with_error');
    expect(failed.summaryParams?.operation).toBe('run_check');
    expect(failed.summaryParams?.errorMessage).toBe('tests failed');
  });
});
