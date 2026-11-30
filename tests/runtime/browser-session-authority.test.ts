import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import {
  browserDependencyRequireAnchors,
  browserProfileRootsForRuntime,
  buildBrowserPluginManifest,
  executeBrowserPluginAction,
  reclaimOrphanedIsolatedBrowserProfiles,
  resetBrowserPluginRuntimeHooksForTest,
  resolveBrowserPluginAuthorizationContext,
  setBrowserPluginRuntimeHooksForTest,
} from '../../src/runtime/plugins/browser-adapter';
import {
  invalidateMacOsBrowserPageHandles,
  reattachMacOsBrowserOwnedPage,
  resetMacOsBrowserRuntimeHooksForTest,
  setMacOsBrowserRuntimeHooksForTest,
} from '../../src/runtime/plugins/browser-macos-bridge';
import { AssistantPluginError } from '../../src/runtime/plugins/errors';
import {
  authorizeCredentialUse,
  revokeCredentialUse,
} from '../../src/runtime/safe-tooling/managed-credential-authorization';
import {
  resolveBrowserHandoffHostPath,
  browserHandoffHostAvailable,
  resetBrowserHandoffRuntimeHooksForTest,
  setBrowserHandoffRuntimeHooksForTest,
} from '../../src/runtime/plugins/browser-handoff';
import { patchInteractionSession, writeInteractionSession } from '../../src/runtime/plugins/interaction-session';
import {
  ensureLegacyBrowserSessionsImported,
  findBrowserSession,
  listAllBrowserSessionsForRepository,
  listBrowserSessions,
  saveBrowserSession,
  tombstoneBrowserSession,
} from '../../src/runtime/plugins/browser-session-authority';
import {
  browserSessionOwnerToken,
  findBrowserSession as findComputerBackedBrowserSession,
} from '../../src/runtime/plugins/browser-session-store';
import { readLegacyBrowserSessionMigrationEntries } from '../../src/runtime/plugins/browser-session-legacy-migration';
import { withRuntimeBrowserSessionExecutionContext } from '../../src/runtime/root/browser-session-composition';
import {
  listControlPlaneRecords,
  withControlPlaneTransaction,
  writeControlPlaneRecordWithinTransaction,
} from '../../src/runtime/control-plane/persistence/sqlite-store';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { withControllerLockAsync } from '../../src/effects/controller-locks';
import { submitAssistantPluginAction } from '../../src/runtime/plugins/store';
import { computerPluginAdapter } from '../../src/runtime/plugins/computer-registration';
import { writeControllerPluginConfig } from '../../src/runtime/plugins/config-store';

const roots: string[] = [];
afterEach(() => {
  resetBrowserPluginRuntimeHooksForTest();
  resetMacOsBrowserRuntimeHooksForTest();
  resetBrowserHandoffRuntimeHooksForTest();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'forge-browser-authority-'));
  roots.push(root);
  return {
    controllerHome: join(root, 'controller'),
    repoA: join(root, 'repo-a'),
    repoB: join(root, 'repo-b'),
  };
}

test('reclaims only Forge-owned isolated browser profiles with no live owner', () => {
  const fx = fixture();
  const controllerHome = join(fx.controllerHome);
  const repoProfile = join(controllerHome, 'repositories', 'repo_a', 'browser', 'profiles', 'isolated', 'browser_1');
  const foreignProfile = join(fx.repoA, '.forge', 'browser', 'profiles', 'default');
  const signals: Array<{ pid: number; signal: string }> = [];
  setBrowserPluginRuntimeHooksForTest({
    listProcesses: () => [
      {
        pid: 11,
        command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${repoProfile}`,
      },
      {
        pid: 12,
        command: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer --user-data-dir=${repoProfile}`,
      },
      {
        pid: 13,
        command:
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/example/Library/Application Support/Google/Chrome',
      },
      { pid: 14, command: `/Applications/Vivaldi.app/Contents/MacOS/Vivaldi --user-data-dir=${foreignProfile}` },
    ],
    signalProcess: (pid, signal) => {
      signals.push({ pid, signal });
      return true;
    },
  });
  const roots = browserProfileRootsForRuntime({ controllerHome, repoRoots: [fx.repoA] });
  const result = reclaimOrphanedIsolatedBrowserProfiles({ profileRoots: roots, graceMs: 0 });
  expect(result.terminated).toBe(1);
  // The Forge-owned isolated profile is reclaimed; its child renderer is not
  // signalled separately, and neither the user's Chrome profile nor a
  // `.forge/browser/profiles/default` (non-isolated) profile is touched.
  expect(signals.map((entry) => entry.pid)).toEqual([11]);
});

const SUPERVISOR_EXTENSION_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxFzo1eixjsWsZbN1pBuyzdKinJSAAuzTRavD0xFQFwrTIEQ7hxxueEBEhifpGq9nplNnmxmZvIL7PJycEAYT8mrbyXBLCPR1jQBuL4YR775phnlNVpF3dHX5OWDHLWRnHRgOO1FibQ54fM2rKylr66+x+J6/4C7a9dpiSMuxf3fOStXA6wJb0d7A4E22Q1+GGfWgs0NCyVI5k4aczK+J5Ao61ZXKBr8Qw/FCmwhCcDgQdIpURgoMHkyvQH3ryYWocucjRhMVsU8H65adIIKFHkEhPJCiVY64L6bu6kNR2fpf0yJ1GvI5ota6Hf4NAEi7Yt7PL7i3ISyv3pPQWW1nIwIDAQAB';
const SUPERVISOR_EXTENSION_ID = 'glinahpcibpcfcimdcceplmfkgcjehin';

function extensionFixture(repoRoot: string): string {
  const extensionPath = join(repoRoot, 'extension-fixture');
  mkdirSync(extensionPath, { recursive: true });
  writeFileSync(
    join(extensionPath, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Forge extension fixture',
      version: '1.0.0',
      key: SUPERVISOR_EXTENSION_KEY,
      background: { service_worker: 'background.js' },
    }),
  );
  writeFileSync(join(extensionPath, 'background.js'), 'console.log("fixture");\n');
  return extensionPath;
}

function computerBackedSession(controllerHome: string, repoId: string, repoRoot: string, sessionId: string) {
  return withRuntimeBrowserSessionExecutionContext({ controllerHome, repoId }, () =>
    findComputerBackedBrowserSession(repoRoot, sessionId),
  );
}

function session(
  sessionId: string,
  updatedAt: string,
  options: {
    native?: boolean;
    windowId?: string;
    tabId?: string;
    repoMarker?: string;
    product?: 'chrome' | 'vivaldi';
    mode?: 'attach_preferred' | 'managed_persistent' | 'isolated';
    activeMode?: 'attach_preferred' | 'managed_persistent' | 'isolated';
    ownership?: 'plugin_owned' | 'user_owned';
  } = {},
) {
  const mode = options.mode ?? (options.native ? 'attach_preferred' : 'managed_persistent');
  const activeMode = options.activeMode ?? mode;
  return {
    schemaVersion: 1 as const,
    sessionId,
    url: `https://example.com/${options.repoMarker ?? sessionId}`,
    title: sessionId,
    createdAt: '2026-08-24T00:00:00.000Z',
    updatedAt,
    browser: options.native
      ? {
          mode,
          activeMode,
          provider: 'macos-apple-events',
          browserProduct: options.product ?? 'chrome',
          tab: {
            key: sessionId,
            index: 0,
            url: `https://example.com/${sessionId}`,
            matchedBy: 'saved_url',
            inventoryCount: 1,
            capturedAt: updatedAt,
            ownership: options.ownership ?? 'user_owned',
            windowId: options.windowId ?? '7',
            tabId: options.tabId ?? '9',
          },
        }
      : {
          mode,
          activeMode,
          provider: 'playwright-persistent-context',
        },
  };
}

describe('Browser vs Chrome environment boundary', () => {
  test('rejects switching an existing native Chrome session into an isolated profile before provider execution', async () => {
    const { controllerHome, repoA } = fixture();
    saveBrowserSession(
      controllerHome,
      'repo-a',
      repoA,
      session('owned-chrome', '2026-08-24T01:00:00.000Z', { native: true }),
    );
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => {
        throw new Error('unexpected provider discovery');
      },
    });

    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        actionId: 'create_session',
        requestId: 'cross-mode-native-to-isolated',
        origin: { surface: 'mcp', actor: 'test' },
        args: { session_id: 'owned-chrome', url: 'https://example.com/owned-chrome', browser_mode: 'isolated' },
      }),
    ).rejects.toMatchObject({
      code: 'PLUGIN_BROWSER_SESSION_PROVIDER_MISMATCH',
      details: { sessionId: 'owned-chrome', savedMode: 'attach_preferred', requestedMode: 'isolated' },
    });
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'owned-chrome')?.browser?.provider).toBe(
      'macos-apple-events',
    );
  });

  test('rejects switching an existing managed session into the user Chrome provider', async () => {
    const { controllerHome, repoA } = fixture();
    saveBrowserSession(controllerHome, 'repo-a', repoA, session('managed-owned', '2026-08-24T01:00:00.000Z'));
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => {
        throw new Error('unexpected provider discovery');
      },
    });

    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        actionId: 'get_text',
        requestId: 'cross-mode-managed-to-chrome',
        origin: { surface: 'mcp', actor: 'test' },
        args: { session_id: 'managed-owned', browser_mode: 'attach_preferred' },
      }),
    ).rejects.toMatchObject({
      code: 'PLUGIN_BROWSER_SESSION_PROVIDER_MISMATCH',
      details: { sessionId: 'managed-owned', savedMode: 'managed_persistent', requestedMode: 'attach_preferred' },
    });
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'managed-owned')?.browser?.provider).toBe(
      'playwright-persistent-context',
    );
  });

  test('pins the requested session mode when attach_preferred previously resolved to a managed provider', async () => {
    const { controllerHome, repoA } = fixture();
    saveBrowserSession(
      controllerHome,
      'repo-a',
      repoA,
      session('attach-fallback-owned', '2026-08-24T01:00:00.000Z', {
        mode: 'attach_preferred',
        activeMode: 'managed_persistent',
      }),
    );
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => {
        throw new Error('unexpected provider discovery');
      },
    });

    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        actionId: 'get_text',
        requestId: 'cross-mode-attach-fallback-to-managed',
        origin: { surface: 'mcp', actor: 'test' },
        args: { session_id: 'attach-fallback-owned', browser_mode: 'managed_persistent' },
      }),
    ).rejects.toMatchObject({
      code: 'PLUGIN_BROWSER_SESSION_PROVIDER_MISMATCH',
      details: {
        sessionId: 'attach-fallback-owned',
        savedMode: 'attach_preferred',
        requestedMode: 'managed_persistent',
      },
    });
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'attach-fallback-owned')?.browser).toMatchObject({
      mode: 'attach_preferred',
      activeMode: 'managed_persistent',
      provider: 'playwright-persistent-context',
    });
  });

  test('native click with unknown mutation outcome keeps the typed error instead of retryable PLUGIN_ACTION_FAILED', async () => {
    const { controllerHome, repoA } = fixture();
    saveBrowserSession(
      controllerHome,
      'repo-a',
      repoA,
      session('native-click-unknown', '2026-08-24T01:00:00.000Z', { native: true }),
    );
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
    });
    const nativeSeparator = String.fromCharCode(30);
    const metadata = [
      'false',
      'https://example.com/native-click-unknown',
      'Native Click',
      '0',
      '0',
      '1200',
      '800',
      '7',
      '9',
      'false',
      'false',
    ].join(nativeSeparator);
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        if (script.includes('execute targetTab javascript')) {
          throw new AssistantPluginError(
            'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN',
            'Process-bound Chrome Apple Event failed: The operation couldn’t be completed. (OSStatus error -1712.)',
            {
              retryable: false,
              effectOutcome: 'outcome_unknown',
              details: { causeCode: 'EXTERNAL_PLUGIN_TIMEOUT', stage: 'response_read' },
            },
          );
        }
        return metadata;
      },
    });

    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        actionId: 'click',
        requestId: 'native-click-outcome-unknown-guard',
        origin: { surface: 'mcp', actor: 'test' },
        args: { session_id: 'native-click-unknown', selector: '[data-testid="send-button"]' },
      }),
    ).rejects.toMatchObject({
      code: 'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN',
      retryable: false,
      effectOutcome: 'outcome_unknown',
      details: { causeDetails: { causeCode: 'EXTERNAL_PLUGIN_TIMEOUT', stage: 'response_read' } },
    });
  });
});

