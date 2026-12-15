import { mkdirSync } from 'fs';
import { AssistantPluginError } from '../errors';
import {
  DEFAULT_BROWSER_SESSION_LIST_LIMIT,
  MAX_BROWSER_SESSION_LIST_LIMIT,
} from '../../../../packages/plugin-runtime/browser/session-authority';
import { currentRuntimeBrowserSessionExecutionContext } from '../../root/browser-session-composition';
import type { MacOsBrowserProduct } from '../browser-macos-bridge';
import { collectNativeBrowserWindowInventory } from '../browser-native-window-inventory';
import {
  assertBrowserSessionAvailable,
  resolveBrowserHandoffHostPath,
  cancelBrowserHandoff,
  getBrowserHandoff,
  isRuntimeManagedBrowserHandoff,
  resolveRuntimeManagedBrowserHandoff,
  resumeBrowserHandoffAndWait,
  startBrowserHandoff,
  startRuntimeManagedBrowserHandoff,
} from '../browser-handoff';
import { findBrowserSession, removeBrowserSession, saveBrowserSession } from '../browser-session-store';
import { closeTrackedNativeOwnedSession, nativeOwnedAliasSessionIds } from '../browser-native-session-service';
import type { BrowserMode } from '../../../../packages/protocols/browser/index';
import {
  DEFAULT_CDP_DISCOVERY_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_NATIVE_BROWSER_CANDIDATES,
  MAX_CDP_DISCOVERY_TIMEOUT_MS,
  parseBrowserChannelInput,
  parseBrowserModeInput,
  parseCdpAttachFallbackInput,
  parseNativeAttachModeInput,
  parseNativeBrowserCandidatesInput,
  parseProfileModeInput,
  positiveNumber,
  requiredString,
  resolveConfiguredPath,
  stringList,
  stringValue,
} from '../browser-config-policy';
import {
  cdpExtensionList,
  cdpInstallExtension,
  customVivaldiExtensionInstall,
  extensionTargets,
  installExtensionThroughCustomVivaldiCdpPort,
  managedCdpInstallExtension,
  projectManagedNativeMessagingHost,
  unpackedExtensionPath,
  waitForManagedExtension,
} from '../browser-extensions';
import type { BrowserActionContext } from './types';

