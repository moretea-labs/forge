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

import { openNativeAttachedContext } from './native-attached-context';
export { inspectSavedSessions, listSavedSessions } from './saved-session-inventory';

export function cdpDiscoveryTimeout(config: BrowserPluginConfig): number {
  return Math.min(config.cdpDiscoveryTimeoutMs ?? DEFAULT_CDP_DISCOVERY_TIMEOUT_MS, MAX_CDP_DISCOVERY_TIMEOUT_MS);
}

/** Probe browser metadata, but keep the configured endpoint as Playwright's connection input.
 * Playwright must negotiate HTTP-to-WebSocket itself; the discovered URL is for raw CDP consumers.
 */
async function discoverCdpEndpoint(
  deps: BrowserConnectionLifecycleDeps,
  endpoint: string,
  timeoutMs: number,
): Promise<CdpAttachAttempt> {
  const { getRuntimeHooks } = deps;
  const parsed = new URL(endpoint);
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') return { endpoint, discoveredEndpoint: endpoint };
  const probeUrl = new URL('/json/version', parsed.origin).toString();
  const body = (await getRuntimeHooks().fetchJson(probeUrl, timeoutMs)) as {
    webSocketDebuggerUrl?: unknown;
    Browser?: unknown;
  };
  const discoveredEndpoint =
    typeof body.webSocketDebuggerUrl === 'string' && body.webSocketDebuggerUrl.trim()
      ? body.webSocketDebuggerUrl.trim()
      : endpoint;
  const discoveredError = cdpEndpointValidationError(discoveredEndpoint);
  if (discoveredError) throw new Error(discoveredError);
  return {
    endpoint,
    discoveredEndpoint,
    probeUrl,
    browserVersion: typeof body.Browser === 'string' ? body.Browser : undefined,
  };
}

export async function waitForCdpEndpoint(
  deps: BrowserConnectionLifecycleDeps,
  endpoint: string,
  timeoutMs: number,
): Promise<CdpAttachAttempt> {
  const { delay } = deps;
  const deadline = Date.now() + Math.max(250, timeoutMs);
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await discoverCdpEndpoint(deps, endpoint, Math.max(100, Math.min(500, deadline - Date.now())));
    } catch (error) {
      lastError = error;
      await delay(50);
    }
  }
  throw new AssistantPluginError(
    'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
    'Vivaldi did not expose the allocated loopback CDP endpoint after launch.',
    {
      retryable: true,
      details: { endpoint, error: lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown') },
    },
  );
}

function launchOptionsForRepo(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  config: BrowserPluginConfig,
  profile: BrowserProfileSelection,
): Record<string, unknown> {
  const { managedExtensionPaths } = deps;
  const extensionPaths = [...(managedExtensionPaths.get(managedContextKey(profile)) ?? [])].sort();
  const args = [
    '--window-size=1280,720',
    ...(profile.profileDirectory ? [`--profile-directory=${profile.profileDirectory}`] : []),
    ...(extensionPaths.length > 0 ? ['--enable-unsafe-extension-debugging'] : []),
  ];
  const customProfileDefaultArgsToPreserve = [
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
    '--disable-default-apps',
    '--disable-sync',
    '--use-mock-keychain',
    '--password-store=basic',
  ];
  const ignoreDefaultArgs =
    config.profileMode === 'custom'
      ? customProfileDefaultArgsToPreserve
      : extensionPaths.length > 0
        ? ['--disable-extensions']
        : [];
  return {
    headless: false,
    acceptDownloads: true,
    viewport: null,
    ...(config.executablePath ? { executablePath: resolveConfiguredPath(repoRoot, config.executablePath) } : {}),
    ...(!config.executablePath &&
    extensionPaths.length === 0 &&
    config.browserChannel &&
    config.browserChannel !== 'chromium'
      ? { channel: config.browserChannel }
      : {}),
    ...(ignoreDefaultArgs.length > 0 ? { ignoreDefaultArgs } : {}),
    ...(args.length > 0 ? { args } : {}),
  };
}

export function managedContextKey(profile: BrowserProfileSelection): string {
  return resolve(profile.selectedProfilePath);
}

export async function evictManagedContext(deps: BrowserConnectionLifecycleDeps, key: string): Promise<void> {
  const { managedBrowserContexts } = deps;
  const pending = managedBrowserContexts.get(key);
  managedBrowserContexts.delete(key);
  if (!pending) return;
  try {
    const state = await pending;
    await state.context.close().catch(() => undefined);
  } catch {
    // Failed launches are already unusable; removing the cache entry is enough.
  }
}

