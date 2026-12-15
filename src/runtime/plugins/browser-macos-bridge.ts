import { execFile } from 'child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { basename, extname } from 'path';
import {
  callBrowserAutomationBroker,
  captureBrowserAutomationRegion,
  type BrowserAutomationBrokerAction,
  type BrowserAutomationSemanticTargetProof,
  type BrowserAutomationTrustedInput,
  type BrowserAutomationTrustedInputRequest,
} from './browser-automation-service';
import { AssistantPluginError } from './errors';
import type { BrowserNativeAttachAttempt, BrowserNativeProduct } from '../../../packages/protocols/browser/index';

const RECORD_SEPARATOR = String.fromCharCode(30);
const DEFAULT_NATIVE_TIMEOUT_MS = 5_000;
// ChatGPT-class pages routinely keep the renderer busy for many seconds after a
// fill dispatches React state updates, so a `execute_javascript` Apple Event can
// legitimately need more than the action's small default before its reply
// arrives. The sidecar bounds any request to its own 30 s cap.
const NATIVE_JS_EVENT_TIMEOUT_MS = 20_000;
const MAX_NATIVE_OUTPUT_BYTES = 1_048_576;
const MAX_NATIVE_BROWSER_FILE_ATTACH_BYTES = 16 * 1024 * 1024;

export type MacOsBrowserProduct = BrowserNativeProduct;

export interface MacOsBrowserAutomationTiming {
  action: BrowserAutomationBrokerAction['action'];
  product?: MacOsBrowserProduct;
  windowId?: string;
  tabId?: string;
  dispatchKind: 'broker' | 'test_hook' | 'not_dispatched';
  processPreconditionMs: number;
  brokerRoundTripMs?: number;
  testHookRoundTripMs?: number;
  totalMs: number;
  outcome: 'succeeded' | 'failed';
  errorCode?: string;
}

interface MacOsBrowserDefinition {
  product: MacOsBrowserProduct;
  appName: string;
  bundleId: string;
  processName: string;
  appPaths: string[];
}

export interface MacOsBrowserTabRef {
  windowId: string;
  tabId: string;
}

export interface MacOsBrowserCreateTabNavigationProvenance {
  provenanceVersion: 1;
  requestedUrl: string;
  assignmentAccepted: true;
  acceptedBy?: string;
  observedUrlAfterAssignment?: string;
}

export interface MacOsBrowserCreateTabEvidence {
  ref: MacOsBrowserTabRef;
  refSource: 'structured' | 'legacy_value';
  navigation?: MacOsBrowserCreateTabNavigationProvenance;
}

export interface MacOsBrowserMetadata {
  product: MacOsBrowserProduct;
  appName: string;
  bundleId: string;
  frontmost: boolean;
  url: string;
  title: string;
  bounds: { x: number; y: number; width: number; height: number };
  windowId?: string;
  tabId?: string;
  active?: boolean;
  loading?: boolean;
}

export interface MacOsBrowserTabInventoryEntry {
  windowId: string;
  tabId: string;
  url: string;
  title: string;
  active: boolean;
  /** True when this tab is active in the frontmost browser window. */
  frontmost?: boolean;
}

export interface MacOsBrowserTabInventory {
  product: MacOsBrowserProduct;
  tabs: MacOsBrowserTabInventoryEntry[];
  truncated: boolean;
}

export type MacOsBrowserAttachAttempt = BrowserNativeAttachAttempt;

export interface MacOsBrowserAttachment {
  metadata: MacOsBrowserMetadata;
  attempts: MacOsBrowserAttachAttempt[];
}

export interface MacOsBrowserAttachObservation {
  checkedAt: string;
  ready: boolean;
  selectedProduct?: MacOsBrowserProduct;
  attempts: MacOsBrowserAttachAttempt[];
}

export function macOsBrowserJavaScriptAutomationDisabled(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Executing JavaScript through AppleScript is turned off|allow JavaScript from Apple Events/i.test(message);
}

interface MacOsBrowserRuntimeHooks {
  platform: NodeJS.Platform;
  appExists(path: string): boolean;
  processRunning(processName: string, timeoutMs: number): Promise<boolean>;
  // Test-only escape hatches. Production intentionally leaves these undefined so
  // Apple Events and screen capture are attributed to the stable helper process.
  runAppleScript?: (script: string, args: string[], timeoutMs: number) => Promise<string>;
  tabInventory?: (product: MacOsBrowserProduct, timeoutMs: number) => Promise<MacOsBrowserTabInventory>;
  captureRegion?: (
    region: { x: number; y: number; width: number; height: number },
    path: string,
    timeoutMs: number,
  ) => Promise<Buffer>;
  trustedInput?: (
    request: Extract<BrowserAutomationBrokerAction, { action: 'trusted_input' }>,
    timeoutMs: number,
  ) => Promise<void>;
  browserAutomationBroker?: (
    request: BrowserAutomationBrokerAction,
    timeoutMs: number,
  ) => Promise<Record<string, unknown>>;
  // Test-only phase observer. It never receives script contents, page values, or credentials.
  onAutomationTiming?: (timing: MacOsBrowserAutomationTiming) => void;
}

function execFileText(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: MAX_NATIVE_OUTPUT_BYTES,
        env: {
          PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          LANG: process.env.LANG,
          LC_ALL: process.env.LC_ALL,
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          const diagnostic = String(stderr || error.message)
            .trim()
            .slice(-2_000);
          reject(new Error(diagnostic || error.message, { cause: error }));
          return;
        }
        resolve(String(stdout).trim());
      },
    );
  });
}

const defaultRuntimeHooks: MacOsBrowserRuntimeHooks = {
  platform: process.platform,
  appExists: (path) => existsSync(path),
  processRunning: async (processName, timeoutMs) => {
    try {
      // Process existence only: the canonical Computer provider owns exact
      // GUI PID selection and rejects ambiguous or unverified targets.
      await execFileText('/usr/bin/pgrep', ['-x', processName], timeoutMs);
      return true;
    } catch (error) {
      // pgrep's no-match exit is absence; timeout/permission/transport failure
      // cannot prove that an application's tabs are absent.
      const cause = error instanceof Error ? error.cause : undefined;
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 1) return false;
      throw error;
    }
  },
};

export function parseMacOsBrowserCreateTabBrokerResult(result: Record<string, unknown>): MacOsBrowserCreateTabEvidence {
  const structuredRef = result.ref;
  let ref: MacOsBrowserTabRef;
  let refSource: MacOsBrowserCreateTabEvidence['refSource'];
  if (structuredRef !== undefined) {
    if (!structuredRef || typeof structuredRef !== 'object' || Array.isArray(structuredRef)) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned an invalid create-tab ref.',
        { retryable: true },
      );
    }
    const record = structuredRef as Record<string, unknown>;
    if (
      typeof record.windowId !== 'string' ||
      !record.windowId.trim() ||
      typeof record.tabId !== 'string' ||
      !record.tabId.trim()
    ) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned an incomplete create-tab ref.',
        { retryable: true },
      );
    }
    ref = { windowId: record.windowId, tabId: record.tabId };
    refSource = 'structured';
    if (typeof result.value === 'string') {
      const legacyParts = result.value.split(RECORD_SEPARATOR);
      if (legacyParts.length >= 2) {
        const legacyRef = {
          windowId: parseBrowserId(legacyParts[0] ?? '', 'window id'),
          tabId: parseBrowserId(legacyParts[1] ?? '', 'tab id'),
        };
        if (legacyRef.windowId !== ref.windowId || legacyRef.tabId !== ref.tabId) {
          throw new AssistantPluginError(
            'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
            'Stable Forge macOS capability broker returned conflicting structured and legacy create-tab refs.',
            { retryable: true },
          );
        }
      }
    }
  } else {
    if (typeof result.value !== 'string') {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned no create-tab ref.',
        { retryable: true },
      );
    }
    const parts = result.value.split(RECORD_SEPARATOR);
    if (parts.length < 2)
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned incomplete legacy create-tab metadata.',
        { retryable: true },
      );
    ref = { windowId: parseBrowserId(parts[0] ?? '', 'window id'), tabId: parseBrowserId(parts[1] ?? '', 'tab id') };
    refSource = 'legacy_value';
  }

  const navigationValue = result.navigation;
  if (navigationValue === undefined) return { ref, refSource };
  if (!navigationValue || typeof navigationValue !== 'object' || Array.isArray(navigationValue)) {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned invalid create-tab navigation provenance.',
      { retryable: true },
    );
  }
  const navigation = navigationValue as Record<string, unknown>;
  if (
    navigation.provenanceVersion !== 1 ||
    typeof navigation.requestedUrl !== 'string' ||
    navigation.assignmentAccepted !== true
  ) {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned incomplete create-tab navigation provenance.',
      { retryable: true },
    );
  }
  if (navigation.acceptedBy !== undefined && typeof navigation.acceptedBy !== 'string') {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned invalid create-tab acceptedBy provenance.',
      { retryable: true },
    );
  }
  if (
    navigation.observedUrlAfterAssignment !== undefined &&
    typeof navigation.observedUrlAfterAssignment !== 'string'
  ) {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned invalid create-tab observed URL provenance.',
      { retryable: true },
    );
  }
  const acceptedBy = typeof navigation.acceptedBy === 'string' ? navigation.acceptedBy : undefined;
  const observedUrlAfterAssignment =
    typeof navigation.observedUrlAfterAssignment === 'string' ? navigation.observedUrlAfterAssignment : undefined;
  return {
    ref,
    refSource,
    navigation: {
      provenanceVersion: 1,
      requestedUrl: navigation.requestedUrl,
      assignmentAccepted: true,
      ...(acceptedBy ? { acceptedBy } : {}),
      ...(observedUrlAfterAssignment ? { observedUrlAfterAssignment } : {}),
    },
  };
}

async function runCreateTabAutomation(
  request: Extract<BrowserAutomationBrokerAction, { action: 'create_tab' }>,
  testScript: string,
  testArgs: string[],
  timeoutMs: number,
): Promise<MacOsBrowserCreateTabEvidence> {
  const useTestHook = Boolean(runtimeHooks.runAppleScript);
  return await timeMacOsBrowserAutomation(
    request,
    useTestHook ? 'test_hook' : 'broker',
    () => assertMacOsBrowserApplicationRunning(request.product, timeoutMs),
    async () =>
      useTestHook
        ? parseMacOsBrowserCreateTabBrokerResult({
            value: await runtimeHooks.runAppleScript!(testScript, testArgs, timeoutMs),
          })
        : parseMacOsBrowserCreateTabBrokerResult(await dispatchMacOsBrowserAutomationBroker(request, timeoutMs)),
  );
}

async function runBrowserAutomationText(
  request: BrowserAutomationBrokerAction,
  testScript: string,
  testArgs: string[],
  timeoutMs: number,
): Promise<string> {
  // AppleScript `tell application` starts an application that is not already
  // running while it compiles the script. Every browser entry point therefore
  // fails closed unless the exact browser process is already live, so routine
  // inventory/reconcile work can never launch the user's browser or hand Forge
  // an unauthenticated profile.
  const useTestHook = Boolean(runtimeHooks.runAppleScript);
  return await timeMacOsBrowserAutomation(
    request,
    useTestHook ? 'test_hook' : 'broker',
    'product' in request ? () => assertMacOsBrowserApplicationRunning(request.product, timeoutMs) : undefined,
    async () => {
      if (useTestHook) return await runtimeHooks.runAppleScript!(testScript, testArgs, timeoutMs);
      const result = await dispatchMacOsBrowserAutomationBroker(request, timeoutMs);
      if (typeof result.value !== 'string') {
        throw new AssistantPluginError(
          'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
          'Stable Forge macOS capability broker returned an invalid text result.',
          { retryable: true },
        );
      }
      return result.value;
    },
  );
}

