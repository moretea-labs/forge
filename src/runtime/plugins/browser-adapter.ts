import { connectNativeBrowserCdp, type BrowserCdpSessionLike } from './browser-cdp-session';
import { createHash, randomUUID } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { createRequire } from 'module';
import { createServer as createNetServer } from 'net';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import type {
  AssistantPluginActionExecutionInput,
  AssistantPluginAuthorizationContext,
  AssistantPluginBuildContext,
  AssistantPluginHealth,
  AssistantPluginManifest,
} from './types';
import { AssistantPluginError, toAssistantPluginError } from './errors';
import { assertCredentialUseAuthorized } from '../safe-tooling/managed-credential-authorization';
import {
  assertForgeLocalVaultUnlocked,
  fillForgeVaultPasswordInComputer,
  ForgeLocalVaultBridgeError,
} from '../safe-tooling/forge-local-vault-computer';
import { inspectSavedPasswordTarget } from './browser-password-target-policy';
import { buildBrowserAuthHints, isSameSiteHttpsAuthRedirect } from './browser-auth-discovery';
import { listCanonicalGrants } from '../../../packages/kernel/identity/api/index';
import { resolveRepoPreferredControllerHome } from '../../effects/controller-home';
import {
  readControllerPluginConfig,
  writeControllerPluginConfig,
  type PluginConfigAdapterContext,
} from './config-store';
import { browserActions, browserCapabilities, browserPermissions } from './browser-manifest-surface';
import { executeBrowserActionThroughNode, shouldUseBrowserNodeBridge } from './browser-node-bridge';
import { probeClientBrowserHost, readClientBrowserPreference } from './browser-client-webview-client';
import {
  CLIENT_WEBVIEW_CAPABILITIES,
  executeClientWebViewAction,
  supportsClientWebViewAction,
} from './browser-client-webview-provider';
import { MAX_BROWSER_CDP_ENDPOINT_CANDIDATES } from '../../../packages/plugin-runtime/browser/runtime-contract';
import {
  ALL_BROWSER_PROVIDER_CAPABILITIES,
  browserActionCanReplayAfterDispatch as canReplayBrowserActionAfterDispatch,
  browserExplicitPostActionWaitMs,
  browserNativeForegroundVerificationWaitMs,
  executeBrowserRuntimeAction,
  invalidateBrowserRuntime,
} from './browser-runtime';
import { activateRuntimeComputerBrowserApplication } from '../root/computer-composition';
import { resolveWorkspaceTargetPath, WorkspaceTargetGrantError } from '../workspace-targets';
import { pluginCapabilityAuthorizationOwnerScope } from './capability-authorization-grants';
import {
  DEFAULT_BROWSER_SESSION_LIST_LIMIT,
  MAX_BROWSER_SESSION_LIST_LIMIT,
} from '../../../packages/plugin-runtime/browser/session-authority';
import {
  currentRuntimeBrowserSessionExecutionContext,
  withRuntimeBrowserSessionExecutionContext,
} from '../root/browser-session-composition';
import {
  activateMacOsBrowserOwnedTab,
  closeMacOsBrowserOwnedTab,
  createMacOsBrowserOwnedPage,
  createMacOsBrowserOwnedPageForProduct,
  reattachMacOsBrowserOwnedPage,
  discoverMacOsBrowserAttachment,
  invalidateMacOsBrowserPageHandle,
  invalidateMacOsBrowserPageHandles,
  macOsBrowserPageHandleStale,
  getMacOsBrowserAttachObservation,
  listMacOsBrowserTabs,
  readMacOsBrowserOwnedTabMetadata,
  macOsActiveBrowserAttachSupported,
  macOsBrowserJavaScriptAutomationDisabled,
  assertMacOsBrowserApplicationRunning,
  type MacOsBrowserAttachAttempt,
  type MacOsBrowserCreateTabEvidence,
  type MacOsBrowserProduct,
  type MacOsBrowserTabRef,
} from './browser-macos-bridge';
import {
  collectNativeBrowserWindowInventory,
  matchNativeBrowserTabAcrossWindows,
  type NativeBrowserTabMatchReason,
} from './browser-native-window-inventory';
import {
  assertBrowserProfileAvailable,
  assertBrowserSessionAvailable,
  browserHandoffHostAvailable,
  resolveBrowserHandoffHostPath,
  cancelBrowserHandoff,
  getBrowserHandoff,
  isRuntimeManagedBrowserHandoff,
  listBrowserHandoffs,
  resolveRuntimeManagedBrowserHandoff,
  resumeBrowserHandoffAndWait,
  startBrowserHandoff,
  startRuntimeManagedBrowserHandoff,
} from './browser-handoff';
import {
  BROWSER_OWNER_PREFIX,
  browserSessionOwnerToken,
  browserStateDir,
  findBrowserSession,
  listSavedBrowserSessions,
  removeBrowserSession,
  requireBrowserSession,
  saveBrowserSession,
} from './browser-session-store';
import {
  assertNativeOwnedTabCapacity,
  closeTrackedNativeOwnedSession,
  inspectNativeOwnedSessions,
  nativeOwnedAliasSessionIds,
} from './browser-native-session-service';
export { browserActionCanReplayAfterDispatch } from './browser-runtime';
import {
  EXTRACTION_SCRIPTS,
  VIEWPORT_METRICS_SCRIPT,
  browserInteractiveSnapshotScript,
  openShadowSelectorParts,
  scriptText,
  selectorRepairHint,
  selectorUnavailableInTime,
  translateFrameGroundingElements,
  truncateText,
  trustedInputGuardScript,
  verifyStateObservationScript,
} from './browser-dom-scripts';
export { browserInteractiveSnapshotScript } from './browser-dom-scripts';
import type {
  BrowserCdpAttachFallback,
  BrowserConnectionFallback,
  BrowserMode,
  BrowserProfileMode,
  BrowserSessionResumeDiagnostic,
  BrowserSessionState,
  BrowserSessionConnectionState,
  BrowserSessionInventoryItem,
  BrowserTabMatchReason,
  BrowserTabResumeState,
  CdpAttachAttempt,
} from '../../../packages/protocols/browser/index';

import {
  CURRENT_BROWSER_CONFIG_SCHEMA_VERSION,
  DEFAULT_CDP_DISCOVERY_TIMEOUT_MS,
  DEFAULT_MAX_TEXT_CHARS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_BROWSER_CHANNEL,
  DEFAULT_USER_NATIVE_BROWSER_CANDIDATES,
  MAX_CDP_DISCOVERY_TIMEOUT_MS,
  browserCdpAttachFallback,
  browserChannel,
  browserInternalUrlProduct,
  browserMode,
  browserNativeAttachMode,
  browserProductList,
  browserProfileMode,
  cdpEndpointValidationError,
  cdpEndpoints,
  comparableUrl,
  configWarnings,
  defaultProfileDir,
  effectiveBrowserActionConfig,
  explicitNativeAdoptionUrlsMatch,
  isExplicitNativeUserOwnedSession,
  isLoopbackHostname,
  isolatedProfileDir,
  migrateLegacyRepositoryConfig,
  normalizeConfig,
  normalizeLegacyBrowserConfig,
  normalizedExplicitNativeAdoptionUrl,
  normalizedSavedSessionUrl,
  normalizedUrl,
  parseBrowserChannelInput,
  parseBrowserModeInput,
  parseCdpAttachFallbackInput,
  parseNativeAttachModeInput,
  parseNativeBrowserCandidatesInput,
  parseProfileModeInput,
  parsedAbsoluteUrl,
  positiveNumber,
  requiredFiniteNumber,
  requiredString,
  resolveConfiguredPath,
  resolveProfileSelection,
  stringList,
  stringValue,
  unsupportedUrlProtocol,
  validateConfig,
  waitForSelectorState,
  waitUntil,
  type BrowserChannel,
  type BrowserNativeAttachMode,
  type BrowserPluginConfig,
  type BrowserProfileSelection,
  type PersistedBrowserPluginConfig,
  type WaitForSelectorState,
  type WaitUntil,
} from './browser-config-policy';
export { normalizeLegacyBrowserConfig };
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
} from './browser-extensions';
import { handleSessionAndHandoffAction } from './browser-actions/session-and-handoff';
import { handleNavigationAction } from './browser-actions/navigation';
import { handleInspectionAction } from './browser-actions/inspection';
import { handleInteractionAction } from './browser-actions/interaction';
import { handlePasswordAutofillAction } from './browser-actions/password-autofill';
import { handleInputAndFilesAction } from './browser-actions/input-and-files';
import type {
  BrowserActionContext,
  BrowserActionRuntimeDeps,
  BrowserActionScreenshot,
  BrowserActionTarget,
  BrowserConnectionSummary,
  BrowserContextLike,
  BrowserDownloadLike,
  BrowserEvaluationScope,
  BrowserExtensionTargetLike,
  BrowserFrameSelection,
  BrowserLike,
  BrowserOpenHandle,
  BrowserPluginRuntimeHooks,
  BrowserSessionInventory,
  BrowserTabInventoryEntry,
  FrameLike,
  ManagedBrowserContextState,
  PageDiagnostics,
  PageLike,
  PlaywrightRuntime,
  BrowserConnectionLifecycleDeps,
} from './browser-actions/types';
import {
  browserLevelCdp as browserLevelCdpImpl,
  browserProfileRootsForRuntime,
  cdpDiscoveryTimeout,
  closeAttachedCdpSessionPage as closeAttachedCdpSessionPageImpl,
  closeBrowserLevelCdp,
  closeManagedContextsForRepo as closeManagedContextsForRepoImpl,
  closeManagedSessionPage as closeManagedSessionPageImpl,
  evictManagedContext as evictManagedContextImpl,
  inspectSavedSessions as inspectSavedSessionsImpl,
  listSavedSessions,
  managedContextKey,
  managedContextState as managedContextStateImpl,
  reclaimOrphanedIsolatedBrowserProfiles as reclaimOrphanedIsolatedBrowserProfilesImpl,
  runtimeManagedPageForSession as runtimeManagedPageForSessionImpl,
  waitForCdpEndpoint as waitForCdpEndpointImpl,
  withPage as withPageImpl,
} from './browser-actions/connection-lifecycle';
export { browserProfileRootsForRuntime };
const BROWSER_PLUGIN_ID = 'browser';