/**
 * Forge-owned isolated/handoff browser profiles are per-session and cannot be
 * shared, so a browser still running on one of those profiles while no managed
 * context in this Runtime incarnation owns it is an orphan: the session that
 * launched it is gone. Left alone it stays visible as a logged-out browser the
 * user never opened and keeps a stale profile locked.
 *
 * Reclamation is mechanical and bounded: only processes whose own command line
 * names a Forge-owned profile path are considered, browser child processes
 * (`--type=`) are ignored so the main process is signalled once, and a profile
 * with a live managed context is never touched.
 */
export function reclaimOrphanedIsolatedBrowserProfiles(
  deps: BrowserConnectionLifecycleDeps,
  input: { profileRoots: readonly string[]; graceMs?: number },
): {
  terminated: number;
  details: string[];
} {
  const { getRuntimeHooks, managedBrowserContexts } = deps;
  const roots = input.profileRoots.map((root) => resolve(root)).filter(Boolean);
  if (roots.length === 0) return { terminated: 0, details: [] };
  const owned = (profileDir: string): boolean => {
    const normalized = resolve(profileDir);
    const isForgeProfile = /\/browser\/profiles\/(?:isolated|handoff)\//.test(normalized);
    if (!isForgeProfile) return false;
    return roots.some((root) => normalized === root || normalized.startsWith(`${root}${sep}`));
  };
  const liveOwners = new Set([...managedBrowserContexts.keys()].map((key) => resolve(key)));
  const graceMs = Math.max(0, Math.min(30_000, input.graceMs ?? 2_000));
  const targets: Array<{ pid: number; profileDir: string }> = [];
  for (const entry of getRuntimeHooks().listProcesses()) {
    if (entry.command.includes('--type=')) continue;
    const match = /--user-data-dir=(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(entry.command);
    const profileDir = match?.[1] ?? match?.[2] ?? match?.[3];
    if (!profileDir || !owned(profileDir)) continue;
    if (liveOwners.has(resolve(profileDir))) continue;
    targets.push({ pid: entry.pid, profileDir: resolve(profileDir) });
  }
  const details: string[] = [];
  let terminated = 0;
  for (const target of targets) {
    getRuntimeHooks().signalProcess(target.pid, 'SIGTERM');
    details.push(`SIGTERM ${target.pid} ${target.profileDir}`);
    terminated += 1;
  }
  if (graceMs > 0 && targets.length > 0) {
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      const remaining = new Set(
        targets
          .filter((target) =>
            getRuntimeHooks()
              .listProcesses()
              .some((entry) => entry.pid === target.pid && !entry.command.includes('--type=')),
          )
          .map((target) => target.pid),
      );
      if (remaining.size === 0) break;
      sleepSyncMs(50);
    }
    for (const target of targets) {
      const alive = getRuntimeHooks()
        .listProcesses()
        .some((entry) => entry.pid === target.pid && !entry.command.includes('--type='));
      if (!alive) continue;
      getRuntimeHooks().signalProcess(target.pid, 'SIGKILL');
      details.push(`SIGKILL ${target.pid} ${target.profileDir}`);
    }
  }
  return { terminated, details };
}

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Math.min(1_000, ms)));
  } catch {
    /* best-effort bounded wait */
  }
}

export function browserProfileRootsForRuntime(input: {
  controllerHome: string;
  repoRoots?: readonly string[];
}): string[] {
  const roots = new Set<string>();
  const home = input.controllerHome.trim();
  if (home) roots.add(join(resolve(home), 'repositories'));
  for (const repoRoot of input.repoRoots ?? []) {
    const trimmed = repoRoot.trim();
    if (trimmed) roots.add(join(resolve(trimmed), '.forge'));
  }
  return [...roots];
}

export async function closeManagedContextsForRepo(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  options: { strict?: boolean } = {},
): Promise<void> {
  const { managedBrowserContexts } = deps;
  const canonicalRoot = resolve(repoRoot);
  // Explicit session cleanup must also retire a browser whose session record is
  // gone; otherwise the profile stays locked by a process nothing owns.
  reclaimOrphanedIsolatedBrowserProfiles(deps, {
    profileRoots: browserProfileRootsForRuntime({
      controllerHome: resolveRepoPreferredControllerHome(canonicalRoot),
      repoRoots: [canonicalRoot],
    }),
  });
  for (const [key, pending] of [...managedBrowserContexts.entries()]) {
    let state: ManagedBrowserContextState;
    try {
      state = await pending;
    } catch {
      managedBrowserContexts.delete(key);
      continue;
    }
    if (state.repoRoot !== canonicalRoot) continue;
    try {
      await state.context.close();
      managedBrowserContexts.delete(key);
    } catch (error) {
      if (options.strict === true) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_MANAGED_CONTEXT_CLOSE_FAILED',
          'Managed browser context could not be closed; retaining Runtime binding and session metadata for a safe retry.',
          {
            retryable: true,
            details: { profilePath: state.profilePath, cause: error instanceof Error ? error.message : String(error) },
          },
        );
      }
      managedBrowserContexts.delete(key);
    }
  }
}