/**
 * Non-launching precondition for every Apple Events browser operation.
 * Path existence is checked without scripting the application, and process
 * liveness comes from the process table, so neither probe can start a browser.
 */
export async function assertMacOsBrowserApplicationRunning(
  product: MacOsBrowserProduct,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<void> {
  const browser = browserDefinition(product);
  const details = { browserProduct: product, bundleId: browser.bundleId, appName: browser.appName };
  if (runtimeHooks.platform !== 'darwin') {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_NATIVE_APP_UNSUPPORTED_PLATFORM',
      `Native ${browser.appName} Apple Events are unavailable on ${runtimeHooks.platform}.`,
      { retryable: false, details },
    );
  }
  if (!browser.appPaths.some((path) => runtimeHooks.appExists(path))) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_NATIVE_APP_NOT_INSTALLED',
      `${browser.appName} is not installed; Forge never installs or substitutes a browser application.`,
      { retryable: false, details },
    );
  }
  if (!(await runtimeHooks.processRunning(browser.processName, timeoutMs))) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_NATIVE_APP_NOT_RUNNING',
      `${browser.appName} is not running; Forge never launches a browser application implicitly.`,
      { retryable: true, details },
    );
  }
}

/**
 * Start only the browser family already chosen by the Computer target. This
 * is deliberately narrower than a generic browser launch: it never guesses a
 * product, profile, or authentication identity. The caller must have a
 * durable preferred product and must still verify the resulting ChatGPT page
 * before any provider mutation.
 */
export async function ensureMacOsBrowserApplicationRunning(
  product: MacOsBrowserProduct,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<void> {
  const browser = browserDefinition(product);
  if (runtimeHooks.platform !== 'darwin')
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_NATIVE_APP_UNSUPPORTED_PLATFORM',
      `Native ${browser.appName} Apple Events are unavailable on ${runtimeHooks.platform}.`,
      { retryable: false, details: { browserProduct: product } },
    );
  if (!browser.appPaths.some((path) => runtimeHooks.appExists(path)))
    throw new AssistantPluginError('PLUGIN_BROWSER_NATIVE_APP_NOT_INSTALLED', `${browser.appName} is not installed.`, {
      retryable: false,
      details: { browserProduct: product },
    });
  if (await runtimeHooks.processRunning(browser.processName, timeoutMs)) return;
  await execFileText('/usr/bin/open', ['-a', browser.appName], timeoutMs);
  const deadline = Date.now() + Math.max(1_000, timeoutMs);
  while (Date.now() < deadline) {
    if (await runtimeHooks.processRunning(browser.processName, Math.min(1_000, timeoutMs))) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new AssistantPluginError(
    'PLUGIN_BROWSER_NATIVE_APP_START_TIMEOUT',
    `${browser.appName} did not become available after Forge started the remembered browser family.`,
    { retryable: true, details: { browserProduct: product } },
  );
}

async function captureBrowserAutomation(
  region: { x: number; y: number; width: number; height: number },
  path: string,
  timeoutMs: number,
  target?: { product: MacOsBrowserProduct; ref?: MacOsBrowserTabRef },
): Promise<Buffer> {
  const useTestHook = Boolean(runtimeHooks.captureRegion);
  const bytes = await timeMacOsBrowserAutomation(
    { action: 'capture_region', region },
    useTestHook ? 'test_hook' : 'broker',
    undefined,
    async () =>
      useTestHook
        ? await runtimeHooks.captureRegion!(region, path, timeoutMs)
        : await captureBrowserAutomationRegion(region, timeoutMs),
    target,
  );
  if (!useTestHook) writeFileSync(path, bytes);
  return bytes;
}

async function sendBrowserTrustedInput(
  request: BrowserAutomationTrustedInputRequest,
  timeoutMs: number,
): Promise<void> {
  const useTestHook = Boolean(runtimeHooks.trustedInput);
  try {
    await timeMacOsBrowserAutomation(
      request,
      useTestHook ? 'test_hook' : 'broker',
      () => assertMacOsBrowserApplicationRunning(request.product, timeoutMs),
      async () => {
        if (useTestHook) {
          await runtimeHooks.trustedInput!(request, timeoutMs);
          return;
        }
        const result = await callBrowserAutomationBroker(request, timeoutMs);
        if (result.performed !== true) {
          throw new AssistantPluginError(
            'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
            'Stable Forge macOS capability broker did not confirm trusted browser input.',
            { retryable: true },
          );
        }
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (
      (error instanceof AssistantPluginError && error.code === 'BROWSER_AUTOMATION_ACTION_UNSUPPORTED') ||
      /\bBROWSER_AUTOMATION_ACTION_UNSUPPORTED\b/.test(message)
    ) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
        'The configured Computer input provider does not support native browser trusted input. Keep the exact tab explicitly foregrounded and use a separately grounded Computer interaction, or upgrade the configured provider.',
        { retryable: false, details: { browserProduct: request.product, requiredProviderAction: 'trusted_input' } },
      );
    }
    throw error;
  }
}

let runtimeHooks: MacOsBrowserRuntimeHooks = { ...defaultRuntimeHooks };

function dispatchMacOsBrowserAutomationBroker(
  request: BrowserAutomationBrokerAction,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  return runtimeHooks.browserAutomationBroker
    ? runtimeHooks.browserAutomationBroker(request, timeoutMs)
    : callBrowserAutomationBroker(request, timeoutMs);
}

async function timeMacOsBrowserAutomation<T>(
  request: BrowserAutomationBrokerAction,
  requestedDispatchKind: Exclude<MacOsBrowserAutomationTiming['dispatchKind'], 'not_dispatched'>,
  precondition: (() => Promise<void>) | undefined,
  dispatch: () => Promise<T>,
  timingTarget?: { product?: MacOsBrowserProduct; ref?: MacOsBrowserTabRef },
): Promise<T> {
  const observer = runtimeHooks.onAutomationTiming;
  if (!observer) {
    await precondition?.();
    return await dispatch();
  }
  const startedAt = performance.now();
  let processPreconditionMs = 0;
  let brokerRoundTripMs: number | undefined;
  let testHookRoundTripMs: number | undefined;
  let dispatchKind: MacOsBrowserAutomationTiming['dispatchKind'] = 'not_dispatched';
  let outcome: MacOsBrowserAutomationTiming['outcome'] = 'failed';
  let errorCode: string | undefined;
  let resultRef: MacOsBrowserTabRef | undefined;
  try {
    if (precondition) {
      const preconditionStartedAt = performance.now();
      try {
        await precondition();
      } finally {
        processPreconditionMs = Math.round((performance.now() - preconditionStartedAt) * 10) / 10;
      }
    }
    dispatchKind = requestedDispatchKind;
    const dispatchStartedAt = performance.now();
    try {
      const result = await dispatch();
      if (!('ref' in request) && result && typeof result === 'object')
        resultRef = (result as { ref?: MacOsBrowserTabRef }).ref;
      outcome = 'succeeded';
      return result;
    } finally {
      const elapsed = Math.round((performance.now() - dispatchStartedAt) * 10) / 10;
      if (requestedDispatchKind === 'test_hook') testHookRoundTripMs = elapsed;
      else brokerRoundTripMs = elapsed;
    }
  } catch (error) {
    errorCode = error instanceof AssistantPluginError ? error.code : undefined;
    throw error;
  } finally {
    const ref = 'ref' in request ? request.ref : (resultRef ?? timingTarget?.ref);
    const product = 'product' in request ? request.product : timingTarget?.product;
    try {
      observer({
        action: request.action,
        ...(product ? { product } : {}),
        ...(ref?.windowId ? { windowId: ref.windowId } : {}),
        ...(ref?.tabId ? { tabId: ref.tabId } : {}),
        dispatchKind,
        processPreconditionMs,
        ...(brokerRoundTripMs !== undefined ? { brokerRoundTripMs } : {}),
        ...(testHookRoundTripMs !== undefined ? { testHookRoundTripMs } : {}),
        totalMs: Math.round((performance.now() - startedAt) * 10) / 10,
        outcome,
        ...(errorCode ? { errorCode } : {}),
      });
    } catch {
      // Test-only telemetry must never alter the browser action's outcome.
    }
  }
}

let lastAttachObservation: MacOsBrowserAttachObservation | undefined;
const MAX_WARM_NATIVE_PAGE_HANDLES = 128;
const warmNativePageHandles = new Map<string, MacOsAppleEventsPage>();

function nativePageHandleKey(product: MacOsBrowserProduct, ref: MacOsBrowserTabRef): string {
  // tabId is the stable browser entity. The windowId is only a mutable placement hint and
  // is re-resolved from live inventory immediately before exact-target Apple Events operations.
  return `${product}:${ref.tabId}`;
}

function rememberMacOsBrowserPageHandle(
  product: MacOsBrowserProduct,
  ref: MacOsBrowserTabRef,
  page: MacOsAppleEventsPage,
): void {
  const key = nativePageHandleKey(product, ref);
  warmNativePageHandles.delete(key);
  warmNativePageHandles.set(key, page);
  while (warmNativePageHandles.size > MAX_WARM_NATIVE_PAGE_HANDLES) {
    const oldest = warmNativePageHandles.keys().next().value;
    if (typeof oldest !== 'string') break;
    warmNativePageHandles.delete(oldest);
  }
}

export function invalidateMacOsBrowserPageHandle(product: MacOsBrowserProduct, ref: MacOsBrowserTabRef): void {
  warmNativePageHandles.delete(nativePageHandleKey(product, ref));
}

export function invalidateMacOsBrowserPageHandles(): void {
  warmNativePageHandles.clear();
}

export function macOsBrowserPageHandleStale(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /FORGE_BROWSER_TAB_NOT_FOUND|BROWSER_AUTOMATION_TAB_NOT_FOUND|target tab.*not found|can[’']t get tab .*invalid index.*-1719/i.test(
    message,
  );
}

export function setMacOsBrowserRuntimeHooksForTest(hooks: Partial<MacOsBrowserRuntimeHooks>): void {
  runtimeHooks = { ...defaultRuntimeHooks, ...hooks };
}

export function resetMacOsBrowserRuntimeHooksForTest(): void {
  runtimeHooks = { ...defaultRuntimeHooks };
  lastAttachObservation = undefined;
  warmNativePageHandles.clear();
}

export function getMacOsBrowserAttachObservation(): MacOsBrowserAttachObservation | undefined {
  return lastAttachObservation
    ? { ...lastAttachObservation, attempts: lastAttachObservation.attempts.map((attempt) => ({ ...attempt })) }
    : undefined;
}

function recordSuccessfulMacOsBrowserAttachment(attachment: MacOsBrowserAttachment): void {
  lastAttachObservation = {
    checkedAt: new Date().toISOString(),
    ready: true,
    selectedProduct: attachment.metadata.product,
    attempts: attachment.attempts.map((attempt) => ({ ...attempt })),
  };
}

const BROWSERS: Record<MacOsBrowserProduct, MacOsBrowserDefinition> = {
  chrome: {
    product: 'chrome',
    appName: 'Google Chrome',
    bundleId: 'com.google.Chrome',
    processName: 'Google Chrome',
    appPaths: ['/Applications/Google Chrome.app', `${homedir()}/Applications/Google Chrome.app`],
  },
  vivaldi: {
    product: 'vivaldi',
    appName: 'Vivaldi',
    bundleId: 'com.vivaldi.Vivaldi',
    processName: 'Vivaldi',
    appPaths: ['/Applications/Vivaldi.app', `${homedir()}/Applications/Vivaldi.app`],
  },
};

function browserDefinition(product: MacOsBrowserProduct): MacOsBrowserDefinition {
  return BROWSERS[product];
}

function quotedAppleScript(value: string): string {
  return JSON.stringify(value);
}

function browserTellScript(browser: MacOsBrowserDefinition, body: string): string {
  return `tell application ${quotedAppleScript(browser.appName)}\n${body}\nend tell`;
}

function metadataScript(browser: MacOsBrowserDefinition): string {
  return browserTellScript(
    browser,
    `
if (count of windows) is 0 then error "FORGE_NO_BROWSER_WINDOW"
set targetWindow to front window
set targetTab to active tab of targetWindow
set windowBounds to bounds of targetWindow
set separator to ASCII character 30
return (frontmost as text) & separator & (URL of targetTab as text) & separator & (title of targetTab as text) & separator & ((item 1 of windowBounds) as text) & separator & ((item 2 of windowBounds) as text) & separator & ((item 3 of windowBounds) as text) & separator & ((item 4 of windowBounds) as text) & separator & ((id of targetWindow) as text) & separator & ((id of targetTab) as text) & separator & "true" & separator & (loading of targetTab as text)
`,
  );
}

function listTabsScript(browser: MacOsBrowserDefinition): string {
  return `on replaceText(sourceText, needle, replacement)
  set previousDelimiters to AppleScript's text item delimiters
  set AppleScript's text item delimiters to needle
  set sourceItems to every text item of sourceText
  set AppleScript's text item delimiters to replacement
  set resultText to sourceItems as text
  set AppleScript's text item delimiters to previousDelimiters
  return resultText
end replaceText

on cleanField(sourceText, recordSeparator, fieldSeparator)
  set cleaned to my replaceText(sourceText as text, recordSeparator, " ")
  return my replaceText(cleaned, fieldSeparator, " ")
end cleanField

${browserTellScript(
  browser,
  `
set recordSeparator to ASCII character 30
set fieldSeparator to ASCII character 31
set maxTabs to 256
set returnedCount to 0
set truncatedInventory to false
set outputText to "false"
set frontWindowId to ""
if (count of windows) is greater than 0 then set frontWindowId to ((id of front window) as text)
repeat with candidateWindow in windows
  set activeTabId to ""
  try
    set activeTabId to ((id of active tab of candidateWindow) as text)
  end try
  repeat with candidateTab in tabs of candidateWindow
    if returnedCount is greater than or equal to maxTabs then
      set truncatedInventory to true
      exit repeat
    end if
    set candidateWindowId to ((id of candidateWindow) as text)
    set candidateTabId to ((id of candidateTab) as text)
    set candidateFrontmost to (candidateWindowId is frontWindowId)
    set candidateURL to my cleanField((URL of candidateTab as text), recordSeparator, fieldSeparator)
    set candidateTitle to my cleanField((title of candidateTab as text), recordSeparator, fieldSeparator)
    set candidateActive to (candidateTabId is activeTabId)
    set outputText to outputText & recordSeparator & candidateWindowId & fieldSeparator & candidateTabId & fieldSeparator & (candidateActive as text) & fieldSeparator & (candidateFrontmost as text) & fieldSeparator & candidateURL & fieldSeparator & candidateTitle
    set returnedCount to returnedCount + 1
  end repeat
  if truncatedInventory then exit repeat
end repeat
if truncatedInventory then
  set outputText to "true" & text 6 thru -1 of outputText
end if
return outputText
`,
)}
`;
}

function parseTabInventory(product: MacOsBrowserProduct, raw: string): MacOsBrowserTabInventory {
  const records = raw.split(RECORD_SEPARATOR);
  const marker = (records.shift() ?? '').trim().toLowerCase();
  if (marker !== 'true' && marker !== 'false') {
    throw new AssistantPluginError(
      'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
      'Stable Forge macOS capability broker returned an invalid browser tab inventory marker.',
      { retryable: true },
    );
  }
  const tabs: MacOsBrowserTabInventoryEntry[] = [];
  const fieldSeparator = String.fromCharCode(31);
  for (const record of records) {
    if (!record) continue;
    const fields = record.split(fieldSeparator);
    if (fields.length < 5) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned incomplete browser tab inventory metadata.',
        { retryable: true },
      );
    }
    const windowId = (fields[0] ?? '').trim();
    const tabId = (fields[1] ?? '').trim();
    const activeText = (fields[2] ?? '').trim().toLowerCase();
    const hasFrontmostField = fields.length >= 6 && ['true', 'false'].includes((fields[3] ?? '').trim().toLowerCase());
    const frontmostText = hasFrontmostField ? (fields[3] ?? '').trim().toLowerCase() : undefined;
    if (
      !windowId ||
      !tabId ||
      (activeText !== 'true' && activeText !== 'false') ||
      (fields.length >= 6 && !hasFrontmostField)
    ) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker returned invalid browser tab inventory metadata.',
        { retryable: true },
      );
    }
    tabs.push({
      windowId,
      tabId,
      active: activeText === 'true',
      ...(frontmostText ? { frontmost: frontmostText === 'true' } : {}),
      url: fields[hasFrontmostField ? 4 : 3] ?? '',
      title: fields.slice(hasFrontmostField ? 5 : 4).join(fieldSeparator),
    });
    if (tabs.length > 256) {
      throw new AssistantPluginError(
        'PLUGIN_MACOS_CAPABILITY_BROKER_PROTOCOL_ERROR',
        'Stable Forge macOS capability broker exceeded the bounded browser tab inventory size.',
        { retryable: true },
      );
    }
  }
  return { product, tabs, truncated: marker === 'true' };
}

