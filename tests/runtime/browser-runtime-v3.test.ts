import { afterEach, describe, expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { ComputerProviderError } from '../../packages/plugin-runtime/computer/index';
import { AssistantPluginError } from '../../src/runtime/plugins/errors';
import { browserActions, browserCapabilities } from '../../src/runtime/plugins/browser-manifest-surface';
import { rethrowBrowserAutomationBrokerError } from '../../src/runtime/plugins/browser-automation-service';
import {
  browserExplicitPostActionWaitMs,
  browserNativeForegroundVerificationWaitMs,
  browserRuntimeActionPolicy,
  executeBrowserRuntimeAction,
  invalidateBrowserRuntime,
} from '../../src/runtime/plugins/browser-runtime';
import {
  nativeReplacementAssignmentProvenanceProvesTarget,
  nativeReplacementMismatchDiagnostic,
  nativeReplacementPostAssignmentUrlMatchesTarget,
  nativeReplacementUrlMatchesTarget,
  browserActionCanReplayAfterDispatch,
  browserExplicitSessionRequiresExistingResource,
  settleNativeCreatedPageIdentity,
  browserInteractiveSnapshotScript,
} from '../../src/runtime/plugins/browser-adapter';
import { type BrowserRuntimeProvider } from '../../packages/plugin-runtime/browser/provider-registry';
import type { AssistantPluginActionExecutionInput } from '../../src/runtime/plugins/types';
import {
  invalidateMacOsBrowserPageHandle,
  invalidateMacOsBrowserPageHandles,
  createMacOsBrowserOwnedPageForProduct,
  activateMacOsBrowserOwnedTab,
  listMacOsBrowserTabs,
  nativeDomLoadStateSatisfied,
  type MacOsBrowserAutomationTiming,
  parseMacOsBrowserCreateTabBrokerResult,
  reattachMacOsBrowserOwnedPage,
  resetMacOsBrowserRuntimeHooksForTest,
  setMacOsBrowserRuntimeHooksForTest,
} from '../../src/runtime/plugins/browser-macos-bridge';

const nativeSeparator = String.fromCharCode(30);

afterEach(() => {
  resetMacOsBrowserRuntimeHooksForTest();
  invalidateMacOsBrowserPageHandles();
});

function input(actionId: string, requestId: string): AssistantPluginActionExecutionInput {
  return {
    controllerHome: '/tmp/browser-v3-controller',
    repoId: 'repo-browser-v3',
    repoRoot: '/tmp/browser-v3-repo',
    pluginId: 'browser',
    actionId,
    requestId,
    args: {},
    origin: { surface: 'mcp', actor: 'test' },
  };
}

function provider(options: {
  providerId: string;
  capabilities: BrowserRuntimeProvider<AssistantPluginActionExecutionInput, Record<string, unknown>>['capabilities'];
  execute: BrowserRuntimeProvider<AssistantPluginActionExecutionInput, Record<string, unknown>>['execute'];
  revalidate?: () => void;
}): BrowserRuntimeProvider<AssistantPluginActionExecutionInput, Record<string, unknown>> {
  return {
    providerId: options.providerId,
    capabilities: options.capabilities,
    foreground: 'none',
    verifiesPostconditions: true,
    persistentHandle: true,
    supportsInput: () => true,
    execute: options.execute,
    revalidate: options.revalidate,
  };
}

test('saved password autofill is an exact-session trusted-foreground action without password material', () => {
  const descriptor = browserActions().find((action) => action.actionId === 'autofill_saved_password');
  expect(descriptor).toBeDefined();
  expect(descriptor?.risk).toBe('remote_write');
  expect(descriptor?.idempotent).toBe(false);
  const schema = descriptor?.argumentsSchema as { required?: string[]; properties?: Record<string, unknown> };
  expect(schema.required).toEqual(expect.arrayContaining(['session_id', 'expected_origin', 'selector']));
  expect(Object.keys(schema.properties ?? {})).toEqual(
    expect.arrayContaining(['username_selector', 'credential_ref', 'frame_url', 'frame_name']),
  );
  expect(schema.properties).not.toHaveProperty('text');
  expect(schema.properties).not.toHaveProperty('password');
  expect(browserCapabilities().find((cap) => cap.capabilityId === 'browser-interaction')?.actions).toContain(
    'autofill_saved_password',
  );
  expect(browserRuntimeActionPolicy('autofill_saved_password')).toEqual({
    requiredCapabilities: ['browser.trusted_input', 'browser.foreground', 'browser.transaction'],
    foreground: 'explicit_required',
    replaySafety: 'non_idempotent',
  });
  expect(browserActionCanReplayAfterDispatch('autofill_saved_password')).toBe(false);
});

test('Forge vault browser fill has no plaintext input and requires exact session, grant and trusted input', () => {
  const descriptor = browserActions().find((action) => action.actionId === 'autofill_forge_vault_password');
  expect(descriptor).toBeDefined();
  expect(descriptor?.readOnly).toBe(false);
  expect(descriptor?.idempotent).toBe(false);
  expect(descriptor?.confirmation).toBe('authorization');
  const schema = descriptor?.argumentsSchema as { required?: string[]; properties?: Record<string, unknown> };
  expect(schema.required).toEqual(
    expect.arrayContaining(['session_id', 'expected_origin', 'selector', 'credential_ref']),
  );
  expect(Object.keys(schema.properties ?? {})).toEqual(
    expect.arrayContaining(['username_selector', 'frame_url', 'frame_name']),
  );
  expect(schema.properties).not.toHaveProperty('password');
  expect(schema.properties).not.toHaveProperty('text');
  expect(browserCapabilities().find((cap) => cap.capabilityId === 'browser-interaction')?.actions).toContain(
    'autofill_forge_vault_password',
  );
  expect(browserRuntimeActionPolicy('autofill_forge_vault_password')).toEqual({
    requiredCapabilities: ['browser.trusted_input', 'browser.foreground', 'browser.transaction'],
    foreground: 'explicit_required',
    replaySafety: 'non_idempotent',
  });
  expect(browserActionCanReplayAfterDispatch('autofill_forge_vault_password')).toBe(false);
});

test('bounded browser batches use the existing non-replayable mutation transaction authority', () => {
  expect(browserRuntimeActionPolicy('run_steps')).toEqual({
    requiredCapabilities: ['dom.interact', 'browser.transaction'],
    foreground: 'none',
    replaySafety: 'non_idempotent',
  });
});

test('Computer-to-Browser broker preserves typed uncertain external mutation instead of making it retryable', () => {
  const external = new ComputerProviderError(
    'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN',
    'Apple Events timed out after dispatch.',
    { retryable: false, effectOutcome: 'outcome_unknown', details: { stage: 'native_event' } },
  );
  try {
    rethrowBrowserAutomationBrokerError(external);
    throw new Error('expected provider failure');
  } catch (error) {
    expect(error).toBeInstanceOf(AssistantPluginError);
    expect(error).toMatchObject({
      code: 'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN',
      retryable: false,
      effectOutcome: 'outcome_unknown',
      details: { stage: 'native_event' },
    });
  }
  const readonlyFailure = new ComputerProviderError(
    'BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE',
    'Process probe unavailable.',
    { retryable: true, effectOutcome: 'failed' },
  );
  expect(() => rethrowBrowserAutomationBrokerError(readonlyFailure)).toThrow(
    /BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE/,
  );
  expect(() => rethrowBrowserAutomationBrokerError(new Error('unrelated'))).toThrow('unrelated');
});

describe('Browser Runtime completion wait policy', () => {
  test('normal semantic actions have no hidden settle delay but preserve explicit compatibility waits', () => {
    expect(browserExplicitPostActionWaitMs(undefined)).toBe(0);
    expect(browserExplicitPostActionWaitMs(0)).toBe(0);
    expect(browserExplicitPostActionWaitMs(125)).toBe(125);
    expect(browserExplicitPostActionWaitMs(-1)).toBe(0);
    expect(browserExplicitPostActionWaitMs(Number.NaN)).toBe(0);
  });

  test('native foreground keeps a provider verification budget unless explicitly overridden', () => {
    expect(browserNativeForegroundVerificationWaitMs(undefined)).toBe(750);
    expect(browserNativeForegroundVerificationWaitMs(-1)).toBe(750);
    expect(browserNativeForegroundVerificationWaitMs(0)).toBe(0);
    expect(browserNativeForegroundVerificationWaitMs(25)).toBe(25);
  });
});

describe('Native Chrome Apple Events denial identity', () => {
  test('retains the error code without claiming the visible Chrome checkbox is unchecked', async () => {
    const url = 'https://example.com/flag-check';
    const metadata = ['false', url, 'Page', '0', '0', '1000', '750', '7', '9', 'false', 'false'].join(nativeSeparator);
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        if (script.includes('execute targetTab javascript')) {
          throw new Error(
            'Executing JavaScript through AppleScript is turned off. View > Developer > Allow JavaScript from Apple Events.',
          );
        }
        return metadata;
      },
    });
    const bound = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1000);
    try {
      await bound.page.evaluate('2+2');
      throw new Error('Expected Apple Events JavaScript denial');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED',
        details: { browserProduct: 'chrome', processIdentity: 'unverified', windowId: '7', tabId: '9' },
      });
      expect(String(error)).toContain('does not prove');
    }
    await expect(bound.page.readText('body')).rejects.toMatchObject({
      code: 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED',
      details: { browserProduct: 'chrome', processIdentity: 'unverified', windowId: '7', tabId: '9' },
    });
  });
});