export async function managedContextState(
  deps: BrowserConnectionLifecycleDeps,
  runtime: PlaywrightRuntime,
  repoRoot: string,
  config: BrowserPluginConfig,
  profile: BrowserProfileSelection,
): Promise<ManagedBrowserContextState> {
  const { managedBrowserContexts } = deps;
  const key = managedContextKey(profile);
  const existing = managedBrowserContexts.get(key);
  if (existing) {
    try {
      const state = await existing;
      state.context.pages();
      return state;
    } catch {
      managedBrowserContexts.delete(key);
    }
  }
  const launch = (async () => {
    const context = await runtime.chromium.launchPersistentContext(
      profile.profileDir,
      launchOptionsForRepo(deps, repoRoot, config, profile),
    );
    return {
      repoRoot: resolve(repoRoot),
      profilePath: key,
      context,
      pagesBySession: new Map<string, PageLike>(),
    } satisfies ManagedBrowserContextState;
  })();
  managedBrowserContexts.set(key, launch);
  try {
    return await launch;
  } catch (error) {
    if (managedBrowserContexts.get(key) === launch) managedBrowserContexts.delete(key);
    throw error;
  }
}

async function markManagedPageOwner(page: PageLike, ownerToken: string): Promise<void> {
  await page
    .evaluate((_token) => {
      if (typeof window !== 'undefined') window.name = String(_token ?? '');
    }, ownerToken)
    .catch(() => undefined);
}

async function selectManagedSessionPage(
  deps: BrowserConnectionLifecycleDeps,
  state: ManagedBrowserContextState,
  target: BrowserActionTarget,
  options: { allowReplacement?: boolean } = {},
) {
  const { inventoryTabs, isBlankPage } = deps;
  const pages = state.context.pages();
  const inventory = await inventoryTabs(state.context);
  const ownerToken = browserSessionOwnerToken(target.sessionId);
  const mapped = state.pagesBySession.get(target.sessionId);
  if (mapped && pages.includes(mapped)) {
    const index = pages.indexOf(mapped);
    await markManagedPageOwner(mapped, ownerToken);
    return {
      page: mapped,
      matchedBy: 'owned_token' as const,
      inventory,
      selectedEntry: inventory[index],
      sessionResume: {
        sessionId: target.sessionId,
        status: 'matched' as const,
        reason: 'Reused the live managed page bound to this browser session.',
        savedTab: target.existingSession?.browser?.tab,
      },
      ownerToken,
    };
  }
  state.pagesBySession.delete(target.sessionId);

  const ownerIndex = inventory.findIndex((entry) => entry.ownerToken === ownerToken);
  if (ownerIndex >= 0) {
    const page = pages[ownerIndex];
    if (page) {
      state.pagesBySession.set(target.sessionId, page);
      return {
        page,
        matchedBy: 'owned_token' as const,
        inventory,
        selectedEntry: inventory[ownerIndex],
        sessionResume: {
          sessionId: target.sessionId,
          status: 'matched' as const,
          reason: 'Rediscovered the managed page from its stable session owner marker.',
          savedTab: target.existingSession?.browser?.tab,
        },
        ownerToken,
      };
    }
  }

  if (target.existingSession && options.allowReplacement === false) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_SESSION_STATE_LOST',
      'Saved managed browser page no longer exists; refusing to create or claim a replacement page for this existing-session action.',
      {
        retryable: false,
        details: { sessionId: target.sessionId, provider: 'playwright-persistent-context' },
      },
    );
  }

  const blankIndex = inventory.findIndex((entry) => isBlankPage(entry.url) && !entry.ownerToken);
  const page = blankIndex >= 0 && pages[blankIndex] ? pages[blankIndex]! : await state.context.newPage();
  const matchedBy: BrowserTabMatchReason = blankIndex >= 0 ? 'blank' : 'new_page';
  await markManagedPageOwner(page, ownerToken);
  state.pagesBySession.set(target.sessionId, page);
  return {
    page,
    matchedBy,
    inventory,
    selectedEntry: blankIndex >= 0 ? inventory[blankIndex] : undefined,
    sessionResume: target.existingSession?.browser?.tab
      ? {
          sessionId: target.sessionId,
          status: 'stale_tab' as const,
          reason:
            'The previously owned managed page no longer exists; created one replacement page for this session only.',
          savedTab: target.existingSession.browser.tab,
        }
      : {
          sessionId: target.sessionId,
          status: 'no_saved_tab' as const,
          reason:
            matchedBy === 'blank'
              ? 'Claimed one unowned blank page for this managed browser session.'
              : 'Created one dedicated managed page for this browser session.',
        },
    ownerToken,
  };
}