function targetTabPreamble(ref: MacOsBrowserTabRef): string {
  return `set targetTabId to ${quotedAppleScript(ref.tabId)}
set targetWindowId to ${quotedAppleScript(ref.windowId)}
set targetWindow to missing value
set targetTab to missing value
-- Prefer the saved window before enumerating tabs across every window.
repeat with candidateWindow in windows
  if ((id of candidateWindow) as text) is targetWindowId then
    set targetWindow to candidateWindow
    repeat with candidateTab in tabs of candidateWindow
      if ((id of candidateTab) as text) is targetTabId then
        set targetTab to candidateTab
        exit repeat
      end if
    end repeat
    exit repeat
  end if
end repeat
-- A tab may move between windows without changing its stable ID.
-- Search other windows only when the saved window no longer contains that exact tab.
if targetTab is missing value then
  repeat with candidateWindow in windows
    if targetWindow is missing value or ((id of candidateWindow) as text) is not targetWindowId then
      repeat with candidateTab in tabs of candidateWindow
        if ((id of candidateTab) as text) is targetTabId then
          set targetWindow to candidateWindow
          set targetTab to candidateTab
          exit repeat
        end if
      end repeat
    end if
    if targetTab is not missing value then exit repeat
  end repeat
end if
if targetTab is missing value then error "FORGE_BROWSER_TAB_NOT_FOUND:" & targetTabId`;
}

function targetMetadataScript(browser: MacOsBrowserDefinition, ref: MacOsBrowserTabRef): string {
  return browserTellScript(
    browser,
    `
${targetTabPreamble(ref)}
set windowBounds to bounds of targetWindow
set separator to ASCII character 30
set targetIsActive to ((id of active tab of targetWindow) is (id of targetTab))
return (frontmost as text) & separator & (URL of targetTab as text) & separator & "" & separator & ((item 1 of windowBounds) as text) & separator & ((item 2 of windowBounds) as text) & separator & ((item 3 of windowBounds) as text) & separator & ((item 4 of windowBounds) as text) & separator & ((id of targetWindow) as text) & separator & ((id of targetTab) as text) & separator & (targetIsActive as text) & separator & (loading of targetTab as text)
`,
  );
}

function activateTargetTabScript(browser: MacOsBrowserDefinition, ref: MacOsBrowserTabRef): string {
  return browserTellScript(
    browser,
    `
${targetTabPreamble(ref)}
-- Activating by position is only safe inside the same enumeration that produced
-- the index. A tab created or closed by the provider between those two steps
-- makes the positional write fail with -1719 ("Can't get item N of every tab"),
-- so each attempt re-reads the tab list, bounds the index and verifies the exact
-- tab became active before it is reported as done.
set targetTabIdText to ((id of targetTab) as text)
set activationConfirmed to false
repeat 3 times
  set targetTabIndex to 0
  set candidateIndex to 0
  repeat with candidateTab in tabs of targetWindow
    set candidateIndex to candidateIndex + 1
    if ((id of candidateTab) as text) is targetTabIdText then set targetTabIndex to candidateIndex
  end repeat
  if targetTabIndex is greater than 0 then
    try
      if targetTabIndex is less than or equal to (count of tabs of targetWindow) then
        set active tab index of targetWindow to targetTabIndex
        if ((id of active tab of targetWindow) as text) is targetTabIdText then set activationConfirmed to true
      end if
    end try
  end if
  if activationConfirmed then exit repeat
  delay 0.05
end repeat
set index of targetWindow to 1
activate
`,
  );
}

function createOwnedTabScript(browser: MacOsBrowserDefinition, preferredWindowId?: string): string {
  return `on run argv
set targetUrl to item 1 of argv
${browserTellScript(
  browser,
  `
set preferredWindowId to "${preferredWindowId ?? ''}"
set targetWindow to missing value
if preferredWindowId is not "" then
  repeat with candidateWindow in windows
    if ((id of candidateWindow) as text) is preferredWindowId then
      set targetWindow to candidateWindow
      exit repeat
    end if
  end repeat
end if
if preferredWindowId is not "" and targetWindow is missing value then error "FORGE_BROWSER_PREFERRED_WINDOW_MISSING:" & preferredWindowId
if targetWindow is missing value and (count of windows) is greater than 0 then set targetWindow to front window
if targetWindow is missing value then
  set targetWindow to make new window
  set targetTab to active tab of targetWindow
  set URL of targetTab to targetUrl
else
  -- Preserve the selected background window; front-window reassignment here
  -- previously discarded the caller's stable target and opened the wrong tab.
  set originalActiveTabId to ((id of active tab of targetWindow) as text)
  set targetTab to make new tab at end of tabs of targetWindow with properties {URL:targetUrl}
  -- Restore the previously active tab by identity, never by a stale position:
  -- the new tab can shift Chrome's tab order and make a pre-create index invalid.
  repeat 3 times
    if ((id of active tab of targetWindow) as text) is originalActiveTabId then exit repeat
    set restoreIndex to 0
    set candidateIndex to 0
    repeat with candidateTab in tabs of targetWindow
      set candidateIndex to candidateIndex + 1
      if ((id of candidateTab) as text) is originalActiveTabId then set restoreIndex to candidateIndex
    end repeat
    if restoreIndex is 0 then exit repeat
    try
      if restoreIndex is less than or equal to (count of tabs of targetWindow) then set active tab index of targetWindow to restoreIndex
    end try
    if ((id of active tab of targetWindow) as text) is originalActiveTabId then exit repeat
    delay 0.05
  end repeat
end if
set targetTabId to id of targetTab
set separator to ASCII character 30
return ((id of targetWindow) as text) & separator & (targetTabId as text)
`,
)}
end run`;
}

function closeOwnedTabScript(browser: MacOsBrowserDefinition, ref: MacOsBrowserTabRef): string {
  return browserTellScript(
    browser,
    `
try
${targetTabPreamble(ref)}
close targetTab
end try
`,
  );
}

