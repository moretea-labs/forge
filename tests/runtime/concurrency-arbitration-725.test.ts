import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RepositoryRecord } from '../../src/core/repository/types';
import { applySessionlessSafePatch } from '../../src/runtime/repositories/safe-patch';
import { resourceClaimsConflict } from '../../src/runtime/resources/claims/conflicts';
import { iosAgentDeviceActions } from '../../src/runtime/plugins/ios-agent-device';
import { buildGmailPluginManifest } from '../../src/runtime/plugins/gmail-adapter';
import { buildGoogleCalendarPluginManifest } from '../../src/runtime/plugins/google-calendar-adapter';
import { buildGoogleTasksPluginManifest } from '../../src/runtime/plugins/google-tasks-adapter';
import { buildResendPluginDiscoveryManifest } from '../../src/runtime/plugins/resend-adapter';

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempRepo(): { root: string; repo: RepositoryRecord } {
  const root = mkdtempSync(join(tmpdir(), 'forge-725-concurrency-'));
  roots.push(root);
  execFileSync('git', ['init', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: root });
  writeFileSync(
    join(root, 'shared.ts'),
    'export const top = 1;\nexport const mid = 2;\nexport const bot = 3;\n',
    'utf8',
  );
  execFileSync('git', ['add', 'shared.ts'], { cwd: root });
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
  return { root, repo };
}

describe('Forge concurrency & resource arbitration (#725)', () => {
  test('removes over-broad repo-state write claims from read actions and provider-config actions', () => {
    const agentDeviceRead = iosAgentDeviceActions().find((action) => action.actionId === 'agent_device_snapshot');
    expect(agentDeviceRead?.resourceClaims.every((claim) => claim.mode !== 'write')).toBe(true);

    const tmp = mkdtempSync(join(tmpdir(), 'forge-725-plugins-'));
    roots.push(tmp);
    const gmail = buildGmailPluginManifest(1, undefined, tmp);
    const calendar = buildGoogleCalendarPluginManifest(1, undefined, tmp);
    const tasks = buildGoogleTasksPluginManifest(1, undefined, tmp);
    const resend = buildResendPluginDiscoveryManifest(1, undefined, tmp);

    for (const manifest of [gmail, calendar, tasks, resend]) {
      const configure = manifest.actions.find((action) => action.actionId === 'configure');
      expect(configure?.resourceClaims).toEqual([{ resource: 'provider-state', mode: 'write' }]);
    }

    expect(
      resourceClaimsConflict(
        { resourceKey: 'provider-state:gmail', mode: 'write' },
        { resourceKey: 'provider-state:google_calendar', mode: 'write' },
      ),
    ).toBe(false);
  });

  test('allows concurrent different-region edits in one file and fails locally on stale same-region CAS', () => {
    const { root, repo } = tempRepo();

    const editA = applySessionlessSafePatch(repo, {
      operations: [{ type: 'replace', path: 'shared.ts', replacements: [{ oldText: 'top = 1', newText: 'top = 10' }] }],
    });
    expect(editA.status).toBe('applied');

    const editB = applySessionlessSafePatch(repo, {
      operations: [{ type: 'replace', path: 'shared.ts', replacements: [{ oldText: 'bot = 3', newText: 'bot = 30' }] }],
    });
    expect(editB.status).toBe('applied');

    const content = readFileSync(join(root, 'shared.ts'), 'utf8');
    expect(content).toContain('top = 10');
    expect(content).toContain('bot = 30');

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
  });
});