describe('Browser Runtime V3 internal resources', () => {
  test('routes unpacked-extension reads and mutations through browser.internal_resources plus transaction authority', async () => {
    expect(browserRuntimeActionPolicy('list_unpacked_extensions')).toEqual({
      requiredCapabilities: ['browser.internal_resources', 'browser.transaction'],
      foreground: 'none',
      replaySafety: 'read_only',
    });
    expect(browserRuntimeActionPolicy('install_unpacked_extension')).toEqual({
      requiredCapabilities: ['browser.internal_resources', 'browser.transaction'],
      foreground: 'none',
      replaySafety: 'non_idempotent',
    });
    const selected: string[] = [];
    const right = provider({
      providerId: 'extensions',
      capabilities: ['browser.internal_resources', 'browser.transaction'],
      execute: async () => {
        selected.push('right');
        return { ok: true };
      },
    });
    await executeBrowserRuntimeAction({
      runtimeKey: 'browser-v3:extensions',
      input: input('install_unpacked_extension', 'tx-extension-install'),
      providers: [right],
    });
    expect(selected).toEqual(['right']);
  });
});

describe('Browser Runtime V3 native create-tab provenance', () => {
  test('prefers the structured stable ref and preserves exact assignment provenance', () => {
    const evidence = parseMacOsBrowserCreateTabBrokerResult({
      value: `window-42${nativeSeparator}tab-99`,
      ref: { windowId: 'window-42', tabId: 'tab-99' },
      navigation: {
        provenanceVersion: 1,
        requestedUrl: 'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
        assignmentAccepted: true,
        acceptedBy: 'chrome_applescript_url_set',
        observedUrlAfterAssignment: 'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
      },
    });
    expect(evidence).toEqual({
      ref: { windowId: 'window-42', tabId: 'tab-99' },
      refSource: 'structured',
      navigation: {
        provenanceVersion: 1,
        requestedUrl: 'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
        assignmentAccepted: true,
        acceptedBy: 'chrome_applescript_url_set',
        observedUrlAfterAssignment: 'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
      },
    });
    expect(
      nativeReplacementAssignmentProvenanceProvesTarget(
        evidence,
        'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
        { windowId: 'window-42', tabId: 'tab-99' },
      ),
    ).toBe(true);
  });

  test('keeps legacy value parsing compatible but insufficient for replacement authority', () => {
    const evidence = parseMacOsBrowserCreateTabBrokerResult({ value: `window-legacy${nativeSeparator}tab-legacy` });
    expect(evidence).toEqual({
      ref: { windowId: 'window-legacy', tabId: 'tab-legacy' },
      refSource: 'legacy_value',
    });
    expect(nativeReplacementAssignmentProvenanceProvesTarget(evidence, 'https://chatgpt.com/', evidence.ref)).toBe(
      false,
    );
  });

  test('fails replacement authority for mismatched request or stable ref', () => {
    const evidence = parseMacOsBrowserCreateTabBrokerResult({
      ref: { windowId: 'window-1', tabId: 'tab-2' },
      navigation: { provenanceVersion: 1, requestedUrl: 'https://chatgpt.com/c/exact', assignmentAccepted: true },
    });
    expect(
      nativeReplacementAssignmentProvenanceProvesTarget(evidence, 'https://chatgpt.com/c/other', evidence.ref),
    ).toBe(false);
    expect(
      nativeReplacementAssignmentProvenanceProvesTarget(evidence, 'https://chatgpt.com/c/exact/', evidence.ref),
    ).toBe(false);
    expect(
      nativeReplacementAssignmentProvenanceProvesTarget(evidence, 'https://chatgpt.com/c/exact', {
        windowId: 'window-1',
        tabId: 'tab-other',
      }),
    ).toBe(false);
  });

  test('accepts same-origin canonicalization only after exact assignment proof and never accepts wrong origin', () => {
    expect(
      nativeReplacementPostAssignmentUrlMatchesTarget(
        'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
        'https://www.tunemymusic.com/',
        true,
      ),
    ).toBe(true);
    expect(
      nativeReplacementPostAssignmentUrlMatchesTarget(
        'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
        'https://www.tunemymusic.com/',
        false,
      ),
    ).toBe(false);
    expect(
      nativeReplacementPostAssignmentUrlMatchesTarget(
        'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
        'https://example.com/',
        true,
      ),
    ).toBe(false);
  });

  test('rejects conflicting structured and legacy stable refs', () => {
    expect(() =>
      parseMacOsBrowserCreateTabBrokerResult({
        value: `legacy-window${nativeSeparator}legacy-tab`,
        ref: { windowId: 'window-1', tabId: 'tab-2' },
      }),
    ).toThrow('conflicting structured and legacy create-tab refs');
  });

  test('rejects malformed structured provenance instead of silently downgrading to legacy value', () => {
    expect(() =>
      parseMacOsBrowserCreateTabBrokerResult({
        value: `window-1${nativeSeparator}tab-2`,
        ref: { windowId: 'window-1', tabId: 'tab-2' },
        navigation: { provenanceVersion: 1, requestedUrl: 'https://chatgpt.com/', assignmentAccepted: false },
      }),
    ).toThrow('incomplete create-tab navigation provenance');
  });
});