export async function runtimeManagedPageForSession(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): Promise<{ page: PageLike; profile: BrowserProfileSelection } | undefined> {
  const { managedBrowserContexts, inventoryTabs, selectedProfile } = deps;
  if (
    session.browser?.provider !== 'playwright-persistent-context' ||
    session.browser.activeMode !== 'managed_persistent'
  )
    return undefined;
  const profile = selectedProfile(config, repoRoot, 'managed_persistent', session.sessionId);
  const pending = managedBrowserContexts.get(managedContextKey(profile));
  if (!pending) return undefined;
  let state: ManagedBrowserContextState;
  try {
    state = await pending;
  } catch {
    return undefined;
  }
  let page = state.pagesBySession.get(session.sessionId);
  if (page && state.context.pages().includes(page)) return { page, profile };
  state.pagesBySession.delete(session.sessionId);
  const expectedOwnerToken = session.browser.tab?.ownerToken ?? browserSessionOwnerToken(session.sessionId);
  const inventory = await inventoryTabs(state.context).catch(() => [] as BrowserTabInventoryEntry[]);
  const index = inventory.findIndex((entry) => entry.ownerToken === expectedOwnerToken);
  page = index >= 0 ? state.context.pages()[index] : undefined;
  if (!page) return undefined;
  state.pagesBySession.set(session.sessionId, page);
  return { page, profile };
}

export async function closeManagedSessionPage(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): Promise<boolean> {
  const { managedBrowserContexts, inventoryTabs, selectedProfile } = deps;
  if (
    session.browser?.provider !== 'playwright-persistent-context' ||
    session.browser.activeMode !== 'managed_persistent'
  )
    return false;
  const profile = selectedProfile(config, repoRoot, 'managed_persistent', session.sessionId);
  const pending = managedBrowserContexts.get(managedContextKey(profile));
  if (!pending) return false;
  let state: ManagedBrowserContextState;
  try {
    state = await pending;
  } catch {
    return false;
  }
  let page = state.pagesBySession.get(session.sessionId);
  if (!page) {
    const expectedOwnerToken = session.browser.tab?.ownerToken ?? browserSessionOwnerToken(session.sessionId);
    const inventory = await inventoryTabs(state.context).catch(() => [] as BrowserTabInventoryEntry[]);
    const index = inventory.findIndex((entry) => entry.ownerToken === expectedOwnerToken);
    if (index >= 0) page = state.context.pages()[index];
  }
  if (!page || typeof page.close !== 'function') {
    state.pagesBySession.delete(session.sessionId);
    return false;
  }
  await page.close();
  state.pagesBySession.delete(session.sessionId);
  return true;
}

export async function closeAttachedCdpSessionPage(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): Promise<boolean> {
  const { inventoryTabs } = deps;
  const tab = session.browser?.tab;
  if (session.browser?.provider !== 'playwright-cdp' || tab?.ownership !== 'plugin_owned' || !tab.ownerToken)
    return false;
  const handle = await browserLevelCdp(deps, repoRoot, config);
  if (!handle) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_ATTACH_UNAVAILABLE',
      'The attached browser could not be reconnected to close the exact Forge-owned tab.',
      { retryable: true },
    );
  }
  try {
    const context = handle.browser.contexts()[0];
    if (!context) return false;
    const matches = (await inventoryTabs(context)).filter((entry) => entry.ownerToken === tab.ownerToken);
    if (matches.length > 1) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_REUSABLE_TAB_AMBIGUOUS',
        'Multiple browser tabs report the same owned marker; refusing to close an ambiguous target.',
        { retryable: false },
      );
    }
    const match = matches[0];
    if (!match) return false;
    const page = context.pages()[match.index];
    if (!page || typeof page.close !== 'function') return false;
    await page.close();
    return true;
  } finally {
    await closeBrowserLevelCdp(handle);
  }
}