describe('browser session compatibility on Computer target authority', () => {
  test('imports repo-local legacy sessions only once', () => {
    const { controllerHome, repoA } = fixture();
    const legacyRoot = join(repoA, '.forge', 'browser', 'sessions');
    mkdirSync(legacyRoot, { recursive: true });
    writeFileSync(join(legacyRoot, 'one.json'), JSON.stringify(session('legacy-one', '2026-08-24T01:00:00.000Z')));

    expect(ensureLegacyBrowserSessionsImported(controllerHome, 'repo-a', repoA)).toBe(1);
    expect(listBrowserSessions(controllerHome, 'repo-a', repoA).sessions.map((entry) => entry.sessionId)).toEqual([
      'legacy-one',
    ]);
    expect(existsSync(join(legacyRoot, 'one.json'))).toBe(false);

    writeFileSync(join(legacyRoot, 'two.json'), JSON.stringify(session('legacy-two', '2026-08-24T02:00:00.000Z')));
    expect(ensureLegacyBrowserSessionsImported(controllerHome, 'repo-a', repoA)).toBe(0);
    expect(listBrowserSessions(controllerHome, 'repo-a', repoA).sessions.map((entry) => entry.sessionId)).toEqual([
      'legacy-one',
    ]);
    expect(existsSync(join(legacyRoot, 'two.json'))).toBe(false);
  });

  test('deduplicates one native tab globally while keeping managed sessions repository-bound', () => {
    const { controllerHome, repoA, repoB } = fixture();
    const first = saveBrowserSession(
      controllerHome,
      'repo-a',
      repoA,
      session('native-a', '2026-08-24T01:00:00.000Z', { native: true }),
    );
    const second = saveBrowserSession(
      controllerHome,
      'repo-b',
      repoB,
      session('native-b', '2026-08-24T02:00:00.000Z', { native: true }),
    );
    expect(first.sessionId).toBe('native-a');
    expect(second.sessionId).toBe('native-a');
    expect(findBrowserSession(controllerHome, 'repo-b', repoB, 'native-b')?.sessionId).toBe('native-a');
    expect(listBrowserSessions(controllerHome, 'repo-b', repoB).sessions.map((entry) => entry.sessionId)).toEqual([
      'native-a',
    ]);

    saveBrowserSession(controllerHome, 'repo-a', repoA, session('managed-a', '2026-08-24T03:00:00.000Z'));
    expect(listBrowserSessions(controllerHome, 'repo-b', repoB).sessions.map((entry) => entry.sessionId)).toEqual([
      'native-a',
    ]);
    expect(listBrowserSessions(controllerHome, 'repo-a', repoA).sessions.map((entry) => entry.sessionId)).toEqual([
      'managed-a',
      'native-a',
    ]);
  });

  test('plugin-owned native tabs cannot be aliased by a different session owner', () => {
    const { controllerHome, repoA, repoB } = fixture();
    const first = saveBrowserSession(
      controllerHome,
      'repo-a',
      repoA,
      session('native-owned-a', '2026-08-24T01:00:00.000Z', { native: true, ownership: 'plugin_owned' }),
    );
    const ownerToken = browserSessionOwnerToken('native-owned-a');
    expect(first.browser?.tab).toMatchObject({ ownership: 'plugin_owned', ownerToken });
    expect(computerBackedSession(controllerHome, 'repo-a', repoA, 'native-owned-a')?.browser?.tab?.ownerToken).toBe(
      ownerToken,
    );

    expect(() =>
      saveBrowserSession(
        controllerHome,
        'repo-b',
        repoB,
        session('native-owned-b', '2026-08-24T02:00:00.000Z', { native: true, ownership: 'plugin_owned' }),
      ),
    ).toThrow('COMPUTER_SURFACE_PROVIDER_BINDING_OWNERSHIP_CONFLICT');
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'native-owned-a')?.sessionId).toBe('native-owned-a');
    expect(findBrowserSession(controllerHome, 'repo-b', repoB, 'native-owned-b')).toBeUndefined();
  });

  test('Computer-backed browser tombstones remain authoritative without Browser retention', () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(repoA, { recursive: true });
    saveBrowserSession(controllerHome, 'repo-a', repoA, session('active-keep', '2026-08-24T01:00:00.000Z'));
    saveBrowserSession(controllerHome, 'repo-a', repoA, session('stale-drop', '2026-08-24T02:00:00.000Z'));
    expect(tombstoneBrowserSession(controllerHome, 'repo-a', repoA, 'stale-drop')).toBe(true);

    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'stale-drop')).toBeUndefined();
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'active-keep')?.sessionId).toBe('active-keep');
  });

  test('tombstones canonical native identities across aliases', () => {
    const { controllerHome, repoA, repoB } = fixture();
    saveBrowserSession(
      controllerHome,
      'repo-a',
      repoA,
      session('native-a', '2026-08-24T01:00:00.000Z', { native: true }),
    );
    saveBrowserSession(
      controllerHome,
      'repo-b',
      repoB,
      session('native-b', '2026-08-24T02:00:00.000Z', { native: true }),
    );
    expect(tombstoneBrowserSession(controllerHome, 'repo-b', repoB, 'native-b')).toBe(true);
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'native-a')).toBeUndefined();
    expect(findBrowserSession(controllerHome, 'repo-b', repoB, 'native-b')).toBeUndefined();
  });

  test('legacy import may observe but cannot resurrect a tombstoned native identity from another repository', () => {
    const { controllerHome, repoA, repoB } = fixture();
    saveBrowserSession(
      controllerHome,
      'repo-a',
      repoA,
      session('native-a', '2026-08-24T01:00:00.000Z', { native: true }),
    );
    expect(tombstoneBrowserSession(controllerHome, 'repo-a', repoA, 'native-a')).toBe(true);

    const legacyRoot = join(repoB, '.forge', 'browser', 'sessions');
    mkdirSync(legacyRoot, { recursive: true });
    writeFileSync(
      join(legacyRoot, 'native-b.json'),
      JSON.stringify(session('native-b', '2026-08-24T02:00:00.000Z', { native: true })),
    );

    expect(ensureLegacyBrowserSessionsImported(controllerHome, 'repo-b', repoB)).toBe(1);
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'native-a')).toBeUndefined();
    expect(findBrowserSession(controllerHome, 'repo-b', repoB, 'native-b')).toBeUndefined();
    expect(listBrowserSessions(controllerHome, 'repo-b', repoB).sessions).toEqual([]);
  });

  test('bounds and paginates listing', () => {
    const { controllerHome, repoA } = fixture();
    saveBrowserSession(controllerHome, 'repo-a', repoA, session('one', '2026-08-24T01:00:00.000Z'));
    saveBrowserSession(controllerHome, 'repo-a', repoA, session('two', '2026-08-24T02:00:00.000Z'));
    saveBrowserSession(controllerHome, 'repo-a', repoA, session('three', '2026-08-24T03:00:00.000Z'));

    const first = listBrowserSessions(controllerHome, 'repo-a', repoA, { limit: 2 });
    expect(first.sessions.map((entry) => entry.sessionId)).toEqual(['three', 'two']);
    expect(first.totalCount).toBe(3);
    expect(first.nextCursor).toBeTruthy();

    const second = listBrowserSessions(controllerHome, 'repo-a', repoA, { limit: 2, cursor: first.nextCursor });
    expect(second.sessions.map((entry) => entry.sessionId)).toEqual(['one']);
    expect(second.nextCursor).toBeUndefined();
  });
  test('legacy migration reader scans beyond the bounded 5000-record diagnostic limit without materializing Computer targets', () => {
    const { controllerHome, repoA } = fixture();
    const updatedAt = '2026-08-24T01:00:00.000Z';
    withControlPlaneTransaction(controllerHome, (database) => {
      for (let index = 0; index <= 5_000; index += 1) {
        const sessionId = `bulk-${String(index).padStart(5, '0')}`;
        writeControlPlaneRecordWithinTransaction(database, {
          namespace: 'browser_session',
          scope: 'controller',
          key: `bulk-record-${String(index).padStart(5, '0')}`,
          schemaVersion: 1,
          expectedRevision: null,
          action: 'test_seed',
          value: {
            schemaVersion: 1,
            status: 'active',
            session: session(sessionId, updatedAt),
            aliases: [sessionId],
            repositoryIds: ['repo-a'],
          },
        });
      }
    });

    const legacy = readLegacyBrowserSessionMigrationEntries({ controllerHome, repoId: 'repo-a', repoRoot: repoA });
    expect(legacy).toHaveLength(5_001);
    expect(legacy.some((entry) => entry.session.sessionId === 'bulk-05000')).toBe(true);
  });

  test('legacy migration canonicalizes historical numeric native tab ids before Computer authority', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
    });
    const updatedAt = '2026-08-24T01:00:00.000Z';
    const legacySession = session('legacy-numeric-native', updatedAt, { native: true });
    const legacyTab = legacySession.browser?.tab as unknown as Record<string, unknown>;
    legacyTab.windowId = 2_095_923_550;
    legacyTab.tabId = 2_095_923_553;
    withControlPlaneTransaction(controllerHome, (database) => {
      writeControlPlaneRecordWithinTransaction(database, {
        namespace: 'browser_session',
        scope: 'controller',
        key: 'legacy-numeric-native',
        schemaVersion: 1,
        expectedRevision: null,
        action: 'test_seed',
        value: {
          schemaVersion: 1,
          status: 'active',
          session: legacySession,
          aliases: ['legacy-numeric-native'],
          repositoryIds: ['repo-a'],
        },
      });
    });

    const listed = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'legacy-numeric-list',
      origin: { surface: 'mcp', actor: 'test' },
      actionId: 'list_sessions',
      args: {},
    });
    const migrated = (
      listed.sessions as Array<{ sessionId: string; browser?: { tab?: { windowId?: string; tabId?: string } } }>
    ).find((entry) => entry.sessionId === 'legacy-numeric-native');
    expect(migrated?.browser?.tab).toMatchObject({ windowId: '2095923550', tabId: '2095923553' });
    expect(computerBackedSession(controllerHome, 'repo-a', repoA, 'legacy-numeric-native')?.browser?.tab).toMatchObject(
      { windowId: '2095923550', tabId: '2095923553' },
    );
  });

  test('legacy migration rejects malformed nested native ids with the Browser corruption contract', () => {
    const { controllerHome, repoA } = fixture();
    const legacySession = session('legacy-malformed-native', '2026-08-24T01:00:00.000Z', { native: true });
    const legacyTab = legacySession.browser?.tab as unknown as Record<string, unknown>;
    legacyTab.windowId = { unexpected: true };
    withControlPlaneTransaction(controllerHome, (database) => {
      writeControlPlaneRecordWithinTransaction(database, {
        namespace: 'browser_session',
        scope: 'controller',
        key: 'legacy-malformed-native',
        schemaVersion: 1,
        expectedRevision: null,
        action: 'test_seed',
        value: {
          schemaVersion: 1,
          status: 'active',
          session: legacySession,
          aliases: ['legacy-malformed-native'],
          repositoryIds: ['repo-a'],
        },
      });
    });

    let failure: unknown;
    try {
      readLegacyBrowserSessionMigrationEntries({ controllerHome, repoId: 'repo-a', repoRoot: repoA });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AssistantPluginError);
    expect((failure as AssistantPluginError).code).toBe('PLUGIN_BROWSER_SESSION_STATE_CORRUPT');
    expect((failure as AssistantPluginError).details?.field).toBe('browser.tab.windowId');
  });

  test('browser adapter lists central authority with bounded pagination and authorization sees migrated sessions', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
    });
    const legacyRoot = join(repoA, '.forge', 'browser', 'sessions');
    mkdirSync(legacyRoot, { recursive: true });
    for (const [id, at] of [
      ['one', '2026-08-24T01:00:00.000Z'],
      ['two', '2026-08-24T02:00:00.000Z'],
      ['three', '2026-08-24T03:00:00.000Z'],
    ] as const) {
      writeFileSync(
        join(legacyRoot, `${id}.json`),
        JSON.stringify(session(id, at, id === 'three' ? { native: true } : {})),
      );
    }
    const baseInput = {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'browser-authority-adapter',
      origin: { surface: 'mcp' as const, actor: 'test' },
    };
    const first = await executeBrowserPluginAction({ ...baseInput, actionId: 'list_sessions', args: { limit: 2 } });
    expect(first.sessionCountSemantics).toBe('controller_authority');
    expect(first.totalCount).toBe(3);
    expect((first.sessions as Array<{ sessionId: string }>).map((entry) => entry.sessionId)).toEqual(['three', 'two']);
    expect(first.nextCursor).toBeTruthy();
    const second = await executeBrowserPluginAction({
      ...baseInput,
      actionId: 'list_sessions',
      args: { limit: 2, cursor: first.nextCursor },
    });
    expect((second.sessions as Array<{ sessionId: string }>).map((entry) => entry.sessionId)).toEqual(['one']);

    const computerList = await executeBrowserPluginAction({
      ...baseInput,
      pluginId: 'computer',
      requestId: 'computer-authority-native-list',
      actionId: 'list_sessions',
      args: {},
    });
    expect(computerList).toMatchObject({
      provider: 'macos-apple-events',
      sessionCountSemantics: 'controller_authority',
      scannedSessionCount: 3,
      savedSessionCount: 1,
      liveManagedSessionCount: 0,
      liveNativeSessionCount: 0,
      unverifiedSessionCount: 1,
      deadManagedSessionCount: 0,
      deadNativeSessionCount: 0,
      totalCount: 1,
    });
    expect((computerList.sessions as Array<{ sessionId: string }>).map((entry) => entry.sessionId)).toEqual(['three']);
    expect((computerList.sessions as Array<{ liveness: string; livenessEvidence: string }>)[0]).toMatchObject({
      liveness: 'unverified',
      livenessEvidence: 'liveness_not_checked',
    });

    const auth = await resolveBrowserPluginAuthorizationContext({
      ...baseInput,
      actionId: 'click',
      args: { session_id: 'three', selector: '#submit' },
    });
    expect(auth?.target.kind).toBe('browser-origin');
    expect(auth?.target.id).toBe('chrome@https://example.com');
    const nativeFingerprint = auth?.target.identityFingerprint;

    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      profileMode: 'custom',
      profileDir: '/tmp/unrelated-user-data-dir',
      profileDirectory: 'Profile 27',
    });
    const authWithUnrelatedProfile = await resolveBrowserPluginAuthorizationContext({
      ...baseInput,
      requestId: 'browser-authority-adapter-unrelated-profile',
      actionId: 'click',
      args: { session_id: 'three', selector: '#submit' },
    });
    expect(authWithUnrelatedProfile?.target.identityFingerprint).toBe(nativeFingerprint);

    const navigateAuth = await resolveBrowserPluginAuthorizationContext({
      ...baseInput,
      actionId: 'navigate',
      args: { session_id: 'three', url: 'https://chatgpt.com/' },
    });
    expect(navigateAuth?.target.kind).toBe('browser-origin');
    expect(navigateAuth?.target.id).toBe('chrome@https://chatgpt.com');

    const createSessionAuth = await resolveBrowserPluginAuthorizationContext({
      ...baseInput,
      actionId: 'create_session',
      args: { session_id: 'three', url: 'https://chatgpt.com/' },
    });
    expect(createSessionAuth?.target.kind).toBe('browser-origin');
    expect(createSessionAuth?.target.id).toBe('chrome@https://example.com');
  });

  test('browser create_session stays independent of the derived projection-refresh lock', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(repoA, { recursive: true });
    const initialized = spawnSync('git', ['init', '-b', 'main'], { cwd: repoA, encoding: 'utf8' });
    expect(initialized.status).toBe(0);
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });
    const repository = registerRepository({ path: repoA, controllerHome, displayName: 'browser-projection-lock' });
    const separator = String.fromCharCode(30);
    const url = 'https://example.com/projection-lock';
    const metadata = ['false', url, 'Projection Lock', '0', '0', '1200', '800', '7', '9', 'true', 'false'].join(
      separator,
    );
    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async () => metadata,
    });

    await withControllerLockAsync(
      controllerHome,
      { scope: 'task', repoId: repository.repoId, taskId: 'projection-refresh' },
      'projection-refresh:test-held-browser-create-session',
      async () => {
        const result = await submitAssistantPluginAction(controllerHome, repository, {
          pluginId: 'browser',
          actionId: 'create_session',
          requestId: 'browser-create-session-projection-lock',
          args: {
            url,
            native_browser_product: 'chrome',
            native_window_id: '7',
            native_tab_id: '9',
          },
          origin: { surface: 'mcp', actor: 'test' },
          confirmAuthorization: true,
          timeoutMs: 5_000,
        });
        expect(result.receipt.status).toBe('succeeded');
      },
      undefined,
      0,
    );
  });

  test('native active-tab adoption distinguishes browser-active from authoritative system foreground', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });

    const separator = String.fromCharCode(30);
    const url = 'https://example.com/native-adoption';
    const metadata = ['false', url, 'Native Adoption', '0', '0', '1200', '800', '7', '9', 'true', 'false'].join(
      separator,
    );
    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async () => metadata,
    });

    const baseInput = {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'native-adoption',
      origin: { surface: 'mcp' as const, actor: 'test' },
    };
    const explicit = await executeBrowserPluginAction({
      ...baseInput,
      actionId: 'create_session',
      args: { url, native_active_tab: true, native_browser_product: 'chrome' },
    });
    const connection = explicit.browserConnection as {
      provider?: string;
      browserProduct?: string;
      profile?: unknown;
      sessionResume?: { reason?: string };
    };
    expect(connection.profile).toBeUndefined();
    expect(connection).toMatchObject({ provider: 'macos-apple-events', browserProduct: 'chrome' });
    expect(connection.sessionResume?.reason).toContain('system-frontmost authority was not established');

    await expect(
      executeBrowserPluginAction({
        ...baseInput,
        requestId: 'native-adoption-strict',
        actionId: 'create_session',
        args: { url, native_active_tab: true },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_ACTIVE_TAB_UNAVAILABLE' });
  });

  test('explicit Chrome adoption refreshes cached exact-tab URL before matching', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });

    const separator = String.fromCharCode(30);
    const placeholderUrl = 'https://chatgpt.com/c/local-chatgpt%3Aplaceholder';
    const actualUrl = 'https://chatgpt.com/';
    let currentUrl = placeholderUrl;
    let metadataReads = 0;
    const scripts: string[] = [];
    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        scripts.push(script);
        metadataReads += 1;
        return ['false', currentUrl, 'ChatGPT', '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(separator);
      },
    });

    const ref = { windowId: '7', tabId: '9' };
    const cached = await reattachMacOsBrowserOwnedPage('chrome', ref, 1_000);
    expect(cached.page.url()).toBe(placeholderUrl);

    // The exact same native tab now reports its real URL. Explicit adoption
    // must refresh this metadata instead of trusting the warm cached snapshot.
    currentUrl = actualUrl;
    const explicit = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      actionId: 'create_session',
      requestId: 'native-adoption-refresh-cached-url',
      args: {
        url: actualUrl,
        session_id: 'native-adoption-refresh-cached-url',
        native_browser_product: 'chrome',
        native_window_id: ref.windowId,
        native_tab_id: ref.tabId,
      },
      origin: { surface: 'mcp', actor: 'test' },
    });

    expect((explicit.session as { url?: string }).url).toBe(actualUrl);
    expect(cached.page.url()).toBe(actualUrl);
    expect(explicit.navigation).toMatchObject({ url: actualUrl });
    expect(explicit.browserConnection).toMatchObject({
      provider: 'macos-apple-events',
      tab: { windowId: ref.windowId, tabId: ref.tabId, ownership: 'user_owned' },
    });
    expect(metadataReads).toBeGreaterThanOrEqual(2);
    expect(scripts.every((script) => script.includes('URL of targetTab as text'))).toBe(true);
    expect(scripts.some((script) => script.includes('set URL of targetTab'))).toBe(false);

    // Refreshing metadata does not weaken URL matching: a different live URL
    // on the same exact tab remains a terminal adoption mismatch.
    currentUrl = 'https://example.com/unrelated';
    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        actionId: 'create_session',
        requestId: 'native-adoption-rejects-refreshed-unrelated-url',
        args: {
          url: actualUrl,
          session_id: 'native-adoption-rejects-refreshed-unrelated-url',
          native_browser_product: 'chrome',
          native_window_id: ref.windowId,
          native_tab_id: ref.tabId,
        },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_ADOPTED_TAB_URL_MISMATCH' });
    expect(metadataReads).toBeGreaterThanOrEqual(3);
    expect(scripts.some((script) => script.includes('set URL of targetTab'))).toBe(false);
  });

  test('Computer fresh sessions never adopt an unrelated user-owned native tab by URL', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(repoA, { recursive: true });
    const separator = String.fromCharCode(30);
    const fieldSeparator = String.fromCharCode(31);
    const url = 'https://example.com/computer-fresh-session';
    let created = false;
    let createCalls = 0;
    let closeCalls = 0;
    const userTab = { windowId: '7', tabId: '3', active: true, url, title: 'Existing User Tab' };
    const ownedTab = { windowId: '7', tabId: '9', active: false, url, title: 'Forge Owned' };
    const inventoryRaw = () => {
      const records = [
        `7${fieldSeparator}3${fieldSeparator}true${fieldSeparator}${url}${fieldSeparator}Existing User Tab`,
      ];
      if (created)
        records.push(`7${fieldSeparator}9${fieldSeparator}false${fieldSeparator}${url}${fieldSeparator}Forge Owned`);
      return `false${separator}${records.join(separator)}`;
    };

    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: (path) => path.includes('Google Chrome'),
      processRunning: async () => true,
      tabInventory: async (product) => ({
        product,
        truncated: false,
        tabs: created ? [userTab, ownedTab] : [userTab],
      }),
      runAppleScript: async (script) => {
        if (script.includes('set outputText to "false"')) return inventoryRaw();
        if (script.includes('make new tab at end of tabs of targetWindow')) {
          createCalls += 1;
          created = true;
          return `7${separator}9`;
        }
        if (script.includes('close targetTab')) {
          closeCalls += 1;
          return '';
        }
        if (script.includes('execute targetTab javascript')) {
          return JSON.stringify({
            ok: true,
            value: { url, title: 'Forge Owned' },
            page: { url, title: 'Forge Owned' },
          });
        }
        return [
          'false',
          url,
          created ? 'Forge Owned' : 'Existing User Tab',
          '0',
          '0',
          '1200',
          '800',
          '7',
          created ? '9' : '3',
          'true',
          'false',
        ].join(separator);
      },
    });

    const opened = await computerPluginAdapter.executeAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'computer',
      actionId: 'create_session',
      requestId: 'computer-fresh-native-session',
      args: { url },
      origin: { surface: 'mcp', actor: 'test' },
    });
    const openedSession = opened.session as {
      sessionId: string;
      browser?: { provider?: string; tab?: { ownership?: string; windowId?: string; tabId?: string } };
    };
    expect(openedSession.browser?.provider).toBe('macos-apple-events');
    expect(openedSession.browser?.tab).toMatchObject({ ownership: 'plugin_owned', windowId: '7', tabId: '9' });
    expect(createCalls).toBe(1);
    expect(created).toBe(true);
    expect(closeCalls).toBe(0);
  });

  test('preserves a definitive retryable native serialization failure after a session handle is acquired', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });
    const url = 'https://example.com/native-serialization-busy';
    saveBrowserSession(
      controllerHome,
      'repo-a',
      repoA,
      session('native-serialization-busy', '2026-08-24T04:00:00.000Z', { native: true, ownership: 'plugin_owned' }),
    );

    let reloadCalls = 0;
    let closeCalls = 0;
    const separator = String.fromCharCode(30);
    const metadata = () =>
      ['false', url, 'Native Serialization Busy', '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(separator);
    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: (path) => path.includes('Google Chrome'),
      processRunning: async () => true,
      runAppleScript: async (script) => {
        if (script.includes('reload targetTab')) {
          reloadCalls += 1;
          throw new Error('BROWSER_AUTOMATION_SERIALIZATION_BUSY');
        }
        if (script.includes('close targetTab')) {
          closeCalls += 1;
          return '';
        }
        if (script.includes('execute targetTab javascript')) {
          return JSON.stringify({
            ok: true,
            value: { url, title: 'Native Serialization Busy' },
            page: { url, title: 'Native Serialization Busy' },
          });
        }
        return metadata();
      },
    });

    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        actionId: 'reload',
        requestId: 'native-serialization-busy-after-open',
        args: { session_id: 'native-serialization-busy' },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toMatchObject({
      code: 'BROWSER_AUTOMATION_SERIALIZATION_BUSY',
      retryable: true,
      effectOutcome: 'failed',
    });
    expect(reloadCalls).toBe(1);
    expect(closeCalls).toBe(0);
    expect(
      findBrowserSession(controllerHome, 'repo-a', repoA, 'native-serialization-busy')?.browser?.tab,
    ).toMatchObject({ ownership: 'plugin_owned', windowId: '7', tabId: '9' });
  });

  test('native handoff owns the exact live tab target without materializing a browser profile', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });
    const nativeSession = session('native-handoff', '2026-08-24T04:00:00.000Z', {
      native: true,
      windowId: '7',
      tabId: '9',
    });
    saveBrowserSession(controllerHome, 'repo-a', repoA, nativeSession);

    let launchSpec: Record<string, unknown> | undefined;
    setBrowserHandoffRuntimeHooksForTest({
      pidAlive: () => true,
      wait: async () => undefined,
      spawnHost: (specPath) => {
        launchSpec = JSON.parse(readFileSync(specPath, 'utf8')) as Record<string, unknown>;
        const interactionId = String(launchSpec.interactionId);
        patchInteractionSession(repoA, 'browser', interactionId, {
          status: 'waiting_for_user',
          host: { pid: 4242, startedAt: '2026-08-24T04:00:00.000Z', heartbeatAt: '2026-08-24T04:00:00.000Z' },
        });
        return { pid: 4242 };
      },
    });

    const result = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'native-handoff-no-profile',
      origin: { surface: 'mcp', actor: 'test' },
      actionId: 'request_human_handoff',
      args: { session_id: 'native-handoff', reason: 'login' },
    });
    expect(launchSpec?.profileDir).toBeUndefined();
    expect(launchSpec?.profileDirectory).toBeUndefined();
    expect(launchSpec?.nativeBrowser).toEqual({
      product: 'chrome',
      ref: { windowId: '7', tabId: '9' },
    });
    expect((result.handoff as { targetId?: string }).targetId).toBe('macos-apple-events:chrome:7:9');
  });

  test('get_handoff_status persists a completed result once and keeps repeated observations read-only', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });
    const nativeSession = session('handoff-status-read', '2026-11-13T00:00:00.000Z', {
      native: true,
      windowId: '7',
      tabId: '9',
    });
    saveBrowserSession(controllerHome, 'repo-a', repoA, nativeSession);
    const interactionId = 'completed-handoff-status-read';
    writeInteractionSession(repoA, {
      schemaVersion: 1,
      interactionId,
      provider: 'browser',
      sessionId: nativeSession.sessionId,
      targetId: 'macos-apple-events:chrome:7:9',
      status: 'completed',
      reason: 'manual_review',
      owner: { repoId: 'repo-a', requestId: interactionId },
      result: { url: 'https://example.com/finished', title: 'Finished' },
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-13T00:01:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const surfaceRevisions = () =>
      listControlPlaneRecords(controllerHome, {
        namespace: 'computer_interaction_target',
        limit: 100,
      })
        .map(({ key, revision }) => ({ key, revision }))
        .sort((left, right) => left.key.localeCompare(right.key));
    const before = surfaceRevisions();
    expect(before).toHaveLength(1);

    const observe = (requestId: string) =>
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        requestId,
        origin: { surface: 'mcp', actor: 'test' },
        actionId: 'get_handoff_status',
        args: { interaction_id: interactionId },
      });
    const first = await observe('handoff-status-first-observation');
    expect(first.handoff).toMatchObject({
      status: 'completed',
      result: { url: 'https://example.com/finished', title: 'Finished' },
    });
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, nativeSession.sessionId)).toMatchObject({
      url: 'https://example.com/finished',
      title: 'Finished',
    });
    const afterFirst = surfaceRevisions();
    expect(afterFirst[0].revision).toBe(before[0].revision + 1);

    const second = await observe('handoff-status-second-observation');
    expect(second.handoff).toMatchObject({
      status: 'completed',
      result: { url: 'https://example.com/finished', title: 'Finished' },
    });
    expect(surfaceRevisions()).toEqual(afterFirst);
  });

  test('activate_page recovers system foreground through Desktop Operator and preserves exact native tab for trusted input', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome', 'vivaldi'],
    });

    const separator = String.fromCharCode(30);
    const fieldSeparator = String.fromCharCode(31);
    const url = 'https://example.com/native-foreground';
    let frontmost = false;
    let nativeLoading = false;
    let metadataReads = 0;
    let identityEvaluations = 0;
    let metadataTitle = 'Native Foreground';
    const activations: string[] = [];
    const trustedRefs: Array<{ product?: string; windowId?: string; tabId?: string }> = [];
    const metadata = () =>
      [
        frontmost ? 'true' : 'false',
        url,
        metadataTitle,
        '0',
        '0',
        '1200',
        '800',
        '7',
        '9',
        'true',
        nativeLoading ? 'true' : 'false',
      ].join(separator);
    const inventory = () =>
      `false${separator}7${fieldSeparator}9${fieldSeparator}true${fieldSeparator}${url}${fieldSeparator}Native Foreground`;

    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => false,
      activateNativeBrowserApplication: async (_input, product) => {
        activations.push(product);
        frontmost = true;
      },
    });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        if (script.includes('set outputText to "false"')) return inventory();
        if (script.includes('set active tab index of targetWindow')) return '';
        if (script.includes('execute targetTab javascript')) {
          identityEvaluations += 1;
          return JSON.stringify({ ok: true, value: { url, title: 'Native Foreground' } });
        }
        metadataReads += 1;
        return metadata();
      },
      trustedInput: async (request) => {
        trustedRefs.push({
          product: request.product,
          windowId: request.ref.windowId,
          tabId: request.ref.tabId,
        });
      },
    });

    saveBrowserSession(controllerHome, 'repo-a', repoA, {
      ...session('native-foreground', '2026-08-24T04:00:00.000Z', { native: true, windowId: '7', tabId: '9' }),
      url,
      title: 'Native Foreground',
      browser: {
        ...session('native-foreground', '2026-08-24T04:00:00.000Z', { native: true, windowId: '7', tabId: '9' })
          .browser,
        tab: {
          key: 'native-foreground',
          index: 0,
          url,
          title: 'Native Foreground',
          matchedBy: 'saved_url',
          inventoryCount: 1,
          capturedAt: '2026-08-24T04:00:00.000Z',
          ownership: 'user_owned',
          windowId: '7',
          tabId: '9',
        },
      },
    });

    const baseInput = {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      origin: { surface: 'mcp' as const, actor: 'test' },
    };
    const activated = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'native-foreground-activate',
      actionId: 'activate_page',
      args: { session_id: 'native-foreground', post_action_wait_ms: 1 },
    });
    expect((activated.action as { summary?: string }).summary).toContain('authoritative foreground');
    expect(activations).toEqual(['chrome']);
    // Native metadata can report perpetual loading on an already verified
    // user-owned tab. That must not stall unrelated foreground/read operations.
    nativeLoading = true;

    // Already-authoritative foreground is a verified fast path, not a fixed
    // wait. The caller's settling budget applies only when state is not ready.
    const metadataBeforeFast = metadataReads;
    const identityBeforeFast = identityEvaluations;
    const fastStart = performance.now();
    const alreadyActive = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'native-foreground-already-active',
      actionId: 'activate_page',
      args: { session_id: 'native-foreground', post_action_wait_ms: 5_000, timeout_ms: 250 },
    });
    expect((alreadyActive.action as { summary?: string }).summary).toContain('authoritative foreground');
    expect(activations).toEqual(['chrome']);
    expect(performance.now() - fastStart).toBeLessThan(2_000);
    // One post-activation native metadata read is sufficient; no second
    // foregroundState roundtrip when the same proof is already authoritative.
    expect(metadataReads - metadataBeforeFast).toBe(1);
    expect(identityEvaluations - identityBeforeFast).toBe(0);

    // Production Chrome's exact metadata may omit the title entirely.
    // Keep foreground proof, but read live identity rather than persisting
    // an omitted title as if the observation had established an empty title.
    metadataTitle = '';
    const beforeTitleRead = identityEvaluations;
    await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'native-foreground-title-omitted',
      actionId: 'activate_page',
      args: { session_id: 'native-foreground', post_action_wait_ms: 1 },
    });
    expect(identityEvaluations - beforeTitleRead).toBe(1);
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, 'native-foreground')?.title).toBe('Native Foreground');

    // A later action is never allowed to reuse the activation's URL receipt.

    // An explicit load-state request must still honor its requested deadline.
    await expect(
      executeBrowserPluginAction({
        ...baseInput,
        requestId: 'native-foreground-explicit-load-state',
        actionId: 'wait_for_load_state',
        args: { session_id: 'native-foreground', timeout_ms: 250 },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_LOAD_STATE_TIMEOUT' });

    const identityBeforeMutation = identityEvaluations;
    await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'native-foreground-trusted-input',
      actionId: 'trusted_input',
      args: { session_id: 'native-foreground', kind: 'click', x: 10, y: 20, post_action_wait_ms: 1 },
    });
    expect(trustedRefs).toEqual([{ product: 'chrome', windowId: '7', tabId: '9' }]);
    expect(identityEvaluations).toBeGreaterThan(identityBeforeMutation);
  });

  test('saved password request clicks only the exact HTTPS native field with trusted OS input and never returns secrets', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });
    const url = 'https://login.example.com/sign-in';
    const separator = String.fromCharCode(30);
    const fieldSeparator = String.fromCharCode(31);
    const metadata = () => ['true', url, 'Sign in', '0', '0', '1200', '800', '7', '9', 'true', 'false'].join(separator);
    const inventory = () =>
      `false${separator}7${fieldSeparator}9${fieldSeparator}true${fieldSeparator}${url}${fieldSeparator}Sign in`;
    const clicks: Array<{ x: number; y: number; windowId?: string; tabId?: string }> = [];
    let providerCalls = 0;
    let filledByOS = false;
    let visibleUsername = 'authorized@example.com';
    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script, args) => {
        providerCalls += 1;
        if (script.includes('set outputText to "false"')) return inventory();
        if (script.includes('execute targetTab javascript')) {
          if (args[0]?.includes('accountBinding.selector')) {
            return JSON.stringify({
              ok: true,
              value: {
                count: 1,
                matches: args[0]?.includes(JSON.stringify(visibleUsername)) === true,
              },
            });
          }
          if (args[0]?.includes('kindValid') && args[0]?.includes('"kind":"account"')) {
            return JSON.stringify({
              ok: true,
              value: {
                count: 1,
                kindValid: true,
                ['pass' + 'word']: false,
                matches: args[0]?.includes(JSON.stringify(visibleUsername)) === true,
                filled: false,
                actionable: true,
                bounds: { x: 10, y: 20, visible: true },
              },
            });
          }
          if (args[0]?.includes('kindValid') && args[0]?.includes('"kind":"password"')) {
            return JSON.stringify({
              ok: true,
              value: {
                count: 1,
                kindValid: true,
                ['pass' + 'word']: true,
                matches: false,
                filled: filledByOS,
                actionable: true,
                bounds: { x: 30, y: 40, visible: true },
              },
            });
          }
          if (args[0]?.includes('querySelectorAll') && args[0]?.includes('password')) {
            return JSON.stringify({
              ok: true,
              value: {
                count: 1,
                password: true,
                filled: filledByOS,
                bounds: { x: 30, y: 40, visible: true },
              },
            });
          }
          return JSON.stringify({ ok: true, value: { url, title: 'Sign in' } });
        }
        return metadata();
      },
      trustedInput: async (request) => {
        if (request.input.kind !== 'click') throw new Error('Only OS pointer click is allowed for saved autofill');
        clicks.push({
          x: request.input.x,
          y: request.input.y,
          windowId: request.ref.windowId,
          tabId: request.ref.tabId,
        });
        filledByOS = true;
      },
    });
    const saved = session('saved-login', '2026-11-13T00:00:00.000Z', { native: true, windowId: '7', tabId: '9' });
    saveBrowserSession(controllerHome, 'repo-a', repoA, {
      ...saved,
      url,
      title: 'Sign in',
      browser: {
        ...saved.browser,
        tab: {
          key: 'saved-login',
          index: 0,
          url,
          title: 'Sign in',
          matchedBy: 'saved_url',
          inventoryCount: 1,
          capturedAt: '2026-11-13T00:00:00.000Z',
          ownership: 'user_owned',
          windowId: '7',
          tabId: '9',
        },
      },
    });
    const base = {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      actionId: 'autofill_saved_password',
      origin: { surface: 'mcp' as const, actor: 'test' },
    };
    await expect(
      executeBrowserPluginAction({
        ...base,
        requestId: 'password-wrong-site',
        args: {
          session_id: 'saved-login',
          expected_origin: 'https://evil.example.com',
          selector: 'input[type=password]',
        },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_PASSWORD_ORIGIN_MISMATCH' });
    expect(clicks).toHaveLength(0);
    expect(providerCalls).toBe(0); // A wrong origin cannot even attach/read the unrelated tab.
    await expect(
      executeBrowserPluginAction({
        ...base,
        requestId: 'password-without-credential-grant',
        args: {
          session_id: 'saved-login',
          expected_origin: 'https://login.example.com',
          selector: 'input[type=password]',
          username_selector: 'input[type=email]',
          credential_ref: 'cred_saved_login',
        },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_PASSWORD_CREDENTIAL_NOT_AUTHORIZED' });
    expect(clicks).toHaveLength(0);

    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_saved_login',
      endpoint: 'https://login.example.com',
      provider: 'browser_password_manager',
      account: 'authorized@example.com',
      confirmAuthorization: true,
    });

    visibleUsername = 'other@example.com';
    await expect(
      executeBrowserPluginAction({
        ...base,
        requestId: 'password-wrong-account',
        args: {
          session_id: 'saved-login',
          expected_origin: 'https://login.example.com',
          selector: 'input[type=password]',
          username_selector: 'input[type=email]',
          credential_ref: 'cred_saved_login',
        },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_PASSWORD_ACCOUNT_MISMATCH' });
    expect(clicks).toHaveLength(0);

    visibleUsername = 'authorized@example.com';
    const outcome = await executeBrowserPluginAction({
      ...base,
      requestId: 'password-exact-site',
      args: {
        session_id: 'saved-login',
        expected_origin: 'https://login.example.com',
        selector: 'input[type=password]',
        username_selector: 'input[type=email]',
        credential_ref: 'cred_saved_login',
      },
    });
    expect(outcome).toMatchObject({
      sessionId: 'saved-login',
      origin: 'https://login.example.com',
      accountMatched: true,
      passwordFieldFilled: true,
      nextAction: 'verify_login',
      credentialMaterialReturned: false,
      loginVerified: false,
    });
    expect(JSON.stringify(outcome)).not.toContain('password-value');
    expect(clicks).toEqual([{ x: 30, y: 40, windowId: '7', tabId: '9' }]);
    revokeCredentialUse({ controllerHome, credentialRef: 'cred_saved_login' });
    await expect(
      executeBrowserPluginAction({
        ...base,
        requestId: 'password-after-revoke',
        args: {
          session_id: 'saved-login',
          expected_origin: 'https://login.example.com',
          selector: 'input[type=password]',
          username_selector: 'input[type=email]',
          credential_ref: 'cred_saved_login',
        },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_PASSWORD_CREDENTIAL_NOT_AUTHORIZED' });
    expect(clicks).toHaveLength(1);
  });

  test('lists saved metadata without inventory and explicitly reconciles native liveness before close', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });

    const separator = String.fromCharCode(30);
    const url = 'https://example.com/legacy-inventory';
    let tabExists = false;
    let inventoryCalls = 0;
    let createCalls = 0;
    let closeCalls = 0;
    const metadata = () =>
      [
        'false',
        url,
        'Legacy Inventory',
        '0',
        '0',
        '1200',
        '800',
        '7',
        tabExists ? '9' : '3',
        tabExists ? 'false' : 'true',
        'false',
      ].join(separator);

    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        if (script.includes('set outputText to "false"')) {
          inventoryCalls += 1;
          throw new AssistantPluginError(
            'BROWSER_AUTOMATION_ACTION_UNSUPPORTED',
            'list_tabs is unavailable in the legacy broker.',
            { retryable: false },
          );
        }
        if (script.includes('make new tab at end of tabs of targetWindow')) {
          createCalls += 1;
          tabExists = true;
          return `7${separator}9`;
        }
        if (script.includes('close targetTab')) {
          closeCalls += 1;
          tabExists = false;
          return '';
        }
        if (script.includes('execute targetTab javascript')) {
          return JSON.stringify({
            ok: true,
            value: { url, title: 'Legacy Inventory' },
            page: { url, title: 'Legacy Inventory' },
          });
        }
        if (script.includes('set targetTabId to "9"') && !tabExists) {
          throw new Error('Google Chrome got an error: Can’t get tab whose id = "9". Invalid index. (-1719)');
        }
        return metadata();
      },
    });

    const baseInput = {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      origin: { surface: 'mcp' as const, actor: 'test' },
    };
    const opened = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'legacy-inventory-open',
      actionId: 'create_session',
      args: {
        url,
        browser_mode: 'attach_preferred',
        native_browser_candidates: ['chrome'],
        cdp_attach_fallback: 'fail_closed',
      },
    });
    const openedSession = opened.session as {
      sessionId: string;
      browser?: { provider?: string; tab?: { ownership?: string; windowId?: string; tabId?: string } };
    };
    expect(openedSession.browser?.provider).toBe('macos-apple-events');
    expect(openedSession.browser?.tab).toMatchObject({ ownership: 'plugin_owned', windowId: '7', tabId: '9' });
    expect(createCalls).toBe(1);
    expect(inventoryCalls).toBe(0);

    const listed = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'legacy-inventory-list',
      actionId: 'list_sessions',
      args: {},
    });
    expect(listed).toMatchObject({
      scannedSessionCount: 1,
      savedSessionCount: 1,
      liveNativeSessionCount: 0,
      unverifiedSessionCount: 1,
    });
    expect((listed.sessions as Array<{ liveness: string; livenessEvidence: string }>)[0]).toMatchObject({
      liveness: 'unverified',
      livenessEvidence: 'liveness_not_checked',
    });
    expect(inventoryCalls).toBe(0);

    const reconciled = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'legacy-inventory-reconcile',
      actionId: 'reconcile_sessions',
      args: {},
    });
    expect(reconciled).toMatchObject({ liveNativeSessionCount: 1, unverifiedSessionCount: 0 });
    expect(inventoryCalls).toBe(1);

    const closed = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'legacy-inventory-close',
      actionId: 'close_session',
      args: { session_id: openedSession.sessionId },
    });
    expect(closed).toMatchObject({ closed: true, resourceClosed: true });
    expect(closeCalls).toBe(1);
    expect(inventoryCalls).toBe(1);
  });

  test('session-bound reads refuse to create a replacement for a missing native tab', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });

    const separator = String.fromCharCode(30);
    const fieldSeparator = String.fromCharCode(31);
    const url = 'https://example.com/forge-owned';
    let userUrl = 'https://user.example.net/keep';
    let ownedTabId = '';
    let ownedExists = false;
    let createCalls = 0;
    const metadata = () =>
      [
        'false',
        ownedExists ? url : userUrl,
        ownedExists ? 'Forge Owned' : 'User Tab',
        '0',
        '0',
        '1200',
        '800',
        '7',
        ownedExists ? ownedTabId : '3',
        ownedExists ? 'false' : 'true',
        'false',
      ].join(separator);
    const userTab = () => ({ windowId: '7', tabId: '3', active: true, url: userUrl, title: 'User Tab' });
    const inventoryRaw = () => {
      const records = [`7${fieldSeparator}3${fieldSeparator}true${fieldSeparator}${userUrl}${fieldSeparator}User Tab`];
      if (ownedExists)
        records.push(
          `7${fieldSeparator}${ownedTabId}${fieldSeparator}false${fieldSeparator}${url}${fieldSeparator}Forge Owned`,
        );
      return `false${separator}${records.join(separator)}`;
    };

    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => ({
        product: 'chrome',
        truncated: false,
        tabs: ownedExists
          ? [userTab(), { windowId: '7', tabId: ownedTabId, active: false, url, title: 'Forge Owned' }]
          : [userTab()],
      }),
      runAppleScript: async (script, args = []) => {
        if (script.includes('set outputText to "false"')) return inventoryRaw();
        if (script.includes('make new tab at end of tabs of targetWindow')) {
          createCalls += 1;
          ownedTabId = createCalls === 1 ? '9' : '10';
          ownedExists = true;
          return `7${separator}${ownedTabId}`;
        }
        if (script.includes('close targetTab')) {
          ownedExists = false;
          return '';
        }
        if (script.includes('execute targetTab javascript')) {
          const source = args[0] ?? '';
          const value = source.includes('document.readyState')
            ? 'complete'
            : source.includes('textContent') || source.includes('innerText')
              ? 'Recovered Body'
              : { url, title: 'Forge Owned' };
          return JSON.stringify({ ok: true, value, page: { url, title: 'Forge Owned' } });
        }
        return metadata();
      },
    });

    const baseInput = {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      origin: { surface: 'mcp' as const, actor: 'test' },
    };
    const opened = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'stale-owned-open',
      actionId: 'create_session',
      args: {
        url,
        browser_mode: 'attach_preferred',
        native_browser_candidates: ['chrome'],
        cdp_attach_fallback: 'fail_closed',
      },
    });
    const sessionId = String((opened.session as { sessionId: string }).sessionId);
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, sessionId)?.browser?.tab).toMatchObject({
      ownership: 'plugin_owned',
      tabId: '9',
    });
    expect(computerBackedSession(controllerHome, 'repo-a', repoA, sessionId)?.browser?.tab).toMatchObject({
      ownership: 'plugin_owned',
      tabId: '9',
    });

    ownedExists = false;
    // Even an exact URL now exists in the unrelated user tab. URL equality
    // must not replace the lost physical session binding.
    userUrl = url;
    invalidateMacOsBrowserPageHandles();
    await expect(
      executeBrowserPluginAction({
        ...baseInput,
        requestId: 'stale-owned-read',
        actionId: 'get_text',
        args: { session_id: sessionId, selector: 'body' },
      }),
    ).rejects.toThrow('PLUGIN_BROWSER_SESSION_STATE_LOST');

    // A read-only action does not create a replacement in another Chrome
    // profile or mutate the user's open tab when the original tab vanished.
    expect(createCalls).toBe(1);
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, sessionId)?.browser?.tab).toMatchObject({
      ownership: 'plugin_owned',
      tabId: '9',
    });
    expect(computerBackedSession(controllerHome, 'repo-a', repoA, sessionId)?.browser?.tab).toMatchObject({
      ownership: 'plugin_owned',
      tabId: '9',
    });
  });

  test('native cold rebind reports and persists the live same-origin URL after external drift', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 1,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });

    const separator = String.fromCharCode(30);
    const originalUrl = 'https://example.com/native-drift';
    const driftedUrl = 'https://example.com/native-drift/changed';
    let currentUrl = originalUrl;
    let tabExists = false;
    const metadata = () =>
      ['false', currentUrl, 'Native Drift', '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(separator);

    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script, args = []) => {
        if (script.includes('set outputText to "false"')) {
          throw new AssistantPluginError('BROWSER_AUTOMATION_ACTION_UNSUPPORTED', 'list_tabs is unavailable.', {
            retryable: false,
          });
        }
        if (script.includes('make new tab at end of tabs of targetWindow')) {
          tabExists = true;
          currentUrl = args[0] ?? originalUrl;
          return `7${separator}9`;
        }
        if (script.includes('set targetTabId to "9"') && !tabExists) {
          throw new Error('Google Chrome got an error: Can’t get tab whose id = "9". Invalid index. (-1719)');
        }
        if (script.includes('close targetTab')) {
          tabExists = false;
          return '';
        }
        if (script.includes('execute targetTab javascript')) {
          const source = args[0] ?? '';
          // read_text carries no caller-supplied JavaScript: the native
          // provider constructs the bounded text extraction itself.
          const value = source.includes('document.readyState')
            ? 'complete'
            : !source || source.includes('textContent') || source.includes('innerText')
              ? 'Drifted Body'
              : { url: currentUrl, title: 'Native Drift' };
          return JSON.stringify({ ok: true, value, page: { url: currentUrl, title: 'Native Drift' } });
        }
        return metadata();
      },
    });

    const baseInput = {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      origin: { surface: 'mcp' as const, actor: 'test' },
    };
    const opened = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'native-drift-open',
      actionId: 'create_session',
      args: {
        url: originalUrl,
        browser_mode: 'attach_preferred',
        native_browser_candidates: ['chrome'],
        cdp_attach_fallback: 'fail_closed',
      },
    });
    const sessionId = String((opened.session as { sessionId: string }).sessionId);

    currentUrl = driftedUrl;
    invalidateMacOsBrowserPageHandles();
    const observed = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'native-drift-read',
      actionId: 'get_text',
      args: { session_id: sessionId, selector: 'body' },
    });
    expect(observed.url).toBe(driftedUrl);
    expect(observed.text).toBe('Drifted Body');
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, sessionId)?.url).toBe(driftedUrl);
    expect(computerBackedSession(controllerHome, 'repo-a', repoA, sessionId)?.url).toBe(driftedUrl);

    const closed = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'native-drift-close',
      actionId: 'close_session',
      args: { session_id: sessionId },
    });
    expect(closed).toMatchObject({ closed: true, resourceClosed: true });
  });

  test('successful exact native reattach publishes Browser health evidence', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });

    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    const separator = String.fromCharCode(30);
    const metadata = [
      'false',
      'https://example.com/native-health',
      'Native Health',
      '0',
      '0',
      '1200',
      '800',
      '7',
      '9',
      'false',
      'false',
    ].join(separator);
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async () => metadata,
    });

    const manifestContext = { controllerHome, repoId: 'repo-a', repoRoot: repoA, controllerScoped: false };
    const before = buildBrowserPluginManifest(1, undefined, repoA, manifestContext);
    expect(before.health.state).toBe('degraded');
    expect(before.health.ready).toBe(false);
    expect(before.health.warnings).toContain(
      'Native active-browser attach has not completed a live probe in this Runtime instance.',
    );

    await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);

    const after = buildBrowserPluginManifest(2, undefined, repoA, manifestContext);
    expect(after.health.state).toBe('ready');
    expect(after.health.ready).toBe(true);
    expect(after.health.probed).toBe(true);
    expect(after.health.details?.nativeAttachObservation).toMatchObject({
      ready: true,
      selectedProduct: 'chrome',
      attempts: [{ product: 'chrome', status: 'selected' }],
    });
  });

  test('CDP attach creates a dedicated Forge-owned page without adopting or replacing user tabs', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const url = 'https://example.com/cdp-owned-session';
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      profileMode: 'repo_local',
      cdpEndpoint: 'http://127.0.0.1:9222',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });

    function fakePage(initialUrl: string, initialTitle: string) {
      let currentUrl = initialUrl;
      let currentTitle = initialTitle;
      let windowName = '';
      let closed = false;
      return {
        url: () => currentUrl,
        title: async () => currentTitle,
        goto: async (nextUrl: string) => {
          const previousOrigin = new URL(currentUrl).origin;
          const nextOrigin = new URL(nextUrl).origin;
          if (previousOrigin !== nextOrigin) windowName = '';
          currentUrl = nextUrl;
          currentTitle = 'CDP Owned Session';
          return { status: () => 200 };
        },
        evaluate: async (expression: string | ((...args: unknown[]) => unknown), arg?: unknown) => {
          if (typeof expression === 'function') {
            windowName = String(arg ?? '');
            return undefined;
          }
          if (expression.includes('window.name')) return windowName;
          if (expression.includes('document.querySelector')) return 'CDP page body';
          if (expression.includes('document.readyState')) return 'complete';
          return '';
        },
        on: () => undefined,
        close: async () => {
          closed = true;
        },
        isClosed: () => closed,
      };
    }

    const userPage = fakePage(url, 'Existing User Tab');
    const ownedPage = fakePage('about:blank', 'New Tab');
    const pages: ReturnType<typeof fakePage>[] = [userPage];
    const context = {
      pages: () => pages.filter((page) => !page.isClosed()),
      newPage: async () => {
        pages.push(ownedPage);
        return ownedPage;
      },
      close: async () => undefined,
    };
    let disconnects = 0;
    let connectedEndpoint = '';
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      fetchJson: async () => ({
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        Browser: 'Chrome/157',
      }),
      loadPlaywright: () =>
        ({
          chromium: {
            launchPersistentContext: async () => {
              throw new Error('managed launch must not run');
            },
            connectOverCDP: async (endpoint: string) => {
              connectedEndpoint = endpoint;
              return {
                contexts: () => [context],
                newBrowserCDPSession: async () => ({ detach: async () => undefined }),
                disconnect: () => {
                  disconnects += 1;
                },
              };
            },
          },
        }) as never,
    });

    const baseInput = {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      origin: { surface: 'mcp' as const, actor: 'test' },
    };
    const opened = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'cdp-owned-create',
      actionId: 'create_session',
      args: { url },
    });
    const sessionId = String((opened.session as { sessionId: string }).sessionId);
    const ownerToken = browserSessionOwnerToken(sessionId);
    expect(connectedEndpoint).toBe('http://127.0.0.1:9222');
    expect(opened.session).toMatchObject({
      browser: { provider: 'playwright-cdp', tab: { ownership: 'plugin_owned', ownerToken, url } },
    });
    expect(pages).toHaveLength(2);
    expect(userPage.url()).toBe(url);
    expect(ownedPage.url()).toBe(url);
    expect(findBrowserSession(controllerHome, 'repo-a', repoA, sessionId)?.browser?.tab).toMatchObject({
      ownership: 'plugin_owned',
      ownerToken,
    });

    const resumed = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'cdp-owned-read',
      actionId: 'get_text',
      args: { session_id: sessionId, selector: 'body' },
    });
    expect(resumed.text).toBe('CDP page body');
    expect(pages).toHaveLength(2);
    expect(disconnects).toBe(2);

    // A cross-origin navigation clears window.name in Chromium. The same saved
    // session must restore its exact owner marker before the next action.
    const nextUrl = 'https://other.example.org/cdp-owned-session';
    const navigated = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'cdp-owned-cross-origin-navigation',
      actionId: 'navigate',
      args: { session_id: sessionId, url: nextUrl },
    });
    expect((navigated.session as { url: string }).url).toBe(nextUrl);
    expect(ownedPage.url()).toBe(nextUrl);
    expect(pages).toHaveLength(2);
    expect(disconnects).toBe(3);

    const resumedAfterNavigation = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'cdp-owned-cross-origin-read',
      actionId: 'get_text',
      args: { session_id: sessionId, selector: 'body' },
    });
    expect(resumedAfterNavigation.text).toBe('CDP page body');
    const savedAfterNavigation = findBrowserSession(controllerHome, 'repo-a', repoA, sessionId);
    expect(savedAfterNavigation?.url).toBe(nextUrl);
    expect(savedAfterNavigation?.browser?.tab).toMatchObject({ ownership: 'plugin_owned', ownerToken, url: nextUrl });
    expect(disconnects).toBe(4);

    // A missing owned page must not be replaced by the user's exact-URL tab.
    pages.splice(pages.indexOf(ownedPage), 1);
    await expect(
      executeBrowserPluginAction({
        ...baseInput,
        requestId: 'cdp-owned-stale-read',
        actionId: 'get_text',
        args: { session_id: sessionId, selector: 'body' },
      }),
    ).rejects.toThrow('PLUGIN_BROWSER_ATTACH_UNAVAILABLE');
    expect(context.pages()).toHaveLength(1);
    expect(userPage.url()).toBe(url);
    expect(disconnects).toBe(5);

    // Closing a CDP-attached session closes only the page carrying its exact owner marker.
    pages.push(ownedPage);
    const closed = await executeBrowserPluginAction({
      ...baseInput,
      requestId: 'cdp-owned-close',
      actionId: 'close_session',
      args: { session_id: sessionId },
    });
    expect(closed).toMatchObject({ closed: true, resourceClosed: true });
    expect(context.pages()).toHaveLength(1);
    expect(userPage.url()).toBe(url);
    expect(disconnects).toBe(6);
  });

  test('installs unpacked extension through browser-level CDP and verifies exact id/path before success', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      profileMode: 'repo_local',
      browserChannel: 'chrome',
      cdpEndpoint: 'http://127.0.0.1:9222',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    const canonicalExtensionPath = realpathSync(extensionPath);
    const methods: string[] = [];
    let disconnected = 0;
    let connectedEndpoint = '';
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      fetchJson: async () => ({
        webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
        Browser: 'Chrome/153',
      }),
      loadPlaywright: () => ({
        chromium: {
          launchPersistentContext: async () => {
            throw new Error('managed launch must not run');
          },
          connectOverCDP: async (endpoint: string) => {
            connectedEndpoint = endpoint;
            return {
              contexts: () => [],
              newBrowserCDPSession: async () => ({
                send: async (method: string, params?: Record<string, unknown>) => {
                  methods.push(method);
                  if (method === 'Extensions.loadUnpacked') {
                    expect(params).toEqual({ path: canonicalExtensionPath });
                    return { id: SUPERVISOR_EXTENSION_ID };
                  }
                  if (method === 'Extensions.getExtensions') {
                    return {
                      extensions: [
                        {
                          id: SUPERVISOR_EXTENSION_ID,
                          name: 'Forge extension fixture',
                          version: '1.0.0',
                          path: canonicalExtensionPath,
                          enabled: true,
                        },
                      ],
                    };
                  }
                  throw new Error('unexpected method ' + method);
                },
              }),
              disconnect: () => {
                disconnected += 1;
              },
            };
          },
        },
      }),
    });
    const result = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'extension-cdp-install',
      actionId: 'install_unpacked_extension',
      args: { extension_path: extensionPath },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(connectedEndpoint).toBe('http://127.0.0.1:9222');
    expect(methods).toEqual(['Extensions.loadUnpacked', 'Extensions.getExtensions']);
    expect(disconnected).toBe(1);
    expect(result).toMatchObject({
      provider: 'playwright-cdp',
      extension: { id: SUPERVISOR_EXTENSION_ID, path: canonicalExtensionPath, enabled: true },
      verified: true,
    });
  });

  test('managed extension install removes Playwright extension suppression and verifies the exact runtime target', async () => {
    const { controllerHome, repoA } = fixture();
    const releaseRoot = join(repoA, 'runtime-release');
    const packagedPlaywrightRoot = join(releaseRoot, 'package', 'node_modules', 'playwright');
    mkdirSync(packagedPlaywrightRoot, { recursive: true });
    writeFileSync(join(releaseRoot, 'package', 'package.json'), '{"name":"forge-runtime-package"}');
    writeFileSync(join(packagedPlaywrightRoot, 'package.json'), '{"name":"playwright","main":"index.js"}');
    writeFileSync(join(packagedPlaywrightRoot, 'index.js'), 'module.exports = { fromPackagedRuntime: true };');
    writeFileSync(join(repoA, 'package.json'), '{"name":"repository-without-playwright"}');
    const runtimeBundleUrl = pathToFileURL(join(releaseRoot, 'forge-runtime-bundle.js')).href;
    const dependencyAnchors = browserDependencyRequireAnchors(repoA, runtimeBundleUrl);
    expect(dependencyAnchors.slice(0, 2)).toEqual([
      join(releaseRoot, 'package', 'package.json'),
      join(repoA, 'package.json'),
    ]);
    expect(createRequire(dependencyAnchors[0]!)('playwright')).toEqual({ fromPackagedRuntime: true });
    expect(() => createRequire(dependencyAnchors[1]!).resolve('playwright')).toThrow();

    // A standalone release binary resolves modules through its pinned
    // FORGE_RELEASE_PATH, not its virtual import.meta.url or unrelated repo.
    writeFileSync(join(releaseRoot, 'manifest.json'), '{"schemaVersion":1}');
    const oldReleasePath = process.env.FORGE_RELEASE_PATH;
    const oldSourceRoot = process.env.FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT;
    try {
      process.env.FORGE_RELEASE_PATH = releaseRoot;
      delete process.env.FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT;
      const virtualBundleUrl = 'file:///virtual/bunfs/root/forge-runtime-bundle.js';
      const deployedAnchors = browserDependencyRequireAnchors(repoA, virtualBundleUrl);
      expect(deployedAnchors[0]).toBe(join(releaseRoot, 'package', 'package.json'));
      expect(createRequire(deployedAnchors[0]!)('playwright')).toEqual({ fromPackagedRuntime: true });
      // A nonexistent release cannot supply a dependency anchor.
      process.env.FORGE_RELEASE_PATH = join(repoA, 'missing-release');
      expect(browserDependencyRequireAnchors(repoA, virtualBundleUrl)).not.toContain(
        join(repoA, 'missing-release', 'package', 'package.json'),
      );
    } finally {
      if (oldReleasePath === undefined) delete process.env.FORGE_RELEASE_PATH;
      else process.env.FORGE_RELEASE_PATH = oldReleasePath;
      if (oldSourceRoot === undefined) delete process.env.FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT;
      else process.env.FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT = oldSourceRoot;
    }

    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'repo_local',
      browserChannel: 'chrome',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    const canonicalExtensionPath = realpathSync(extensionPath);
    const nativeHostPath = join(repoA, 'forge-native-host');
    writeFileSync(nativeHostPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(
      join(extensionPath, 'forge-native-messaging-host.json'),
      JSON.stringify({
        name: 'com.moretea.forge.fixture',
        description: 'fixture',
        path: nativeHostPath,
        type: 'stdio',
        allowed_origins: ['chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/'],
      }),
    );
    let launchOptions: Record<string, unknown> | undefined;
    let launchedProfileDir = '';
    const methods: string[] = [];
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      loadPlaywright: () => ({
        chromium: {
          launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
            launchedProfileDir = _dir;
            launchOptions = options;
            return {
              pages: () => [],
              newPage: async () => {
                throw new Error('page creation is not required');
              },
              close: async () => undefined,
              browser: () => ({
                contexts: () => [],
                newBrowserCDPSession: async () => ({
                  send: async (method: string) => {
                    methods.push(method);
                    if (method === 'Extensions.getExtensions') {
                      return {
                        extensions: [{ id: SUPERVISOR_EXTENSION_ID, path: canonicalExtensionPath, enabled: true }],
                      };
                    }
                    throw new Error(
                      'loadUnpacked must not run when the exact extension and runtime target are already present',
                    );
                  },
                }),
              }),
              serviceWorkers: () => [{ url: () => 'chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/background.js' }],
            };
          },
        },
      }),
    });
    const result = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'extension-managed-install',
      actionId: 'install_unpacked_extension',
      args: { extension_path: extensionPath },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(launchOptions?.channel).toBeUndefined();
    expect(launchOptions?.ignoreDefaultArgs).toEqual(['--disable-extensions']);
    expect(launchOptions?.args).toEqual(['--enable-unsafe-extension-debugging']);
    expect(methods).toEqual(['Extensions.getExtensions']);
    const projectedHost = JSON.parse(
      readFileSync(join(launchedProfileDir, 'NativeMessagingHosts', 'com.moretea.forge.fixture.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(projectedHost).toMatchObject({
      name: 'com.moretea.forge.fixture',
      path: realpathSync(nativeHostPath),
      type: 'stdio',
      allowed_origins: ['chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/'],
    });
    expect(result).toMatchObject({
      provider: 'playwright-persistent-context',
      extension: { id: SUPERVISOR_EXTENSION_ID, path: canonicalExtensionPath, enabled: true },
      verified: true,
    });
  });

  test('managed extension install uses launched browser-level CDP when command-line side-load has no runtime target', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    const canonicalExtensionPath = realpathSync(extensionPath);
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'repo_local',
      browserChannel: 'chrome',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    const methods: string[] = [];
    let detached = 0;
    let runtimeTargetVisible = false;
    let launchOptions: Record<string, unknown> | undefined;
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      loadPlaywright: () => ({
        chromium: {
          launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
            launchOptions = options;
            return {
              pages: () => [],
              newPage: async () => {
                throw new Error('page creation is not required');
              },
              close: async () => undefined,
              browser: () => ({
                contexts: () => [],
                newBrowserCDPSession: async () => ({
                  send: async (method: string, params?: Record<string, unknown>) => {
                    methods.push(method);
                    if (method === 'Extensions.loadUnpacked') {
                      expect(params).toEqual({ path: canonicalExtensionPath });
                      runtimeTargetVisible = true;
                      return { id: SUPERVISOR_EXTENSION_ID };
                    }
                    if (method === 'Extensions.getExtensions') {
                      return {
                        extensions: [
                          {
                            id: SUPERVISOR_EXTENSION_ID,
                            name: 'Forge extension fixture',
                            version: '1.0.0',
                            path: canonicalExtensionPath,
                            enabled: true,
                          },
                        ],
                      };
                    }
                    throw new Error('unexpected method ' + method);
                  },
                  detach: async () => {
                    detached += 1;
                  },
                }),
              }),
              serviceWorkers: () =>
                runtimeTargetVisible
                  ? [{ url: () => 'chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/background.js' }]
                  : [],
            };
          },
        },
      }),
    });
    const result = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'extension-managed-cdp-install',
      actionId: 'install_unpacked_extension',
      args: { extension_path: extensionPath },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(methods).toEqual(['Extensions.getExtensions', 'Extensions.loadUnpacked', 'Extensions.getExtensions']);
    expect(detached).toBe(1);
    expect(launchOptions?.args).toEqual(['--enable-unsafe-extension-debugging']);
    expect(result).toMatchObject({
      provider: 'playwright-persistent-context',
      extension: {
        id: SUPERVISOR_EXTENSION_ID,
        path: canonicalExtensionPath,
        enabled: true,
        runtimeTarget: 'chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/background.js',
      },
      verified: true,
    });
  });

  test('managed extension install rejects a browser-returned id that differs from the stable manifest id', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'repo_local',
      browserChannel: 'chrome',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    let detached = 0;
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      loadPlaywright: () => ({
        chromium: {
          launchPersistentContext: async () => ({
            pages: () => [],
            newPage: async () => {
              throw new Error('page creation is not required');
            },
            close: async () => undefined,
            browser: () => ({
              contexts: () => [],
              newBrowserCDPSession: async () => ({
                send: async (method: string) => {
                  if (method === 'Extensions.getExtensions') return { extensions: [] };
                  if (method === 'Extensions.loadUnpacked') return { id: 'a'.repeat(32) };
                  throw new Error('unexpected method ' + method);
                },
                detach: async () => {
                  detached += 1;
                },
              }),
            }),
            serviceWorkers: () => [],
          }),
        },
      }),
    });
    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        requestId: 'extension-managed-cdp-id-mismatch',
        actionId: 'install_unpacked_extension',
        args: { extension_path: extensionPath },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED', retryable: false });
    expect(detached).toBe(1);
  });

  test('custom Vivaldi extension install uses a fresh TCP CDP port and leaves the verified browser running', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    const canonicalExtensionPath = realpathSync(extensionPath);
    const userDataDir = join(repoA, 'Application Support', 'Vivaldi');
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    writeFileSync(join(userDataDir, 'Local State'), '{}');
    writeFileSync(join(userDataDir, 'Default', 'Preferences'), '{}');
    writeFileSync(join(userDataDir, 'DevToolsActivePort'), '49399\n/devtools/browser/stale\n');
    symlinkSync('test-host-3131', join(userDataDir, 'SingletonLock'));
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 3,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'custom',
      profileDir: userDataDir,
      profileDirectory: 'Default',
      executablePath: '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    const launched: Array<{ executable: string; args: string[] }> = [];
    const signalled: Array<[number, NodeJS.Signals]> = [];
    const methods: string[] = [];
    let detached = 0;
    let runtimeTargetVisible = false;
    const nativeCdpSession = {
      send: async (method: string, params?: Record<string, unknown>) => {
        methods.push(method);
        if (method === 'Extensions.getExtensions') {
          return {
            extensions: runtimeTargetVisible
              ? [{ id: SUPERVISOR_EXTENSION_ID, path: canonicalExtensionPath, enabled: true }]
              : [],
          };
        }
        if (method === 'Extensions.loadUnpacked') {
          expect(params).toEqual({ path: canonicalExtensionPath });
          runtimeTargetVisible = true;
          return { id: SUPERVISOR_EXTENSION_ID };
        }
        if (method === 'Target.getTargets') {
          return {
            targetInfos: runtimeTargetVisible
              ? [{ url: 'chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/background.js' }]
              : [],
          };
        }
        throw new Error('unexpected method ' + method);
      },
      detach: async () => {
        detached += 1;
      },
    };
    let existingOwnerAlive = true;
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => false,
      listProcesses: () =>
        existingOwnerAlive
          ? [{ pid: 3131, command: `/Applications/Vivaldi.app/Contents/MacOS/Vivaldi --user-data-dir=${userDataDir}` }]
          : [],
      allocateLoopbackPort: async () => 9345,
      fetchJson: async (url) => {
        expect(url).toBe('http://127.0.0.1:9345/json/version');
        return { Browser: 'Vivaldi/test', webSocketDebuggerUrl: 'ws://127.0.0.1:9345/devtools/browser/test' };
      },
      connectBrowserCdp: async (endpoint) => {
        expect(endpoint).toBe('ws://127.0.0.1:9345/devtools/browser/test');
        return nativeCdpSession;
      },
      launchProcess: (executable, args) => {
        launched.push({ executable, args });
        return { pid: 4242 };
      },
      signalProcess: (pid, signal) => {
        signalled.push([pid, signal]);
        if (pid === 3131) existingOwnerAlive = false;
        return true;
      },
      loadPlaywright: () => {
        throw new Error('custom Vivaldi extension install must not load Playwright');
      },
    });
    const result = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'vivaldi-custom-cdp-port-install',
      actionId: 'install_unpacked_extension',
      args: { extension_path: extensionPath, timeout_ms: 5_000 },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(launched).toHaveLength(1);
    expect(launched[0]?.executable).toBe('/Applications/Vivaldi.app/Contents/MacOS/Vivaldi');
    expect(launched[0]?.args).toContain('--remote-debugging-port=9345');
    expect(launched[0]?.args).not.toContain('--remote-debugging-port=0');
    expect(launched[0]?.args).toContain('--remote-debugging-address=127.0.0.1');
    expect(launched[0]?.args).toContain('--enable-unsafe-extension-debugging');
    expect(launched[0]?.args).toContain('--profile-directory=Default');
    expect(launched[0]?.args.some((arg) => arg === '--remote-debugging-pipe')).toBe(false);
    expect(methods).toEqual([
      'Extensions.getExtensions',
      'Target.getTargets',
      'Extensions.loadUnpacked',
      'Extensions.getExtensions',
      'Target.getTargets',
    ]);
    expect(detached).toBe(1);
    expect(signalled).toEqual([[3131, 'SIGTERM']]);
    expect(result).toMatchObject({
      provider: 'native-cdp-vivaldi-custom',
      endpoint: 'http://127.0.0.1:9345',
      verified: true,
      extension: {
        id: SUPERVISOR_EXTENSION_ID,
        path: canonicalExtensionPath,
        enabled: true,
        runtimeTarget: 'chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/background.js',
      },
    });
  });

  test('custom Vivaldi extension install never terminates an ambiguous different-profile owner', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    const userDataDir = join(repoA, 'vivaldi-user-data-ambiguous-owner');
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    writeFileSync(join(userDataDir, 'Local State'), '{}');
    writeFileSync(join(userDataDir, 'Default', 'Preferences'), '{}');
    symlinkSync('test-host-6262', join(userDataDir, 'SingletonLock'));
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 3,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'custom',
      profileDir: userDataDir,
      profileDirectory: 'Default',
      executablePath: '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    const signalled: Array<[number, NodeJS.Signals]> = [];
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => false,
      listProcesses: () => [
        {
          pid: 6262,
          command: '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi --user-data-dir=/tmp/different-vivaldi-profile',
        },
      ],
      allocateLoopbackPort: async () => 9346,
      fetchJson: async () => {
        throw new Error('not ready');
      },
      launchProcess: () => ({ pid: 7272 }),
      signalProcess: (pid, signal) => {
        signalled.push([pid, signal]);
        return true;
      },
      connectBrowserCdp: async () => {
        throw new Error('must not attach without a reachable endpoint');
      },
      loadPlaywright: () => {
        throw new Error('custom Vivaldi extension install must not load Playwright');
      },
    });
    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        requestId: 'vivaldi-custom-ambiguous-owner',
        actionId: 'install_unpacked_extension',
        args: { extension_path: extensionPath, timeout_ms: 25 },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE' });
    expect(signalled).toEqual([[7272, 'SIGTERM']]);
  });

  test('custom Vivaldi extension install terminates only its spawned process when TCP CDP attach fails', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    const userDataDir = join(repoA, 'vivaldi-user-data-failure');
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    writeFileSync(join(userDataDir, 'Local State'), '{}');
    writeFileSync(join(userDataDir, 'Default', 'Preferences'), '{}');
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 3,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'custom',
      profileDir: userDataDir,
      profileDirectory: 'Default',
      executablePath: '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    const signalled: Array<[number, NodeJS.Signals]> = [];
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => false,
      allocateLoopbackPort: async () => 9456,
      fetchJson: async (url) => {
        expect(url).toBe('http://127.0.0.1:9456/json/version');
        return { Browser: 'Vivaldi/test', webSocketDebuggerUrl: 'ws://127.0.0.1:9456/devtools/browser/test' };
      },
      connectBrowserCdp: async () => {
        throw new Error('attach failed');
      },
      launchProcess: () => ({ pid: 5252 }),
      signalProcess: (pid, signal) => {
        signalled.push([pid, signal]);
        return true;
      },
      loadPlaywright: () => {
        throw new Error('custom Vivaldi extension install must not load Playwright');
      },
    });
    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        requestId: 'vivaldi-custom-cdp-port-install-failure',
        actionId: 'install_unpacked_extension',
        args: { extension_path: extensionPath, timeout_ms: 5_000 },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toThrow('attach failed');
    expect(signalled).toEqual([[5252, 'SIGTERM']]);
  });

  test('managed extension install preserves existing extensions in a custom user profile', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    const canonicalExtensionPath = realpathSync(extensionPath);
    const userDataDir = join(repoA, 'chrome-user-data-extension-preservation');
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    writeFileSync(join(userDataDir, 'Local State'), '{}');
    writeFileSync(join(userDataDir, 'Default', 'Preferences'), '{}');
    const configured = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'extension-custom-profile-configure',
      actionId: 'configure',
      args: {
        enabled: true,
        browser_mode: 'managed_persistent',
        profile_mode: 'custom',
        profile_dir: userDataDir,
        profile_directory: 'Default',
        browser_executable_path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        clear_browser_channel: true,
        cdp_attach_fallback: 'fail_closed',
        native_attach_mode: 'disabled',
      },
      origin: { surface: 'mcp', actor: 'test' },
    });
    const configuredBrowser = configured.config as Record<string, unknown>;
    expect(configuredBrowser).toMatchObject({
      profileMode: 'custom',
      profileDir: userDataDir,
      profileDirectory: 'Default',
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    expect(configuredBrowser.browserChannel).toBeUndefined();
    const nativeHostPath = join(repoA, 'forge-native-host');
    writeFileSync(nativeHostPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(
      join(extensionPath, 'forge-native-messaging-host.json'),
      JSON.stringify({
        name: 'com.moretea.forge.fixture',
        description: 'fixture',
        path: nativeHostPath,
        type: 'stdio',
        allowed_origins: ['chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/'],
      }),
    );
    let launchOptions: Record<string, unknown> | undefined;
    let launchedProfileDir = '';
    const methods: string[] = [];
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      loadPlaywright: () => ({
        chromium: {
          launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
            launchedProfileDir = _dir;
            launchOptions = options;
            return {
              pages: () => [],
              newPage: async () => {
                throw new Error('page creation is not required');
              },
              close: async () => undefined,
              browser: () => ({
                contexts: () => [],
                newBrowserCDPSession: async () => ({
                  send: async (method: string) => {
                    methods.push(method);
                    if (method === 'Extensions.getExtensions') {
                      return {
                        extensions: [{ id: SUPERVISOR_EXTENSION_ID, path: canonicalExtensionPath, enabled: true }],
                      };
                    }
                    throw new Error(
                      'loadUnpacked must not run when the exact extension and runtime target are already present',
                    );
                  },
                }),
              }),
              serviceWorkers: () => [{ url: () => 'chrome-extension://' + SUPERVISOR_EXTENSION_ID + '/background.js' }],
            };
          },
        },
      }),
    });
    const result = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'extension-custom-profile-install',
      actionId: 'install_unpacked_extension',
      args: { extension_path: extensionPath },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(methods).toEqual(['Extensions.getExtensions']);
    expect(launchedProfileDir).toBe(userDataDir);
    expect(launchOptions?.ignoreDefaultArgs).toEqual([
      '--disable-extensions',
      '--disable-component-extensions-with-background-pages',
      '--disable-default-apps',
      '--disable-sync',
      '--use-mock-keychain',
      '--password-store=basic',
    ]);
    expect(launchOptions?.args).toEqual(['--profile-directory=Default', '--enable-unsafe-extension-debugging']);
    expect(
      ((launchOptions?.args ?? []) as string[]).some((arg) => arg.startsWith('--disable-extensions-except=')),
    ).toBe(false);
    expect(((launchOptions?.args ?? []) as string[]).some((arg) => arg.startsWith('--load-extension='))).toBe(false);
    expect(result).toMatchObject({
      provider: 'playwright-persistent-context',
      extension: { id: SUPERVISOR_EXTENSION_ID, path: canonicalExtensionPath, enabled: true },
      verified: true,
    });
  });

  test('ordinary managed browsing preserves real browser profile semantics for a custom user profile', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const userDataDir = join(repoA, 'chrome-user-data');
    mkdirSync(join(userDataDir, 'Default'), { recursive: true });
    writeFileSync(join(userDataDir, 'Local State'), '{}');
    writeFileSync(join(userDataDir, 'Default', 'Preferences'), '{}');
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 3,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'custom',
      profileDir: userDataDir,
      profileDirectory: 'Default',
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    let launchOptions: Record<string, unknown> | undefined;
    let screenshotCalls = 0;
    let providerAttaches = 0;
    const appliedSteps: string[] = [];
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      loadPlaywright: () => ({
        chromium: {
          launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
            launchOptions = options;
            providerAttaches += 1;
            const page = {
              url: () => 'https://example.com/',
              title: async () => 'Example',
              goto: async () => undefined,
              evaluate: async <T>() => undefined as T,
              screenshot: async () => {
                screenshotCalls += 1;
                return Buffer.from('fixture screenshot');
              },
              click: async (selector: string) => {
                appliedSteps.push('click:' + selector);
                if (selector === '#unknown-result') throw new Error('unverified click result');
              },
              fill: async (selector: string, text: string) => {
                appliedSteps.push('fill:' + selector + ':' + text);
              },
              press: async (selector: string, key: string) => {
                appliedSteps.push('press:' + selector + ':' + key);
              },
              waitForSelector: async (selector: string) => {
                appliedSteps.push('wait:' + selector);
              },
              bringToFront: async () => undefined,
              close: async () => undefined,
            };
            return { pages: () => [page], newPage: async () => page, close: async () => undefined };
          },
        },
      }),
    });
    await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'ordinary-custom-profile-managed',
      actionId: 'create_session',
      args: { session_id: 'ordinary-custom-profile-managed', url: 'https://example.com/' },
      origin: { surface: 'mcp', actor: 'test' },
    });
    const normal = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'ordinary-custom-profile-fill',
      actionId: 'fill',
      args: { session_id: 'ordinary-custom-profile-managed', selector: '#message', text: 'normal' },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(normal.evidenceMode).toBe('summary');
    expect(normal).not.toHaveProperty('screenshot');
    expect(screenshotCalls).toBe(0);

    const withCapture = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'ordinary-custom-profile-fill-capture',
      actionId: 'fill',
      args: {
        session_id: 'ordinary-custom-profile-managed',
        selector: '#message',
        text: 'capture',
        capture_after_action: true,
      },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(withCapture.evidenceMode).toBe('screenshot');
    expect(withCapture).toHaveProperty('screenshot');
    expect(screenshotCalls).toBe(1);

    const beforeBatch = providerAttaches;
    const completed = await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'ordinary-custom-profile-batch',
      actionId: 'run_steps',
      args: {
        session_id: 'ordinary-custom-profile-managed',
        steps: [
          { action: 'fill', selector: '#email', text: 'batch@example.com' },
          { action: 'click', selector: '#next' },
          { action: 'wait_for_selector', selector: '#ready', state: 'visible' },
          { action: 'press', selector: '#search', key: 'Enter' },
        ],
      },
      origin: { surface: 'mcp', actor: 'test' },
    });
    // A warm page handle may already be retained; batching must not attach once per step.
    expect(providerAttaches - beforeBatch).toBeLessThanOrEqual(1);
    expect(completed).toMatchObject({ evidenceMode: 'summary', action: { actionId: 'run_steps', completedSteps: 4 } });
    expect((completed.action as { steps: unknown[] }).steps).toHaveLength(4);
    expect(appliedSteps.slice(-4)).toEqual([
      'fill:#email:batch@example.com',
      'click:#next',
      'wait:#ready',
      'press:#search:Enter',
    ]);
    expect(screenshotCalls).toBe(1);

    const beforeInvalid = providerAttaches;
    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        requestId: 'ordinary-custom-profile-batch-invalid',
        actionId: 'run_steps',
        args: {
          session_id: 'ordinary-custom-profile-managed',
          steps: [
            { action: 'click', selector: '#next' },
            { action: 'trusted_input', selector: '#unsafe' },
          ],
        },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_ACTION_ARGUMENT_INVALID' });
    expect(providerAttaches).toBe(beforeInvalid);

    const beforeFailure = appliedSteps.length;
    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        requestId: 'ordinary-custom-profile-batch-unknown',
        actionId: 'run_steps',
        args: {
          session_id: 'ordinary-custom-profile-managed',
          steps: [
            { action: 'fill', selector: '#first', text: 'saved' },
            { action: 'click', selector: '#unknown-result' },
            { action: 'fill', selector: '#never', text: 'not-applied' },
          ],
        },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toMatchObject({
      code: 'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
      retryable: false,
      effectOutcome: 'outcome_unknown',
      details: { completedSteps: 1, failedIndex: 1 },
    });
    expect(appliedSteps.slice(beforeFailure)).toEqual(['fill:#first:saved', 'click:#unknown-result']);

    expect(launchOptions?.ignoreDefaultArgs).toEqual([
      '--disable-extensions',
      '--disable-component-extensions-with-background-pages',
      '--disable-default-apps',
      '--disable-sync',
      '--use-mock-keychain',
      '--password-store=basic',
    ]);
    expect(launchOptions?.args).toEqual(['--profile-directory=Default']);
    expect(((launchOptions?.args ?? []) as string[]).includes('--enable-unsafe-extension-debugging')).toBe(false);
  });

  test('rejects managed native messaging declarations whose allowed origin does not match the stable extension id', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    const nativeHostPath = join(repoA, 'forge-native-host');
    writeFileSync(nativeHostPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(
      join(extensionPath, 'forge-native-messaging-host.json'),
      JSON.stringify({
        name: 'com.moretea.forge.fixture',
        path: nativeHostPath,
        type: 'stdio',
        allowed_origins: ['chrome-extension://' + 'a'.repeat(32) + '/'],
      }),
    );
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'repo_local',
      browserChannel: 'chrome',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    let launched = false;
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      loadPlaywright: () => ({
        chromium: {
          launchPersistentContext: async () => {
            launched = true;
            throw new Error('must not launch');
          },
        },
      }),
    });
    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        requestId: 'extension-native-origin-mismatch',
        actionId: 'install_unpacked_extension',
        args: { extension_path: extensionPath },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toThrow(/exact stable extension origin/);
    expect(launched).toBe(false);
  });

  test('ordinary managed browsing still honors configured branded channel when no extension is requested', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'repo_local',
      browserChannel: 'chrome',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'disabled',
    });
    let launchOptions: Record<string, unknown> | undefined;
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => true,
      loadPlaywright: () => ({
        chromium: {
          launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
            launchOptions = options;
            const page = {
              url: () => 'https://example.com/',
              title: async () => 'Example',
              goto: async () => undefined,
              evaluate: async <T>() => undefined as T,
              screenshot: async () => Buffer.from(''),
              click: async () => undefined,
              fill: async () => undefined,
              press: async () => undefined,
              waitForSelector: async () => undefined,
              bringToFront: async () => undefined,
              close: async () => undefined,
            };
            return { pages: () => [page], newPage: async () => page, close: async () => undefined };
          },
        },
      }),
    });
    await executeBrowserPluginAction({
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      pluginId: 'browser',
      requestId: 'ordinary-managed-channel',
      actionId: 'create_session',
      args: { session_id: 'ordinary-managed-channel', url: 'https://example.com/' },
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect(launchOptions?.channel).toBe('chrome');
    expect(launchOptions?.ignoreDefaultArgs).toBeUndefined();
  });

  test('attach-preferred extension install without CDP fails closed before native browser mutation', async () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    const extensionPath = extensionFixture(repoA);
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'attach_preferred',
      profileMode: 'repo_local',
      browserChannel: 'chrome',
      cdpAttachFallback: 'fail_closed',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['chrome'],
    });
    setBrowserPluginRuntimeHooksForTest({ moduleAvailable: () => false });
    await expect(
      executeBrowserPluginAction({
        controllerHome,
        repoId: 'repo-a',
        repoRoot: repoA,
        pluginId: 'browser',
        requestId: 'extension-native-fail-closed',
        actionId: 'install_unpacked_extension',
        args: { extension_path: extensionPath },
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE' });
  });

  test('handoff host resolver refuses an immutable release missing the sidecar before any browser mutation (#212)', () => {
    const root = fixture().repoA;
    const entry = join(root, 'release', 'runtime.js');
    const runtime = join(root, 'release', 'bun');
    const source = pathToFileURL(join(root, 'release', 'isolated-adapter.js')).href;
    expect(() => resolveBrowserHandoffHostPath(runtime, entry, source)).toThrow('PLUGIN_BROWSER_HANDOFF_HOST_MISSING');
    expect(browserHandoffHostAvailable(runtime, entry, source)).toBe(false);
    const present = join(root, 'release', 'browser-handoff-host.js');
    mkdirSync(join(root, 'release'), { recursive: true });
    writeFileSync(present, 'host fixture');
    expect(resolveBrowserHandoffHostPath(runtime, entry, source)).toBe(present);
    expect(browserHandoffHostAvailable(runtime, entry, source)).toBe(true);
  });

  test('browser defaults fail closed and declares foreground effects per action', () => {
    const { repoA } = fixture();
    const manifest = buildBrowserPluginManifest(1, undefined, repoA);
    expect(manifest.health.details?.cdpAttachFallback).toBe('fail_closed');
    expect(manifest.actions.find((action) => action.actionId === 'list_sessions')?.foregroundEffect).toBe('none');
    expect(manifest.actions.find((action) => action.actionId === 'open_page')?.foregroundEffect).toBe('possible');
    expect(manifest.actions.find((action) => action.actionId === 'activate_page')?.foregroundEffect).toBe('required');
    expect(manifest.health.details?.handoffHostReady).toBe(browserHandoffHostAvailable());
    expect(manifest.health.details?.humanHandoffSupported).toBe(browserHandoffHostAvailable());
    expect(manifest.actions.find((action) => action.actionId === 'request_human_handoff')?.foregroundEffect).toBe(
      'required',
    );
    for (const action of manifest.actions) {
      expect(action.resourceClaims.some((claim) => claim.resource === 'repo-state')).toBe(false);
    }
    expect(manifest.actions.find((action) => action.actionId === 'open_page')?.resourceClaims).toEqual([
      { resource: 'remote', mode: 'exclusive' },
    ]);
    expect(manifest.actions.find((action) => action.actionId === 'request_human_handoff')?.resourceClaims).toEqual([
      { resource: 'remote', mode: 'exclusive' },
      { resource: 'provider-state', mode: 'write' },
    ]);
  });

  test('legacy ChatGPT profile state cannot become general Browser authority, while schema-v2 explicit Browser config remains authoritative', () => {
    const { controllerHome, repoA } = fixture();
    mkdirSync(join(repoA, '.forge'), { recursive: true });
    writeFileSync(
      join(repoA, '.forge', 'chatgpt-browser.local.json'),
      JSON.stringify({
        version: 1,
        product: 'chatgpt',
        profileDir: '/tmp/forge-live-chrome',
        profileDirectory: 'Profile 1',
        browserChannel: 'chromium',
        chatgptUrl: 'https://chatgpt.com/',
        updatedAt: '2026-08-24T00:00:00.000Z',
      }),
    );

    const migrated = buildBrowserPluginManifest(1, undefined, repoA, {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      controllerScoped: false,
    });
    expect(migrated.health.details?.browserMode).toBe('attach_preferred');
    expect(migrated.health.details?.profileMode).toBe('repo_local');
    expect(migrated.health.details?.profileDir).toBeUndefined();
    expect(migrated.health.details?.profileDirectory).toBeUndefined();
    expect(migrated.health.details?.browserChannel).toBe('chrome');
    expect(migrated.health.details?.cdpAttachFallback).toBe('fail_closed');
    expect(migrated.health.details?.nativeBrowserCandidates).toEqual(['chrome', 'vivaldi']);
    expect(migrated.authority.sourceOfTruth).toContain('controller-home:sqlite/computer_interaction_target');
    expect(migrated.authority.sourceOfTruth).not.toContain('controller-home:sqlite/browser_session');
    expect(migrated.health.details?.sessionCountSemantics).toBe('controller_authority_unavailable');

    mkdirSync(join(repoA, '.forge', 'plugins'), { recursive: true });
    writeControllerPluginConfig(controllerHome, 'browser', {
      schemaVersion: 2,
      enabled: true,
      provider: 'playwright',
      browserMode: 'managed_persistent',
      profileMode: 'custom',
      profileDir: '/tmp/explicit-browser-profile',
      profileDirectory: 'Profile 2',
      browserChannel: 'chromium',
      cdpAttachFallback: 'managed_persistent',
      nativeAttachMode: 'auto',
      nativeBrowserCandidates: ['vivaldi'],
    });
    const explicit = buildBrowserPluginManifest(1, undefined, repoA, {
      controllerHome,
      repoId: 'repo-a',
      repoRoot: repoA,
      controllerScoped: false,
    });
    expect(explicit.health.details?.browserMode).toBe('managed_persistent');
    expect(explicit.health.details?.profileMode).toBe('custom');
    expect(explicit.health.details?.profileDir).toBe('/tmp/explicit-browser-profile');
    expect(explicit.health.details?.profileDirectory).toBe('Profile 2');
    expect(explicit.health.details?.browserChannel).toBe('chromium');
    expect(explicit.health.details?.cdpAttachFallback).toBe('managed_persistent');
    expect(explicit.health.details?.nativeBrowserCandidates).toEqual(['vivaldi']);
  });
});