describe('Browser explicit session resource classification', () => {
  test('lets open_page allocate a fresh explicit session identity while preserving existing-resource fencing', () => {
    expect(browserExplicitSessionRequiresExistingResource('open_page', 'fresh-session', false)).toBe(false);
    expect(browserExplicitSessionRequiresExistingResource('open_page', 'saved-session', true)).toBe(true);
    expect(browserExplicitSessionRequiresExistingResource('create_session', 'fresh-session', false)).toBe(false);
    expect(browserExplicitSessionRequiresExistingResource('navigate', 'missing-session', false)).toBe(true);
    expect(browserExplicitSessionRequiresExistingResource('open_page', undefined, false)).toBe(false);
  });
});

describe('Browser Runtime V3 retry fencing', () => {
  test('replays only observation actions after dispatch and fences unknown mutation outcomes', () => {
    for (const actionId of [
      'wait_for_load_state',
      'get_text',
      'query_selector',
      'verify_state',
      'screenshot',
      'wait_for_selector',
      'await_file_transfer',
    ]) {
      expect(browserActionCanReplayAfterDispatch(actionId)).toBe(true);
    }
    for (const actionId of [
      'open_page',
      'navigate',
      'reload',
      'go_back',
      'click',
      'fill',
      'press',
      'trusted_input',
      'dispatch_event',
      'attach_local_file',
    ]) {
      expect(browserActionCanReplayAfterDispatch(actionId)).toBe(false);
    }
    expect(browserActionCanReplayAfterDispatch('get_text', false)).toBe(false);
  });
});

describe('Browser Runtime V3 native replacement postconditions', () => {
  test('accepts same-origin canonical landing only for an HTTP(S) origin-root target', () => {
    expect(nativeReplacementUrlMatchesTarget('https://chatgpt.com/', 'https://chatgpt.com/?temporary-chat=true')).toBe(
      true,
    );
    expect(nativeReplacementUrlMatchesTarget('https://chatgpt.com/', 'https://chatgpt.com/c/new-session')).toBe(true);
    expect(nativeReplacementUrlMatchesTarget('https://chatgpt.com/', 'https://example.com/')).toBe(false);
  });

  test('keeps concrete resource targets fail-closed against same-origin path drift', () => {
    expect(nativeReplacementUrlMatchesTarget('https://chatgpt.com/c/exact', 'https://chatgpt.com/c/exact')).toBe(true);
    expect(nativeReplacementUrlMatchesTarget('https://chatgpt.com/c/exact', 'https://chatgpt.com/')).toBe(false);
    expect(nativeReplacementUrlMatchesTarget('https://chatgpt.com/c/exact', 'https://chatgpt.com/c/other')).toBe(false);
    expect(
      nativeReplacementUrlMatchesTarget('https://example.com/?mode=exact', 'https://example.com/?mode=other'),
    ).toBe(false);
  });

  test('does not accept transitional native URLs merely because DOM readyState is complete', () => {
    expect(nativeDomLoadStateSatisfied('domcontentloaded', 'complete', 'about:blank', true)).toBe(false);
    expect(nativeDomLoadStateSatisfied('domcontentloaded', 'complete', 'chrome://newtab/', true)).toBe(false);
    expect(nativeDomLoadStateSatisfied('domcontentloaded', 'interactive', 'https://chatgpt.com/', true)).toBe(true);
    expect(nativeDomLoadStateSatisfied('load', 'interactive', 'https://chatgpt.com/', true)).toBe(false);
    expect(nativeDomLoadStateSatisfied('load', 'complete', 'https://chatgpt.com/', true)).toBe(true);
    expect(nativeDomLoadStateSatisfied('domcontentloaded', 'complete', 'about:blank', false)).toBe(true);
  });

  test('settles a newly created exact native tab before reading identity', async () => {
    const calls: string[] = [];
    let url = 'chrome://newtab/';
    const identity = await settleNativeCreatedPageIdentity(
      {
        waitForLoadState: async (state, options) => {
          calls.push(`wait:${state}:${String(options?.timeout)}:${String(options?.requireHttpUrl)}`);
          url = 'https://chatgpt.com/';
        },
        identity: async () => {
          calls.push('identity');
          return { url, title: 'ChatGPT' };
        },
      },
      'domcontentloaded',
      1_234,
    );
    expect(calls).toEqual(['wait:domcontentloaded:1234:true', 'identity']);
    expect(identity.url).toBe('https://chatgpt.com/');
    expect(nativeReplacementUrlMatchesTarget('https://chatgpt.com/', identity.url)).toBe(true);
  });

  test('waits on the same replacement ref when it briefly preserves the previous URL', async () => {
    let identityReads = 0;
    const identity = await settleNativeCreatedPageIdentity(
      {
        waitForLoadState: async () => undefined,
        identity: async () => {
          identityReads += 1;
          return identityReads === 1
            ? { url: 'https://example.com/previous', title: 'Previous' }
            : { url: 'https://www.tunemymusic.com/transfer/spotify-to-apple-music', title: 'Tune My Music' };
        },
      },
      'domcontentloaded',
      25,
      {
        requestedUrl: 'https://www.tunemymusic.com/transfer/spotify-to-apple-music',
        previousUrl: 'https://example.com/previous',
      },
    );
    expect(identityReads).toBe(2);
    expect(
      nativeReplacementUrlMatchesTarget('https://www.tunemymusic.com/transfer/spotify-to-apple-music', identity.url),
    ).toBe(true);
  });

  test('still rejects a settled wrong HTTP target after native tab settlement', async () => {
    const identity = await settleNativeCreatedPageIdentity(
      {
        waitForLoadState: async () => undefined,
        identity: async () => ({ url: 'https://example.com/wrong', title: 'Wrong' }),
      },
      'domcontentloaded',
      1_000,
      {
        requestedUrl: 'https://example.com/exact',
        previousUrl: 'https://example.com/previous',
      },
    );
    expect(nativeReplacementUrlMatchesTarget('https://example.com/exact', identity.url)).toBe(false);
  });

  test('classifies replacement mismatch without exposing URL contents', () => {
    expect(
      nativeReplacementMismatchDiagnostic({
        requestedUrl: 'https://chatgpt.com/',
        actualUrl: 'https://example.com/previous',
        previousUrl: 'https://example.com/previous',
        obsoleteRef: { windowId: 'window-old', tabId: 'tab-old' },
        replacementRef: { windowId: 'window-old', tabId: 'tab-new' },
      }),
    ).toEqual({
      sameTargetOrigin: false,
      samePreviousOrigin: true,
      samePreviousUrl: true,
      sameTabRef: false,
      actualScheme: 'https',
    });
    expect(
      nativeReplacementMismatchDiagnostic({
        requestedUrl: 'https://chatgpt.com/',
        actualUrl: 'chrome://newtab/',
        previousUrl: 'https://example.com/previous',
        obsoleteRef: { windowId: 'window-old', tabId: 'tab-old' },
        replacementRef: { windowId: 'window-old', tabId: 'tab-old' },
      }),
    ).toEqual({
      sameTargetOrigin: false,
      samePreviousOrigin: false,
      samePreviousUrl: false,
      sameTabRef: true,
      actualScheme: 'chrome',
    });
  });
});

