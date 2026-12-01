import type {
  ComputerChatgptBootstrapIdentity,
  ComputerChatgptConversationIdentity,
  ComputerChatgptConversationInventory,
  ComputerChatgptConversationObservation,
  ComputerChatgptConversationObservationOptions,
  ComputerChatgptConversationTarget,
  ComputerChatgptConversationTargetPort,
  ComputerChatgptTargetIdentity,
  ComputerChatgptTargetResult,
  ComputerInteractionTargetAuthorityPort,
  ComputerSurfaceProviderBinding,
  ComputerSurfaceStableIdentity,
  ComputerSurfaceTarget,
} from '../../../packages/plugin-runtime/computer';
import { parseCanonicalChatgptConversationIdentity } from '../../../packages/plugin-runtime/computer';
import { AssistantPluginError } from './errors';
import {
  closeMacOsBrowserOwnedTab,
  createMacOsBrowserOwnedPageForProduct,
  discoverMacOsBrowserAttachment,
  ensureMacOsBrowserApplicationRunning,
  listMacOsBrowserTabs,
  macOsBrowserPageHandleStale,
  reattachMacOsBrowserOwnedPage,
  type MacOsAppleEventsPage,
  type MacOsBrowserProduct,
  type MacOsBrowserTabInventoryEntry,
  type MacOsBrowserTabRef,
} from './browser-macos-bridge';

const PROVIDER_ID = 'browser.macos-apple-events';
const PROVIDER_PRODUCTS: readonly MacOsBrowserProduct[] = ['chrome', 'vivaldi'];
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_LOCAL_OBSERVATION_ATTEMPTS = 3;
const FRESH_ROOT_HYDRATION_ATTEMPTS = 8;
const MAX_PROVIDER_FAILURE_SCAN_CHARS = 250_000;
const MAX_PROVIDER_ACTIVITY_CHARS = 64 * 1024;
const OWNER_PREFIX = 'forge-computer-chatgpt:';
const LEGACY_SUPERVISOR_OWNER_PREFIX = 'forge-workflow-supervisor:';
const LEGACY_BROWSER_OWNER_PREFIX = 'forge-browser-owned:';
const BROWSER_PREFERENCE_RECORD = 'chatgpt.browser-preference';
const BROWSER_PREFERENCE_KEY = 'default';
const BROWSER_CREATE_COOLDOWN_MS = 60_000;
const FRESH_ROOT_INHERITED_DRAFT_WINDOW_MS = 180_000;
const SUPERVISOR_BOOTSTRAP_KEY = /^supervisor:([A-Za-z0-9._-]+):/;
export const SUPERVISOR_PROMPT_MARKER_SOURCE = String.raw`^\[forge-supervisor project=([A-Za-z0-9._-]+) run=((?:[a-f0-9]{16,64})|(?:bootstrap-[A-Za-z0-9._-]{1,96}))\]`;
const CHATGPT_MODEL_LOCK_CAPABILITY = 'gpt-5.6-sol-high-v1' as const;
const CHATGPT_MODEL_LOCK_NAME = 'GPT-5.6 Sol' as const;
const CHATGPT_GENERATION_CONTROL_SELECTOR =
  '[data-testid="stop-button"], [data-testid*="stop-button"], button[aria-label="Stop generating"], button[aria-label="停止生成"]';
const CHATGPT_GENERATION_OBSERVATION_SELECTOR = `${CHATGPT_GENERATION_CONTROL_SELECTOR}, [data-is-streaming="true"]`;

const BROWSER_PREFERENCE_IDENTITY = {
  surfaceType: 'browser-page' as const,
  ownership: 'provider_owned' as const,
  resource: { namespace: 'chatgpt.browser-preference', key: BROWSER_PREFERENCE_KEY },
};

type TaggedTab = MacOsBrowserTabInventoryEntry & { browserProduct: MacOsBrowserProduct };
type TaggedRef = MacOsBrowserTabRef & { browserProduct: MacOsBrowserProduct };

interface ComputerChatgptNativePage {
  evaluate<T>(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): Promise<T>;
  foregroundState?(): Promise<{ frontmost: boolean; active: boolean }>;
  bringToFront?(): Promise<void>;
  tabRef(): TaggedRef | undefined;
}

function taggedPage(page: MacOsAppleEventsPage, product: MacOsBrowserProduct): ComputerChatgptNativePage {
  return {
    evaluate: page.evaluate.bind(page),
    foregroundState: page.foregroundState.bind(page),
    bringToFront: async () => {
      await page.bringToFront();
    },
    tabRef: () => {
      const ref = page.tabRef();
      return ref ? { ...ref, browserProduct: product } : undefined;
    },
  };
}

function delayMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, Math.min(8, Math.trunc(attempt) - 1)));
}
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function identityResource(identity: ComputerChatgptTargetIdentity): ComputerSurfaceStableIdentity {
  return {
    surfaceType: 'browser-tab',
    ownership: 'provider_owned',
    resource:
      identity.namespace === 'chatgpt.conversation'
        ? { namespace: identity.namespace, key: identity.conversationId }
        : { namespace: identity.namespace, key: identity.bootstrapKey },
  };
}

function targetAlias(identity: ComputerChatgptTargetIdentity): string {
  return identity.namespace === 'chatgpt.conversation'
    ? `chatgpt:conversation:${identity.conversationId}`
    : `chatgpt:bootstrap:${identity.bootstrapKey}`;
}

function ownerToken(targetId: string): string {
  return `${OWNER_PREFIX}${targetId}`;
}
function providerBinding(
  page: ComputerChatgptNativePage,
  targetId: string,
  ownership: 'provider_owned' | 'user_owned',
  ownerMarkerObserved = false,
): ComputerSurfaceProviderBinding {
  const ref = page.tabRef();
  if (!ref) throw new Error('COMPUTER_CHATGPT_TARGET_PROVIDER_BINDING_UNPROVEN');
  return {
    providerId: PROVIDER_ID,
    observedAt: new Date().toISOString(),
    browserProduct: ref.browserProduct,
    windowId: ref.windowId,
    tabId: ref.tabId,
    ...(ownership === 'provider_owned' && ownerMarkerObserved ? { ownerToken: ownerToken(targetId) } : {}),
  };
}

function productForBinding(binding: ComputerSurfaceProviderBinding | undefined): MacOsBrowserProduct | undefined {
  return binding?.browserProduct === 'chrome' || binding?.browserProduct === 'vivaldi'
    ? binding.browserProduct
    : undefined;
}

function preferredBrowserFromRecord(record: ComputerSurfaceTarget): {
  product?: MacOsBrowserProduct;
  windowId?: string;
} {
  const preference = record.compatibilityRecords.find((entry) => entry.namespace === BROWSER_PREFERENCE_RECORD)?.value;
  return {
    ...(preference?.browserProduct === 'chrome' || preference?.browserProduct === 'vivaldi'
      ? { product: preference.browserProduct }
      : {}),
    ...(typeof preference?.windowId === 'string' && preference.windowId.trim()
      ? { windowId: preference.windowId.trim() }
      : {}),
  };
}

function parseConversation(value: string): ComputerChatgptConversationIdentity | undefined {
  try {
    const parsed = parseCanonicalChatgptConversationIdentity(value);
    return {
      namespace: 'chatgpt.conversation',
      conversationId: parsed.conversationId,
      canonicalUrl: parsed.conversationUrl,
    };
  } catch {
    return undefined;
  }
}

function sameConversation(value: string, identity: ComputerChatgptConversationIdentity): boolean {
  return parseConversation(value)?.conversationId === identity.conversationId;
}

function macOsChatgptSessionUsable(observation: ComputerChatgptConversationObservation): boolean {
  // A signed-in conversation renders a composer; a login wall renders neither a
  // composer, nor generating state, nor any conversation text.
  return (
    observation.composerText !== undefined ||
    observation.isGenerating ||
    Boolean(
      observation.latestUserText.trim() ||
        observation.latestAssistantResponse.trim() ||
        observation.providerActivityText.trim(),
    )
  );
}
function isChatgptUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname === 'chatgpt.com';
  } catch {
    return false;
  }
}
function projectMetadata(value: string): { projectTitle?: string; projectUrl?: string } {
  try {
    const parsed = new URL(value);
    const match = /^\/g\/(g-p-[a-z0-9]+)(?:-([^/]+))?\/c\/[a-z0-9-]+\/?$/i.exec(parsed.pathname);
    const slug = match?.[2]?.trim();
    if (!match?.[1]) return {};
    return {
      ...(slug ? { projectTitle: slug.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim() } : {}),
      projectUrl: `https://chatgpt.com/g/${match[1]}/project`,
    };
  } catch {
    return {};
  }
}

function boundTabProvenGone(error: unknown): boolean {
  if (macOsBrowserPageHandleStale(error)) return true;
  return (
    error instanceof AssistantPluginError &&
    error.code === 'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN' &&
    error.details?.candidateCount === 0 &&
    error.details?.inventoryTruncated === false
  );
}

