import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runtimeComputerInteractionTargetAuthority } from '../../src/runtime/root/computer-target-composition';
import { AssistantPluginError } from '../../src/runtime/plugins/errors';
import {
  ensureMacOsChatgptModelLock,
  MacOsChatgptConversationTargetPort,
  SUPERVISOR_PROMPT_MARKER_SOURCE,
} from '../../src/runtime/plugins/browser-chatgpt-target';

type BrowserProduct = 'chrome' | 'vivaldi';

interface TestPage {
  evaluate<T>(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): Promise<T>;
  foregroundState(): Promise<{ frontmost: boolean; active: boolean }>;
  bringToFront(): Promise<void>;
  tabRef(): { browserProduct: BrowserProduct; windowId: string; tabId: string };
}

type TestablePort = {
  create(url: string, preferredProduct?: BrowserProduct, preferredWindowId?: string): Promise<TestPage>;
  reattach(ref: { browserProduct: BrowserProduct; windowId: string; tabId: string }): Promise<TestPage>;
  listTabs(): Promise<{ entries: unknown[]; unavailableProviders: string[] }>;
};

function freshRootPage(tabId: string, sanitizeStatus: string): TestPage {
  return {
    evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
      const source = String(expression);
      if (source.includes('window.name =')) return 'owner-marked' as T;
      if (source.includes('pickerCount: pickers.length')) {
        return {
          pickerCount: 1,
          pickerExpanded: false,
          pickerLabel: 'GPT-5.6 Sol High',
          menuCount: 0,
          modelOptionCount: 0,
          modelSelected: false,
          highOptionCount: 0,
          highSelected: false,
        } as T;
      }
      if (source.includes('foreign_supervisor_draft_cleared')) {
        return { status: sanitizeStatus } as T;
      }
      throw new Error('unexpected fresh-root evaluation: ' + source.slice(0, 80));
    },
    foregroundState: async () => ({ frontmost: true, active: true }),
    bringToFront: async () => undefined,
    tabRef: () => ({ browserProduct: 'vivaldi', windowId: 'bootstrap-window', tabId }),
  };
}

function testPage(tabId: string, onEvaluate: () => void): TestPage {
  return {
    evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
      const source = String(expression);
      if (source.includes('pickerCount: pickers.length')) {
        return {
          pickerCount: 1,
          pickerExpanded: false,
          pickerLabel: 'GPT-5.6 Sol High',
          menuCount: 0,
          modelOptionCount: 0,
          modelSelected: false,
          highOptionCount: 0,
          highSelected: false,
        } as T;
      }
      onEvaluate();
      throw new Error('owner marker unavailable');
    },
    foregroundState: async () => ({ frontmost: true, active: true }),
    bringToFront: async () => undefined,
    tabRef: () => ({ browserProduct: 'vivaldi', windowId: 'bootstrap-window', tabId }),
  };
}

test('Supervisor draft marker recognizes bounded bootstrap run ids', () => {
  const marker = new RegExp(SUPERVISOR_PROMPT_MARKER_SOURCE);
  const legacyBootstrap = '[forge-supervisor project=leafspan run=bootstrap-issue45-20261130]\ncontinue issue 45';
  const match = marker.exec(legacyBootstrap);
  expect(match?.[1]).toBe('leafspan');
  expect(match?.[2]).toBe('bootstrap-issue45-20261130');
  expect(marker.test('[forge-supervisor project=leafspan run=free form user text]')).toBe(false);
});

test('native model lock waits for a newly mounted picker before failing readiness', async () => {
  let reads = 0;
  const page = {
    evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
      const source = String(expression);
      if (!source.includes('pickerCount: pickers.length'))
        throw new Error('unexpected mutation during hydration proof');
      reads += 1;
      return (
        reads === 1
          ? {
              pickerCount: 0,
              pickerExpanded: false,
              pickerLabel: '',
              menuCount: 0,
              modelOptionCount: 0,
              modelSelected: false,
              highOptionCount: 0,
              highSelected: false,
            }
          : {
              pickerCount: 1,
              pickerExpanded: false,
              pickerLabel: 'GPT-5.6 Sol High',
              menuCount: 0,
              modelOptionCount: 0,
              modelSelected: false,
              highOptionCount: 0,
              highSelected: false,
            }
      ) as T;
    },
    tabRef: () => undefined,
  };

  expect(await ensureMacOsChatgptModelLock(page)).toMatchObject({ ready: true });
  expect(reads).toBe(2);
});

