import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { iosAgentDeviceActions } from '../../src/runtime/plugins/ios-agent-device';
import { iosPhysicalDeviceActions } from '../../src/runtime/plugins/ios-physical-device';
import { buildAppStoreConnectPluginManifest } from '../../src/runtime/plugins/app-store-connect-adapter';
import { buildGitHubPluginDiscoveryManifest } from '../../src/runtime/plugins/github-adapter';
import { buildGmailPluginManifest } from '../../src/runtime/plugins/gmail-adapter';
import { buildGoogleCalendarPluginManifest } from '../../src/runtime/plugins/google-calendar-adapter';
import { buildGoogleTasksPluginManifest } from '../../src/runtime/plugins/google-tasks-adapter';
import { buildResendPluginDiscoveryManifest } from '../../src/runtime/plugins/resend-adapter';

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
});