function failure(error: unknown, fallback: string): ComputerChatgptTargetResult {
  const code =
    error instanceof AssistantPluginError
      ? error.code
      : (() => {
          const message = error instanceof Error ? error.message : String(error);
          const candidate = message.split(':', 1)[0]?.trim() ?? '';
          return /^[A-Z][A-Z0-9_]+$/.test(candidate) ? candidate : fallback;
        })();
  return {
    state: 'unavailable',
    failure: {
      code,
      retryable: !(error instanceof AssistantPluginError) || error.retryable !== false,
      phase: 'pre_mutation',
      ...(code === 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED' ? { humanAction: 'grant_permission' as const } : {}),
    },
  };
}

export async function observeMacOsChatgptPage(
  page: ComputerChatgptNativePage,
  options: ComputerChatgptConversationObservationOptions = {},
): Promise<ComputerChatgptConversationObservation> {
  const includeUserHistory = options.includeUserHistory ?? true;
  const includePageText = options.includePageText ?? true;
  return await page.evaluate<ComputerChatgptConversationObservation>(`(() => {
    const text = (node) => String(node?.innerText ?? node?.textContent ?? '').trim();
    const composerValue = (element) => {
      if (!element) return '';
      if ('value' in element && typeof element.value === 'string') return String(element.value);
      if (element.hasAttribute?.('data-composer-markdown') && element.children?.length) {
        return Array.from(element.children)
          .map((child) => String(child.textContent ?? ''))
          .join(String.fromCharCode(10));
      }
      return String((element.innerText ?? element.textContent ?? '') || '');
    };
    const root = Array.from(document.querySelectorAll('main')).filter(node => node.getClientRects().length).pop() || document;
    const nodes = (selector) => root.querySelectorAll(selector);
    const semanticRole = (node) => {
      const explicit = node?.getAttribute?.('data-message-author-role');
      if (explicit === 'user' || explicit === 'assistant') return explicit;
      const key = String(node?.getAttribute?.('data-chatgpt-search-unit-key') || node?.getAttribute?.('data-content-search-unit-key') || '');
      if (key.endsWith(':user')) return 'user';
      if (key.endsWith(':assistant')) return 'assistant';
      return undefined;
    };
    const messageText = (node) => {
      if (!node) return '';
      const semanticContent = node.querySelector?.('[data-chatgpt-selection-message-id]');
      return text(semanticContent) || text(node);
    };
    const roleEntries = (role) => {
      const selector = role === 'user'
        ? '[data-message-author-role="user"], [data-chatgpt-search-unit-key$=":user"], [data-content-search-unit-key$=":user"]'
        : '[data-message-author-role="assistant"], [data-chatgpt-search-unit-key$=":assistant"], [data-content-search-unit-key$=":assistant"]';
      const seen = new Map(); const entries = [];
      for (const node of Array.from(nodes(selector))) {
        const semanticKey = String(node?.getAttribute?.('data-chatgpt-search-unit-key') || node?.getAttribute?.('data-content-search-unit-key') || '');
        const messageIds = String(node?.getAttribute?.('data-chatgpt-search-message-ids') || node?.getAttribute?.('data-chatgpt-selection-message-id') || '');
        if (semanticKey || messageIds) {
          const key = semanticKey || messageIds;
          if (seen.has(key)) { entries[seen.get(key)] = node; continue; }
          seen.set(key, entries.length);
        }
        entries.push(node);
      }
      return entries;
    };
    const userEntries = roleEntries('user'); const assistantEntries = roleEntries('assistant');
    const userTexts = ${JSON.stringify(includeUserHistory)} ? userEntries.map(messageText).filter(Boolean) : undefined;
    const assistantTexts = ${JSON.stringify(includeUserHistory)} ? assistantEntries.map(messageText).filter(Boolean) : undefined;
    const latest = (entries) => messageText(entries.length ? entries[entries.length - 1] : undefined);
    const composer = ['[data-composer-markdown][role="textbox"][contenteditable="true"]','[data-testid="composer-text-input"]','div#prompt-textarea[contenteditable="true"]','#prompt-textarea[contenteditable="true"]','textarea[name="prompt"]','div[role="textbox"][contenteditable="true"]']
      .flatMap((selector) => Array.from(nodes(selector))).find((element) => Boolean(element && element.getClientRects && element.getClientRects().length));
    const roleNodes = Array.from(nodes('[data-message-author-role="user"], [data-message-author-role="assistant"], [data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"], [data-content-search-unit-key$=":user"], [data-content-search-unit-key$=":assistant"]'));
    const latestRoleNode = roleNodes.length ? roleNodes[roleNodes.length - 1] : undefined;
    const turns = nodes('[data-testid^="conversation-turn-"]');
    const providerActivityText = turns.length ? text(turns[turns.length - 1]).slice(-${MAX_PROVIDER_ACTIVITY_CHARS}) : messageText(latestRoleNode).slice(-${MAX_PROVIDER_ACTIVITY_CHARS});
    const liveStatusNodes = Array.from(nodes('[role="alert"], [role="status"], [aria-live="assertive"], [aria-live="polite"]'));
    const retryErrorNodes = Array.from(nodes('button')).filter((node) => /(?:请重试|try again)/i.test(text(node))).map((node) => node.parentElement || node);
    // Detect only visible, short provider chrome outside message turns.
    // The length-limit banner can lack aria-live on macOS native surfaces.
    const capacityNodes = Array.from(nodes('p, span, div'))
      .filter((node) => node.getClientRects?.().length
        && !node.closest?.('[data-testid^="conversation-turn-"], [data-message-author-role]'))
      .filter((node) => {
        const value = text(node);
        return value.length <= 250 && /(?:你已达到此对话的长度上限|此对话已达到长度上限|you(?:'ve| have) reached the (?:maximum length for this conversation|conversation length limit)|this conversation has reached its maximum length)/i.test(value);
      });
    const liveProviderStatus = [...liveStatusNodes, ...retryErrorNodes, ...capacityNodes].map(text).filter(Boolean).slice(-8).join('\\n');
    const modelPickers = Array.from(document.querySelectorAll('button')).filter((node) =>
      Boolean(node && node.getClientRects && node.getClientRects().length)
      && /选择 ChatGPT 模型|Select ChatGPT model/i.test(String(node.getAttribute?.('aria-label') || '')));
    const modelPicker = modelPickers.length === 1 ? modelPickers[0] : undefined;
    const modelPickerLabel = text(modelPicker);
    const modelLockProven = Boolean(modelPicker
      && modelPicker.getAttribute?.('aria-expanded') !== 'true'
      && /5\\.6/i.test(modelPickerLabel)
      && /(?:^|\\s)(?:高|High)$/i.test(modelPickerLabel)
      && !/(?:Extra\\s+High|极高|超高)/i.test(modelPickerLabel));
    const result = {
      url: String(location.href || ''), title: String(document.title || ''),
      latestUserText: userTexts ? userTexts.join('\\n') : latest(userEntries),
      latestAssistantResponse: latest(assistantEntries),
      ...(userTexts ? { userMessages: userTexts } : {}), ...(assistantTexts ? { assistantMessages: assistantTexts } : {}),
      ...(composer ? { composerText: composerValue(composer) } : {}),
      providerActivityText, providerFailureText: liveProviderStatus.slice(-${MAX_PROVIDER_FAILURE_SCAN_CHARS}),
      ...(modelLockProven ? { modelLockCapability: ${JSON.stringify(CHATGPT_MODEL_LOCK_CAPABILITY)} } : {}),
      latestTurnRole: semanticRole(latestRoleNode),
      isGenerating: Array.from(nodes(${JSON.stringify(CHATGPT_GENERATION_OBSERVATION_SELECTOR)})).some(node => Boolean(node.getClientRects().length)),
    };
    if (${JSON.stringify(includePageText)}) result.pageText = String(document.body?.innerText ?? document.body?.textContent ?? '').trim().slice(-${MAX_PROVIDER_FAILURE_SCAN_CHARS});
    return result;
  })()`);
}

interface MacOsChatgptModelLockState {
  pickerCount: number;
  pickerExpanded: boolean;
  pickerLabel: string;
  menuCount: number;
  modelOptionCount: number;
  modelSelected: boolean;
  highOptionCount: number;
  highSelected: boolean;
  sliderNow?: number;
  sliderMax?: number;
}

async function readMacOsChatgptModelLockState(page: ComputerChatgptNativePage): Promise<MacOsChatgptModelLockState> {
  return await page.evaluate<MacOsChatgptModelLockState>(`(() => {
    const visible = (n) => Boolean(n && n.getClientRects && n.getClientRects().length);
    const text = (n) => String(n?.innerText ?? n?.textContent ?? '').trim();
    const pickers = Array.from(document.querySelectorAll('button')).filter((n) =>
      visible(n) && /选择 ChatGPT 模型|Select ChatGPT model/i.test(String(n.getAttribute?.('aria-label') || '')));
    const picker = pickers.length === 1 ? pickers[0] : undefined;
    const menus = Array.from(document.querySelectorAll('[role="menu"]')).filter(visible);
    const radios = menus.flatMap((m) => Array.from(m.querySelectorAll('[role="menuitemradio"]'))).filter(visible);
    const models = radios.filter((n) => text(n).split(/\\r?\\n/, 1)[0] === ${JSON.stringify(CHATGPT_MODEL_LOCK_NAME)});
    const highs = radios.filter((n) => /^(?:High|高)$/.test(text(n)));
    const sliders = menus.flatMap((m) => Array.from(m.querySelectorAll('[data-reasoning-slider="true"] [role="slider"]'))).filter(visible);
    const slider = sliders.length === 1 ? sliders[0] : undefined;
    const num = (v) => { const x = Number.parseInt(String(v ?? ''), 10); return Number.isInteger(x) ? x : undefined; };
    return {
      pickerCount: pickers.length, pickerExpanded: picker?.getAttribute?.('aria-expanded') === 'true', pickerLabel: text(picker),
      menuCount: menus.length, modelOptionCount: models.length,
      modelSelected: models.length === 1 && models[0].getAttribute?.('aria-checked') === 'true',
      highOptionCount: highs.length, highSelected: highs.length === 1 && highs[0].getAttribute?.('aria-checked') === 'true',
      ...(slider ? { sliderNow: num(slider.getAttribute?.('aria-valuenow')), sliderMax: num(slider.getAttribute?.('aria-valuemax')) } : {}),
    };
  })()`);
}

function macOsChatgptModelLockProven(s: MacOsChatgptModelLockState): boolean {
  return (
    s.pickerCount === 1 &&
    !s.pickerExpanded &&
    /5\.6/i.test(s.pickerLabel) &&
    /(?:^|\s)(?:高|High)$/i.test(s.pickerLabel) &&
    !/(?:Extra\s+High|极高|超高)/i.test(s.pickerLabel)
  );
}

async function mutateMacOsChatgptModelLock(
  page: ComputerChatgptNativePage,
  action: 'open' | 'model' | 'high' | 'right' | 'close',
): Promise<boolean> {
  return await page.evaluate<boolean>(`(() => {
    const action = ${JSON.stringify(action)};
    const visible = (n) => Boolean(n && n.getClientRects && n.getClientRects().length);
    const text = (n) => String(n?.innerText ?? n?.textContent ?? '').trim();
    const pickers = Array.from(document.querySelectorAll('button')).filter((n) =>
      visible(n) && /选择 ChatGPT 模型|Select ChatGPT model/i.test(String(n.getAttribute?.('aria-label') || '')));
    const picker = pickers.length === 1 ? pickers[0] : undefined;
    const menus = Array.from(document.querySelectorAll('[role="menu"]')).filter(visible);
    const menu = menus.length === 1 ? menus[0] : undefined;
    if (action === 'open') { if (!picker) return false; if (picker.getAttribute?.('aria-expanded') !== 'true') picker.click?.(); return true; }
    if (action === 'close') {
      const target = document.activeElement || document.body;
      const e = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
      target?.dispatchEvent?.(new KeyboardEvent('keydown', e)); target?.dispatchEvent?.(new KeyboardEvent('keyup', e)); return true;
    }
    if (!menu) return false;
    const radios = Array.from(menu.querySelectorAll('[role="menuitemradio"]')).filter(visible);
    if (action === 'model') {
      const xs = radios.filter((n) => text(n).split(/\\r?\\n/, 1)[0] === ${JSON.stringify(CHATGPT_MODEL_LOCK_NAME)});
      if (xs.length !== 1) return false; xs[0].click?.(); return true;
    }
    if (action === 'high') {
      const xs = radios.filter((n) => /^(?:High|高)$/.test(text(n)));
      if (xs.length !== 1) return false; xs[0].click?.(); return true;
    }
    const rows = Array.from(menu.querySelectorAll('[data-reasoning-slider="true"]')).filter(visible);
    const row = rows.length === 1 ? rows[0] : undefined; const slider = row?.querySelector?.('[role="slider"]');
    if (!row || !slider || !visible(slider)) return false; row.focus?.();
    const e = { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39, bubbles: true, cancelable: true };
    row.dispatchEvent?.(new KeyboardEvent('keydown', e)); row.dispatchEvent?.(new KeyboardEvent('keyup', e)); return true;
  })()`);
}

export async function ensureMacOsChatgptModelLock(
  page: ComputerChatgptNativePage,
): Promise<
  | { ready: true; model: 'GPT-5.6 Sol'; reasoning: 'high'; capability: 'gpt-5.6-sol-high-v1' }
  | { ready: false; reason: string }
> {
  let s = await readMacOsChatgptModelLockState(page);
  const ok = () => ({
    ready: true as const,
    model: CHATGPT_MODEL_LOCK_NAME,
    reasoning: 'high' as const,
    capability: CHATGPT_MODEL_LOCK_CAPABILITY,
  });
  if (macOsChatgptModelLockProven(s)) return ok();
  // A newly created ChatGPT page can report no picker while React is still
  // hydrating. This is read-only provider readiness, so wait briefly before
  // declaring the exact model selector unavailable. The final proof remains
  // unchanged: exactly one picker must exist and the lock must be observable.
  for (let attempt = 1; s.pickerCount !== 1 && attempt <= MAX_LOCAL_OBSERVATION_ATTEMPTS; attempt += 1) {
    await sleep(delayMs(attempt, 120, 360));
    s = await readMacOsChatgptModelLockState(page);
    if (macOsChatgptModelLockProven(s)) return ok();
  }
  if (s.pickerCount !== 1) return { ready: false, reason: 'provider_model_lock_picker_ambiguous' };
  if (!(await mutateMacOsChatgptModelLock(page, 'open')))
    return { ready: false, reason: 'provider_model_lock_menu_unavailable' };
  for (let i = 0; i < 5; i += 1) {
    await sleep(120);
    s = await readMacOsChatgptModelLockState(page);
    if (s.menuCount === 1) break;
  }
  if (s.menuCount !== 1) return { ready: false, reason: 'provider_model_lock_menu_unavailable' };
  if (s.modelOptionCount !== 1) {
    await mutateMacOsChatgptModelLock(page, 'close');
    return { ready: false, reason: 'provider_model_lock_model_ambiguous' };
  }
  if (!s.modelSelected) {
    if (!(await mutateMacOsChatgptModelLock(page, 'model')))
      return { ready: false, reason: 'provider_model_lock_model_unconfirmed' };
    await sleep(250);
    if (!(await mutateMacOsChatgptModelLock(page, 'open')))
      return { ready: false, reason: 'provider_model_lock_menu_unavailable' };
    await sleep(120);
    s = await readMacOsChatgptModelLockState(page);
  }
  if (s.modelOptionCount !== 1 || !s.modelSelected) {
    await mutateMacOsChatgptModelLock(page, 'close');
    return { ready: false, reason: 'provider_model_lock_model_unconfirmed' };
  }
  if (s.highOptionCount === 1) {
    if (!s.highSelected && !(await mutateMacOsChatgptModelLock(page, 'high')))
      return { ready: false, reason: 'provider_model_lock_reasoning_unavailable' };
    if (!s.highSelected) await sleep(150);
  } else {
    if (!Number.isInteger(s.sliderNow) || s.sliderNow! < 0 || s.sliderNow! > 2 || s.sliderMax !== 2) {
      await mutateMacOsChatgptModelLock(page, 'close');
      return { ready: false, reason: 'provider_model_lock_reasoning_invalid' };
    }
    for (let i = s.sliderNow!; i < 2; i += 1) {
      if (!(await mutateMacOsChatgptModelLock(page, 'right')))
        return { ready: false, reason: 'provider_model_lock_reasoning_unavailable' };
      await sleep(120);
      s = await readMacOsChatgptModelLockState(page);
      if (s.sliderMax !== 2 || !Number.isInteger(s.sliderNow))
        return { ready: false, reason: 'provider_model_lock_reasoning_invalid' };
    }
    if (s.sliderNow !== 2) {
      await mutateMacOsChatgptModelLock(page, 'close');
      return { ready: false, reason: 'provider_model_lock_reasoning_unconfirmed' };
    }
  }
  await mutateMacOsChatgptModelLock(page, 'close');
  for (let i = 0; i < 5; i += 1) {
    await sleep(80);
    s = await readMacOsChatgptModelLockState(page);
    if (macOsChatgptModelLockProven(s)) return ok();
  }
  return { ready: false, reason: 'provider_model_lock_picker_confirmation_failed' };
}

export async function dispatchMacOsChatgptPrompt(
  page: ComputerChatgptNativePage,
  prompt: string,
  options: {
    mode?: 'send' | 'resume' | 'recover';
    reasoning?: 'medium' | 'high' | 'xhigh';
    prepareOnly?: boolean;
    expectedDraft?: string;
    targetIdentity?: ComputerChatgptTargetIdentity;
  } = {},
): Promise<
  | { mutation: 'not_attempted'; reasonCode: string }
  | { mutation: 'prepared' }
  | { mutation: 'attempted'; confirmed?: boolean }
> {
  // Apple Events has no verified reasoning selector. Never silently submit
  // a Supervisor effect under the unproven maximum-effort claim.
  if (options.reasoning)
    return { mutation: 'not_attempted', reasonCode: 'COMPUTER_CHATGPT_REASONING_UNSUPPORTED_BY_PROVIDER' };
  if (options.expectedDraft !== undefined && !options.prepareOnly)
    return { mutation: 'not_attempted', reasonCode: 'composer_replace_requires_prepare' };
  const supervisor = /^(?:@forge\s+)?<<<FORGE_WORKFLOW_EFFECT_V1:fx_[a-zA-Z0-9_-]+>>>/.test(prompt);
  // The Project supplies tool instructions; remove only a legacy text prefix.
  const submittedPrompt = supervisor
    ? prompt.replace(/^@forge\s+(?=<<<FORGE_WORKFLOW_EFFECT_V1:fx_[a-zA-Z0-9_-]+>>>)/, '')
    : prompt;
  const resume = options.mode === 'resume';
  // The location check is evaluated inside the SAME browser JavaScript action
  // as the final Send click. A preflight observation alone cannot fence a
  // user navigation that happens between prepare and dispatch.
  const targetLocationProof = options.targetIdentity
    ? `(() => {
    const expectedTarget = ${JSON.stringify(options.targetIdentity)};
    const currentUrl = new URL(String(location.href || ''));
    if (currentUrl.protocol !== 'https:' || currentUrl.hostname !== 'chatgpt.com') return false;
    const parts = currentUrl.pathname.split('/').filter(Boolean);
    if (expectedTarget.namespace === 'chatgpt.conversation') {
      return parts.at(-2) === 'c' && parts.at(-1) === expectedTarget.conversationId;
    }
    const expectedUrl = new URL(expectedTarget.projectUrl);
    if (expectedUrl.pathname === '/' || expectedUrl.pathname === '') {
      return (currentUrl.pathname === '/' || currentUrl.pathname === '')
        && !currentUrl.search && !currentUrl.hash;
    }
    const expectedParts = expectedUrl.pathname.split('/').filter(Boolean);
    const projectId = (segments) => /^g-p-[a-z0-9]+/i.exec(segments[1] || '')?.[0];
    return parts[0] === 'g' && expectedParts[0] === 'g'
      && Boolean(projectId(parts)) && projectId(parts) === projectId(expectedParts)
      && !parts.includes('c');
  })()`
    : 'true';
  if (options.mode === 'recover') {
    if (options.prepareOnly) {
      const busy = await page.evaluate<boolean>(
        `(() => Array.from(document.querySelectorAll('[data-testid="stop-button"], [data-testid*="stop-button"]')).some(element => Boolean(element && element.getClientRects && element.getClientRects().length)))()`,
      );
      if (busy) return { mutation: 'not_attempted', reasonCode: 'provider_recovery_stop_pending' };
    }
    try {
      const interrupted = await page.evaluate<boolean>(`(() => {
        const visible = (element) => Boolean(element && element.getClientRects && element.getClientRects().length);
        const stop = Array.from(document.querySelectorAll(${JSON.stringify(CHATGPT_GENERATION_CONTROL_SELECTOR)})).find(visible);
        if (!(stop instanceof HTMLElement)) return false;
        stop.click(); return true;
      })()`);
      if (interrupted) {
        for (let attempt = 1; attempt <= MAX_LOCAL_OBSERVATION_ATTEMPTS; attempt += 1) {
          await sleep(delayMs(attempt, 250, 1_000));
          const generating = await page.evaluate<boolean>(
            `(() => Array.from(document.querySelectorAll(${JSON.stringify(CHATGPT_GENERATION_CONTROL_SELECTOR)})).some(element => Boolean(element && element.getClientRects && element.getClientRects().length)))()`,
          );
          if (!generating) break;
          if (attempt >= MAX_LOCAL_OBSERVATION_ATTEMPTS)
            return { mutation: 'not_attempted', reasonCode: 'provider_recovery_stop_unconfirmed' };
        }
      }
    } catch (error) {
      const code = error instanceof AssistantPluginError ? error.code : String(error);
      if (
        code === 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED' ||
        String(code).includes('PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED')
      ) {
        return { mutation: 'not_attempted', reasonCode: 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED' };
      }
      return { mutation: 'not_attempted', reasonCode: 'provider_recovery_stop_unavailable' };
    }
  }
  let prepared: { prepared: boolean; reason?: string } | undefined;
  for (let attempt = 1; attempt <= MAX_LOCAL_OBSERVATION_ATTEMPTS; attempt += 1) {
    try {
      prepared = await page.evaluate<{ prepared: boolean; reason?: string }>(`(() => {
        const visible = (element) => Boolean(element && element.getClientRects && element.getClientRects().length);
        const root = Array.from(document.querySelectorAll('main')).filter(visible).pop() || document;
        if (!(${targetLocationProof})) return { prepared: false, reason: 'COMPUTER_CHATGPT_EXACT_TARGET_UNPROVEN' };
        const composerValue = (element) => {
          if (!element) return '';
          if ('value' in element && typeof element.value === 'string') return String(element.value);
          if (element.hasAttribute?.('data-composer-markdown') && element.children?.length) {
            return Array.from(element.children)
              .map((child) => String(child.textContent ?? ''))
              .join(String.fromCharCode(10));
          }
          return String((element.innerText ?? element.textContent ?? '') || '');
        };
        const exact = (input) => String(input ?? '').replaceAll(String.fromCharCode(13,10), String.fromCharCode(10)).replaceAll(String.fromCharCode(13), String.fromCharCode(10));
        const expected = ${JSON.stringify(submittedPrompt)}; const expectedNorm = exact(expected); const resume = ${JSON.stringify(resume)};
        const draft = expected;
        const draftNorm = expectedNorm;
        const composer = ['[data-composer-markdown][role="textbox"][contenteditable="true"]','div#prompt-textarea[contenteditable="true"]','#prompt-textarea[contenteditable="true"]','[data-testid="composer-text-input"][contenteditable="true"]','div[role="textbox"][contenteditable="true"]']
          .flatMap((selector) => Array.from(root.querySelectorAll(selector))).find(visible);
        if (!(composer instanceof HTMLElement) || !composer.isContentEditable) return { prepared: false, reason: 'composer_missing' };
        if (composer.querySelector('[plugin-mention-name], [app-mention-name]')) return { prepared: false, reason: 'composer_has_app_mention' };
        const current = exact(composerValue(composer));
        const expectedPrevious = ${JSON.stringify(options.expectedDraft ?? null)};
        if (expectedPrevious !== null && current !== exact(expectedPrevious))
          return { prepared: false, reason: 'composer_draft_changed' };
        if (expectedPrevious !== null && Array.from(root.querySelectorAll(
          '[data-testid="stop-button"], [data-testid*="stop-button"], [data-is-streaming="true"]'
        )).some(visible)) return { prepared: false, reason: 'provider_busy' };
        // An empty ProseMirror <p><br></p> may expose a layout newline in
        // innerText. It is not a user draft; actual text, including whitespace
        // outside this exact empty placeholder, remains protected.
        const emptyPlaceholder = composer.children.length === 1
          && composer.children[0].tagName === 'P'
          && String(composer.children[0].textContent ?? '') === ''
          && Boolean(composer.children[0].querySelector('br'));
        const hasDraft = Boolean(current) && !emptyPlaceholder;
        // A *previous attempt of this exact effect* may have inserted this same
        // prompt and then failed before clicking Send. That draft is this turn's
        // own text, not a foreign user draft: reusing it is the same logical
        // send. Treating it as occupied burned a generation without ever
        // reaching the provider.
        if (hasDraft && (current === expectedNorm || current === draftNorm)) return { prepared: true };
        if (resume) { if (!hasDraft) return { prepared: false, reason: 'composer_resume_empty' }; if (current !== expectedNorm && current !== draftNorm) return { prepared: false, reason: 'composer_resume_mismatch' }; }
        else {
          if (hasDraft && expectedPrevious === null) return { prepared: false, reason: 'composer_not_empty' };
          composer.focus({ preventScroll: true });
          const selection = window.getSelection(); if (!selection) return { prepared: false, reason: 'composer_selection_unavailable' };
          const range = document.createRange(); range.selectNodeContents(composer); range.deleteContents(); range.collapse(true); selection.removeAllRanges(); selection.addRange(range);
          if (!document.execCommand('insertText', false, draft)) return { prepared: false, reason: 'composer_text_insertion_rejected' };
        }
        return exact(composerValue(composer)) === draftNorm ? { prepared: true } : { prepared: false, reason: 'composer_text_unconfirmed' };
      })()`);
    } catch (error) {
      const code = error instanceof AssistantPluginError ? error.code : String(error);
      if (
        code === 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED' ||
        String(code).includes('PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED')
      ) {
        return { mutation: 'not_attempted', reasonCode: 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED' };
      }
      if (attempt >= MAX_LOCAL_OBSERVATION_ATTEMPTS) throw error;
      await sleep(delayMs(attempt, 2_000, 4_000));
      continue;
    }
    if (prepared.prepared) break;
    if (prepared.reason === 'composer_text_unconfirmed') {
      // execCommand can return before ProseMirror/React exposes the inserted
      // text through innerText. Confirm the exact draft with read-only polls;
      // never issue a second write and never normalize away meaningful text.
      let confirmationReason = 'composer_text_unconfirmed';
      for (let confirmAttempt = 1; confirmAttempt <= MAX_LOCAL_OBSERVATION_ATTEMPTS; confirmAttempt += 1) {
        await sleep(delayMs(confirmAttempt, 80, 320));
        const confirmation = await page.evaluate<{ confirmed: boolean; pending?: boolean; reason?: string }>(`(() => {
          const visible = (element) => Boolean(element && element.getClientRects && element.getClientRects().length);
          const root = Array.from(document.querySelectorAll('main')).filter(visible).pop() || document;
          if (!(${targetLocationProof})) return { confirmed: false, reason: 'COMPUTER_CHATGPT_EXACT_TARGET_UNPROVEN' };
          const composerValue = (element) => {
            if (!element) return '';
            if ('value' in element && typeof element.value === 'string') return String(element.value);
            if (element.hasAttribute?.('data-composer-markdown') && element.children?.length) {
              return Array.from(element.children)
                .map((child) => String(child.textContent ?? ''))
                .join(String.fromCharCode(10));
            }
            return String((element.innerText ?? element.textContent ?? '') || '');
          };
          const exact = (input) => String(input ?? '').replaceAll(String.fromCharCode(13,10), String.fromCharCode(10)).replaceAll(String.fromCharCode(13), String.fromCharCode(10));
          const composer = ['[data-composer-markdown][role="textbox"][contenteditable="true"]','div#prompt-textarea[contenteditable="true"]','#prompt-textarea[contenteditable="true"]','[data-testid="composer-text-input"][contenteditable="true"]','div[role="textbox"][contenteditable="true"]']
            .flatMap((selector) => Array.from(root.querySelectorAll(selector))).find(visible);
          if (!(composer instanceof HTMLElement) || !composer.isContentEditable)
            return { confirmed: false, pending: true, reason: 'composer_missing' };
          const current = exact(composerValue(composer));
          if (current === ${JSON.stringify(submittedPrompt)})
            return { confirmed: true };
          const emptyPlaceholder = composer.children.length === 1
            && composer.children[0].tagName === 'P'
            && String(composer.children[0].textContent ?? '') === ''
            && Boolean(composer.children[0].querySelector('br'));
          if (!current || emptyPlaceholder)
            return { confirmed: false, pending: true, reason: 'composer_text_unconfirmed' };
          return { confirmed: false, pending: false, reason: 'composer_text_unconfirmed' };
        })()`);
        if (confirmation.confirmed) {
          prepared = { prepared: true };
          break;
        }
        confirmationReason = confirmation.reason ?? confirmationReason;
        if (!confirmation.pending) return { mutation: 'not_attempted', reasonCode: confirmationReason };
      }
      if (prepared.prepared) break;
      return { mutation: 'not_attempted', reasonCode: confirmationReason };
    }
    if (prepared.reason !== 'composer_missing' || attempt >= MAX_LOCAL_OBSERVATION_ATTEMPTS)
      return { mutation: 'not_attempted', reasonCode: prepared.reason ?? 'composer_prepare_failed' };
    await sleep(delayMs(attempt, 2_000, 4_000));
  }
  if (!prepared?.prepared)
    return { mutation: 'not_attempted', reasonCode: prepared?.reason ?? 'composer_prepare_failed' };
  // Project instructions, not an App chip, select the Forge capability.
  if (options.prepareOnly) {
    const ready = await page.evaluate<boolean>(`(() => {
      const root = Array.from(document.querySelectorAll('main')).filter(element => Boolean(element.getClientRects?.().length)).pop() || document;
      return Array.from(root.querySelectorAll('[data-testid="send-button"], button[aria-label="Send"], button[aria-label="发送"], button[data-testid*="send"], button[type="submit"]'))
        .some(element => Boolean(element.getClientRects?.().length) && !element.hasAttribute('disabled') && element.getAttribute('aria-disabled') !== 'true');
    })()`);
    return ready ? { mutation: 'prepared' } : { mutation: 'not_attempted', reasonCode: 'send_button_missing' };
  }
  for (let attempt = 1; attempt <= MAX_LOCAL_OBSERVATION_ATTEMPTS; attempt += 1) {
    let result: { dispatched: boolean; reason?: string };
    try {
      result = await page.evaluate<{ dispatched: boolean; reason?: string }>(`(() => {
      const visible = (element) => Boolean(element && element.getClientRects && element.getClientRects().length);
      const root = Array.from(document.querySelectorAll('main')).filter(visible).pop() || document;
      if (!(${targetLocationProof})) return { dispatched: false, reason: 'COMPUTER_CHATGPT_EXACT_TARGET_UNPROVEN' };
      const composerValue = (element) => {
        if (!element) return '';
        if ('value' in element && typeof element.value === 'string') return String(element.value);
        if (element.hasAttribute?.('data-composer-markdown') && element.children?.length) {
          return Array.from(element.children)
            .map((child) => String(child.textContent ?? ''))
            .join(String.fromCharCode(10));
        }
        return String((element.innerText ?? element.textContent ?? '') || '');
      };
      const exact = (input) => String(input ?? '').replaceAll(String.fromCharCode(13,10), String.fromCharCode(10)).replaceAll(String.fromCharCode(13), String.fromCharCode(10)); const expected = ${JSON.stringify(submittedPrompt)}; const supervisor = ${JSON.stringify(supervisor)};
      const composer = Array.from(root.querySelectorAll('[data-composer-markdown][role="textbox"][contenteditable="true"], div#prompt-textarea[contenteditable="true"], #prompt-textarea[contenteditable="true"], [data-testid="composer-text-input"][contenteditable="true"], div[role="textbox"][contenteditable="true"]')).find(visible);
      if (!(composer instanceof HTMLElement)) return { dispatched: false, reason: 'composer_submit_mismatch' };
       if (composer.querySelector('[plugin-mention-name], [app-mention-name]')
         || exact(composerValue(composer)) !== exact(expected)) return { dispatched: false, reason: 'composer_submit_mismatch' };
      const sendButton = Array.from(root.querySelectorAll('[data-testid="send-button"], button[aria-label="Send"], button[aria-label="发送"], button[data-testid*="send"], button[type="submit"]')).find(visible);
      if (!(sendButton instanceof HTMLElement) || sendButton.hasAttribute('disabled') || sendButton.getAttribute('aria-disabled') === 'true') return { dispatched: false, reason: 'send_button_missing' };
      sendButton.click(); return { dispatched: true };
    })()`);
    } catch {
      // The submit-stage Apple Events operation may have executed the click
      // before its response transport failed. Conservatively treat it as a
      // possible provider mutation so callers reconcile instead of resending.
      return { mutation: 'attempted' };
    }
    if (result.dispatched) {
      // A successful click is an effect attempt, not yet proof that ChatGPT
      // accepted the turn. Before escalating to cross-layer reconciliation,
      // observe only this same owned page for the exact submitted user turn.
      // Fresh-root sends legitimately navigate from / to /c/<id>, so the
      // immutable prompt (or its Forge effect marker) is the post-click proof.
      const supervisorMarker = supervisor
        ? /^<<<FORGE_WORKFLOW_EFFECT_V1:fx_[a-zA-Z0-9_-]+>>>/.exec(submittedPrompt)?.[0]
        : undefined;
      for (let confirmAttempt = 1; confirmAttempt <= 6; confirmAttempt += 1) {
        await sleep(delayMs(confirmAttempt, 250, 1_000));
        try {
          const confirmed = await page.evaluate<boolean>(`(() => {
            const visible = (element) => Boolean(element && element.getClientRects && element.getClientRects().length);
            const root = Array.from(document.querySelectorAll('main')).filter(visible).pop() || document;
            const text = (node) => String(node?.innerText ?? node?.textContent ?? '').trim();
            const messageText = (node) => {
              if (!node) return '';
              const semanticContent = node.querySelector?.('[data-chatgpt-selection-message-id]');
              return text(semanticContent) || text(node);
            };
            const userEntries = Array.from(root.querySelectorAll(
              '[data-message-author-role="user"], [data-chatgpt-search-unit-key$=":user"], [data-content-search-unit-key$=":user"]'
            ));
            const latestUser = messageText(userEntries.length ? userEntries[userEntries.length - 1] : undefined);
            const exact = (input) => String(input ?? '').replaceAll(String.fromCharCode(13,10), String.fromCharCode(10)).replaceAll(String.fromCharCode(13), String.fromCharCode(10));
            const expected = ${JSON.stringify(submittedPrompt)};
            const marker = ${JSON.stringify(supervisorMarker ?? null)};
            const observed = exact(latestUser);
            return marker ? observed.includes(marker) : observed === exact(expected);
          })()`);
          if (confirmed) return { mutation: 'attempted', confirmed: true };
        } catch {
          // The click already happened. Observation transport failure cannot
          // prove non-delivery and must stay effect-unknown.
          return { mutation: 'attempted' };
        }
      }
      return { mutation: 'attempted', confirmed: false };
    }
    if (result.reason !== 'send_button_missing' || attempt >= MAX_LOCAL_OBSERVATION_ATTEMPTS)
      return { mutation: 'not_attempted', reasonCode: result.reason ?? 'send_failed' };
    await sleep(delayMs(attempt, 250, 1_000));
  }
  return { mutation: 'not_attempted', reasonCode: 'send_button_missing' };
}

export class MacOsChatgptConversationTargetPort implements ComputerChatgptConversationTargetPort {
  private readonly pages = new Map<string, ComputerChatgptNativePage>();
  private readonly createInFlight = new Map<string, Promise<ComputerChatgptNativePage>>();
  private readonly createCooldownUntil = new Map<string, number>();
  constructor(
    private readonly controllerHome: string,
    private readonly authority: ComputerInteractionTargetAuthorityPort,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  private async listTabs(): Promise<{ entries: TaggedTab[]; unavailableProviders: string[] }> {
    const inspected = await Promise.all(
      PROVIDER_PRODUCTS.map(async (product) => {
        try {
          // Exact conversation identity is proven from stable windowId/tabId/url
          // inventory. Do not precede it with the optional foreground-tab probe:
          // a blocked Vivaldi Apple Events front-window read would otherwise hold
          // the global browser serialization lane and strand Supervisor recovery.
          const inventory = await listMacOsBrowserTabs(product, this.timeoutMs, { correctFrontmost: false });
          return { entries: inventory.tabs.map((tab): TaggedTab => ({ ...tab, browserProduct: product })) };
        } catch (error) {
          if (
            error instanceof AssistantPluginError &&
            (error.code === 'PLUGIN_BROWSER_NATIVE_APP_NOT_RUNNING' ||
              error.code === 'PLUGIN_BROWSER_NATIVE_APP_NOT_INSTALLED')
          )
            return { entries: [] as TaggedTab[] };
          return { entries: [] as TaggedTab[], unavailableProvider: `${PROVIDER_ID}:${product}` };
        }
      }),
    );
    return {
      entries: inspected.flatMap((item) => item.entries),
      unavailableProviders: inspected.flatMap((item) => (item.unavailableProvider ? [item.unavailableProvider] : [])),
    };
  }

  private async reattach(ref: TaggedRef): Promise<ComputerChatgptNativePage> {
    return taggedPage(
      (await reattachMacOsBrowserOwnedPage(ref.browserProduct, ref, this.timeoutMs)).page,
      ref.browserProduct,
    );
  }

  /**
   * Opening a *new* ChatGPT tab must land in the browser that already hosts the
   * user's signed-in ChatGPT session. Selecting by "frontmost" does not express
   * identity: it can open the conversation in a browser profile that is not
   * signed in, which both fails and leaves a foreign logged-out window behind.
   * When no browser hosts any ChatGPT conversation we fail closed with a
   * specific code instead of guessing; the caller surfaces one durable blocker.
   */
  private async create(
    url: string,
    preferredProduct?: MacOsBrowserProduct,
    preferredWindowId?: string,
  ): Promise<ComputerChatgptNativePage> {
    const inventory = await this.listTabs();
    const conversationTabCounts = new Map<MacOsBrowserProduct, number>();
    for (const entry of inventory.entries) {
      if (!isChatgptUrl(entry.url)) continue;
      conversationTabCounts.set(entry.browserProduct, (conversationTabCounts.get(entry.browserProduct) ?? 0) + 1);
    }
    const signedIn = [...conversationTabCounts.keys()];
    // With no ChatGPT tab anywhere, stay on the browser this target was already
    // bound to (it was the user's ChatGPT browser before); the post-create
    // session check still closes it and blocks if that profile is signed out.
    const candidates =
      signedIn.length > 0
        ? preferredProduct && signedIn.includes(preferredProduct)
          ? [preferredProduct]
          : signedIn
        : preferredProduct
          ? [preferredProduct]
          : [];
    if (candidates.length === 0) throw new Error('COMPUTER_CHATGPT_BROWSER_IDENTITY_UNAVAILABLE');
    const ordered =
      preferredProduct && candidates.includes(preferredProduct)
        ? [preferredProduct, ...candidates.filter((product) => product !== preferredProduct)]
        : candidates;
    let discovered = await discoverMacOsBrowserAttachment(ordered, this.timeoutMs);
    if (!discovered.attachment && preferredProduct) {
      // The product choice is durable target evidence, so starting that exact
      // browser family is safe and avoids requiring the user to reopen it.
      // Authentication and exact page usability remain separate postconditions.
      await ensureMacOsBrowserApplicationRunning(preferredProduct, this.timeoutMs);
      discovered = await discoverMacOsBrowserAttachment([preferredProduct], this.timeoutMs);
    }
    const attachment = discovered.attachment;
    if (!attachment) throw new Error('COMPUTER_CHATGPT_BROWSER_UNAVAILABLE');
    // The chosen browser must either host a ChatGPT session or be the product
    // this target was already bound to.
    if (signedIn.length > 0 && !signedIn.includes(attachment.metadata.product))
      throw new Error('COMPUTER_CHATGPT_BROWSER_IDENTITY_UNAVAILABLE');
    if (signedIn.length === 0 && preferredProduct && attachment.metadata.product !== preferredProduct)
      throw new Error('COMPUTER_CHATGPT_BROWSER_IDENTITY_UNAVAILABLE');
    const windowId =
      preferredWindowId &&
      inventory.entries.some(
        (entry) => entry.browserProduct === attachment.metadata.product && entry.windowId === preferredWindowId,
      )
        ? preferredWindowId
        : undefined;
    return taggedPage(
      (
        await createMacOsBrowserOwnedPageForProduct(
          attachment.metadata.product,
          url,
          attachment.attempts,
          windowId,
          this.timeoutMs,
        )
      ).page,
      attachment.metadata.product,
    );
  }

  private async createSingleFlight(
    url: string,
    preferredProduct?: MacOsBrowserProduct,
    preferredWindowId?: string,
    resourceKey?: string,
  ): Promise<ComputerChatgptNativePage> {
    // The Project URL is a navigation destination, not a logical bootstrap
    // identity. Separate Supervisor tasks in one Project require separate tabs.
    const key = `${preferredProduct ?? 'unknown'}:${resourceKey ?? url}`;
    const existing = this.createInFlight.get(key);
    if (existing) return existing;
    const cooldownUntil = this.createCooldownUntil.get(key) ?? 0;
    if (cooldownUntil > Date.now()) throw new Error('COMPUTER_CHATGPT_TARGET_CREATE_COOLDOWN');
    const operation = this.create(url, preferredProduct, preferredWindowId)
      .catch((error) => {
        this.createCooldownUntil.set(key, Date.now() + BROWSER_CREATE_COOLDOWN_MS);
        throw error;
      })
      .finally(() => {
        this.createInFlight.delete(key);
      });
    this.createInFlight.set(key, operation);
    return operation;
  }

  private preferredBrowser(): { product?: MacOsBrowserProduct; windowId?: string } {
    const record = this.authority.findSurfaceByStableIdentity(this.controllerHome, BROWSER_PREFERENCE_IDENTITY);
    return record ? preferredBrowserFromRecord(record) : {};
  }

  private rememberBrowser(binding: TaggedRef | undefined): void {
    const product = binding?.browserProduct;
    if (!product) return;
    this.authority.upsertSurface(this.controllerHome, {
      stableIdentity: BROWSER_PREFERENCE_IDENTITY,
      visibility: 'controller',
      compatibilityRecords: [
        {
          namespace: BROWSER_PREFERENCE_RECORD,
          schemaVersion: 1,
          value: {
            browserProduct: product,
            providerId: PROVIDER_ID,
            ...(binding.windowId ? { windowId: binding.windowId } : {}),
          },
          updatedAt: new Date().toISOString(),
        },
      ],
      reactivate: true,
    });
  }

  private upsert(
    identity: ComputerChatgptTargetIdentity,
    ownership: 'provider_owned' | 'user_owned',
    binding?: ComputerSurfaceProviderBinding,
  ): ComputerSurfaceTarget {
    return this.authority.upsertSurface(this.controllerHome, {
      stableIdentity: { ...identityResource(identity), ownership },
      compatibilityAliases: [targetAlias(identity)],
      visibility: 'controller',
      providerBinding: binding,
      compatibilityRecords: [
        {
          namespace: 'chatgpt.target',
          schemaVersion: 1,
          value:
            identity.namespace === 'chatgpt.conversation'
              ? {
                  namespace: identity.namespace,
                  conversationId: identity.conversationId,
                  canonicalUrl: identity.canonicalUrl,
                }
              : { namespace: identity.namespace, bootstrapKey: identity.bootstrapKey, projectUrl: identity.projectUrl },
          updatedAt: new Date().toISOString(),
        },
        ...(binding?.browserProduct
          ? [
              {
                namespace: BROWSER_PREFERENCE_RECORD,
                schemaVersion: 1,
                value: {
                  browserProduct: binding.browserProduct,
                  providerId: PROVIDER_ID,
                  ...(binding.windowId ? { windowId: binding.windowId } : {}),
                },
                updatedAt: new Date().toISOString(),
              },
            ]
          : []),
      ],
      reactivate: true,
    }).target;
  }

  private async prepareProviderOwnedPage(
    record: ComputerSurfaceTarget,
    page: ComputerChatgptNativePage,
  ): Promise<void> {
    if (record.stableIdentity.ownership !== 'provider_owned') return;
    if (!page.foregroundState || !page.bringToFront)
      throw new Error('COMPUTER_CHATGPT_INTERACTION_READINESS_UNAVAILABLE');
    const state = await page.foregroundState();
    if (!state.frontmost || !state.active) await page.bringToFront();
  }

  private async observeTarget(
    record: ComputerSurfaceTarget,
    page: ComputerChatgptNativePage,
    options: ComputerChatgptConversationObservationOptions = {},
  ): Promise<ComputerChatgptConversationObservation> {
    await this.prepareProviderOwnedPage(record, page);
    return await observeMacOsChatgptPage(page, options);
  }

  private async sanitizeFreshRootBootstrap(
    identity: ComputerChatgptBootstrapIdentity,
    record: ComputerSurfaceTarget,
    page: ComputerChatgptNativePage,
  ): Promise<string> {
    if (identity.projectUrl !== 'https://chatgpt.com/') return 'not_applicable';
    const lane = SUPERVISOR_BOOTSTRAP_KEY.exec(identity.bootstrapKey)?.[1];
    if (!lane) return 'not_applicable';
    const createdAt = Date.parse(record.createdAt);
    const bootstrapAgeMs = Date.now() - createdAt;
    // A long-lived Supervisor bootstrap must keep enforcing lane isolation.
    // Only a newly created bootstrap may erase a recognizable automation draft:
    // after the bounded inheritance window the draft can be outcome-unknown
    // evidence, so preserve the physical tab and let the caller abandon only
    // this mechanical binding in favor of a fresh target.
    const allowAutomationDraftClear =
      Number.isFinite(createdAt) && bootstrapAgeMs >= 0 && bootstrapAgeMs <= FRESH_ROOT_INHERITED_DRAFT_WINDOW_MS;

    await this.prepareProviderOwnedPage(record, page);
    let result: { status: string; foreignProject?: string } = { status: 'composer_missing' };
    for (let attempt = 1; attempt <= FRESH_ROOT_HYDRATION_ATTEMPTS; attempt += 1) {
      result = await page.evaluate<{ status: string; foreignProject?: string }>(`(() => {
      const visible = (element) => Boolean(element && element.getClientRects && element.getClientRects().length);
      const current = new URL(String(location.href || ''));
      if (current.protocol !== 'https:' || current.hostname !== 'chatgpt.com'
          || (current.pathname !== '/' && current.pathname !== '') || current.search || current.hash)
        return { status: 'not_root' };
      const root = Array.from(document.querySelectorAll('main')).filter(visible).pop() || document;
      const composerValue = (element) => {
        if (!element) return '';
        if ('value' in element && typeof element.value === 'string') return String(element.value);
        if (element.hasAttribute?.('data-composer-markdown') && element.children?.length) {
          return Array.from(element.children)
            .map((child) => String(child.textContent ?? ''))
            .join(String.fromCharCode(10));
        }
        return String((element.innerText ?? element.textContent ?? '') || '');
      };
      const composer = [
        '[data-composer-markdown][role="textbox"][contenteditable="true"]',
        'div#prompt-textarea[contenteditable="true"]',
        '#prompt-textarea[contenteditable="true"]',
        '[data-testid="composer-text-input"][contenteditable="true"]',
        'div[role="textbox"][contenteditable="true"]',
      ].flatMap((selector) => Array.from(root.querySelectorAll(selector))).find(visible);
      if (!(composer instanceof HTMLElement) || !composer.isContentEditable) return { status: 'composer_missing' };
      const stop = Array.from(root.querySelectorAll(
        ${JSON.stringify(CHATGPT_GENERATION_CONTROL_SELECTOR)}
      )).some(visible);
      if (stop) return { status: 'generating' };
      const transcript = root.querySelectorAll(
        '[data-testid^="conversation-turn-"], [data-message-author-role], [data-chatgpt-search-unit-key], [data-content-search-unit-key], .rich-text-user-turn'
      );
      if (transcript.length) return { status: 'has_transcript' };
      const text = composerValue(composer).trim();
      if (!text) return { status: 'empty' };
      const marker = new RegExp(${JSON.stringify(SUPERVISOR_PROMPT_MARKER_SOURCE)}).exec(text);
      if (!marker) return { status: 'unrecognized_draft' };
      const expectedLane = ${JSON.stringify(lane)};
      const markerProject = marker[1];
      // A fresh bootstrap intentionally abandons every previous Supervisor
      // attempt, including the same lane. Recognizable Supervisor text is
      // automation-owned and may be cleared; unrecognized/user text is never
      // mutated and instead forces a different fresh tab.
      const sameLane = markerProject === expectedLane || markerProject === expectedLane + '-wsl';
      const allowAutomationDraftClear = ${JSON.stringify(allowAutomationDraftClear)};
      if (!allowAutomationDraftClear)
        return { status: 'stale_supervisor_draft_preserved', foreignProject: marker[1] };

      composer.focus({ preventScroll: true });
      const selection = window.getSelection();
      if (!selection) return { status: 'selection_unavailable', foreignProject: marker[1] };
      const range = document.createRange();
      range.selectNodeContents(composer);
      selection.removeAllRanges();
      selection.addRange(range);
      const deleted = document.execCommand('delete', false, null);
      composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      const after = composerValue(composer).trim();
      return {
        status: deleted && after === ''
          ? (sameLane ? 'same_lane_supervisor_draft_cleared' : 'foreign_supervisor_draft_cleared')
          : 'clear_unconfirmed',
        foreignProject: marker[1],
      };
    })()`);
      // A freshly opened ChatGPT root can exist before its contenteditable
      // composer is mounted. Do not burn a replacement tab for this bounded,
      // read-only hydration state.
      if (result.status !== 'composer_missing' || attempt >= FRESH_ROOT_HYDRATION_ATTEMPTS) break;
      await sleep(delayMs(attempt, 120, 360));
    }

    if (result.status === 'clear_unconfirmed')
      throw new Error('COMPUTER_CHATGPT_BOOTSTRAP_INHERITED_DRAFT_CLEAR_UNCONFIRMED');
    return result.status;
  }

  private freshRootBootstrapReady(status: string): boolean {
    return (
      status === 'not_applicable' ||
      status === 'empty' ||
      status === 'same_lane_supervisor_draft_cleared' ||
      status === 'foreign_supervisor_draft_cleared'
    );
  }

  private target(
    identity: ComputerChatgptTargetIdentity,
    record: ComputerSurfaceTarget,
    page: ComputerChatgptNativePage,
  ): ComputerChatgptConversationTarget {
    return {
      targetId: record.targetId,
      identity,
      observe: async (options) => await this.observeTarget(record, page, options),
      prepare: async (prompt, options) => {
        await this.prepareProviderOwnedPage(record, page);
        const result = await dispatchMacOsChatgptPrompt(page, prompt, {
          ...options,
          targetIdentity: identity,
          prepareOnly: true,
        });
        return result.mutation === 'prepared'
          ? { ready: true }
          : {
              ready: false,
              reasonCode:
                result.mutation === 'not_attempted'
                  ? result.reasonCode
                  : 'COMPUTER_CHATGPT_PREPARE_MUTATION_UNEXPECTED',
            };
      },
      dispatch: async (prompt, options) => {
        await this.prepareProviderOwnedPage(record, page);
        const result = await dispatchMacOsChatgptPrompt(page, prompt, { ...options, targetIdentity: identity });
        return result.mutation === 'prepared'
          ? { mutation: 'not_attempted', reasonCode: 'COMPUTER_CHATGPT_PREPARE_RESULT_IN_DISPATCH' }
          : result;
      },
    };
  }

  private async bind(
    identity: ComputerChatgptTargetIdentity,
    record: ComputerSurfaceTarget,
    page: ComputerChatgptNativePage,
    ownership: 'provider_owned' | 'user_owned',
  ): Promise<ComputerSurfaceTarget> {
    // Stable tab identity is the reconnect authority. Persist it before any
    // fallible DOM/foreground work so a successfully created physical tab can
    // never become an untracked ghost merely because Apple Events JS stalls.
    let updated = this.upsert(identity, ownership, providerBinding(page, record.targetId, ownership));
    this.pages.set(updated.targetId, page);
    if (ownership === 'provider_owned') {
      try {
        await this.prepareProviderOwnedPage(updated, page);
        await page.evaluate(
          `(() => { window.name = ${JSON.stringify(ownerToken(record.targetId))}; return window.name; })()`,
        );
        // ownerToken is rebuildable provider observation, not semantic
        // identity. Record it only after the marker was actually observed.
        updated = this.upsert(identity, ownership, providerBinding(page, record.targetId, ownership, true));
      } catch {
        // The durable exact-tab binding remains canonical. Interaction paths
        // retry readiness later instead of creating a second provider-owned tab.
      }
    }
    return updated;
  }

  private async clearBinding(record: ComputerSurfaceTarget): Promise<void> {
    this.pages.delete(record.targetId);
    await this.authority.withSurfaceLease(this.controllerHome, record.targetId, async (lease) => {
      lease.clearBinding();
    });
  }

  async inventory(): Promise<ComputerChatgptConversationInventory> {
    const inventory = await this.listTabs();
    const conversations = [];
    for (const entry of inventory.entries) {
      const identity = parseConversation(entry.url);
      if (!identity) continue;
      const metadata = projectMetadata(entry.url);
      conversations.push({
        conversationId: identity.conversationId,
        canonicalUrl: identity.canonicalUrl,
        ...(entry.title.trim() ? { title: entry.title.trim().slice(0, 512) } : {}),
        ...metadata,
        ...(entry.active && entry.frontmost === true ? { isCurrent: true } : {}),
      });
    }
    return {
      conversations,
      complete: inventory.unavailableProviders.length === 0,
      unavailableProviders: inventory.unavailableProviders,
    };
  }

  async ensureExact(
    identity: ComputerChatgptConversationIdentity,
    options: { createIfMissing?: boolean } = {},
  ): Promise<ComputerChatgptTargetResult> {
    // Reuse the durable Surface before choosing an ownership mode. A user-owned
    // exact tab may have been discovered by an earlier observation; eagerly
    // upserting provider_owned here would conflict before inventory can prove
    // which physical target still exists.
    let record =
      this.authority.findSurfaceByStableIdentity(this.controllerHome, identityResource(identity)) ??
      this.upsert(identity, 'provider_owned');
    const cached = this.pages.get(record.targetId);
    if (cached) {
      try {
        const observation = await this.observeTarget(record, cached, {
          includeUserHistory: false,
          includePageText: false,
        });
        if (sameConversation(observation.url, identity))
          return { state: 'ready', target: this.target(identity, record, cached), observation };
      } catch (error) {
        // Transient native observation failure cannot revoke durable tab identity.
        if (!boundTabProvenGone(error)) return failure(error, 'COMPUTER_CHATGPT_TARGET_RESTORE_FAILED');
      }
      this.pages.delete(record.targetId);
    }
    const binding = record.providerBinding;
    const preferredBrowser = preferredBrowserFromRecord(record);
    const rememberedBrowser = this.preferredBrowser();
    const product =
      (binding ? productForBinding(binding) : undefined) ?? preferredBrowser.product ?? rememberedBrowser.product;
    const preferredWindowId = binding?.windowId ?? preferredBrowser.windowId ?? rememberedBrowser.windowId;
    if (binding?.providerId === PROVIDER_ID && product && binding.windowId && binding.tabId) {
      try {
        const page = await this.reattach({ browserProduct: product, windowId: binding.windowId, tabId: binding.tabId });
        const observation = await this.observeTarget(record, page, {
          includeUserHistory: false,
          includePageText: false,
        });
        if (sameConversation(observation.url, identity)) {
          this.pages.set(record.targetId, page);
          return { state: 'ready', target: this.target(identity, record, page), observation };
        }
      } catch (error) {
        // Only confirmed absence (or a successfully observed URL mismatch)
        // permits retiring a bound tab, never a busy/timeout DOM read.
        if (!boundTabProvenGone(error)) return failure(error, 'COMPUTER_CHATGPT_TARGET_RESTORE_FAILED');
      }
      try {
        await this.clearBinding(record);
      } catch (error) {
        return failure(error, 'COMPUTER_CHATGPT_TARGET_BINDING_CLEAR_FAILED');
      }
      record = this.upsert(
        identity,
        record.stableIdentity.ownership === 'user_owned' ? 'user_owned' : 'provider_owned',
      );
    }
    const inventory = await this.listTabs();
    const exact = inventory.entries.filter((entry) => sameConversation(entry.url, identity));
    const inspected: Array<{ page: ComputerChatgptNativePage; entry: TaggedTab; owner: string }> = [];
    for (const entry of exact) {
      try {
        const page = await this.reattach({
          browserProduct: entry.browserProduct,
          windowId: entry.windowId,
          tabId: entry.tabId,
        });
        const observation = await observeMacOsChatgptPage(page, { includeUserHistory: false, includePageText: false });
        if (!sameConversation(observation.url, identity)) continue;
        const owner = await page.evaluate<string>('String(window.name || "")').catch(() => '');
        inspected.push({ page, entry, owner });
      } catch {
        /* unreadable exact target keeps absence unproven */
      }
    }
    const exactOwner = ownerToken(record.targetId);
    const exactOwned = inspected.filter((candidate) => candidate.owner === exactOwner);
    const owned = inspected.filter(
      (candidate) =>
        candidate.owner === exactOwner ||
        candidate.owner.startsWith(LEGACY_SUPERVISOR_OWNER_PREFIX) ||
        candidate.owner.startsWith(LEGACY_BROWSER_OWNER_PREFIX),
    );
    const candidates =
      exactOwned.length === 1 ? exactOwned : owned.length === 1 ? owned : inspected.length === 1 ? inspected : [];
    if (candidates.length === 1) {
      const selected = candidates[0]!;
      let ownership: 'provider_owned' | 'user_owned' = selected.owner ? 'provider_owned' : 'user_owned';
      if (record.providerBinding && record.providerBinding.providerId !== PROVIDER_ID) {
        // Provider migration is safe only when the physical exact-conversation
        // tab proves the durable target's exact owner marker. A unique URL, a
        // legacy marker, or an unmarked user tab is not authority to steal a
        // foreign provider binding. This recovers retired extension bindings
        // without opening another tab or weakening cross-provider ownership.
        const samePhysicalForeignBinding =
          record.providerBinding.browserProduct === selected.entry.browserProduct &&
          record.providerBinding.windowId === selected.entry.windowId &&
          record.providerBinding.tabId === selected.entry.tabId;
        if (selected.owner !== exactOwner && !samePhysicalForeignBinding)
          return failure(
            new Error('COMPUTER_CHATGPT_FOREIGN_PROVIDER_TRANSFER_UNPROVEN'),
            'COMPUTER_CHATGPT_FOREIGN_PROVIDER_TRANSFER_UNPROVEN',
          );
        if (samePhysicalForeignBinding) ownership = 'provider_owned';
        try {
          await this.clearBinding(record);
          record = this.upsert(identity, 'provider_owned');
        } catch (error) {
          return failure(error, 'COMPUTER_CHATGPT_TARGET_BINDING_CLEAR_FAILED');
        }
      }
      const updated = await this.bind(identity, record, selected.page, ownership);
      const observation = await observeMacOsChatgptPage(selected.page, {
        includeUserHistory: false,
        includePageText: false,
      });
      return { state: 'ready', target: this.target(identity, updated, selected.page), observation };
    }
    if (exact.length > 0)
      return failure(new Error('COMPUTER_CHATGPT_EXACT_TARGET_UNPROVEN'), 'COMPUTER_CHATGPT_EXACT_TARGET_UNPROVEN');
    if (inventory.unavailableProviders.length > 0)
      return failure(
        new Error('COMPUTER_CHATGPT_TARGET_INVENTORY_INCOMPLETE'),
        'COMPUTER_CHATGPT_TARGET_INVENTORY_INCOMPLETE',
      );
    if (options.createIfMissing === false) {
      return failure(new Error('COMPUTER_CHATGPT_EXACT_TARGET_MISSING'), 'COMPUTER_CHATGPT_EXACT_TARGET_MISSING');
    }
    if (record.stableIdentity.ownership === 'user_owned') {
      // Complete inventory proved the durable user-owned target is not
      // physically present. Never turn that absence into authority to mint a
      // provider-owned replacement for the same stable conversation identity.
      // The caller may reopen the exact URL as a user-owned surface and retry.
      return failure(new Error('COMPUTER_CHATGPT_USER_TARGET_MISSING'), 'COMPUTER_CHATGPT_USER_TARGET_MISSING');
    }
    let created: ComputerChatgptNativePage | undefined;
    let bound = false;
    try {
      created = await this.createSingleFlight(identity.canonicalUrl, product, preferredWindowId);
      const updated = await this.bind(identity, record, created, 'provider_owned');
      bound = true;
      this.rememberBrowser(created.tabRef());
      let observation = await this.observeTarget(updated, created, {
        includeUserHistory: false,
        includePageText: false,
      });
      if (!sameConversation(observation.url, identity)) throw new Error('COMPUTER_CHATGPT_RESTORED_TARGET_UNPROVEN');
      // A newly opened exact conversation can reach its canonical URL before
      // React mounts the composer or message turns. Give that read-only
      // hydration state a bounded grace period before classifying the browser
      // profile as signed out. Every retry must remain on the same exact URL.
      for (
        let attempt = 1;
        !macOsChatgptSessionUsable(observation) && attempt < MAX_LOCAL_OBSERVATION_ATTEMPTS;
        attempt += 1
      ) {
        await sleep(delayMs(attempt, 120, 360));
        observation = await this.observeTarget(updated, created, {
          includeUserHistory: false,
          includePageText: false,
        });
        if (!sameConversation(observation.url, identity)) throw new Error('COMPUTER_CHATGPT_RESTORED_TARGET_UNPROVEN');
      }
      // A created tab that still renders a signed-out shell is not a usable
      // surface. Close it instead of leaving a foreign logged-out window open.
      if (!macOsChatgptSessionUsable(observation)) throw new Error('COMPUTER_CHATGPT_BROWSER_IDENTITY_UNAVAILABLE');
      return { state: 'ready', target: this.target(identity, updated, created), observation };
    } catch (error) {
      const code = error instanceof Error ? error.message.split(':', 1)[0] : '';
      const provenInvalid =
        code === 'COMPUTER_CHATGPT_RESTORED_TARGET_UNPROVEN' ||
        code === 'COMPUTER_CHATGPT_BROWSER_IDENTITY_UNAVAILABLE';
      // Once the new physical tab is bound, transient DOM failures retain
      // its canonical identity for the next attempt, not a replacement tab.
      if (!bound || provenInvalid) {
        if (created?.tabRef()) {
          const ref = created.tabRef()!;
          try {
            await closeMacOsBrowserOwnedTab(ref.browserProduct, ref, this.timeoutMs);
          } catch (closeError) {
            return failure(closeError, 'COMPUTER_CHATGPT_TARGET_RETIRE_FAILED');
          }
        }
        try {
          await this.clearBinding(record);
        } catch (clearError) {
          return failure(clearError, 'COMPUTER_CHATGPT_TARGET_BINDING_CLEAR_FAILED');
        }
      }
      return failure(error, 'COMPUTER_CHATGPT_TARGET_RESTORE_FAILED');
    }
  }

  async refreshExact(identity: ComputerChatgptConversationIdentity): Promise<ComputerChatgptTargetResult> {
    const record = this.authority.findSurfaceByStableIdentity(this.controllerHome, identityResource(identity));
    if (!record) return await this.ensureExact(identity);
    if (record.providerBinding && record.providerBinding.providerId !== PROVIDER_ID) {
      return failure(
        new Error('COMPUTER_CHATGPT_REFRESH_FOREIGN_PROVIDER_BOUND'),
        'COMPUTER_CHATGPT_REFRESH_FOREIGN_PROVIDER_BOUND',
      );
    }
    if (record.stableIdentity.ownership !== 'provider_owned') {
      return failure(
        new Error('COMPUTER_CHATGPT_REFRESH_NOT_PROVIDER_OWNED'),
        'COMPUTER_CHATGPT_REFRESH_NOT_PROVIDER_OWNED',
      );
    }

    const binding = record.providerBinding;
    const product = productForBinding(binding);
    let page = this.pages.get(record.targetId);
    if (!page && binding?.providerId === PROVIDER_ID && product && binding.windowId && binding.tabId) {
      try {
        page = await this.reattach({
          browserProduct: product,
          windowId: binding.windowId,
          tabId: binding.tabId,
        });
      } catch (error) {
        if (!boundTabProvenGone(error)) {
          return failure(error, 'COMPUTER_CHATGPT_REFRESH_REATTACH_FAILED');
        }
      }
    }

    if (page) {
      const ref = page.tabRef();
      if (!ref) {
        return failure(
          new Error('COMPUTER_CHATGPT_REFRESH_BINDING_UNPROVEN'),
          'COMPUTER_CHATGPT_REFRESH_BINDING_UNPROVEN',
        );
      }
      try {
        await closeMacOsBrowserOwnedTab(ref.browserProduct, ref, this.timeoutMs);
      } catch (error) {
        return failure(error, 'COMPUTER_CHATGPT_REFRESH_CLOSE_FAILED');
      }
    } else if (binding?.providerId === PROVIDER_ID) {
      // A complete native reattach proved the old bound tab absent. Clearing
      // the stale mechanical binding is safe; no browser mutation occurred.
    }

    this.pages.delete(record.targetId);
    try {
      await this.clearBinding(record);
    } catch (error) {
      return failure(error, 'COMPUTER_CHATGPT_TARGET_BINDING_CLEAR_FAILED');
    }
    return await this.ensureExact(identity);
  }

  async openBootstrap(projectUrl: string, bootstrapKey: string): Promise<ComputerChatgptTargetResult> {
    const identity: ComputerChatgptBootstrapIdentity = { namespace: 'chatgpt.bootstrap', bootstrapKey, projectUrl };
    const existing = this.authority.findSurfaceByStableIdentity(this.controllerHome, identityResource(identity));
    if (existing?.providerBinding && existing.providerBinding.providerId !== PROVIDER_ID) {
      return failure(
        new Error('COMPUTER_CHATGPT_BOOTSTRAP_FOREIGN_PROVIDER_BOUND'),
        'COMPUTER_CHATGPT_BOOTSTRAP_FOREIGN_PROVIDER_BOUND',
      );
    }
    let record = this.upsert(identity, 'provider_owned');
    const cached = this.pages.get(record.targetId);
    if (cached) {
      try {
        const freshStatus = await this.sanitizeFreshRootBootstrap(identity, record, cached);
        if (this.freshRootBootstrapReady(freshStatus)) {
          await this.prepareProviderOwnedPage(record, cached);
          const modelLock = await ensureMacOsChatgptModelLock(cached);
          if (!modelLock.ready) return failure(new Error(modelLock.reason), 'COMPUTER_CHATGPT_MODEL_LOCK_UNAVAILABLE');
          return { state: 'ready', target: this.target(identity, record, cached) };
        }
        // The bound tab is provider-owned but its draft is not automation-owned.
        // Never erase or close it; abandon only the mechanical binding and mint
        // one bounded replacement below.
        await this.clearBinding(record);
        record = this.upsert(identity, 'provider_owned');
      } catch (error) {
        return failure(error, 'COMPUTER_CHATGPT_BOOTSTRAP_DRAFT_ISOLATION_FAILED');
      }
    }

    const binding = record.providerBinding;
    const boundProduct = productForBinding(binding);
    if (binding?.providerId === PROVIDER_ID && boundProduct && binding.windowId && binding.tabId) {
      try {
        const page = await this.reattach({
          browserProduct: boundProduct,
          windowId: binding.windowId,
          tabId: binding.tabId,
        });
        this.pages.set(record.targetId, page);
        const freshStatus = await this.sanitizeFreshRootBootstrap(identity, record, page);
        if (this.freshRootBootstrapReady(freshStatus)) {
          await this.prepareProviderOwnedPage(record, page);
          const modelLock = await ensureMacOsChatgptModelLock(page);
          if (!modelLock.ready) return failure(new Error(modelLock.reason), 'COMPUTER_CHATGPT_MODEL_LOCK_UNAVAILABLE');
          return { state: 'ready', target: this.target(identity, record, page) };
        }
        await this.clearBinding(record);
        record = this.upsert(identity, 'provider_owned');
      } catch (error) {
        if (!boundTabProvenGone(error)) {
          return failure(error, 'COMPUTER_CHATGPT_BOOTSTRAP_TARGET_REATTACH_FAILED');
        }
        try {
          await this.clearBinding(record);
        } catch (clearError) {
          return failure(clearError, 'COMPUTER_CHATGPT_TARGET_BINDING_CLEAR_FAILED');
        }
        record = this.upsert(identity, 'provider_owned');
      }
    }

    try {
      const preferred = this.preferredBrowser();
      for (let freshAttempt = 0; freshAttempt < 2; freshAttempt += 1) {
        const page = await this.createSingleFlight(
          projectUrl,
          preferred.product,
          preferred.windowId,
          `bootstrap:${bootstrapKey}:${projectUrl}:fresh:${freshAttempt}`,
        );
        record = await this.bind(identity, record, page, 'provider_owned');
        const freshStatus = await this.sanitizeFreshRootBootstrap(identity, record, page);
        if (!this.freshRootBootstrapReady(freshStatus)) {
          // Do not close or mutate a tab containing unrecognized/user text.
          // Drop only our binding and make at most one independent replacement.
          await this.clearBinding(record);
          record = this.upsert(identity, 'provider_owned');
          if (freshAttempt === 0) continue;
          return failure(
            new Error(`COMPUTER_CHATGPT_BOOTSTRAP_FRESH_COMPOSER_UNAVAILABLE:${freshStatus}`),
            'COMPUTER_CHATGPT_BOOTSTRAP_FRESH_COMPOSER_UNAVAILABLE',
          );
        }
        await this.prepareProviderOwnedPage(record, page);
        const modelLock = await ensureMacOsChatgptModelLock(page);
        if (!modelLock.ready) return failure(new Error(modelLock.reason), 'COMPUTER_CHATGPT_MODEL_LOCK_UNAVAILABLE');
        this.rememberBrowser(page.tabRef());
        return { state: 'ready', target: this.target(identity, record, page) };
      }
      return failure(
        new Error('COMPUTER_CHATGPT_BOOTSTRAP_FRESH_COMPOSER_UNAVAILABLE'),
        'COMPUTER_CHATGPT_BOOTSTRAP_FRESH_COMPOSER_UNAVAILABLE',
      );
    } catch (error) {
      return failure(error, 'COMPUTER_CHATGPT_BOOTSTRAP_TARGET_UNAVAILABLE');
    }
  }

  async findBySubmittedMarker(
    marker: string,
    bootstrapKey?: string,
    betweenObservations?: () => Promise<void>,
  ): Promise<ComputerChatgptTargetResult[]> {
    const inventory = await this.listTabs();
    const matches: ComputerChatgptTargetResult[] = [];
    for (const entry of inventory.entries) {
      try {
        const parsed = new URL(entry.url);
        if (parsed.protocol !== 'https:' || parsed.hostname !== 'chatgpt.com') continue;
        const page = await this.reattach({
          browserProduct: entry.browserProduct,
          windowId: entry.windowId,
          tabId: entry.tabId,
        });
        await betweenObservations?.();
        const observation = await observeMacOsChatgptPage(page, { includeUserHistory: true, includePageText: false });
        await betweenObservations?.();
        if (
          !observation.latestUserText.includes(marker) &&
          observation.userMessages?.some((message) => message.includes(marker)) !== true
        )
          continue;
        const conversation = parseConversation(observation.url);
        const identity: ComputerChatgptTargetIdentity =
          conversation ??
          (bootstrapKey
            ? { namespace: 'chatgpt.bootstrap', bootstrapKey, projectUrl: observation.url }
            : (undefined as never));
        if (!identity) continue;
        const ref = page.tabRef();
        const bound = ref
          ? this.authority.findSurfaceByProviderBinding(this.controllerHome, {
              providerId: PROVIDER_ID,
              ...ref,
              observedAt: new Date().toISOString(),
            })
          : undefined;
        if (
          conversation &&
          bound?.stableIdentity.resource?.namespace === 'chatgpt.bootstrap' &&
          bound.stableIdentity.resource.key === bootstrapKey
        ) {
          // Marker discovery proves the submitted turn; it must not compete
          // with the bootstrap for ownership of the same physical tab. The
          // caller explicitly promotes this binding after reading the match.
          matches.push({ state: 'ready', target: this.target(identity, bound, page), observation });
          continue;
        }
        let record = this.upsert(identity, 'user_owned');
        record = await this.bind(identity, record, page, 'user_owned');
        matches.push({ state: 'ready', target: this.target(identity, record, page), observation });
      } catch {
        /* one unreadable tab is not causal proof */
      }
    }
    return matches;
  }

  async promoteBootstrap(
    targetId: string,
    identity: ComputerChatgptConversationIdentity,
  ): Promise<ComputerChatgptTargetResult> {
    const previous = this.authority.getSurface(this.controllerHome, targetId);
    if (!previous)
      return failure(
        new Error('COMPUTER_CHATGPT_BOOTSTRAP_TARGET_MISSING'),
        'COMPUTER_CHATGPT_BOOTSTRAP_TARGET_MISSING',
      );
    if (previous.providerBinding && previous.providerBinding.providerId !== PROVIDER_ID) {
      return {
        state: 'unavailable',
        failure: {
          code: 'COMPUTER_CHATGPT_BOOTSTRAP_PROVIDER_MISMATCH',
          retryable: false,
          phase: 'pre_mutation',
          failoverSafe: true,
        },
      };
    }

    let page = this.pages.get(targetId);
    if (!page) {
      const binding = previous.providerBinding;
      const product = productForBinding(binding);
      if (binding?.providerId !== PROVIDER_ID || !product || !binding.windowId || !binding.tabId) {
        return failure(
          new Error('COMPUTER_CHATGPT_BOOTSTRAP_PROVIDER_BINDING_MISSING'),
          'COMPUTER_CHATGPT_BOOTSTRAP_PROVIDER_BINDING_MISSING',
        );
      }
      try {
        page = await this.reattach({
          browserProduct: product,
          windowId: binding.windowId,
          tabId: binding.tabId,
        });
      } catch (error) {
        return failure(error, 'COMPUTER_CHATGPT_BOOTSTRAP_PROMOTION_REATTACH_FAILED');
      }
    }

    try {
      // Runtime restarts clear only the in-memory page cache; the exact physical
      // binding remains durable. Re-prove that tab is now the canonical
      // conversation before transferring its binding away from the bootstrap.
      const before = await observeMacOsChatgptPage(page, {
        includeUserHistory: false,
        includePageText: false,
      });
      if (!sameConversation(before.url, identity)) {
        return failure(
          new Error('COMPUTER_CHATGPT_BOOTSTRAP_PROMOTION_IDENTITY_MISMATCH'),
          'COMPUTER_CHATGPT_BOOTSTRAP_PROMOTION_IDENTITY_MISMATCH',
        );
      }

      await this.authority.withSurfaceLease(this.controllerHome, targetId, async (lease) => {
        lease.clearBinding();
      });
      let record = this.upsert(identity, 'provider_owned');
      record = await this.bind(identity, record, page, 'provider_owned');
      this.pages.delete(targetId);
      this.authority.tombstoneSurface(this.controllerHome, targetId);
      const observation = await this.observeTarget(record, page, { includeUserHistory: false, includePageText: false });
      return { state: 'ready', target: this.target(identity, record, page), observation };
    } catch (error) {
      return failure(error, 'COMPUTER_CHATGPT_BOOTSTRAP_PROMOTION_FAILED');
    }
  }

  async cleanup(activeResourceKeys: readonly string[]): Promise<void> {
    const active = new Set(activeResourceKeys);
    for (const record of this.authority.listAllSurfaces(this.controllerHome)) {
      const resource = record.stableIdentity.resource;
      if (!resource || (resource.namespace !== 'chatgpt.conversation' && resource.namespace !== 'chatgpt.bootstrap'))
        continue;
      const resourceKey = `${resource.namespace}:${resource.key}`;
      if (active.has(resourceKey) || !record.providerBinding || record.providerBinding.providerId !== PROVIDER_ID)
        continue;
      const product = productForBinding(record.providerBinding);
      const page = this.pages.get(record.targetId);
      let resolved = page;
      if (!resolved && product && record.providerBinding.windowId && record.providerBinding.tabId) {
        try {
          resolved = await this.reattach({
            browserProduct: product,
            windowId: record.providerBinding.windowId,
            tabId: record.providerBinding.tabId,
          });
        } catch {
          /* stale binding */
        }
      }
      if (resolved && record.stableIdentity.ownership === 'provider_owned') {
        const ref = resolved.tabRef();
        if (ref) await closeMacOsBrowserOwnedTab(ref.browserProduct, ref, this.timeoutMs).catch(() => undefined);
      }
      this.pages.delete(record.targetId);
      await this.authority
        .withSurfaceLease(this.controllerHome, record.targetId, async (lease) => {
          lease.clearBinding();
        })
        .catch(() => undefined);
      if (resource.namespace === 'chatgpt.bootstrap')
        this.authority.tombstoneSurface(this.controllerHome, record.targetId);
    }
  }

  async release(targetId: string): Promise<void> {
    const record = this.authority.getSurface(this.controllerHome, targetId);
    if (!record) {
      this.pages.delete(targetId);
      return;
    }
    if (record.providerBinding && record.providerBinding.providerId !== PROVIDER_ID) return;
    const page = this.pages.get(targetId);
    this.pages.delete(targetId);
    if (page && record.stableIdentity.ownership === 'provider_owned') {
      const ref = page.tabRef();
      if (ref) await closeMacOsBrowserOwnedTab(ref.browserProduct, ref, this.timeoutMs).catch(() => undefined);
    }
    await this.authority
      .withSurfaceLease(this.controllerHome, targetId, async (lease) => {
        lease.clearBinding();
      })
      .catch(() => undefined);
  }

  async close(): Promise<void> {
    // Runtime/adapter shutdown is not semantic target retirement. Keep the
    // provider tab and durable provider binding intact so the next Runtime can
    // reattach to the same exact conversation without manufacturing a tab.
    this.pages.clear();
  }
}
