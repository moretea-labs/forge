import { execFile } from 'child_process';
import { existsSync, writeFileSync } from 'fs';
import {
  callBrowserAutomationBroker,
  captureBrowserAutomationRegion,
  type BrowserAutomationBrokerAction,
  type BrowserAutomationTrustedInputRequest,
} from '../browser-automation-service';
import { AssistantPluginError } from '../errors';
import {
  activateTargetTabScript,
  listTabsScript,
  metadataScript,
  parseMacOsBrowserCreateTabBrokerResult,
  parseMetadata,
  parseTabInventory,
  targetMetadataScript,
} from './applescript';
import {
  browserDefinition,
  DEFAULT_NATIVE_TIMEOUT_MS,
  MAX_NATIVE_OUTPUT_BYTES,
  type MacOsBrowserAttachAttempt,
  type MacOsBrowserAttachment,
  type MacOsBrowserAttachObservation,
  type MacOsBrowserAutomationTiming,
  type MacOsBrowserCreateTabEvidence,
  type MacOsBrowserMetadata,
  type MacOsBrowserProduct,
  type MacOsBrowserRuntimeHooks,
  type MacOsBrowserTabInventory,
  type MacOsBrowserTabInventoryOptions,
  type MacOsBrowserTabRef,
} from './types';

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

export async function runCreateTabAutomation(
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

export async function runBrowserAutomationText(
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

export async function captureBrowserAutomation(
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

export async function sendBrowserTrustedInput(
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
const runtimeResetListeners = new Set<() => void>();

export function registerMacOsBrowserRuntimeResetListener(listener: () => void): void {
  runtimeResetListeners.add(listener);
}

export function setMacOsBrowserRuntimeHooksForTest(hooks: Partial<MacOsBrowserRuntimeHooks>): void {
  runtimeHooks = { ...defaultRuntimeHooks, ...hooks };
}

export function resetMacOsBrowserRuntimeHooksForTest(): void {
  runtimeHooks = { ...defaultRuntimeHooks };
  lastAttachObservation = undefined;
  for (const listener of runtimeResetListeners) listener();
}

export function getMacOsBrowserAttachObservation(): MacOsBrowserAttachObservation | undefined {
  return lastAttachObservation
    ? { ...lastAttachObservation, attempts: lastAttachObservation.attempts.map((attempt) => ({ ...attempt })) }
    : undefined;
}

export function recordSuccessfulMacOsBrowserAttachment(attachment: MacOsBrowserAttachment): void {
  lastAttachObservation = {
    checkedAt: new Date().toISOString(),
    ready: true,
    selectedProduct: attachment.metadata.product,
    attempts: attachment.attempts.map((attempt) => ({ ...attempt })),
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

export async function resolveCurrentMacOsBrowserTabRef(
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