export function browserExplicitSessionRequiresExistingResource(
  actionId: string,
  explicitSessionId: string | undefined,
  existingSessionPresent: boolean,
): boolean {
  if (!explicitSessionId) return false;
  return actionId === 'navigate' || existingSessionPresent;
}

export function browserDependencyRequireAnchors(repoRoot?: string, moduleUrl = import.meta.url): string[] {
  // A standalone Bun executable may expose a virtual import.meta.url rather
  // than the on-disk release root. The service explicitly pins its immutable
  // release directory, whose package/ contains the bundled Playwright runtime.
  const deployedReleaseRoots = [process.env.FORGE_RELEASE_PATH, process.env.FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT];
  const deployedManifests = deployedReleaseRoots.flatMap((root) =>
    root &&
    isAbsolute(root) &&
    existsSync(join(root, 'manifest.json')) &&
    existsSync(join(root, 'package', 'package.json'))
      ? [join(root, 'package', 'package.json')]
      : [],
  );
  const moduleReleaseManifest = join(dirname(fileURLToPath(moduleUrl)), 'package', 'package.json');
  return [
    ...new Set(
      [
        ...deployedManifests,
        existsSync(moduleReleaseManifest) ? moduleReleaseManifest : undefined,
        repoRoot ? join(repoRoot, 'package.json') : undefined,
        moduleUrl,
      ].filter((anchor): anchor is string => typeof anchor === 'string'),
    ),
  ];
}

const defaultRuntimeHooks: BrowserPluginRuntimeHooks = {
  now: () => new Date().toISOString(),
  listProcesses: () => {
    const result = spawnSync('ps', ['-eo', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') return [];
    const entries: Array<{ pid: number; command: string }> = [];
    for (const line of result.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match?.[1] || !match[2]) continue;
      entries.push({ pid: Number(match[1]), command: match[2] });
    }
    return entries;
  },
  signalProcess: (pid, signal) => {
    try {
      process.kill(pid, signal);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  },
  launchProcess: (executable, args) => {
    const child = spawn(executable, args, { stdio: 'ignore', detached: true });
    child.once('error', () => undefined);
    child.unref();
    return { pid: child.pid };
  },
  allocateLoopbackPort: () =>
    new Promise<number>((resolvePort, rejectPort) => {
      const server = createNetServer();
      server.unref();
      server.once('error', rejectPort);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        server.close((error) => {
          if (error) return rejectPort(error);
          if (!Number.isInteger(port) || port <= 0 || port > 65_535)
            return rejectPort(new Error('BROWSER_LOOPBACK_PORT_ALLOCATION_FAILED'));
          resolvePort(port);
        });
      });
    }),
  connectBrowserCdp: connectNativeBrowserCdp,
  moduleAvailable: (name: string, repoRoot?: string) => {
    for (const anchor of browserDependencyRequireAnchors(repoRoot)) {
      try {
        createRequire(anchor).resolve(name);
        return true;
      } catch {
        // Try the next trusted dependency anchor.
      }
    }
    return false;
  },
  loadPlaywright: (repoRoot?: string) => {
    for (const anchor of browserDependencyRequireAnchors(repoRoot)) {
      try {
        return createRequire(anchor)('playwright') as PlaywrightRuntime;
      } catch {
        // Try the next trusted dependency anchor.
      }
    }
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'Browser plugin cannot resolve packaged Playwright or an authorized repository-local installation.',
      {
        retryable: false,
      },
    );
  },
  fetchJson: async (url: string, timeoutMs: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  },
  activateNativeBrowserApplication: activateRuntimeComputerBrowserApplication,
};

let runtimeHooks: BrowserPluginRuntimeHooks = { ...defaultRuntimeHooks };
let runtimeHooksCustomized = false;

const managedBrowserContexts = new Map<string, Promise<ManagedBrowserContextState>>();
const managedExtensionPaths = new Map<string, Set<string>>();

export function setBrowserPluginRuntimeHooksForTest(hooks: Partial<BrowserPluginRuntimeHooks>): void {
  runtimeHooks = { ...defaultRuntimeHooks, ...hooks };
  runtimeHooksCustomized = true;
}

export function resetBrowserPluginRuntimeHooksForTest(): void {
  runtimeHooks = { ...defaultRuntimeHooks };
  runtimeHooksCustomized = false;
  managedBrowserContexts.clear();
  managedExtensionPaths.clear();
}

function now(): string {
  return runtimeHooks.now();
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as T;
  } catch {
    return undefined;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

function loadConfig(
  repoRoot: string,
  context?: Pick<PluginConfigAdapterContext, 'controllerHome' | 'repoId'>,
  computerNativeOnly = false,
): BrowserPluginConfig {
  // Computer Browser is a built-in Forge capability, not an optional
  // repository Browser-script plugin. Its native defaults ship with the
  // first-party Computer adapter; never inherit an independent Playwright
  // profile, enabled flag, CDP endpoint, or fallback from a repository.
  if (computerNativeOnly)
    return normalizeConfig({
      enabled: true,
      browserMode: 'attach_preferred',
      nativeAttachMode: 'auto',
      cdpAttachFallback: 'fail_closed',
      nativeBrowserCandidates: [...DEFAULT_USER_NATIVE_BROWSER_CANDIDATES],
    });
  const persisted = context
    ? readControllerPluginConfig<PersistedBrowserPluginConfig>(context.controllerHome, BROWSER_PLUGIN_ID)
    : undefined;
  return persisted ? normalizeConfig(migrateLegacyRepositoryConfig(persisted)) : normalizeConfig({});
}

async function resolveBrowserPluginAuthorizationContextInternal(
  input: AssistantPluginActionExecutionInput,
): Promise<AssistantPluginAuthorizationContext | undefined> {
  const action = browserActions().find((entry) => entry.actionId === input.actionId);
  // Browser session/profile mutations also need an exact reusable target. In
  // particular, create_session is the bootstrap action for a scheduled
  // Controller round and intentionally carries browser.read + browser.profile
  // rather than browser.interact. Restricting authorization resolution to
  // browser.interact made the first interactive session usable only for that
  // call and left the Scheduler without a durable browser-session grant.
  if (!action || action.confirmation !== 'authorization' || !action.scopes.includes('browser.profile'))
    return undefined;

  const persistedConfig = loadConfig(input.repoRoot, input, input.pluginId === 'computer');
  const sessionId = stringValue(input.args.session_id);
  const authorizationBrowserMode = parseBrowserModeInput(input.args.browser_mode) ?? persistedConfig.browserMode;
  if (!sessionId || authorizationBrowserMode === 'isolated') return undefined;
  const session = findBrowserSession(input.repoRoot, sessionId);
  const config = effectiveBrowserActionConfig(persistedConfig, input.args, session);
  const connection = session?.browser;
  if (!session || !connection || connection.activeMode === 'isolated') {
    // create_session precedes its durable session record. Recover only the
    // exact browser-origin target already named by this Work's grant refs.
    if (input.actionId !== 'create_session') return undefined;
    let origin: string;
    try {
      origin = new URL(stringValue(input.args.url) ?? '').origin.toLowerCase();
    } catch {
      return undefined;
    }
    const refs = new Set((input.authorizationGrantRefs ?? []).map((ref) => ref.trim()).filter(Boolean));
    const target = listCanonicalGrants(input.controllerHome).find(
      (grant) =>
        refs.has(grant.grantId) &&
        grant.target?.kind === 'browser-origin' &&
        grant.target.id.endsWith(`@${origin}`) &&
        grant.scopes?.includes('browser.profile'),
    )?.target;
    return target
      ? {
          target: { kind: target.kind, id: target.id, identityFingerprint: target.identityFingerprint },
          expiresInMinutes: 30 * 24 * 60,
        }
      : undefined;
  }

  let origin: string;
  try {
    const destinationUrl = input.actionId === 'navigate' ? stringValue(input.args.url) : undefined;
    const parsed = new URL(destinationUrl ?? session.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    origin = parsed.origin.toLowerCase();
  } catch {
    return undefined;
  }

  const providerId = connection.browserProduct ?? connection.provider;
  const identity =
    connection.provider === 'macos-apple-events'
      ? {
          provider: connection.provider,
          browserProduct: connection.browserProduct,
          activeMode: connection.activeMode,
          origin,
        }
      : (() => {
          const profile = selectedProfile(config, input.repoRoot, connection.activeMode, sessionId);
          return {
            provider: connection.provider,
            browserProduct: connection.browserProduct,
            activeMode: connection.activeMode,
            endpoint: connection.endpoint,
            origin,
            browserChannel: config.browserChannel,
            executablePath: config.executablePath
              ? resolveConfiguredPath(input.repoRoot, config.executablePath)
              : undefined,
            profileMode: config.profileMode,
            selectedProfilePath: profile.selectedProfilePath,
            profileDirectory: profile.profileDirectory,
            cdpAttachFallback: config.cdpAttachFallback,
          };
        })();
  return {
    target: {
      kind: 'browser-origin',
      id: `${providerId}@${origin}`,
      identityFingerprint: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    },
    expiresInMinutes: 30 * 24 * 60,
  };
}

export async function resolveBrowserPluginAuthorizationContext(
  input: AssistantPluginActionExecutionInput,
): Promise<AssistantPluginAuthorizationContext | undefined> {
  return await withRuntimeBrowserSessionExecutionContext(
    { controllerHome: input.controllerHome, repoId: input.repoId },
    () => resolveBrowserPluginAuthorizationContextInternal(input),
  );
}

function saveConfig(
  input: Pick<AssistantPluginActionExecutionInput, 'controllerHome' | 'repoId' | 'repoRoot'>,
  patch: Partial<BrowserPluginConfig>,
): BrowserPluginConfig {
  const next = normalizeConfig({ ...loadConfig(input.repoRoot, input), ...patch });
  const errors = validateConfig(next);
  if (errors.length > 0) {
    throw new AssistantPluginError('PLUGIN_CONFIGURATION_INVALID', errors[0], { retryable: false });
  }
  return writeControllerPluginConfig(input.controllerHome, BROWSER_PLUGIN_ID, next);
}

function sessionIdFor(url: string): string {
  const digest = createHash('sha256').update(`${Date.now()}:${randomUUID()}:${url}`).digest('hex').slice(0, 16);
  return `browser_${digest}`;
}

function resolveActionTarget(repoRoot: string, args: Record<string, unknown>): BrowserActionTarget {
  const directUrl = stringValue(args.url);
  const providedSessionId = stringValue(args.session_id);
  if (!directUrl && !providedSessionId) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Provide either url or session_id.', {
      retryable: false,
    });
  }
  if (providedSessionId) {
    const existingSession = requireBrowserSession(repoRoot, providedSessionId);
    const nativeUserOwned = isExplicitNativeUserOwnedSession(existingSession);
    const sessionUrl = normalizedSavedSessionUrl(existingSession);
    if (directUrl) {
      const explicitUrl = nativeUserOwned ? normalizedExplicitNativeAdoptionUrl(directUrl) : normalizedUrl(directUrl);
      if (explicitUrl !== sessionUrl) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'url does not match the saved session.', {
          retryable: false,
        });
      }
    }
    return {
      sessionId: providedSessionId,
      url: sessionUrl,
      existingSession,
      captureAfterAction: args.capture_after_action === true,
    };
  }
  const url = normalizedUrl(directUrl);
  return { sessionId: sessionIdFor(url), url, captureAfterAction: args.capture_after_action === true };
}

