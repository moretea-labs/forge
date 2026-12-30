import type { BrowserProviderCapability } from '../../../packages/plugin-runtime/browser/runtime-contract';
import {
  callClientBrowserRpc,
  probeClientBrowserHost,
  type ClientBrowserHostManifest,
} from './browser-client-webview-client';
import { buildBrowserAuthHints, type BrowserAuthHints } from './browser-auth-discovery';
import { browserInteractiveSnapshotScript, EXTRACTION_SCRIPTS } from './browser-dom-scripts';

export const CLIENT_WEBVIEW_CAPABILITIES: readonly BrowserProviderCapability[] = [
  'dom.read',
  'dom.interact',
  'browser.screenshot',
  'browser.transaction',
  'browser.persistent_handle',
] as const;

/**
 * Actions directly supported by the native Forge Client WKWebView host.
 * Actions requiring OS-level trusted input (`trusted_input`, `autofill_*`),
 * silent file attachment (`attach_local_file`), or Chrome extensions remain
 * routed to the background Playwright provider.
 */
export const CLIENT_WEBVIEW_SUPPORTED_ACTIONS = new Set<string>([
  'list_native_tabs',
  'open_page',
  'navigate',
  'reload',
  'go_back',
  'wait_for_load_state',
  'wait_for_selector',
  'get_text',
  'get_html',
  'query_selector',
  'query_all',
  'get_attribute',
  'extract_links',
  'extract_tables',
  'extract_forms',
  'snapshot_interactive',
  'get_console_errors',
  'get_failed_requests',
  'screenshot',
  'click',
  'click_text',
  'double_click',
  'hover',
  'focus',
  'fill',
  'type',
  'press',
  'select_option',
  'check',
  'uncheck',
  'request_human_handoff',
  'get_handoff_status',
  'resolve_handoff',
  'close_page',
  'activate_page',
  'clear_session',
  'list_frames',
  'dispatch_event',
  'keyboard_shortcut',
  'await_file_transfer',
  'get_dialogs',
  'set_dialog_handler',
  'find_in_page',
  'set_viewport',
  'export_pdf',
  'scroll',
  'wait_for_url',
  'wait_for_function',
  'extract_article',
  'set_control_state',
]);

export function supportsClientWebViewAction(actionId: string): boolean {
  return CLIENT_WEBVIEW_SUPPORTED_ACTIONS.has(actionId);
}

export type ClientWebViewControlState = 'idle' | 'agent_running' | 'awaiting_handoff';

const VALID_CONTROL_STATES = new Set<string>(['idle', 'agent_running', 'awaiting_handoff']);

export interface ClientWebViewActionInput {
  actionId: string;
  args: Record<string, unknown>;
  controllerHome?: string;
  manifest?: ClientBrowserHostManifest;
  manifestPath?: string;
}

function resolveTabAuthHints(
  controllerHome: string | undefined,
  urlOrTab: unknown,
): BrowserAuthHints | undefined {
  if (!controllerHome) return undefined;
  const rawUrl =
    typeof urlOrTab === 'string'
      ? urlOrTab
      : urlOrTab && typeof urlOrTab === 'object' && typeof (urlOrTab as Record<string, unknown>).url === 'string'
        ? String((urlOrTab as Record<string, unknown>).url)
        : '';
  if (!rawUrl) return undefined;
  return buildBrowserAuthHints({
    controllerHome,
    url: rawUrl,
    browserProvider: 'forge-client-webview',
  });
}

function toPublicAuthHintsPayload(authHints: BrowserAuthHints): Record<string, unknown> {
  return {
    detectedAuthPage: authHints.detectedAuthPage,
    origin: authHints.origin,
    browserProvider: authHints.browserProvider,
    localVault: {
      nativeOwnerAttached: authHints.localVault.nativeOwnerAttached,
      unlocked: authHints.localVault.unlocked,
    },
    matchingGrants: authHints.matchingGrants.map((grant) => ({
      provider: grant.provider,
      accountBound: grant.accountBound,
      ...(grant.account ? { account: grant.account } : {}),
      expiresAt: grant.expiresAt,
    })),
    recommendedAction: authHints.recommendedAction,
    requiresHumanSubmitConfirmation: authHints.requiresHumanSubmitConfirmation,
    handoffRecommended: authHints.handoffRecommended,
    guidance: authHints.guidance,
    ...(authHints.grantLookupError ? { grantLookupError: authHints.grantLookupError } : {}),
  };
}

