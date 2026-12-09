import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForgeExecutorDispatcher } from '../../src/runtime/autopilot/executor-dispatch';
import { startForgeDispatchServer } from '../../adapters/mcp/transports/dispatch-http';

const SAMPLE_PROJECTS = [
  { id: 'leafspan', name: 'Leafspan', status: 'ready' as const, priority: 30 },
  { id: 'avela', name: 'Avela', status: 'ready' as const, priority: 20 },
  { id: 'forge', name: 'Forge', status: 'ready' as const, priority: 10 },
];

describe('ForgeExecutorDispatcher', () => {
  it('assigns 2 distinct projects to 2 idle accounts and leaves the 3rd queued', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => SAMPLE_PROJECTS,
    });
    const res = dispatcher.sync({
      enabledProjects: ['Leafspan', 'Avela', 'Forge'],
      workers: [
        { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
        { workerId: 'acct-b', accountId: 'google:acct-b', email: 'acct-b', authUserIndex: 1, status: 'idle' },
      ],
      now: 1000,
    });

    assert.equal(res.assignments.length, 2);
    assert.equal(res.leases.length, 2);
    const assignedProjects = res.assignments.map((a) => a.projectId);
    assert.deepEqual(assignedProjects, ['leafspan', 'avela']);
    assert.equal(res.projects.find((p) => p.id === 'forge')?.status, 'queued');
  });

  it('assigns only 1 project when only 1 account is participating', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => SAMPLE_PROJECTS,
    });
    const res = dispatcher.sync({
      enabledProjects: ['Leafspan', 'Avela', 'Forge'],
      workers: [
        { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
      ],
      now: 1000,
    });

    assert.equal(res.assignments.length, 1);
    assert.equal(res.assignments[0]?.projectId, 'leafspan');
    assert.equal(res.leases.length, 1);
  });

  it('releases lease on quota_cooldown and hands off with checkpoint to another idle account', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => SAMPLE_PROJECTS,
    });

    const first = dispatcher.sync({
      enabledProjects: ['Leafspan'],
      workers: [
        { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
      ],
      now: 1000,
    });
    assert.equal(first.assignments.length, 1);
    const leaseId = first.assignments[0]!.leaseId;

    const released = dispatcher.release({
      leaseId,
      projectId: 'leafspan',
      accountId: 'google:acct-a',
      reason: 'quota_exhausted',
      checkpointSummary: '已完成 API 路由改造，下一步运行集成测试',
      now: 2000,
    });
    assert.equal(released.releasedCount, 1);
    assert.equal(released.leases.length, 0);

    const second = dispatcher.sync({
      enabledProjects: ['Leafspan'],
      workers: [
        {
          workerId: 'acct-a',
          accountId: 'google:acct-a',
          email: 'acct-a',
          authUserIndex: 0,
          status: 'quota_cooldown',
          quotaResetAt: 999999,
        },
        { workerId: 'acct-b', accountId: 'google:acct-b', email: 'acct-b', authUserIndex: 1, status: 'idle' },
      ],
      now: 3000,
    });

    assert.equal(second.assignments.length, 1);
    assert.equal(second.assignments[0]?.accountId, 'google:acct-b');
    assert.equal(second.assignments[0]?.authUserIndex, 1);
    assert.match(second.assignments[0]?.prompt || '', /已完成 API 路由改造，下一步运行集成测试/);
    assert.match(second.assignments[0]?.prompt || '', /额度耗尽自动交接/);
  });

  it('isolates security_paused worker automatically on sync and reassigns its project', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => SAMPLE_PROJECTS,
    });
    dispatcher.sync({
      enabledProjects: ['Leafspan'],
      workers: [
        { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
      ],
      now: 1000,
    });

    const reassigned = dispatcher.sync({
      enabledProjects: ['Leafspan'],
      workers: [
        { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'security_paused' },
        { workerId: 'acct-b', accountId: 'google:acct-b', email: 'acct-b', authUserIndex: 1, status: 'idle' },
      ],
      now: 2000,
    });

    assert.equal(reassigned.leases.length, 1);
    assert.equal(reassigned.leases[0]?.accountId, 'google:acct-b');
    assert.equal(reassigned.assignments.length, 1);
    assert.equal(reassigned.assignments[0]?.accountId, 'google:acct-b');
  });

  it('persists checkpoints across restarts and mounts /v1/dispatch/* routes on Express', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-dispatch-test-'));
    const stateFilePath = join(dir, 'dispatch-state.json');
    const dispatcher = new ForgeExecutorDispatcher({
      stateFilePath,
      loadProjects: () => SAMPLE_PROJECTS,
    });

    try {
      const initialState = dispatcher.getState(4000);
      assert.equal(initialState.ok, true);
      assert.equal(initialState.projects.length, 3);

      const syncRes = dispatcher.sync({
        enabledProjects: ['Leafspan', 'Avela'],
        workers: [
          { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
        ],
        now: 5000,
      });
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.assignments.length, 1);

      const completeRes = dispatcher.complete({
        leaseId: syncRes.assignments[0]!.leaseId,
        projectId: 'leafspan',
        accountId: 'google:acct-a',
        status: 'completed',
        summary: 'Leafspan 阶段目标全部完成',
        now: 6000,
      });
      assert.equal(completeRes.ok, true);
      assert.equal(completeRes.completedProjectId, 'leafspan');
      assert.equal(completeRes.leases.length, 0);

      // Verify persisted checkpoint survives dispatcher restart
      const reloaded = new ForgeExecutorDispatcher({ stateFilePath, loadProjects: () => SAMPLE_PROJECTS });
      const reloadedState = reloaded.getState(7000);
      assert.equal(reloadedState.checkpoints.leafspan?.summary, 'Leafspan 阶段目标全部完成');
      assert.equal(reloadedState.projects.find((p) => p.id === 'leafspan')?.status, 'completed');

      // Verify Express route registration does not throw and mounts /v1/dispatch
      const expressMod = await import('express');
      const { registerForgeDispatchHttpRoutes } = await import('../../adapters/mcp/transports/dispatch-http');
      const app = expressMod.default();
      const mounted = registerForgeDispatchHttpRoutes(app, { dispatcher: reloaded });
      assert.equal(mounted, reloaded);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces excludedAccountIds and CJK project IDs/aliases across multiple Chrome profiles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-dispatch-policy-'));
    const stateFilePath = join(dir, 'dispatch-state.json');
    const fourProjects = [
      { id: 'leafspan', name: 'Leafspan', aliases: ['leaf', 'ls'], status: 'ready' as const, priority: 40 },
      { id: 'shenbaobao-v2', name: '肾宝保v2', aliases: ['sbb', 'yao', '肾宝保'], status: 'ready' as const, priority: 35 },
      { id: 'forge', name: 'Forge', aliases: ['fg'], status: 'ready' as const, priority: 30 },
      { id: 'metronome', name: '节拍器', aliases: ['jpq', 'beat'], status: 'ready' as const, priority: 25 },
    ];
    try {
      const dispatcher = new ForgeExecutorDispatcher({
        stateFilePath,
        loadProjects: () => fourProjects,
        defaultSelectedProjects: ['Leafspan', 'yao', 'Forge', '节拍器'],
        defaultExcludedAccountIds: ['google:randomanxiety0920@gmail.com', 'random'],
        overwriteSharedConfig: true,
      });

      const state = dispatcher.getState(1000);
      assert.deepEqual(state.sharedConfig.excludedAccountIds, ['google:randomanxiety0920@gmail.com', 'random']);
      assert.equal(state.projects.length, 4);

      const syncA = dispatcher.sync({
        executorId: 'chrome_profile_a',
        workers: [
          { workerId: 'google:ouyangguanling@gmail.com', accountId: 'google:ouyangguanling@gmail.com', email: 'ouyangguanling@gmail.com', authUserIndex: 0, status: 'idle' },
          { workerId: 'google:goldouyang724@gmail.com', accountId: 'google:goldouyang724@gmail.com', email: 'goldouyang724@gmail.com', authUserIndex: 1, status: 'idle' },
          { workerId: 'google:randomanxiety0920@gmail.com', accountId: 'google:randomanxiety0920@gmail.com', email: 'randomanxiety0920@gmail.com', authUserIndex: 2, status: 'idle' },
        ],
        now: 2000,
      });
      assert.equal(syncA.assignments.length, 2);
      assert.ok(syncA.assignments.every((a) => !a.accountId.includes('randomanxiety0920')));

      const syncB = dispatcher.sync({
        executorId: 'chrome_profile_b',
        workers: [
          { workerId: 'google:liubingbing0920@gmail.com', accountId: 'google:liubingbing0920@gmail.com', email: 'liubingbing0920@gmail.com', authUserIndex: 0, status: 'idle' },
        ],
        now: 3000,
      });
      assert.equal(syncB.assignments.length, 1);
      assert.equal(syncB.assignments[0]?.accountId, 'google:liubingbing0920@gmail.com');
      assert.equal(syncB.leases.length, 3);
      assert.equal(syncB.workers.length, 4);
      assert.equal(syncB.projects.filter((p) => p.status === 'running').length, 3);
      assert.equal(syncB.projects.filter((p) => p.status === 'queued').length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