function sessionFromPage(
  target: BrowserActionTarget,
  pageUrl: string,
  title: string,
  connection?: BrowserConnectionSummary,
): BrowserSessionState {
  const refreshedConnection = connection ? refreshConnectionTab(connection, pageUrl, title) : undefined;
  return {
    schemaVersion: 1,
    sessionId: target.sessionId,
    url: pageUrl,
    title,
    createdAt: target.existingSession?.createdAt ?? now(),
    updatedAt: now(),
    browser: refreshedConnection ? sessionConnectionFromSummary(refreshedConnection) : target.existingSession?.browser,
  };
}

function screenshotFilePath(repoRoot: string, actionId: string, sessionId: string, url: string): string {
  const screenshotDir = browserStateDir(repoRoot, 'screenshots');
  mkdirSync(screenshotDir, { recursive: true });
  const digest = createHash('sha256').update(url).digest('hex').slice(0, 10);
  const actionLabel = actionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const sessionLabel = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(screenshotDir, `${Date.now()}-${actionLabel}-${sessionLabel}-${digest}.png`);
}

function safeDownloadArtifactName(requestedName: string | undefined, browserSuggestedName: string | undefined): string {
  const fallback = `download-${Date.now()}`;
  const raw = (requestedName || browserSuggestedName || fallback).trim();
  const leaf = basename(raw) || fallback;
  const sanitized = leaf.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 180);
  return sanitized && sanitized !== '.' && sanitized !== '..' ? sanitized : fallback;
}

function isBlockedExecutableArtifactName(name: string | undefined): boolean {
  return Boolean(name && /\.(exe|dmg|pkg|sh|bat|cmd|app)$/i.test(basename(name)));
}

function uniqueDownloadArtifactPath(downloadDir: string, fileName: string): string {
  const initial = join(downloadDir, fileName);
  if (!existsSync(initial)) return initial;
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  return join(downloadDir, `${stem}-${Date.now()}${ext}`);
}

async function captureActionScreenshot(
  page: PageLike,
  repoRoot: string,
  actionId: string,
  sessionId: string,
  url: string,
): Promise<BrowserActionScreenshot | undefined> {
  const path = screenshotFilePath(repoRoot, actionId, sessionId, url);
  const bytes = (await page.screenshot({ path, fullPage: true })).length;
  return { path, relativePath: relative(repoRoot, path), bytes };
}

function responseWithWarnings(base: Record<string, unknown>, warnings: string[]): Record<string, unknown> {
  return warnings.length > 0 ? { ...base, warnings } : base;
}

function browserResultProvider(
  provider: BrowserSessionConnectionState['provider'] | BrowserConnectionSummary['provider'] | undefined,
): 'playwright' | 'macos-apple-events' {
  return provider === 'macos-apple-events' ? 'macos-apple-events' : 'playwright';
}

function interactionResult(
  actionId: string,
  session: BrowserSessionState,
  summary: string,
  screenshot: BrowserActionScreenshot | undefined,
  warnings: string[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return responseWithWarnings(
    {
      provider: browserResultProvider(session.browser?.provider),
      session,
      url: session.url,
      title: session.title,
      action: {
        actionId,
        summary,
        ...extra,
      },
      ...(screenshot ? { screenshot } : {}),
    },
    warnings,
  );
}

async function delay(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function nativeBrowserTabTargetId(product: MacOsBrowserProduct, ref: MacOsBrowserTabRef): string {
  return 'macos-apple-events:' + product + ':' + ref.windowId + ':' + ref.tabId;
}

function selectedProfile(
  config: BrowserPluginConfig,
  repoRoot: string,
  activeMode: BrowserMode = 'managed_persistent',
  sessionId?: string,
): BrowserProfileSelection {
  if (activeMode === 'isolated') {
    const profileDir = isolatedProfileDir(repoRoot, sessionId ?? 'anonymous');
    return {
      profileDir,
      selectedProfilePath: profileDir,
    };
  }

  if (config.profileMode === 'custom') {
    if (!config.profileDir) {
      throw new AssistantPluginError(
        'PLUGIN_CONFIGURATION_INVALID',
        'Custom browser profile mode requires profileDir.',
        { retryable: false },
      );
    }
    return resolveProfileSelection(repoRoot, config.profileDir, config.profileDirectory);
  }

  const repoLocal = resolve(defaultProfileDir(repoRoot));
  return {
    profileDir: repoLocal,
    selectedProfilePath: repoLocal,
  };
}

async function establishAuthoritativeNativeForeground(
  input: AssistantPluginActionExecutionInput,
  page: PageLike,
  connection: BrowserConnectionSummary,
  target: BrowserActionTarget,
  waitMs: number,
): Promise<{ frontmost: boolean; active: boolean }> {
  if (!page.bringToFront || !page.foregroundState) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_ACTIVATION_UNSUPPORTED',
      'The native browser provider cannot verify exact-tab foreground authority.',
      { retryable: false, details: { sessionId: target.sessionId, browserProduct: connection.browserProduct } },
    );
  }

  // The verification budget is a maximum settling window, not a mandatory
  // sleep. An exact native tab that is already foreground needs no delay.
  const verifiedState = async (): Promise<{ frontmost: boolean; active: boolean }> => {
    const immediate = await page.foregroundState!();
    if ((immediate.frontmost && immediate.active) || waitMs <= 0) return immediate;
    await delay(waitMs);
    return page.foregroundState!();
  };
  // The native activate-tab provider already returns verified post-activation
  // metadata. Reuse that exact observation instead of issuing a redundant
  // Apple Events metadata request. Other providers still take the fresh probe.
  const activateAndVerify = async (): Promise<{ frontmost: boolean; active: boolean }> => {
    const observed = await page.bringToFront!();
    if (observed?.frontmost && observed.active) return observed;
    return verifiedState();
  };
  let state = await activateAndVerify();
  if (state.frontmost && state.active) return state;

  const product = connection.browserProduct;
  if (!product) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_ACTIVATION_FAILED',
      'Native browser activation could not identify the browser product for system foreground recovery.',
      { retryable: true, details: { sessionId: target.sessionId, ...state } },
    );
  }

  try {
    await runtimeHooks.activateNativeBrowserApplication(input, product);
  } catch (error) {
    const causeCode = error instanceof AssistantPluginError ? error.code : undefined;
    const cause = error instanceof Error ? error.message : String(error);
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_ACTIVATION_FAILED',
      'Native browser exact-tab activation could not establish system foreground authority through the configured Computer provider.',
      {
        retryable: true,
        details: {
          sessionId: target.sessionId,
          browserProduct: product,
          ...state,
          ...(causeCode ? { causeCode } : {}),
          cause: cause.slice(0, 500),
        },
      },
    );
  }

  // App-level activation is intentionally separate from tab selection. Re-assert the exact
  // saved tab after the app becomes frontmost, then verify both authorities together.
  state = await activateAndVerify();
  if (!state.frontmost || !state.active) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_ACTIVATION_FAILED',
      'Native browser activation did not make the exact saved tab authoritative system foreground state.',
      { retryable: true, details: { sessionId: target.sessionId, browserProduct: product, ...state } },
    );
  }
  return state;
}