function executeJavaScriptScript(browser: MacOsBrowserDefinition, ref?: MacOsBrowserTabRef): string {
  return `on run argv
set javascriptSource to item 1 of argv
${browserTellScript(
  browser,
  ref
    ? `
${targetTabPreamble(ref)}
return execute targetTab javascript javascriptSource
`
    : `
if (count of windows) is 0 then error "FORGE_NO_BROWSER_WINDOW"
return execute active tab of front window javascript javascriptSource
`,
)}
end run`;
}

function navigateScript(browser: MacOsBrowserDefinition, ref?: MacOsBrowserTabRef): string {
  return `on run argv
set targetUrl to item 1 of argv
${browserTellScript(
  browser,
  ref
    ? `
${targetTabPreamble(ref)}
set URL of targetTab to targetUrl
return targetUrl
`
    : `
if (count of windows) is 0 then error "FORGE_NO_BROWSER_WINDOW"
set URL of active tab of front window to targetUrl
return targetUrl
`,
)}
end run`;
}

function reloadScript(browser: MacOsBrowserDefinition, ref?: MacOsBrowserTabRef): string {
  return browserTellScript(
    browser,
    ref
      ? `
${targetTabPreamble(ref)}
reload targetTab
`
      : `
if (count of windows) is 0 then error "FORGE_NO_BROWSER_WINDOW"
reload active tab of front window
`,
  );
}

function activateScript(browser: MacOsBrowserDefinition): string {
  return browserTellScript(browser, 'activate');
}

