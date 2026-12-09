import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RepositoryRecord } from '../../src/core/repository/types';
import { applySessionlessSafePatch } from '../../src/runtime/repositories/safe-patch';
import { repositoryGitCommit, repositoryGitStatus } from '../../src/runtime/repositories/structured-git';
import {
  IOS_PHYSICAL_DEVICE_RESOURCE,
  IOS_SIMULATOR_TEST_RESOURCE,
  iosPhysicalDeviceResourceKey,
  iosSimulatorResourceKey,
  resourceClaimsConflict,
} from '../../src/runtime/resources/claims/conflicts';
import {
  assertHostWorkCapacity,
  checkHostBuildCpu,
  setHostBuildCpuProbeForTest,
} from '../../src/runtime/resources/leases/host-build-admission';
import { acquireExecutionLeases, releaseExecutionLeases } from '../../src/runtime/resources/leases/store';
import { iosAgentDeviceActions } from '../../src/runtime/plugins/ios-agent-device';
import { iosPhysicalDeviceActions } from '../../src/runtime/plugins/ios-physical-device';
import { buildAppStoreConnectPluginManifest } from '../../src/runtime/plugins/app-store-connect-adapter';
import { buildGitHubPluginDiscoveryManifest } from '../../src/runtime/plugins/github-adapter';
import { buildGmailPluginManifest } from '../../src/runtime/plugins/gmail-adapter';
import { buildGoogleCalendarPluginManifest } from '../../src/runtime/plugins/google-calendar-adapter';
import { buildGoogleTasksPluginManifest } from '../../src/runtime/plugins/google-tasks-adapter';
import { buildResendPluginDiscoveryManifest } from '../../src/runtime/plugins/resend-adapter';
import { claimsForAssistantPluginAction } from '../../src/runtime/plugins/store';
import type { AssistantPluginActionDescriptor } from '../../src/runtime/plugins/types';
import { writeAtomicTextFile } from '../../src/runtime/shared/atomic-text-file';
import { readJsonFile, writeJsonAtomic } from '../../src/runtime/shared/json-files';

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempRepo(): { root: string; controllerHome: string; repo: RepositoryRecord } {
  const root = mkdtempSync(join(tmpdir(), 'forge-725-concurrency-'));
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-725-home-'));
  roots.push(root, controllerHome);
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: root });
  writeFileSync(
    join(root, 'shared.ts'),
    'export const top = 1;\nexport const mid = 2;\nexport const bot = 3;\n',
    'utf8',
  );
  writeFileSync(join(root, 'fileA.ts'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(root, 'fileB.ts'), 'export const b = 1;\n', 'utf8');
  execFileSync('git', ['add', 'shared.ts', 'fileA.ts', 'fileB.ts'], { cwd: root });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root });

  const repo: RepositoryRecord = {
    repoId: 'repo_725_test',
    displayName: 'repo_725_test',
    localRoot: root,
    canonicalRoot: root,
    defaultBranch: 'main',
    repositoryType: 'git',
    enabled: true,
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    activeCheckoutId: 'chk_725_test',
  } as RepositoryRecord;
  return { root, controllerHome, repo };
}