function attachDiagnostics(page: PageLike): PageDiagnostics {
  const diagnostics: PageDiagnostics = { consoleErrors: [], failedRequests: [] };
  if (typeof page.on === 'function') {
    page.on('console', (message) => {
      const entry = message as { type?: () => string; text?: () => string };
      const type = typeof entry.type === 'function' ? entry.type() : 'log';
      if (type === 'error' || type === 'warning') {
        diagnostics.consoleErrors.push({
          type,
          text: typeof entry.text === 'function' ? String(entry.text()).slice(0, 500) : '',
        });
      }
    });
    page.on('requestfailed', (request) => {
      const entry = request as {
        url?: () => string;
        method?: () => string;
        failure?: () => { errorText?: string } | null;
      };
      diagnostics.failedRequests.push({
        url: typeof entry.url === 'function' ? entry.url() : '',
        method: typeof entry.method === 'function' ? entry.method() : undefined,
        failure: typeof entry.failure === 'function' ? entry.failure()?.errorText : undefined,
      });
    });
    page.on('response', (response) => {
      const entry = response as {
        url?: () => string;
        status?: () => number;
        ok?: () => boolean;
        request?: () => { method?: () => string };
      };
      const status = typeof entry.status === 'function' ? entry.status() : undefined;
      if (typeof status === 'number' && status >= 400) {
        const request = typeof entry.request === 'function' ? entry.request() : undefined;
        diagnostics.failedRequests.push({
          url: typeof entry.url === 'function' ? entry.url() : '',
          method: typeof request?.method === 'function' ? request.method() : undefined,
          status,
        });
      }
    });
  }
  return diagnostics;
}