async function openManagedContext(
  deps: BrowserConnectionLifecycleDeps,
  runtime: PlaywrightRuntime,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
  activeMode: BrowserMode,
  requestedMode: BrowserMode,
  fallback?: BrowserConnectionFallback,
): Promise<BrowserOpenHandle> {
  const { managedBrowserContexts, attachDiagnostics, refreshConnectionTab, selectPage, selectedProfile } = deps;
  const profile = selectedProfile(config, repoRoot, activeMode, target.sessionId);
  const persistentKey = managedContextKey(profile);
  const requireExistingResource = args.__forge_require_existing_resource === true;
  const allowManagedSessionRehydrate = requireExistingResource && args.__forge_allow_managed_session_rehydrate === true;
  const managedContextWasMissing = !managedBrowserContexts.has(persistentKey);
  if (requireExistingResource && target.existingSession && activeMode === 'managed_persistent') {
    const savedConnection = target.existingSession.browser;
    if (
      savedConnection?.provider !== 'playwright-persistent-context' ||
      savedConnection.activeMode !== 'managed_persistent'
    ) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_SESSION_STATE_LOST',
        'Saved browser session belongs to a different browser provider/mode; refusing to migrate it into a replacement managed browser/page for this existing-session action.',
        {
          retryable: false,
          details: {
            sessionId: target.sessionId,
            savedProvider: savedConnection?.provider,
            savedActiveMode: savedConnection?.activeMode,
            requestedActiveMode: activeMode,
          },
        },
      );
    }
    if (managedContextWasMissing && !allowManagedSessionRehydrate) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_SESSION_STATE_LOST',
        'The managed browser context for this saved session is no longer live; refusing to launch a replacement browser/page for this existing-session action.',
        { retryable: false, details: { sessionId: target.sessionId, provider: 'playwright-persistent-context' } },
      );
    }
  }
  assertBrowserProfileAvailable(repoRoot, profile.selectedProfilePath);
  mkdirSync(profile.profileDir, { recursive: true });
  let context: BrowserContextLike;
  let selected: Awaited<ReturnType<typeof selectManagedSessionPage>> | Awaited<ReturnType<typeof selectPage>>;
  let managedState: ManagedBrowserContextState | undefined;
  if (activeMode === 'managed_persistent') {
    managedState = await managedContextState(deps, runtime, repoRoot, config, profile);
    context = managedState.context;
    try {
      selected = await selectManagedSessionPage(deps, managedState, target, {
        allowReplacement: !requireExistingResource,
      });
    } catch (error) {
      if (requireExistingResource) {
        if (allowManagedSessionRehydrate && managedContextWasMissing) await evictManagedContext(deps, persistentKey);
        throw error;
      }
      await evictManagedContext(deps, persistentKey);
      assertBrowserProfileAvailable(repoRoot, profile.selectedProfilePath);
      managedState = await managedContextState(deps, runtime, repoRoot, config, profile);
      context = managedState.context;
      selected = await selectManagedSessionPage(deps, managedState, target);
    }
  } else {
    context = await runtime.chromium.launchPersistentContext(
      profile.profileDir,
      launchOptionsForRepo(deps, repoRoot, config, profile),
    );
    selected = await selectPage(context, target);
  }
  const timeout = positiveNumber(args.timeout_ms, config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  let response: { status?: () => number } | null | undefined;
  if (
    selected.matchedBy === 'new_page' ||
    selected.matchedBy === 'blank' ||
    comparableUrl(selected.page.url()) !== comparableUrl(target.url)
  ) {
    response = (await selected.page.goto(target.url, { waitUntil: waitUntil(args.wait_until), timeout })) as
      | { status?: () => number }
      | null
      | undefined;
  }
  if (managedState && 'ownerToken' in selected) await markManagedPageOwner(selected.page, selected.ownerToken);
  const diagnostics = attachDiagnostics(selected.page);
  diagnostics.navigation = {
    url: target.url,
    status: response && typeof response.status === 'function' ? response.status() : undefined,
  };
  const title = await selected.page.title();
  const connection = refreshConnectionTab(
    {
      requestedMode,
      mode: activeMode,
      provider: 'playwright-persistent-context',
      attached: false,
      fallback,
      profile: {
        profileMode: activeMode === 'isolated' ? 'repo_local' : config.profileMode,
        profileDirectory: profile.profileDirectory,
        selectedProfilePath: profile.selectedProfilePath,
      },
      tabInventory: selected.inventory,
      sessionResume: selected.sessionResume,
    },
    normalizedUrl(selected.page.url()),
    title,
    selected.matchedBy,
    managedState && 'ownerToken' in selected
      ? { ownership: 'plugin_owned', ownerToken: selected.ownerToken }
      : undefined,
  );
  return {
    page: selected.page,
    diagnostics,
    connection,
    close: async () => {
      if (activeMode === 'isolated') await context.close().catch(() => undefined);
    },
  };
}

export async function browserLevelCdp(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  config: BrowserPluginConfig,
): Promise<{ browser: BrowserLike; session: BrowserCdpSessionLike; endpoint: string } | undefined> {
  const { getRuntimeHooks } = deps;
  if (cdpEndpoints(config).length === 0 || !getRuntimeHooks().moduleAvailable('playwright', repoRoot)) return undefined;
  const runtime = getRuntimeHooks().loadPlaywright(repoRoot);
  const connectOverCDP = runtime.chromium.connectOverCDP;
  if (typeof connectOverCDP !== 'function') return undefined;
  for (const endpoint of cdpEndpoints(config)) {
    try {
      const discovered = await discoverCdpEndpoint(deps, endpoint, cdpDiscoveryTimeout(config));
      const browser = await connectOverCDP.call(runtime.chromium, endpoint);
      if (typeof browser.newBrowserCDPSession !== 'function') {
        if (browser.disconnect) await Promise.resolve(browser.disconnect()).catch(() => undefined);
        else if (browser.close) await browser.close().catch(() => undefined);
        continue;
      }
      const session = await browser.newBrowserCDPSession();
      return { browser, session, endpoint };
    } catch {
      /* Pre-dispatch endpoint discovery/attach failure; try the next configured endpoint. */
    }
  }
  return undefined;
}

