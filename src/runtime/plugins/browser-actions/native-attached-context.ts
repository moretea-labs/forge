import type { BrowserCdpSessionLike } from '../browser-cdp-session';
import { mkdirSync } from 'fs';
import { join, resolve, sep } from 'path';
import { AssistantPluginError } from '../errors';
import { resolveRepoPreferredControllerHome } from '../../../effects/controller-home';
import { browserActionCanReplayAfterDispatch as canReplayBrowserActionAfterDispatch } from '../browser-runtime';
import {
  closeMacOsBrowserOwnedTab,
  createMacOsBrowserOwnedPage,
  createMacOsBrowserOwnedPageForProduct,
  reattachMacOsBrowserOwnedPage,
  discoverMacOsBrowserAttachment,
  invalidateMacOsBrowserPageHandle,
  macOsBrowserPageHandleStale,
  listMacOsBrowserTabs,
  assertMacOsBrowserApplicationRunning,
  type MacOsBrowserAttachAttempt,
  type MacOsBrowserCreateTabEvidence,
  type MacOsBrowserTabRef,
} from '../browser-macos-bridge';
import { assertBrowserProfileAvailable, assertBrowserSessionAvailable } from '../browser-handoff';
import {
  browserSessionOwnerToken,
  listSavedBrowserSessions,
  removeBrowserSession,
  saveBrowserSession,
} from '../browser-session-store';
import { assertNativeOwnedTabCapacity, inspectNativeOwnedSessions } from '../browser-native-session-service';
import type {
  BrowserConnectionFallback,
  BrowserMode,
  BrowserSessionResumeDiagnostic,
  BrowserSessionState,
  BrowserSessionInventoryItem,
  BrowserTabMatchReason,
  CdpAttachAttempt,
} from '../../../../packages/protocols/browser/index';
import {
  DEFAULT_CDP_DISCOVERY_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_NATIVE_BROWSER_CANDIDATES,
  MAX_CDP_DISCOVERY_TIMEOUT_MS,
  browserInternalUrlProduct,
  cdpEndpointValidationError,
  cdpEndpoints,
  comparableUrl,
  explicitNativeAdoptionUrlsMatch,
  isExplicitNativeUserOwnedSession,
  normalizedExplicitNativeAdoptionUrl,
  normalizedUrl,
  positiveNumber,
  resolveConfiguredPath,
  stringValue,
  waitUntil,
  type BrowserPluginConfig,
  type BrowserProfileSelection,
} from '../browser-config-policy';
import type {
  BrowserActionTarget,
  BrowserConnectionLifecycleDeps,
  BrowserConnectionSummary,
  BrowserContextLike,
  BrowserLike,
  BrowserOpenHandle,
  BrowserSessionInventory,
  BrowserTabInventoryEntry,
  ManagedBrowserContextState,
  PageDiagnostics,
  PageLike,
  PlaywrightRuntime,
} from './types';

import { listSavedSessions } from './saved-session-inventory';

function nativeBackgroundNavigationRequiresReplacement(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('BROWSER_AUTOMATION_BACKGROUND_NAVIGATION_REQUIRES_REPLACEMENT');
}