function parseInteger(value: string, field: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${field} returned by browser scripting.`);
  return parsed;
}

function parseBrowserId(value: string, field: string): string {
  const parsed = value.trim();
  if (!parsed) throw new Error(`Invalid ${field} returned by browser scripting.`);
  return parsed;
}

function parseMetadata(product: MacOsBrowserProduct, raw: string): MacOsBrowserMetadata {
  const browser = browserDefinition(product);
  const parts = raw.split(RECORD_SEPARATOR);
  if (parts.length < 7) throw new Error(`Browser scripting returned incomplete metadata for ${browser.appName}.`);
  const left = parseInteger(parts[3] ?? '', 'window left');
  const top = parseInteger(parts[4] ?? '', 'window top');
  const right = parseInteger(parts[5] ?? '', 'window right');
  const bottom = parseInteger(parts[6] ?? '', 'window bottom');
  return {
    product,
    appName: browser.appName,
    bundleId: browser.bundleId,
    frontmost: (parts[0] ?? '').toLowerCase() === 'true',
    url: parts[1] ?? '',
    title: parts[2] ?? '',
    bounds: {
      x: left,
      y: top,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top),
    },
    windowId: parts[7] ? parseBrowserId(parts[7], 'window id') : undefined,
    tabId: parts[8] ? parseBrowserId(parts[8], 'tab id') : undefined,
    active: parts[9] ? (parts[9] ?? '').toLowerCase() === 'true' : undefined,
    loading: parts[10] ? (parts[10] ?? '').toLowerCase() === 'true' : undefined,
  };
}

async function inspectBrowser(
  product: MacOsBrowserProduct,
  timeoutMs: number,
): Promise<{ metadata?: MacOsBrowserMetadata; attempt: MacOsBrowserAttachAttempt }> {
  const browser = browserDefinition(product);
  const base = { product, appName: browser.appName, bundleId: browser.bundleId };
  if (runtimeHooks.platform !== 'darwin') {
    return {
      attempt: { ...base, status: 'unavailable', error: 'Apple Events browser attach is available only on macOS.' },
    };
  }
  if (!browser.appPaths.some((path) => runtimeHooks.appExists(path))) {
    return { attempt: { ...base, status: 'not_installed', error: `${browser.appName} is not installed.` } };
  }
  if (!(await runtimeHooks.processRunning(browser.processName, timeoutMs))) {
    return { attempt: { ...base, status: 'not_running', error: `${browser.appName} is not running.` } };
  }
  try {
    const metadata = parseMetadata(
      product,
      await runBrowserAutomationText({ action: 'metadata', product }, metadataScript(browser), [], timeoutMs),
    );
    return {
      metadata,
      attempt: {
        ...base,
        status: 'available',
        frontmost: metadata.frontmost,
      },
    };
  } catch (error) {
    return {
      attempt: {
        ...base,
        status: 'unavailable',
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export function macOsActiveBrowserAttachSupported(): boolean {
  return runtimeHooks.platform === 'darwin';
}

export async function discoverMacOsBrowserAttachment(
  candidates: MacOsBrowserProduct[],
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<{ attachment?: MacOsBrowserAttachment; attempts: MacOsBrowserAttachAttempt[] }> {
  const normalized = Array.from(new Set(candidates)).filter(
    (entry): entry is MacOsBrowserProduct => entry === 'chrome' || entry === 'vivaldi',
  );
  const inspected = [] as Array<{ metadata?: MacOsBrowserMetadata; attempt: MacOsBrowserAttachAttempt }>;
  for (const product of normalized) inspected.push(await inspectBrowser(product, timeoutMs));
  const available = inspected.filter(
    (entry): entry is { metadata: MacOsBrowserMetadata; attempt: MacOsBrowserAttachAttempt } => Boolean(entry.metadata),
  );
  const selected = available.find((entry) => entry.metadata.frontmost) ?? available[0];
  const attempts = inspected.map((entry) => ({ ...entry.attempt }));
  if (!selected) {
    lastAttachObservation = {
      checkedAt: new Date().toISOString(),
      ready: false,
      attempts: attempts.map((attempt) => ({ ...attempt })),
    };
    return { attempts };
  }
  const selectedAttempt = attempts.find((entry) => entry.product === selected.metadata.product);
  if (selectedAttempt) selectedAttempt.status = 'selected';
  const attachment: MacOsBrowserAttachment = {
    metadata: selected.metadata,
    attempts,
  };
  recordSuccessfulMacOsBrowserAttachment(attachment);
  return {
    attempts,
    attachment,
  };
}

function serializeEvaluation(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): string {
  const source =
    typeof expression === 'string'
      ? expression
      : `(${expression.toString()})(${arg === undefined ? 'undefined' : JSON.stringify(arg)})`;
  return `(() => {
    try {
      const value = (${source});
      const page = { url: String(document.location.href || ''), title: String(document.title || '') };
      return JSON.stringify({ ok: true, value: value === undefined ? { __forgeUndefined: true } : value, page });
    } catch (error) {
      return JSON.stringify({ ok: false, error: String(error && (error.stack || error.message) || error) });
    }
  })()`;
}

function selectorSource(selector: string, body: string): string {
  return `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error(${JSON.stringify(`Selector not found: ${selector}`)});
    ${body}
  })()`;
}

function clickSource(selector: string): string {
  return selectorSource(
    selector,
    `
    if (element instanceof HTMLOptionElement) {
      const selectElement = element.closest('select');
      if (!(selectElement instanceof HTMLSelectElement)) throw new Error('Option is not attached to a select.');
      if (element.disabled || selectElement.disabled) throw new Error('Option is disabled.');
      if (!selectElement.multiple) {
        const valueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        if (valueSetter) valueSetter.call(selectElement, element.value);
        else selectElement.value = element.value;
      } else {
        element.selected = true;
      }
      selectElement.dispatchEvent(new Event('input', { bubbles: true }));
      selectElement.dispatchEvent(new Event('change', { bubbles: true }));
      if (!Array.from(selectElement.selectedOptions).includes(element)) throw new Error('Option selection did not persist.');
      return true;
    }
    if (typeof element.click !== "function") throw new Error("Element is not clickable.");
    const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const clientX = Number(rect.left || 0) + Number(rect.width || 0) / 2;
    const clientY = Number(rect.top || 0) + Number(rect.height || 0) / 2;
    const mouseInit = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 1, clientX, clientY };
    if (typeof PointerEvent === 'function') {
      element.dispatchEvent(new PointerEvent('pointerdown', { ...mouseInit, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    element.dispatchEvent(new MouseEvent('mousedown', mouseInit));
    if (typeof element.focus === 'function') element.focus();
    if (typeof PointerEvent === 'function') {
      element.dispatchEvent(new PointerEvent('pointerup', { ...mouseInit, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    }
    element.dispatchEvent(new MouseEvent('mouseup', { ...mouseInit, buttons: 0 }));
    element.click();
    return true;
  `,
  );
}

function fillSource(selector: string, value: string): string {
  return selectorSource(
    selector,
    `
    if ('value' in element) {
      const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (setter) setter.call(element, ${JSON.stringify(value)}); else element.value = ${JSON.stringify(value)};
    } else if (element.isContentEditable) {
      element.focus();
      const selection = window.getSelection();
      if (!selection) throw new Error('Contenteditable selection unavailable.');
      const range = document.createRange();
      range.selectNodeContents(element); selection.removeAllRanges(); selection.addRange(range);
      if (!document.execCommand('insertText', false, ${JSON.stringify(value)})) throw new Error('Contenteditable insertion rejected.');
      return true;
    } else throw new Error('Element does not accept text input.');
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `,
  );
}

function keyEventSource(selector: string | undefined, keySpec: string): string {
  const parts = keySpec.split('+').filter(Boolean);
  const key = parts.at(-1) ?? keySpec;
  const modifiers = new Set(parts.slice(0, -1).map((entry) => entry.toLowerCase()));
  const target = selector
    ? `document.querySelector(${JSON.stringify(selector)})`
    : 'document.activeElement || document.body';
  return `(() => {
    const element = ${target};
    if (!element) throw new Error(${JSON.stringify(selector ? `Selector not found: ${selector}` : 'No active element.')});
    if (typeof element.focus === 'function') element.focus();
    const init = {
      key: ${JSON.stringify(key)},
      code: ${JSON.stringify(key.length === 1 ? `Key${key.toUpperCase()}` : key)},
      bubbles: true,
      cancelable: true,
      metaKey: ${modifiers.has('meta') || modifiers.has('cmd') || modifiers.has('command')},
      ctrlKey: ${modifiers.has('control') || modifiers.has('ctrl')},
      altKey: ${modifiers.has('alt') || modifiers.has('option')},
      shiftKey: ${modifiers.has('shift')}
    };
    element.dispatchEvent(new KeyboardEvent('keydown', init));
    element.dispatchEvent(new KeyboardEvent('keypress', init));
    if (${JSON.stringify(key)} === 'Enter') {
      const form = element.form || (typeof element.closest === 'function' ? element.closest('form') : null);
      if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
      else if (typeof element.click === 'function' && /^(BUTTON|A)$/.test(element.tagName || '')) element.click();
    }
    element.dispatchEvent(new KeyboardEvent('keyup', init));
    return true;
  })()`;
}

export function nativeDomLoadStateSatisfied(
  state: string,
  readyState: string,
  currentUrl: string,
  requireHttpUrl: boolean,
): boolean {
  if (requireHttpUrl && !/^https?:\/\//i.test(currentUrl ?? '')) return false;
  return state === 'load' || state === 'networkidle'
    ? readyState === 'complete'
    : readyState === 'interactive' || readyState === 'complete';
}

export class MacOsAppleEventsPage {
  private metadata: MacOsBrowserMetadata;
  private readonly browser: MacOsBrowserDefinition;
  private timeoutMs: number;
  private targetRef?: MacOsBrowserTabRef;
  private domIdentityFromCurrentAction = false;
  private verifiedActivationIdentityFromCurrentAction = false;
  private readonly createTabEvidence?: MacOsBrowserCreateTabEvidence;

  constructor(
    attachment: MacOsBrowserAttachment,
    timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
    targetRef?: MacOsBrowserTabRef,
    createTabEvidence?: MacOsBrowserCreateTabEvidence,
  ) {
    this.metadata = {
      ...attachment.metadata,
      ...(targetRef ? { windowId: targetRef.windowId, tabId: targetRef.tabId } : {}),
    };
    this.browser = browserDefinition(attachment.metadata.product);
    this.timeoutMs = timeoutMs;
    this.targetRef = targetRef;
    this.createTabEvidence = createTabEvidence
      ? {
          ...createTabEvidence,
          ref: { ...createTabEvidence.ref },
          ...(createTabEvidence.navigation ? { navigation: { ...createTabEvidence.navigation } } : {}),
        }
      : undefined;
  }

  private async runAutomation(
    request: BrowserAutomationBrokerAction,
    script: string | ((resolvedRef?: MacOsBrowserTabRef) => string),
    args: string[] = [],
    timeoutMs = this.timeoutMs,
  ): Promise<string> {
    const deadline = performance.now() + timeoutMs;
    try {
      let effectiveRequest = request;
      let resolvedRef: MacOsBrowserTabRef | undefined;
      if ('ref' in request && request.ref) {
        // Chrome's PID-bound native provider validates the exact tab ID for
        // every DOM JavaScript event (including a tab moved across windows).
        // Do not run a second, full-Chrome inventory in the Controller first.
        // Activation and physical input retain their explicit preflight gates.
        resolvedRef =
          this.browser.product === 'chrome' &&
          (request.action === 'execute_javascript' || request.action === 'read_text')
            ? request.ref
            : await resolveCurrentMacOsBrowserTabRef(this.browser.product, request.ref, timeoutMs);
        this.targetRef = resolvedRef;
        effectiveRequest = { ...request, ref: resolvedRef } as BrowserAutomationBrokerAction;
      }
      // Preflight and remote dispatch share the caller's action budget.
      // If exact-tab validation consumed it, never dispatch a mutation whose
      // eventual outcome would be unknown after the caller already timed out.
      const remainingMs = Math.ceil(deadline - performance.now());
      if (remainingMs <= 0) {
        throw new AssistantPluginError(
          'BROWSER_AUTOMATION_TIMEOUT',
          'BROWSER_AUTOMATION_TIMEOUT: Native target preflight exhausted the action budget before dispatch.',
          { retryable: true, effectOutcome: 'failed' },
        );
      }
      const effectiveScript = typeof script === 'function' ? script(resolvedRef ?? this.targetRef) : script;
      return await runBrowserAutomationText(effectiveRequest, effectiveScript, args, remainingMs);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Preserve the provider's *typed* process-identity refusal. In particular,
      // do not turn ambiguous Chrome app roots into a retryable generic error:
      // retries must never guess another user's running browser instance.
      const nativeCode = error instanceof AssistantPluginError ? error.code : undefined;
      const nativeFailure =
        nativeCode === 'BROWSER_AUTOMATION_PROCESS_TARGET_AMBIGUOUS' ||
        nativeCode === 'BROWSER_AUTOMATION_PROCESS_IDENTITY_LOST' ||
        nativeCode === 'BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE' ||
        nativeCode === 'BROWSER_AUTOMATION_NATIVE_EVENT_FAILED' ||
        nativeCode === 'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN'
          ? nativeCode
          : undefined;
      const nonRetryable = nativeFailure && nativeFailure !== 'BROWSER_AUTOMATION_PROCESS_PROBE_UNAVAILABLE';
      // An Apple Event can mutate the page even if its callback fails.
      // Preserve uncertainty and never retry such a mutation blindly.
      const outcomeUnknown =
        nativeFailure === 'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN' ||
        (error instanceof AssistantPluginError && error.effectOutcome === 'outcome_unknown');
      const brokerFailure =
        nativeFailure ?? /\b(BROWSER_AUTOMATION_TIMEOUT|BROWSER_AUTOMATION_SERIALIZATION_BUSY)\b/.exec(message)?.[1];
      throw new AssistantPluginError(
        brokerFailure ?? 'PLUGIN_BROWSER_NATIVE_OPERATION_FAILED',
        `${this.browser.appName} Apple Events operation failed: ${message}`,
        {
          retryable: !nonRetryable && !outcomeUnknown,
          effectOutcome: outcomeUnknown ? 'outcome_unknown' : 'failed',
          details: {
            browserProduct: this.browser.product,
            bundleId: this.browser.bundleId,
            ...(error instanceof AssistantPluginError && error.details ? { causeDetails: error.details } : {}),
            ...(message.includes('OSStatus error -1712') ? { appleEventTimedOut: true } : {}),
          },
        },
      );
    }
  }

  private async refreshMetadata(): Promise<MacOsBrowserMetadata> {
    // The process-bound Chrome provider already validates the exact tab ID
    // while reading metadata. Reuse that same fail-closed path instead of
    // enumerating every tab just before asking for the same target.
    // Physical input and activation retain their separate preflight gates.
    if (this.browser.product === 'chrome' && this.targetRef) {
      return await this.refreshResolvedMetadata();
    }
    this.metadata = parseMetadata(
      this.browser.product,
      await this.runAutomation(
        { action: 'metadata', product: this.browser.product, ...(this.targetRef ? { ref: this.targetRef } : {}) },
        (resolvedRef) => (resolvedRef ? targetMetadataScript(this.browser, resolvedRef) : metadataScript(this.browser)),
      ),
    );
    if (this.targetRef && this.metadata.windowId && this.metadata.tabId) {
      this.targetRef = { windowId: this.metadata.windowId, tabId: this.metadata.tabId };
    }
    return this.metadata;
  }

  private async refreshResolvedMetadata(): Promise<MacOsBrowserMetadata> {
    const ref = this.targetRef;
    if (!ref) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_OWNERSHIP_MISSING',
        'Native metadata requires an exact saved browser tab.',
        { retryable: false },
      );
    }
    const metadata = await readResolvedMacOsBrowserOwnedTabMetadata(this.browser.product, ref, this.timeoutMs);
    if (metadata.tabId !== ref.tabId) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN',
        'Native post-input metadata did not match the authorized tab.',
        {
          retryable: false,
          details: { browserProduct: this.browser.product, requestedTabId: ref.tabId, observedTabId: metadata.tabId },
        },
      );
    }
    this.metadata = metadata;
    if (metadata.windowId && metadata.tabId) {
      this.targetRef = { windowId: metadata.windowId, tabId: metadata.tabId };
    }
    return metadata;
  }

  private javascriptPermissionError(): AssistantPluginError {
    return new AssistantPluginError(
      'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED',
      `${this.browser.appName} rejected JavaScript from Apple Events for the browser instance addressed by macOS automation. This does not prove that the user's visible Chrome instance has this setting disabled. Verify the exact Chrome process/profile and View > Developer > Allow JavaScript from Apple Events before changing settings.`,
      {
        retryable: false,
        details: {
          browserProduct: this.browser.product,
          bundleId: this.browser.bundleId,
          processIdentity: 'unverified',
          ...(this.targetRef ? { windowId: this.targetRef.windowId, tabId: this.targetRef.tabId } : {}),
        },
      },
    );
  }

  private async executeJavaScriptRaw(source: string, timeoutMs = this.timeoutMs): Promise<string> {
    const eventTimeoutMs = Math.max(timeoutMs, NATIVE_JS_EVENT_TIMEOUT_MS);
    try {
      return await this.runAutomation(
        {
          action: 'execute_javascript',
          product: this.browser.product,
          ...(this.targetRef ? { ref: this.targetRef } : {}),
          source,
        },
        (resolvedRef) => executeJavaScriptScript(this.browser, resolvedRef),
        [source],
        eventTimeoutMs,
      );
    } catch (error) {
      if (macOsBrowserJavaScriptAutomationDisabled(error)) throw this.javascriptPermissionError();
      throw error;
    }
  }

  tabRef(): MacOsBrowserTabRef | undefined {
    return this.targetRef ? { ...this.targetRef } : undefined;
  }

  creationEvidence(): MacOsBrowserCreateTabEvidence | undefined {
    return this.createTabEvidence
      ? {
          ...this.createTabEvidence,
          ref: { ...this.createTabEvidence.ref },
          ...(this.createTabEvidence.navigation ? { navigation: { ...this.createTabEvidence.navigation } } : {}),
        }
      : undefined;
  }

  updateTimeout(timeoutMs: number): void {
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) this.timeoutMs = Math.trunc(timeoutMs);
  }

  async refreshMetadataForIdentityCheck(): Promise<void> {
    await this.refreshMetadata();
  }

  attachmentSnapshot(): MacOsBrowserAttachment {
    return {
      metadata: { ...this.metadata, bounds: { ...this.metadata.bounds } },
      attempts: [
        {
          product: this.browser.product,
          appName: this.browser.appName,
          bundleId: this.browser.bundleId,
          status: 'selected',
          frontmost: this.metadata.frontmost,
        },
      ],
    };
  }

  async goto(url: string, options: Record<string, unknown> = {}): Promise<unknown> {
    const timeout = typeof options.timeout === 'number' ? Math.trunc(options.timeout) : this.timeoutMs;
    await this.runAutomation(
      { action: 'navigate', product: this.browser.product, ...(this.targetRef ? { ref: this.targetRef } : {}), url },
      (resolvedRef) => navigateScript(this.browser, resolvedRef),
      [url],
      timeout,
    );
    await this.waitForLoadState(String(options.waitUntil ?? 'domcontentloaded'), { timeout });
    await this.refreshMetadata();
    return undefined;
  }

  async reload(options: Record<string, unknown> = {}): Promise<unknown> {
    const timeout = typeof options.timeout === 'number' ? Math.trunc(options.timeout) : this.timeoutMs;
    await this.runAutomation(
      { action: 'reload', product: this.browser.product, ...(this.targetRef ? { ref: this.targetRef } : {}) },
      (resolvedRef) => reloadScript(this.browser, resolvedRef),
      [],
      timeout,
    );
    await this.waitForLoadState(String(options.waitUntil ?? 'domcontentloaded'), { timeout });
    await this.refreshMetadata();
    return undefined;
  }

  async goBack(options: Record<string, unknown> = {}): Promise<unknown> {
    await this.evaluate('history.back()');
    await this.waitForLoadState(String(options.waitUntil ?? 'domcontentloaded'), options);
    await this.refreshMetadata();
    return undefined;
  }

  async title(): Promise<string> {
    if (this.targetRef) {
      try {
        const title = await this.evaluate<string>('document.title || ""');
        this.metadata = { ...this.metadata, title };
        return title;
      } catch {
        // Chrome can expose a valid background tab while refusing AppleScript title/name coercion.
        // A missing tab still fails through the metadata fallback below.
      }
    }
    return (await this.refreshMetadata()).title;
  }

  url(): string {
    return this.metadata.url;
  }

  beginAction(): void {
    this.domIdentityFromCurrentAction = false;
    this.verifiedActivationIdentityFromCurrentAction = false;
  }

  async identity(
    options: { preferObservedDom?: boolean; preferVerifiedActivation?: boolean } = {},
  ): Promise<{ url: string; title: string }> {
    // This result belongs to the exact native tab activation just completed.
    // Never reuse it for click/fill/navigation or a later action: those must
    // re-read page identity because the mutation may change the URL.
    // Exact Chrome metadata intentionally omits the title. It can prove
    // foreground authority but cannot replace a complete page identity read.
    if (
      options.preferVerifiedActivation &&
      this.verifiedActivationIdentityFromCurrentAction &&
      this.metadata.url &&
      this.metadata.title
    ) {
      this.verifiedActivationIdentityFromCurrentAction = false;
      return { url: this.metadata.url, title: this.metadata.title };
    }
    this.verifiedActivationIdentityFromCurrentAction = false;
    if (options.preferObservedDom && this.domIdentityFromCurrentAction && this.metadata.url) {
      this.domIdentityFromCurrentAction = false;
      return { url: this.metadata.url, title: this.metadata.title };
    }
    this.domIdentityFromCurrentAction = false;
    try {
      const identity = await this.evaluate<{ url: string; title: string }>(
        '({ url: String(document.location.href || ""), title: String(document.title || "") })',
      );
      if (identity && typeof identity.url === 'string' && identity.url) {
        const normalized = { url: identity.url, title: typeof identity.title === 'string' ? identity.title : '' };
        this.metadata = { ...this.metadata, ...normalized };
        return normalized;
      }
    } catch (error) {
      if (
        !macOsBrowserJavaScriptAutomationDisabled(error) &&
        !(error instanceof AssistantPluginError && error.code === 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED')
      )
        throw error;
    }
    const metadata = await this.refreshMetadata();
    return { url: metadata.url, title: metadata.title };
  }

  async content(): Promise<string> {
    return await this.evaluate<string>('document.documentElement ? document.documentElement.outerHTML : ""');
  }

  async readText(selector?: string): Promise<string> {
    this.domIdentityFromCurrentAction = false;
    if (!this.targetRef) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_OWNERSHIP_MISSING',
        'Reading native page text requires an exact bound tab.',
        { retryable: false },
      );
    }
    try {
      const raw = await this.runAutomation(
        { action: 'read_text', product: this.browser.product, ref: this.targetRef, ...(selector ? { selector } : {}) },
        (resolvedRef) => executeJavaScriptScript(this.browser, resolvedRef),
      );
      return this.parseEvaluationResult<string>(raw);
    } catch (error) {
      if (macOsBrowserJavaScriptAutomationDisabled(error)) throw this.javascriptPermissionError();
      throw error;
    }
  }

  async evaluate<T>(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): Promise<T> {
    this.domIdentityFromCurrentAction = false;
    const raw = await this.executeJavaScriptRaw(serializeEvaluation(expression, arg));
    return this.parseEvaluationResult<T>(raw);
  }

  private parseEvaluationResult<T>(raw: string): T {
    let parsed: { ok?: boolean; value?: unknown; error?: string; page?: { url?: unknown; title?: unknown } };
    try {
      parsed = JSON.parse(raw) as {
        ok?: boolean;
        value?: unknown;
        error?: string;
        page?: { url?: unknown; title?: unknown };
      };
    } catch {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_PROTOCOL_ERROR',
        `${this.browser.appName} returned an invalid JavaScript result.`,
        {
          retryable: true,
        },
      );
    }
    if (!parsed.ok) throw new Error(parsed.error || 'Browser JavaScript evaluation failed.');
    if (parsed.page && typeof parsed.page.url === 'string' && parsed.page.url) {
      this.metadata = {
        ...this.metadata,
        url: parsed.page.url,
        title: typeof parsed.page.title === 'string' ? parsed.page.title : this.metadata.title,
      };
      this.domIdentityFromCurrentAction = true;
    }
    if (
      parsed.value &&
      typeof parsed.value === 'object' &&
      (parsed.value as { __forgeUndefined?: unknown }).__forgeUndefined === true
    ) {
      return undefined as T;
    }
    return parsed.value as T;
  }

  async setInputFiles(selector: string, files: string | string[]): Promise<void> {
    const filePaths = Array.isArray(files) ? files : [files];
    if (filePaths.length === 0 || filePaths.length > 32) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Native browser file input accepts 1-32 local files.',
        { retryable: false },
      );
    }

    // Validate the entire batch before sending bytes or changing input.files.
    const attachments = filePaths.map((filePath) => {
      if (!filePath || !existsSync(filePath)) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Local file does not exist.', {
          retryable: false,
        });
      }
      const metadata = statSync(filePath);
      if (!metadata.isFile()) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Native browser can attach only regular files.',
          { retryable: false },
        );
      }
      const fileName = basename(filePath);
      const extension = extname(fileName).toLowerCase();
      const mimeType =
        extension === '.pdf'
          ? 'application/pdf'
          : extension === '.zip'
            ? 'application/zip'
            : extension === '.png'
              ? 'image/png'
              : extension === '.jpg' || extension === '.jpeg'
                ? 'image/jpeg'
                : extension === '.mp4'
                  ? 'video/mp4'
                  : extension === '.mov'
                    ? 'video/quicktime'
                    : 'application/octet-stream';
      return { filePath, fileName, size: metadata.size, mimeType };
    });
    const totalBytes = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
    if (totalBytes > MAX_NATIVE_BROWSER_FILE_ATTACH_BYTES) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_FILE_TOO_LARGE',
        'Native browser upload is bounded to 16 MiB per batch; select a smaller batch instead of queuing unbounded Apple Events.',
        { retryable: false, details: { totalBytes, limitBytes: MAX_NATIVE_BROWSER_FILE_ATTACH_BYTES } },
      );
    }

    // A read-only DOM preflight must pass before staging starts. In particular,
    // multi-file uploads cannot reset a previous file selection on preflight failure.
    await this.evaluate(`(() => { // __forgeFileInputPreflight
      const matches = document.querySelectorAll(${JSON.stringify(selector)});
      if (matches.length !== 1) throw new Error('File input selector must resolve to exactly one element.');
      const element = matches[0];
      if (!(element instanceof HTMLInputElement) || element.type !== 'file') throw new Error('Selector must resolve to an input[type=file].');
      if (element.disabled) throw new Error('Target file input is disabled.');
      if (${attachments.length > 1} && !element.multiple) throw new Error('Target input does not allow multiple files.');
      return true;
    })()`);

    const batchKey = `__forgeStagedFiles_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const bufferKey = `__forgeEncodedFile_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const expected = attachments.map(({ fileName, size }) => ({ name: fileName, size }));
    const chunkChars = 192 * 1024;
    try {
      for (const attachment of attachments) {
        // Stage one file at a time. No DOM selection or change event occurs
        // until the complete batch has arrived and its sizes have been checked.
        const encoded = readFileSync(attachment.filePath).toString('base64');
        await this.evaluate(`(() => { globalThis[${JSON.stringify(bufferKey)}] = ''; return true; })()`);
        for (let offset = 0; offset < encoded.length; offset += chunkChars) {
          const chunk = encoded.slice(offset, offset + chunkChars);
          await this.evaluate(
            `(() => { globalThis[${JSON.stringify(bufferKey)}] += ${JSON.stringify(chunk)}; return true; })()`,
          );
        }
        const staged = await this.evaluate<{ name?: string; size?: number }>(`(() => { // __forgeFileInputStaged
          const encoded = String(globalThis[${JSON.stringify(bufferKey)}] || '');
          const binary = atob(encoded);
          const data = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i += 1) data[i] = binary.charCodeAt(i);
          const file = new File([data], ${JSON.stringify(attachment.fileName)}, { type: ${JSON.stringify(attachment.mimeType)} });
          const staged = globalThis[${JSON.stringify(batchKey)}] || [];
          staged.push(file);
          globalThis[${JSON.stringify(batchKey)}] = staged;
          delete globalThis[${JSON.stringify(bufferKey)}];
          return { name: file.name, size: file.size };
        })()`);
        if (staged?.name !== attachment.fileName || staged?.size !== attachment.size) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_NATIVE_FILE_ATTACH_FAILED',
            'Browser did not stage the expected local file.',
            { retryable: false },
          );
        }
      }

      // One commit to input.files and one event pair, after all File objects
      // are staged and verified. Failed transfer never partially selects files.
      const selected = await this.evaluate<Array<{ name?: string; size?: number }>>(`(() => { // __forgeFileInputCommit
        const matches = document.querySelectorAll(${JSON.stringify(selector)});
        if (matches.length !== 1) throw new Error('File input selector changed during transfer.');
        const element = matches[0];
        if (!(element instanceof HTMLInputElement) || element.type !== 'file' || element.disabled) {
          throw new Error('File input became unavailable during transfer.');
        }
        if (${attachments.length > 1} && !element.multiple) throw new Error('File input no longer supports multiple files.');
        const staged = globalThis[${JSON.stringify(batchKey)}];
        const expected = ${JSON.stringify(expected)};
        if (!Array.isArray(staged) || staged.length !== expected.length ||
            !staged.every((file, i) => file instanceof File && file.name === expected[i].name && file.size === expected[i].size)) {
          throw new Error('Staged file batch does not match the requested selection.');
        }
        const transfer = new DataTransfer();
        staged.forEach((file) => transfer.items.add(file));
        element.files = transfer.files;
        const selected = Array.from(element.files || []).map((file) => ({ name: file.name, size: file.size }));
        if (selected.length !== expected.length ||
            !selected.every((file, i) => file.name === expected[i].name && file.size === expected[i].size)) {
          throw new Error('Browser did not retain the requested file selection.');
        }
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return selected;
      })()`);
      if (
        selected.length !== expected.length ||
        !expected.every((item, index) => selected[index]?.name === item.name && selected[index]?.size === item.size)
      ) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_NATIVE_FILE_ATTACH_FAILED',
          'Native browser did not retain the requested local files on the target input.',
          { retryable: false },
        );
      }
    } finally {
      // Unknown effect outcomes must be reconciled by observation, never by replay.
      await this.evaluate(`(() => {
        try { delete globalThis[${JSON.stringify(bufferKey)}]; delete globalThis[${JSON.stringify(batchKey)}]; } catch {}
        return true;
      })()`).catch(() => undefined);
    }
  }

  async foregroundState(): Promise<{ frontmost: boolean; active: boolean }> {
    const metadata = await this.refreshMetadata();
    return { frontmost: metadata.frontmost, active: metadata.active === true };
  }

  async trustedInput(input: BrowserAutomationTrustedInput): Promise<void> {
    if (!this.targetRef) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
        'Native trusted input requires an exact saved browser tab.',
        { retryable: false },
      );
    }
    this.targetRef = await resolveCurrentMacOsBrowserTabRef(this.browser.product, this.targetRef, this.timeoutMs);
    await sendBrowserTrustedInput(
      { action: 'trusted_input', product: this.browser.product, ref: this.targetRef, input },
      this.timeoutMs,
    );
    await this.refreshResolvedMetadata();
  }

  /**
   * Supervisor-only semantic text boundary. Browser owns exact tab + DOM focus;
   * Computer receives only a one-shot semantic target proof and remains the OS
   * mutation transport. Generic Browser trusted text keeps its compatibility
   * semantics and does not implicitly become ChatGPT-specific.
   */
  async trustedSemanticTextInput(text: string): Promise<void> {
    if (!this.targetRef) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
        'Semantic trusted text requires an exact saved browser tab.',
        { retryable: false },
      );
    }
    this.targetRef = await resolveCurrentMacOsBrowserTabRef(this.browser.product, this.targetRef, this.timeoutMs);
    const metadata = await readResolvedMacOsBrowserOwnedTabMetadata(
      this.browser.product,
      this.targetRef,
      this.timeoutMs,
    );
    if (!metadata.frontmost || metadata.active !== true) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_FOREGROUND_REQUIRED',
        'Semantic trusted text requires the exact saved browser tab to be frontmost and active.',
        {
          retryable: true,
          details: {
            browserProduct: this.browser.product,
            windowId: this.targetRef.windowId,
            tabId: this.targetRef.tabId,
          },
        },
      );
    }
    const semanticTarget = await this.evaluate<BrowserAutomationSemanticTargetProof & { valid?: boolean }>(`(() => {
      const element = document.activeElement;
      if (!(element instanceof HTMLElement)) return { valid: false };
      const tag = element.tagName.toLowerCase();
      const inputType = element instanceof HTMLInputElement ? String(element.type || 'text').toLowerCase() : '';
      const textInput = element instanceof HTMLTextAreaElement
        || element.isContentEditable
        || (element instanceof HTMLInputElement && !['button','checkbox','color','file','hidden','image','radio','range','reset','submit'].includes(inputType));
      const accessibleName = String(element.getAttribute('aria-label') || element.getAttribute('placeholder') || element.getAttribute('title') || element.getAttribute('name') || '').trim();
      const domRole = String(element.getAttribute('role') || (textInput ? 'textbox' : '')).trim();
      const multiline = element instanceof HTMLTextAreaElement || element.isContentEditable || element.getAttribute('aria-multiline') === 'true';
      return { valid: textInput && document.activeElement === element && Boolean(domRole) && Boolean(accessibleName), domRole, accessibleName, editable: true, focused: true, multiline };
    })()`);
    if (
      semanticTarget.valid !== true ||
      semanticTarget.editable !== true ||
      semanticTarget.focused !== true ||
      !semanticTarget.domRole ||
      !semanticTarget.accessibleName
    ) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_TRUSTED_INPUT_SEMANTIC_TARGET_UNPROVEN',
        'Browser could not prove one focused editable DOM target with an accessible identity before trusted text mutation.',
        {
          retryable: true,
          details: {
            browserProduct: this.browser.product,
            windowId: this.targetRef.windowId,
            tabId: this.targetRef.tabId,
          },
        },
      );
    }
    const { valid: _valid, ...proof } = semanticTarget;
    await sendBrowserTrustedInput(
      {
        action: 'trusted_input',
        product: this.browser.product,
        ref: this.targetRef,
        input: { kind: 'text', text },
        semanticTarget: proof,
      },
      this.timeoutMs,
    );
    await this.refreshResolvedMetadata();
  }

  async screenshot(options: Record<string, unknown>): Promise<Buffer> {
    const path = typeof options.path === 'string' ? options.path : undefined;
    if (!path) throw new Error('Native browser screenshot requires an output path.');
    const metadata = await this.refreshMetadata();
    if (this.targetRef && (!metadata.frontmost || metadata.active !== true)) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_FOREGROUND_REQUIRED',
        'Native screenshot refused to activate a background plugin-owned tab. Bring the tab to the foreground explicitly before capturing it.',
        {
          retryable: true,
          details: {
            browserProduct: this.browser.product,
            windowId: this.targetRef.windowId,
            tabId: this.targetRef.tabId,
          },
        },
      );
    }
    return await captureBrowserAutomation(metadata.bounds, path, this.timeoutMs, {
      product: this.browser.product,
      ref: this.targetRef,
    });
  }

  async click(selector: string): Promise<void> {
    await this.evaluate(clickSource(selector));
  }

  async dblclick(selector: string): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        `element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window })); return true;`,
      ),
    );
  }

  async hover(selector: string): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        `for (const type of ['mouseover', 'mouseenter', 'mousemove']) element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window })); return true;`,
      ),
    );
  }

  async focus(selector: string): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        'if (typeof element.focus !== "function") throw new Error("Element is not focusable."); element.focus(); return true;',
      ),
    );
  }

  async fill(selector: string, value: string): Promise<void> {
    await this.evaluate(fillSource(selector, value));
  }

  async type(selector: string, text: string): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        `
      if ('value' in element) {
        element.focus();
        const value = String(element.value || '');
        const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(element, value + ${JSON.stringify(text)}); else element.value = value + ${JSON.stringify(text)};
        element.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      if (!element.isContentEditable) throw new Error('Element does not accept text input.');
      element.focus();
      const selection = window.getSelection();
      if (!selection) throw new Error('Contenteditable selection unavailable.');
      const range = document.createRange();
      range.selectNodeContents(element); range.collapse(false);
      selection.removeAllRanges(); selection.addRange(range);
      if (!document.execCommand('insertText', false, ${JSON.stringify(text)})) throw new Error('Contenteditable insertion rejected.');
      return true;
    `,
      ),
    );
  }

  async press(selector: string, key: string): Promise<void> {
    await this.evaluate(keyEventSource(selector, key));
  }

  async runMutationSteps(
    steps: Array<{ index: number; action: 'fill' | 'click' | 'press'; selector: string; text?: string; key?: string }>,
  ): Promise<{
    completed: Array<{ index: number; action: 'fill' | 'click' | 'press'; selector: string; durationMs: number }>;
    failure?: { index: number; action: 'fill' | 'click' | 'press'; selector: string };
  }> {
    const operations = steps
      .map((step) => {
        const source =
          step.action === 'fill'
            ? fillSource(step.selector, step.text ?? '')
            : step.action === 'click'
              ? clickSource(step.selector)
              : keyEventSource(step.selector, step.key ?? '');
        return `{
        const startedAt = performance.now();
        try {
          ${source};
          completed.push({ index: ${step.index}, action: ${JSON.stringify(step.action)}, selector: ${JSON.stringify(step.selector)}, durationMs: Math.round((performance.now() - startedAt) * 10) / 10 });
        } catch (error) {
          return { completed, failure: { index: ${step.index}, action: ${JSON.stringify(step.action)}, selector: ${JSON.stringify(step.selector)} } };
        }
      }`;
      })
      .join('\n');
    return await this.evaluate(`(() => {
      const completed = [];
      ${operations}
      return { completed };
    })()`);
  }

  async selectOption(selector: string, values: string | string[]): Promise<unknown> {
    const normalized = Array.isArray(values) ? values : [values];
    return await this.evaluate(
      selectorSource(
        selector,
        `
      if (!(element instanceof HTMLSelectElement)) throw new Error('Element is not a select.');
      const selected = new Set(${JSON.stringify(normalized)});
      let matched = 0;
      for (const option of element.options) {
        const shouldSelect = selected.has(option.value) || selected.has(option.label);
        option.selected = shouldSelect;
        if (shouldSelect) matched += 1;
      }
      if (matched === 0) throw new Error('Requested select option was not found.');
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      const actual = Array.from(element.selectedOptions);
      if (!actual.some((option) => selected.has(option.value) || selected.has(option.label))) {
        throw new Error('Requested select option did not persist.');
      }
      return actual.map((option) => option.value);
    `,
      ),
    );
  }

  async check(selector: string): Promise<void> {
    await this.setChecked(selector, true);
  }

  async uncheck(selector: string): Promise<void> {
    await this.setChecked(selector, false);
  }

  private async setChecked(selector: string, checked: boolean): Promise<void> {
    await this.evaluate(
      selectorSource(
        selector,
        `
      if (!('checked' in element) || typeof element.click !== 'function') {
        throw new Error('Element is not checkable.');
      }
      if (element.checked !== ${checked}) element.click();
      if (element.checked !== ${checked}) {
        throw new Error('Requested checked state did not persist.');
      }
      return true;
    `,
      ),
    );
  }

  async waitForSelector(selector: string, options: Record<string, unknown> = {}): Promise<unknown> {
    const timeout = typeof options.timeout === 'number' ? Math.trunc(options.timeout) : this.timeoutMs;
    const state = String(options.state ?? 'visible');
    const deadline = Date.now() + timeout;
    while (Date.now() <= deadline) {
      const observed = await this.evaluate<{ attached: boolean; visible: boolean }>(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) return { attached: false, visible: false };
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return { attached: true, visible: style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0 };
      })()`);
      const matched =
        state === 'attached'
          ? observed.attached
          : state === 'detached'
            ? !observed.attached
            : state === 'hidden'
              ? !observed.attached || !observed.visible
              : observed.visible;
      if (matched) return observed;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timeout waiting for selector ${selector} in state ${state}.`);
  }

  async waitForLoadState(state = 'domcontentloaded', options: Record<string, unknown> = {}): Promise<void> {
    const timeout = typeof options.timeout === 'number' ? Math.trunc(options.timeout) : this.timeoutMs;
    const requireHttpUrl = options.requireHttpUrl === true;
    const deadline = Date.now() + timeout;
    while (Date.now() <= deadline) {
      if (this.targetRef) {
        try {
          const metadata = await this.refreshMetadata();
          // Browser actions only admit HTTP(S) targets. Native Chrome/Vivaldi can
          // expose several internal URLs (new-tab, error/interstitial, extension
          // bootstrap pages) while navigation is still settling. Treat every
          // non-HTTP(S) metadata URL as transitional here; the adapter still
          // applies the strict final HTTP(S) URL validator before persisting a
          // session, so this does not widen the accepted navigation surface.
          const transitionalUrl = !/^https?:\/\//i.test(metadata.url ?? '');
          if (transitionalUrl) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            continue;
          }
          if (metadata.loading === false) return;
        } catch {
          // Fall through to DOM readiness when native loading metadata is unavailable.
        }
      }
      try {
        const domState = await this.evaluate<{ readyState: string; url: string }>(
          '({ readyState: String(document.readyState || ""), url: String(document.location.href || "") })',
        );
        if (nativeDomLoadStateSatisfied(state, domState.readyState, domState.url, requireHttpUrl)) return;
      } catch (error) {
        if (error instanceof AssistantPluginError && error.code === 'PLUGIN_BROWSER_JAVASCRIPT_PERMISSION_REQUIRED') {
          const metadata = await this.refreshMetadata();
          if (/^https?:\/\//i.test(metadata.url ?? '')) return;
        }
        // Navigation can transiently invalidate the current JavaScript execution context.
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_LOAD_STATE_TIMEOUT',
      `Timed out waiting for native browser load state ${state}.`,
      { retryable: true, details: { state, timeoutMs: timeout, requireHttpUrl } },
    );
  }

  locator(_selector: string): { screenshot: (options?: Record<string, unknown>) => Promise<Buffer> } {
    return { screenshot: async (options = {}) => this.screenshot(options) };
  }

  on(_event: string, _handler: (...args: unknown[]) => void): void {
    // Apple Events does not expose Playwright console/network event streams.
  }

  async bringToFront(): Promise<void | { frontmost: boolean; active: boolean }> {
    if (this.targetRef) {
      this.metadata = await activateMacOsBrowserOwnedTab(this.browser.product, this.targetRef, this.timeoutMs);
      if (this.metadata.windowId && this.metadata.tabId) {
        this.targetRef = { windowId: this.metadata.windowId, tabId: this.metadata.tabId };
      }
      // The activation read the exact tab's authoritative postcondition and
      // URL/title. Reuse that identity only if the caller is finalizing this
      // activate_page action, never across later mutations or actions.
      this.verifiedActivationIdentityFromCurrentAction =
        this.metadata.frontmost === true && this.metadata.active === true && Boolean(this.metadata.url);
      return { frontmost: this.metadata.frontmost, active: this.metadata.active === true };
    }
    await this.runAutomation({ action: 'activate', product: this.browser.product }, activateScript(this.browser));
  }

  keyboard = {
    press: async (key: string): Promise<void> => {
      await this.evaluate(keyEventSource(undefined, key));
    },
  };
}