export async function closeBrowserLevelCdp(handle: {
  browser: BrowserLike;
  session: BrowserCdpSessionLike;
}): Promise<void> {
  await handle.session.detach?.().catch(() => undefined);
  if (handle.browser.disconnect) await Promise.resolve(handle.browser.disconnect()).catch(() => undefined);
  else if (handle.browser.close) await handle.browser.close().catch(() => undefined);
}

async function openAttachedContext(
  deps: BrowserConnectionLifecycleDeps,
  runtime: PlaywrightRuntime,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
): Promise<{ handle?: BrowserOpenHandle; attempts: CdpAttachAttempt[] }> {
  const { attachDiagnostics, inventoryTabs, refreshConnectionTab, selectPage, selectedProfile } = deps;
  const attempts: CdpAttachAttempt[] = [];
  const profile = selectedProfile(config, repoRoot, 'managed_persistent', target.sessionId);
  assertBrowserProfileAvailable(repoRoot, profile.selectedProfilePath);
  const connectOverCDP = runtime.chromium.connectOverCDP;
  if (typeof connectOverCDP !== 'function') {
    return {
      attempts: [
        {
          endpoint: cdpEndpoints(config)[0] ?? '(none)',
          error: 'Playwright chromium.connectOverCDP is unavailable in this runtime.',
        },
      ],
    };
  }
  for (const endpoint of cdpEndpoints(config)) {
    const attempt: CdpAttachAttempt = { endpoint };
    try {
      const discovered = await discoverCdpEndpoint(deps, endpoint, cdpDiscoveryTimeout(config));
      Object.assign(attempt, discovered);
      const browser = await connectOverCDP.call(runtime.chromium, endpoint);
      try {
        const context = browser.contexts()[0] ?? (browser.newContext ? await browser.newContext() : undefined);
        if (!context) throw new Error('CDP connection did not expose a browser context.');
        const selected = await selectPage(context, target, {
          allowBlank: false,
          allowNewPage: !target.existingSession && args.__forge_require_existing_resource !== true,
          requireOwnedToken: true,
        });
        const ownerToken = browserSessionOwnerToken(target.sessionId);
        const createdPage = selected.matchedBy === 'new_page';
        const timeout = positiveNumber(args.timeout_ms, config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
        let response: { status?: () => number } | null | undefined;
        try {
          if (createdPage) await markManagedPageOwner(selected.page, ownerToken);
          if (
            selected.matchedBy === 'new_page' ||
            selected.matchedBy === 'blank' ||
            comparableUrl(selected.page.url()) !== comparableUrl(target.url)
          ) {
            response = (await selected.page.goto(target.url, { waitUntil: waitUntil(args.wait_until), timeout })) as
              | { status?: () => number }
              | null
              | undefined;
          }
          if (selected.matchedBy === 'new_page' || selected.matchedBy === 'owned_token') {
            // Cross-origin navigation can clear window.name. Re-assert the exact
            // session marker after navigation before persisting or reusing this tab.
            await markManagedPageOwner(selected.page, ownerToken);
            const inventory = await inventoryTabs(context);
            const ownedEntries = inventory.filter((entry) => entry.ownerToken === ownerToken);
            if (ownedEntries.length !== 1) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_SESSION_OWNERSHIP_UNVERIFIED',
                'CDP browser page did not retain one exact Forge owner marker after navigation.',
                { retryable: true, details: { sessionId: target.sessionId, ownerMatchCount: ownedEntries.length } },
              );
            }
            selected.inventory = inventory;
            selected.selectedEntry = ownedEntries[0];
          }
        } catch (error) {
          if (createdPage) await selected.page.close?.().catch(() => undefined);
          throw error;
        }
        const diagnostics = attachDiagnostics(selected.page);
        diagnostics.navigation = {
          url: target.url,
          status: response && typeof response.status === 'function' ? response.status() : undefined,
        };
        const title = await selected.page.title();
        const connection = refreshConnectionTab(
          {
            requestedMode: 'attach_preferred',
            mode: 'attach_preferred',
            provider: 'playwright-cdp',
            attached: true,
            endpoint,
            browserVersion: discovered.browserVersion,
            profile: {
              profileMode: config.profileMode,
              profileDirectory: profile.profileDirectory,
              selectedProfilePath: profile.selectedProfilePath,
            },
            tabInventory: selected.inventory,
            sessionResume: selected.sessionResume,
          },
          normalizedUrl(selected.page.url()),
          title,
          selected.matchedBy,
          selected.selectedEntry?.ownerToken
            ? { ownership: 'plugin_owned', ownerToken: selected.selectedEntry.ownerToken }
            : undefined,
        );
        return {
          attempts,
          handle: {
            page: selected.page,
            diagnostics,
            connection,
            close: async () => {
              if (browser.disconnect) await Promise.resolve(browser.disconnect()).catch(() => undefined);
              else if (browser.close) await browser.close().catch(() => undefined);
            },
          },
        };
      } catch (error) {
        if (browser.disconnect) await Promise.resolve(browser.disconnect()).catch(() => undefined);
        else if (browser.close) await browser.close().catch(() => undefined);
        throw error;
      }
    } catch (error) {
      attempt.error = error instanceof Error ? error.message : String(error);
      attempts.push(attempt);
    }
  }
  return { attempts };
}

