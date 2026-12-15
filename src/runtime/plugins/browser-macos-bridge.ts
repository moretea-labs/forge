import { closeOwnedTabScript, createOwnedTabScript } from './browser-macos/applescript';
import { MacOsAppleEventsPage } from './browser-macos/page';
import {
  readMacOsBrowserOwnedTabMetadata,
  recordSuccessfulMacOsBrowserAttachment,
  registerMacOsBrowserRuntimeResetListener,
  resolveCurrentMacOsBrowserTabRef,
  runBrowserAutomationText,
  runCreateTabAutomation,
} from './browser-macos/runtime';
import {
  browserDefinition,
  DEFAULT_NATIVE_TIMEOUT_MS,
  type MacOsBrowserAttachAttempt,
  type MacOsBrowserAttachment,
  type MacOsBrowserProduct,
  type MacOsBrowserTabRef,
} from './browser-macos/types';

export type {
  MacOsBrowserAttachAttempt,
  MacOsBrowserAttachment,
  MacOsBrowserAttachObservation,
  MacOsBrowserAutomationTiming,
  MacOsBrowserCreateTabEvidence,
  MacOsBrowserCreateTabNavigationProvenance,
  MacOsBrowserMetadata,
  MacOsBrowserProduct,
  MacOsBrowserTabInventory,
  MacOsBrowserTabInventoryEntry,
  MacOsBrowserTabInventoryOptions,
  MacOsBrowserTabRef,
} from './browser-macos/types';
export {
  macOsBrowserJavaScriptAutomationDisabled,
  macOsBrowserPageHandleStale,
} from './browser-macos/types';
export { parseMacOsBrowserCreateTabBrokerResult } from './browser-macos/applescript';
export { nativeDomLoadStateSatisfied } from './browser-macos/dom-scripts';
export {
  activateMacOsBrowserOwnedTab,
  assertMacOsBrowserApplicationRunning,
  discoverMacOsBrowserAttachment,
  ensureMacOsBrowserApplicationRunning,
  getMacOsBrowserAttachObservation,
  listMacOsBrowserTabs,
  macOsActiveBrowserAttachSupported,
  readMacOsBrowserOwnedTabMetadata,
  readResolvedMacOsBrowserOwnedTabMetadata,
  resetMacOsBrowserRuntimeHooksForTest,
  setMacOsBrowserRuntimeHooksForTest,
} from './browser-macos/runtime';
export { MacOsAppleEventsPage } from './browser-macos/page';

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

registerMacOsBrowserRuntimeResetListener(() => {
  warmNativePageHandles.clear();
});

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