test('Computer reuses exact-target actions for ChatGPT Project bootstrap and keeps observe conversation-only', () => {
  const manifest = computerPluginAdapter.buildManifest(0);
  const action = (id: string) => manifest.actions.find((entry) => entry.actionId === id)!;
  expect(action('chatgpt_target_find_marker')).toMatchObject({
    readOnly: true,
    risk: 'readonly',
    confirmation: 'none',
  });
  expect(action('chatgpt_target_ensure').argumentsSchema.oneOf).toHaveLength(2);
  expect(action('chatgpt_target_observe').argumentsSchema).toMatchObject({ required: ['canonical_url'] });
  expect(action('chatgpt_target_refresh').argumentsSchema).toMatchObject({ required: ['canonical_url'] });
  expect(action('chatgpt_target_promote')).toMatchObject({
    readOnly: false,
    risk: 'workspace_write',
    confirmation: 'none',
    idempotent: true,
  });
  expect(action('chatgpt_target_promote').argumentsSchema).toMatchObject({
    required: ['canonical_url', 'bootstrap_key'],
  });
  expect(action('chatgpt_target_cleanup')).toMatchObject({
    readOnly: false,
    risk: 'workspace_write',
    confirmation: 'none',
    idempotent: true,
  });
  expect(action('chatgpt_target_cleanup').argumentsSchema).toMatchObject({
    required: ['active_resource_keys'],
  });
  for (const id of ['chatgpt_target_prepare', 'chatgpt_target_dispatch']) {
    expect(action(id).argumentsSchema).toMatchObject({ required: ['prompt'] });
    expect(action(id).argumentsSchema.oneOf).toHaveLength(2);
  }
});