async function openBrowser(
  deps: BrowserConnectionLifecycleDeps,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
): Promise<BrowserOpenHandle> {
  const { getRuntimeHooks } = deps;
  const computerNativeOnly = args.__forge_computer_native_only === true;
  const requestedMode = computerNativeOnly ? 'attach_preferred' : (config.browserMode ?? 'attach_preferred');
  if (computerNativeOnly) {
    // Computer operates existing desktop/browser resources. Playwright CDP and
    // managed profiles remain exclusive to explicitly selected Browser scripts.
    if (target.existingSession?.browser?.provider && target.existingSession.browser.provider !== 'macos-apple-events') {
      throw new AssistantPluginError(
        'PLUGIN_COMPUTER_BROWSER_PROVIDER_MISMATCH',
        'This saved session belongs to an independent scripted Browser provider; Computer cannot silently adopt or replace it.',
        {
          retryable: false,
          details: { sessionId: target.sessionId, provider: target.existingSession.browser.provider },
        },
      );
    }
    const native = await openNativeAttachedContext(
      deps,
      repoRoot,
      {
        ...config,
        browserMode: 'attach_preferred',
        nativeAttachMode: 'auto',
        cdpAttachFallback: 'fail_closed',
      },
      target,
      args,
    );
    if (native.handle) return native.handle;
    throw new AssistantPluginError(
      'PLUGIN_COMPUTER_NATIVE_BROWSER_UNAVAILABLE',
      'No attachable existing Chrome or Vivaldi browser is available. Computer will not start a Playwright profile.',
      { retryable: true, details: { nativeAttempts: native.attempts } },
    );
  }
  if (requestedMode === 'attach_preferred') {
    const savedProvider = target.existingSession?.browser?.provider;
    if (savedProvider === 'playwright-persistent-context') {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_SESSION_STATE_LOST',
        'A managed session cannot be silently adopted by an attach provider. Select managed_persistent explicitly.',
        { retryable: false, details: { sessionId: target.sessionId, provider: savedProvider } },
      );
    }
    const endpoints = cdpEndpoints(config);
    const route =
      savedProvider === 'macos-apple-events'
        ? 'native'
        : savedProvider === 'playwright-cdp' || endpoints.length > 0
          ? 'cdp'
          : 'native';
    if (route === 'cdp') {
      if (endpoints.length !== 1) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_PROVIDER_CARDINALITY_INVALID',
          'CDP attach requires exactly one configured endpoint.',
          { retryable: false },
        );
      }
      if (!getRuntimeHooks().moduleAvailable('playwright', repoRoot)) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_DEPENDENCY_UNAVAILABLE',
          'Selected CDP provider requires Playwright; no other provider will be attempted.',
          { retryable: false },
        );
      }
      const attached = await openAttachedContext(
        deps,
        getRuntimeHooks().loadPlaywright(repoRoot),
        repoRoot,
        config,
        target,
        args,
      );
      if (attached.handle) return attached.handle;
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_ATTACH_UNAVAILABLE',
        'Configured CDP endpoint unavailable. Native and managed providers will not be attempted.',
        { retryable: true, details: { provider: 'playwright-cdp', attempts: attached.attempts } },
      );
    }
    if (config.nativeAttachMode !== 'auto') {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_ATTACH_UNAVAILABLE',
        'Native attach is not configured. Choose an explicit Browser mode or one CDP endpoint.',
        { retryable: false },
      );
    }
    const native = await openNativeAttachedContext(deps, repoRoot, config, target, args);
    if (native.handle) return native.handle;
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_ATTACH_UNAVAILABLE',
      'Configured native browser target unavailable. No alternate provider will be attempted.',
      { retryable: true, details: { provider: 'macos-apple-events', attempts: native.attempts } },
    );
  }
  if (!getRuntimeHooks().moduleAvailable('playwright', repoRoot)) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_DEPENDENCY_UNAVAILABLE',
      'Managed browser mode requires Playwright.',
      { retryable: false },
    );
  }
  return openManagedContext(
    deps,
    getRuntimeHooks().loadPlaywright(repoRoot),
    repoRoot,
    config,
    target,
    args,
    requestedMode,
    requestedMode,
  );
}
export async function withPage<T>(
  deps: BrowserConnectionLifecycleDeps,
  actionId: string,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
  run: (page: PageLike, diagnostics: PageDiagnostics, connection: BrowserConnectionSummary) => Promise<T>,
  options: { persistSession?: boolean; requireExistingResource?: boolean; pruneStaleSessionMetadata?: boolean } = {},
): Promise<T> {
  const { readPageIdentity, sessionFromPage } = deps;
  const retries = Math.min(Math.max(positiveNumber(args.retries, 1), 1), 3);
  const requireExistingResource = options.requireExistingResource ?? Boolean(target.existingSession);
  const postDispatchReplaySafe = canReplayBrowserActionAfterDispatch(actionId, requireExistingResource);
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    let handle: BrowserOpenHandle | undefined;
    // A provider/readiness failure before openBrowser returns a handle has not
    // crossed the action dispatch boundary. Native open-page creation is itself
    // transactional: its bridge either returns an exact created-tab receipt or
    // cleans up the created tab before propagating failure. Mark dispatch only
    // after a usable handle exists; subsequent goto/click/fill failures retain
    // outcome-unknown fencing for non-replay-safe actions.
    let actionDispatched = false;
    try {
      if (target.existingSession) assertBrowserSessionAvailable(repoRoot, target.sessionId);
      const browserArgs = requireExistingResource ? { ...args, __forge_require_existing_resource: true } : args;
      handle = await openBrowser(deps, repoRoot, config, target, browserArgs);
      handle.page.beginAction?.();
      actionDispatched = true;
      const result = await run(handle.page, handle.diagnostics, handle.connection);
      if (options.persistSession) {
        // Native read-only DOM extraction already returns the page identity
        // with the data in one verified provider event. Mutations still read
        // fresh identity, and warm pages cannot reuse an earlier action's receipt.
        const identity = await readPageIdentity(handle.page, handle.connection, target.url, postDispatchReplaySafe);
        saveBrowserSession(repoRoot, sessionFromPage(target, identity.url, identity.title, handle.connection));
        if (result && typeof result === 'object' && !Array.isArray(result) && Object.hasOwn(result, 'url')) {
          (result as Record<string, unknown>).url = identity.url;
        }
      }
      return result;
    } catch (error) {
      lastError = error;
      const nativeTab = handle?.connection.provider === 'macos-apple-events' ? handle.connection.tab : undefined;
      if (
        handle?.connection.provider === 'macos-apple-events' &&
        handle.connection.browserProduct &&
        nativeTab?.windowId &&
        nativeTab.tabId &&
        macOsBrowserPageHandleStale(error)
      ) {
        // Do not replay the current action. Evict only so the next independent action must
        // reattach/recover through the existing cold-path identity checks.
        invalidateMacOsBrowserPageHandle(handle.connection.browserProduct, {
          windowId: nativeTab.windowId,
          tabId: nativeTab.tabId,
        });
      }
      if (
        options.pruneStaleSessionMetadata &&
        target.existingSession &&
        error instanceof AssistantPluginError &&
        error.code === 'PLUGIN_BROWSER_SESSION_STATE_LOST'
      ) {
        removeBrowserSession(repoRoot, target.sessionId);
      }
      const message = error instanceof Error ? error.message : String(error);
      const transient =
        error instanceof AssistantPluginError
          ? error.retryable
          : /timeout|timed out|net::|ERR_|Navigation failed|Target closed|Protocol error/i.test(message);
      if (!transient) throw error;
      // The provider can prove that a transient operation failed before taking effect.
      // Preserve that typed outcome so the caller can safely retry after backoff; only
      // failures with an unknown external effect must be fenced as non-replayable.
      if (error instanceof AssistantPluginError && error.effectOutcome === 'failed') throw error;
      if (actionDispatched && !postDispatchReplaySafe) {
        const causeDetails =
          error instanceof AssistantPluginError
            ? {
                causeCode: error.code,
                causeRetryable: error.retryable,
                causeEffectOutcome: error.effectOutcome ?? null,
                ...(error.details ? { causeDetails: error.details } : {}),
              }
            : { causeName: error instanceof Error ? error.name : 'UnknownError' };
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
          `Browser action ${actionId} reported a transient failure after dispatch. Forge refused automatic replay because the external mutation outcome is unknown; verify current browser state before retrying.`,
          {
            retryable: false,
            effectOutcome: 'outcome_unknown',
            details: { actionId, requestedRetries: retries, ...causeDetails },
          },
        );
      }
      if (attempt >= retries) throw error;
    } finally {
      if (handle) await handle.close();
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