function tabKey(url: string, title?: string): string {
  return createHash('sha256')
    .update(`${url}\n${title ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}

export function nativeReplacementUrlMatchesTarget(requestedUrl: string, actualUrl: string): boolean {
  if (comparableUrl(actualUrl) === comparableUrl(requestedUrl)) return true;
  if (isSameSiteHttpsAuthRedirect(requestedUrl, actualUrl)) return true;
  try {
    const requested = new URL(requestedUrl);
    const actual = new URL(actualUrl);
    const requestedIsOriginRoot =
      (requested.protocol === 'https:' || requested.protocol === 'http:') &&
      requested.pathname === '/' &&
      requested.search === '' &&
      requested.hash === '';
    return requestedIsOriginRoot && actual.origin === requested.origin;
  } catch {
    return false;
  }
}

export function nativeReplacementAssignmentProvenanceProvesTarget(
  evidence: MacOsBrowserCreateTabEvidence | undefined,
  requestedUrl: string,
  replacementRef: MacOsBrowserTabRef,
): boolean {
  if (!evidence || evidence.refSource !== 'structured' || !evidence.navigation) return false;
  if (evidence.ref.windowId !== replacementRef.windowId || evidence.ref.tabId !== replacementRef.tabId) return false;
  return (
    evidence.navigation.provenanceVersion === 1 &&
    evidence.navigation.assignmentAccepted === true &&
    evidence.navigation.requestedUrl === requestedUrl
  );
}

export function nativeReplacementPostAssignmentUrlMatchesTarget(
  requestedUrl: string,
  actualUrl: string,
  assignmentProvenanceProven: boolean,
): boolean {
  if (nativeReplacementUrlMatchesTarget(requestedUrl, actualUrl)) return true;
  return assignmentProvenanceProven && sameOrigin(actualUrl, requestedUrl);
}

export async function settleNativeCreatedPageIdentity(
  page: {
    waitForLoadState: (state?: string, options?: Record<string, unknown>) => Promise<void>;
    identity: () => Promise<{ url: string; title: string }>;
  },
  state: string,
  timeoutMs: number,
  target?: { requestedUrl: string; previousUrl?: string },
): Promise<{ url: string; title: string }> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  await page.waitForLoadState(state, { timeout: timeoutMs, requireHttpUrl: true });
  let identity = await page.identity();
  if (!target || nativeReplacementUrlMatchesTarget(target.requestedUrl, identity.url)) return identity;

  const previousUrl = target.previousUrl?.trim();
  if (!previousUrl || comparableUrl(identity.url) !== comparableUrl(previousUrl)) return identity;

  // Native Chrome/Vivaldi can briefly expose the obsolete tab URL on the newly
  // created stable replacement ref before the create-tab navigation commits.
  // Only that exact previous URL is treated as transitional. A different HTTP(S)
  // URL remains an immediate postcondition failure, and authority never moves to
  // another tab while this bounded settlement loop runs.
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(100, remainingMs)));
    identity = await page.identity();
    if (nativeReplacementUrlMatchesTarget(target.requestedUrl, identity.url)) return identity;
    if (comparableUrl(identity.url) !== comparableUrl(previousUrl)) return identity;
  }
  return identity;
}

export function nativeReplacementMismatchDiagnostic(input: {
  requestedUrl: string;
  actualUrl: string;
  previousUrl?: string;
  obsoleteRef?: MacOsBrowserTabRef;
  replacementRef?: MacOsBrowserTabRef;
}): {
  sameTargetOrigin: boolean;
  samePreviousOrigin: boolean;
  samePreviousUrl: boolean;
  sameTabRef: boolean;
  actualScheme: string;
} {
  let actualScheme = 'invalid';
  try {
    const protocol = new URL(input.actualUrl).protocol.replace(/:$/, '').toLowerCase();
    actualScheme = /^[a-z][a-z0-9+.-]*$/.test(protocol) ? protocol : 'invalid';
  } catch {
    // Keep the diagnostic bounded and non-sensitive when the observed URL is malformed.
  }
  const previousUrl = input.previousUrl?.trim();
  return {
    sameTargetOrigin: sameOrigin(input.actualUrl, input.requestedUrl),
    samePreviousOrigin: previousUrl ? sameOrigin(input.actualUrl, previousUrl) : false,
    samePreviousUrl: previousUrl ? comparableUrl(input.actualUrl) === comparableUrl(previousUrl) : false,
    sameTabRef: Boolean(
      input.obsoleteRef &&
        input.replacementRef &&
        input.obsoleteRef.windowId === input.replacementRef.windowId &&
        input.obsoleteRef.tabId === input.replacementRef.tabId,
    ),
    actualScheme,
  };
}

function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function isBlankPage(url: string): boolean {
  return !url || url === 'about:blank' || url === 'chrome://newtab/';
}

async function inventoryTabs(context: BrowserContextLike): Promise<BrowserTabInventoryEntry[]> {
  const entries: BrowserTabInventoryEntry[] = [];
  const pages = context.pages();
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    if (!page) continue;
    const url = page.url();
    let title: string | undefined;
    let ownerToken: string | undefined;
    try {
      title = await page.title();
    } catch {
      title = undefined;
    }
    try {
      const candidate = await page.evaluate<string>('typeof window !== "undefined" ? String(window.name || "") : ""');
      ownerToken = typeof candidate === 'string' && candidate.startsWith(BROWSER_OWNER_PREFIX) ? candidate : undefined;
    } catch {
      ownerToken = undefined;
    }
    entries.push({ index, key: tabKey(url, title), url, title, ownerToken });
  }
  return entries;
}

export function chooseTab(
  inventory: BrowserTabInventoryEntry[],
  target: BrowserActionTarget,
  options: { allowBlank?: boolean; requireOwnedToken?: boolean } = {},
): {
  entry?: BrowserTabInventoryEntry;
  matchedBy: BrowserTabMatchReason;
  sessionResume?: BrowserSessionResumeDiagnostic;
} {
  const desiredUrl = comparableUrl(target.url);
  const savedTab = target.existingSession?.browser?.tab;
  const expectedOwnerToken = savedTab?.ownership === 'plugin_owned' ? savedTab.ownerToken : undefined;
  const unique = (matches: BrowserTabInventoryEntry[], basis: string): BrowserTabInventoryEntry | undefined => {
    if (matches.length > 1) {
      throw new AssistantPluginError(
        'PLUGIN_BROWSER_REUSABLE_TAB_AMBIGUOUS',
        'Multiple browser tabs satisfy the same lookup; exact tab identity is not proven.',
        { retryable: false, details: { sessionId: target.sessionId, basis, candidateCount: matches.length } },
      );
    }
    return matches[0];
  };
  if (
    options.requireOwnedToken &&
    expectedOwnerToken &&
    inventory.filter((entry) => entry.ownerToken === expectedOwnerToken).length > 1
  ) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_REUSABLE_TAB_AMBIGUOUS',
      'Multiple browser tabs report the same owned marker.',
      { retryable: false, details: { sessionId: target.sessionId, basis: 'owned_token' } },
    );
  }
  if (options.requireOwnedToken) {
    const owned = expectedOwnerToken ? inventory.find((entry) => entry.ownerToken === expectedOwnerToken) : undefined;
    if (owned) {
      return {
        entry: owned,
        matchedBy: 'owned_token',
        sessionResume: {
          sessionId: target.sessionId,
          status: 'matched',
          reason: 'Saved plugin-owned tab marker matched an attached browser tab.',
          savedTab,
        },
      };
    }
    return {
      matchedBy: 'new_page',
      sessionResume: savedTab
        ? {
            sessionId: target.sessionId,
            status: 'stale_tab',
            reason: 'Saved plugin-owned tab marker was not found; refusing to use a user-owned tab.',
            savedTab,
          }
        : {
            sessionId: target.sessionId,
            status: 'no_saved_tab',
            reason: 'No plugin-owned tab exists in the attached browser.',
          },
    };
  }
  const savedUrl = savedTab?.url ? comparableUrl(savedTab.url) : undefined;
  const savedUrlOnly = savedUrl
    ? unique(
        inventory.filter((entry) => comparableUrl(entry.url) === savedUrl),
        'saved_url',
      )
    : undefined;
  if (savedUrlOnly) {
    return {
      entry: savedUrlOnly,
      matchedBy: 'saved_url',
      sessionResume: {
        sessionId: target.sessionId,
        status: savedTab ? 'matched' : 'no_saved_tab',
        reason: savedTab
          ? 'Saved tab URL was unique in this browser context; page title was not used as identity.'
          : 'No saved tab metadata was available.',
        savedTab,
      },
    };
  }

  const exactUrl = unique(
    inventory.filter((entry) => comparableUrl(entry.url) === desiredUrl),
    'exact_url',
  );
  if (exactUrl) {
    return {
      entry: exactUrl,
      matchedBy: 'exact_url',
      sessionResume: savedTab
        ? {
            sessionId: target.sessionId,
            status: 'stale_tab',
            reason: 'Saved tab was not found; reused another tab with the target URL.',
            savedTab,
          }
        : {
            sessionId: target.sessionId,
            status: 'no_saved_tab',
            reason: 'No saved tab metadata was available; reused an existing tab with the target URL.',
          },
    };
  }

  const blank =
    options.allowBlank === false
      ? undefined
      : unique(
          inventory.filter((entry) => isBlankPage(entry.url)),
          'blank',
        );
  if (blank) {
    return {
      entry: blank,
      matchedBy: 'blank',
      sessionResume: savedTab
        ? {
            sessionId: target.sessionId,
            status: 'stale_tab',
            reason: 'Saved tab was not found; reused a blank tab for navigation.',
            savedTab,
          }
        : {
            sessionId: target.sessionId,
            status: 'no_saved_tab',
            reason: 'No saved tab metadata was available; reused a blank tab for navigation.',
          },
    };
  }

  return {
    matchedBy: 'new_page',
    sessionResume: savedTab
      ? {
          sessionId: target.sessionId,
          status: 'stale_tab',
          reason: 'Saved tab was not found; opened a new tab for navigation.',
          savedTab,
        }
      : {
          sessionId: target.sessionId,
          status: 'no_saved_tab',
          reason: 'No saved tab metadata was available; opened a new tab for navigation.',
        },
  };
}

async function selectPage(
  context: BrowserContextLike,
  target: BrowserActionTarget,
  options: { allowBlank?: boolean; allowNewPage?: boolean; bringToFront?: boolean; requireOwnedToken?: boolean } = {},
): Promise<{
  page: PageLike;
  matchedBy: BrowserTabMatchReason;
  inventory: BrowserTabInventoryEntry[];
  selectedEntry?: BrowserTabInventoryEntry;
  sessionResume?: BrowserSessionResumeDiagnostic;
}> {
  const inventory = await inventoryTabs(context);
  const selection = chooseTab(inventory, target, {
    allowBlank: options.allowBlank,
    requireOwnedToken: options.requireOwnedToken,
  });
  if (selection.entry) {
    const page = context.pages()[selection.entry.index];
    if (!page) throw new Error(`Browser tab inventory selected missing page index ${selection.entry.index}`);
    if (options.bringToFront === true && page.bringToFront) await page.bringToFront().catch(() => undefined);
    return {
      page,
      matchedBy: selection.matchedBy,
      inventory,
      selectedEntry: selection.entry,
      sessionResume: selection.sessionResume,
    };
  }
  if (options.allowNewPage === false) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_ATTACHED_TAB_NOT_FOUND',
      'Attached browser had no saved or exact target tab; refusing to reuse a blank tab or open a new tab in the user browser.',
      { retryable: true, details: { sessionId: target.sessionId, targetUrl: target.url, tabCount: inventory.length } },
    );
  }
  const page = await context.newPage();
  return { page, matchedBy: 'new_page', inventory, sessionResume: selection.sessionResume };
}

function sessionConnectionFromSummary(connection: BrowserConnectionSummary): BrowserSessionConnectionState {
  return {
    mode: connection.requestedMode,
    activeMode: connection.mode,
    provider: connection.provider,
    endpoint: connection.endpoint,
    browserVersion: connection.browserVersion,
    browserProduct: connection.browserProduct,
    nativeBrowserCandidates: connection.nativeBrowserCandidates,
    fallback: connection.fallback,
    tab: connection.tab,
    sessionResume: connection.sessionResume,
  };
}

function refreshConnectionTab(
  connection: BrowserConnectionSummary,
  pageUrl: string,
  title: string,
  matchedBy: BrowserTabMatchReason = connection.tab?.matchedBy ?? 'exact_url',
  ownership?: Pick<BrowserTabResumeState, 'ownership' | 'ownerToken' | 'windowId' | 'tabId'>,
): BrowserConnectionSummary {
  const index =
    connection.tab?.index ??
    connection.tabInventory?.find(
      (entry) => comparableUrl(entry.url) === comparableUrl(pageUrl) && entry.title === title,
    )?.index ??
    0;
  return {
    ...connection,
    tab: {
      key: tabKey(pageUrl, title),
      index,
      url: pageUrl,
      title,
      matchedBy,
      inventoryCount: connection.tabInventory?.length ?? 1,
      capturedAt: now(),
      ownership: ownership?.ownership ?? connection.tab?.ownership,
      ownerToken: ownership?.ownerToken ?? connection.tab?.ownerToken,
      windowId: ownership?.windowId ?? connection.tab?.windowId,
      tabId: ownership?.tabId ?? connection.tab?.tabId,
    },
  };
}

function requestedFrameSelection(args: Record<string, unknown>): { frameUrl?: string; frameName?: string } {
  return { frameUrl: stringValue(args.frame_url), frameName: stringValue(args.frame_name) };
}

function resolveBrowserEvaluationScope(
  page: PageLike,
  args: Record<string, unknown>,
  connection: BrowserConnectionSummary,
): BrowserFrameSelection {
  const { frameUrl, frameName } = requestedFrameSelection(args);
  if (!frameUrl && !frameName) return { scope: page };
  if (connection.provider === 'macos-apple-events' || !page.frames) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_FRAME_SCOPE_UNAVAILABLE',
      'Explicit frame targeting requires a Playwright/CDP-controlled page; native Apple Events sessions fail closed.',
      { retryable: false, details: { provider: connection.provider, frameUrl, frameName } },
    );
  }
  const matches = page
    .frames()
    .filter((frame) => (!frameUrl || frame.url() === frameUrl) && (!frameName || frame.name() === frameName));
  if (matches.length === 0) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_FRAME_NOT_FOUND',
      'No browser frame matched the requested exact frame identity.',
      {
        retryable: true,
        details: { frameUrl, frameName },
      },
    );
  }
  if (matches.length > 1) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_FRAME_AMBIGUOUS',
      'Multiple browser frames matched the requested frame identity; specify both frame_url and frame_name.',
      {
        retryable: false,
        details: { frameUrl, frameName, matchCount: matches.length },
      },
    );
  }
  const frame = matches[0]!;
  return { scope: frame, frame: { url: frame.url(), name: frame.name() }, frameHandle: frame };
}

async function resolveFrameViewportOffset(
  page: PageLike,
  selection: BrowserFrameSelection,
): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
  const frame = selection.frameHandle;
  if (!frame) return undefined;
  if (page.mainFrame && page.mainFrame() === frame) return { x: 0, y: 0, width: 0, height: 0 };
  if (!frame.frameElement) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
      'The selected Playwright frame does not expose a frame element for coordinate grounding.',
      {
        retryable: false,
        details: selection.frame,
      },
    );
  }
  let box: { x: number; y: number; width: number; height: number } | null;
  try {
    box = await (await frame.frameElement()).boundingBox();
  } catch (error) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
      'Could not resolve the selected frame element bounding box.',
      {
        retryable: true,
        details: { ...selection.frame, cause: error instanceof Error ? error.message : String(error) },
      },
    );
  }
  if (!box || ![box.x, box.y, box.width, box.height].every((value) => Number.isFinite(value))) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
      'The selected frame element has no stable visible bounding box; refusing to guess trusted-input coordinates.',
      {
        retryable: true,
        details: selection.frame,
      },
    );
  }
  return box;
}

async function extractText(
  scope: BrowserEvaluationScope,
  selector: string | undefined,
  maxChars: number,
): Promise<Record<string, unknown>> {
  // The exact native tab can use the provider's constrained read-only action.
  // Shadow-root selectors retain the canonical script-based implementation.
  const raw =
    scope.readText && (!selector || openShadowSelectorParts(selector).length <= 1)
      ? await scope.readText(selector)
      : await scope.evaluate<string>(scriptText(selector));
  return truncateText(raw, maxChars);
}

async function readPageIdentity(
  page: PageLike,
  connection?: BrowserConnectionSummary,
  expectedUrl?: string,
  preferObservedDom = false,
  preferVerifiedActivation = false,
): Promise<{ url: string; title: string }> {
  const normalizeObservedUrl = (value: unknown): string => {
    const internalProduct = browserInternalUrlProduct(value);
    if (connection?.provider === 'macos-apple-events' && connection.tab?.ownership === 'user_owned') {
      if (
        connection.browserProduct &&
        expectedUrl &&
        explicitNativeAdoptionUrlsMatch(expectedUrl, value, connection.browserProduct)
      ) {
        return normalizedExplicitNativeAdoptionUrl(expectedUrl);
      }
      if (internalProduct && internalProduct === connection.browserProduct) {
        return normalizedExplicitNativeAdoptionUrl(value);
      }
    }
    return normalizedUrl(value);
  };
  if (connection?.provider === 'macos-apple-events' && typeof page.identity === 'function') {
    const identity = await page.identity({ preferObservedDom, preferVerifiedActivation });
    return { url: normalizeObservedUrl(identity.url), title: identity.title };
  }
  return { url: normalizeObservedUrl(page.url()), title: await page.title() };
}

async function finalizeInteractiveAction(
  repoRoot: string,
  config: BrowserPluginConfig,
  page: PageLike,
  target: BrowserActionTarget,
  connection: BrowserConnectionSummary,
  actionId: string,
  summary: string,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const warnings: string[] = [];
  const identity = await readPageIdentity(page, connection, target.url, false, actionId === 'activate_page');
  const title = identity.title;
  const pageUrl = identity.url;
  const session = saveBrowserSession(repoRoot, sessionFromPage(target, pageUrl, title, connection));
  let screenshot: BrowserActionScreenshot | undefined;
  const silentNativeEvidence = connection.provider === 'macos-apple-events';
  // A semantic action has already finished; do not force a full-page screenshot.
  if (!silentNativeEvidence && target.captureAfterAction === true) {
    try {
      screenshot = await captureActionScreenshot(page, repoRoot, actionId, session.sessionId, session.url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`Screenshot capture failed: ${message}`);
    }
  }
  if (silentNativeEvidence && target.captureAfterAction === true) {
    warnings.push(
      'Native background Browser actions cannot capture a screenshot silently; use explicit screenshot after foreground activation.',
    );
  }
  return {
    ...interactionResult(actionId, session, summary, screenshot, warnings, extra),
    evidenceMode: silentNativeEvidence ? 'dom' : screenshot ? 'screenshot' : 'summary',
    browserConnection: {
      ...connection,
      tab: session.browser?.tab,
      sessionResume: session.browser?.sessionResume,
    },
  };
}

function browserUserFacingStatus(config: BrowserPluginConfig, ready: boolean, sessionCount = 0): string {
  if (!config.enabled) return 'disabled';
  if (!ready) return 'not ready';
  if (sessionCount > 0) return 'session active';
  return 'ready';
}

function health(config: BrowserPluginConfig, repoRoot?: string): AssistantPluginHealth {
  const dependencyReady = runtimeHooks.moduleAvailable('playwright', repoRoot);
  const configErrors = validateConfig(config);
  const warnings = configWarnings(config);
  const handoffHostReady = browserHandoffHostAvailable();
  if (!handoffHostReady)
    warnings.push('Browser handoff host is missing from this Runtime; request_human_handoff is unavailable.');
  const authority = currentRuntimeBrowserSessionExecutionContext();
  const savedSessionCount = repoRoot && authority ? listSavedBrowserSessions(repoRoot).length : 0;
  const activeHandoffCount = repoRoot
    ? listBrowserHandoffs(repoRoot).filter((entry) =>
        ['starting', 'waiting_for_user', 'closing'].includes(entry.status),
      ).length
    : 0;
  const baseDetails = {
    dependencyReady,
    browserMode: config.browserMode,
    profileMode: config.profileMode,
    profileDir: config.profileDir,
    profileDirectory: config.profileDirectory,
    browserChannel: config.browserChannel,
    executablePath: config.executablePath,
    cdpEndpointCount: cdpEndpoints(config).length,
    cdpAttachFallback: config.cdpAttachFallback,
    cdpDiscoveryTimeoutMs: cdpDiscoveryTimeout(config),
    nativeAttachMode: config.nativeAttachMode,
    nativeBrowserCandidates: config.nativeBrowserCandidates,
    nativeAttachSupported: macOsActiveBrowserAttachSupported(),
    windowMode: 'visible' as const,
    sessionCount: savedSessionCount,
    sessionCountSemantics: authority
      ? ('controller_authority' as const)
      : ('controller_authority_unavailable' as const),
    savedSessionCount,
    activeHandoffCount,
    humanHandoffSupported: handoffHostReady,
    handoffHostReady,
    artifactsAvailable: true,
    artifactRoots: {
      screenshots: '.forge/browser/screenshots',
      downloads: '.forge/browser/downloads',
      diagnostics: '.forge/browser/diagnostics',
    },
  };
  if (!config.enabled) {
    return {
      state: 'disabled',
      checkedAt: now(),
      ready: false,
      probed: false,
      errors: [],
      warnings: ['Browser plugin is disabled.'],
      details: { ...baseDetails, userFacingStatus: 'disabled' },
    };
  }
  const nativeAttachConfigured =
    config.browserMode === 'attach_preferred' &&
    config.nativeAttachMode !== 'disabled' &&
    macOsActiveBrowserAttachSupported();
  const nativeObservation = nativeAttachConfigured ? getMacOsBrowserAttachObservation() : undefined;
  const cdpRouteReady = config.browserMode === 'attach_preferred' && cdpEndpoints(config).length > 0 && dependencyReady;
  const managedRouteReady =
    dependencyReady && (config.browserMode !== 'attach_preferred' || config.cdpAttachFallback === 'managed_persistent');
  const nativeRouteReady = nativeAttachConfigured && nativeObservation?.ready === true;
  const nativeOnlyRoute = nativeAttachConfigured && !cdpRouteReady && !managedRouteReady;
  const nativeRouteUnverified = nativeOnlyRoute && nativeObservation === undefined;
  const nativeRouteFailed = nativeOnlyRoute && nativeObservation?.ready === false;
  if (nativeRouteUnverified || nativeRouteFailed) {
    const nativeWarnings = nativeRouteFailed
      ? (nativeObservation?.attempts.map((attempt) => `${attempt.appName}: ${attempt.error ?? attempt.status}`) ?? [])
      : ['Native active-browser attach has not completed a live probe in this Runtime instance.'];
    return {
      state: 'degraded',
      checkedAt: now(),
      ready: false,
      probed: nativeRouteFailed,
      errors: [],
      warnings: [...warnings, ...nativeWarnings],
      details: {
        ...baseDetails,
        nativeAttachObservation: nativeObservation,
        provider: 'macos-active-browser',
        userFacingStatus: 'not ready',
      },
    };
  }
  if (!cdpRouteReady && !managedRouteReady && !nativeRouteReady) {
    return {
      state: 'error',
      checkedAt: now(),
      ready: false,
      probed: true,
      errors: [
        dependencyReady
          ? 'Browser has Playwright but no authorized native, CDP or managed provider for the configured mode.'
          : 'Browser plugin requires Playwright for the configured browser mode. Run bun install or configure attach_preferred native attach.',
      ],
      warnings,
      details: {
        ...baseDetails,
        ...(dependencyReady ? { providerUnavailable: true } : { install: 'bun install' }),
        userFacingStatus: 'not ready',
      },
    };
  }
  if (configErrors.length > 0) {
    return {
      state: 'error',
      checkedAt: now(),
      ready: false,
      probed: true,
      errors: configErrors,
      warnings,
      details: {
        ...baseDetails,
        provider:
          config.browserMode === 'attach_preferred'
            ? config.cdpAttachFallback === 'managed_persistent'
              ? 'cdp-or-macos-active-browser-or-persistent-context'
              : 'cdp-or-macos-active-browser'
            : 'playwright-persistent-context',
        userFacingStatus: 'not ready',
      },
    };
  }
  return {
    state: 'ready',
    checkedAt: now(),
    ready: true,
    probed: true,
    errors: [],
    warnings,
    details: {
      ...baseDetails,
      nativeAttachObservation: nativeObservation,
      provider:
        config.browserMode === 'attach_preferred'
          ? 'cdp-or-macos-active-browser-or-persistent-context'
          : 'playwright-persistent-context',
      userFacingStatus: browserUserFacingStatus(config, true, savedSessionCount),
    },
  };
}

function buildBrowserPluginManifestInternal(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
  context?: AssistantPluginBuildContext,
  computerNativeOnly = false,
  discoveryOnly = false,
): AssistantPluginManifest {
  const root = repoRoot ?? process.cwd();
  const config = loadConfig(root, context, computerNativeOnly);
  const checkedAt = now();
  const base = {
    schemaVersion: 1 as const,
    manifestVersion: 1 as const,
    revision: Math.max(1, previousRevision || 1),
    pluginId: BROWSER_PLUGIN_ID,
    provider: 'local-browser',
    displayName: 'Controller Browser Plugin',
    pluginVersion: '1.2.0',
    authority: {
      strategy: 'derived' as const,
      duplicateStateAllowed: false as const,
      sourceOfTruth: [
        'controller-home:repositories/<repoId>/plugins/config/browser.json',
        'controller-home:sqlite/computer_interaction_target',
        'controller-home:repository browser artifacts',
      ],
    },
    enabled: config.enabled,
    updatedAt: previousUpdatedAt ?? checkedAt,
  };
  if (discoveryOnly) {
    const enabled = config.enabled;
    return {
      ...base,
      lifecycle: {
        state: enabled ? 'enabled' : 'disabled',
        reason: enabled
          ? 'Discovery-only Browser manifest; live browser/provider readiness is verified on demand.'
          : 'Browser plugin is disabled.',
      },
      health: {
        state: enabled ? 'degraded' : 'disabled',
        checkedAt,
        ready: false,
        probed: false,
        errors: [],
        warnings: [
          enabled
            ? 'Discovery-only Browser manifest; live browser/provider readiness is verified on demand.'
            : 'Browser plugin is disabled.',
        ],
        details: {
          discoveryOnly: true,
          readinessDeferred: true,
          browserMode: config.browserMode,
          userFacingStatus: enabled ? 'unprobed' : 'disabled',
        },
      },
      permissions: browserPermissions(false),
      capabilities: browserCapabilities(),
      actions: browserActions(),
    };
  }
  const state = health(config, root);
  const handoffReady = state.details?.handoffHostReady === true;
  return {
    ...base,
    lifecycle: {
      state: !config.enabled ? 'disabled' : state.state === 'degraded' ? 'degraded' : state.ready ? 'enabled' : 'error',
      reason: !config.enabled
        ? 'Browser plugin is disabled.'
        : state.ready
          ? `Browser plugin is ready via ${
              config.browserMode === 'attach_preferred'
                ? 'the one configured CDP or native browser target (no provider fallback).'
                : 'Playwright persistent context.'
            }`
          : state.state === 'degraded'
            ? (state.warnings[0] ?? 'Browser plugin requires a successful live native attach probe.')
            : state.errors[0],
    },
    health: state,
    permissions: browserPermissions(state.ready),
    capabilities: browserCapabilities().map((capability) =>
      capability.capabilityId === 'browser-human-handoff' && !handoffReady
        ? { ...capability, actions: capability.actions.filter((action) => action !== 'request_human_handoff') }
        : capability,
    ),
    actions: browserActions().filter((action) => handoffReady || action.actionId !== 'request_human_handoff'),
  };
}

export function buildBrowserDiscoveryManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
  context?: AssistantPluginBuildContext,
  computerNativeOnly = false,
): AssistantPluginManifest {
  return buildBrowserPluginManifestInternal(
    previousRevision,
    previousUpdatedAt,
    repoRoot,
    context,
    computerNativeOnly,
    true,
  );
}

export function buildBrowserPluginManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
  context?: AssistantPluginBuildContext,
  computerNativeOnly = false,
): AssistantPluginManifest {
  return buildBrowserPluginManifestInternal(
    previousRevision,
    previousUpdatedAt,
    repoRoot,
    context,
    computerNativeOnly,
    false,
  );
}

function browserRuntimeKey(input: AssistantPluginActionExecutionInput): string {
  return `${input.controllerHome}:${input.repoId}`;
}

function buildBrowserConnectionLifecycleDeps(): BrowserConnectionLifecycleDeps {
  return {
    getRuntimeHooks: () => runtimeHooks,
    managedBrowserContexts,
    managedExtensionPaths,
    attachDiagnostics,
    delay,
    inventoryTabs,
    isBlankPage,
    nativeReplacementAssignmentProvenanceProvesTarget,
    nativeReplacementMismatchDiagnostic,
    nativeReplacementPostAssignmentUrlMatchesTarget,
    nativeReplacementUrlMatchesTarget,
    readPageIdentity,
    refreshConnectionTab,
    sameOrigin,
    selectPage,
    selectedProfile,
    sessionFromPage,
    settleNativeCreatedPageIdentity,
    tabKey,
  };
}

export function reclaimOrphanedIsolatedBrowserProfiles(
  options: Parameters<typeof reclaimOrphanedIsolatedBrowserProfilesImpl>[1],
): ReturnType<typeof reclaimOrphanedIsolatedBrowserProfilesImpl> {
  return reclaimOrphanedIsolatedBrowserProfilesImpl(buildBrowserConnectionLifecycleDeps(), options);
}

function waitForCdpEndpoint(endpoint: string, timeoutMs: number): ReturnType<typeof waitForCdpEndpointImpl> {
  return waitForCdpEndpointImpl(buildBrowserConnectionLifecycleDeps(), endpoint, timeoutMs);
}

function evictManagedContext(key: string): ReturnType<typeof evictManagedContextImpl> {
  return evictManagedContextImpl(buildBrowserConnectionLifecycleDeps(), key);
}

function closeManagedContextsForRepo(
  repoRoot: string,
  options?: { strict?: boolean },
): ReturnType<typeof closeManagedContextsForRepoImpl> {
  return closeManagedContextsForRepoImpl(buildBrowserConnectionLifecycleDeps(), repoRoot, options);
}

function managedContextState(
  runtime: PlaywrightRuntime,
  repoRoot: string,
  config: BrowserPluginConfig,
  profile: BrowserProfileSelection,
): ReturnType<typeof managedContextStateImpl> {
  return managedContextStateImpl(buildBrowserConnectionLifecycleDeps(), runtime, repoRoot, config, profile);
}

function runtimeManagedPageForSession(
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): ReturnType<typeof runtimeManagedPageForSessionImpl> {
  return runtimeManagedPageForSessionImpl(buildBrowserConnectionLifecycleDeps(), repoRoot, config, session);
}

function closeManagedSessionPage(
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): ReturnType<typeof closeManagedSessionPageImpl> {
  return closeManagedSessionPageImpl(buildBrowserConnectionLifecycleDeps(), repoRoot, config, session);
}

function closeAttachedCdpSessionPage(
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): ReturnType<typeof closeAttachedCdpSessionPageImpl> {
  return closeAttachedCdpSessionPageImpl(buildBrowserConnectionLifecycleDeps(), repoRoot, config, session);
}

function browserLevelCdp(repoRoot: string, config: BrowserPluginConfig): ReturnType<typeof browserLevelCdpImpl> {
  return browserLevelCdpImpl(buildBrowserConnectionLifecycleDeps(), repoRoot, config);
}

function withPage<T>(
  actionId: string,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
  run: (page: PageLike, diagnostics: PageDiagnostics, connection: BrowserConnectionSummary) => Promise<T>,
  options: { persistSession?: boolean; requireExistingResource?: boolean; pruneStaleSessionMetadata?: boolean } = {},
): Promise<T> {
  return withPageImpl(buildBrowserConnectionLifecycleDeps(), actionId, repoRoot, config, target, args, run, options);
}

function inspectSavedSessions(
  repoRoot: string,
  config: BrowserPluginConfig,
  options: { pruneDead?: boolean; nativeOnly?: boolean } = {},
): Promise<BrowserSessionInventory> {
  return inspectSavedSessionsImpl(buildBrowserConnectionLifecycleDeps(), repoRoot, config, options);
}

function buildBrowserActionRuntimeDeps(): BrowserActionRuntimeDeps {
  return {
    BROWSER_PLUGIN_ID,
    runtimeHooks,
    managedBrowserContexts,
    managedExtensionPaths,
    browserExplicitSessionRequiresExistingResource,
    saveConfig,
    sessionIdFor,
    resolveActionTarget,
    sessionFromPage,
    screenshotFilePath,
    safeDownloadArtifactName,
    isBlockedExecutableArtifactName,
    uniqueDownloadArtifactPath,
    browserResultProvider,
    delay,
    nativeBrowserTabTargetId,
    selectedProfile,
    establishAuthoritativeNativeForeground,
    tabKey,
    refreshConnectionTab,
    waitForCdpEndpoint,
    managedContextKey,
    evictManagedContext,
    closeManagedContextsForRepo,
    managedContextState,
    runtimeManagedPageForSession,
    closeManagedSessionPage,
    closeAttachedCdpSessionPage,
    browserLevelCdp,
    closeBrowserLevelCdp,
    withPage,
    listSavedSessions,
    inspectSavedSessions,
    resolveBrowserEvaluationScope,
    resolveFrameViewportOffset,
    extractText,
    readPageIdentity,
    finalizeInteractiveAction,
    health,
    resolveBrowserAttachmentPaths,
    executeBrowserPluginAction,
  };
}

async function executeBrowserPluginActionInternal(
  input: AssistantPluginActionExecutionInput,
  runtimeAlreadyRouted = false,
): Promise<Record<string, unknown>> {
  const persisted = loadConfig(input.repoRoot, input, input.pluginId === 'computer');
  const actionSessionId = input.actionId === 'configure' ? undefined : stringValue(input.args.session_id);
  const actionSession = actionSessionId ? findBrowserSession(input.repoRoot, actionSessionId) : undefined;
  if (
    input.pluginId === 'computer' &&
    actionSession?.browser?.provider &&
    actionSession.browser.provider !== 'macos-apple-events'
  ) {
    throw new AssistantPluginError(
      'PLUGIN_COMPUTER_BROWSER_PROVIDER_MISMATCH',
      'Computer cannot manage an independent scripted Browser session; use the Browser plugin for that session.',
      { retryable: false, details: { sessionId: actionSessionId, provider: actionSession.browser.provider } },
    );
  }
  const current =
    input.actionId === 'configure' ? persisted : effectiveBrowserActionConfig(persisted, input.args, actionSession);
  if (!current.enabled && input.actionId !== 'configure') {
    throw new AssistantPluginError('PLUGIN_DISABLED', 'Browser plugin is disabled.', { retryable: false });
  }
  if (input.actionId !== 'configure') {
    const configErrors = validateConfig(current);
    if (configErrors.length > 0) {
      throw new AssistantPluginError('PLUGIN_CONFIGURATION_INVALID', configErrors[0], { retryable: false });
    }
  }
  if (!runtimeAlreadyRouted) {
    const runtimeKey = browserRuntimeKey(input);
    const preferClientWebView =
      current.browserMode === 'client_webview_preferred' ||
      (current.browserMode === 'attach_preferred' && readClientBrowserPreference().preferClientWebView);
    const clientWebViewHost =
      preferClientWebView && supportsClientWebViewAction(input.actionId) ? await probeClientBrowserHost() : undefined;
    const nodeBridgeEligible =
      !clientWebViewHost &&
      input.pluginId !== 'computer' &&
      shouldUseBrowserNodeBridge(
        input.actionId,
        current.browserMode,
        runtimeHooksCustomized,
        cdpEndpoints(current).length > 0,
      );
    const result = await executeBrowserRuntimeAction({
      runtimeKey,
      input,
      providers: clientWebViewHost
        ? [
            {
              providerId: 'browser.client_webview',
              capabilities: CLIENT_WEBVIEW_CAPABILITIES,
              foreground: 'none' as const,
              verifiesPostconditions: true,
              persistentHandle: true,
              supportsInput: (routedInput: AssistantPluginActionExecutionInput) =>
                supportsClientWebViewAction(routedInput.actionId),
              execute: async (routedInput: AssistantPluginActionExecutionInput) =>
                await executeClientWebViewAction({
                  actionId: routedInput.actionId,
                  args: routedInput.args,
                  manifest: clientWebViewHost.manifest,
                }),
            },
          ]
        : nodeBridgeEligible
          ? [
              {
                providerId: 'browser.node_bridge',
                capabilities: ALL_BROWSER_PROVIDER_CAPABILITIES.filter(
                  (capability) => capability !== 'browser.persistent_handle',
                ),
                foreground: 'none' as const,
                verifiesPostconditions: true,
                persistentHandle: false,
                supportsInput: () => true,
                execute: async (routedInput: AssistantPluginActionExecutionInput) =>
                  await executeBrowserActionThroughNode(routedInput),
              },
            ]
          : [
              {
                providerId: 'browser.local',
                capabilities: ALL_BROWSER_PROVIDER_CAPABILITIES,
                foreground: 'none' as const,
                verifiesPostconditions: true,
                persistentHandle: true,
                supportsInput: () => true,
                execute: async (routedInput: AssistantPluginActionExecutionInput) =>
                  executeBrowserPluginActionInternal(routedInput, true),
              },
            ],
    });
    if (input.actionId === 'configure') {
      invalidateBrowserRuntime(runtimeKey, 'configuration_changed');
      invalidateMacOsBrowserPageHandles();
    }
    return result;
  }
  try {
    const actionCtx: BrowserActionContext = {
      input,
      current,
      deps: buildBrowserActionRuntimeDeps(),
    };
    const actionHandlers = [
      handleSessionAndHandoffAction,
      handleNavigationAction,
      handleInspectionAction,
      handleInteractionAction,
      handlePasswordAutofillAction,
      handleInputAndFilesAction,
    ];
    for (const handler of actionHandlers) {
      const handled = await handler(actionCtx);
      if (handled !== undefined) return handled;
    }
    throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `browser/${input.actionId} is not supported.`, {
      retryable: false,
    });
  } catch (error) {
    if (error instanceof AssistantPluginError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const selector = stringValue(input.args.selector);
    throw toAssistantPluginError(error, {
      code: 'PLUGIN_ACTION_FAILED',
      message: `Browser action ${input.actionId} failed.`,
      retryable: true,
      details: {
        pluginId: BROWSER_PLUGIN_ID,
        actionId: input.actionId,
        ...(selector ? { selector, repairHint: selectorRepairHint(selector, message) } : {}),
      },
    });
  }
}

/** Resolve one upload batch under the repository or the existing local-system target grant.
 * A target_key changes the path base; it never grants arbitrary absolute filesystem access.
 */
export function resolveBrowserAttachmentPaths(
  input: AssistantPluginActionExecutionInput,
  requested: string[],
  targetKey?: string,
): string[] {
  const repositoryLexicalRoot = resolve(input.repoRoot);
  const repositoryRoot = realpathSync(input.repoRoot);
  return requested.map((filePath) => {
    let allowedPath: string;
    if (targetKey) {
      try {
        allowedPath = resolveWorkspaceTargetPath(input.controllerHome, targetKey, filePath, {
          mustExist: true,
          kind: 'file',
          operation: 'read',
          ownerScope: pluginCapabilityAuthorizationOwnerScope(input.origin),
        }).path;
      } catch (error) {
        if (!(error instanceof WorkspaceTargetGrantError)) throw error;
        throw new AssistantPluginError(
          'PLUGIN_POLICY_BLOCKED',
          'Upload file is not within an active, caller-owned local-system target grant.',
          { retryable: false, details: { fileName: basename(filePath), targetKey, causeCode: error.code } },
        );
      }
    } else {
      const lexicalPath = resolve(input.repoRoot, filePath);
      const lexicalRelative = relative(repositoryLexicalRoot, lexicalPath);
      if (lexicalRelative === '..' || lexicalRelative.startsWith(`..${sep}`) || isAbsolute(lexicalRelative)) {
        throw new AssistantPluginError(
          'PLUGIN_POLICY_BLOCKED',
          'Local file attachments must stay inside the repository root.',
          {
            retryable: false,
            details: { fileName: basename(filePath) },
          },
        );
      }
      if (!existsSync(lexicalPath)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          `Local attachment does not exist: ${basename(lexicalPath)}`,
          { retryable: false },
        );
      }
      allowedPath = realpathSync(lexicalPath);
      const repositoryRelative = relative(repositoryRoot, allowedPath);
      if (repositoryRelative === '..' || repositoryRelative.startsWith(`..${sep}`) || isAbsolute(repositoryRelative)) {
        throw new AssistantPluginError(
          'PLUGIN_POLICY_BLOCKED',
          'Local file attachments must resolve inside the repository root.',
          {
            retryable: false,
            details: { fileName: basename(lexicalPath) },
          },
        );
      }
    }
    if (!statSync(allowedPath).isFile()) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `Local attachment is not a regular file: ${basename(filePath)}`,
        { retryable: false },
      );
    }
    if (/\.(exe|dmg|pkg|sh|bat|cmd|app)$/i.test(allowedPath)) {
      throw new AssistantPluginError('PLUGIN_POLICY_BLOCKED', 'Executable file attachments are not allowed.', {
        retryable: false,
      });
    }
    return allowedPath;
  });
}

export async function executeBrowserPluginAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  return await withRuntimeBrowserSessionExecutionContext(
    { controllerHome: input.controllerHome, repoId: input.repoId },
    () => executeBrowserPluginActionInternal(input),
  );
}
