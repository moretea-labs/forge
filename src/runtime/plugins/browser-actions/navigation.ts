import { AssistantPluginError } from '../errors';
import { buildBrowserAuthHints } from '../browser-auth-discovery';
import {
  activateMacOsBrowserOwnedTab,
  reattachMacOsBrowserOwnedPage,
  discoverMacOsBrowserAttachment,
  listMacOsBrowserTabs,
  type MacOsBrowserProduct,
  type MacOsBrowserTabRef,
} from '../browser-macos-bridge';
import {
  collectNativeBrowserWindowInventory,
  matchNativeBrowserTabAcrossWindows,
  type NativeBrowserTabMatchReason,
} from '../browser-native-window-inventory';
import { findBrowserSession, saveBrowserSession } from '../browser-session-store';
import {
  DEFAULT_MAX_TEXT_CHARS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_NATIVE_BROWSER_CANDIDATES,
  MAX_CDP_DISCOVERY_TIMEOUT_MS,
  comparableUrl,
  explicitNativeAdoptionUrlsMatch,
  normalizedExplicitNativeAdoptionUrl,
  normalizedUrl,
  positiveNumber,
  stringValue,
  waitUntil,
} from '../browser-config-policy';
import type { BrowserActionContext, BrowserActionTarget, PageLike } from './types';