test('fresh Supervisor bootstrap waits for composer hydration without minting a replacement tab', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-chatgpt-fresh-hydration-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const bootstrapKey = 'supervisor:hydration-e2e:0123456789abcdef';
  const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  let createCalls = 0;
  let sanitizeReads = 0;
  (port as unknown as TestablePort).create = async () => {
    createCalls += 1;
    const page = freshRootPage('hydrating-root-tab', 'empty');
    return {
      ...page,
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
        const source = String(expression);
        if (source.includes('foreign_supervisor_draft_cleared')) {
          sanitizeReads += 1;
          return { status: sanitizeReads <= 5 ? 'composer_missing' : 'empty' } as T;
        }
        return await page.evaluate<T>(expression);
      },
    };
  };

  try {
    const opened = await port.openBootstrap('https://chatgpt.com/', bootstrapKey);
    expect(opened.state).toBe('ready');
    expect(createCalls).toBe(1);
    expect(sanitizeReads).toBe(6);
  } finally {
    await port.close();
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('generic ChatGPT root is a valid native bootstrap target', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-chatgpt-root-bootstrap-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const bootstrapKey = 'root-bootstrap-authority';
  const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  let createdUrl = '';
  (port as unknown as TestablePort).create = async (url) => {
    createdUrl = url;
    return testPage('root-bootstrap-tab', () => undefined);
  };

  try {
    const opened = await port.openBootstrap('https://chatgpt.com/', bootstrapKey);
    expect(opened.state).toBe('ready');
    expect(createdUrl).toBe('https://chatgpt.com/');
    expect(
      authority.findSurfaceByStableIdentity(controllerHome, {
        surfaceType: 'browser-tab',
        ownership: 'provider_owned',
        resource: { namespace: 'chatgpt.bootstrap', key: bootstrapKey },
      })?.providerBinding,
    ).toMatchObject({ providerId: 'browser.macos-apple-events', tabId: 'root-bootstrap-tab' });
  } finally {
    await port.close();
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('stale Supervisor bootstrap preserves old automation draft and moves to a fresh tab', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-chatgpt-stale-bootstrap-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const bootstrapKey = 'supervisor:avela-android:v2:fresh:1:0123456789abcdef';
  const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  const realDateNow = Date.now;
  const realNowMs = realDateNow();
  let createCalls = 0;
  let staleDraftClearAttempted = false;
  (port as unknown as TestablePort).create = async () => {
    createCalls += 1;
    if (createCalls > 1) return freshRootPage('clean-replacement-tab', 'empty');
    const page = freshRootPage('stale-foreign-draft-tab', 'stale_supervisor_draft_preserved');
    return {
      ...page,
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
        const source = String(expression);
        if (source.includes('foreign_supervisor_draft_cleared')) {
          expect(source).toContain('const allowAutomationDraftClear = false');
          expect(source).toContain('stale_supervisor_draft_preserved');
          return { status: 'stale_supervisor_draft_preserved', foreignProject: 'shenbaobao' } as T;
        }
        if (source.includes("execCommand('delete'")) staleDraftClearAttempted = true;
        return await page.evaluate<T>(expression);
      },
    };
  };

  try {
    Date.now = () => realNowMs + 300_000;
    const opened = await port.openBootstrap('https://chatgpt.com/', bootstrapKey);
    expect(opened.state).toBe('ready');
    expect(createCalls).toBe(2);
    expect(staleDraftClearAttempted).toBe(false);
    expect(
      authority.findSurfaceByStableIdentity(controllerHome, {
        surfaceType: 'browser-tab',
        ownership: 'provider_owned',
        resource: { namespace: 'chatgpt.bootstrap', key: bootstrapKey },
      })?.providerBinding,
    ).toMatchObject({ tabId: 'clean-replacement-tab' });
  } finally {
    Date.now = realDateNow;
    await port.close();
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('fresh Supervisor bootstrap abandons one unsafe inherited draft and uses one bounded replacement', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-chatgpt-fresh-replacement-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const bootstrapKey = 'supervisor:recovery-e2e:0123456789abcdef';
  const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  let createCalls = 0;
  (port as unknown as TestablePort).create = async () => {
    createCalls += 1;
    return createCalls === 1
      ? freshRootPage('unsafe-inherited-tab', 'unrecognized_draft')
      : freshRootPage('clean-replacement-tab', 'empty');
  };

  try {
    const opened = await port.openBootstrap('https://chatgpt.com/', bootstrapKey);
    expect(opened.state).toBe('ready');
    expect(createCalls).toBe(2);
    expect(
      authority.findSurfaceByStableIdentity(controllerHome, {
        surfaceType: 'browser-tab',
        ownership: 'provider_owned',
        resource: { namespace: 'chatgpt.bootstrap', key: bootstrapKey },
      })?.providerBinding?.tabId,
    ).toBe('clean-replacement-tab');
  } finally {
    await port.close();
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('fresh Supervisor bootstrap fails closed after one replacement when user draft persists', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-chatgpt-fresh-bounded-fail-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const bootstrapKey = 'supervisor:recovery-e2e:fedcba9876543210';
  const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  let createCalls = 0;
  (port as unknown as TestablePort).create = async () => {
    createCalls += 1;
    return freshRootPage('unsafe-inherited-tab-' + createCalls, 'unrecognized_draft');
  };

  try {
    const opened = await port.openBootstrap('https://chatgpt.com/', bootstrapKey);
    expect(opened.state).toBe('unavailable');
    if (opened.state === 'unavailable')
      expect(opened.failure.code).toBe('COMPUTER_CHATGPT_BOOTSTRAP_FRESH_COMPOSER_UNAVAILABLE');
    expect(createCalls).toBe(2);
    expect(
      authority.findSurfaceByStableIdentity(controllerHome, {
        surfaceType: 'browser-tab',
        ownership: 'provider_owned',
        resource: { namespace: 'chatgpt.bootstrap', key: bootstrapKey },
      })?.providerBinding,
    ).toBeUndefined();
  } finally {
    await port.close();
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('bootstrap persists exact native binding before DOM owner marking and reuses it across ports', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-chatgpt-bootstrap-binding-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const bootstrapKey = 'bootstrap-binding-authority';
  const projectUrl = 'https://chatgpt.com/g/g-p-bootstrap/project';
  const identity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.bootstrap', key: bootstrapKey },
  };

  try {
    let createCalls = 0;
    let ownerMarkerAttempts = 0;
    const originalPage = testPage('bootstrap-tab-1', () => {
      ownerMarkerAttempts += 1;
    });
    const first = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    (first as unknown as TestablePort).create = async () => {
      createCalls += 1;
      return originalPage;
    };

    const opened = await first.openBootstrap(projectUrl, bootstrapKey);
    expect(opened.state).toBe('ready');
    expect(createCalls).toBe(1);
    expect(ownerMarkerAttempts).toBe(1);

    const durable = authority.findSurfaceByStableIdentity(controllerHome, identity);
    expect(durable?.providerBinding).toMatchObject({
      providerId: 'browser.macos-apple-events',
      browserProduct: 'vivaldi',
      windowId: 'bootstrap-window',
      tabId: 'bootstrap-tab-1',
    });
    expect(durable?.providerBinding?.ownerToken).toBeUndefined();

    let reattachCalls = 0;
    const restarted = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    (restarted as unknown as TestablePort).reattach = async (ref) => {
      reattachCalls += 1;
      expect(ref).toEqual({
        browserProduct: 'vivaldi',
        windowId: 'bootstrap-window',
        tabId: 'bootstrap-tab-1',
      });
      return originalPage;
    };
    (restarted as unknown as TestablePort).create = async () => {
      createCalls += 1;
      throw new Error('must not create a replacement while the durable tab exists');
    };

    const resumed = await restarted.openBootstrap(projectUrl, bootstrapKey);
    expect(resumed.state).toBe('ready');
    expect(reattachCalls).toBe(1);
    expect(createCalls).toBe(1);

    const transient = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    (transient as unknown as TestablePort).reattach = async () => {
      throw new Error('temporary provider transport failure');
    };
    (transient as unknown as TestablePort).create = async () => {
      createCalls += 1;
      throw new Error('transient reattach failure must not mint another tab');
    };

    const unavailable = await transient.openBootstrap(projectUrl, bootstrapKey);
    expect(unavailable.state).toBe('unavailable');
    expect(createCalls).toBe(1);
    expect(authority.findSurfaceByStableIdentity(controllerHome, identity)?.providerBinding?.tabId).toBe(
      'bootstrap-tab-1',
    );

    const replacementPage = testPage('bootstrap-tab-2', () => undefined);
    const stale = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    (stale as unknown as TestablePort).reattach = async () => {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN',
        'saved tab is absent from complete live inventory',
        { retryable: true, details: { candidateCount: 0, inventoryTruncated: false } },
      );
    };
    (stale as unknown as TestablePort).create = async () => {
      createCalls += 1;
      return replacementPage;
    };

    const replaced = await stale.openBootstrap(projectUrl, bootstrapKey);
    expect(replaced.state).toBe('ready');
    expect(createCalls).toBe(2);
    expect(authority.findSurfaceByStableIdentity(controllerHome, identity)?.providerBinding?.tabId).toBe(
      'bootstrap-tab-2',
    );
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('native bootstrap refuses a foreign extension-owned binding instead of opening a duplicate tab', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-bootstrap-foreign-provider-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const projectUrl = 'https://chatgpt.com/g/g-p-owned/project';
  const bootstrapKey = 'supervisor:extension-owned';
  const foreignBinding = {
    providerId: 'browser.chrome-extension',
    providerSessionId: 'extension-profile',
    browserProduct: 'chrome',
    windowId: 'extension-window',
    tabId: 'extension-tab',
    observedAt: new Date().toISOString(),
  };
  const identity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.bootstrap', key: bootstrapKey },
  };
  try {
    authority.upsertSurface(controllerHome, {
      stableIdentity: identity,
      visibility: 'controller',
      providerBinding: foreignBinding,
      reactivate: true,
    });
    const native = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    let createCalls = 0;
    (native as unknown as TestablePort).create = async () => {
      createCalls += 1;
      return testPage('incorrect-second-tab', () => undefined);
    };
    const result = await native.openBootstrap(projectUrl, bootstrapKey);
    expect(result.state).toBe('unavailable');
    if (result.state === 'unavailable')
      expect(result.failure.code).toBe('COMPUTER_CHATGPT_BOOTSTRAP_FOREIGN_PROVIDER_BOUND');
    expect(createCalls).toBe(0);
    expect(authority.findSurfaceByStableIdentity(controllerHome, identity)?.providerBinding).toMatchObject(
      foreignBinding,
    );
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('two Supervisor bootstrap keys in one Project never share a native in-flight tab', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-bootstrap-isolated-flight-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const projectUrl = 'https://chatgpt.com/g/g-p-shared/project';
  try {
    const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    let createCalls = 0;
    (port as unknown as TestablePort).create = async (url) => {
      expect(url).toBe(projectUrl);
      createCalls += 1;
      return testPage(`distinct-bootstrap-tab-${createCalls}`, () => undefined);
    };
    const [first, second] = await Promise.all([
      port.openBootstrap(projectUrl, 'supervisor:first-task'),
      port.openBootstrap(projectUrl, 'supervisor:second-task'),
    ]);
    expect(first.state).toBe('ready');
    expect(second.state).toBe('ready');
    expect(createCalls).toBe(2);
    const binding = (key: string) =>
      authority.findSurfaceByStableIdentity(controllerHome, {
        surfaceType: 'browser-tab',
        ownership: 'provider_owned',
        resource: { namespace: 'chatgpt.bootstrap', key },
      })?.providerBinding?.tabId;
    expect(binding('supervisor:first-task')).toBe('distinct-bootstrap-tab-1');
    expect(binding('supervisor:second-task')).toBe('distinct-bootstrap-tab-2');
    expect(first.state === 'ready' ? first.target.targetId : '').not.toBe(
      second.state === 'ready' ? second.target.targetId : '',
    );
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact preserves the canonical tab on transient reattach and cached DOM failures', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-busy-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'aaaaaaaa-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const stableIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  try {
    authority.upsertSurface(controllerHome, {
      stableIdentity,
      visibility: 'controller',
      reactivate: true,
      providerBinding: {
        providerId: 'browser.macos-apple-events',
        browserProduct: 'vivaldi',
        windowId: 'exact-window',
        tabId: 'exact-tab',
        observedAt: new Date().toISOString(),
      },
    });
    let transient: string | undefined = 'BROWSER_AUTOMATION_SERIALIZATION_BUSY';
    const page: TestPage = {
      evaluate: async <T>() => {
        if (transient) throw new AssistantPluginError(transient, 'native lane unavailable', { retryable: true });
        return {
          url: canonicalUrl,
          title: 'Exact conversation',
          latestUserText: '',
          latestAssistantResponse: '',
          providerActivityText: '',
          composerText: '',
          isGenerating: false,
        } as T;
      },
      foregroundState: async () => ({ frontmost: true, active: true }),
      bringToFront: async () => undefined,
      tabRef: () => ({ browserProduct: 'vivaldi', windowId: 'exact-window', tabId: 'exact-tab' }),
    };
    let reattachCalls = 0;
    const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    const testable = port as unknown as TestablePort;
    testable.reattach = async () => {
      reattachCalls += 1;
      return page;
    };
    testable.listTabs = async () => {
      throw new Error('busy native observation must not trigger broad inventory');
    };
    testable.create = async () => {
      throw new Error('busy native observation must not create another tab');
    };

    const first = await port.ensureExact(identity);
    expect(first.state).toBe('unavailable');
    if (first.state === 'unavailable') expect(first.failure.code).toBe('BROWSER_AUTOMATION_SERIALIZATION_BUSY');
    expect(authority.findSurfaceByStableIdentity(controllerHome, stableIdentity)?.providerBinding?.tabId).toBe(
      'exact-tab',
    );
    expect(reattachCalls).toBe(1);

    transient = undefined;
    expect((await port.ensureExact(identity)).state).toBe('ready');
    transient = 'BROWSER_AUTOMATION_TIMEOUT';
    const cached = await port.ensureExact(identity);
    expect(cached.state).toBe('unavailable');
    if (cached.state === 'unavailable') expect(cached.failure.code).toBe('BROWSER_AUTOMATION_TIMEOUT');
    expect(authority.findSurfaceByStableIdentity(controllerHome, stableIdentity)?.providerBinding?.tabId).toBe(
      'exact-tab',
    );
    expect(reattachCalls).toBe(2);
    transient = undefined;
    expect((await port.ensureExact(identity)).state).toBe('ready');
    expect(reattachCalls).toBe(2);
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact retains a freshly created native tab if its first DOM observation is busy', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-new-tab-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'bbbbbbbb-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const stableIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  try {
    let failObservation = true;
    let createCalls = 0;
    const page: TestPage = {
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
        if (String(expression).includes('window.name =')) return 'owner-marked' as T;
        if (failObservation)
          throw new AssistantPluginError('BROWSER_AUTOMATION_SERIALIZATION_BUSY', 'temporary native contention', {
            retryable: true,
          });
        return {
          url: canonicalUrl,
          title: 'Exact conversation',
          latestUserText: '',
          latestAssistantResponse: '',
          providerActivityText: '',
          composerText: '',
          isGenerating: false,
        } as T;
      },
      foregroundState: async () => ({ frontmost: true, active: true }),
      bringToFront: async () => undefined,
      tabRef: () => ({ browserProduct: 'vivaldi', windowId: 'new-window', tabId: 'new-tab' }),
    };
    const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    const testable = port as unknown as TestablePort;
    testable.listTabs = async () => ({ entries: [], unavailableProviders: [] });
    testable.create = async () => {
      createCalls += 1;
      return page;
    };
    testable.reattach = async () => {
      throw new Error('same-port resume must reuse its cached tab');
    };
    const first = await port.ensureExact(identity);
    expect(first.state).toBe('unavailable');
    if (first.state === 'unavailable') expect(first.failure.code).toBe('BROWSER_AUTOMATION_SERIALIZATION_BUSY');
    expect(authority.findSurfaceByStableIdentity(controllerHome, stableIdentity)?.providerBinding?.tabId).toBe(
      'new-tab',
    );
    failObservation = false;
    expect((await port.ensureExact(identity)).state).toBe('ready');
    expect(createCalls).toBe(1);
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact waits for a newly opened exact conversation to hydrate before declaring the profile signed out', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-hydration-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'baaaaaaa-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  let observationReads = 0;
  let createCalls = 0;
  const page: TestPage = {
    evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
      const source = String(expression);
      if (source.includes('window.name =')) return 'owner-marked' as T;
      observationReads += 1;
      return {
        url: canonicalUrl,
        title: 'Hydrating exact conversation',
        latestUserText: '',
        latestAssistantResponse: '',
        providerActivityText: '',
        ...(observationReads >= 2 ? { composerText: '' } : {}),
        isGenerating: false,
      } as T;
    },
    foregroundState: async () => ({ frontmost: true, active: true }),
    bringToFront: async () => undefined,
    tabRef: () => ({ browserProduct: 'chrome', windowId: 'signed-in-window', tabId: 'hydrating-tab' }),
  };
  const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  const testable = port as unknown as TestablePort;
  testable.listTabs = async () => ({
    entries: [
      {
        browserProduct: 'chrome',
        windowId: 'signed-in-window',
        tabId: 'existing-chatgpt-tab',
        url: 'https://chatgpt.com/c/other-conversation',
        title: 'Existing signed-in ChatGPT',
        active: true,
        frontmost: true,
      },
    ],
    unavailableProviders: [],
  });
  testable.create = async () => {
    createCalls += 1;
    return page;
  };
  testable.reattach = async () => {
    throw new Error('new exact target must keep the created page');
  };
  try {
    const result = await port.ensureExact(identity);
    expect(result.state).toBe('ready');
    expect(createCalls).toBe(1);
    expect(observationReads).toBe(2);
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact rebinds a stale Chrome provider binding when the broker proves its saved tab is gone', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-stale-chrome-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'abbbbbbb-2222-3333-4444-555555555555';
  const canonicalUrl = 'https://chatgpt.com/c/' + conversationId;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const stableIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  try {
    authority.upsertSurface(controllerHome, {
      stableIdentity,
      visibility: 'controller',
      reactivate: true,
      providerBinding: {
        providerId: 'browser.macos-apple-events',
        browserProduct: 'chrome',
        windowId: 'stale-window',
        tabId: 'stale-tab',
        observedAt: new Date().toISOString(),
      },
    });

    const livePage: TestPage = {
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
        const source = String(expression);
        if (source.includes('window.name')) return 'forge-workflow-supervisor:stale-rebind-test' as T;
        return {
          url: canonicalUrl,
          title: 'Live replacement',
          latestUserText: '',
          latestAssistantResponse: '',
          providerActivityText: '',
          composerText: '',
          isGenerating: false,
        } as T;
      },
      foregroundState: async () => ({ frontmost: true, active: true }),
      bringToFront: async () => undefined,
      tabRef: () => ({ browserProduct: 'chrome', windowId: 'live-window', tabId: 'live-tab' }),
    };

    const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    const testable = port as unknown as TestablePort;
    const refs: Array<{ browserProduct: BrowserProduct; windowId: string; tabId: string }> = [];
    testable.reattach = async (ref) => {
      refs.push(ref);
      if (ref.tabId === 'stale-tab') {
        throw new AssistantPluginError(
          'BROWSER_AUTOMATION_TAB_NOT_FOUND',
          'The exact saved Chrome tab no longer exists.',
          { retryable: false },
        );
      }
      expect(ref).toEqual({ browserProduct: 'chrome', windowId: 'live-window', tabId: 'live-tab' });
      return livePage;
    };
    testable.listTabs = async () => ({
      entries: [
        {
          browserProduct: 'chrome',
          windowId: 'live-window',
          tabId: 'live-tab',
          url: canonicalUrl,
          title: 'Live replacement',
          active: true,
          frontmost: true,
        },
      ],
      unavailableProviders: [],
    });
    testable.create = async () => {
      throw new Error('must adopt the existing exact live tab instead of creating a duplicate');
    };

    const result = await port.ensureExact(identity);
    expect(result.state).toBe('ready');
    expect(refs.map((ref) => ref.tabId)).toEqual(['stale-tab', 'live-tab']);
    expect(authority.findSurfaceByStableIdentity(controllerHome, stableIdentity)?.providerBinding).toMatchObject({
      providerId: 'browser.macos-apple-events',
      browserProduct: 'chrome',
      windowId: 'live-window',
      tabId: 'live-tab',
    });
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact transfers a retired extension binding only after exact owner-marker proof', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-extension-transfer-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'accccccc-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const stableIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  try {
    const created = authority.upsertSurface(controllerHome, {
      stableIdentity,
      visibility: 'controller',
      reactivate: true,
      providerBinding: {
        providerId: 'browser.chrome-extension',
        providerSessionId: 'retired-extension-profile',
        browserProduct: 'chrome',
        windowId: 'extension-window',
        tabId: 'extension-tab',
        observedAt: new Date().toISOString(),
      },
    }).target;
    const exactOwner = `forge-computer-chatgpt:${created.targetId}`;
    const page: TestPage = {
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
        const source = String(expression);
        if (source.includes('String(window.name || "")')) return exactOwner as T;
        if (source.includes('window.name =')) return exactOwner as T;
        return {
          url: canonicalUrl,
          title: 'Extension-owned exact conversation',
          latestUserText: '',
          latestAssistantResponse: '',
          providerActivityText: '',
          composerText: '',
          isGenerating: false,
        } as T;
      },
      foregroundState: async () => ({ frontmost: true, active: true }),
      bringToFront: async () => undefined,
      tabRef: () => ({ browserProduct: 'chrome', windowId: 'live-window', tabId: 'live-tab' }),
    };
    const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    const testable = port as unknown as TestablePort;
    testable.listTabs = async () => ({
      entries: [
        {
          browserProduct: 'chrome',
          windowId: 'live-window',
          tabId: 'live-tab',
          url: canonicalUrl,
          title: 'Extension-owned exact conversation',
          active: true,
          frontmost: true,
        },
      ],
      unavailableProviders: [],
    });
    testable.reattach = async () => page;
    testable.create = async () => {
      throw new Error('exact owner proof must reuse the existing tab');
    };

    const result = await port.ensureExact(identity, { createIfMissing: false });
    expect(result.state).toBe('ready');
    const rebound = authority.findSurfaceByStableIdentity(controllerHome, stableIdentity);
    expect(rebound?.targetId).toBe(created.targetId);
    expect(rebound?.providerBinding).toMatchObject({
      providerId: 'browser.macos-apple-events',
      browserProduct: 'chrome',
      windowId: 'live-window',
      tabId: 'live-tab',
      ownerToken: exactOwner,
    });
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact transfers a foreign extension binding only when native reattaches the same physical exact tab', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-extension-same-tab-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'abbbbbbb-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const stableIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  try {
    authority.upsertSurface(controllerHome, {
      stableIdentity,
      visibility: 'controller',
      reactivate: true,
      providerBinding: {
        providerId: 'browser.chrome-extension',
        providerSessionId: 'retired-extension-profile',
        browserProduct: 'chrome',
        windowId: 'shared-window',
        tabId: 'shared-tab',
        observedAt: new Date().toISOString(),
      },
    });
    const page: TestPage = {
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
        const source = String(expression);
        if (source.includes('String(window.name || "")')) return '' as T;
        if (source.includes('window.name =')) return 'owner-marked' as T;
        return {
          url: canonicalUrl,
          title: 'Same physical exact conversation',
          latestUserText: '',
          latestAssistantResponse: '',
          providerActivityText: '',
          composerText: '',
          isGenerating: false,
        } as T;
      },
      foregroundState: async () => ({ frontmost: true, active: true }),
      bringToFront: async () => undefined,
      tabRef: () => ({ browserProduct: 'chrome', windowId: 'shared-window', tabId: 'shared-tab' }),
    };
    const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    const testable = port as unknown as TestablePort;
    testable.listTabs = async () => ({
      entries: [{
        browserProduct: 'chrome',
        windowId: 'shared-window',
        tabId: 'shared-tab',
        url: canonicalUrl,
        title: 'Same physical exact conversation',
        active: true,
        frontmost: true,
      }],
      unavailableProviders: [],
    });
    testable.reattach = async () => page;

    const result = await port.ensureExact(identity, { createIfMissing: false });
    expect(result.state).toBe('ready');
    expect(authority.findSurfaceByStableIdentity(controllerHome, stableIdentity)?.providerBinding).toMatchObject({
      providerId: 'browser.macos-apple-events',
      browserProduct: 'chrome',
      windowId: 'shared-window',
      tabId: 'shared-tab',
    });
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact never transfers a foreign binding from URL uniqueness without exact owner proof', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-extension-no-proof-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'addddddd-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const stableIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  try {
    authority.upsertSurface(controllerHome, {
      stableIdentity,
      visibility: 'controller',
      reactivate: true,
      providerBinding: {
        providerId: 'browser.chrome-extension',
        providerSessionId: 'possibly-live-extension-profile',
        browserProduct: 'chrome',
        windowId: 'extension-window',
        tabId: 'extension-tab',
        observedAt: new Date().toISOString(),
      },
    });
    const page: TestPage = {
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
        const source = String(expression);
        if (source.includes('String(window.name || "")')) return '' as T;
        return {
          url: canonicalUrl,
          title: 'Unmarked exact conversation',
          latestUserText: '',
          latestAssistantResponse: '',
          providerActivityText: '',
          composerText: '',
          isGenerating: false,
        } as T;
      },
      foregroundState: async () => ({ frontmost: true, active: true }),
      bringToFront: async () => undefined,
      tabRef: () => ({ browserProduct: 'chrome', windowId: 'live-window', tabId: 'live-tab' }),
    };
    const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    const testable = port as unknown as TestablePort;
    testable.listTabs = async () => ({
      entries: [
        {
          browserProduct: 'chrome',
          windowId: 'live-window',
          tabId: 'live-tab',
          url: canonicalUrl,
          title: 'Unmarked exact conversation',
          active: true,
          frontmost: true,
        },
      ],
      unavailableProviders: [],
    });
    testable.reattach = async () => page;
    testable.create = async () => {
      throw new Error('foreign exact target must never create a duplicate');
    };

    const result = await port.ensureExact(identity, { createIfMissing: false });
    expect(result.state).toBe('unavailable');
    if (result.state === 'unavailable')
      expect(result.failure.code).toBe('COMPUTER_CHATGPT_FOREIGN_PROVIDER_TRANSFER_UNPROVEN');
    expect(authority.findSurfaceByStableIdentity(controllerHome, stableIdentity)?.providerBinding?.providerId).toBe(
      'browser.chrome-extension',
    );
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact replaces a tab only after a complete native inventory proves the old tab absent', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-missing-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'cccccccc-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const stableIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'provider_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  try {
    authority.upsertSurface(controllerHome, {
      stableIdentity,
      visibility: 'controller',
      reactivate: true,
      providerBinding: {
        providerId: 'browser.macos-apple-events',
        browserProduct: 'vivaldi',
        windowId: 'old-window',
        tabId: 'old-tab',
        observedAt: new Date().toISOString(),
      },
    });
    let createCalls = 0;
    const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    const testable = port as unknown as TestablePort;
    testable.reattach = async () => {
      throw new AssistantPluginError('PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN', 'saved tab absent', {
        retryable: true,
        details: { candidateCount: 0, inventoryTruncated: false },
      });
    };
    testable.listTabs = async () => ({ entries: [], unavailableProviders: [] });
    testable.create = async () => {
      createCalls += 1;
      return {
        evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) =>
          (String(expression).includes('window.name =')
            ? 'owner-marked'
            : {
                url: canonicalUrl,
                title: 'Recovered',
                latestUserText: '',
                latestAssistantResponse: '',
                providerActivityText: '',
                composerText: '',
                isGenerating: false,
              }) as T,
        foregroundState: async () => ({ frontmost: true, active: true }),
        bringToFront: async () => undefined,
        tabRef: () => ({ browserProduct: 'vivaldi', windowId: 'new-window', tabId: 'replacement-tab' }),
      };
    };
    expect((await port.ensureExact(identity)).state).toBe('ready');
    expect(createCalls).toBe(1);
    expect(authority.findSurfaceByStableIdentity(controllerHome, stableIdentity)?.providerBinding?.tabId).toBe(
      'replacement-tab',
    );
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact reuses an existing user-owned Surface before native inventory convergence', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-user-owned-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'dddddddd-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const stableIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'user_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  try {
    authority.upsertSurface(controllerHome, {
      stableIdentity,
      visibility: 'controller',
      reactivate: true,
    });
    const page: TestPage = {
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) =>
        (String(expression).includes('String(window.name')
          ? ''
          : {
              url: canonicalUrl,
              title: 'Existing user tab',
              latestUserText: '',
              latestAssistantResponse: '',
              providerActivityText: '',
              composerText: '',
              isGenerating: false,
            }) as T,
      foregroundState: async () => ({ frontmost: true, active: true }),
      bringToFront: async () => undefined,
      tabRef: () => ({ browserProduct: 'vivaldi', windowId: 'user-window', tabId: 'user-tab' }),
    };
    const testable = port as unknown as TestablePort;
    testable.listTabs = async () => ({
      entries: [
        {
          browserProduct: 'vivaldi',
          windowId: 'user-window',
          tabId: 'user-tab',
          url: canonicalUrl,
          title: 'Existing user tab',
          active: true,
          frontmost: true,
        },
      ],
      unavailableProviders: [],
    });
    testable.reattach = async () => page;
    testable.create = async () => {
      throw new Error('existing exact user tab must not be replaced');
    };

    const result = await port.ensureExact(identity, { createIfMissing: false });
    expect(result.state).toBe('ready');
    expect(authority.findSurfaceByStableIdentity(controllerHome, stableIdentity)).toMatchObject({
      stableIdentity: { ownership: 'user_owned' },
      providerBinding: { providerId: 'browser.macos-apple-events', windowId: 'user-window', tabId: 'user-tab' },
    });
  } finally {
    await port.close();
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('ensureExact preserves an absent user-owned Surface instead of transferring ownership', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-native-user-owned-absent-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const conversationId = 'eeeeeeee-2222-3333-4444-555555555555';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };
  const userIdentity = {
    surfaceType: 'browser-tab' as const,
    ownership: 'user_owned' as const,
    resource: { namespace: 'chatgpt.conversation', key: conversationId },
  };
  const original = authority.upsertSurface(controllerHome, {
    stableIdentity: userIdentity,
    visibility: 'controller',
    reactivate: true,
  }).target;
  const port = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  try {
    let createCalls = 0;
    const testable = port as unknown as TestablePort;
    testable.listTabs = async () => ({ entries: [], unavailableProviders: [] });
    testable.create = async () => {
      createCalls += 1;
      throw new Error('user-owned absence must not mint a provider-owned replacement');
    };

    const result = await port.ensureExact(identity);
    expect(result.state).toBe('unavailable');
    if (result.state === 'unavailable') {
      expect(result.failure).toMatchObject({
        code: 'COMPUTER_CHATGPT_USER_TARGET_MISSING',
        retryable: true,
        phase: 'pre_mutation',
      });
    }
    expect(createCalls).toBe(0);
    expect(authority.findSurfaceByStableIdentity(controllerHome, userIdentity)).toMatchObject({
      targetId: original.targetId,
      stableIdentity: { ownership: 'user_owned' },
    });
  } finally {
    await port.close();
    rmSync(controllerHome, { recursive: true, force: true });
  }
});

test('promoteBootstrap reattaches a durable native bootstrap binding after Runtime restart', async () => {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-chatgpt-promote-restart-'));
  const authority = runtimeComputerInteractionTargetAuthority();
  const bootstrapKey = 'supervisor:restart-promotion';
  const projectUrl = 'https://chatgpt.com/';
  const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const canonicalUrl = `https://chatgpt.com/c/${conversationId}`;
  const identity = { namespace: 'chatgpt.conversation' as const, conversationId, canonicalUrl };

  const bootstrapPage = testPage('promote-restart-tab', () => undefined);
  const first = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
  (first as unknown as TestablePort).create = async () => bootstrapPage;

  try {
    const opened = await first.openBootstrap(projectUrl, bootstrapKey);
    expect(opened.state).toBe('ready');
    if (opened.state !== 'ready') throw new Error('bootstrap did not open');

    let reattachCalls = 0;
    const conversationPage: TestPage = {
      evaluate: async <T>(expression: string | ((...args: unknown[]) => unknown)) => {
        const source = String(expression);
        if (source.includes('window.name =')) return 'forge-chatgpt-owner' as T;
        return {
          url: canonicalUrl,
          title: 'Recovered successor',
          latestUserText: '',
          latestAssistantResponse: '',
          providerActivityText: '',
          providerFailureText: '',
          composerText: '',
          isGenerating: false,
          latestTurnRole: 'assistant',
        } as T;
      },
      foregroundState: async () => ({ frontmost: true, active: true }),
      bringToFront: async () => undefined,
      tabRef: () => ({
        browserProduct: 'vivaldi',
        windowId: 'bootstrap-window',
        tabId: 'promote-restart-tab',
      }),
    };

    const restarted = new MacOsChatgptConversationTargetPort(controllerHome, authority, 1_000);
    (restarted as unknown as TestablePort).reattach = async (ref) => {
      reattachCalls += 1;
      expect(ref).toEqual({
        browserProduct: 'vivaldi',
        windowId: 'bootstrap-window',
        tabId: 'promote-restart-tab',
      });
      return conversationPage;
    };

    const promoted = await restarted.promoteBootstrap(opened.target.targetId, identity);
    expect(promoted.state).toBe('ready');
    expect(reattachCalls).toBe(1);
    expect(
      authority.findSurfaceByStableIdentity(controllerHome, {
        surfaceType: 'browser-tab',
        ownership: 'provider_owned',
        resource: { namespace: 'chatgpt.bootstrap', key: bootstrapKey },
      }),
    ).toBeUndefined();
    expect(
      authority.findSurfaceByStableIdentity(controllerHome, {
        surfaceType: 'browser-tab',
        ownership: 'provider_owned',
        resource: { namespace: 'chatgpt.conversation', key: conversationId },
      })?.providerBinding,
    ).toMatchObject({
      providerId: 'browser.macos-apple-events',
      browserProduct: 'vivaldi',
      windowId: 'bootstrap-window',
      tabId: 'promote-restart-tab',
    });
  } finally {
    rmSync(controllerHome, { recursive: true, force: true });
  }
});