async function resolveCurrentMacOsBrowserTabRef(
  product: MacOsBrowserProduct,
  ref: MacOsBrowserTabRef,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<MacOsBrowserTabRef> {
  // Existing unit-level AppleScript hooks historically model one exact script at a time.
  // Preserve that narrow test seam unless a live inventory hook is explicitly supplied;
  // production always resolves through the configured Computer provider inventory.
  const inventory = runtimeHooks.tabInventory
    ? await runtimeHooks.tabInventory(product, timeoutMs)
    : runtimeHooks.runAppleScript
      ? undefined
      : // Stable identity needs the complete inventory, not UI-current flags.
        // Input/activation checks read their exact target's foreground state.
        await listMacOsBrowserTabs(product, timeoutMs, { correctFrontmost: false });
  if (!inventory) return ref;

  const matches = inventory.tabs.filter((candidate) => candidate.tabId === ref.tabId);
  if (inventory.truncated || matches.length !== 1) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN',
      inventory.truncated
        ? `Cannot prove the current ${product} tab identity because live inventory was truncated.`
        : matches.length === 0
          ? `Saved ${product} tab ${ref.tabId} no longer exists in live inventory.`
          : `Saved ${product} tab ${ref.tabId} is ambiguous in live inventory.`,
      {
        retryable: true,
        details: {
          browserProduct: product,
          tabId: ref.tabId,
          savedWindowId: ref.windowId,
          candidateCount: matches.length,
          inventoryTruncated: inventory.truncated,
        },
      },
    );
  }

  const match = matches[0]!;
  return { windowId: match.windowId, tabId: match.tabId };
}

