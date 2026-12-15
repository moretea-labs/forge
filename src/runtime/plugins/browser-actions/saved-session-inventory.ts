import { resolve } from 'path';
import { listSavedBrowserSessions, removeBrowserSession } from '../browser-session-store';
import { inspectNativeOwnedSessions } from '../browser-native-session-service';
import type { BrowserSessionInventoryItem, BrowserSessionState } from '../../../../packages/protocols/browser/index';
import { DEFAULT_TIMEOUT_MS, type BrowserPluginConfig, type BrowserProfileSelection } from '../browser-config-policy';
import type {
  BrowserConnectionLifecycleDeps,
  BrowserSessionInventory,
  BrowserTabInventoryEntry,
  ManagedBrowserContextState,
} from './types';

function managedContextKeyForInventory(profile: BrowserProfileSelection): string {
  return resolve(profile.selectedProfilePath);
}

export function listSavedSessions(repoRoot: string): BrowserSessionState[] {
  return listSavedBrowserSessions(repoRoot)
    .filter((entry) => Boolean(entry.sessionId && entry.url))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function inspectSavedSessions(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  config: BrowserPluginConfig,
  options: { pruneDead?: boolean; nativeOnly?: boolean } = {},
): Promise<BrowserSessionInventory> {
  const { managedBrowserContexts, inventoryTabs, selectedProfile } = deps;
  const saved = listSavedSessions(repoRoot).filter(
    (session) => !options.nativeOnly || session.browser?.provider === 'macos-apple-events',
  );
  const sessions: BrowserSessionInventoryItem[] = [];
  let liveManagedSessionCount = 0;
  let unverifiedSessionCount = 0;
  let deadManagedSessionCount = 0;
  let prunedSessionCount = 0;
  const native = await inspectNativeOwnedSessions({
    repoRoot,
    savedSessions: saved,
    timeoutMs: config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    pruneDead: options.pruneDead,
  });
  const liveNativeSessionCount = native.liveCount;
  const deadNativeSessionCount = native.deadCount;
  const closedInvalidNativeSessionCount = native.closedInvalidCount;
  const failedNativeCleanupCount = native.failedCleanupCount;
  prunedSessionCount += native.prunedCount;
  unverifiedSessionCount += native.unverifiedCount;

  for (const session of saved) {
    const nativeItem = native.items.get(session.sessionId);
    if (nativeItem) {
      sessions.push(nativeItem);
      continue;
    }
    if (
      session.browser?.provider !== 'playwright-persistent-context' ||
      session.browser.activeMode !== 'managed_persistent'
    ) {
      sessions.push({ session, liveness: 'unverified', evidence: 'provider_unverified' });
      unverifiedSessionCount += 1;
      continue;
    }

    const profile = selectedProfile(config, repoRoot, 'managed_persistent', session.sessionId);
    const pending = managedBrowserContexts.get(managedContextKeyForInventory(profile));
    if (!pending) {
      sessions.push({ session, liveness: 'unverified', evidence: 'runtime_context_unavailable' });
      unverifiedSessionCount += 1;
      continue;
    }

    let state: ManagedBrowserContextState;
    try {
      state = await pending;
    } catch {
      sessions.push({ session, liveness: 'unverified', evidence: 'runtime_context_unavailable' });
      unverifiedSessionCount += 1;
      continue;
    }

    const pages = state.context.pages();
    const boundPage = state.pagesBySession.get(session.sessionId);
    if (boundPage) {
      if (pages.includes(boundPage)) {
        sessions.push({ session, liveness: 'live', evidence: 'runtime_session_binding' });
        liveManagedSessionCount += 1;
        continue;
      }

      const pruned = options.pruneDead === true;
      if (pruned) {
        state.pagesBySession.delete(session.sessionId);
        removeBrowserSession(repoRoot, session.sessionId);
        prunedSessionCount += 1;
      }
      sessions.push({ session, liveness: 'dead', evidence: 'runtime_bound_page_missing', pruned });
      deadManagedSessionCount += 1;
      continue;
    }

    const expectedOwnerToken =
      session.browser.tab?.ownership === 'plugin_owned' ? session.browser.tab.ownerToken : undefined;
    if (expectedOwnerToken) {
      const inventory = await inventoryTabs(state.context).catch(() => [] as BrowserTabInventoryEntry[]);
      const index = inventory.findIndex((entry) => entry.ownerToken === expectedOwnerToken);
      const page = index >= 0 ? state.context.pages()[index] : undefined;
      if (page) {
        state.pagesBySession.set(session.sessionId, page);
        sessions.push({ session, liveness: 'live', evidence: 'runtime_owner_token' });
        liveManagedSessionCount += 1;
        continue;
      }
      sessions.push({ session, liveness: 'unverified', evidence: 'runtime_owner_token_not_observed' });
      unverifiedSessionCount += 1;
      continue;
    }

    sessions.push({ session, liveness: 'unverified', evidence: 'provider_unverified' });
    unverifiedSessionCount += 1;
  }

  return {
    sessions,
    scannedSessionCount: saved.length,
    savedSessionCount: saved.length - prunedSessionCount,
    liveManagedSessionCount,
    liveNativeSessionCount,
    unverifiedSessionCount,
    deadManagedSessionCount,
    deadNativeSessionCount,
    closedInvalidNativeSessionCount,
    failedNativeCleanupCount,
    prunedSessionCount,
  };
}