test('Computer exposes native session reclamation through the existing Browser owner', () => {
  const manifest = computerPluginAdapter.buildManifest(0);
  expect(manifest.actions.some((action) => action.actionId === 'reconcile_sessions')).toBe(true);
  expect(manifest.capabilities.some((capability) => capability.actions.includes('reconcile_sessions'))).toBe(true);
  expect(manifest.actions.some((action) => action.actionId === 'clear_session')).toBe(false);
});

test('Computer ChatGPT targets keep read, binding, and remote effects on their canonical execution paths', () => {
  const manifest = computerPluginAdapter.buildManifest(0);
  const action = (actionId: string) => {
    const found = manifest.actions.find((entry) => entry.actionId === actionId);
    expect(found).toBeDefined();
    return found!;
  };

  const inventory = action('chatgpt_target_inventory');
  expect(inventory.readOnly).toBe(true);
  expect(inventory.risk).toBe('readonly');
  expect(inventory.executionMode).not.toBe('direct_non_persistent');
  expect(inventory.resourceClaims).toEqual([]);

  const observe = action('chatgpt_target_observe');
  expect(observe.readOnly).toBe(false);
  expect(observe.risk).toBe('workspace_write');
  expect(observe.confirmation).toBe('none');
  expect(observe.idempotent).toBe(true);
  expect(observe.executionMode).not.toBe('direct_non_persistent');
  expect(observe.resourceClaims).toEqual([
    { resource: 'provider-state', mode: 'write' },
    { resource: 'remote', mode: 'read' },
  ]);

  const refresh = action('chatgpt_target_refresh');
  expect(refresh.readOnly).toBe(false);
  expect(refresh.risk).toBe('workspace_write');
  expect(refresh.confirmation).toBe('none');
  expect(refresh.idempotent).toBe(true);
  expect(refresh.executionMode).not.toBe('direct_non_persistent');
  expect(refresh.resourceClaims).toEqual([
    { resource: 'provider-state', mode: 'write' },
    { resource: 'remote', mode: 'write' },
  ]);

  for (const actionId of ['chatgpt_target_prepare', 'chatgpt_target_dispatch']) {
    const remote = action(actionId);
    expect(remote.readOnly).toBe(false);
    expect(remote.risk).toBe('remote_write');
    expect(remote.confirmation).toBe('authorization');
    expect(remote.executionMode).not.toBe('direct_non_persistent');
    expect(remote.resourceClaims).toEqual([
      { resource: 'provider-state', mode: 'write' },
      { resource: 'remote', mode: 'write' },
    ]);
  }
});