async function syncTabAuthHintsBestEffort(input: {
  rpc: <T = unknown>(method: string, params: Record<string, unknown>) => Promise<T>;
  tab: Record<string, unknown>;
  fallbackTabId: string;
  authHints: BrowserAuthHints | undefined;
}): Promise<Record<string, unknown>> {
  const effectiveTabId =
    typeof input.tab.id === 'string' && input.tab.id.trim() ? input.tab.id.trim() : input.fallbackTabId;
  if (!effectiveTabId) return input.tab;
  const shouldClear = !input.authHints && input.tab.authHints != null;
  if (!input.authHints && !shouldClear) return input.tab;
  try {
    return await input.rpc<Record<string, unknown>>('tab.set_auth_hints', {
      tabId: effectiveTabId,
      authHints: input.authHints ? toPublicAuthHintsPayload(input.authHints) : null,
    });
  } catch {
    return input.tab;
  }
}

async function maybeAutoHandoffOnAuth(input: {
  rpc: <T = unknown>(method: string, params: Record<string, unknown>) => Promise<T>;
  args: Record<string, unknown>;
  tab: Record<string, unknown>;
  fallbackTabId: string;
  authHints: BrowserAuthHints | undefined;
}): Promise<{ tab: Record<string, unknown>; handoffReceipt?: Record<string, unknown> }> {
  if (input.args.auto_handoff_on_auth !== true || !input.authHints?.handoffRecommended) {
    return { tab: input.tab };
  }
  const effectiveTabId =
    typeof input.tab.id === 'string' && input.tab.id.trim() ? input.tab.id.trim() : input.fallbackTabId;
  if (!effectiveTabId) return { tab: input.tab };
  const reason =
    typeof input.args.handoff_reason === 'string' && input.args.handoff_reason.trim()
      ? input.args.handoff_reason.trim()
      : `检测到未登录页面（${input.authHints.origin}），请人工完成登录后继续流程`;
  const resumeAction =
    typeof input.args.resume_action === 'string' && input.args.resume_action.trim()
      ? input.args.resume_action.trim()
      : undefined;
  const handedOffTab = await input.rpc<Record<string, unknown>>('handoff.request', {
    tabId: effectiveTabId,
    reason,
    ...(input.authHints ? { authHints: toPublicAuthHintsPayload(input.authHints) } : {}),
  });
  return {
    tab: handedOffTab,
    handoffReceipt: {
      tabId: effectiveTabId,
      origin: input.authHints.origin,
      reason,
      controlState: typeof handedOffTab.controlState === 'string' ? handedOffTab.controlState : 'awaiting_handoff',
      requiresHumanSubmitConfirmation: input.authHints.requiresHumanSubmitConfirmation,
      resumeAfterHandoff: true,
      ...(resumeAction ? { resumeAction } : {}),
      requestedAt: new Date().toISOString(),
    },
  };
}

export async function setClientWebViewControlState(input: {
  tabId: string;
  state: ClientWebViewControlState;
  manifest?: ClientBrowserHostManifest;
  manifestPath?: string;
}): Promise<Record<string, unknown>> {
  const manifest = input.manifest ?? (await probeClientBrowserHost({ manifestPath: input.manifestPath }))?.manifest;
  if (!manifest) {
    throw new Error('CLIENT_BROWSER_HOST_UNAVAILABLE');
  }
  if (!VALID_CONTROL_STATES.has(input.state)) {
    throw new Error(`CLIENT_WEBVIEW_INVALID_CONTROL_STATE:${input.state}`);
  }
  const tab = await callClientBrowserRpc<Record<string, unknown>>(
    'tab.set_control_state',
    { tabId: input.tabId, state: input.state },
    { manifest },
  );
  return { ok: true, provider: 'forge-client-webview', tab };
}