export async function openNativeAttachedContext(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
): Promise<{ handle?: BrowserOpenHandle; attempts: MacOsBrowserAttachAttempt[] }> {
  const {
    isBlankPage,
    nativeReplacementAssignmentProvenanceProvesTarget,
    nativeReplacementMismatchDiagnostic,
    nativeReplacementPostAssignmentUrlMatchesTarget,
    nativeReplacementUrlMatchesTarget,
    refreshConnectionTab,
    sameOrigin,
    settleNativeCreatedPageIdentity,
    tabKey,
  } = deps;
  if (config.nativeAttachMode === 'disabled') return { attempts: [] };
  if (!target.existingSession) assertNativeOwnedTabCapacity(listSavedSessions(repoRoot));
  if (!target.existingSession && !stringValue(args.session_id) && args.__forge_computer_native_only !== true) {
    await inspectNativeOwnedSessions({
      repoRoot,
      savedSessions: listSavedSessions(repoRoot),
      timeoutMs: config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      pruneDead: true,
    });
  }
  const timeout = positiveNumber(args.timeout_ms, config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  const savedTab = target.existingSession?.browser?.tab;
  const savedOwnership = savedTab?.ownership;
  let effectiveOwnership = savedOwnership;
  const savedProduct =
    target.existingSession?.browser?.provider === 'macos-apple-events' &&
    savedTab &&
    (savedOwnership === 'plugin_owned' || savedOwnership === 'user_owned') &&
    typeof savedTab.windowId === 'string' &&
    typeof savedTab.tabId === 'string'
      ? target.existingSession.browser.browserProduct
      : undefined;
  if (
    args.__forge_require_existing_resource === true &&
    target.existingSession?.browser?.provider === 'macos-apple-events' &&
    !savedProduct
  ) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_SESSION_STATE_LOST',
      'Saved native browser session lacks a complete stable browser/tab identity; refusing to create or adopt a replacement tab for this existing-session action.',
      {
        retryable: false,
        details: {
          sessionId: target.sessionId,
          provider: target.existingSession.browser.provider,
          browserProduct: target.existingSession.browser.browserProduct,
          ownership: savedOwnership,
          windowId: savedTab?.windowId,
          tabId: savedTab?.tabId,
        },
      },
    );
  }
  let page: PageLike | undefined;
  let discovered: Awaited<ReturnType<typeof discoverMacOsBrowserAttachment>> | undefined;
  let sessionResume: BrowserSessionResumeDiagnostic = savedTab
    ? {
        sessionId: target.sessionId,
        status: 'stale_tab',
        reason: 'Saved native tab has not yet been reattached.',
        savedTab,
      }
    : { sessionId: target.sessionId, status: 'no_saved_tab', reason: 'No saved native tab exists yet.' };
  let matchedBy: BrowserTabMatchReason = 'new_page';

  if (savedProduct && savedTab && typeof savedTab.windowId === 'string' && typeof savedTab.tabId === 'string') {
    const ref: MacOsBrowserTabRef = { windowId: savedTab.windowId, tabId: savedTab.tabId };
    try {
      const reattached = await reattachMacOsBrowserOwnedPage(savedProduct, ref, timeout);
      page = reattached.page as unknown as PageLike;
      discovered = { attachment: reattached.attachment, attempts: reattached.attachment.attempts };
      matchedBy = savedOwnership === 'user_owned' ? 'saved_url' : 'owned_token';
      sessionResume = {
        sessionId: target.sessionId,
        status: 'matched',
        reason:
          savedOwnership === 'user_owned'
            ? 'Reattached directly to the explicitly adopted user-owned macOS browser tab.'
            : 'Reattached directly to the saved plugin-owned macOS browser tab.',
        savedTab,
      };
    } catch (error) {
      // URL/title or a formerly active window cannot identify a lost native tab.
      // Never silently adopt another user's tab or create a replacement for a saved session.
      if (
        savedOwnership === 'user_owned' &&
        error instanceof AssistantPluginError &&
        error.code === 'PLUGIN_BROWSER_NATIVE_TAB_IDENTITY_UNPROVEN'
      ) {
        throw error;
      }
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_SESSION_STATE_LOST',
        'Saved native browser tab could not be reattached by its exact identity; refusing URL-based recovery or replacement.',
        {
          retryable: false,
          details: {
            sessionId: target.sessionId,
            browserProduct: savedProduct,
            ownership: savedOwnership,
            windowId: savedTab.windowId,
            tabId: savedTab.tabId,
            causeCode: error instanceof AssistantPluginError ? error.code : 'NATIVE_REATTACH_FAILED',
          },
        },
      );
    }
  } else {
    sessionResume = savedTab
      ? {
          sessionId: target.sessionId,
          status: 'stale_tab',
          reason:
            'Legacy or user-owned tab metadata is never reused for plugin actions; one plugin-owned tab was created.',
          savedTab,
        }
      : {
          sessionId: target.sessionId,
          status: 'no_saved_tab',
          reason: 'Created one plugin-owned tab while preserving the user active tab.',
        };
  }

  // Session-bound reads and mutations must never turn a dead tab into a new
  // tab or silently select another profile. The explicit open-page route is
  // separate and retains its documented create/recover semantics.
  if (args.__forge_require_existing_resource === true && target.existingSession && !page) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_SESSION_STATE_LOST',
      'The saved native browser tab is unavailable and no exact existing tab can be verified; the session was not moved to another profile or recreated.',
      {
        retryable: false,
        details: {
          sessionId: target.sessionId,
          browserProduct: savedProduct,
          savedWindowId: savedTab?.windowId,
          savedTabId: savedTab?.tabId,
        },
      },
    );
  }
  let createdThisCallRef: MacOsBrowserTabRef | undefined;
  let preferredNativeWindowId: string | undefined;
  if (!discovered?.attachment) {
    const candidates = savedProduct
      ? [savedProduct]
      : (config.nativeBrowserCandidates ?? [...DEFAULT_USER_NATIVE_BROWSER_CANDIDATES]);
    let preferredCandidates = candidates;
    if (
      candidates.length > 1 &&
      !target.existingSession &&
      (args.__forge_computer_native_only === true || !stringValue(args.session_id))
    ) {
      // Choosing the frontmost browser can select a different, signed-out
      // profile even while the user's matching Chrome tab is in the background.
      // Prefer exact URL evidence across *all* configured native products.
      const inventories = await Promise.all(
        candidates.map(async (product) => {
          try {
            await assertMacOsBrowserApplicationRunning(product, timeout);
          } catch (error) {
            if (
              error instanceof AssistantPluginError &&
              [
                'PLUGIN_BROWSER_NATIVE_APP_NOT_RUNNING',
                'PLUGIN_BROWSER_NATIVE_APP_NOT_INSTALLED',
                'PLUGIN_BROWSER_NATIVE_APP_UNSUPPORTED_PLATFORM',
              ].includes(error.code)
            )
              return undefined;
            throw error;
          }
          try {
            const inventory = await listMacOsBrowserTabs(product, timeout, { correctFrontmost: false });
            if (inventory.truncated)
              throw new AssistantPluginError(
                'PLUGIN_COMPUTER_BROWSER_INVENTORY_INCOMPLETE',
                'Native browser inventory truncated; cannot prove the existing target tab is absent.',
                { retryable: true, details: { browserProduct: product } },
              );
            return { product, inventory };
          } catch (error) {
            // Unreadable background tabs are not absent tabs: no replacement
            // browser or new tab may be created from an incomplete inventory.
            if (args.__forge_computer_native_only === true) {
              throw new AssistantPluginError(
                'PLUGIN_COMPUTER_BROWSER_INVENTORY_UNAVAILABLE',
                'Cannot enumerate existing native browser tabs; refusing to create a duplicate.',
                {
                  retryable: true,
                  details: { browserProduct: product, cause: error instanceof Error ? error.message : String(error) },
                },
              );
            }
            return undefined;
          }
        }),
      );
      const observed = inventories.filter((item): item is NonNullable<typeof item> => Boolean(item));
      const exact = observed.flatMap(({ product, inventory }) =>
        inventory.tabs
          .filter((entry) => comparableUrl(entry.url) === comparableUrl(target.url))
          .map((entry) => ({ product, entry })),
      );
      if (exact.length > 1) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_REUSABLE_TAB_AMBIGUOUS',
          'Multiple browser products have existing tabs for the exact URL; refusing to guess and create another tab.',
          { retryable: false, details: { targetUrl: target.url, candidateCount: exact.length } },
        );
      }
      if (exact.length === 1) {
        preferredCandidates = [exact[0]!.product];
      } else {
        // Same-origin tabs only identify a likely browser *profile*, not an
        // exact resource. A new tab may be created there, but never overwrite
        // an unrelated user tab or invent proof of authentication.
        const origin = (() => {
          try {
            return new URL(target.url).origin;
          } catch {
            return '';
          }
        })();
        const originProducts = observed
          .filter(
            ({ inventory }) =>
              origin &&
              inventory.tabs.some((entry) => {
                try {
                  return new URL(entry.url).origin === origin;
                } catch {
                  return false;
                }
              }),
          )
          .map(({ product }) => product);
        if (originProducts.length === 1) {
          preferredCandidates = [originProducts[0]!];
          const matchingWindows = new Set(
            observed
              .filter(({ product }) => product === originProducts[0])
              .flatMap(({ inventory }) =>
                inventory.tabs
                  .filter((entry) => {
                    try {
                      return new URL(entry.url).origin === origin;
                    } catch {
                      return false;
                    }
                  })
                  .map((entry) => entry.windowId),
              ),
          );
          if (matchingWindows.size === 1) preferredNativeWindowId = [...matchingWindows][0];
        } else if (observed.length === 1) {
          // Exactly one available browser product is observed. Product discovery
          // must not silently fall through multiple provider backends.
          preferredCandidates = [observed[0]!.product];
        } else if (observed.length === 0) {
          throw new AssistantPluginError(
            args.__forge_computer_native_only === true
              ? 'PLUGIN_COMPUTER_NATIVE_BROWSER_UNAVAILABLE'
              : 'PLUGIN_BROWSER_ATTACH_UNAVAILABLE',
            'No usable existing native browser was observed; refusing to launch or guess a provider.',
            { retryable: false },
          );
        } else {
          if (args.__forge_require_existing_resource === true) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_EXISTING_TAB_NOT_FOUND',
              'No uniquely reusable tab matches the requested existing resource; refusing new tab creation.',
              { retryable: false },
            );
          }
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_PROVIDER_CARDINALITY_INVALID',
            'No uniquely identified existing browser product; refusing implicit cross-provider selection.',
            { retryable: false, details: { candidateCount: observed.length } },
          );
        }
      }
    }
    discovered = await discoverMacOsBrowserAttachment(
      preferredCandidates,
      Math.min(timeout, MAX_CDP_DISCOVERY_TIMEOUT_MS),
    );
    const zeroWindowAttempt =
      args.__forge_require_existing_resource !== true && args.__forge_computer_native_only !== true
        ? discovered.attempts.find(
            (attempt) => attempt.status === 'unavailable' && attempt.error?.includes('FORGE_NO_BROWSER_WINDOW'),
          )
        : undefined;
    if (!discovered.attachment && zeroWindowAttempt) {
      const created = await createMacOsBrowserOwnedPageForProduct(
        zeroWindowAttempt.product,
        target.url,
        discovered.attempts,
        undefined,
        timeout,
      );
      page = created.page as unknown as PageLike;
      discovered = { attachment: created.attachment, attempts: created.attachment.attempts };
      createdThisCallRef = created.page.tabRef();
      matchedBy = 'owned_token';
      effectiveOwnership = 'plugin_owned';
      sessionResume = {
        sessionId: target.sessionId,
        status: 'stale_tab',
        reason:
          'Browser process had no window; created the first Forge-owned tab through the existing create_tab Computer capability.',
        savedTab,
      };
    }
  }
  if (!discovered.attachment) return { attempts: discovered.attempts };
  let activeAttachment = discovered.attachment;

  let navigationUsedReplacement = false;
  const navigateNativePageWithReplacement = async (candidate: PageLike): Promise<PageLike> => {
    const obsoleteRef = (candidate as unknown as { tabRef?: () => MacOsBrowserTabRef | undefined }).tabRef?.();
    const previousUrl = candidate.url();
    try {
      await candidate.goto(target.url, { waitUntil: waitUntil(args.wait_until), timeout });
      const actualUrl = candidate.url();
      if (!nativeReplacementUrlMatchesTarget(target.url, actualUrl)) {
        const mismatch = nativeReplacementMismatchDiagnostic({
          requestedUrl: target.url,
          actualUrl,
          previousUrl,
          obsoleteRef,
        });
        if (effectiveOwnership === 'user_owned') {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_ADOPTED_TAB_URL_MISMATCH',
            'Explicitly adopted user-owned tab did not reach the requested URL; Forge will not perform a second navigation on the user tab.',
            { retryable: false, effectOutcome: 'failed', details: mismatch },
          );
        }
        if (target.existingSession && effectiveOwnership === 'plugin_owned') {
          try {
            await candidate.goto(previousUrl, { waitUntil: waitUntil(args.wait_until), timeout });
            const restoredUrl = candidate.url();
            if (comparableUrl(restoredUrl) !== comparableUrl(previousUrl)) {
              throw new Error('native Browser restore did not return to the original URL');
            }
          } catch (restoreError) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
              'Native Browser navigation reached an unexpected URL and Forge could not restore the original plugin-owned tab; inspect the exact tab before retrying.',
              {
                retryable: false,
                effectOutcome: 'outcome_unknown',
                details: {
                  ...mismatch,
                  restoreError: restoreError instanceof Error ? restoreError.message : String(restoreError),
                },
              },
            );
          }
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_NATIVE_REPLACEMENT_MISMATCH',
            'Native Browser navigation did not reach the requested URL; the original plugin-owned tab was restored.',
            { retryable: false, effectOutcome: 'failed', details: { ...mismatch, restored: true } },
          );
        }
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_NATIVE_REPLACEMENT_MISMATCH',
          'New native Browser tab did not reach the requested URL and will not be accepted as a successful session.',
          { retryable: false, effectOutcome: 'failed', details: mismatch },
        );
      }
      return candidate;
    } catch (error) {
      if (!nativeBackgroundNavigationRequiresReplacement(error) || effectiveOwnership === 'user_owned' || !obsoleteRef)
        throw error;
      const replacement = (await createMacOsBrowserOwnedPage(
        activeAttachment,
        target.url,
        timeout,
      )) as unknown as PageLike;
      const replacementPage = replacement as unknown as {
        tabRef?: () => MacOsBrowserTabRef | undefined;
        creationEvidence?: () => MacOsBrowserCreateTabEvidence | undefined;
      };
      const replacementRef = replacementPage.tabRef?.();
      if (!replacementRef) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_NATIVE_OWNERSHIP_MISSING',
          'Native replacement tab did not return a stable plugin-owned tab reference.',
          { retryable: true },
        );
      }
      const creationEvidence = replacementPage.creationEvidence?.();
      const assignmentProvenanceProven = nativeReplacementAssignmentProvenanceProvesTarget(
        creationEvidence,
        target.url,
        replacementRef,
      );
      if (!assignmentProvenanceProven) {
        await closeMacOsBrowserOwnedTab(activeAttachment.metadata.product, replacementRef, timeout).catch(
          () => undefined,
        );
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_NATIVE_REPLACEMENT_PROVENANCE_UNPROVEN',
          'Native replacement tab did not prove exact requested-URL assignment through the stable create-tab provenance contract; preserving the original plugin-owned tab.',
          {
            retryable: true,
            details: {
              browserProduct: activeAttachment.metadata.product,
              stableRef: creationEvidence?.refSource === 'structured',
              provenanceVersion: creationEvidence?.navigation?.provenanceVersion ?? null,
              assignmentAccepted: creationEvidence?.navigation?.assignmentAccepted === true,
              requestedUrlMatches: creationEvidence?.navigation
                ? creationEvidence.navigation.requestedUrl === target.url
                : false,
            },
          },
        );
      }
      try {
        const previousUrl = target.existingSession?.url ?? candidate.url();
        const identity = await settleNativeCreatedPageIdentity(
          replacement as unknown as {
            waitForLoadState: (state?: string, options?: Record<string, unknown>) => Promise<void>;
            identity: () => Promise<{ url: string; title: string }>;
          },
          waitUntil(args.wait_until),
          timeout,
          { requestedUrl: target.url, previousUrl },
        );
        if (!nativeReplacementPostAssignmentUrlMatchesTarget(target.url, identity.url, assignmentProvenanceProven)) {
          const diagnostic = nativeReplacementMismatchDiagnostic({
            requestedUrl: target.url,
            actualUrl: identity.url,
            previousUrl,
            obsoleteRef,
            replacementRef,
          });
          const diagnosticText = Object.entries(diagnostic)
            .map(([key, value]) => `${key}=${String(value)}`)
            .join(',');
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_NATIVE_REPLACEMENT_MISMATCH',
            `Native replacement tab did not reach the requested URL; preserving the original plugin-owned tab. diagnostic=${diagnosticText}`,
            { retryable: true, details: diagnostic },
          );
        }
      } catch (replacementError) {
        await closeMacOsBrowserOwnedTab(activeAttachment.metadata.product, replacementRef, timeout).catch(
          () => undefined,
        );
        throw replacementError;
      }
      try {
        await closeMacOsBrowserOwnedTab(activeAttachment.metadata.product, obsoleteRef, timeout);
      } catch (closeError) {
        await closeMacOsBrowserOwnedTab(activeAttachment.metadata.product, replacementRef, timeout).catch(
          () => undefined,
        );
        throw closeError;
      }
      createdThisCallRef = replacementRef;
      navigationUsedReplacement = true;
      matchedBy = 'owned_token';
      effectiveOwnership = 'plugin_owned';
      sessionResume = {
        sessionId: target.sessionId,
        status: 'matched',
        reason:
          'Browser broker required replacement for background cross-URL navigation; created and verified a replacement plugin-owned tab before closing the obsolete tab.',
        savedTab,
      };
      return replacement;
    }
  };
  try {
    // Sessionless opens never adopt a native tab by URL. User-owned adoption
    // is handled only by the explicit create_session native target path above.
    if (!page) {
      // Explicit existing-resource requests (including read-only live
      // acceptance) must never create a new tab if no exact tab was found.
      if (!target.existingSession && args.__forge_require_existing_resource === true) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_EXISTING_TAB_NOT_FOUND',
          'No uniquely reusable native tab matches the requested URL; refusing to create a new tab.',
          { retryable: false },
        );
      }
      if (preferredNativeWindowId) {
        const created = await createMacOsBrowserOwnedPageForProduct(
          activeAttachment.metadata.product,
          target.url,
          activeAttachment.attempts,
          preferredNativeWindowId,
          timeout,
        );
        page = created.page as unknown as PageLike;
        activeAttachment = created.attachment;
        discovered = { attachment: created.attachment, attempts: created.attachment.attempts };
      } else {
        page = (await createMacOsBrowserOwnedPage(activeAttachment, target.url, timeout)) as unknown as PageLike;
      }
      createdThisCallRef = (page as unknown as { tabRef?: () => MacOsBrowserTabRef | undefined }).tabRef?.();
      const liveIdentity = await settleNativeCreatedPageIdentity(
        page as unknown as {
          waitForLoadState: (state?: string, options?: Record<string, unknown>) => Promise<void>;
          identity: () => Promise<{ url: string; title: string }>;
        },
        waitUntil(args.wait_until),
        timeout,
      ).catch(() => undefined);
      if (
        !liveIdentity?.url ||
        isBlankPage(liveIdentity.url) ||
        comparableUrl(liveIdentity.url) !== comparableUrl(target.url)
      ) {
        page = await navigateNativePageWithReplacement(page);
      }
    }
    const explicitUserOwnedUrlMatch =
      effectiveOwnership === 'user_owned' &&
      savedProduct &&
      explicitNativeAdoptionUrlsMatch(target.url, page.url(), savedProduct);
    if (comparableUrl(page.url()) !== comparableUrl(target.url) && !explicitUserOwnedUrlMatch) {
      const currentRef = (page as unknown as { tabRef?: () => MacOsBrowserTabRef | undefined }).tabRef?.();
      if (effectiveOwnership === 'user_owned') {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_ADOPTED_TAB_URL_MISMATCH',
          'Explicitly adopted user-owned tab no longer matches the saved session URL; refusing to navigate, replace, or close the user tab.',
          {
            retryable: true,
            details: {
              sessionId: target.sessionId,
              expectedUrl: target.url,
              actualUrl: page.url(),
              windowId: savedTab?.windowId,
              tabId: savedTab?.tabId,
            },
          },
        );
      }
      const sessionTargetUnchanged =
        Boolean(target.existingSession?.url) &&
        comparableUrl(target.url) === comparableUrl(target.existingSession?.url ?? '');
      const preserveOwnedSameOriginDrift =
        matchedBy === 'owned_token' && sessionTargetUnchanged && sameOrigin(page.url(), target.url);
      if (preserveOwnedSameOriginDrift) {
        sessionResume = {
          sessionId: target.sessionId,
          status: 'matched',
          reason:
            'Plugin-owned tab navigated within the same origin; preserved the live tab and refreshed its session URL.',
          savedTab,
        };
      } else {
        page = await navigateNativePageWithReplacement(page);
        if (currentRef && !navigationUsedReplacement) {
          matchedBy = 'owned_token';
          sessionResume = {
            sessionId: target.sessionId,
            status: 'matched',
            reason: 'Navigated the existing plugin-owned tab in place and preserved its stable tab identity.',
            savedTab,
          };
        }
      }
    }
    const explicitInternalUserSession = Boolean(
      target.existingSession &&
        isExplicitNativeUserOwnedSession(target.existingSession) &&
        browserInternalUrlProduct(target.url) === savedProduct,
    );
    // Both matching states are an exact stable-tab reattach without navigation.
    // A user-owned tab may stream or report "loading" indefinitely; requiring
    // full load completion before every read/foreground action creates 30-60s
    // timeouts. Navigation/reload/explicit wait_for_load_state keep their own
    // post-action load checks and the strict live URL/identity checks below.
    if (
      matchedBy !== 'owned_token' &&
      matchedBy !== 'saved_url' &&
      page.waitForLoadState &&
      !explicitInternalUserSession
    ) {
      await page.waitForLoadState(waitUntil(args.wait_until), { timeout });
    }
    const observedPageUrl = page.url();
    const pageUrl = explicitInternalUserSession
      ? normalizedExplicitNativeAdoptionUrl(observedPageUrl)
      : normalizedUrl(observedPageUrl);
    const nativeRef = (page as unknown as { tabRef?: () => MacOsBrowserTabRef | undefined }).tabRef?.();
    if (!nativeRef)
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_NATIVE_OWNERSHIP_MISSING',
        'Native browser did not return a stable plugin-owned tab reference.',
        { retryable: true },
      );
    const title = matchedBy === 'owned_token' ? (target.existingSession?.title ?? '') : '';
    const inventory: BrowserTabInventoryEntry[] = [{ index: 0, key: tabKey(pageUrl, title), url: pageUrl, title }];
    const metadata = activeAttachment.metadata;
    // The live exact-tab URL is authoritative after a safe native rebind. Keep the
    // action-local target synchronized so read/query responses and the persisted
    // session report the same observed URL in this round.
    target.url = pageUrl;
    const connection = refreshConnectionTab(
      {
        requestedMode: 'attach_preferred',
        mode: 'attach_preferred',
        provider: 'macos-apple-events',
        attached: true,
        browserProduct: metadata.product,
        nativeBrowserCandidates: config.nativeBrowserCandidates,
        tabInventory: inventory,
        sessionResume,
      },
      pageUrl,
      title,
      matchedBy,
      {
        ownership: effectiveOwnership === 'user_owned' ? 'user_owned' : 'plugin_owned',
        ...(effectiveOwnership === 'user_owned' ? {} : { ownerToken: browserSessionOwnerToken(target.sessionId) }),
        windowId: nativeRef.windowId,
        tabId: nativeRef.tabId,
      },
    );
    const diagnostics: PageDiagnostics = { consoleErrors: [], failedRequests: [], navigation: { url: pageUrl } };
    createdThisCallRef = undefined;
    return { attempts: discovered.attempts, handle: { page, diagnostics, connection, close: async () => undefined } };
  } catch (error) {
    if (createdThisCallRef) {
      await closeMacOsBrowserOwnedTab(activeAttachment.metadata.product, createdThisCallRef, timeout).catch(
        () => undefined,
      );
    }
    throw error;
  }
}
