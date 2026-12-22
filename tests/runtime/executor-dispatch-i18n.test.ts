import { describe, expect, test } from 'bun:test';
import { ForgeExecutorDispatcher } from '../../src/runtime/autopilot/executor-dispatch';

describe('executor-dispatch i18n codes', () => {
  test('emits promptCode/promptParams on start and handoff assignments and summaryCode on checkpoints', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => [
        { id: 'demo', name: 'Demo', status: 'ready', priority: 10, rootPath: '/tmp/demo' },
      ],
    });

    const first = dispatcher.sync({
      executorId: 'exec-1',
      now: 1_000,
      workers: [
        {
          workerId: 'w1',
          accountId: 'google:a@example.com',
          email: 'a@example.com',
          authUserIndex: 0,
          status: 'idle',
        },
      ],
    });
    expect(first.assignments).toHaveLength(1);
    expect(first.assignments[0]?.promptCode).toBe('start_project');
    expect(first.assignments[0]?.promptParams?.projectId).toBe('demo');

    const leaseId = first.assignments[0]!.leaseId;
    const rel = dispatcher.release({
      executorId: 'exec-1',
      leaseId,
      reason: 'quota_exhausted',
      now: 2_000,
    });
    expect(rel.ok).toBe(true);
    const cp = dispatcher.getState(2_100).checkpoints.demo;
    expect(cp?.summaryCode).toBe('lease_released');
    expect(cp?.summaryParams?.releaseReason).toBe('quota_exhausted');

    const second = dispatcher.sync({
      executorId: 'exec-1',
      now: 2_200,
      workers: [
        {
          workerId: 'w2',
          accountId: 'google:b@example.com',
          email: 'b@example.com',
          authUserIndex: 1,
          status: 'idle',
        },
      ],
    });
    expect(second.assignments).toHaveLength(1);
    expect(second.assignments[0]?.promptCode).toBe('continue_project_handoff');
    expect(second.assignments[0]?.promptParams?.releaseReason).toBe('quota_exhausted');

    dispatcher.complete({
      executorId: 'exec-1',
      leaseId: second.assignments[0]!.leaseId,
      now: 3_000,
    });
    expect(dispatcher.getState(3_100).checkpoints.demo?.summaryCode).toBe('stage_completed');
  });
});