test('Computer refuses a seventeenth owned native tab before provider creation', async () => {
  const { controllerHome, repoA } = fixture();
  writeControllerPluginConfig(controllerHome, 'browser', {
    schemaVersion: 1,
    enabled: true,
    provider: 'playwright',
    browserMode: 'attach_preferred',
    cdpAttachFallback: 'fail_closed',
    nativeAttachMode: 'auto',
  });
  const legacyRoot = join(repoA, '.forge', 'browser', 'sessions');
  mkdirSync(legacyRoot, { recursive: true });
  for (let i = 0; i < 16; i++) {
    writeFileSync(
      join(legacyRoot, `owned-${i}.json`),
      JSON.stringify(
        session(`owned-${i}`, '2026-11-13T00:00:00Z', {
          native: true,
          ownership: 'plugin_owned',
          tabId: String(i),
        }),
      ),
    );
  }
  await expect(
    computerPluginAdapter.executeAction({
      controllerHome,
      repoRoot: repoA,
      repoId: 'repo-a',
      pluginId: 'computer',
      actionId: 'create_session',
      requestId: 'capacity-seventeenth',
      args: { url: 'https://example.com/new' },
      origin: { surface: 'mcp', actor: 'test' },
    }),
  ).rejects.toThrow('capacity reached');
});