describe('Browser Runtime V3 routing', () => {
  test('executes the explicitly bound provider for the capability', async () => {
    const calls: string[] = [];
    const result = await executeBrowserRuntimeAction({
      runtimeKey: 'browser-v3:capability-routing',
      input: input('click', 'tx-capability'),
      providers: [
        provider({
          providerId: 'interactive',
          capabilities: ['dom.interact', 'browser.transaction'],
          execute: async () => {
            calls.push('interactive');
            return { provider: 'interactive' };
          },
        }),
      ],
    });
    expect(result).toEqual({ provider: 'interactive' });
    expect(calls).toEqual(['interactive']);
  });

  test('rejects multiple providers before executing a Browser action', async () => {
    const calls: string[] = [];
    await expect(
      executeBrowserRuntimeAction({
        runtimeKey: 'browser-v3:pre-action-reselect',
        input: input('click', 'tx-pre-action'),
        providers: [
          provider({
            providerId: 'preferred',
            capabilities: ['dom.interact', 'browser.transaction'],
            execute: async () => {
              calls.push('preferred');
              return {};
            },
          }),
          provider({
            providerId: 'alternate',
            capabilities: ['dom.interact', 'browser.transaction'],
            execute: async () => {
              calls.push('alternate');
              return {};
            },
          }),
        ],
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_PROVIDER_CARDINALITY_INVALID' });
    expect(calls).toEqual([]);
  });

  test('propagates unknown mutation outcome without retry or provider change', async () => {
    const calls: string[] = [];
    await expect(
      executeBrowserRuntimeAction({
        runtimeKey: 'browser-v3:no-blind-replay',
        input: input('click', 'tx-unknown-outcome'),
        providers: [
          provider({
            providerId: 'bound-provider',
            capabilities: ['dom.interact', 'browser.transaction'],
            execute: async () => {
              calls.push('bound-provider');
              throw new Error('unknown outcome after transport started');
            },
          }),
        ],
      }),
    ).rejects.toThrow('unknown outcome after transport started');
    expect(calls).toEqual(['bound-provider']);
  });

  test('preserves native browser broker timeout and contention identities for Supervisor retry spacing', async () => {
    const url = 'https://example.com/native-broker-failure';
    const metadata = ['false', url, 'Native Broker', '0', '0', '1200', '800', '7', '9', 'true', 'true'].join(
      nativeSeparator,
    );
    let code = 'BROWSER_AUTOMATION_TIMEOUT';
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        if (script.includes('execute targetTab javascript'))
          throw new Error(`${code}: bounded provider request failed`);
        return metadata;
      },
    });
    const attached = await reattachMacOsBrowserOwnedPage('vivaldi', { windowId: '7', tabId: '9' }, 1_000);
    for (const expectedCode of ['BROWSER_AUTOMATION_TIMEOUT', 'BROWSER_AUTOMATION_SERIALIZATION_BUSY']) {
      code = expectedCode;
      await expect(attached.page.evaluate('document.title')).rejects.toMatchObject({ code: expectedCode });
    }
  });

  test('forwards typed Desktop Operator Chrome process ambiguity, identity loss, and probe failure without generic retry', async () => {
    const url = 'https://example.com/native-chrome-process-guard';
    const metadata = ['false', url, 'Chrome Guard', '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(
      nativeSeparator,
    );
    let code = 'BROWSER_AUTOMATION_PROCESS_TARGET_AMBIGUOUS';
    let mutations = 0;
    // Computer -> Browser preserves the typed provider error, not an
    // arbitrary message substring from a failing AppleScript transport.
    const { AssistantPluginError } = await import('../../src/runtime/plugins/errors');
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        if (script.includes('execute targetTab javascript')) {
          mutations++;
          throw new AssistantPluginError(code, 'Provider refused Chrome process targeting', {
            retryable: code === 'BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE',
          });
        }
        return metadata;
      },
    });
    const attached = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    for (const expected of [
      'BROWSER_AUTOMATION_PROCESS_TARGET_AMBIGUOUS',
      'BROWSER_AUTOMATION_PROCESS_IDENTITY_LOST',
      'BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE',
      'BROWSER_AUTOMATION_NATIVE_EVENT_FAILED',
      'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN',
    ]) {
      code = expected;
      await expect(attached.page.evaluate('document.title')).rejects.toMatchObject({
        code: expected,
        retryable: expected === 'BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE',
        effectOutcome: expected === 'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN' ? 'outcome_unknown' : 'failed',
      });
    }
    expect(mutations).toBe(5);
  });

  test('reports native create_tab process-precondition and broker round-trip timings', async () => {
    const url = 'https://example.com/native-create-timing';
    const timings: MacOsBrowserAutomationTiming[] = [];
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      onAutomationTiming: (timing) => timings.push(timing),
      browserAutomationBroker: async (request) => {
        expect(request).toMatchObject({ action: 'create_tab', product: 'chrome', url });
        return {
          value: `7${nativeSeparator}10`,
          ref: { windowId: '7', tabId: '10' },
          navigation: { provenanceVersion: 1, requestedUrl: url, assignmentAccepted: true },
        };
      },
    });

    const created = await createMacOsBrowserOwnedPageForProduct('chrome', url, [], '7', 1_000);
    expect(created.page.creationEvidence()).toMatchObject({
      ref: { windowId: '7', tabId: '10' },
      refSource: 'structured',
      navigation: { provenanceVersion: 1, requestedUrl: url, assignmentAccepted: true },
    });
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({
      action: 'create_tab',
      product: 'chrome',
      windowId: '7',
      tabId: '10',
      dispatchKind: 'broker',
      outcome: 'succeeded',
    });
    expect(timings[0]?.processPreconditionMs).toBeGreaterThanOrEqual(0);
    expect(timings[0]?.brokerRoundTripMs).toBeGreaterThanOrEqual(0);
    expect(timings[0]?.testHookRoundTripMs).toBeUndefined();
  });

  test('records a failed create_tab precondition without dispatching the broker', async () => {
    const timings: MacOsBrowserAutomationTiming[] = [];
    let brokerCalls = 0;
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => false,
      onAutomationTiming: (timing) => timings.push(timing),
      browserAutomationBroker: async () => {
        brokerCalls += 1;
        return {};
      },
    });

    await expect(
      createMacOsBrowserOwnedPageForProduct('chrome', 'https://example.com/not-running', [], '7', 1_000),
    ).rejects.toMatchObject({ code: 'PLUGIN_BROWSER_NATIVE_APP_NOT_RUNNING' });
    expect(brokerCalls).toBe(0);
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({
      action: 'create_tab',
      dispatchKind: 'not_dispatched',
      outcome: 'failed',
      errorCode: 'PLUGIN_BROWSER_NATIVE_APP_NOT_RUNNING',
    });
    expect(timings[0]?.brokerRoundTripMs).toBeUndefined();
  });

  test('reports native Browser process-precondition and dispatch phase timings through the test hook', async () => {
    const url = 'https://example.com/native-phase-timing';
    const timings: MacOsBrowserAutomationTiming[] = [];
    const metadata = ['false', url, 'Native Timing', '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(
      nativeSeparator,
    );
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      onAutomationTiming: (timing) => timings.push(timing),
      runAppleScript: async (script) => {
        if (script.includes('execute targetTab javascript')) {
          return JSON.stringify({ ok: true, value: 'Native Timing', page: { url, title: 'Native Timing' } });
        }
        return metadata;
      },
    });

    const attached = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    await attached.page.evaluate('document.title');

    const sample = timings.filter((timing) => timing.action === 'execute_javascript').at(-1);
    expect(sample).toMatchObject({
      action: 'execute_javascript',
      product: 'chrome',
      windowId: '7',
      tabId: '9',
      dispatchKind: 'test_hook',
      outcome: 'succeeded',
    });
    expect(sample?.processPreconditionMs).toBeGreaterThanOrEqual(0);
    expect(sample?.testHookRoundTripMs).toBeGreaterThanOrEqual(0);
    expect(sample?.brokerRoundTripMs).toBeUndefined();
    expect(sample?.totalMs).toBeGreaterThanOrEqual(sample?.processPreconditionMs ?? 0);
  });

  test('uses a real idempotent click transition for macOS check and uncheck', async () => {
    const url = 'https://example.com/react-checkbox';
    const javaScriptCalls: string[] = [];
    const metadata = ['false', url, 'React Checkbox', '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(
      nativeSeparator,
    );

    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script, args) => {
        if (script.includes('execute targetTab javascript')) {
          javaScriptCalls.push(args[0] ?? '');
          return JSON.stringify({ ok: true, value: true, page: { url, title: 'React Checkbox' } });
        }
        return metadata;
      },
    });

    const attached = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    await attached.page.check('#controlled');
    await attached.page.uncheck('#controlled');

    expect(javaScriptCalls).toHaveLength(2);
    expect(javaScriptCalls[0]).toContain('element.checked !== true');
    expect(javaScriptCalls[0]).toContain('element.click()');
    expect(javaScriptCalls[0]).toContain('Requested checked state did not persist.');
    expect(javaScriptCalls[0]).not.toContain('element.checked = true');
    expect(javaScriptCalls[1]).toContain('element.checked !== false');
    expect(javaScriptCalls[1]).toContain('element.click()');
    expect(javaScriptCalls[1]).not.toContain('element.checked = false');
  });

  test('cold Chrome tab reattachment trusts exact tab ID and searches the saved window first', async () => {
    let inventoryReads = 0;
    let observedTabId = '9';
    const url = 'https://example.com/cold-exact';
    const metadataScripts: string[] = [];
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => {
        inventoryReads += 1;
        return {
          product: 'chrome',
          truncated: false,
          tabs: [{ windowId: '7', tabId: '9', active: false, url, title: 'Cold Exact' }],
        };
      },
      // A Chrome tab may move windows without changing its stable tab ID.
      runAppleScript: async (script) => {
        metadataScripts.push(script);
        return ['false', url, 'Cold Exact', '0', '0', '1200', '800', '99', observedTabId, 'false', 'false'].join(
          nativeSeparator,
        );
      },
    });

    const cold = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    expect(cold.page.tabRef()).toEqual({ windowId: '99', tabId: '9' });
    expect(inventoryReads).toBe(0);

    const metadataScript = metadataScripts[0] ?? '';
    const savedWindowLookup = metadataScript.indexOf('if ((id of candidateWindow) as text) is targetWindowId');
    const firstTabEnumeration = metadataScript.indexOf('repeat with candidateTab in tabs of candidateWindow');
    const movedWindowFallback = metadataScript.indexOf('if targetTab is missing value then');
    expect(metadataScript).toContain('set targetWindowId to "7"');
    expect(savedWindowLookup).toBeGreaterThan(-1);
    expect(firstTabEnumeration).toBeGreaterThan(savedWindowLookup);
    expect(movedWindowFallback).toBeGreaterThan(firstTabEnumeration);
    expect(metadataScript).toContain('is not targetWindowId');

    invalidateMacOsBrowserPageHandle('chrome', { windowId: '99', tabId: '9' });
    observedTabId = '10';
    await expect(reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000)).rejects.toMatchObject({
      code: 'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN',
      retryable: false,
    });
    expect(inventoryReads).toBe(0);
  });

  test('reattaches exact native tab after transient about blank metadata without replaying an action', async () => {
    let reads = 0;
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async () => {
        reads += 1;
        return [
          'false',
          reads === 1 ? 'about:blank' : 'https://chatgpt.com/',
          'ChatGPT',
          '0',
          '0',
          '1200',
          '800',
          '7',
          '9',
          'false',
          'false',
        ].join(nativeSeparator);
      },
    });
    const ref = { windowId: '7', tabId: '9' };
    const first = await reattachMacOsBrowserOwnedPage('chrome', ref, 1_000);
    expect(first.page.url()).toBe('about:blank');
    const next = await reattachMacOsBrowserOwnedPage('chrome', ref, 1_000);
    expect(next.page.url()).toBe('https://chatgpt.com/');
    expect(next.attachment.metadata.tabId).toBe(ref.tabId);
    expect(reads).toBe(2);
  });

  test('reuses one stable native tab handle without metadata or foreground preflight on the warm path', async () => {
    const metadataUrl = 'https://example.com/native-warm';
    const driftUrl = 'https://example.com/native-warm/drifted';
    let metadataCalls = 0;
    let javaScriptCalls = 0;
    let activationCalls = 0;
    const metadata = () =>
      ['false', metadataUrl, 'Native Warm', '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(nativeSeparator);

    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        if (script.includes('execute targetTab javascript')) {
          javaScriptCalls += 1;
          return JSON.stringify({ ok: true, value: 'warm-value', page: { url: driftUrl, title: 'Drifted' } });
        }
        if (script.includes('set active tab index of targetWindow')) activationCalls += 1;
        metadataCalls += 1;
        return metadata();
      },
    });

    const first = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    // A moved window keeps the same stable tab entity; warm lookup is keyed by product + tabId.
    const second = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '99', tabId: '9' }, 2_000);
    expect(second.page).toBe(first.page);
    expect(metadataCalls).toBe(1);

    expect(await second.page.evaluate<string>('document.body ? document.body.innerText : ""')).toBe('warm-value');
    expect(second.page.url()).toBe(driftUrl);
    expect(javaScriptCalls).toBe(1);
    expect(activationCalls).toBe(0);

    invalidateMacOsBrowserPageHandle('chrome', { windowId: '7', tabId: '9' });
    const third = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    expect(third.page).not.toBe(first.page);
    expect(metadataCalls).toBe(2);
  });

  test('process-bound Chrome DOM actions do not repeat a full tab inventory preflight', async () => {
    let inventoryReads = 0;
    let exactTabScripts = 0;
    const url = 'https://example.com/native-query';
    const metadata = ['false', url, 'Native Query', '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(
      nativeSeparator,
    );
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => {
        inventoryReads += 1;
        return {
          product: 'chrome',
          truncated: false,
          tabs: [{ windowId: '7', tabId: '9', active: false, url, title: 'Native Query' }],
        };
      },
      runAppleScript: async (script) => {
        if (script.includes('execute targetTab javascript')) {
          exactTabScripts += 1;
          expect(script).toContain('set targetTabId to "9"');
          return JSON.stringify({ ok: true, value: 'read-only-content', page: { url, title: 'Native Query' } });
        }
        return metadata;
      },
    });
    const attached = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    const beforeAction = inventoryReads;
    expect(await attached.page.evaluate<string>('document.body.innerText')).toBe('read-only-content');
    expect(inventoryReads - beforeAction).toBe(0);
    expect(exactTabScripts).toBe(1);
    expect(attached.page.tabRef()).toEqual({ windowId: '7', tabId: '9' });
  });

  test('native DOM text uses one bounded read-only receipt without tab-inventory preflight', async () => {
    const url = 'https://example.com/constrained-text';
    const title = 'Constrained Read';
    const metadata = ['false', url, title, '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(nativeSeparator);
    let inventoryReads = 0;
    let domReads = 0;
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => {
        inventoryReads += 1;
        return {
          product: 'chrome',
          truncated: false,
          tabs: [{ windowId: '7', tabId: '9', active: false, url, title }],
        };
      },
      runAppleScript: async (script, _args, timeoutMs) => {
        if (script.includes('execute targetTab javascript')) {
          domReads += 1;
          expect(timeoutMs).toBe(1_000);
          return JSON.stringify({ ok: true, value: 'constrained-content', page: { url, title } });
        }
        return metadata;
      },
    });
    const { page } = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    const afterAttach = inventoryReads;
    page.beginAction();
    expect(await page.readText('#main')).toBe('constrained-content');
    expect(await page.identity({ preferObservedDom: true })).toEqual({ url, title });
    expect(domReads).toBe(1);
    expect(inventoryReads).toBe(afterAttach);
  });

  test('native read identity reuses only the current DOM evaluation receipt', async () => {
    let nativeJsEvents = 0;
    const url = 'https://example.com/native-observed-identity';
    const title = 'Observed Native Page';
    const metadata = ['false', url, title, '0', '0', '1200', '800', '7', '9', 'false', 'false'].join(nativeSeparator);
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script, args) => {
        if (script.includes('execute targetTab javascript')) {
          nativeJsEvents += 1;
          return JSON.stringify({
            ok: true,
            value: args[0]?.includes('document.body.innerText') ? 'read-only-content' : { url, title },
            page: { url, title },
          });
        }
        return metadata;
      },
    });
    const { page } = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    page.beginAction();
    expect(await page.evaluate<string>('document.body.innerText')).toBe('read-only-content');
    expect(await page.identity({ preferObservedDom: true })).toEqual({ url, title });
    expect(nativeJsEvents).toBe(1);

    // Starting a new action discards the previous DOM receipt.
    page.beginAction();
    expect(await page.identity({ preferObservedDom: true })).toEqual({ url, title });
    expect(nativeJsEvents).toBe(2);

    // Mutation postconditions never consume the read-only fast-path receipt.
    page.beginAction();
    expect(await page.evaluate<string>('document.body.innerText')).toBe('read-only-content');
    expect(await page.identity()).toEqual({ url, title });
    expect(nativeJsEvents).toBe(4);
  });

  test('native mutation preflight consumes the same request timeout without dispatching after expiry', async () => {
    let preflightSlow = false;
    let reloadCalls = 0;
    const url = 'https://example.com/preflight-deadline';
    const metadata = ['true', url, '', '0', '0', '1200', '800', '7', '9', 'true', 'false'].join(nativeSeparator);
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => {
        if (preflightSlow) await new Promise((resolve) => setTimeout(resolve, 35));
        return {
          product: 'chrome',
          truncated: false,
          tabs: [{ windowId: '7', tabId: '9', active: true, url, title: '' }],
        };
      },
      runAppleScript: async (script) => {
        if (script.includes('reload targetTab')) reloadCalls += 1;
        return metadata;
      },
    });
    const { page } = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    preflightSlow = true;
    await expect(page.reload({ timeout: 10 })).rejects.toMatchObject({
      code: 'BROWSER_AUTOMATION_TIMEOUT',
      effectOutcome: 'failed',
    });
    expect(reloadCalls).toBe(0);
    expect(page.tabRef()).toEqual({ windowId: '7', tabId: '9' });
  });

  test('bound Chrome metadata uses exact provider identity without another global tab inventory', async () => {
    let inventoryReads = 0;
    let metadataTabId = '9';
    const url = 'https://example.com/exact-metadata';
    const metadata = () =>
      ['true', url, '', '0', '0', '1200', '800', '7', metadataTabId, 'true', 'false'].join(nativeSeparator);
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => {
        inventoryReads += 1;
        return {
          product: 'chrome',
          truncated: false,
          tabs: [{ windowId: '7', tabId: '9', active: true, url, title: 'Exact Metadata' }],
        };
      },
      runAppleScript: async () => metadata(),
    });
    const { page } = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    const readsAfterAttach = inventoryReads;
    expect(await page.foregroundState()).toEqual({ frontmost: true, active: true });
    expect(inventoryReads).toBe(readsAfterAttach);
    expect(page.tabRef()).toEqual({ windowId: '7', tabId: '9' });

    // The native provider's tab ID, not a prior inventory guess, is binding.
    metadataTabId = '10';
    await expect(page.foregroundState()).rejects.toMatchObject({
      code: 'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN',
      retryable: false,
    });
    expect(page.tabRef()).toEqual({ windowId: '7', tabId: '9' });
  });

  test('re-resolves a stable native tab immediately before activation after window topology drift', async () => {
    let currentWindowId = '7';
    let inventoryReads = 0;
    const activationScripts: string[] = [];
    const metadata = () =>
      [
        'true',
        'https://chatgpt.com/c/native-stable',
        'Native Stable',
        '0',
        '0',
        '1200',
        '800',
        currentWindowId,
        '9',
        'true',
        'false',
      ].join(nativeSeparator);

    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => {
        inventoryReads += 1;
        return {
          product: 'chrome',
          truncated: false,
          tabs: [
            {
              windowId: currentWindowId,
              tabId: '9',
              active: true,
              url: 'https://chatgpt.com/c/native-stable',
              title: 'Native Stable',
            },
          ],
        };
      },
      runAppleScript: async (script) => {
        if (script.includes('set active tab index of targetWindow')) {
          activationScripts.push(script);
          return '';
        }
        return metadata();
      },
    });

    const attached = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    currentWindowId = '99';
    const beforeActivationInventoryReads = inventoryReads;
    await attached.page.bringToFront();

    // The exact tab was resolved before activation; the targeted postcondition
    // must not repeat an expensive full-window Chrome inventory.
    expect(inventoryReads - beforeActivationInventoryReads).toBe(1);
    expect(activationScripts).toHaveLength(1);
    expect(activationScripts[0]).toContain('set targetTabId to "9"');
    expect(activationScripts[0]).not.toContain('first window whose id is');
    expect(attached.page.tabRef()).toEqual({ windowId: '99', tabId: '9' });
  });

  test('native activation shares its timeout across unique-tab preflight, dispatch and verification', async () => {
    const url = 'https://example.com/bounded-native-activation';
    let preflightWait = 0;
    let dispatchWait = 0;
    let activations = 0;
    let metadataReads = 0;
    const eventBudgets: number[] = [];
    const metadata = ['true', url, 'Bounded activation', '0', '0', '1200', '800', '7', '9', 'true', 'false'].join(
      nativeSeparator,
    );
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => {
        if (preflightWait) await new Promise((resolve) => setTimeout(resolve, preflightWait));
        return {
          product: 'chrome',
          truncated: false,
          tabs: [{ windowId: '7', tabId: '9', active: true, url, title: 'Bounded activation' }],
        };
      },
      runAppleScript: async (script, _args, budget) => {
        eventBudgets.push(budget);
        if (script.includes('set active tab index of targetWindow')) {
          activations += 1;
          if (dispatchWait) await new Promise((resolve) => setTimeout(resolve, dispatchWait));
          return '';
        }
        metadataReads += 1;
        return metadata;
      },
    });
    const ref = { windowId: '7', tabId: '9' };
    preflightWait = 40;
    await expect(activateMacOsBrowserOwnedTab('chrome', ref, 10)).rejects.toMatchObject({
      code: 'BROWSER_AUTOMATION_TIMEOUT',
      effectOutcome: 'failed',
      retryable: true,
    });
    expect(activations).toBe(0);
    expect(metadataReads).toBe(0);
    preflightWait = 0;
    dispatchWait = 40;
    await expect(activateMacOsBrowserOwnedTab('chrome', ref, 10)).rejects.toMatchObject({
      code: 'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN',
      effectOutcome: 'outcome_unknown',
      retryable: false,
    });
    expect(activations).toBe(1);
    expect(metadataReads).toBe(0);
    preflightWait = 25;
    dispatchWait = 25;
    eventBudgets.length = 0;
    const observed = await activateMacOsBrowserOwnedTab('chrome', ref, 1_000);
    expect(observed).toMatchObject({ tabId: '9', active: true, frontmost: true });
    expect(eventBudgets).toHaveLength(2);
    expect(eventBudgets[0]).toBeLessThan(1_000);
    expect(eventBudgets[1]).toBeLessThan(eventBudgets[0]!);
    expect(activations).toBe(2);
    expect(metadataReads).toBe(1);
  });

  test('trusted native input preserves one preflight inventory and exact targeted post-input metadata', async () => {
    let currentWindowId = '7';
    let inventoryReads = 0;
    const trustedTargets: string[] = [];
    const metadata = () =>
      [
        'true',
        'https://example.com/native-trusted',
        'Trusted Native',
        '0',
        '0',
        '1200',
        '800',
        currentWindowId,
        '9',
        'true',
        'false',
      ].join(nativeSeparator);

    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => {
        inventoryReads += 1;
        return {
          product: 'chrome',
          truncated: false,
          tabs: [
            {
              windowId: currentWindowId,
              tabId: '9',
              active: true,
              url: 'https://example.com/native-trusted',
              title: 'Trusted Native',
            },
          ],
        };
      },
      runAppleScript: async () => metadata(),
      trustedInput: async (request) => {
        trustedTargets.push(`${request.ref.windowId}:${request.ref.tabId}`);
      },
    });

    const attached = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    currentWindowId = '99';
    const beforeInput = inventoryReads;
    await attached.page.trustedInput({ kind: 'click', x: 15, y: 20, button: 'left', clickCount: 1 });

    expect(inventoryReads - beforeInput).toBe(1);
    expect(trustedTargets).toEqual(['99:9']);
    expect(attached.page.tabRef()).toEqual({ windowId: '99', tabId: '9' });
  });

  test('fails closed before activation when live native tab identity cannot be proven', async () => {
    let ambiguous = false;
    let activationCalls = 0;
    const metadata = () =>
      [
        'true',
        'https://chatgpt.com/c/native-ambiguous',
        'Native Ambiguous',
        '0',
        '0',
        '1200',
        '800',
        '7',
        '9',
        'true',
        'false',
      ].join(nativeSeparator);

    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      tabInventory: async () => ({
        product: 'chrome',
        truncated: false,
        tabs: ambiguous
          ? [
              {
                windowId: '7',
                tabId: '9',
                active: true,
                url: 'https://chatgpt.com/c/native-ambiguous',
                title: 'Native Ambiguous',
              },
              { windowId: '99', tabId: '9', active: false, url: 'https://example.com/', title: 'Other' },
            ]
          : [
              {
                windowId: '7',
                tabId: '9',
                active: true,
                url: 'https://chatgpt.com/c/native-ambiguous',
                title: 'Native Ambiguous',
              },
            ],
      }),
      runAppleScript: async (script) => {
        if (script.includes('set active tab index of targetWindow')) activationCalls += 1;
        return metadata();
      },
    });

    const attached = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    ambiguous = true;
    await expect(attached.page.bringToFront()).rejects.toThrow('PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN');
    expect(activationCalls).toBe(0);
  });

  test('keeps warm providers valid until an explicit invalidation boundary', async () => {
    const runtimeKey = 'browser-v3:warm-generation';
    let revalidations = 0;
    let executions = 0;
    const warmProvider = provider({
      providerId: 'warm-read',
      capabilities: ['dom.read', 'browser.transaction', 'browser.persistent_handle'],
      revalidate: () => {
        revalidations += 1;
      },
      execute: async () => {
        executions += 1;
        return { executions };
      },
    });

    await executeBrowserRuntimeAction({ runtimeKey, input: input('get_text', 'tx-warm-1'), providers: [warmProvider] });
    await executeBrowserRuntimeAction({ runtimeKey, input: input('get_text', 'tx-warm-2'), providers: [warmProvider] });
    expect(revalidations).toBe(0);
    expect(executions).toBe(2);

    invalidateBrowserRuntime(runtimeKey, 'runtime_restart');
    await executeBrowserRuntimeAction({ runtimeKey, input: input('get_text', 'tx-warm-3'), providers: [warmProvider] });
    expect(revalidations).toBe(1);
    expect(executions).toBe(3);
  });

  test('can read stable tab inventory without the optional frontmost inspection', async () => {
    const scripts: string[] = [];
    const fieldSeparator = String.fromCharCode(31);
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        scripts.push(script);
        if (script.includes('set targetWindow to front window')) {
          throw new Error('frontmost inspection must not run');
        }
        return [
          'false',
          ['7', '9', 'false', 'false', 'https://chatgpt.com/c/stable-inventory', 'ChatGPT'].join(fieldSeparator),
        ].join(nativeSeparator);
      },
    });

    const inventory = await listMacOsBrowserTabs('vivaldi', 1_000, { correctFrontmost: false });
    expect(inventory).toEqual({
      product: 'vivaldi',
      truncated: false,
      tabs: [
        {
          windowId: '7',
          tabId: '9',
          active: false,
          frontmost: false,
          url: 'https://chatgpt.com/c/stable-inventory',
          title: 'ChatGPT',
        },
      ],
    });
    expect(scripts).toHaveLength(1);
    // The explicit background window is the creation target; do not
    // reassign it to front window inside the create script.
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        scripts.push(script);
        return `7${nativeSeparator}10`;
      },
    });
    await createMacOsBrowserOwnedPageForProduct('vivaldi', 'https://chatgpt.com/', [], '7', 1_000);
    const creationScript = scripts.at(-1) ?? '';
    expect(creationScript).toContain('set preferredWindowId to "7"');
    expect(creationScript).toContain('if preferredWindowId is not "" and targetWindow is missing value then error');
    expect(creationScript).not.toContain('else\n  set targetWindow to front window');
  });

  test('never compiles an Apple Events browser script for a browser that is not already running', async () => {
    const scripts: string[] = [];
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => false,
      runAppleScript: async (script) => {
        scripts.push(script);
        return '';
      },
    });

    // `tell application` starts an application that is not running while the
    // script is compiled, so an inventory attempt must fail before any script
    // reaches the browser.
    await expect(listMacOsBrowserTabs('chrome', 1_000)).rejects.toThrow('PLUGIN_BROWSER_NATIVE_APP_NOT_RUNNING');
    expect(scripts).toEqual([]);
  });

  test('fails closed when the browser application is not installed instead of substituting a product', async () => {
    const scripts: string[] = [];
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => false,
      processRunning: async () => true,
      runAppleScript: async (script) => {
        scripts.push(script);
        return '';
      },
    });

    await expect(listMacOsBrowserTabs('vivaldi', 1_000)).rejects.toThrow('PLUGIN_BROWSER_NATIVE_APP_NOT_INSTALLED');
    expect(scripts).toEqual([]);
  });
});