describe('Forge concurrency & resource arbitration (#725)', () => {
  test('removes over-broad repo-state write claims from read actions and provider-config actions', () => {
    const agentDeviceRead = iosAgentDeviceActions().find((action) => action.actionId === 'agent_device_snapshot');
    expect(agentDeviceRead?.resourceClaims.every((claim) => claim.mode !== 'write')).toBe(true);

    // Every readOnly physical-device action must never claim write/exclusive repo-state.
    for (const action of iosPhysicalDeviceActions().filter((entry) => entry.readOnly)) {
      expect(action.resourceClaims.every((claim) => claim.mode === 'read')).toBe(true);
    }

    const tmp = mkdtempSync(join(tmpdir(), 'forge-725-plugins-'));
    roots.push(tmp);
    const gmail = buildGmailPluginManifest(1, undefined, tmp);
    const calendar = buildGoogleCalendarPluginManifest(1, undefined, tmp);
    const tasks = buildGoogleTasksPluginManifest(1, undefined, tmp);
    const resend = buildResendPluginDiscoveryManifest(1, undefined, tmp);
    const asc = buildAppStoreConnectPluginManifest(1, undefined, tmp);
    const github = buildGitHubPluginDiscoveryManifest(1, undefined, tmp);

    for (const manifest of [gmail, calendar, tasks, resend, asc, github]) {
      const configure = manifest.actions.find((action) => action.actionId === 'configure');
      expect(configure?.resourceClaims).toEqual([{ resource: 'provider-state', mode: 'write' }]);
    }

    expect(
      resourceClaimsConflict(
        { resourceKey: 'provider-state:gmail', mode: 'write' },
        { resourceKey: 'provider-state:google_calendar', mode: 'write' },
      ),
    ).toBe(false);
    expect(
      resourceClaimsConflict(
        { resourceKey: 'provider-state:app_store_connect', mode: 'write' },
        { resourceKey: 'provider-state:github', mode: 'write' },
      ),
    ).toBe(false);
  });

  test('allows concurrent independent-file and same-file different-region edits in one canonical checkout, and fails locally on stale same-region CAS', async () => {
    const { root, repo } = tempRepo();

    // Two agents editing independent files concurrently in the same canonical checkout
    const [indepA, indepB] = await Promise.all([
      Promise.resolve().then(() =>
        applySessionlessSafePatch(repo, {
          operations: [{ type: 'replace', path: 'fileA.ts', replacements: [{ oldText: 'a = 1', newText: 'a = 11' }] }],
        }),
      ),
      Promise.resolve().then(() =>
        applySessionlessSafePatch(repo, {
          operations: [{ type: 'replace', path: 'fileB.ts', replacements: [{ oldText: 'b = 1', newText: 'b = 22' }] }],
        }),
      ),
    ]);
    expect(indepA.status).toBe('applied');
    expect(indepB.status).toBe('applied');
    expect(readFileSync(join(root, 'fileA.ts'), 'utf8')).toContain('a = 11');
    expect(readFileSync(join(root, 'fileB.ts'), 'utf8')).toContain('b = 22');

    // Two agents editing different regions of the same file concurrently
    const [editA, editB] = await Promise.all([
      Promise.resolve().then(() =>
        applySessionlessSafePatch(repo, {
          operations: [
            { type: 'replace', path: 'shared.ts', replacements: [{ oldText: 'top = 1', newText: 'top = 10' }] },
          ],
        }),
      ),
      Promise.resolve().then(() =>
        applySessionlessSafePatch(repo, {
          operations: [
            { type: 'replace', path: 'shared.ts', replacements: [{ oldText: 'bot = 3', newText: 'bot = 30' }] },
          ],
        }),
      ),
    ]);
    expect(editA.status).toBe('applied');
    expect(editB.status).toBe('applied');

    const content = readFileSync(join(root, 'shared.ts'), 'utf8');
    expect(content).toContain('top = 10');
    expect(content).toContain('bot = 30');

    // Stale same-region edit fails locally without clobbering newer content
    const staleEdit = applySessionlessSafePatch(repo, {
      operations: [
        {
          type: 'replace',
          path: 'shared.ts',
          expectedSha256: '0'.repeat(64),
          replacements: [{ oldText: 'mid = 2', newText: 'mid = 20' }],
        },
      ],
    });
    expect(staleEdit.status).toBe('failed');
    expect(staleEdit.failures[0]?.code).toBe('STALE_FILE_SHA');
    expect(staleEdit.failures[0]?.currentSha256).toBeTruthy();
    expect(readFileSync(join(root, 'shared.ts'), 'utf8')).toBe(content);
  });

  test('two writers stage and commit exact paths in one canonical checkout without cross-contamination', () => {
    const { root, controllerHome, repo } = tempRepo();
    writeFileSync(join(root, 'fileA.ts'), 'export const a = 100;\n', 'utf8');
    writeFileSync(join(root, 'fileB.ts'), 'export const b = 200;\n', 'utf8');

    const commitA = repositoryGitCommit(controllerHome, repo, {
      paths: ['fileA.ts'],
      message: 'feat: writer A updates fileA',
    });
    expect(commitA.committed).toBe(true);
    expect(commitA.after.unstaged).toContain('fileB.ts');
    expect(commitA.after.unstaged).not.toContain('fileA.ts');

    const filesInA = execFileSync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(filesInA).toEqual(['fileA.ts']);

    const commitB = repositoryGitCommit(controllerHome, repo, {
      paths: ['fileB.ts'],
      message: 'feat: writer B updates fileB',
    });
    expect(commitB.committed).toBe(true);
    expect(commitB.after.clean).toBe(true);

    const log = execFileSync('git', ['log', '--format=%s', '-n', '2'], { cwd: root, encoding: 'utf8' })
      .trim()
      .split('\n');
    expect(log).toEqual(['feat: writer B updates fileB', 'feat: writer A updates fileA']);
  });

  test('supports 2/4/8/12 concurrent repository reads on one canonical checkout without contention', async () => {
    const { repo } = tempRepo();
    for (const concurrency of [2, 4, 8, 12]) {
      const results = await Promise.all(
        Array.from({ length: concurrency }, () => Promise.resolve().then(() => repositoryGitStatus(repo))),
      );
      expect(results).toHaveLength(concurrency);
      for (const snap of results) {
        expect(snap.repoId).toBe(repo.repoId);
        expect(snap.branch).toBe('main');
        expect(snap.clean).toBe(true);
      }
    }
  });

  test('isolates distinct Simulator UDIDs, physical device UDIDs, and build caches while fencing wildcards and overlaps', () => {
    const simA = iosSimulatorResourceKey('11111111-2222-3333-4444-555555555555');
    const simB = iosSimulatorResourceKey('AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE');
    expect(resourceClaimsConflict({ resourceKey: simA, mode: 'write' }, { resourceKey: simB, mode: 'write' })).toBe(
      false,
    );
    expect(resourceClaimsConflict({ resourceKey: simA, mode: 'write' }, { resourceKey: simA, mode: 'write' })).toBe(
      true,
    );
    expect(
      resourceClaimsConflict(
        { resourceKey: IOS_SIMULATOR_TEST_RESOURCE, mode: 'write' },
        { resourceKey: simA, mode: 'write' },
      ),
    ).toBe(true);

    const devA = iosPhysicalDeviceResourceKey('00008140-0011223344556677');
    const devB = iosPhysicalDeviceResourceKey('00008140-0099887766554433');
    expect(resourceClaimsConflict({ resourceKey: devA, mode: 'write' }, { resourceKey: devB, mode: 'write' })).toBe(
      false,
    );
    expect(resourceClaimsConflict({ resourceKey: devA, mode: 'write' }, { resourceKey: devA, mode: 'write' })).toBe(
      true,
    );
    expect(
      resourceClaimsConflict(
        { resourceKey: IOS_PHYSICAL_DEVICE_RESOURCE, mode: 'write' },
        { resourceKey: devA, mode: 'write' },
      ),
    ).toBe(true);

    const cacheA = 'build-cache:repoA:xcode-derived-data:tmp/derived-a';
    const cacheB = 'build-cache:repoB:xcode-derived-data:tmp/derived-b';
    const cacheChild = 'build-cache:repoB:xcode-derived-data:tmp/derived-a/sub';
    expect(resourceClaimsConflict({ resourceKey: cacheA, mode: 'write' }, { resourceKey: cacheB, mode: 'write' })).toBe(
      false,
    );
    expect(
      resourceClaimsConflict({ resourceKey: cacheA, mode: 'write' }, { resourceKey: cacheChild, mode: 'write' }),
    ).toBe(true);
  });

  test('concurrent HEAD advance during failed explicit-path commit preserves both commits and recovers cleanly', () => {
    const { root, controllerHome, repo } = tempRepo();
    writeFileSync(join(root, 'fileA.ts'), 'export const a = 500;\n', 'utf8');
    writeFileSync(join(root, 'fileB.ts'), 'export const b = 600;\n', 'utf8');

    // Simulate a concurrent writer committing fileA.ts while writer B's commit fails once.
    const markerPath = join(root, '.git', 'hook-ran-once');
    const hookPath = join(root, '.git', 'hooks', 'pre-commit');
    writeFileSync(
      hookPath,
      [
        '#!/bin/sh',
        `if [ ! -f "${markerPath}" ]; then`,
        `  touch "${markerPath}"`,
        '  # Advance HEAD with writer A fileA.ts in a separate index (simulating concurrent commit)',
        '  TMP_IDX="$(mktemp)"',
        '  GIT_INDEX_FILE="$TMP_IDX" git read-tree HEAD',
        '  GIT_INDEX_FILE="$TMP_IDX" git add -- fileA.ts',
        '  TREE="$(GIT_INDEX_FILE="$TMP_IDX" git write-tree)"',
        '  NEW_HEAD="$(git commit-tree "$TREE" -p HEAD -m "feat: concurrent writer A commit")"',
        '  git update-ref HEAD "$NEW_HEAD"',
        '  cp "$TMP_IDX" .git/index',
        '  rm -f "$TMP_IDX"',
        '  exit 1',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
      'utf8',
    );
    chmodSync(hookPath, 0o755);

    const firstAttempt = repositoryGitCommit(controllerHome, repo, {
      paths: ['fileB.ts'],
      message: 'feat: writer B commit',
    });
    expect(firstAttempt.committed).toBe(false);
    expect(firstAttempt.error?.code).toBe('GIT_COMMIT_FAILED');
    // Writer A's commit must remain HEAD and clean in index (no stale index clobber).
    expect(firstAttempt.after.head).not.toBe(firstAttempt.before.head);
    expect(firstAttempt.after.staged).toEqual([]);
    expect(firstAttempt.after.unstaged).toContain('fileB.ts');
    expect(firstAttempt.after.unstaged).not.toContain('fileA.ts');

    // Retry writer B cleanly on top of writer A's HEAD -> both commits preserved.
    const retry = repositoryGitCommit(controllerHome, repo, {
      paths: ['fileB.ts'],
      message: 'feat: writer B commit',
    });
    expect(retry.committed).toBe(true);
    expect(retry.after.clean).toBe(true);
    const log = execFileSync('git', ['log', '--format=%s', '-n', '2'], { cwd: root, encoding: 'utf8' })
      .trim()
      .split('\n');
    expect(log).toEqual(['feat: writer B commit', 'feat: concurrent writer A commit']);
  });

  test('over-capacity CPU and memory pressure return explicit recoverable HOST_RESOURCE_PRESSURE and recover when headroom returns', () => {
    try {
      setHostBuildCpuProbeForTest(() => ({ cpus: 8, load: 7.2, memoryFreePercent: 50 }));
      expect(checkHostBuildCpu()).toMatchObject({ allowed: false, reason: 'cpu_overloaded' });
      expect(() => assertHostWorkCapacity()).toThrow('HOST_RESOURCE_PRESSURE: cpu_overloaded');

      setHostBuildCpuProbeForTest(() => ({ cpus: 8, load: 2.0, memoryFreePercent: 8 }));
      expect(checkHostBuildCpu()).toMatchObject({ allowed: false, reason: 'memory_pressure' });
      expect(() => assertHostWorkCapacity()).toThrow('HOST_RESOURCE_PRESSURE: memory_pressure');

      setHostBuildCpuProbeForTest(() => ({ cpus: 8, load: 2.0, memoryFreePercent: 40 }));
      expect(checkHostBuildCpu()).toMatchObject({ allowed: true, reason: 'headroom' });
      expect(() => assertHostWorkCapacity()).not.toThrow();
    } finally {
      setHostBuildCpuProbeForTest(undefined);
    }
  });

  test('expired execution leases are reclaimed cleanly with monotonic fencing tokens', async () => {
    const { controllerHome, repo } = tempRepo();
    const claim = [{ resourceKey: `path:${repo.activeCheckoutId}:fileA.ts`, mode: 'write' as const }];

    const first = acquireExecutionLeases(controllerHome, repo.repoId, 'job-owner-1', claim, 40);
    expect(first.acquired).toBe(true);
    const token1 = first.leases[0]!.fencingToken;

    // Competing writer is blocked while active
    const blocked = acquireExecutionLeases(controllerHome, repo.repoId, 'job-owner-2', claim, 5_000);
    expect(blocked.acquired).toBe(false);
    expect(blocked.blockers[0]?.ownerJobId).toBe('job-owner-1');

    // Simulate lease TTL expiry on disk (acquireExecutionLeases enforces a 5000ms minimum TTL floor)
    const leaseFile = join(controllerHome, 'system', 'execution-leases', 'active', `${first.leases[0]!.leaseId}.json`);
    const persisted = JSON.parse(readFileSync(leaseFile, 'utf8'));
    persisted.expiresAt = new Date(Date.now() - 1_000).toISOString();
    writeFileSync(leaseFile, JSON.stringify(persisted, null, 2), 'utf8');
    const reclaimed = acquireExecutionLeases(controllerHome, repo.repoId, 'job-owner-2', claim, 5_000);
    expect(reclaimed.acquired).toBe(true);
    expect(reclaimed.leases[0]!.fencingToken).toBeGreaterThan(token1);

    releaseExecutionLeases(controllerHome, repo.repoId, 'job-owner-2');
  });

  test('real lease arbitration keeps distinct Simulator/UDID/device install/GUI input/build cache/external effect parallel and fences same-identity conflicts', () => {
    const { controllerHome, repo } = tempRepo();
    const simUdidA = '11111111-2222-3333-4444-555555555555';
    const simUdidB = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';
    const deviceA = '00008140-0011223344556677';
    const deviceB = '00008140-9988776655443322';

    const guiAction = {
      actionId: 'click',
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
    } as unknown as AssistantPluginActionDescriptor;
    const browserAction = {
      actionId: 'open_url',
      resourceClaims: [{ resource: 'remote', mode: 'write' }],
    } as unknown as AssistantPluginActionDescriptor;

    const guiComputerClaims = claimsForAssistantPluginAction(guiAction, repo, 'computer');
    const guiDesktopClaims = claimsForAssistantPluginAction(guiAction, repo, 'desktop_operator');
    const browserUrlAClaims = claimsForAssistantPluginAction(browserAction, repo, 'browser', {
      session_id: 'browser-session-a',
    });
    const browserUrlBClaims = claimsForAssistantPluginAction(browserAction, repo, 'browser', {
      session_id: 'browser-session-b',
    });

    const parallelJobs: Array<[string, Array<{ resourceKey: string; mode: 'write' | 'exclusive' }>]> = [
      ['job-sim-a', [{ resourceKey: iosSimulatorResourceKey(simUdidA), mode: 'write' }]],
      ['job-sim-b', [{ resourceKey: iosSimulatorResourceKey(simUdidB), mode: 'write' }]],
      ['job-dev-a', [{ resourceKey: iosPhysicalDeviceResourceKey(deviceA), mode: 'exclusive' }]],
      ['job-dev-b', [{ resourceKey: iosPhysicalDeviceResourceKey(deviceB), mode: 'exclusive' }]],
      ['job-gui-computer', guiComputerClaims as Array<{ resourceKey: string; mode: 'write' }>],
      ['job-cache-a', [{ resourceKey: `build-cache:${repo.repoId}:xcode-derived-data:tmp/derived-a`, mode: 'write' }]],
      ['job-cache-b', [{ resourceKey: `build-cache:${repo.repoId}:xcode-derived-data:tmp/derived-b`, mode: 'write' }]],
      ['job-browser-a', browserUrlAClaims as Array<{ resourceKey: string; mode: 'write' }>],
      ['job-browser-b', browserUrlBClaims as Array<{ resourceKey: string; mode: 'write' }>],
      ['job-remote-ref-a', [{ resourceKey: `remote-ref:${repo.repoId}:origin:refs/heads/feat-a`, mode: 'write' }]],
      ['job-remote-ref-b', [{ resourceKey: `remote-ref:${repo.repoId}:origin:refs/heads/feat-b`, mode: 'write' }]],
    ];

    try {
      for (const [owner, claims] of parallelJobs) {
        const res = acquireExecutionLeases(controllerHome, repo.repoId, owner, claims, 10_000);
        expect(res.acquired).toBe(true);
      }

      // Same-identity and wildcard conflicts must be fenced
      expect(
        acquireExecutionLeases(controllerHome, repo.repoId, 'job-gui-desktop', guiDesktopClaims, 10_000).acquired,
      ).toBe(false);
      expect(
        acquireExecutionLeases(controllerHome, repo.repoId, 'job-browser-a-dup', browserUrlAClaims, 10_000).acquired,
      ).toBe(false);
      expect(
        acquireExecutionLeases(
          controllerHome,
          repo.repoId,
          'job-sim-a-dup',
          [{ resourceKey: iosSimulatorResourceKey(simUdidA), mode: 'write' }],
          10_000,
        ).acquired,
      ).toBe(false);
      expect(
        acquireExecutionLeases(
          controllerHome,
          repo.repoId,
          'job-dev-a-dup',
          [{ resourceKey: iosPhysicalDeviceResourceKey(deviceA), mode: 'exclusive' }],
          10_000,
        ).acquired,
      ).toBe(false);
      expect(
        acquireExecutionLeases(
          controllerHome,
          repo.repoId,
          'job-cache-child',
          [{ resourceKey: `build-cache:${repo.repoId}:xcode-derived-data:tmp/derived-a/nested`, mode: 'write' }],
          10_000,
        ).acquired,
      ).toBe(false);
      expect(
        acquireExecutionLeases(
          controllerHome,
          repo.repoId,
          'job-remote-wildcard',
          [{ resourceKey: `remote:${repo.repoId}`, mode: 'write' }],
          10_000,
        ).acquired,
      ).toBe(false);
    } finally {
      for (const [owner] of parallelJobs) {
        releaseExecutionLeases(controllerHome, repo.repoId, owner);
      }
    }
  });

  test('atomic-write interruption preserves prior persisted state and cleans up temp files without data loss', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-725-atomic-'));
    roots.push(dir);

    const jsonTarget = join(dir, 'state.json');
    writeJsonAtomic(jsonTarget, { version: 1, safe: true });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => writeJsonAtomic(jsonTarget, circular)).toThrow();
    expect(readJsonFile<{ version: number; safe: boolean }>(jsonTarget)).toEqual({ version: 1, safe: true });

    const dirCollision = join(dir, 'occupied-as-dir');
    mkdirSync(dirCollision);
    expect(() => writeAtomicTextFile(dirCollision, 'should-not-replace-dir\n')).toThrow();

    const textTarget = join(dir, 'service.conf');
    writeAtomicTextFile(textTarget, 'v1-config\n');
    expect(readFileSync(textTarget, 'utf8')).toBe('v1-config\n');

    // Zero orphan *.tmp files left behind after failed atomic writes
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });
});
