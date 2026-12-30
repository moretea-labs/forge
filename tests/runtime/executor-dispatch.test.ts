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
      defaultMaxConcurrentPerAccount: 1,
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
      defaultMaxConcurrentPerAccount: 1,
    });
    const res = dispatcher.sync({
      enabledProjects: ['Leafspan', 'Avela', 'Forge'],
      workers: [{ workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' }],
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
      workers: [{ workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' }],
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
      workers: [{ workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' }],
      now: 1000,
    });

    const reassigned = dispatcher.sync({
      enabledProjects: ['Leafspan'],
      workers: [
        {
          workerId: 'acct-a',
          accountId: 'google:acct-a',
          email: 'acct-a',
          authUserIndex: 0,
          status: 'security_paused',
        },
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
      defaultMaxConcurrentPerAccount: 1,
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
      {
        id: 'sample-app',
        name: 'Sample App',
        aliases: ['sbb', 'yao', '肾宝保'],
        status: 'ready' as const,
        priority: 35,
      },
      { id: 'forge', name: 'Forge', aliases: ['fg'], status: 'ready' as const, priority: 30 },
      { id: 'metronome', name: '节拍器', aliases: ['jpq', 'beat'], status: 'ready' as const, priority: 25 },
    ];
    try {
      const dispatcher = new ForgeExecutorDispatcher({
        stateFilePath,
        loadProjects: () => fourProjects,
        defaultSelectedProjects: ['Leafspan', 'yao', 'Forge', '节拍器'],
        defaultExcludedAccountIds: ['google:randomanxiety0920@gmail.com', 'random'],
        defaultMaxConcurrentPerAccount: 1,
        overwriteSharedConfig: true,
      });

      const state = dispatcher.getState(1000);
      assert.deepEqual(state.sharedConfig.excludedAccountIds, ['google:randomanxiety0920@gmail.com', 'random']);
      assert.equal(state.projects.length, 4);

      const syncA = dispatcher.sync({
        executorId: 'chrome_profile_a',
        workers: [
          {
            workerId: 'google:ouyangguanling@gmail.com',
            accountId: 'google:ouyangguanling@gmail.com',
            email: 'ouyangguanling@gmail.com',
            authUserIndex: 0,
            status: 'idle',
          },
          {
            workerId: 'google:goldouyang724@gmail.com',
            accountId: 'google:goldouyang724@gmail.com',
            email: 'goldouyang724@gmail.com',
            authUserIndex: 1,
            status: 'idle',
          },
          {
            workerId: 'google:randomanxiety0920@gmail.com',
            accountId: 'google:randomanxiety0920@gmail.com',
            email: 'randomanxiety0920@gmail.com',
            authUserIndex: 2,
            status: 'idle',
          },
        ],
        now: 2000,
      });
      assert.equal(syncA.assignments.length, 2);
      assert.ok(syncA.assignments.every((a) => !a.accountId.includes('randomanxiety0920')));

      const syncB = dispatcher.sync({
        executorId: 'chrome_profile_b',
        workers: [
          {
            workerId: 'google:liubingbing0920@gmail.com',
            accountId: 'google:liubingbing0920@gmail.com',
            email: 'liubingbing0920@gmail.com',
            authUserIndex: 0,
            status: 'idle',
          },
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

  it('allows per-account concurrency > 1 with least-loaded balancing and strict single-project mutual exclusion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-dispatch-multi-conc-'));
    try {
      const dispatcher = new ForgeExecutorDispatcher({
        controllerHome: dir,
        defaultMaxConcurrentPerAccount: 2,
        loadProjects: () => [
          { id: 'leafspan', name: 'Leafspan', status: 'ready', priority: 50 },
          { id: 'sample-app', name: 'Sample App', status: 'ready', priority: 40 },
          { id: 'forge', name: 'Forge', status: 'ready', priority: 30 },
          { id: 'metronome', name: '节拍器', status: 'ready', priority: 20 },
          { id: 'avela', name: 'Avela', status: 'ready', priority: 10 },
        ],
      });

      const res = dispatcher.sync({
        executorId: 'chrome_single_profile_all_accounts',
        maxAccountsPerProject: 1,
        updateSharedConfig: true,
        workers: [
          {
            workerId: 'google:a@gmail.com',
            accountId: 'google:a@gmail.com',
            email: 'a@gmail.com',
            authUserIndex: 0,
            status: 'idle',
          },
          {
            workerId: 'google:b@gmail.com',
            accountId: 'google:b@gmail.com',
            email: 'b@gmail.com',
            authUserIndex: 1,
            status: 'idle',
          },
          {
            workerId: 'google:c@gmail.com',
            accountId: 'google:c@gmail.com',
            email: 'c@gmail.com',
            authUserIndex: 2,
            status: 'idle',
          },
        ],
        now: 1000,
      });

      assert.equal(res.assignments.length, 5);
      assert.equal(res.leases.length, 5);
      assert.equal(new Set(res.leases.map((l) => l.projectId)).size, 5);
      const countsByAccount = new Map<string, number>();
      for (const lease of res.leases) {
        countsByAccount.set(lease.accountId, (countsByAccount.get(lease.accountId) ?? 0) + 1);
      }
      assert.deepEqual([...countsByAccount.values()].sort(), [1, 2, 2]);

      const res2 = dispatcher.sync({
        executorId: 'chrome_other_profile',
        maxAccountsPerProject: 1,
        workers: [
          {
            workerId: 'google:d@gmail.com',
            accountId: 'google:d@gmail.com',
            email: 'd@gmail.com',
            authUserIndex: 0,
            status: 'idle',
          },
        ],
        now: 2000,
      });
      assert.equal(res2.assignments.length, 0);
      assert.equal(new Set(res2.leases.map((l) => l.projectId)).size, 5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates legacy and registry entries for the same repository, preserves active leases, and injects canonical rootPath (#753)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-dispatch-753-'));
    const stateFilePath = join(dir, 'dispatch-state.json');
    try {
      // Seed an active legacy lease + checkpoint under project_31752809359a9ebc1205c931
      const legacyDispatcher = new ForgeExecutorDispatcher({
        stateFilePath,
        loadProjects: () => [
          {
            id: 'project_31752809359a9ebc1205c931',
            name: 'PulseMetronomeApp',
            status: 'ready',
            priority: 20,
          },
        ],
      });
      const initialSync = legacyDispatcher.sync({
        executorId: 'chrome_ext_1',
        enabledProjects: ['project_31752809359a9ebc1205c931'],
        workers: [
          { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
        ],
        now: 1000,
      });
      assert.equal(initialSync.leases.length, 1);
      const legacyLeaseId = initialSync.leases[0]!.leaseId;

      // Reload with both legacy ProjectIdentity and registry-backed RepositoryRecord
      const mergedDispatcher = new ForgeExecutorDispatcher({
        stateFilePath,
        defaultMaxConcurrentPerAccount: 1,
        loadProjects: () => [
          {
            id: 'project_31752809359a9ebc1205c931',
            name: 'PulseMetronomeApp',
            aliases: ['project_31752809359a9ebc1205c931'],
            status: 'ready',
            priority: 10,
          },
          {
            id: 'pulsemetronomeapp',
            name: 'PulseMetronomeApp',
            repositoryId: 'repo_local_c091b50567ea4c50b1d65303cc2aa38c',
            rootPath: '/Users/example/DevProjects/sample-ios-app',
            status: 'ready',
            priority: 10,
          },
          {
            id: 'project_aaaaaaaaaaaaaaaaaaaaaaaa',
            name: 'Avela Site',
            status: 'ready',
            priority: 5,
          },
          {
            id: 'sample-site',
            name: 'Avela Site',
            repositoryId: 'repo_local_avela',
            rootPath: '/Users/example/DevProjects/sample-site',
            status: 'ready',
            priority: 5,
          },
        ],
      });

      const state = mergedDispatcher.getState(2000);
      // Exactly 2 canonical projects, no duplicate pairs
      assert.equal(state.projects.length, 2);
      const pulse = state.projects.find((p) => p.id === 'pulsemetronomeapp');
      assert.ok(pulse);
      assert.equal(pulse.repositoryId, 'repo_local_c091b50567ea4c50b1d65303cc2aa38c');
      assert.equal(pulse.rootPath, '/Users/example/DevProjects/sample-ios-app');
      assert.ok(pulse.aliases?.includes('project_31752809359a9ebc1205c931'));
      assert.equal(pulse.status, 'running');

      // Syncing with both workers: legacy lease is preserved & renewed (not cancelled),
      // pulsemetronomeapp is NOT double-assigned, and Avela Site gets the canonical rootPath in prompt
      const syncRes = mergedDispatcher.sync({
        executorId: 'chrome_ext_1',
        enabledProjects: ['project_31752809359a9ebc1205c931', 'PulseMetronomeApp', 'Avela Site'],
        workers: [
          { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
          { workerId: 'acct-b', accountId: 'google:acct-b', email: 'acct-b', authUserIndex: 1, status: 'idle' },
        ],
        now: 3000,
      });

      assert.equal(syncRes.projects.length, 2);
      assert.ok(
        syncRes.leases.some((l) => l.leaseId === legacyLeaseId && l.projectId === 'project_31752809359a9ebc1205c931'),
      );
      assert.equal(syncRes.assignments.length, 1);
      assert.equal(syncRes.assignments[0]?.projectId, 'sample-site');
      assert.match(syncRes.assignments[0]?.prompt || '', /\/Users\/example\/DevProjects\/sample-site/);

      // Releasing legacy lease and re-syncing assigns canonical pulsemetronomeapp with rootPath in prompt
      const released = mergedDispatcher.release({
        leaseId: legacyLeaseId,
        reason: 'quota_exhausted',
        checkpointSummary: '已完成节拍器音频引擎检查',
        now: 4000,
      });
      assert.equal(released.releasedCount, 1);

      const nextSync = mergedDispatcher.sync({
        executorId: 'chrome_ext_1',
        enabledProjects: ['project_31752809359a9ebc1205c931'],
        workers: [
          { workerId: 'acct-b', accountId: 'google:acct-b', email: 'acct-b', authUserIndex: 1, status: 'idle' },
        ],
        now: 5000,
      });
      assert.equal(nextSync.assignments.length, 1);
      assert.equal(nextSync.assignments[0]?.projectId, 'pulsemetronomeapp');
      assert.match(nextSync.assignments[0]?.prompt || '', /\/Users\/example\/DevProjects\/sample-ios-app/);
      assert.match(nextSync.assignments[0]?.prompt || '', /已完成节拍器音频引擎检查/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('limits one configured executor-account pair without capping other accounts or shared defaults', () => {
  const paired = { executorId: 'spark-fixture', accountId: 'google:fixture-a' };
  const dispatcher = new ForgeExecutorDispatcher({
    loadProjects: () => SAMPLE_PROJECTS,
    defaultMaxConcurrentPerAccount: 2,
    singleInFlightBindings: [paired],
  });
  const a = {
    workerId: 'a',
    accountId: paired.accountId,
    email: 'fixture-a',
    authUserIndex: 0,
    status: 'idle' as const,
  };
  const b = {
    workerId: 'b',
    accountId: 'google:fixture-b',
    email: 'fixture-b',
    authUserIndex: 1,
    status: 'idle' as const,
  };
  const first = dispatcher.sync({ executorId: paired.executorId, workers: [a, b], now: 1000 });
  assert.deepEqual(
    first.assignments.map(({ accountId, projectId }) => [accountId, projectId]),
    [
      [a.accountId, 'leafspan'],
      [b.accountId, 'avela'],
      [b.accountId, 'forge'],
    ],
  );
  assert.equal(first.sharedConfig.maxConcurrentPerAccount, 2);
});

it('a bound worker cannot claim a second lease by refreshing with a larger shared limit', () => {
  const paired = { executorId: 'spark-fixture', accountId: 'google:fixture-a' };
  const dispatcher = new ForgeExecutorDispatcher({
    loadProjects: () => SAMPLE_PROJECTS,
    singleInFlightBindings: [paired],
  });
  const worker = {
    workerId: 'a',
    accountId: paired.accountId,
    email: 'fixture-a',
    authUserIndex: 0,
    status: 'idle' as const,
  };
  const first = dispatcher.sync({
    executorId: paired.executorId,
    enabledProjects: ['Leafspan'],
    workers: [worker],
    now: 1000,
  });
  assert.equal(first.assignments.length, 1);
  const next = dispatcher.sync({
    executorId: paired.executorId,
    updateSharedConfig: true,
    maxConcurrentPerAccount: 5,
    enabledProjects: ['Leafspan', 'Avela', 'Forge'],
    workers: [worker],
    now: 1100,
  });
  assert.equal(next.assignments.length, 0);
  assert.deepEqual(
    next.leases.map((lease) => lease.leaseId),
    [first.leases[0]?.leaseId],
  );
  assert.equal(next.sharedConfig.maxConcurrentPerAccount, 5);
});

it('does not apply a local serial binding to the same account on a different executor', () => {
  const dispatcher = new ForgeExecutorDispatcher({
    loadProjects: () => SAMPLE_PROJECTS,
    defaultMaxConcurrentPerAccount: 2,
    singleInFlightBindings: [{ executorId: 'spark-fixture', accountId: 'google:fixture-a' }],
  });
  const response = dispatcher.sync({
    executorId: 'other-executor',
    workers: [{ workerId: 'a', accountId: 'google:fixture-a', email: 'fixture-a', authUserIndex: 0, status: 'idle' }],
    now: 1000,
  });
  assert.equal(response.assignments.length, 2);
});

describe('exact Forge work handoff', () => {
  const binding = { executorId: 'spark-fixture', accountId: 'google:fixture-a' };
  const worker = {
    workerId: 'a',
    accountId: binding.accountId,
    email: 'fixture-a',
    authUserIndex: 0,
    status: 'idle' as const,
  };
  const request = { executorId: binding.executorId, workers: [worker], now: 1000 };
  const work = {
    projectId: 'leafspan',
    requirement: { id: 'REQ-EXACT', revision: 7 },
    plan: { id: 'PLAN-EXACT', revision: 3 },
    action: 'Review the approved synthetic diff',
    deliverable: 'Return three evidence-linked findings',
  };
  const makeDispatcher = (overrides = {}) =>
    new ForgeExecutorDispatcher({
      loadProjects: () => SAMPLE_PROJECTS,
      exactWorkBindings: [binding],
      exactWorkAuthority: {
        requirement: () => ({ id: 'REQ-EXACT', revision: 7, projectId: 'leafspan', ready: true }),
        plan: () => ({
          id: 'PLAN-EXACT',
          revision: 3,
          requirementId: 'REQ-EXACT',
          requirementRevision: 7,
          current: true,
        }),
        ...overrides,
      },
    });

  it('does not accept work embedded in a loopback request or synthesize a fallback', () => {
    const received = makeDispatcher().sync({ ...request, exactWork: work } as typeof request);
    assert.equal(received.assignments.length, 0);
    assert.equal(received.leases.length, 0);
  });

  it('leases only the project with a verified exact Requirement/Plan snapshot', () => {
    const received = makeDispatcher().sync(request, { ...binding, work });
    assert.equal(received.assignments.length, 1);
    assert.equal(received.assignments[0]?.projectId, 'leafspan');
    assert.deepEqual(received.assignments[0]?.exactWork, work);
    assert.match(received.assignments[0]?.prompt || '', /REQ-EXACT@7/);
    assert.match(received.assignments[0]?.prompt || '', /PLAN-EXACT@3/);
    assert.match(received.assignments[0]?.prompt || '', /Return three evidence-linked findings/);
    assert.doesNotMatch(received.assignments[0]?.prompt || '', /自动推进|本地目录/);
  });

  it('refuses stale revisions, superseded Plan, cross-project work, and unbounded action', () => {
    const stalePlan = () => ({ id: 'PLAN-EXACT', revision: 3, requirementId: 'REQ-EXACT', current: false });
    const staleRequirement = makeDispatcher().sync(request, {
      ...binding,
      work: {
        ...work,
        requirement: { ...work.requirement, revision: 6 },
      },
    });
    assert.equal(staleRequirement.leases.length, 0);
    assert.equal(makeDispatcher({ plan: stalePlan }).sync(request, { ...binding, work }).leases.length, 0);
    for (const candidate of [
      { ...work, projectId: 'avela' },
      { ...work, action: 'x'.repeat(581) },
      { ...work, deliverable: '' },
    ]) {
      assert.equal(makeDispatcher().sync(request, { ...binding, work: candidate }).leases.length, 0);
    }
  });

  it('rejects the right work under a different trusted account and accepts Requirement without a Plan', () => {
    const noPlan = { ...work, plan: undefined };
    assert.equal(
      makeDispatcher().sync(request, {
        executorId: binding.executorId,
        accountId: 'google:wrong',
        work: noPlan,
      }).leases.length,
      0,
    );
    assert.equal(makeDispatcher().sync(request, { ...binding, work: noPlan }).leases.length, 1);
  });
  it('keeps exact-work admission intact across untrusted heartbeat and lease expiry', () => {
    const dispatcher = makeDispatcher();
    const admitted = dispatcher.sync(request, { ...binding, work }).leases[0]!;
    const heartbeat = dispatcher.sync({ ...request, now: admitted.renewedAt + 2_000 });
    assert.equal(heartbeat.leases[0]?.expiresAt, admitted.expiresAt);
    const missing = dispatcher.sync({ ...request, workers: [], now: admitted.expiresAt + 1 });
    assert.equal(missing.leases[0]?.leaseId, admitted.leaseId);
    const retry = dispatcher.sync({ ...request, now: admitted.expiresAt + 100 }, { ...binding, work });
    assert.equal(retry.assignments.length, 0);
  });

  it('rejects legacy release and whole-project completion of an exact-work lease', () => {
    const dispatcher = makeDispatcher();
    const leaseId = dispatcher.sync(request, { ...binding, work }).leases[0]!.leaseId;
    const release = dispatcher.release({
      leaseId,
      accountId: binding.accountId,
      executorId: binding.executorId,
      now: 1100,
    });
    assert.equal(release.ok, false);
    assert.equal(release.releasedCount, 0);
    const finish = dispatcher.complete({ projectId: 'Leafspan', summary: 'unverified result', now: 1200 });
    assert.equal(finish.ok, false);
    assert.equal(finish.completedProjectId, '');
    assert.ok(finish.leases.some((lease) => lease.leaseId === leaseId));
    const state = dispatcher.getState(1300);
    assert.equal(state.projects.find((project) => project.id === 'leafspan')?.status, 'running');
    assert.equal(state.checkpoints.leafspan, undefined);
  });

  it('isolates legacy worker HTTP traffic from a trusted exact admission on an ephemeral port', async () => {
    const dispatcher = makeDispatcher();
    const instance = await startForgeDispatchServer({ host: '127.0.0.1', port: 0, dispatcher });
    const post = (action: string, body: object) =>
      fetch(`http://127.0.0.1:${instance.port}/v1/dispatch/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    try {
      const raw = await post('sync', { ...request, exactWork: work });
      assert.deepEqual((await raw.json()).assignments, []);
      const exact = dispatcher.sync(request, { ...binding, work });
      const leaseId = exact.leases[0]?.leaseId;
      assert.ok(leaseId);
      const released = await post('release', { ...binding, leaseId, now: 1100 });
      assert.equal(released.status, 409);
      assert.equal((await released.json()).reason, 'trusted_exact_work_receipt_required');
      const completed = await post('complete', { projectId: 'leafspan', now: 1200 });
      assert.equal(completed.status, 409);
      assert.equal((await completed.json()).completedProjectId, '');
      assert.equal(dispatcher.getState(1300).leases[0]?.leaseId, leaseId);
    } finally {
      await instance.close();
    }
  });
});

describe('ForgeExecutorDispatcher multi-account same-project concurrency', () => {
  it('allows multiple distinct accounts to advance the same project simultaneously without duplicate account leases', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => [{ id: 'leafspan', name: 'Leafspan', status: 'ready' as const, priority: 30 }],
      defaultMaxConcurrentPerAccount: 2,
      defaultMaxAccountsPerProject: 3,
    });
    const res = dispatcher.sync({
      enabledProjects: ['Leafspan'],
      workers: [
        { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
        { workerId: 'acct-b', accountId: 'google:acct-b', email: 'acct-b', authUserIndex: 1, status: 'idle' },
        { workerId: 'acct-c', accountId: 'google:acct-c', email: 'acct-c', authUserIndex: 2, status: 'idle' },
      ],
      now: 1000,
    });
    assert.equal(res.assignments.length, 3);
    assert.equal(res.leases.length, 3);
    assert.deepEqual(res.assignments.map((a) => a.accountId).sort(), [
      'google:acct-a',
      'google:acct-b',
      'google:acct-c',
    ]);
    assert.equal(new Set(res.assignments.map((a) => a.leaseId)).size, 3);
    assert.match(res.assignments[1]?.prompt || '', /并发协同提示/);
    assert.match(res.assignments[2]?.prompt || '', /并发协同提示/);

    // Subsequent sync must not give any of the 3 accounts a second lease on the same project
    const res2 = dispatcher.sync({
      enabledProjects: ['Leafspan'],
      workers: [
        { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'busy' },
        { workerId: 'acct-b', accountId: 'google:acct-b', email: 'acct-b', authUserIndex: 1, status: 'busy' },
        { workerId: 'acct-c', accountId: 'google:acct-c', email: 'acct-c', authUserIndex: 2, status: 'busy' },
      ],
      now: 2000,
    });
    assert.equal(res2.assignments.length, 0);
    assert.equal(res2.leases.length, 3);
  });

  it('covers idle projects before assigning a second account to an already-running project', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => SAMPLE_PROJECTS,
      defaultMaxConcurrentPerAccount: 1,
      defaultMaxAccountsPerProject: 2,
    });
    const res = dispatcher.sync({
      enabledProjects: ['Leafspan', 'Avela'],
      workers: [
        { workerId: 'acct-a', accountId: 'google:acct-a', email: 'acct-a', authUserIndex: 0, status: 'idle' },
        { workerId: 'acct-b', accountId: 'google:acct-b', email: 'acct-b', authUserIndex: 1, status: 'idle' },
        { workerId: 'acct-c', accountId: 'google:acct-c', email: 'acct-c', authUserIndex: 2, status: 'idle' },
      ],
      now: 1000,
    });
    assert.equal(res.assignments.length, 3);
    assert.deepEqual(
      res.assignments.map((a) => a.projectId),
      ['leafspan', 'avela', 'leafspan'],
    );
    assert.equal(res.leases.length, 3);
  });
});

describe('ForgeExecutorDispatcher cross-executor load balancing', () => {
  it('yields extra leases when another recently-seen executor account has fewer active leases', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => SAMPLE_PROJECTS,
      defaultMaxConcurrentPerAccount: 3,
      defaultMaxAccountsPerProject: 5,
    });
    // Profile A gets 1 lease on Leafspan
    const syncA1 = dispatcher.sync({
      executorId: 'profile_a',
      enabledProjects: ['Leafspan'],
      workers: [{ workerId: 'a', accountId: 'google:a', email: 'a', authUserIndex: 0, status: 'idle' }],
      now: 1000,
    });
    assert.equal(syncA1.assignments.length, 1);

    // Profile B registers account B (0 leases) without claiming yet
    dispatcher.sync({
      executorId: 'profile_b',
      registerOnly: true,
      enabledProjects: ['Leafspan', 'Avela'],
      workers: [{ workerId: 'b', accountId: 'google:b', email: 'b', authUserIndex: 0, status: 'idle' }],
      now: 2000,
    });

    // Profile A polls again with Avela enabled: B is fresh with 0 < 1 leases, so A yields Avela
    const syncA2 = dispatcher.sync({
      executorId: 'profile_a',
      enabledProjects: ['Leafspan', 'Avela'],
      workers: [{ workerId: 'a', accountId: 'google:a', email: 'a', authUserIndex: 0, status: 'busy' }],
      now: 5000,
    });
    assert.equal(syncA2.assignments.length, 0);

    // Profile B polls and immediately picks up Avela
    const syncB1 = dispatcher.sync({
      executorId: 'profile_b',
      enabledProjects: ['Leafspan', 'Avela'],
      workers: [{ workerId: 'b', accountId: 'google:b', email: 'b', authUserIndex: 0, status: 'idle' }],
      now: 6000,
    });
    assert.ok(syncB1.assignments.some((a) => a.projectId === 'avela'));
  });

  it('stops yielding once the other executor becomes stale (>90s without polling)', () => {
    const dispatcher = new ForgeExecutorDispatcher({
      loadProjects: () => SAMPLE_PROJECTS,
      defaultMaxConcurrentPerAccount: 3,
      defaultMaxAccountsPerProject: 5,
    });
    const syncA1 = dispatcher.sync({
      executorId: 'profile_a',
      enabledProjects: ['Leafspan'],
      workers: [{ workerId: 'a', accountId: 'google:a', email: 'a', authUserIndex: 0, status: 'idle' }],
      now: 1000,
    });
    assert.equal(syncA1.assignments.length, 1);

    dispatcher.sync({
      executorId: 'profile_b',
      registerOnly: true,
      enabledProjects: ['Leafspan', 'Avela'],
      workers: [{ workerId: 'b', accountId: 'google:b', email: 'b', authUserIndex: 0, status: 'idle' }],
      now: 2000,
    });

    // After 95s without B polling, A is allowed to claim Avela
    const syncA2 = dispatcher.sync({
      executorId: 'profile_a',
      enabledProjects: ['Leafspan', 'Avela'],
      workers: [{ workerId: 'a', accountId: 'google:a', email: 'a', authUserIndex: 0, status: 'busy' }],
      now: 95_000,
    });
    assert.equal(syncA2.assignments.length, 1);
    assert.equal(syncA2.assignments[0]?.projectId, 'avela');
  });
});