test('interactive snapshot measures select text, caret clearance, label offset and scroll overflow using the existing DOM owner', () => {
  const select = {
    tagName: 'SELECT',
    nodeType: 1,
    id: 'language',
    disabled: false,
    innerText: '',
    textContent: '',
    selectedOptions: [{ textContent: 'A very long option label' }],
    clientWidth: 136,
    scrollWidth: 164,
    clientHeight: 34,
    scrollHeight: 34,
    isContentEditable: false,
    parentElement: { tagName: 'DIV' },
    previousElementSibling: null,
    getAttribute: (name: string) => (name === 'aria-label' ? 'Language' : null),
    getBoundingClientRect: () => ({ left: 200, top: 90, width: 140, height: 34, right: 340, bottom: 124 }),
    querySelectorAll: () => [],
    labels: [{ getBoundingClientRect: () => ({ top: 96, height: 16 }) }],
  };
  const style = {
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    paddingLeft: '10px',
    paddingRight: '9px',
    paddingTop: '4px',
    paddingBottom: '4px',
    borderLeftWidth: '1px',
    borderRightWidth: '1px',
    appearance: 'none',
    backgroundImage: 'url("chevron-down.svg")',
    font: '12px system-ui',
    whiteSpace: 'nowrap',
    textAlign: 'start',
    getPropertyValue: (name: string) =>
      ({ '--select-arrow-offset': '4px', '--select-arrow-size': '12px' })[name as '--select-arrow-offset'] ?? '',
  };
  const script = browserInteractiveSnapshotScript(5);
  const result = runInNewContext(script, {
    window: { innerWidth: 1024, innerHeight: 768, scrollX: 0, scrollY: 0, devicePixelRatio: 1 },
    document: {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll: (selector: string) => (selector.includes(',') || selector === '#language' ? [select] : []),
      createElement: () => ({
        getContext: () => ({ font: '', measureText: (text: string) => ({ width: text.length * 7 }) }),
      }),
    },
    getComputedStyle: (element: unknown) =>
      element === select
        ? style
        : { display: 'flex', alignItems: 'center', justifyContent: 'space-between', rowGap: '6px', columnGap: '12px' },
    CSS: { escape: (value: string) => value },
  }) as { elements: Array<Record<string, any>>; geometryVersion: number };
  expect(result.geometryVersion).toBe(1);
  expect(result.elements).toHaveLength(1);
  const el = result.elements[0]!;
  expect(el.bounds).toMatchObject({ x: 200, y: 90, width: 140, height: 34 });
  expect(el.layout.padding).toEqual({ left: 10, right: 9, top: 4, bottom: 4 });
  expect(el.layout.horizontalOverflow).toBe(true);
  expect(el.layout.labelCenterDeltaY).toBe(-3);
  expect(el.layout.parentLayout).toMatchObject({ display: 'flex', alignItems: 'center', rowGap: 6, columnGap: 12 });
  expect(el.layout.select).toMatchObject({
    appearance: 'none',
    caretRightInset: 4,
    caretSize: 12,
    extraTextClearance: -7,
    selectedTextFits: false,
  });
  expect(el.layout.review).toContain('select-caret-edge-inset');
  expect(el.layout.review).toContain('select-caret-text-clearance');
  expect(el.layout.review).toContain('selected-text-clipped');
  // Correct inset and short text: advisory review is empty.
  style.paddingRight = '36px';
  select.selectedOptions[0]!.textContent = 'Short';
  style.getPropertyValue = (name: string) =>
    ({ '--select-arrow-offset': '14px', '--select-arrow-size': '12px' })[name as '--select-arrow-offset'] ?? '';
  const corrected = runInNewContext(script, {
    window: { innerWidth: 1024, innerHeight: 768, devicePixelRatio: 1 },
    document: {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll: (selector: string) => (selector.includes(',') || selector === '#language' ? [select] : []),
      createElement: () => ({
        getContext: () => ({ font: '', measureText: (text: string) => ({ width: text.length * 7 }) }),
      }),
    },
    getComputedStyle: (element: unknown) =>
      element === select
        ? style
        : { display: 'flex', alignItems: 'center', justifyContent: 'space-between', rowGap: '6px', columnGap: '12px' },
    CSS: { escape: (value: string) => value },
  }) as { elements: Array<Record<string, any>> };
  expect(corrected.elements[0]!.layout.select).toMatchObject({
    caretRightInset: 14,
    caretSize: 12,
    extraTextClearance: 10,
    selectedTextFits: true,
  });
  expect(corrected.elements[0]!.layout.review).toEqual([]);
  // Native browser arrows cannot be measured from CSS variables; never invent clearance.
  style.appearance = 'auto';
  const native = runInNewContext(script, {
    window: { innerWidth: 1024, innerHeight: 768, devicePixelRatio: 1 },
    document: {
      documentElement: { clientWidth: 1024, clientHeight: 768 },
      querySelectorAll: (selector: string) => (selector.includes(',') || selector === '#language' ? [select] : []),
      createElement: () => ({
        getContext: () => ({ font: '', measureText: (text: string) => ({ width: text.length * 7 }) }),
      }),
    },
    getComputedStyle: (element: unknown) =>
      element === select
        ? style
        : { display: 'flex', alignItems: 'center', justifyContent: 'space-between', rowGap: '6px', columnGap: '12px' },
    CSS: { escape: (value: string) => value },
  }) as { elements: Array<Record<string, any>> };
  expect(native.elements[0]!.layout.review).toContain('select-caret-unmeasured');
});