export async function handleSessionAndHandoffAction(
  ctx: BrowserActionContext,
): Promise<Record<string, unknown> | undefined> {
  const { input, current } = ctx;
  const {
    browserLevelCdp,
    closeAttachedCdpSessionPage,
    closeBrowserLevelCdp,
    closeManagedContextsForRepo,
    closeManagedSessionPage,
    evictManagedContext,
    health,
    inspectSavedSessions,
    listSavedSessions,
    managedBrowserContexts,
    managedContextKey,
    managedContextState,
    managedExtensionPaths,
    nativeBrowserTabTargetId,
    resolveActionTarget,
    runtimeHooks,
    runtimeManagedPageForSession,
    saveConfig,
    selectedProfile,
    waitForCdpEndpoint,
  } = ctx.deps;
  switch (input.actionId) {
    case 'configure': {
      const args = input.args;
      const nextBrowserMode = parseBrowserModeInput(args.browser_mode) ?? current.browserMode;
      const nextProfileMode = parseProfileModeInput(args.profile_mode) ?? current.profileMode;
      if (stringValue(args.profile_dir) && args.profile_mode === undefined && current.profileMode !== 'custom') {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'profile_mode must be set to custom before profile_dir can be used.',
          { retryable: false },
        );
      }
      const nextProfileDir =
        args.clear_profile_dir === true ? undefined : (stringValue(args.profile_dir) ?? current.profileDir);
      const nextProfileDirectory =
        args.clear_profile_directory === true
          ? undefined
          : (stringValue(args.profile_directory) ?? current.profileDirectory);
      const nextBrowserChannel =
        args.clear_browser_channel === true
          ? undefined
          : (parseBrowserChannelInput(args.browser_channel) ?? current.browserChannel);
      const nextExecutablePath =
        args.clear_browser_executable_path === true
          ? undefined
          : (stringValue(args.browser_executable_path) ?? current.executablePath);
      const nextCdpEndpoint =
        args.clear_cdp_endpoint === true ? undefined : (stringValue(args.cdp_endpoint) ?? current.cdpEndpoint);
      const nextCdpEndpointCandidates =
        args.clear_cdp_endpoint_candidates === true
          ? undefined
          : (stringList(args.cdp_endpoint_candidates) ?? current.cdpEndpointCandidates);
      const nextCdpAttachFallback = parseCdpAttachFallbackInput(args.cdp_attach_fallback) ?? current.cdpAttachFallback;
      const nextNativeAttachMode = parseNativeAttachModeInput(args.native_attach_mode) ?? current.nativeAttachMode;
      const nextNativeBrowserCandidates =
        parseNativeBrowserCandidatesInput(args.native_browser_candidates) ?? current.nativeBrowserCandidates;
      const config = saveConfig(input, {
        enabled: typeof args.enabled === 'boolean' ? args.enabled : current.enabled,
        browserMode: nextBrowserMode,
        profileMode: nextProfileMode,
        profileDir: nextProfileMode === 'repo_local' ? undefined : nextProfileDir,
        profileDirectory: nextProfileMode === 'repo_local' ? undefined : nextProfileDirectory,
        browserChannel: nextBrowserChannel ?? (nextExecutablePath ? undefined : 'chromium'),
        executablePath: nextExecutablePath,
        cdpEndpoint: nextCdpEndpoint,
        cdpEndpointCandidates: nextCdpEndpointCandidates,
        cdpDiscoveryTimeoutMs:
          typeof args.cdp_discovery_timeout_ms === 'number'
            ? Math.min(
                positiveNumber(args.cdp_discovery_timeout_ms, DEFAULT_CDP_DISCOVERY_TIMEOUT_MS),
                MAX_CDP_DISCOVERY_TIMEOUT_MS,
              )
            : current.cdpDiscoveryTimeoutMs,
        cdpAttachFallback: nextCdpAttachFallback,
        nativeAttachMode: nextNativeAttachMode,
        nativeBrowserCandidates: nextNativeBrowserCandidates,
        defaultTimeoutMs:
          typeof args.default_timeout_ms === 'number'
            ? positiveNumber(args.default_timeout_ms, DEFAULT_TIMEOUT_MS)
            : current.defaultTimeoutMs,
      });
      await closeManagedContextsForRepo(input.repoRoot);
      return { config, health: health(config, input.repoRoot) };
    }
    case 'list_unpacked_extensions': {
      if (current.browserMode === 'attach_preferred') {
        const cdp = await cdpExtensionList(input.repoRoot, current, {
          browserLevelCdp,
          closeBrowserLevelCdp,
        });
        if (cdp) return { ...cdp, verified: true };
        if (current.cdpAttachFallback !== 'managed_persistent') {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
            'Unpacked-extension control requires a configured browser-level CDP endpoint; refusing to restart or mutate the user-owned native browser.',
            { retryable: true },
          );
        }
      }
      if (current.browserMode !== 'managed_persistent' && current.cdpAttachFallback !== 'managed_persistent') {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
          'Selected Browser mode does not provide unpacked-extension control.',
          { retryable: false },
        );
      }
      const profile = selectedProfile(current, input.repoRoot, 'managed_persistent');
      const pending = managedBrowserContexts.get(managedContextKey(profile));
      if (!pending) return { provider: 'playwright-persistent-context', extensions: [], verified: true };
      const state = await pending;
      const urls = extensionTargets(state.context);
      const extensions = [...(managedExtensionPaths.get(managedContextKey(profile)) ?? [])].map((path) => {
        const { expectedId } = unpackedExtensionPath({ ...input, args: { ...input.args, extension_path: path } });
        const enabled = Boolean(expectedId && urls.some((url) => url.startsWith(`chrome-extension://${expectedId}/`)));
        return { id: expectedId, path, enabled };
      });
      return { provider: 'playwright-persistent-context', extensions, verified: true };
    }
    case 'install_unpacked_extension': {
      const extension = unpackedExtensionPath(input);
      if (current.browserMode === 'attach_preferred') {
        const cdp = await cdpInstallExtension(input, current, extension.path, extension.expectedId, {
          browserLevelCdp,
          closeBrowserLevelCdp,
        });
        if (cdp) return cdp;
        if (current.cdpAttachFallback !== 'managed_persistent') {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
            'Unpacked-extension install requires a configured browser-level CDP endpoint; refusing to restart or mutate the user-owned native browser.',
            { retryable: true },
          );
        }
      }
      if (
        (current.browserMode !== 'managed_persistent' && current.cdpAttachFallback !== 'managed_persistent') ||
        !extension.expectedId
      ) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
          extension.expectedId
            ? 'Selected Browser mode does not provide managed unpacked-extension control.'
            : 'Managed unpacked-extension verification requires a stable manifest key.',
          { retryable: false },
        );
      }
      const profile = selectedProfile(current, input.repoRoot, 'managed_persistent');
      const nativeHostChanged = projectManagedNativeMessagingHost(profile.profileDir, extension.nativeHost);
      if (customVivaldiExtensionInstall(current, input.repoRoot)) {
        return await installExtensionThroughCustomVivaldiCdpPort(
          input,
          current,
          profile,
          extension.path,
          extension.expectedId,
          {
            listProcesses: runtimeHooks.listProcesses,
            signalProcess: runtimeHooks.signalProcess,
            allocateLoopbackPort: runtimeHooks.allocateLoopbackPort,
            launchProcess: runtimeHooks.launchProcess,
            connectBrowserCdp: runtimeHooks.connectBrowserCdp,
            waitForCdpEndpoint,
          },
        );
      }
      if (!runtimeHooks.moduleAvailable('playwright', input.repoRoot)) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_DEPENDENCY_UNAVAILABLE',
          'Managed unpacked-extension install requires Playwright.',
          { retryable: false },
        );
      }
      const runtime = runtimeHooks.loadPlaywright(input.repoRoot);
      const key = managedContextKey(profile);
      const paths = managedExtensionPaths.get(key) ?? new Set<string>();
      const changed = !paths.has(extension.path);
      paths.add(extension.path);
      managedExtensionPaths.set(key, paths);
      if (changed || nativeHostChanged) await evictManagedContext(key);
      const state = await managedContextState(runtime, input.repoRoot, current, profile);
      const prefix = `chrome-extension://${extension.expectedId}/`;
      let runtimeTarget = extensionTargets(state.context).find((candidate) => candidate.startsWith(prefix));
      const verifiedExtension = await managedCdpInstallExtension(
        input,
        state.context,
        extension.path,
        extension.expectedId,
        Boolean(runtimeTarget),
      );
      if (!runtimeTarget) {
        runtimeTarget = await waitForManagedExtension(
          state.context,
          extension.expectedId,
          positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
        );
      }
      return {
        provider: 'playwright-persistent-context',
        extension: { ...verifiedExtension, runtimeTarget },
        verified: true,
      };
    }
    case 'list_sessions': {
      // Listing is a metadata read. A full native Apple Events inventory can
      // take several seconds for a populated browser; callers that need fresh
      // liveness must explicitly use reconcile_sessions instead.
      const saved = listSavedSessions(input.repoRoot);
      const requestedLimit = Math.max(
        1,
        Math.min(
          Math.trunc(positiveNumber(input.args.limit, DEFAULT_BROWSER_SESSION_LIST_LIMIT)),
          MAX_BROWSER_SESSION_LIST_LIMIT,
        ),
      );
      let offset = 0;
      const cursor = stringValue(input.args.cursor);
      if (cursor) {
        try {
          const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { offset?: unknown };
          if (!Number.isInteger(parsed.offset) || Number(parsed.offset) < 0) throw new Error('invalid offset');
          offset = Number(parsed.offset);
        } catch {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_SESSION_CURSOR_INVALID',
            'Browser session cursor is invalid or expired.',
            { retryable: false },
          );
        }
      }
      const visibleSessions =
        input.pluginId === 'computer'
          ? saved.filter((session) => session.browser?.provider === 'macos-apple-events')
          : saved;
      const page = visibleSessions.slice(offset, offset + requestedLimit);
      const nextOffset = offset + page.length;
      return {
        provider: input.pluginId === 'computer' ? 'macos-apple-events' : 'playwright',
        sessionCountSemantics: currentRuntimeBrowserSessionExecutionContext()
          ? 'controller_authority'
          : 'saved_metadata',
        scannedSessionCount: saved.length,
        savedSessionCount: visibleSessions.length,
        liveManagedSessionCount: 0,
        liveNativeSessionCount: 0,
        unverifiedSessionCount: visibleSessions.length,
        deadManagedSessionCount: 0,
        deadNativeSessionCount: 0,
        limit: requestedLimit,
        totalCount: visibleSessions.length,
        ...(nextOffset < visibleSessions.length
          ? { nextCursor: Buffer.from(JSON.stringify({ offset: nextOffset }), 'utf8').toString('base64url') }
          : {}),
        sessions: page.map((session) => ({
          sessionId: session.sessionId,
          url: session.url,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          browser: session.browser,
          liveness: 'unverified' as const,
          livenessEvidence: 'liveness_not_checked' as const,
        })),
      };
    }
    case 'list_native_tabs': {
      const nativeProduct = stringValue(input.args.native_browser_product);
      const normalizedNativeProduct: MacOsBrowserProduct | undefined =
        nativeProduct === 'chrome' || nativeProduct === 'vivaldi' ? nativeProduct : undefined;
      if (nativeProduct && !normalizedNativeProduct) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'native_browser_product must be chrome or vivaldi.',
          { retryable: false },
        );
      }
      const configuredCandidates = (
        current.nativeBrowserCandidates ?? [...DEFAULT_USER_NATIVE_BROWSER_CANDIDATES]
      ).filter((candidate): candidate is MacOsBrowserProduct => candidate === 'chrome' || candidate === 'vivaldi');
      const products: MacOsBrowserProduct[] = normalizedNativeProduct
        ? [normalizedNativeProduct]
        : configuredCandidates;
      const timeout = positiveNumber(
        input.args.timeout_ms,
        Math.min(current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS, 15_000),
      );
      const { summary } = await collectNativeBrowserWindowInventory(products, timeout, {
        filter: {
          ...(stringValue(input.args.url_contains) ? { urlContains: stringValue(input.args.url_contains) } : {}),
          ...(stringValue(input.args.title_contains) ? { titleContains: stringValue(input.args.title_contains) } : {}),
          ...(stringValue(input.args.host) ? { host: stringValue(input.args.host) } : {}),
          ...(input.args.active_only === true ? { activeOnly: true } : {}),
        },
      });
      return {
        provider: 'macos-apple-events',
        ...summary,
      };
    }
    case 'reconcile_sessions': {
      assertBrowserSessionAvailable(input.repoRoot);
      const inventory = await inspectSavedSessions(input.repoRoot, current, {
        pruneDead: true,
        nativeOnly: input.pluginId === 'computer',
      });
      return {
        reconciled: true,
        sessionCountSemantics: 'saved_metadata',
        scannedSessionCount: inventory.scannedSessionCount,
        savedSessionCount: inventory.savedSessionCount,
        liveManagedSessionCount: inventory.liveManagedSessionCount,
        liveNativeSessionCount: inventory.liveNativeSessionCount,
        unverifiedSessionCount: inventory.unverifiedSessionCount,
        deadManagedSessionCount: inventory.deadManagedSessionCount,
        deadNativeSessionCount: inventory.deadNativeSessionCount,
        closedInvalidNativeSessionCount: inventory.closedInvalidNativeSessionCount,
        failedNativeCleanupCount: inventory.failedNativeCleanupCount,
        prunedSessionCount: inventory.prunedSessionCount,
        prunedSessionIds: inventory.sessions.filter((item) => item.pruned).map((item) => item.session.sessionId),
      };
    }
    case 'close_session':
    case 'close_page': {
      const sessionId = requiredString(input.args.session_id, 'session_id');
      assertBrowserSessionAvailable(input.repoRoot, sessionId);
      const session = findBrowserSession(input.repoRoot, sessionId);
      const tab = session?.browser?.tab;
      const attachedClosed = session ? await closeAttachedCdpSessionPage(input.repoRoot, current, session) : false;
      const managedClosed = session ? await closeManagedSessionPage(input.repoRoot, current, session) : false;
      const nativeClose = session
        ? await closeTrackedNativeOwnedSession(session, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS)
        : { resourceClosed: false, resourceAlreadyMissing: false };
      const closedSessionIds = session ? nativeOwnedAliasSessionIds(input.repoRoot, session) : [sessionId];
      for (const closedSessionId of closedSessionIds) removeBrowserSession(input.repoRoot, closedSessionId);
      return {
        closed: true,
        sessionId,
        resourceClosed: attachedClosed || managedClosed || nativeClose.resourceClosed,
        ...(closedSessionIds.length > 1 ? { closedSessionIds } : {}),
        ...(nativeClose.resourceAlreadyMissing ? { resourceAlreadyMissing: true } : {}),
        ...(tab?.ownership === 'user_owned' ? { preservedUserOwnedTab: true } : {}),
      };
    }
    case 'clear_session': {
      assertBrowserSessionAvailable(input.repoRoot);
      const sessions = listSavedSessions(input.repoRoot);
      await closeManagedContextsForRepo(input.repoRoot, { strict: true });
      const failedSessionIds: string[] = [];
      const cleanupErrors: Array<{ sessionId: string; error: string }> = [];
      let removedCount = 0;
      let resourceClosedCount = 0;
      let resourceAlreadyMissingCount = 0;
      for (const session of sessions) {
        try {
          const nativeClose = await closeTrackedNativeOwnedSession(
            session,
            current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
          );
          if (nativeClose.resourceClosed) resourceClosedCount += 1;
          if (nativeClose.resourceAlreadyMissing) resourceAlreadyMissingCount += 1;
          removeBrowserSession(input.repoRoot, session.sessionId);
          removedCount += 1;
        } catch (error) {
          failedSessionIds.push(session.sessionId);
          cleanupErrors.push({
            sessionId: session.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return {
        cleared: failedSessionIds.length === 0,
        count: removedCount,
        requestedCount: sessions.length,
        resourceClosedCount,
        resourceAlreadyMissingCount,
        failedSessionIds,
        cleanupErrors,
      };
    }
    case 'request_human_handoff': {
      // A stale manifest must not reach the login boundary and then discover
      // that this immutable release cannot launch its one handoff host.
      resolveBrowserHandoffHostPath();
      const target = resolveActionTarget(input.repoRoot, input.args);
      const managedSession = target.existingSession;
      if (
        input.pluginId === 'computer' &&
        managedSession?.browser?.provider &&
        managedSession.browser.provider !== 'macos-apple-events'
      ) {
        throw new AssistantPluginError(
          'PLUGIN_COMPUTER_BROWSER_PROVIDER_MISMATCH',
          'Computer handoff requires a native browser tab, not a scripted Browser session.',
          { retryable: false },
        );
      }
      const managedTarget =
        input.pluginId === 'computer'
          ? undefined
          : managedSession
            ? await runtimeManagedPageForSession(input.repoRoot, current, managedSession)
            : undefined;
      if (managedSession && managedTarget) {
        const result = {
          url: managedTarget.page.url(),
          title: await managedTarget.page.title().catch(() => managedSession.title),
        };
        const handoff = startRuntimeManagedBrowserHandoff(
          {
            repoRoot: input.repoRoot,
            repoId: input.repoId,
            requestId: input.requestId,
            jobId: input.jobId,
            sessionId: target.sessionId,
            url: target.url,
            targetId: managedTarget.profile.selectedProfilePath,
            profileDir: managedTarget.profile.profileDir,
            profileDirectory: managedTarget.profile.profileDirectory,
            browserChannel: current.browserChannel,
            executablePath: current.executablePath
              ? resolveConfiguredPath(input.repoRoot, current.executablePath)
              : undefined,
            defaultTimeoutMs: current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
            reason: stringValue(input.args.reason) ?? 'manual_review',
            instructions: stringValue(input.args.instructions),
            timeoutMs: typeof input.args.handoff_timeout_ms === 'number' ? input.args.handoff_timeout_ms : undefined,
          },
          result,
        );
        try {
          if (managedTarget.page.bringToFront) await managedTarget.page.bringToFront();
        } catch (error) {
          resolveRuntimeManagedBrowserHandoff(input.repoRoot, handoff.interactionId, 'cancel', result);
          throw error;
        }
        return {
          provider: 'playwright-runtime-managed-handoff',
          handoff,
          session: managedSession,
          nextAction:
            'Complete the manual step, then call resolve_handoff with resolution=resume. Its response contains the updated handoff state; call get_handoff_status only when a later decision needs an observation, not as periodic polling.',
        };
      }
      const nativeSession = target.existingSession;
      const nativeTab = nativeSession?.browser?.tab;
      const nativeBrowser =
        nativeSession?.browser?.provider === 'macos-apple-events' &&
        nativeSession.browser.browserProduct &&
        (nativeTab?.ownership === 'plugin_owned' || nativeTab?.ownership === 'user_owned') &&
        typeof nativeTab.windowId === 'string' &&
        typeof nativeTab.tabId === 'string'
          ? {
              product: nativeSession.browser.browserProduct,
              ref: { windowId: nativeTab.windowId, tabId: nativeTab.tabId },
            }
          : undefined;
      if (input.pluginId === 'computer' && !nativeBrowser) {
        throw new AssistantPluginError(
          'PLUGIN_COMPUTER_NATIVE_BROWSER_HANDOFF_UNAVAILABLE',
          'Computer handoff requires an existing bound native tab; it will not open a Playwright profile.',
          { retryable: false },
        );
      }
      const handoffMode: BrowserMode = current.browserMode === 'isolated' ? 'isolated' : 'managed_persistent';
      const profile = nativeBrowser
        ? undefined
        : selectedProfile(current, input.repoRoot, handoffMode, target.sessionId);
      if (profile) mkdirSync(profile.profileDir, { recursive: true });
      const targetId = nativeBrowser
        ? nativeBrowserTabTargetId(nativeBrowser.product, nativeBrowser.ref)
        : profile!.selectedProfilePath;
      const handoff = await startBrowserHandoff({
        repoRoot: input.repoRoot,
        repoId: input.repoId,
        requestId: input.requestId,
        jobId: input.jobId,
        sessionId: target.sessionId,
        url: target.url,
        targetId,
        profileDir: profile?.profileDir,
        profileDirectory: profile?.profileDirectory,
        browserChannel: current.browserChannel,
        executablePath: current.executablePath
          ? resolveConfiguredPath(input.repoRoot, current.executablePath)
          : undefined,
        defaultTimeoutMs: current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
        nativeBrowser,
        reason: stringValue(input.args.reason) ?? 'manual_review',
        instructions: stringValue(input.args.instructions),
        timeoutMs: typeof input.args.handoff_timeout_ms === 'number' ? input.args.handoff_timeout_ms : undefined,
      });
      return {
        provider: nativeBrowser ? 'macos-apple-events-handoff-host' : 'playwright-handoff-host',
        handoff,
        session: target.existingSession,
        nextAction:
          'Complete the manual step, then call resolve_handoff with resolution=resume. Its response contains the updated handoff state; call get_handoff_status only when a later decision needs an observation, not as periodic polling.',
      };
    }
    case 'get_handoff_status': {
      const interactionId = requiredString(input.args.interaction_id, 'interaction_id');
      const handoff = getBrowserHandoff(input.repoRoot, interactionId);
      if (input.pluginId === 'computer' && !handoff.targetId.startsWith('macos-apple-events:')) {
        throw new AssistantPluginError(
          'PLUGIN_COMPUTER_BROWSER_PROVIDER_MISMATCH',
          'Computer can only inspect native browser handoffs; standalone scripted handoffs are independent.',
          { retryable: false },
        );
      }
      if (handoff.status === 'completed' && handoff.result?.url) {
        const session = findBrowserSession(input.repoRoot, handoff.sessionId);
        if (session && (session.url !== handoff.result.url || session.title !== handoff.result.title)) {
          saveBrowserSession(input.repoRoot, {
            ...session,
            url: handoff.result.url,
            title: handoff.result.title,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      return {
        provider: isRuntimeManagedBrowserHandoff(handoff)
          ? 'playwright-runtime-managed-handoff'
          : handoff.targetId.startsWith('macos-apple-events:')
            ? 'macos-apple-events-handoff-host'
            : 'playwright-handoff-host',
        handoff,
      };
    }
    case 'resolve_handoff': {
      const interactionId = requiredString(input.args.interaction_id, 'interaction_id');
      const resolution = requiredString(input.args.resolution, 'resolution');
      if (resolution !== 'resume' && resolution !== 'cancel') {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'resolution must be resume or cancel', {
          retryable: false,
        });
      }
      const currentHandoff = getBrowserHandoff(input.repoRoot, interactionId);
      if (input.pluginId === 'computer' && !currentHandoff.targetId.startsWith('macos-apple-events:')) {
        throw new AssistantPluginError(
          'PLUGIN_COMPUTER_BROWSER_PROVIDER_MISMATCH',
          'Computer can resolve only native browser handoffs; scripted Browser handoffs remain independent.',
          { retryable: false },
        );
      }
      if (isRuntimeManagedBrowserHandoff(currentHandoff)) {
        const session = findBrowserSession(input.repoRoot, currentHandoff.sessionId);
        const managedTarget = session
          ? await runtimeManagedPageForSession(input.repoRoot, current, session)
          : undefined;
        const result = managedTarget
          ? { url: managedTarget.page.url(), title: await managedTarget.page.title().catch(() => session?.title) }
          : currentHandoff.result;
        if (resolution === 'resume' && session && result?.url) {
          saveBrowserSession(input.repoRoot, {
            ...session,
            url: result.url,
            title: result.title,
            updatedAt: new Date().toISOString(),
          });
        }
        const handoff = resolveRuntimeManagedBrowserHandoff(input.repoRoot, interactionId, resolution, result);
        return {
          provider: 'playwright-runtime-managed-handoff',
          resolutionRequested: resolution,
          handoff,
        };
      }
      const handoff =
        resolution === 'resume'
          ? await resumeBrowserHandoffAndWait(input.repoRoot, interactionId, input.requestId)
          : cancelBrowserHandoff(input.repoRoot, interactionId, input.requestId);
      if (resolution === 'resume' && handoff.status === 'completed' && handoff.result?.url) {
        const session = findBrowserSession(input.repoRoot, handoff.sessionId);
        if (session) {
          saveBrowserSession(input.repoRoot, {
            ...session,
            url: handoff.result.url,
            title: handoff.result.title,
            updatedAt: new Date().toISOString(),
          });
        }
      }
      return {
        provider: handoff.targetId.startsWith('macos-apple-events:')
          ? 'macos-apple-events-handoff-host'
          : 'playwright-handoff-host',
        resolutionRequested: resolution,
        handoff,
      };
    }
    default:
      return undefined;
  }
}