export async function executeClientWebViewAction(input: ClientWebViewActionInput): Promise<Record<string, unknown>> {
  const manifest = input.manifest ?? (await probeClientBrowserHost({ manifestPath: input.manifestPath }))?.manifest;
  if (!manifest) {
    throw new Error('CLIENT_BROWSER_HOST_UNAVAILABLE');
  }

  const rpc = <T = unknown>(method: string, params: Record<string, unknown>) =>
    callClientBrowserRpc<T>(method, params, { manifest });

  const args = input.args;
  const tabId =
    typeof args.tab_id === 'string' && args.tab_id.trim()
      ? args.tab_id.trim()
      : typeof args.session_id === 'string' && args.session_id.trim()
        ? args.session_id.trim()
        : '';

  switch (input.actionId) {
    case 'list_native_tabs': {
      const tabs = await rpc<unknown[]>('tab.list', {});
      return { ok: true, provider: 'forge-client-webview', tabs };
    }
    case 'open_page': {
      const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : 'about:blank';
      const background = args.background !== false;
      const profile = typeof args.profile === 'string' && args.profile.trim() ? args.profile.trim() : undefined;
      const tab = await rpc<Record<string, unknown>>('tab.open', {
        url,
        background,
        ...(profile ? { profile } : {}),
      });
      const authHints = resolveTabAuthHints(input.controllerHome, tab) ?? resolveTabAuthHints(input.controllerHome, url);
      const handoff = await maybeAutoHandoffOnAuth({ rpc, args, tab, fallbackTabId: tabId, authHints });
      const syncedTab = handoff.handoffReceipt
        ? handoff.tab
        : await syncTabAuthHintsBestEffort({ rpc, tab: handoff.tab, fallbackTabId: tabId, authHints });
      return {
        ok: true,
        provider: 'forge-client-webview',
        tab: syncedTab,
        ...(authHints ? { authHints } : {}),
        ...(handoff.handoffReceipt ? { handoffReceipt: handoff.handoffReceipt } : {}),
      };
    }
    case 'navigate': {
      const url = String(args.url ?? '');
      const waitUntil = typeof args.wait_until === 'string' ? args.wait_until : 'load';
      const tab = await rpc<Record<string, unknown>>('page.navigate', { tabId, url, waitUntil });
      const authHints = resolveTabAuthHints(input.controllerHome, tab) ?? resolveTabAuthHints(input.controllerHome, url);
      const handoff = await maybeAutoHandoffOnAuth({ rpc, args, tab, fallbackTabId: tabId, authHints });
      const syncedTab = handoff.handoffReceipt
        ? handoff.tab
        : await syncTabAuthHintsBestEffort({ rpc, tab: handoff.tab, fallbackTabId: tabId, authHints });
      return {
        ok: true,
        provider: 'forge-client-webview',
        tab: syncedTab,
        ...(authHints ? { authHints } : {}),
        ...(handoff.handoffReceipt ? { handoffReceipt: handoff.handoffReceipt } : {}),
      };
    }
    case 'reload': {
      const tab = await rpc<Record<string, unknown>>('page.reload', { tabId });
      const authHints = resolveTabAuthHints(input.controllerHome, tab);
      const syncedTab = await syncTabAuthHintsBestEffort({ rpc, tab, fallbackTabId: tabId, authHints });
      return { ok: true, provider: 'forge-client-webview', tab: syncedTab, ...(authHints ? { authHints } : {}) };
    }
    case 'go_back': {
      const tab = await rpc<Record<string, unknown>>('page.go_back', { tabId });
      const authHints = resolveTabAuthHints(input.controllerHome, tab);
      const syncedTab = await syncTabAuthHintsBestEffort({ rpc, tab, fallbackTabId: tabId, authHints });
      return { ok: true, provider: 'forge-client-webview', tab: syncedTab, ...(authHints ? { authHints } : {}) };
    }
    case 'wait_for_load_state': {
      const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 15_000;
      const tab = await rpc<Record<string, unknown>>('page.wait_for_load', { tabId, timeoutMs });
      const authHints = resolveTabAuthHints(input.controllerHome, tab);
      const syncedTab = await syncTabAuthHintsBestEffort({ rpc, tab, fallbackTabId: tabId, authHints });
      return { ok: true, provider: 'forge-client-webview', tab: syncedTab, ...(authHints ? { authHints } : {}) };
    }
    case 'wait_for_selector': {
      const selector = String(args.selector ?? '');
      const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 10_000;
      const requireVisible = args.state === 'visible';
      const res = await rpc<Record<string, unknown>>('page.wait_for_selector', {
        tabId,
        selector,
        timeoutMs,
        requireVisible,
      });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'query_selector':
    case 'query_all':
    case 'get_attribute': {
      const selector = String(args.selector ?? '');
      const attribute = typeof args.attribute === 'string' ? args.attribute : undefined;
      const limit = typeof args.limit === 'number' ? args.limit : 50;
      const res = await rpc<Record<string, unknown>>('page.query', {
        tabId,
        mode: input.actionId,
        selector,
        ...(attribute ? { attribute } : {}),
        limit,
      });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'get_text': {
      const maxChars = typeof args.max_chars === 'number' ? Math.max(100, args.max_chars) : 20_000;
      const res = await rpc<{ value: string }>('page.eval', {
        tabId,
        script: `return (document.body ? document.body.innerText : '').slice(0, ${maxChars});`,
      });
      return { ok: true, provider: 'forge-client-webview', text: res.value ?? '' };
    }
    case 'get_html': {
      const maxChars = typeof args.max_chars === 'number' ? Math.max(100, args.max_chars) : 40_000;
      const res = await rpc<{ value: string }>('page.eval', {
        tabId,
        script: `return (document.documentElement ? document.documentElement.outerHTML : '').slice(0, ${maxChars});`,
      });
      return { ok: true, provider: 'forge-client-webview', html: res.value ?? '' };
    }
    case 'extract_links':
    case 'extract_tables':
    case 'extract_forms': {
      const kind = input.actionId.replace('extract_', '') as 'links' | 'tables' | 'forms';
      const script = `return (${EXTRACTION_SCRIPTS[kind]})();`;
      const res = await rpc<{ value: unknown }>('page.eval', { tabId, script });
      return { ok: true, provider: 'forge-client-webview', [kind]: res.value };
    }
    case 'snapshot_interactive': {
      const limit = typeof args.limit === 'number' ? args.limit : 80;
      const script = `return (${browserInteractiveSnapshotScript(limit)})();`;
      const res = await rpc<{ value: unknown }>('page.eval', { tabId, script });
      return { ok: true, provider: 'forge-client-webview', snapshot: res.value };
    }
    case 'get_console_errors':
    case 'get_failed_requests': {
      const all = await rpc<Array<{ kind?: string }>>('page.diagnostics', { tabId });
      const wanted = input.actionId === 'get_console_errors' ? 'console_error' : 'failed_request';
      return {
        ok: true,
        provider: 'forge-client-webview',
        items: (all ?? []).filter((entry) => entry.kind === wanted),
      };
    }
    case 'screenshot': {
      const selector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined;
      const shot = await rpc<{ mimeType: string; dataBase64: string }>('page.screenshot', {
        tabId,
        ...(selector ? { selector } : {}),
      });
      return { ok: true, provider: 'forge-client-webview', ...shot };
    }
    case 'click':
    case 'click_text':
    case 'double_click':
    case 'hover':
    case 'focus':
    case 'fill':
    case 'type':
    case 'press':
    case 'select_option':
    case 'check':
    case 'uncheck': {
      const selector = typeof args.selector === 'string' ? args.selector : '';
      const rawVal = args.value ?? args.text ?? args.key;
      const value = rawVal !== undefined ? String(rawVal) : undefined;
      const result = await rpc<Record<string, unknown>>('page.interact', {
        tabId,
        action: input.actionId,
        selector,
        ...(value !== undefined ? { value } : {}),
      });
      return { ok: true, provider: 'forge-client-webview', ...result };
    }
    case 'request_human_handoff': {
      const reason = typeof args.reason === 'string' ? args.reason : '需要人工完成登录或验证';
      const resumeAction =
        typeof args.resume_action === 'string' && args.resume_action.trim() ? args.resume_action.trim() : undefined;
      let authHints: BrowserAuthHints | undefined;
      if (input.controllerHome) {
        try {
          const tabs = await rpc<Array<Record<string, unknown>>>('tab.list', {});
          const currentTab = Array.isArray(tabs) ? tabs.find((entry) => entry?.id === tabId) : undefined;
          authHints = resolveTabAuthHints(input.controllerHome, currentTab);
        } catch {
          authHints = undefined;
        }
      }
      const tab = await rpc<Record<string, unknown>>('handoff.request', {
        tabId,
        reason,
        ...(authHints ? { authHints: toPublicAuthHintsPayload(authHints) } : {}),
      });
      return {
        ok: true,
        provider: 'forge-client-webview',
        tab,
        handoffReceipt: {
          tabId,
          reason,
          controlState: typeof tab.controlState === 'string' ? tab.controlState : 'awaiting_handoff',
          resumeAfterHandoff: true,
          ...(resumeAction ? { resumeAction } : {}),
          requestedAt: new Date().toISOString(),
        },
      };
    }
    case 'get_handoff_status': {
      const status = await rpc<Record<string, unknown>>('handoff.status', { tabId });
      return { ok: true, provider: 'forge-client-webview', ...status };
    }
    case 'resolve_handoff': {
      const tab = await rpc<Record<string, unknown>>('handoff.resolve', { tabId });
      return {
        ok: true,
        provider: 'forge-client-webview',
        tab,
        handoffResolved: true,
        resumeReady: true,
      };
    }
    case 'close_page': {
      const res = await rpc<Record<string, unknown>>('tab.close', { tabId });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'activate_page': {
      const tab = await rpc<Record<string, unknown>>('tab.activate', { tabId });
      return { ok: true, provider: 'forge-client-webview', tab };
    }
    case 'clear_session': {
      const profile = typeof args.profile === 'string' && args.profile.trim() ? args.profile.trim() : undefined;
      const res = await rpc<Record<string, unknown>>('profile.clear_data', { ...(profile ? { profile } : {}) });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'list_frames': {
      const script = `const frames = [{ name: window.name || 'main', url: location.href, isMain: true }]; document.querySelectorAll('iframe').forEach((el, idx) => { let href = el.getAttribute('src') || ''; try { if (el.contentWindow && el.contentWindow.location) href = el.contentWindow.location.href; } catch (_) {} frames.push({ name: el.name || el.id || ('iframe_' + idx), url: href, isMain: false }); }); return frames;`;
      const res = await rpc<{ value: unknown }>('page.eval', { tabId, script });
      return { ok: true, provider: 'forge-client-webview', frames: res.value ?? [] };
    }
    case 'dispatch_event': {
      const selector = typeof args.selector === 'string' ? args.selector : '';
      const eventType =
        typeof args.event === 'string' ? args.event : typeof args.type === 'string' ? args.type : 'click';
      const payload = JSON.stringify([selector, eventType]);
      const script = `const [sel, evType] = ${payload}; const el = sel ? document.querySelector(sel) : (document.activeElement || document.body); if (!el) return { dispatched: false, error: 'Element not found' }; el.dispatchEvent(new Event(evType, { bubbles: true, cancelable: true })); return { dispatched: true, event: evType };`;
      const res = await rpc<{ value: Record<string, unknown> }>('page.eval', { tabId, script });
      return { ok: true, provider: 'forge-client-webview', ...(res.value ?? { dispatched: true }) };
    }
    case 'await_file_transfer': {
      const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 30_000;
      const res = await rpc<Record<string, unknown>>('download.wait', {
        ...(tabId ? { tabId } : {}),
        timeoutMs,
      });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'keyboard_shortcut': {
      const shortcut =
        typeof args.shortcut === 'string' ? args.shortcut : typeof args.keys === 'string' ? args.keys : '';
      const parts = shortcut
        .split('+')
        .map((p) => p.trim())
        .filter(Boolean);
      const key = parts[parts.length - 1] ?? '';
      const lower = new Set(parts.slice(0, -1).map((p) => p.toLowerCase()));
      const init = JSON.stringify({
        key,
        metaKey: lower.has('meta') || lower.has('cmd') || lower.has('command'),
        ctrlKey: lower.has('ctrl') || lower.has('control'),
        altKey: lower.has('alt') || lower.has('option'),
        shiftKey: lower.has('shift'),
        bubbles: true,
        cancelable: true,
      });
      const script = `const target = document.activeElement || document.body; const ev = new KeyboardEvent('keydown', ${init}); target.dispatchEvent(ev); return { dispatched: true, key: ev.key };`;
      const res = await rpc<{ value: Record<string, unknown> }>('page.eval', { tabId, script });
      return { ok: true, provider: 'forge-client-webview', ...(res.value ?? { dispatched: true }) };
    }
    case 'get_dialogs': {
      const dialogs = await rpc<unknown[]>('page.dialogs', { tabId });
      return { ok: true, provider: 'forge-client-webview', dialogs: dialogs ?? [] };
    }
    case 'set_dialog_handler': {
      const accept = args.accept !== false;
      const promptText =
        typeof args.prompt_text === 'string'
          ? args.prompt_text
          : typeof args.promptText === 'string'
            ? args.promptText
            : undefined;
      const res = await rpc<Record<string, unknown>>('page.set_dialog_handler', {
        tabId,
        accept,
        ...(promptText !== undefined ? { promptText } : {}),
      });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'find_in_page': {
      const query = typeof args.query === 'string' ? args.query : String(args.text ?? '');
      const backwards = args.backwards === true;
      const caseSensitive = args.case_sensitive === true || args.caseSensitive === true;
      const res = await rpc<Record<string, unknown>>('page.find', {
        tabId,
        query,
        backwards,
        caseSensitive,
      });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'set_viewport': {
      const preset = typeof args.preset === 'string' ? args.preset : undefined;
      const userAgent =
        typeof args.user_agent === 'string'
          ? args.user_agent
          : typeof args.userAgent === 'string'
            ? args.userAgent
            : undefined;
      const zoom = typeof args.zoom === 'number' ? args.zoom : undefined;
      const res = await rpc<Record<string, unknown>>('page.set_viewport', {
        tabId,
        ...(preset ? { preset } : {}),
        ...(userAgent ? { userAgent } : {}),
        ...(zoom !== undefined ? { zoom } : {}),
      });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'export_pdf': {
      const filename = typeof args.filename === 'string' ? args.filename : undefined;
      const asBase64 = args.as_base64 === true || args.asBase64 === true;
      const res = await rpc<Record<string, unknown>>('page.pdf', {
        tabId,
        ...(filename ? { filename } : {}),
        asBase64,
      });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'scroll': {
      const selector = typeof args.selector === 'string' && args.selector.trim() ? args.selector.trim() : undefined;
      const x = typeof args.x === 'number' ? args.x : undefined;
      const y = typeof args.y === 'number' ? args.y : undefined;
      const position = typeof args.position === 'string' ? args.position : undefined;
      const res = await rpc<Record<string, unknown>>('page.scroll', {
        tabId,
        ...(selector ? { selector } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(position ? { position } : {}),
      });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'wait_for_url': {
      const contains = typeof args.contains === 'string' ? args.contains : String(args.url ?? '');
      const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 10_000;
      const res = await rpc<Record<string, unknown>>('page.wait_for_url', { tabId, contains, timeoutMs });
      const authHints = resolveTabAuthHints(input.controllerHome, res);
      await syncTabAuthHintsBestEffort({ rpc, tab: res, fallbackTabId: tabId, authHints });
      return { ok: true, provider: 'forge-client-webview', ...res, ...(authHints ? { authHints } : {}) };
    }
    case 'wait_for_function': {
      const script = typeof args.script === 'string' ? args.script : String(args.expression ?? '');
      const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : 10_000;
      const res = await rpc<Record<string, unknown>>('page.wait_for_function', { tabId, script, timeoutMs });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'extract_article': {
      const maxChars = typeof args.max_chars === 'number' ? args.max_chars : 12_000;
      const res = await rpc<Record<string, unknown>>('page.reader_extract', { tabId, maxChars });
      return { ok: true, provider: 'forge-client-webview', ...res };
    }
    case 'set_control_state': {
      const rawState = typeof args.state === 'string' ? args.state.trim() : '';
      if (!VALID_CONTROL_STATES.has(rawState)) {
        throw new Error(`CLIENT_WEBVIEW_INVALID_CONTROL_STATE:${rawState}`);
      }
      const tab = await rpc<Record<string, unknown>>('tab.set_control_state', {
        tabId,
        state: rawState,
      });
      return { ok: true, provider: 'forge-client-webview', tab };
    }
    default:
      throw new Error(`CLIENT_WEBVIEW_ACTION_UNSUPPORTED:${input.actionId}`);
  }
}