describe('Native Browser mutation batching', () => {
  test('runs contiguous fill, click and press steps in one exact-tab JavaScript evaluation', async () => {
    const calls: Array<{ script: string; args: string[] }> = [];
    const metadata = [
      'false',
      'https://example.com/',
      'Example',
      '0',
      '0',
      '900',
      '600',
      '7',
      '9',
      'false',
      'false',
    ].join(nativeSeparator);
    const batchResult: {
      completed: Array<{ index: number; action: 'fill' | 'click' | 'press'; selector: string; durationMs: number }>;
    } = {
      completed: [
        { index: 0, action: 'fill', selector: '#task', durationMs: 0.2 },
        { index: 1, action: 'click', selector: '#add', durationMs: 0.3 },
        { index: 2, action: 'press', selector: '#task', durationMs: 0.1 },
      ],
    };
    setMacOsBrowserRuntimeHooksForTest({
      platform: 'darwin',
      appExists: () => true,
      processRunning: async () => true,
      runAppleScript: async (script, args) => {
        calls.push({ script, args });
        if (script.includes('return (frontmost as text)')) return metadata;
        return JSON.stringify({
          ok: true,
          value: batchResult,
          page: { url: 'https://example.com/', title: 'Example' },
        });
      },
    });

    const { page } = await reattachMacOsBrowserOwnedPage('chrome', { windowId: '7', tabId: '9' }, 1_000);
    const result = await page.runMutationSteps([
      { index: 0, action: 'fill', selector: '#task', text: 'first' },
      { index: 1, action: 'click', selector: '#add' },
      { index: 2, action: 'press', selector: '#task', key: 'Enter' },
    ]);

    expect(result).toEqual(batchResult);
    const evaluations = calls.filter((call) => call.script.includes('execute targetTab javascript javascriptSource'));
    expect(evaluations).toHaveLength(1);
    const source = evaluations[0]!.args[0]!;
    expect(source.indexOf('document.querySelector("#task")')).toBeLessThan(
      source.indexOf('document.querySelector("#add")'),
    );
    expect(source).toContain("new Event('input', { bubbles: true })");
    expect(source).toContain("new KeyboardEvent('keydown', init)");
    expect(source).toContain('element.click()');
  });
});