export interface MacOsBrowserTabInventoryOptions {
  /**
   * Correct stale active/frontmost bits through one extra foreground metadata
   * read. Exact-target callers that only need stable windowId/tabId/url identity
   * can disable this optional probe so a blocked foreground Apple Events read
   * cannot starve the inventory itself.
   */
  correctFrontmost?: boolean;
}

export async function listMacOsBrowserTabs(
  product: MacOsBrowserProduct,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
  options: MacOsBrowserTabInventoryOptions = {},
): Promise<MacOsBrowserTabInventory> {
  const browser = browserDefinition(product);
  // Capture the frontmost tab before reading the stable inventory when callers
  // need corrected UI-current metadata. Exact-target identity does not depend on
  // this optional foreground probe.
  const inspected = options.correctFrontmost === false ? undefined : await inspectBrowser(product, timeoutMs);
  const raw = await runBrowserAutomationText({ action: 'list_tabs', product }, listTabsScript(browser), [], timeoutMs);
  const inventory = parseTabInventory(product, raw);
  if (!inspected) return inventory;
  const metadata = inspected.metadata;
  const current =
    metadata?.frontmost === true && metadata.active !== false
      ? { windowId: metadata.windowId, tabId: metadata.tabId, url: metadata.url.trim() }
      : undefined;
  if (!current) return inventory;
  const hasIdentity = Boolean(current.windowId && current.tabId);
  const currentMatches = inventory.tabs.filter((tab) =>
    hasIdentity
      ? tab.windowId === current.windowId && tab.tabId === current.tabId
      : Boolean(current.url) && tab.url.trim() === current.url,
  );
  const currentMatch = currentMatches.length === 1 ? currentMatches[0] : undefined;
  if (!currentMatch) return inventory;
  return {
    ...inventory,
    tabs: inventory.tabs.map((tab) => ({
      ...tab,
      ...(currentMatch.windowId === tab.windowId && currentMatch.tabId === tab.tabId
        ? { active: true, frontmost: true }
        : { frontmost: false }),
    })),
  };
}