export async function handleNavigationAction(ctx: BrowserActionContext): Promise<Record<string, unknown> | undefined> {
  const { input, current } = ctx;
  const {
    browserExplicitSessionRequiresExistingResource,
    browserResultProvider,
    extractText,
    readPageIdentity,
    refreshConnectionTab,
    resolveActionTarget,
    sessionFromPage,
    sessionIdFor,
    tabKey,
    withPage,
  } = ctx.deps;
  switch (input.actionId) {
    case 'create_session':
    case 'open_page':
    case 'navigate': {
      const nativeProduct = stringValue(input.args.native_browser_product);
      const normalizedNativeProduct: MacOsBrowserProduct | undefined =
        nativeProduct === 'chrome' || nativeProduct === 'vivaldi' ? nativeProduct : undefined;
      const nativeWindowId = stringValue(input.args.native_window_id);
      const nativeTabId = stringValue(input.args.native_tab_id);
      const nativeActiveTab = input.args.native_active_tab === true;
      const nativeMatchAllWindows = input.args.native_match_all_windows === true;
      const activateAdopted = input.args.activate === true;
      const hasNativeAdoption = Boolean(
        nativeProduct || nativeWindowId || nativeTabId || nativeActiveTab || nativeMatchAllWindows,
      );
      const url =
        hasNativeAdoption && input.actionId === 'create_session'
          ? normalizedExplicitNativeAdoptionUrl(input.args.url)
          : normalizedUrl(input.args.url);
      const existingSessionId = stringValue(input.args.session_id);
      const target: BrowserActionTarget = existingSessionId
        ? {
            sessionId: existingSessionId,
            url,
            existingSession: findBrowserSession(input.repoRoot, existingSessionId),
          }
        : { sessionId: sessionIdFor(url), url };
      if (hasNativeAdoption) {
        if (input.actionId !== 'create_session' || (nativeProduct && !normalizedNativeProduct)) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'Explicit native tab adoption is only supported by create_session for Chrome or Vivaldi.',
            { retryable: false },
          );
        }
        const timeout = positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
        let adoptedProduct: MacOsBrowserProduct;
        let adoptedRef: MacOsBrowserTabRef;
        let adoptedSystemFrontmost = false;
        let adoptedMatchReason: NativeBrowserTabMatchReason | undefined;
        if (nativeMatchAllWindows) {
          if (nativeActiveTab || nativeWindowId || nativeTabId) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              'native_match_all_windows cannot be combined with native_active_tab, native_window_id, or native_tab_id.',
              { retryable: false },
            );
          }
          const configuredCandidates = (
            current.nativeBrowserCandidates ?? [...DEFAULT_USER_NATIVE_BROWSER_CANDIDATES]
          ).filter((candidate): candidate is MacOsBrowserProduct => candidate === 'chrome' || candidate === 'vivaldi');
          const candidates: MacOsBrowserProduct[] = normalizedNativeProduct
            ? [normalizedNativeProduct]
            : configuredCandidates;
          const { inventories, summary } = await collectNativeBrowserWindowInventory(
            candidates,
            Math.min(timeout, MAX_CDP_DISCOVERY_TIMEOUT_MS),
          );
          const matched = matchNativeBrowserTabAcrossWindows(inventories, { url });
          if (matched.status === 'not_found') {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_NATIVE_TAB_NOT_FOUND',
              'No open Chrome or Vivaldi tab across any window matched the requested URL.',
              {
                retryable: true,
                details: {
                  requestedUrl: url,
                  productsQueried: summary.productsQueried,
                  scannedWindowCount: matched.scannedWindowCount,
                  scannedTabCount: matched.scannedTabCount,
                  ...(summary.errors ? { errors: summary.errors } : {}),
                },
              },
            );
          }
          if (matched.status === 'ambiguous') {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_NATIVE_TAB_AMBIGUOUS',
              'Multiple open browser tabs across windows matched the requested URL; pass native_window_id and native_tab_id to choose one.',
              {
                retryable: false,
                details: {
                  requestedUrl: url,
                  matchReason: matched.matchReason,
                  scannedWindowCount: matched.scannedWindowCount,
                  scannedTabCount: matched.scannedTabCount,
                  candidates: matched.candidates,
                },
              },
            );
          }
          adoptedProduct = matched.match.product;
          adoptedRef = { windowId: matched.match.windowId, tabId: matched.match.tabId };
          adoptedSystemFrontmost = matched.match.frontmost && matched.match.active;
          adoptedMatchReason = matched.matchReason;
        } else if (nativeActiveTab) {
          if (nativeWindowId || nativeTabId) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              'native_active_tab cannot be combined with native_window_id or native_tab_id.',
              { retryable: false },
            );
          }
          const configuredCandidates = (
            current.nativeBrowserCandidates ?? [...DEFAULT_USER_NATIVE_BROWSER_CANDIDATES]
          ).filter((candidate): candidate is MacOsBrowserProduct => candidate === 'chrome' || candidate === 'vivaldi');
          const candidates: MacOsBrowserProduct[] = normalizedNativeProduct
            ? [normalizedNativeProduct]
            : configuredCandidates;
          const discovered = await discoverMacOsBrowserAttachment(
            candidates,
            Math.min(timeout, MAX_CDP_DISCOVERY_TIMEOUT_MS),
          );
          const activeMetadata = discovered.attachment?.metadata;
          const requiresSystemFrontmost = !normalizedNativeProduct;
          if (
            !activeMetadata ||
            (requiresSystemFrontmost && (!activeMetadata.frontmost || activeMetadata.active !== true))
          ) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_ACTIVE_TAB_UNAVAILABLE',
              requiresSystemFrontmost
                ? 'No system-frontmost active native browser tab with a stable native identity is available for adoption.'
                : 'The explicitly selected native browser does not expose an active tab with a stable native identity.',
              {
                retryable: true,
                details: { browserProduct: nativeProduct, requiresSystemFrontmost, attempts: discovered.attempts },
              },
            );
          }
          adoptedSystemFrontmost = activeMetadata.frontmost === true && activeMetadata.active === true;
          adoptedProduct = activeMetadata.product;
          if (activeMetadata.windowId && activeMetadata.tabId) {
            adoptedRef = { windowId: activeMetadata.windowId, tabId: activeMetadata.tabId };
          } else {
            const inventory = await listMacOsBrowserTabs(
              adoptedProduct,
              Math.min(timeout, MAX_CDP_DISCOVERY_TIMEOUT_MS),
            );
            const matchingActiveTabs = inventory.tabs.filter(
              (candidate) =>
                candidate.active &&
                comparableUrl(candidate.url) === comparableUrl(activeMetadata.url) &&
                (!activeMetadata.windowId || candidate.windowId === activeMetadata.windowId) &&
                (!activeMetadata.tabId || candidate.tabId === activeMetadata.tabId),
            );
            if (matchingActiveTabs.length !== 1) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_ACTIVE_TAB_UNAVAILABLE',
                'The explicitly selected native browser active tab metadata lacks a stable identity and tab inventory did not resolve exactly one matching active tab.',
                {
                  retryable: true,
                  details: {
                    browserProduct: adoptedProduct,
                    requiresSystemFrontmost,
                    observedUrl: activeMetadata.url,
                    observedTitle: activeMetadata.title,
                    observedWindowId: activeMetadata.windowId,
                    observedTabId: activeMetadata.tabId,
                    matchingActiveTabCount: matchingActiveTabs.length,
                    inventoryTruncated: inventory.truncated,
                    attempts: discovered.attempts,
                  },
                },
              );
            }
            adoptedRef = { windowId: matchingActiveTabs[0]!.windowId, tabId: matchingActiveTabs[0]!.tabId };
          }
        } else {
          if (!normalizedNativeProduct || !nativeWindowId || !nativeTabId) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              'Explicit native tab adoption requires native_active_tab=true or native_browser_product with native_window_id and native_tab_id.',
              { retryable: false },
            );
          }
          adoptedProduct = normalizedNativeProduct;
          adoptedRef = { windowId: nativeWindowId, tabId: nativeTabId };
        }
        const adopted = await reattachMacOsBrowserOwnedPage(adoptedProduct, adoptedRef, timeout, {
          refreshMetadata: true,
        });
        const metadata = adopted.attachment.metadata;
        const pageUrl = normalizedExplicitNativeAdoptionUrl(metadata.url);
        const requestedUrl = normalizedExplicitNativeAdoptionUrl(url);
        const urlsMatch =
          nativeMatchAllWindows || explicitNativeAdoptionUrlsMatch(requestedUrl, pageUrl, adoptedProduct);
        const sessionUrl = nativeMatchAllWindows ? pageUrl : requestedUrl;
        const pageProtocol = new URL(pageUrl).protocol;
        if (
          ((pageProtocol === 'chrome:' && adoptedProduct !== 'chrome') ||
            (pageProtocol === 'vivaldi:' && adoptedProduct !== 'vivaldi')) &&
          !urlsMatch
        ) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_ADOPTED_TAB_URL_MISMATCH',
            'Explicitly adopted native tab uses an internal URL scheme that does not match the selected browser.',
            {
              retryable: false,
              details: {
                actualUrl: pageUrl,
                browserProduct: adoptedProduct,
                windowId: adoptedRef.windowId,
                tabId: adoptedRef.tabId,
              },
            },
          );
        }
        if (!urlsMatch) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_ADOPTED_TAB_URL_MISMATCH',
            'Explicitly adopted native tab URL does not match the requested session URL.',
            {
              retryable: false,
              details: {
                requestedUrl,
                actualUrl: pageUrl,
                browserProduct: adoptedProduct,
                windowId: adoptedRef.windowId,
                tabId: adoptedRef.tabId,
              },
            },
          );
        }
        let activated = false;
        if (activateAdopted) {
          await activateMacOsBrowserOwnedTab(adoptedProduct, adoptedRef, timeout);
          activated = true;
        }
        const title = metadata.title || '';
        const connection = refreshConnectionTab(
          {
            requestedMode: 'attach_preferred',
            mode: 'attach_preferred',
            provider: 'macos-apple-events',
            attached: true,
            browserProduct: adoptedProduct,
            tabInventory: [{ index: 0, key: tabKey(sessionUrl, title), url: sessionUrl, title }],
            sessionResume: {
              sessionId: target.sessionId,
              status: 'matched',
              reason: nativeMatchAllWindows
                ? `Matched and adopted an existing user-owned native browser tab across all open windows (${adoptedMatchReason ?? 'matched'}).${activated ? ' Brought window and tab to foreground.' : ''}`
                : nativeActiveTab && adoptedSystemFrontmost
                  ? 'Explicitly adopted the matching system-frontmost active user-owned native browser tab.'
                  : nativeActiveTab
                    ? 'Explicitly adopted the selected browser active tab; system-frontmost authority was not established.'
                    : 'Explicitly adopted an existing user-owned native browser tab.',
            },
          },
          sessionUrl,
          title,
          'saved_url',
          { ownership: 'user_owned', windowId: adoptedRef.windowId, tabId: adoptedRef.tabId },
        );
        const session = saveBrowserSession(input.repoRoot, sessionFromPage(target, sessionUrl, title, connection));
        const authHints = buildBrowserAuthHints({
          controllerHome: input.controllerHome,
          url: session.url,
          browserProvider: 'macos-apple-events',
        });
        return {
          provider: 'macos-apple-events',
          session,
          ...(activated ? { activated: true } : {}),
          ...(adoptedMatchReason ? { matchReason: adoptedMatchReason } : {}),
          navigation: { url: sessionUrl },
          ...(authHints ? { authHints } : {}),
          browserConnection: {
            ...connection,
            tab: session.browser?.tab,
            sessionResume: session.browser?.sessionResume,
          },
          ...(input.args.extract_text === true
            ? {
                text: await extractText(
                  adopted.page as unknown as PageLike,
                  undefined,
                  positiveNumber(input.args.max_chars, DEFAULT_MAX_TEXT_CHARS),
                ),
              }
            : {}),
        };
      }
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, diagnostics, connection) => {
          const identity = await readPageIdentity(page, connection, target.url);
          const session = saveBrowserSession(
            input.repoRoot,
            sessionFromPage(target, identity.url, identity.title, connection),
          );
          const resolvedProvider = browserResultProvider(connection.provider);
          const authHints = buildBrowserAuthHints({
            controllerHome: input.controllerHome,
            url: session.url,
            browserProvider: resolvedProvider,
          });
          return {
            provider: resolvedProvider,
            session,
            navigation: diagnostics.navigation,
            ...(authHints ? { authHints } : {}),
            browserConnection: {
              ...connection,
              tab: session.browser?.tab,
              sessionResume: session.browser?.sessionResume,
            },
            ...(input.args.extract_text === true
              ? {
                  text: await extractText(
                    page,
                    undefined,
                    positiveNumber(input.args.max_chars, DEFAULT_MAX_TEXT_CHARS),
                  ),
                }
              : {}),
          };
        },
        {
          requireExistingResource: browserExplicitSessionRequiresExistingResource(
            input.actionId,
            existingSessionId,
            Boolean(target.existingSession),
          ),
        },
      );
    }
    case 'reload':
    case 'go_back':
    case 'wait_for_load_state': {
      const target = resolveActionTarget(input.repoRoot, input.args);
      return await withPage(
        input.actionId,
        input.repoRoot,
        current,
        target,
        input.args,
        async (page, diagnostics, connection) => {
          if (input.actionId === 'reload') {
            if (page.reload)
              await page.reload({
                waitUntil: waitUntil(input.args.wait_until),
                timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
              });
            else
              await page.goto(target.url, {
                waitUntil: waitUntil(input.args.wait_until),
                timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
              });
          } else if (input.actionId === 'go_back') {
            if (page.goBack)
              await page.goBack({
                waitUntil: waitUntil(input.args.wait_until),
                timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
              });
          } else if (page.waitForLoadState) {
            await page.waitForLoadState(waitUntil(input.args.state ?? input.args.wait_until), {
              timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
            });
          }
          const identity = await readPageIdentity(page, connection);
          const session = saveBrowserSession(
            input.repoRoot,
            sessionFromPage(target, identity.url, identity.title, connection),
          );
          const resolvedProvider = browserResultProvider(connection.provider);
          const authHints = buildBrowserAuthHints({
            controllerHome: input.controllerHome,
            url: session.url,
            browserProvider: resolvedProvider,
          });
          return {
            provider: resolvedProvider,
            session,
            navigation: diagnostics.navigation,
            actionId: input.actionId,
            ...(authHints ? { authHints } : {}),
            browserConnection: {
              ...connection,
              tab: session.browser?.tab,
              sessionResume: session.browser?.sessionResume,
            },
          };
        },
        input.actionId === 'reload' ? { requireExistingResource: true, pruneStaleSessionMetadata: true } : {},
      );
    }
    default:
      return undefined;
  }
}