export async function readMacOsBrowserOwnedTabMetadata(
  product: MacOsBrowserProduct,
  ref: MacOsBrowserTabRef,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<MacOsBrowserMetadata> {
  if (product === 'chrome') {
    // The PID-bound provider resolves the stable tab ID directly and returns
    // its actual window, even when Chrome moved the tab between windows.
    // Do not inventory unrelated tabs merely to rebind one saved session.
    const metadata = await readResolvedMacOsBrowserOwnedTabMetadata(product, ref, timeoutMs);
    if (metadata.tabId !== ref.tabId) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN',
        'Chrome metadata did not prove the exact saved tab identity.',
        { retryable: false, details: { requestedTabId: ref.tabId, observedTabId: metadata.tabId } },
      );
    }
    return metadata;
  }
  const resolvedRef = await resolveCurrentMacOsBrowserTabRef(product, ref, timeoutMs);
  return await readResolvedMacOsBrowserOwnedTabMetadata(product, resolvedRef, timeoutMs);
}

/**
 * Read one exact native tab whose stable identity is already authoritative for
 * the caller. The targeted AppleScript still fails closed when that tab id is
 * gone, but does not perform another full browser inventory.
 */
export async function readResolvedMacOsBrowserOwnedTabMetadata(
  product: MacOsBrowserProduct,
  ref: MacOsBrowserTabRef,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<MacOsBrowserMetadata> {
  const browser = browserDefinition(product);
  return parseMetadata(
    product,
    await runBrowserAutomationText(
      { action: 'metadata', product, ref },
      targetMetadataScript(browser, ref),
      [],
      timeoutMs,
    ),
  );
}

export async function activateMacOsBrowserOwnedTab(
  product: MacOsBrowserProduct,
  ref: MacOsBrowserTabRef,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<MacOsBrowserMetadata> {
  const browser = browserDefinition(product);
  const deadline = performance.now() + timeoutMs;
  // Keep the complete, unique live-tab proof for activation. Its cost, the
  // activation event, and the postcondition share one caller-owned budget,
  // rather than each restarting the full timeout.
  const resolvedRef = await resolveCurrentMacOsBrowserTabRef(product, ref, timeoutMs);
  const dispatchBudget = Math.ceil(deadline - performance.now());
  if (dispatchBudget <= 0) {
    throw new AssistantPluginError(
      'BROWSER_AUTOMATION_TIMEOUT',
      'Native activation preflight exhausted the action budget before dispatch.',
      { retryable: true, effectOutcome: 'failed' },
    );
  }
  await runBrowserAutomationText(
    { action: 'activate', product, ref: resolvedRef },
    activateTargetTabScript(browser, resolvedRef),
    [],
    dispatchBudget,
  );
  const verificationBudget = Math.ceil(deadline - performance.now());
  if (verificationBudget <= 0) {
    // The event has already been sent. Do not automatically replay it or
    // claim a verified foreground postcondition after the deadline.
    throw new AssistantPluginError(
      'BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN',
      'Native activation was dispatched but exhausted its action budget before foreground verification.',
      { retryable: false, effectOutcome: 'outcome_unknown' },
    );
  }
  // Verify the exact target, without a second global inventory.
  const metadata = await readResolvedMacOsBrowserOwnedTabMetadata(product, resolvedRef, verificationBudget);
  if (metadata.tabId !== resolvedRef.tabId || metadata.active !== true) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_NATIVE_ACTIVATION_POSTCONDITION_FAILED',
      `${browser.appName} did not prove that the exact requested tab became active.`,
      {
        retryable: true,
        details: {
          browserProduct: product,
          requestedTabId: resolvedRef.tabId,
          resolvedWindowId: resolvedRef.windowId,
          observedWindowId: metadata.windowId,
          observedTabId: metadata.tabId,
          observedActive: metadata.active,
          observedFrontmost: metadata.frontmost,
        },
      },
    );
  }
  return metadata;
}

export function createMacOsBrowserPage(attachment: MacOsBrowserAttachment, timeoutMs?: number): MacOsAppleEventsPage {
  return new MacOsAppleEventsPage(attachment, timeoutMs);
}

export async function createMacOsBrowserOwnedPage(
  attachment: MacOsBrowserAttachment,
  url: string,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<MacOsAppleEventsPage> {
  const browser = browserDefinition(attachment.metadata.product);
  const creationEvidence = await runCreateTabAutomation(
    { action: 'create_tab', product: attachment.metadata.product, url },
    createOwnedTabScript(browser),
    [url],
    timeoutMs,
  );
  const ref = creationEvidence.ref;
  const page = new MacOsAppleEventsPage(
    {
      ...attachment,
      metadata: { ...attachment.metadata, url, title: '', windowId: ref.windowId, tabId: ref.tabId, active: false },
    },
    timeoutMs,
    ref,
    creationEvidence,
  );
  rememberMacOsBrowserPageHandle(attachment.metadata.product, ref, page);
  return page;
}

export async function createMacOsBrowserOwnedPageForProduct(
  product: MacOsBrowserProduct,
  url: string,
  attempts: MacOsBrowserAttachAttempt[],
  preferredWindowId?: string,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<{ page: MacOsAppleEventsPage; attachment: MacOsBrowserAttachment }> {
  const browser = browserDefinition(product);
  const creationEvidence = await runCreateTabAutomation(
    { action: 'create_tab', product, url },
    createOwnedTabScript(browser, preferredWindowId),
    [url],
    timeoutMs,
  );
  const ref = creationEvidence.ref;
  const attachment: MacOsBrowserAttachment = {
    attempts: attempts.map((attempt) => ({ ...attempt })),
    metadata: {
      product,
      appName: browser.appName,
      bundleId: browser.bundleId,
      frontmost: false,
      url,
      title: '',
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      windowId: ref.windowId,
      tabId: ref.tabId,
      active: false,
    },
  };
  const page = new MacOsAppleEventsPage(attachment, timeoutMs, ref, creationEvidence);
  rememberMacOsBrowserPageHandle(product, ref, page);
  return { page, attachment };
}

export async function reattachMacOsBrowserOwnedPage(
  product: MacOsBrowserProduct,
  ref: MacOsBrowserTabRef,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
  options: { refreshMetadata?: boolean } = {},
): Promise<{ page: MacOsAppleEventsPage; attachment: MacOsBrowserAttachment }> {
  const cacheKey = nativePageHandleKey(product, ref);
  const cached = warmNativePageHandles.get(cacheKey);
  // A transient blank observation must not prevent the exact tab's later
  // navigation from being observed. Re-read metadata, without replaying DOM
  // actions or adopting another tab. Healthy warm handles retain the fast path.
  if (cached && cached.url().trim().toLowerCase() !== 'about:blank' && cached.url().trim() !== '') {
    cached.updateTimeout(timeoutMs);
    // Explicit adoption must validate the live URL from this exact native tab,
    // not a warm cached metadata snapshot.
    if (options.refreshMetadata) await cached.refreshMetadataForIdentityCheck();
    // Refresh insertion order so bounded eviction behaves as a small LRU.
    warmNativePageHandles.delete(cacheKey);
    warmNativePageHandles.set(cacheKey, cached);
    return { page: cached, attachment: cached.attachmentSnapshot() };
  }
  const metadata = await readMacOsBrowserOwnedTabMetadata(product, ref, timeoutMs);
  const attachment: MacOsBrowserAttachment = {
    metadata,
    attempts: [
      {
        product,
        appName: metadata.appName,
        bundleId: metadata.bundleId,
        status: 'selected',
        frontmost: metadata.frontmost,
      },
    ],
  };
  const resolvedRef =
    metadata.windowId && metadata.tabId ? { windowId: metadata.windowId, tabId: metadata.tabId } : ref;
  const page = new MacOsAppleEventsPage(attachment, timeoutMs, resolvedRef);
  rememberMacOsBrowserPageHandle(product, resolvedRef, page);
  recordSuccessfulMacOsBrowserAttachment(attachment);
  return { page, attachment };
}

export async function closeMacOsBrowserOwnedTab(
  product: MacOsBrowserProduct,
  ref: MacOsBrowserTabRef,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<void> {
  try {
    const resolvedRef = await resolveCurrentMacOsBrowserTabRef(product, ref, timeoutMs);
    await closeResolvedMacOsBrowserOwnedTab(product, resolvedRef, timeoutMs);
  } finally {
    invalidateMacOsBrowserPageHandle(product, ref);
  }
}

/**
 * Close one exact native tab whose stable identity was already proven by the
 * caller's live inventory snapshot. This deliberately does not inventory again.
 */
export async function closeResolvedMacOsBrowserOwnedTab(
  product: MacOsBrowserProduct,
  ref: MacOsBrowserTabRef,
  timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
): Promise<void> {
  const browser = browserDefinition(product);
  try {
    await runBrowserAutomationText(
      { action: 'close_tab', product, ref },
      closeOwnedTabScript(browser, ref),
      [],
      timeoutMs,
    );
  } finally {
    invalidateMacOsBrowserPageHandle(product, ref);
  }
}
