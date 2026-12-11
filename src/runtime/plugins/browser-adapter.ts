import { createHash, randomUUID } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { createRequire } from 'module';
import { createServer as createNetServer } from 'net';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { homedir } from 'os';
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
import { listCanonicalGrants } from '../../../packages/kernel/identity/api/index';
import { resolveRepoPreferredControllerHome } from '../../effects/controller-home';
import {
  readControllerPluginConfig,
  writeControllerPluginConfig,
  type PluginConfigAdapterContext,
} from './config-store';
import { browserActions, browserCapabilities, browserPermissions } from './browser-manifest-surface';
import { executeBrowserActionThroughNode, shouldUseBrowserNodeBridge } from './browser-node-bridge';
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

const BROWSER_PLUGIN_ID = 'browser';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TEXT_CHARS = 20_000;
const DEFAULT_CDP_DISCOVERY_TIMEOUT_MS = 1_500;
const MAX_CDP_DISCOVERY_TIMEOUT_MS = 5_000;

type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle';
type WaitForSelectorState = 'attached' | 'detached' | 'visible' | 'hidden';
type BrowserChannel = 'chromium' | 'chrome' | 'chrome-beta' | 'chrome-dev' | 'chrome-canary';
type BrowserNativeAttachMode = 'auto' | 'disabled';

const CURRENT_BROWSER_CONFIG_SCHEMA_VERSION = 3 as const;
const DEFAULT_USER_BROWSER_CHANNEL: BrowserChannel = 'chrome';
const DEFAULT_USER_NATIVE_BROWSER_CANDIDATES: MacOsBrowserProduct[] = ['chrome', 'vivaldi'];

interface BrowserPluginConfig {
  schemaVersion: 3;
  enabled: boolean;
  provider: 'playwright';
  browserMode?: BrowserMode;
  profileMode?: BrowserProfileMode;
  profileDir?: string;
  profileDirectory?: string;
  browserChannel?: BrowserChannel;
  executablePath?: string;
  cdpEndpoint?: string;
  cdpEndpointCandidates?: string[];
  cdpDiscoveryTimeoutMs?: number;
  cdpAttachFallback?: BrowserCdpAttachFallback;
  nativeAttachMode?: BrowserNativeAttachMode;
  nativeBrowserCandidates?: MacOsBrowserProduct[];
  defaultTimeoutMs?: number;
}

type PersistedBrowserPluginConfig = Partial<Omit<BrowserPluginConfig, 'schemaVersion'>> & {
  schemaVersion?: 1 | 2 | 3;
};

type BrowserSessionInventory = {
  sessions: BrowserSessionInventoryItem[];
  scannedSessionCount: number;
  savedSessionCount: number;
  liveManagedSessionCount: number;
  liveNativeSessionCount: number;
  unverifiedSessionCount: number;
  deadManagedSessionCount: number;
  deadNativeSessionCount: number;
  closedInvalidNativeSessionCount: number;
  failedNativeCleanupCount: number;
  prunedSessionCount: number;
};

interface BrowserActionTarget {
  sessionId: string;
  url: string;
  existingSession?: BrowserSessionState;
  captureAfterAction?: boolean;
}

export function browserExplicitSessionRequiresExistingResource(
  actionId: string,
  explicitSessionId: string | undefined,
  existingSessionPresent: boolean,
): boolean {
  if (!explicitSessionId) return false;
  return actionId === 'navigate' || existingSessionPresent;
}

interface BrowserActionScreenshot {
  path: string;
  relativePath: string;
  bytes: number;
}

interface BrowserProfileSelection {
  profileDir: string;
  profileDirectory?: string;
  selectedProfilePath: string;
}

type BrowserExtensionTargetLike = { url(): string };
type BrowserCdpSessionLike = {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach?(): Promise<void>;
};

function connectNativeBrowserCdp(endpoint: string, timeoutMs: number): Promise<BrowserCdpSessionLike> {
  const boundedTimeoutMs = Math.max(250, Math.min(timeoutMs, 30_000));
  return new Promise<BrowserCdpSessionLike>((resolveSession, rejectSession) => {
    const socket = new WebSocket(endpoint);
    const pending = new Map<
      number,
      {
        resolve(value: unknown): void;
        reject(error: Error): void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    let nextId = 1;
    let connectSettled = false;

    const failPending = (error: Error) => {
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      pending.clear();
    };
    const failConnect = (error: Error) => {
      if (connectSettled) return;
      connectSettled = true;
      clearTimeout(connectTimer);
      rejectSession(error);
    };
    const connectTimer = setTimeout(() => {
      failConnect(new Error(`Browser CDP WebSocket did not open within ${boundedTimeoutMs}ms.`));
      try {
        socket.close();
      } catch {
        /* best-effort bounded cleanup */
      }
    }, boundedTimeoutMs);

    socket.onopen = () => {
      if (connectSettled) return;
      connectSettled = true;
      clearTimeout(connectTimer);
      resolveSession({
        send: (method, params) =>
          new Promise<unknown>((resolveResult, rejectResult) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              rejectResult(new Error(`Browser CDP method ${method} timed out after ${boundedTimeoutMs}ms.`));
            }, boundedTimeoutMs);
            pending.set(id, { resolve: resolveResult, reject: rejectResult, timer });
            try {
              socket.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
            } catch (error) {
              clearTimeout(timer);
              pending.delete(id);
              rejectResult(error instanceof Error ? error : new Error(String(error)));
            }
          }),
        detach: async () => {
          failPending(new Error('Browser CDP session detached.'));
          try {
            socket.close();
          } catch {
            /* best-effort bounded cleanup */
          }
        },
      });
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
      try {
        message = JSON.parse(event.data) as typeof message;
      } catch {
        return;
      }
      if (!Number.isInteger(message.id)) return;
      const request = pending.get(Number(message.id));
      if (!request) return;
      pending.delete(Number(message.id));
      clearTimeout(request.timer);
      if (message.error) {
        request.reject(
          new Error(typeof message.error.message === 'string' ? message.error.message : 'Browser CDP command failed.'),
        );
      } else {
        request.resolve(message.result);
      }
    };
    socket.onerror = () => {
      const error = new Error('Browser CDP WebSocket transport failed.');
      failConnect(error);
      failPending(error);
    };
    socket.onclose = () => {
      const error = new Error('Browser CDP WebSocket transport closed.');
      failConnect(error);
      failPending(error);
    };
  });
}
type BrowserContextLike = {
  pages(): PageLike[];
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
  browser?(): BrowserLike | null;
  serviceWorkers?(): BrowserExtensionTargetLike[];
  backgroundPages?(): BrowserExtensionTargetLike[];
};

type BrowserLike = {
  contexts(): BrowserContextLike[];
  newContext?(): Promise<BrowserContextLike>;
  newBrowserCDPSession?(): Promise<BrowserCdpSessionLike>;
  close?(): Promise<void>;
  disconnect?(): Promise<void> | void;
};

type FrameLike = {
  url(): string;
  name(): string;
  evaluate<T>(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): Promise<T>;
  frameElement?(): Promise<{ boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> }>;
};

type BrowserDownloadLike = {
  suggestedFilename(): string;
  saveAs(path: string): Promise<void>;
  failure?(): Promise<string | null>;
  delete?(): Promise<void>;
};

type PageLike = {
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  reload?(options?: Record<string, unknown>): Promise<unknown>;
  goBack?(options?: Record<string, unknown>): Promise<unknown>;
  title(): Promise<string>;
  url(): string;
  identity?(options?: {
    preferObservedDom?: boolean;
    preferVerifiedActivation?: boolean;
  }): Promise<{ url: string; title: string }>;
  beginAction?(): void;
  content?(): Promise<string>;
  evaluate<T>(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): Promise<T>;
  readText?(selector?: string): Promise<string>;
  screenshot(options: Record<string, unknown>): Promise<Buffer>;
  click(selector: string, options?: Record<string, unknown>): Promise<void>;
  dblclick?(selector: string, options?: Record<string, unknown>): Promise<void>;
  hover?(selector: string, options?: Record<string, unknown>): Promise<void>;
  focus?(selector: string, options?: Record<string, unknown>): Promise<void>;
  fill(selector: string, value: string, options?: Record<string, unknown>): Promise<void>;
  type?(selector: string, text: string, options?: Record<string, unknown>): Promise<void>;
  press(selector: string, key: string, options?: Record<string, unknown>): Promise<void>;
  runMutationSteps?(
    steps: Array<{ index: number; action: 'fill' | 'click' | 'press'; selector: string; text?: string; key?: string }>,
  ): Promise<{
    completed: Array<{ index: number; action: 'fill' | 'click' | 'press'; selector: string; durationMs: number }>;
    failure?: { index: number; action: 'fill' | 'click' | 'press'; selector: string };
  }>;
  selectOption?(selector: string, values: string | string[], options?: Record<string, unknown>): Promise<unknown>;
  check?(selector: string, options?: Record<string, unknown>): Promise<void>;
  uncheck?(selector: string, options?: Record<string, unknown>): Promise<void>;
  waitForSelector(selector: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForLoadState?(state?: string, options?: Record<string, unknown>): Promise<void>;
  waitForEvent?(event: 'download', options?: Record<string, unknown>): Promise<BrowserDownloadLike>;
  frames?(): FrameLike[];
  mainFrame?(): FrameLike;
  locator?(selector: string): { screenshot(options?: Record<string, unknown>): Promise<Buffer> };
  on?(event: string, handler: (...args: unknown[]) => void): void;
  bringToFront?(): Promise<void | { frontmost: boolean; active: boolean }>;
  foregroundState?(): Promise<{ frontmost: boolean; active: boolean }>;
  trustedInput?(input: Record<string, unknown>): Promise<void>;
  mouse?: {
    click(x: number, y: number, options?: { button?: 'left' | 'middle' | 'right'; clickCount?: number }): Promise<void>;
    move(x: number, y: number, options?: { steps?: number }): Promise<void>;
    wheel(deltaX: number, deltaY: number): Promise<void>;
    down(options?: { button?: 'left' | 'middle' | 'right' }): Promise<void>;
    up(options?: { button?: 'left' | 'middle' | 'right' }): Promise<void>;
  };
  keyboard?: { press(key: string): Promise<void>; insertText?(text: string): Promise<void> };
  setInputFiles?: (selector: string, files: string | string[]) => Promise<void>;
  close?(): Promise<void>;
};

type PlaywrightRuntime = {
  chromium: {
    launchPersistentContext(userDataDir: string, options: Record<string, unknown>): Promise<BrowserContextLike>;
    connectOverCDP?(endpointURL: string, options?: Record<string, unknown>): Promise<BrowserLike>;
  };
};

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

interface BrowserPluginRuntimeHooks {
  now(): string;
  moduleAvailable(name: string, repoRoot?: string): boolean;
  loadPlaywright(repoRoot?: string): PlaywrightRuntime;
  fetchJson(url: string, timeoutMs: number): Promise<unknown>;
  activateNativeBrowserApplication(
    input: AssistantPluginActionExecutionInput,
    product: MacOsBrowserProduct,
  ): Promise<void>;
  /** Bounded process inventory used only to reclaim Forge-owned browser profiles. */
  listProcesses(): Array<{ pid: number; command: string }>;
  /** Signal one process; returns false when it already exited. */
  signalProcess(pid: number, signal: NodeJS.Signals): boolean;
  /** Launch one browser process without claiming its lifecycle through Playwright. */
  launchProcess(executable: string, args: string[]): { pid?: number };
  /** Allocate one currently-free loopback TCP port for an immediately following browser launch. */
  allocateLoopbackPort(): Promise<number>;
  /** Open one bounded browser-level CDP session without a Playwright browser/context adapter. */
  connectBrowserCdp(endpoint: string, timeoutMs: number): Promise<BrowserCdpSessionLike>;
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

interface ManagedBrowserContextState {
  repoRoot: string;
  profilePath: string;
  context: BrowserContextLike;
  pagesBySession: Map<string, PageLike>;
}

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

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function requiredFiniteNumber(value: unknown, name: string, min = -100_000, max = 100_000): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `${name} must be a finite number between ${min} and ${max}.`,
      { retryable: false },
    );
  }
  return value;
}

function browserProfileMode(value: unknown): BrowserProfileMode | undefined {
  return value === 'repo_local' || value === 'custom' ? value : undefined;
}

function browserMode(value: unknown): BrowserMode | undefined {
  return value === 'attach_preferred' || value === 'managed_persistent' || value === 'isolated' ? value : undefined;
}

function browserChannel(value: unknown): BrowserChannel | undefined {
  return value === 'chromium' ||
    value === 'chrome' ||
    value === 'chrome-beta' ||
    value === 'chrome-dev' ||
    value === 'chrome-canary'
    ? value
    : undefined;
}

function browserCdpAttachFallback(value: unknown): BrowserCdpAttachFallback | undefined {
  return value === 'managed_persistent' || value === 'fail_closed' ? value : undefined;
}

function browserNativeAttachMode(value: unknown): BrowserNativeAttachMode | undefined {
  return value === 'auto' || value === 'disabled' ? value : undefined;
}

function browserProductList(value: unknown): MacOsBrowserProduct[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value
    .map((entry) => String(entry).trim().toLowerCase())
    .filter((entry): entry is MacOsBrowserProduct => entry === 'chrome' || entry === 'vivaldi');
  return normalized.length > 0 ? Array.from(new Set(normalized)) : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value.map((entry) => String(entry).trim()).filter(Boolean);
  return normalized.length > 0 ? Array.from(new Set(normalized)) : undefined;
}

function defaultProfileDir(repoRoot: string): string {
  return join(browserStateDir(repoRoot, 'profiles'), 'default');
}

function isolatedProfileDir(repoRoot: string, sessionId: string): string {
  return join(browserStateDir(repoRoot, 'profiles'), 'isolated', sessionId.replace(/[^a-zA-Z0-9_-]/g, '_'));
}

function resolveConfiguredPath(repoRoot: string, value: string): string {
  return resolve(repoRoot, value);
}

function resolveProfileSelection(
  repoRoot: string,
  profileDir: string,
  profileDirectory?: string,
): BrowserProfileSelection {
  const selectedProfilePath = resolveConfiguredPath(repoRoot, profileDir);
  if (profileDirectory) {
    return {
      profileDir: selectedProfilePath,
      profileDirectory,
      selectedProfilePath: join(selectedProfilePath, profileDirectory),
    };
  }

  const parent = dirname(selectedProfilePath);
  if (existsSync(join(selectedProfilePath, 'Preferences')) && existsSync(join(parent, 'Local State'))) {
    return {
      profileDir: parent,
      profileDirectory: basename(selectedProfilePath),
      selectedProfilePath,
    };
  }

  return {
    profileDir: selectedProfilePath,
    selectedProfilePath,
  };
}

function normalizeConfig(raw: PersistedBrowserPluginConfig): BrowserPluginConfig {
  const normalizedProfileDir = stringValue(raw.profileDir);
  const normalizedExecutablePath = stringValue(raw.executablePath);
  const normalizedBrowserChannel = browserChannel(raw.browserChannel);
  return {
    schemaVersion: CURRENT_BROWSER_CONFIG_SCHEMA_VERSION,
    enabled: raw.enabled === true,
    provider: 'playwright',
    browserMode: browserMode(raw.browserMode) ?? 'attach_preferred',
    profileMode: browserProfileMode(raw.profileMode) ?? (normalizedProfileDir ? 'custom' : 'repo_local'),
    profileDir: normalizedProfileDir,
    profileDirectory: stringValue(raw.profileDirectory),
    browserChannel: normalizedBrowserChannel ?? (normalizedExecutablePath ? undefined : DEFAULT_USER_BROWSER_CHANNEL),
    executablePath: normalizedExecutablePath,
    cdpEndpoint: stringValue(raw.cdpEndpoint),
    cdpEndpointCandidates: stringList(raw.cdpEndpointCandidates)?.slice(0, MAX_BROWSER_CDP_ENDPOINT_CANDIDATES),
    cdpDiscoveryTimeoutMs:
      typeof raw.cdpDiscoveryTimeoutMs === 'number'
        ? Math.min(
            positiveNumber(raw.cdpDiscoveryTimeoutMs, DEFAULT_CDP_DISCOVERY_TIMEOUT_MS),
            MAX_CDP_DISCOVERY_TIMEOUT_MS,
          )
        : undefined,
    cdpAttachFallback: browserCdpAttachFallback(raw.cdpAttachFallback) ?? 'fail_closed',
    nativeAttachMode: browserNativeAttachMode(raw.nativeAttachMode) ?? 'auto',
    nativeBrowserCandidates: browserProductList(raw.nativeBrowserCandidates) ?? [
      ...DEFAULT_USER_NATIVE_BROWSER_CANDIDATES,
    ],
    defaultTimeoutMs:
      typeof raw.defaultTimeoutMs === 'number' ? positiveNumber(raw.defaultTimeoutMs, DEFAULT_TIMEOUT_MS) : undefined,
  };
}

function migrateLegacyRepositoryConfig(raw: PersistedBrowserPluginConfig): PersistedBrowserPluginConfig {
  if (raw.schemaVersion === CURRENT_BROWSER_CONFIG_SCHEMA_VERSION) return raw;
  // v1 legacy managed profiles were an implicit route to a fresh browser.
  // Migrate that default to the existing signed-in native browser; preserve
  // explicit v2 managed configurations as separate scripting capabilities.
  const legacyV1 = raw.schemaVersion === 1;
  return {
    ...raw,
    schemaVersion: CURRENT_BROWSER_CONFIG_SCHEMA_VERSION,
    browserMode: legacyV1 ? 'attach_preferred' : (browserMode(raw.browserMode) ?? 'attach_preferred'),
    cdpAttachFallback: legacyV1 ? 'fail_closed' : (raw.cdpAttachFallback ?? 'fail_closed'),
    nativeAttachMode: legacyV1 ? 'auto' : (raw.nativeAttachMode ?? 'auto'),
    ...(legacyV1
      ? {
          profileMode: 'repo_local' as const,
          profileDir: undefined,
          profileDirectory: undefined,
          browserChannel: DEFAULT_USER_BROWSER_CHANNEL,
          nativeBrowserCandidates: [...DEFAULT_USER_NATIVE_BROWSER_CANDIDATES],
        }
      : {}),
  };
}

export function normalizeLegacyBrowserConfig(raw: unknown): BrowserPluginConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('PLUGIN_CONFIG_MIGRATION_INVALID: browser config must be an object');
  }
  const parsed = raw as PersistedBrowserPluginConfig;
  if (![1, 2, 3].includes(parsed.schemaVersion as number)) {
    throw new Error('PLUGIN_CONFIG_MIGRATION_INVALID: unsupported browser schemaVersion');
  }
  const migrated = normalizeConfig(migrateLegacyRepositoryConfig(parsed));
  const errors = validateConfig(migrated);
  if (errors.length) throw new Error(`PLUGIN_CONFIG_MIGRATION_INVALID: ${errors[0]}`);
  return migrated;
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

function parsedAbsoluteUrl(value: unknown): { raw: string; parsed: URL } {
  const raw = stringValue(value);
  if (!raw) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'url is required.', { retryable: false });
  try {
    return { raw, parsed: new URL(raw) };
  } catch {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'url must be absolute.', { retryable: false });
  }
}

function unsupportedUrlProtocol(value: unknown, raw: string, protocol: string): never {
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    `Only http and https URLs are supported; observed protocol: ${protocol}`,
    {
      retryable: false,
      details: {
        observedProtocol: protocol,
        inputType: typeof value,
        inputLength: raw.length,
      },
    },
  );
}

function normalizedUrl(value: unknown): string {
  const { raw, parsed } = parsedAbsoluteUrl(value);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') unsupportedUrlProtocol(value, raw, parsed.protocol);
  return parsed.toString();
}

function normalizedExplicitNativeAdoptionUrl(value: unknown): string {
  const { raw, parsed } = parsedAbsoluteUrl(value);
  if (!['https:', 'http:', 'chrome:', 'vivaldi:'].includes(parsed.protocol))
    unsupportedUrlProtocol(value, raw, parsed.protocol);
  return parsed.toString();
}

function browserInternalUrlProduct(value: unknown): MacOsBrowserProduct | undefined {
  const { parsed } = parsedAbsoluteUrl(value);
  return parsed.protocol === 'chrome:' ? 'chrome' : parsed.protocol === 'vivaldi:' ? 'vivaldi' : undefined;
}

function explicitNativeAdoptionUrlsMatch(
  requestedValue: unknown,
  observedValue: unknown,
  product: MacOsBrowserProduct,
): boolean {
  const requestedUrl = normalizedExplicitNativeAdoptionUrl(requestedValue);
  const observedUrl = normalizedExplicitNativeAdoptionUrl(observedValue);
  if (comparableUrl(requestedUrl) === comparableUrl(observedUrl)) return true;
  return (
    product === 'vivaldi' &&
    requestedUrl === 'vivaldi:bookmarks' &&
    comparableUrl(observedUrl) === comparableUrl('chrome://bookmarks/')
  );
}

function isExplicitNativeUserOwnedSession(session: BrowserSessionState): boolean {
  return (
    session.browser?.provider === 'macos-apple-events' &&
    session.browser.tab?.ownership === 'user_owned' &&
    (session.browser.browserProduct === 'chrome' || session.browser.browserProduct === 'vivaldi')
  );
}

function normalizedSavedSessionUrl(session: BrowserSessionState): string {
  return isExplicitNativeUserOwnedSession(session)
    ? normalizedExplicitNativeAdoptionUrl(session.url)
    : normalizedUrl(session.url);
}

function waitUntil(value: unknown): WaitUntil {
  return value === 'load' || value === 'networkidle' || value === 'domcontentloaded' ? value : 'domcontentloaded';
}

function waitForSelectorState(value: unknown): WaitForSelectorState {
  return value === 'attached' || value === 'detached' || value === 'hidden' || value === 'visible' ? value : 'visible';
}

function parseProfileModeInput(value: unknown): BrowserProfileMode | undefined {
  if (value === undefined) return undefined;
  const parsed = browserProfileMode(value);
  if (parsed) return parsed;
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'profile_mode must be repo_local or custom.', {
    retryable: false,
  });
}

function parseBrowserModeInput(value: unknown): BrowserMode | undefined {
  if (value === undefined) return undefined;
  const parsed = browserMode(value);
  if (parsed) return parsed;
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    'browser_mode must be attach_preferred, managed_persistent, or isolated.',
    { retryable: false },
  );
}

function parseBrowserChannelInput(value: unknown): BrowserChannel | undefined {
  if (value === undefined) return undefined;
  const parsed = browserChannel(value);
  if (parsed) return parsed;
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    'browser_channel must be chromium, chrome, chrome-beta, chrome-dev, or chrome-canary.',
    { retryable: false },
  );
}

function parseCdpAttachFallbackInput(value: unknown): BrowserCdpAttachFallback | undefined {
  if (value === undefined) return undefined;
  const parsed = browserCdpAttachFallback(value);
  if (parsed) return parsed;
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    'cdp_attach_fallback must be managed_persistent or fail_closed.',
    { retryable: false },
  );
}

function parseNativeAttachModeInput(value: unknown): BrowserNativeAttachMode | undefined {
  if (value === undefined) return undefined;
  const parsed = browserNativeAttachMode(value);
  if (parsed) return parsed;
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'native_attach_mode must be auto or disabled.', {
    retryable: false,
  });
}

function parseNativeBrowserCandidatesInput(value: unknown): MacOsBrowserProduct[] | undefined {
  if (value === undefined) return undefined;
  const parsed = browserProductList(value);
  if (parsed) return parsed;
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    'native_browser_candidates must contain chrome and/or vivaldi.',
    { retryable: false },
  );
}

function effectiveBrowserActionConfig(
  config: BrowserPluginConfig,
  args: Record<string, unknown>,
  existingSession?: BrowserSessionState,
): BrowserPluginConfig {
  const explicitBrowserMode = parseBrowserModeInput(args.browser_mode);
  // `mode` is the session's pinned request; `activeMode` may differ when
  // attach_preferred legitimately resolved to a managed provider fallback.
  const savedMode = existingSession?.browser?.mode ?? existingSession?.browser?.activeMode;
  if (explicitBrowserMode && savedMode && explicitBrowserMode !== savedMode) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_SESSION_PROVIDER_MISMATCH',
      'An existing Browser session cannot switch browser modes. Create a new explicitly authorized session for a different browser environment.',
      {
        retryable: false,
        details: { sessionId: existingSession?.sessionId, savedMode, requestedMode: explicitBrowserMode },
      },
    );
  }
  const explicitNativeBrowserCandidates = parseNativeBrowserCandidatesInput(args.native_browser_candidates);
  const existingNativeProduct =
    existingSession?.browser?.provider === 'macos-apple-events' ? existingSession.browser.browserProduct : undefined;
  if (
    existingNativeProduct &&
    explicitNativeBrowserCandidates &&
    !explicitNativeBrowserCandidates.includes(existingNativeProduct)
  ) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'native_browser_candidates cannot switch browser products for an existing native browser session.',
      {
        retryable: false,
        details: {
          sessionId: existingSession?.sessionId,
          browserProduct: existingNativeProduct,
          nativeBrowserCandidates: explicitNativeBrowserCandidates,
        },
      },
    );
  }
  const savedNativeBrowserCandidates =
    existingSession?.browser?.provider === 'macos-apple-events'
      ? (existingSession.browser.nativeBrowserCandidates ??
        (existingNativeProduct ? [existingNativeProduct] : undefined))
      : undefined;
  return {
    ...config,
    browserMode: explicitBrowserMode ?? existingSession?.browser?.mode ?? config.browserMode,
    cdpAttachFallback: parseCdpAttachFallbackInput(args.cdp_attach_fallback) ?? config.cdpAttachFallback,
    nativeAttachMode: parseNativeAttachModeInput(args.native_attach_mode) ?? config.nativeAttachMode,
    nativeBrowserCandidates:
      explicitNativeBrowserCandidates ?? savedNativeBrowserCandidates ?? config.nativeBrowserCandidates,
  };
}

function cdpEndpoints(config: BrowserPluginConfig): string[] {
  return Array.from(
    new Set(
      [...(config.cdpEndpoint ? [config.cdpEndpoint] : []), ...(config.cdpEndpointCandidates ?? [])]
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ).slice(0, MAX_BROWSER_CDP_ENDPOINT_CANDIDATES);
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function cdpEndpointValidationError(endpoint: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return `Invalid CDP endpoint URL: ${endpoint}`;
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    return `CDP endpoint must use http, https, ws, or wss: ${endpoint}`;
  }
  if (parsed.username || parsed.password) {
    return `CDP endpoint must not contain credentials: ${endpoint}`;
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    return `CDP endpoint must be loopback-only: ${endpoint}`;
  }
  return undefined;
}

function validateConfig(config: BrowserPluginConfig): string[] {
  const errors: string[] = [];
  const endpoints = cdpEndpoints(config);
  if (config.profileMode === 'custom' && !config.profileDir) {
    errors.push('profileDir is required when profileMode is custom.');
  }
  if (config.profileMode !== 'custom' && config.profileDirectory) {
    errors.push('profileDirectory requires profileMode=custom.');
  }
  if (config.browserChannel && config.browserChannel !== 'chromium' && config.executablePath) {
    errors.push('browserChannel and executablePath cannot both be set.');
  }
  if (endpoints.length > MAX_BROWSER_CDP_ENDPOINT_CANDIDATES) {
    errors.push(`At most ${MAX_BROWSER_CDP_ENDPOINT_CANDIDATES} CDP endpoint candidates are supported.`);
  }
  for (const endpoint of endpoints) {
    const error = cdpEndpointValidationError(endpoint);
    if (error) errors.push(error);
  }
  if (config.browserMode === 'attach_preferred') {
    if (endpoints.length > 1) errors.push('One Browser attach capability may bind only one CDP endpoint.');
    if (config.cdpAttachFallback === 'managed_persistent')
      errors.push('Managed Browser is an explicit browser_mode, never an attach fallback.');
    // The configured list is discovery scope; execution must bind exactly one
    // provider from the actual tab/product evidence, never select by fallback.
  }
  return errors;
}

function configWarnings(config: BrowserPluginConfig): string[] {
  const warnings: string[] = [];
  if (config.profileMode === 'custom') {
    warnings.push(
      'Custom profile mode uses the configured browser profile directly. If the browser reports the profile is in use, fully close the matching browser instance first.',
    );
    if (!config.executablePath && (config.browserChannel ?? 'chromium') === 'chromium') {
      warnings.push(
        'Custom profile mode is more reliable with an explicit Chrome channel or executable path that matches the selected profile format.',
      );
    }
  }
  if (
    config.browserMode === 'attach_preferred' &&
    cdpEndpoints(config).length === 0 &&
    config.nativeAttachMode === 'auto'
  ) {
    warnings.push(
      'Native browser attach is the single selected provider; CDP and managed browsers are not automatic alternatives.',
    );
  }
  if (config.browserMode === 'isolated') {
    warnings.push(
      'browserMode=isolated uses a per-session repo-local profile and will not share the default browser profile.',
    );
  }
  return warnings;
}

function truncateText(value: string, maxChars: number): Record<string, unknown> {
  const clean = value
    .replace(/[\t\r ]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    text: clean.slice(0, maxChars),
    truncated: clean.length > maxChars,
    charCount: clean.length,
  };
}

function sessionIdFor(url: string): string {
  const digest = createHash('sha256').update(`${Date.now()}:${randomUUID()}:${url}`).digest('hex').slice(0, 16);
  return `browser_${digest}`;
}

function requiredString(value: unknown, field: string): string {
  const normalized = stringValue(value);
  if (!normalized) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${field} is required.`, { retryable: false });
  }
  return normalized;
}

function openShadowSelectorParts(selector: string): string[] {
  return selector
    .split(/\s*>>>\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function openShadowSelectorExpression(selector: string, all = false): string {
  const parts = openShadowSelectorParts(selector);
  if (parts.length <= 1) {
    return all
      ? `Array.from(document.querySelectorAll(${JSON.stringify(selector)}))`
      : `document.querySelector(${JSON.stringify(selector)})`;
  }
  return `(() => {
    const parts = ${JSON.stringify(parts)};
    let root = document;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const host = root.querySelector(parts[index]);
      if (!host || !host.shadowRoot) return ${all ? '[]' : 'null'};
      root = host.shadowRoot;
    }
    return ${all ? 'Array.from(root.querySelectorAll(parts[parts.length - 1]))' : 'root.querySelector(parts[parts.length - 1])'};
  })()`;
}

function scriptText(selector?: string): string {
  if (!selector) {
    return 'document.body ? document.body.innerText : (document.documentElement ? document.documentElement.textContent : "")';
  }
  return `(() => { const el = ${openShadowSelectorExpression(selector)}; return el ? (el.innerText || el.textContent || '') : ''; })()`;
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

interface BrowserTabInventoryEntry {
  index: number;
  key: string;
  url: string;
  title?: string;
  ownerToken?: string;
}

interface BrowserConnectionSummary {
  requestedMode: BrowserMode;
  mode: BrowserMode;
  provider: 'playwright-cdp' | 'playwright-persistent-context' | 'macos-apple-events';
  attached: boolean;
  endpoint?: string;
  browserVersion?: string;
  browserProduct?: MacOsBrowserProduct;
  nativeBrowserCandidates?: MacOsBrowserProduct[];
  fallback?: BrowserConnectionFallback;
  profile?: {
    profileMode?: BrowserProfileMode;
    profileDirectory?: string;
    selectedProfilePath: string;
  };
  tab?: BrowserTabResumeState;
  tabInventory?: BrowserTabInventoryEntry[];
  sessionResume?: BrowserSessionResumeDiagnostic;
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

interface BrowserOpenHandle {
  page: PageLike;
  diagnostics: PageDiagnostics;
  connection: BrowserConnectionSummary;
  close(): Promise<void>;
}

interface PageDiagnostics {
  consoleErrors: Array<{ type: string; text: string }>;
  failedRequests: Array<{ url: string; method?: string; status?: number; failure?: string }>;
  navigation?: { url: string; status?: number };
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

function comparableUrl(value: string): string {
  try {
    return new URL(value).toString();
  } catch {
    return value;
  }
}

export function nativeReplacementUrlMatchesTarget(requestedUrl: string, actualUrl: string): boolean {
  if (comparableUrl(actualUrl) === comparableUrl(requestedUrl)) return true;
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

function cdpDiscoveryTimeout(config: BrowserPluginConfig): number {
  return Math.min(config.cdpDiscoveryTimeoutMs ?? DEFAULT_CDP_DISCOVERY_TIMEOUT_MS, MAX_CDP_DISCOVERY_TIMEOUT_MS);
}

/** Probe browser metadata, but keep the configured endpoint as Playwright's connection input.
 * Playwright must negotiate HTTP-to-WebSocket itself; the discovered URL is for raw CDP consumers.
 */
async function discoverCdpEndpoint(endpoint: string, timeoutMs: number): Promise<CdpAttachAttempt> {
  const parsed = new URL(endpoint);
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') return { endpoint, discoveredEndpoint: endpoint };
  const probeUrl = new URL('/json/version', parsed.origin).toString();
  const body = (await runtimeHooks.fetchJson(probeUrl, timeoutMs)) as {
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

async function waitForCdpEndpoint(endpoint: string, timeoutMs: number): Promise<CdpAttachAttempt> {
  const deadline = Date.now() + Math.max(250, timeoutMs);
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await discoverCdpEndpoint(endpoint, Math.max(100, Math.min(500, deadline - Date.now())));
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

async function browserCdpExtensionTarget(
  session: BrowserCdpSessionLike,
  extensionId: string,
): Promise<string | undefined> {
  const response = (await session.send('Target.getTargets')) as { targetInfos?: Array<{ url?: unknown }> };
  const prefix = `chrome-extension://${extensionId}/`;
  return (response.targetInfos ?? [])
    .map((target) => (typeof target.url === 'string' ? target.url : ''))
    .find((url) => url.startsWith(prefix));
}

async function waitForBrowserCdpExtensionTarget(
  session: BrowserCdpSessionLike,
  extensionId: string,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 250), 10_000);
  while (Date.now() <= deadline) {
    const target = await browserCdpExtensionTarget(session, extensionId);
    if (target) return target;
    await delay(100);
  }
  throw new AssistantPluginError(
    'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
    'Browser-level CDP did not expose an exact runtime target for the requested extension id.',
    {
      retryable: true,
      details: { extensionId },
    },
  );
}

function launchOptionsForRepo(
  repoRoot: string,
  config: BrowserPluginConfig,
  profile: BrowserProfileSelection,
): Record<string, unknown> {
  const extensionPaths = [...(managedExtensionPaths.get(managedContextKey(profile)) ?? [])].sort();
  const args = [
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
    viewport: { width: 1280, height: 900 },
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

function managedContextKey(profile: BrowserProfileSelection): string {
  return resolve(profile.selectedProfilePath);
}

async function evictManagedContext(key: string): Promise<void> {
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
export function reclaimOrphanedIsolatedBrowserProfiles(input: { profileRoots: readonly string[]; graceMs?: number }): {
  terminated: number;
  details: string[];
} {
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
  for (const entry of runtimeHooks.listProcesses()) {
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
    runtimeHooks.signalProcess(target.pid, 'SIGTERM');
    details.push(`SIGTERM ${target.pid} ${target.profileDir}`);
    terminated += 1;
  }
  if (graceMs > 0 && targets.length > 0) {
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      const remaining = new Set(
        targets
          .filter((target) =>
            runtimeHooks
              .listProcesses()
              .some((entry) => entry.pid === target.pid && !entry.command.includes('--type=')),
          )
          .map((target) => target.pid),
      );
      if (remaining.size === 0) break;
      sleepSyncMs(50);
    }
    for (const target of targets) {
      const alive = runtimeHooks
        .listProcesses()
        .some((entry) => entry.pid === target.pid && !entry.command.includes('--type='));
      if (!alive) continue;
      runtimeHooks.signalProcess(target.pid, 'SIGKILL');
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

async function closeManagedContextsForRepo(repoRoot: string, options: { strict?: boolean } = {}): Promise<void> {
  const canonicalRoot = resolve(repoRoot);
  // Explicit session cleanup must also retire a browser whose session record is
  // gone; otherwise the profile stays locked by a process nothing owns.
  reclaimOrphanedIsolatedBrowserProfiles({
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

async function managedContextState(
  runtime: PlaywrightRuntime,
  repoRoot: string,
  config: BrowserPluginConfig,
  profile: BrowserProfileSelection,
): Promise<ManagedBrowserContextState> {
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
      launchOptionsForRepo(repoRoot, config, profile),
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
  state: ManagedBrowserContextState,
  target: BrowserActionTarget,
  options: { allowReplacement?: boolean } = {},
) {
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

async function runtimeManagedPageForSession(
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): Promise<{ page: PageLike; profile: BrowserProfileSelection } | undefined> {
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

async function closeManagedSessionPage(
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): Promise<boolean> {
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

async function closeAttachedCdpSessionPage(
  repoRoot: string,
  config: BrowserPluginConfig,
  session: BrowserSessionState,
): Promise<boolean> {
  const tab = session.browser?.tab;
  if (session.browser?.provider !== 'playwright-cdp' || tab?.ownership !== 'plugin_owned' || !tab.ownerToken)
    return false;
  const handle = await browserLevelCdp(repoRoot, config);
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
  runtime: PlaywrightRuntime,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
  activeMode: BrowserMode,
  requestedMode: BrowserMode,
  fallback?: BrowserConnectionFallback,
): Promise<BrowserOpenHandle> {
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
    managedState = await managedContextState(runtime, repoRoot, config, profile);
    context = managedState.context;
    try {
      selected = await selectManagedSessionPage(managedState, target, { allowReplacement: !requireExistingResource });
    } catch (error) {
      if (requireExistingResource) {
        if (allowManagedSessionRehydrate && managedContextWasMissing) await evictManagedContext(persistentKey);
        throw error;
      }
      await evictManagedContext(persistentKey);
      assertBrowserProfileAvailable(repoRoot, profile.selectedProfilePath);
      managedState = await managedContextState(runtime, repoRoot, config, profile);
      context = managedState.context;
      selected = await selectManagedSessionPage(managedState, target);
    }
  } else {
    context = await runtime.chromium.launchPersistentContext(
      profile.profileDir,
      launchOptionsForRepo(repoRoot, config, profile),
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

const FORGE_NATIVE_MESSAGING_DECLARATION = 'forge-native-messaging-host.json';
interface ManagedNativeMessagingHost {
  name: string;
  manifest: string;
}
interface BrowserExtensionInfo {
  id: string;
  name?: string;
  version?: string;
  path: string;
  enabled: boolean;
}

function pathWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function unpackedExtensionPath(input: AssistantPluginActionExecutionInput): {
  path: string;
  expectedId?: string;
  nativeHost?: ManagedNativeMessagingHost;
} {
  const requested = requiredString(input.args.extension_path, 'extension_path');
  if (!isAbsolute(requested))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'extension_path must be absolute.', {
      retryable: false,
    });
  if (!existsSync(requested) || !statSync(requested).isDirectory()) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'extension_path must reference an existing directory.',
      { retryable: false },
    );
  }
  const realPath = realpathSync(requested);
  const trustedRoots = [realpathSync(input.repoRoot)];
  const controllerBrowserRoot = join(resolve(input.controllerHome), 'supervisor', 'browser-adapter');
  if (existsSync(controllerBrowserRoot)) trustedRoots.push(realpathSync(controllerBrowserRoot));
  if (!trustedRoots.some((root) => pathWithin(root, realPath))) {
    throw new AssistantPluginError(
      'PLUGIN_POLICY_BLOCKED',
      'Unpacked extensions must resolve inside the repository or Controller-owned browser-adapter root.',
      { retryable: false },
    );
  }
  const manifestPath = join(realPath, 'manifest.json');
  if (
    !existsSync(manifestPath) ||
    !statSync(manifestPath).isFile() ||
    !pathWithin(realPath, realpathSync(manifestPath))
  ) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Unpacked extension requires a regular manifest.json inside the extension directory.',
      { retryable: false },
    );
  }
  let manifest: { key?: unknown };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { key?: unknown };
  } catch {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'Unpacked extension manifest.json must contain valid JSON.',
      { retryable: false },
    );
  }
  let expectedId: string | undefined;
  if (typeof manifest.key === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(manifest.key.trim())) {
    const bytes = Buffer.from(manifest.key.trim(), 'base64');
    if (bytes.length > 0)
      expectedId = createHash('sha256')
        .update(bytes)
        .digest('hex')
        .slice(0, 32)
        .replace(/[0-9a-f]/g, (nibble) => String.fromCharCode(97 + Number.parseInt(nibble, 16)));
  }
  const declarationPath = join(realPath, FORGE_NATIVE_MESSAGING_DECLARATION);
  let nativeHost: ManagedNativeMessagingHost | undefined;
  if (existsSync(declarationPath)) {
    if (!expectedId || !statSync(declarationPath).isFile() || !pathWithin(realPath, realpathSync(declarationPath))) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Managed native messaging declaration requires a regular file and stable extension manifest key.',
        { retryable: false },
      );
    }
    let declaration: {
      name?: unknown;
      description?: unknown;
      path?: unknown;
      type?: unknown;
      allowed_origins?: unknown;
    };
    try {
      declaration = JSON.parse(readFileSync(declarationPath, 'utf8')) as typeof declaration;
    } catch {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'forge-native-messaging-host.json must contain valid JSON.',
        { retryable: false },
      );
    }
    const name = typeof declaration.name === 'string' ? declaration.name.trim() : '';
    const hostPath = typeof declaration.path === 'string' ? declaration.path.trim() : '';
    const expectedOrigin = `chrome-extension://${expectedId}/`;
    if (
      !/^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/.test(name) ||
      declaration.type !== 'stdio' ||
      !isAbsolute(hostPath) ||
      !Array.isArray(declaration.allowed_origins) ||
      declaration.allowed_origins.length !== 1 ||
      declaration.allowed_origins[0] !== expectedOrigin
    ) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Managed native messaging declaration must bind one valid host name, stdio transport, absolute executable, and the exact stable extension origin.',
        { retryable: false },
      );
    }
    if (!existsSync(hostPath) || !statSync(hostPath).isFile()) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Managed native messaging host executable must exist as a regular file.',
        { retryable: false },
      );
    }
    const realHostPath = realpathSync(hostPath);
    if (!trustedRoots.some((root) => pathWithin(root, realHostPath))) {
      throw new AssistantPluginError(
        'PLUGIN_POLICY_BLOCKED',
        'Managed native messaging host executable must resolve inside an already trusted extension, repository, or Controller browser-adapter root.',
        { retryable: false },
      );
    }
    if (process.platform !== 'win32' && (statSync(realHostPath).mode & 0o111) === 0) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'Managed native messaging host must be executable.',
        { retryable: false },
      );
    }
    nativeHost = {
      name,
      manifest: `${JSON.stringify(
        {
          name,
          description: typeof declaration.description === 'string' ? declaration.description.slice(0, 512) : '',
          path: realHostPath,
          type: 'stdio',
          allowed_origins: [expectedOrigin],
        },
        null,
        2,
      )}\n`,
    };
  }
  return { path: realPath, expectedId, nativeHost };
}

function projectManagedNativeMessagingHost(profileDir: string, host: ManagedNativeMessagingHost | undefined): boolean {
  if (!host) return false;
  const root = join(profileDir, 'NativeMessagingHosts');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = join(root, `${host.name}.json`);
  if (existsSync(target) && readFileSync(target, 'utf8') === host.manifest) return false;
  const temporary = `${target}.${randomUUID().slice(0, 12)}.tmp`;
  writeFileSync(temporary, host.manifest, { mode: 0o600 });
  renameSync(temporary, target);
  return true;
}

function extensionTargets(context: BrowserContextLike): string[] {
  return [...(context.serviceWorkers?.() ?? []), ...(context.backgroundPages?.() ?? [])].map((target) => target.url());
}

async function waitForManagedExtension(
  context: BrowserContextLike,
  extensionId: string,
  timeoutMs: number,
): Promise<string> {
  const prefix = `chrome-extension://${extensionId}/`;
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 250), 10_000);
  while (Date.now() <= deadline) {
    const url = extensionTargets(context).find((candidate) => candidate.startsWith(prefix));
    if (url) return url;
    await delay(100);
  }
  throw new AssistantPluginError(
    'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
    'Managed browser did not expose an exact runtime target for the requested extension id.',
    { retryable: true, details: { extensionId } },
  );
}

async function browserLevelCdp(
  repoRoot: string,
  config: BrowserPluginConfig,
): Promise<{ browser: BrowserLike; session: BrowserCdpSessionLike; endpoint: string } | undefined> {
  if (cdpEndpoints(config).length === 0 || !runtimeHooks.moduleAvailable('playwright', repoRoot)) return undefined;
  const runtime = runtimeHooks.loadPlaywright(repoRoot);
  const connectOverCDP = runtime.chromium.connectOverCDP;
  if (typeof connectOverCDP !== 'function') return undefined;
  for (const endpoint of cdpEndpoints(config)) {
    try {
      const discovered = await discoverCdpEndpoint(endpoint, cdpDiscoveryTimeout(config));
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

async function closeBrowserLevelCdp(handle: { browser: BrowserLike; session: BrowserCdpSessionLike }): Promise<void> {
  await handle.session.detach?.().catch(() => undefined);
  if (handle.browser.disconnect) await Promise.resolve(handle.browser.disconnect()).catch(() => undefined);
  else if (handle.browser.close) await handle.browser.close().catch(() => undefined);
}

async function cdpExtensionList(
  repoRoot: string,
  config: BrowserPluginConfig,
): Promise<{ provider: string; endpoint: string; extensions: BrowserExtensionInfo[] } | undefined> {
  const handle = await browserLevelCdp(repoRoot, config);
  if (!handle) return undefined;
  try {
    const result = (await handle.session.send('Extensions.getExtensions')) as { extensions?: BrowserExtensionInfo[] };
    return {
      provider: 'playwright-cdp',
      endpoint: handle.endpoint,
      extensions: Array.isArray(result.extensions) ? result.extensions : [],
    };
  } finally {
    await closeBrowserLevelCdp(handle);
  }
}

async function loadAndVerifyUnpackedExtension(
  session: BrowserCdpSessionLike,
  extensionPath: string,
  expectedId: string | undefined,
  enableInIncognito: boolean,
): Promise<BrowserExtensionInfo> {
  const loaded = (await session.send('Extensions.loadUnpacked', {
    path: extensionPath,
    ...(enableInIncognito ? { enableInIncognito: true } : {}),
  })) as { id?: string };
  const id = typeof loaded.id === 'string' && loaded.id.trim() ? loaded.id.trim() : undefined;
  if (!id)
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
      'Browser did not return an extension id after loadUnpacked.',
      { retryable: true },
    );
  if (expectedId && id !== expectedId) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
      'Browser returned an unpacked extension id that does not match the manifest-derived stable id.',
      {
        retryable: false,
        details: { extensionId: id, expectedExtensionId: expectedId },
      },
    );
  }
  const listed = (await session.send('Extensions.getExtensions')) as { extensions?: BrowserExtensionInfo[] };
  const exact = (listed.extensions ?? []).find((entry) => {
    if (entry.id !== id || entry.enabled !== true) return false;
    try {
      return realpathSync(entry.path) === extensionPath;
    } catch {
      return false;
    }
  });
  if (!exact)
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_POSTCONDITION_FAILED',
      'Browser did not verify the exact enabled unpacked extension id/path after loadUnpacked.',
      { retryable: true, details: { extensionId: id } },
    );
  return exact;
}

function customVivaldiExtensionInstall(
  config: BrowserPluginConfig,
  repoRoot: string,
): { executable: string } | undefined {
  if (config.profileMode !== 'custom' || !config.executablePath) return undefined;
  const executable = resolveConfiguredPath(repoRoot, config.executablePath);
  return basename(executable).toLowerCase() === 'vivaldi' ? { executable } : undefined;
}

function processUsesUserDataDir(command: string, profileDir: string): boolean {
  const expected = resolve(profileDir);
  const forms = [`--user-data-dir=${expected}`, `--user-data-dir="${expected}"`, `--user-data-dir='${expected}'`];
  return forms.some((form) => {
    const index = command.indexOf(form);
    if (index < 0) return false;
    const next = command[index + form.length];
    return next === undefined || /\s/.test(next);
  });
}

function exactCustomVivaldiProfileOwner(
  executable: string,
  profile: BrowserProfileSelection,
): { pid: number; command: string } | undefined {
  let lockTarget: string;
  try {
    lockTarget = readlinkSync(join(profile.profileDir, 'SingletonLock'));
  } catch {
    return undefined;
  }
  const pidText = /(?:^|-)(\d+)$/.exec(lockTarget.trim())?.[1];
  const pid = pidText ? Number(pidText) : 0;
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const process = runtimeHooks.listProcesses().find((entry) => entry.pid === pid && !entry.command.includes('--type='));
  if (!process || !process.command.includes(executable)) return undefined;
  const hasExplicitProfileDir = process.command.includes('--user-data-dir=');
  if (hasExplicitProfileDir) {
    if (!processUsesUserDataDir(process.command, profile.profileDir)) return undefined;
  } else {
    const defaultVivaldiProfileDir = resolve(join(homedir(), 'Library', 'Application Support', 'Vivaldi'));
    if (resolve(profile.profileDir) !== defaultVivaldiProfileDir) return undefined;
  }
  return process;
}

async function gracefullyRestartExactCustomVivaldiOwner(
  executable: string,
  profile: BrowserProfileSelection,
  timeoutMs: number,
): Promise<{ restarted: boolean; pid?: number }> {
  const owner = exactCustomVivaldiProfileOwner(executable, profile);
  if (!owner) return { restarted: false };
  runtimeHooks.signalProcess(owner.pid, 'SIGTERM');
  const deadline = Date.now() + Math.max(500, Math.min(timeoutMs, 10_000));
  while (Date.now() < deadline) {
    const alive = runtimeHooks
      .listProcesses()
      .some((entry) => entry.pid === owner.pid && !entry.command.includes('--type='));
    if (!alive) return { restarted: true, pid: owner.pid };
    await delay(50);
  }
  throw new AssistantPluginError(
    'PLUGIN_BROWSER_PROFILE_IN_USE',
    'The exact Vivaldi custom-profile owner did not exit after a bounded graceful restart request.',
    {
      retryable: true,
      details: { pid: owner.pid, profileDir: profile.profileDir },
    },
  );
}

async function installExtensionThroughCustomVivaldiCdpPort(
  input: AssistantPluginActionExecutionInput,
  config: BrowserPluginConfig,
  profile: BrowserProfileSelection,
  extensionPath: string,
  expectedId: string,
): Promise<Record<string, unknown>> {
  const vivaldi = customVivaldiExtensionInstall(config, input.repoRoot);
  if (!vivaldi) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
      'Custom Vivaldi unpacked-extension install requires the configured Vivaldi executable.',
      { retryable: true },
    );
  }
  const timeoutMs = positiveNumber(input.args.timeout_ms, config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
  await gracefullyRestartExactCustomVivaldiOwner(vivaldi.executable, profile, timeoutMs);
  const port = await runtimeHooks.allocateLoopbackPort();
  const endpoint = `http://127.0.0.1:${port}`;
  const args = [
    `--user-data-dir=${profile.profileDir}`,
    ...(profile.profileDirectory ? [`--profile-directory=${profile.profileDirectory}`] : []),
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  const launched = runtimeHooks.launchProcess(vivaldi.executable, args);
  const pid = launched.pid;
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
      'Vivaldi launcher did not return a process identity for bounded cleanup.',
      { retryable: true },
    );
  }
  let session: BrowserCdpSessionLike | undefined;
  let keepBrowser = false;
  try {
    const discovered = await waitForCdpEndpoint(endpoint, timeoutMs);
    const browserEndpoint = discovered.discoveredEndpoint ?? endpoint;
    session = await runtimeHooks.connectBrowserCdp(browserEndpoint, Math.max(1_000, Math.min(timeoutMs, 30_000)));
    const listed = (await session.send('Extensions.getExtensions')) as { extensions?: BrowserExtensionInfo[] };
    let verifiedExtension = (listed.extensions ?? []).find((entry) => {
      if (entry.id !== expectedId || entry.enabled !== true) return false;
      try {
        return realpathSync(entry.path) === extensionPath;
      } catch {
        return false;
      }
    });
    let runtimeTarget = await browserCdpExtensionTarget(session, expectedId);
    if (!verifiedExtension || !runtimeTarget) {
      verifiedExtension = await loadAndVerifyUnpackedExtension(
        session,
        extensionPath,
        expectedId,
        input.args.enable_in_incognito === true,
      );
      if (!runtimeTarget) runtimeTarget = await waitForBrowserCdpExtensionTarget(session, expectedId, timeoutMs);
    }
    keepBrowser = true;
    return {
      provider: 'native-cdp-vivaldi-custom',
      endpoint,
      extension: { ...verifiedExtension, runtimeTarget },
      verified: true,
    };
  } finally {
    await session?.detach?.().catch(() => undefined);
    if (!keepBrowser) runtimeHooks.signalProcess(pid, 'SIGTERM');
  }
}

async function managedCdpInstallExtension(
  input: AssistantPluginActionExecutionInput,
  context: BrowserContextLike,
  extensionPath: string,
  expectedId: string,
  runtimeTargetPresent: boolean,
): Promise<BrowserExtensionInfo> {
  const browser = context.browser?.();
  if (!browser || typeof browser.newBrowserCDPSession !== 'function') {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_EXTENSION_CONTROL_UNAVAILABLE',
      'Managed unpacked-extension install requires browser-level CDP on the launched Chromium context.',
      { retryable: true },
    );
  }
  const session = await browser.newBrowserCDPSession();
  try {
    const listed = (await session.send('Extensions.getExtensions')) as { extensions?: BrowserExtensionInfo[] };
    const exact = (listed.extensions ?? []).find((entry) => {
      if (entry.id !== expectedId || entry.enabled !== true) return false;
      try {
        return realpathSync(entry.path) === extensionPath;
      } catch {
        return false;
      }
    });
    if (exact && runtimeTargetPresent) return exact;
    return await loadAndVerifyUnpackedExtension(
      session,
      extensionPath,
      expectedId,
      input.args.enable_in_incognito === true,
    );
  } finally {
    await session.detach?.().catch(() => undefined);
  }
}

async function cdpInstallExtension(
  input: AssistantPluginActionExecutionInput,
  config: BrowserPluginConfig,
  extensionPath: string,
  expectedId?: string,
): Promise<Record<string, unknown> | undefined> {
  const handle = await browserLevelCdp(input.repoRoot, config);
  if (!handle) return undefined;
  try {
    const exact = await loadAndVerifyUnpackedExtension(
      handle.session,
      extensionPath,
      expectedId,
      input.args.enable_in_incognito === true,
    );
    return { provider: 'playwright-cdp', endpoint: handle.endpoint, extension: exact, verified: true };
  } finally {
    await closeBrowserLevelCdp(handle);
  }
}

async function openAttachedContext(
  runtime: PlaywrightRuntime,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
): Promise<{ handle?: BrowserOpenHandle; attempts: CdpAttachAttempt[] }> {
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
      const discovered = await discoverCdpEndpoint(endpoint, cdpDiscoveryTimeout(config));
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

function nativeBackgroundNavigationRequiresReplacement(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('BROWSER_AUTOMATION_BACKGROUND_NAVIGATION_REQUIRES_REPLACEMENT');
}

async function openNativeAttachedContext(
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
): Promise<{ handle?: BrowserOpenHandle; attempts: MacOsBrowserAttachAttempt[] }> {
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

async function openBrowser(
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
): Promise<BrowserOpenHandle> {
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
      if (!runtimeHooks.moduleAvailable('playwright', repoRoot)) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_DEPENDENCY_UNAVAILABLE',
          'Selected CDP provider requires Playwright; no other provider will be attempted.',
          { retryable: false },
        );
      }
      const attached = await openAttachedContext(runtimeHooks.loadPlaywright(repoRoot), repoRoot, config, target, args);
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
    const native = await openNativeAttachedContext(repoRoot, config, target, args);
    if (native.handle) return native.handle;
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_ATTACH_UNAVAILABLE',
      'Configured native browser target unavailable. No alternate provider will be attempted.',
      { retryable: true, details: { provider: 'macos-apple-events', attempts: native.attempts } },
    );
  }
  if (!runtimeHooks.moduleAvailable('playwright', repoRoot)) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_DEPENDENCY_UNAVAILABLE',
      'Managed browser mode requires Playwright.',
      { retryable: false },
    );
  }
  return openManagedContext(
    runtimeHooks.loadPlaywright(repoRoot),
    repoRoot,
    config,
    target,
    args,
    requestedMode,
    requestedMode,
  );
}
async function withPage<T>(
  actionId: string,
  repoRoot: string,
  config: BrowserPluginConfig,
  target: BrowserActionTarget,
  args: Record<string, unknown>,
  run: (page: PageLike, diagnostics: PageDiagnostics, connection: BrowserConnectionSummary) => Promise<T>,
  options: { persistSession?: boolean; requireExistingResource?: boolean; pruneStaleSessionMetadata?: boolean } = {},
): Promise<T> {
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
      handle = await openBrowser(repoRoot, config, target, browserArgs);
      handle.page.beginAction?.();
      actionDispatched = true;
      const result = await run(handle.page, handle.diagnostics, handle.connection);
      if (options.persistSession) {
        // Native read-only DOM extraction already returns the page identity
        // with the data in one verified provider event. Mutations still read
        // fresh identity, and warm pages cannot reuse an earlier action's receipt.
        const identity = await readPageIdentity(handle.page, handle.connection, target.url, postDispatchReplaySafe);
        saveBrowserSession(repoRoot, sessionFromPage(target, identity.url, identity.title, handle.connection));
        if (
          result &&
          typeof result === 'object' &&
          !Array.isArray(result) &&
          Object.prototype.hasOwnProperty.call(result, 'url')
        ) {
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

function listSavedSessions(repoRoot: string): BrowserSessionState[] {
  return listSavedBrowserSessions(repoRoot)
    .filter((entry) => Boolean(entry.sessionId && entry.url))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

async function inspectSavedSessions(
  repoRoot: string,
  config: BrowserPluginConfig,
  options: { pruneDead?: boolean; nativeOnly?: boolean } = {},
): Promise<BrowserSessionInventory> {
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
  let liveNativeSessionCount = native.liveCount;
  let deadNativeSessionCount = native.deadCount;
  let closedInvalidNativeSessionCount = native.closedInvalidCount;
  let failedNativeCleanupCount = native.failedCleanupCount;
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
    const pending = managedBrowserContexts.get(managedContextKey(profile));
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

const STABLE_SELECTOR_HELPERS = `
    const forgeUnique = (selector) => {
      try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
    };
    const forgeAttributeSelector = (el, attribute) => {
      const value = el.getAttribute(attribute);
      if (!value) return '';
      const tag = el.tagName.toLowerCase();
      const attr = '[' + attribute + '=' + JSON.stringify(value) + ']';
      if (forgeUnique(attr)) return attr;
      const tagged = tag + attr;
      return forgeUnique(tagged) ? tagged : '';
    };
    const forgeDirectSelector = (el) => {
      for (const attribute of ['data-testid', 'data-test', 'data-qa', 'data-thread-id', 'data-legacy-thread-id', 'data-legacy-message-id']) {
        const candidate = forgeAttributeSelector(el, attribute);
        if (candidate) return candidate;
      }
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role');
      const ariaLabel = el.getAttribute('aria-label');
      if (role && ariaLabel) {
        const candidate = tag + '[role=' + JSON.stringify(role) + '][aria-label=' + JSON.stringify(ariaLabel) + ']';
        if (forgeUnique(candidate)) return candidate;
      }
      const name = forgeAttributeSelector(el, 'name');
      if (name) return name;
      if (el.id && !/^:/.test(el.id) && !/^elptr_/.test(el.id)) {
        const candidate = '#' + CSS.escape(el.id);
        if (forgeUnique(candidate)) return candidate;
      }
      if (ariaLabel) {
        const candidate = tag + '[aria-label=' + JSON.stringify(ariaLabel) + ']';
        if (forgeUnique(candidate)) return candidate;
      }
      return '';
    };
    const forgeDescendantSelector = (el) => {
      const descendants = Array.from(el.querySelectorAll('[data-testid],[data-test],[data-qa],[data-thread-id],[data-legacy-thread-id],[data-legacy-message-id]')).slice(0, 12);
      for (const descendant of descendants) {
        const inner = forgeDirectSelector(descendant);
        if (!inner) continue;
        const role = el.getAttribute('role');
        const base = el.tagName.toLowerCase() + (role ? '[role=' + JSON.stringify(role) + ']' : '');
        const candidate = base + ':has(' + inner + ')';
        if (forgeUnique(candidate)) return candidate;
      }
      return '';
    };
    const forgeStructuralSelector = (el) => {
      let current = el;
      const tail = [];
      for (let depth = 0; current && current.nodeType === 1 && depth < 8; depth += 1) {
        const direct = forgeDirectSelector(current);
        if (direct) {
          const candidate = tail.length ? direct + ' > ' + tail.join(' > ') : direct;
          if (forgeUnique(candidate)) return candidate;
        }
        const tag = current.tagName.toLowerCase();
        let siblingIndex = 1;
        let sibling = current.previousElementSibling;
        while (sibling) {
          if (sibling.tagName === current.tagName) siblingIndex += 1;
          sibling = sibling.previousElementSibling;
        }
        tail.unshift(tag + ':nth-of-type(' + siblingIndex + ')');
        const candidate = tail.join(' > ');
        if (forgeUnique(candidate)) return candidate;
        current = current.parentElement;
      }
      return tail.join(' > ');
    };
    const forgeSelectorHint = (el) => forgeDirectSelector(el) || forgeDescendantSelector(el) || forgeStructuralSelector(el);
`;

const EXTRACTION_SCRIPTS = {
  query: (selector: string, limit: number, fromEnd = false) => `(() => {
    ${STABLE_SELECTOR_HELPERS}
    const allNodes = ${openShadowSelectorExpression(selector, true)};
    const nodes = ${fromEnd ? `allNodes.slice(-${limit})` : `allNodes.slice(0, ${limit})`};
    return nodes.map((el) => {
      const role = el.getAttribute('role');
      const text = (el.innerText || el.textContent || '').trim().slice(0, 120);
      return { tag: el.tagName.toLowerCase(), text, href: el.getAttribute('href'), name: el.getAttribute('name'), id: el.id || undefined, role, selectorHint: forgeSelectorHint(el) };
    });
  })()`,
  attribute: (selector: string, attribute: string) => `(() => {
    const el = ${openShadowSelectorExpression(selector)};
    return el ? el.getAttribute(${JSON.stringify(attribute)}) : null;
  })()`,
  html: (selector?: string) =>
    selector
      ? `(() => { const el = ${openShadowSelectorExpression(selector)}; return el ? el.outerHTML : ''; })()`
      : 'document.documentElement ? document.documentElement.outerHTML : ""',
  links: (limit: number) => `(() => {
    ${STABLE_SELECTOR_HELPERS}
    return Array.from(document.querySelectorAll('a[href]')).slice(0, ${limit}).map((a) => ({
      href: a.href, text: (a.innerText || a.textContent || '').trim().slice(0, 120), selectorHint: forgeSelectorHint(a)
    }));
  })()`,
  tables: (
    limit: number,
  ) => `(() => Array.from(document.querySelectorAll('table')).slice(0, ${limit}).map((table, tableIndex) => ({
    index: tableIndex,
    headers: Array.from(table.querySelectorAll('th')).map((th) => (th.innerText || '').trim().slice(0, 80)),
    rows: Array.from(table.querySelectorAll('tr')).slice(0, 50).map((tr) => Array.from(tr.querySelectorAll('td,th')).map((cell) => (cell.innerText || '').trim().slice(0, 80)))
  })))()`,
  forms: (limit: number) => `(() => {
    ${STABLE_SELECTOR_HELPERS}
    return Array.from(document.querySelectorAll('form')).slice(0, ${limit}).map((form, index) => ({
      index,
      action: form.getAttribute('action') || '',
      method: (form.getAttribute('method') || 'get').toLowerCase(),
      fields: Array.from(form.querySelectorAll('input,select,textarea,button')).slice(0, 40).map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || undefined,
        name: el.getAttribute('name') || undefined,
        id: el.id || undefined,
        selectorHint: forgeSelectorHint(el)
      }))
    }));
  })()`,
  interactive: (limit: number) => `(() => {
    ${STABLE_SELECTOR_HELPERS}
    const viewport = {
      width: Number(window.innerWidth || document.documentElement?.clientWidth || 0),
      height: Number(window.innerHeight || document.documentElement?.clientHeight || 0),
      scrollX: Number(window.scrollX || window.pageXOffset || 0),
      scrollY: Number(window.scrollY || window.pageYOffset || 0),
      devicePixelRatio: Number(window.devicePixelRatio || 1),
    };
    const elements = Array.from(document.querySelectorAll('a,button,input,select,textarea,[contenteditable="true"],[role="button"],[role="link"],[role="textbox"]')).slice(0, ${limit}).map((el) => {
      const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('value') || el.textContent || '').trim().slice(0, 100);
      const rect = el.getBoundingClientRect();
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : undefined;
      const width = Number(rect.width || 0);
      const height = Number(rect.height || 0);
      const left = Number(rect.left || 0);
      const top = Number(rect.top || 0);
      const right = Number(rect.right || (left + width));
      const bottom = Number(rect.bottom || (top + height));
      const visible = width > 0 && height > 0 && style?.display !== 'none' && style?.visibility !== 'hidden' && Number(style?.opacity ?? 1) !== 0;
      const inViewport = visible && right > 0 && bottom > 0 && left < viewport.width && top < viewport.height;
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      const editable = !disabled && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || el.getAttribute('role') === 'textbox');
      // Read-only UI quality evidence belongs to this existing DOM snapshot, not a
      // second browser provider or an automatic aesthetic pass/fail authority.
      const pixel = (raw) => {
        const value = Number.parseFloat(raw);
        return Number.isFinite(value) ? value : null;
      };
      const padding = {
        left: pixel(style?.paddingLeft) ?? 0, right: pixel(style?.paddingRight) ?? 0,
        top: pixel(style?.paddingTop) ?? 0, bottom: pixel(style?.paddingBottom) ?? 0,
      };
      const borderX = (pixel(style?.borderLeftWidth) ?? 0) + (pixel(style?.borderRightWidth) ?? 0);
      const label = el.labels && el.labels.length ? el.labels[0] : null;
      const labelBounds = label?.getBoundingClientRect();
      const labelCenterDeltaY = labelBounds
        ? Number(labelBounds.top + labelBounds.height / 2 - (top + height / 2))
        : null;
      const horizontalOverflow = Number(el.scrollWidth || 0) > Number(el.clientWidth || 0) + 1;
      const verticalOverflow = Number(el.scrollHeight || 0) > Number(el.clientHeight || 0) + 1;
      const isSelect = el.tagName === 'SELECT';
      let select;
      const review = [];
      if (isSelect) {
        const caretRightInset = pixel(style?.getPropertyValue('--select-arrow-offset'));
        const caretSize = pixel(style?.getPropertyValue('--select-arrow-size'));
        const extraTextClearance = caretRightInset !== null && caretSize !== null
          ? padding.right - caretRightInset - caretSize : null;
        const selectedText = String(el.selectedOptions?.[0]?.textContent || '').trim();
        let measuredTextWidth = null;
        if (selectedText && style?.font) {
          try {
            const canvas = document.createElement('canvas');
            const context = canvas.getContext('2d');
            if (context) {
              context.font = style.font;
              measuredTextWidth = Number(context.measureText(selectedText).width);
            }
          } catch { /* No measurable text: preserve unknown, never assume fit. */ }
        }
        const textRoom = Math.max(0, width - padding.left - padding.right - borderX);
        const selectedTextFits = measuredTextWidth === null ? null : measuredTextWidth <= textRoom + 1;
        select = {
          appearance: style?.appearance || null,
          caretRightInset, caretSize, extraTextClearance,
          selectedTextWidth: measuredTextWidth, textRoom, selectedTextFits,
        };
        if (visible) {
          if (select.appearance !== 'none' || caretRightInset === null || caretSize === null) {
            review.push('select-caret-unmeasured');
          } else {
            if (caretRightInset < 12) review.push('select-caret-edge-inset');
            if (extraTextClearance < 8) review.push('select-caret-text-clearance');
          }
          if (selectedTextFits === false) review.push('selected-text-clipped');
        }
      }
      const parentStyle = el.parentElement && typeof getComputedStyle === 'function'
        ? getComputedStyle(el.parentElement) : null;
      const parentLayout = parentStyle ? {
        display: parentStyle.display || null, alignItems: parentStyle.alignItems || null,
        justifyContent: parentStyle.justifyContent || null,
        rowGap: pixel(parentStyle.rowGap), columnGap: pixel(parentStyle.columnGap),
      } : null;
      const layout = { padding, horizontalOverflow, verticalOverflow, labelCenterDeltaY, parentLayout, select, review };
      return {
        tag: el.tagName.toLowerCase(),
        text,
        type: el.getAttribute('type') || undefined,
        href: el.getAttribute('href') || undefined,
        role: el.getAttribute('role') || undefined,
        ariaLabel: el.getAttribute('aria-label') || undefined,
        selectorHint: forgeSelectorHint(el),
        bounds: { x: left, y: top, width, height, right, bottom },
        center: { x: left + width / 2, y: top + height / 2 },
        visible,
        inViewport,
        disabled,
        editable,
        layout,
      };
    });
    return { geometryVersion: 1, viewport, elements };
  })()`,
};

// The existing browser snapshot is the sole DOM layout observation path.
export function browserInteractiveSnapshotScript(limit: number): string {
  return EXTRACTION_SCRIPTS.interactive(limit);
}

function selectorUnavailableInTime(errorMessage: string): boolean {
  return /timeout|timed out|waiting for selector|selector.*not found|not found.*selector/i.test(errorMessage);
}

function selectorRepairHint(selector: string, errorMessage: string): string {
  if (/strict mode violation|resolved to \d+ elements/i.test(errorMessage)) {
    return `Selector "${selector}" matched multiple elements. Prefer a unique #id, [data-testid], or more specific path.`;
  }
  if (selectorUnavailableInTime(errorMessage)) {
    return `Selector "${selector}" was not found in time. Use snapshot_interactive or query_all to discover stable selectors, then retry.`;
  }
  return `Check selector "${selector}" against the current page structure.`;
}

type BrowserEvaluationScope = Pick<PageLike, 'evaluate' | 'readText'>;

type BrowserFrameSelection = {
  scope: BrowserEvaluationScope;
  frame?: { url: string; name: string };
  frameHandle?: FrameLike;
};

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

const VIEWPORT_METRICS_SCRIPT = `(() => ({
  viewportMetricsVersion: 1,
  viewport: {
    width: Number(window.innerWidth || document.documentElement?.clientWidth || 0),
    height: Number(window.innerHeight || document.documentElement?.clientHeight || 0),
    scrollX: Number(window.scrollX || window.pageXOffset || 0),
    scrollY: Number(window.scrollY || window.pageYOffset || 0),
    devicePixelRatio: Number(window.devicePixelRatio || 1),
  }
}))()`;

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

function translateFrameGroundingElements(
  elements: unknown[],
  offset: { x: number; y: number },
  viewport: unknown,
): unknown[] {
  const viewportRecord =
    viewport && typeof viewport === 'object' && !Array.isArray(viewport) ? (viewport as Record<string, unknown>) : {};
  const viewportWidth =
    typeof viewportRecord.width === 'number' && Number.isFinite(viewportRecord.width)
      ? viewportRecord.width
      : undefined;
  const viewportHeight =
    typeof viewportRecord.height === 'number' && Number.isFinite(viewportRecord.height)
      ? viewportRecord.height
      : undefined;
  if (viewportWidth === undefined || viewportHeight === undefined) {
    throw new AssistantPluginError(
      'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
      'Top-level viewport dimensions are not finite for frame grounding.',
      { retryable: true },
    );
  }
  return elements.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const record = entry as Record<string, unknown>;
    const bounds =
      record.bounds && typeof record.bounds === 'object' && !Array.isArray(record.bounds)
        ? (record.bounds as Record<string, unknown>)
        : {};
    const center =
      record.center && typeof record.center === 'object' && !Array.isArray(record.center)
        ? (record.center as Record<string, unknown>)
        : {};
    const required = (value: unknown, field: string): number => {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new AssistantPluginError(
          'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
          `Frame grounding field ${field} is not finite.`,
          { retryable: true },
        );
      }
      return value;
    };
    const x = required(bounds.x, 'bounds.x');
    const y = required(bounds.y, 'bounds.y');
    const width = required(bounds.width, 'bounds.width');
    const height = required(bounds.height, 'bounds.height');
    const right = required(bounds.right, 'bounds.right');
    const bottom = required(bounds.bottom, 'bounds.bottom');
    const centerX = required(center.x, 'center.x');
    const centerY = required(center.y, 'center.y');
    const translatedX = x + offset.x;
    const translatedY = y + offset.y;
    const translatedRight = right + offset.x;
    const translatedBottom = bottom + offset.y;
    const frameLocalInViewport = record.inViewport === true;
    const topLevelInViewport =
      translatedRight > 0 && translatedBottom > 0 && translatedX < viewportWidth && translatedY < viewportHeight;
    return {
      ...record,
      bounds: {
        x: translatedX,
        y: translatedY,
        width,
        height,
        right: translatedRight,
        bottom: translatedBottom,
      },
      center: { x: centerX + offset.x, y: centerY + offset.y },
      frameLocalInViewport,
      topLevelInViewport,
      inViewport: frameLocalInViewport && topLevelInViewport,
    };
  });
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

function trustedInputGuardScript(selector: string): string {
  const encodedSelector = JSON.stringify(selector);
  return `(() => {
    let element;
    try { element = document.querySelector(${encodedSelector}); }
    catch (error) { return { trustedInputGuardVersion: 1, found: false, selectorError: String(error) }; }
    if (!element) return { trustedInputGuardVersion: 1, found: false };
    const rect = element.getBoundingClientRect();
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(element) : undefined;
    const visible = Number(rect.width || 0) > 0
      && Number(rect.height || 0) > 0
      && style?.display !== 'none'
      && style?.visibility !== 'hidden'
      && Number(style?.opacity ?? 1) !== 0;
    return {
      trustedInputGuardVersion: 1,
      found: true,
      visible,
      bounds: {
        x: Number(rect.left || 0), y: Number(rect.top || 0),
        width: Number(rect.width || 0), height: Number(rect.height || 0),
        right: Number(rect.right || 0), bottom: Number(rect.bottom || 0),
      },
    };
  })()`;
}

function verifyStateObservationScript(
  selector: string | undefined,
  textContains: string | undefined,
  maxChars: number,
): string {
  const payload = JSON.stringify({ selector: selector ?? null, textContains: textContains ?? null, maxChars });
  return `(() => {
    const args = ${payload};
    const element = args.selector ? document.querySelector(args.selector) : null;
    const textTarget = element || document.body || document.documentElement;
    const rawText = String(textTarget?.innerText || textTarget?.textContent || '');
    let visible;
    if (args.selector) {
      if (!element) visible = false;
      else {
        const rect = element.getBoundingClientRect();
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(element) : undefined;
        visible = Number(rect.width || 0) > 0
          && Number(rect.height || 0) > 0
          && style?.display !== 'none'
          && style?.visibility !== 'hidden'
          && Number(style?.opacity ?? 1) !== 0;
      }
    }
    return {
      verificationVersion: 1,
      selectorExists: args.selector ? Boolean(element) : undefined,
      visible,
      textContains: args.textContains === null ? undefined : rawText.includes(args.textContains),
      textSample: rawText.slice(0, args.maxChars),
      textLength: rawText.length,
      truncated: rawText.length > args.maxChars,
    };
  })()`;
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
    const nodeBridgeEligible =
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
      providers: nodeBridgeEligible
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
        const nextCdpAttachFallback =
          parseCdpAttachFallbackInput(args.cdp_attach_fallback) ?? current.cdpAttachFallback;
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
          const cdp = await cdpExtensionList(input.repoRoot, current);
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
          const enabled = Boolean(
            expectedId && urls.some((url) => url.startsWith(`chrome-extension://${expectedId}/`)),
          );
          return { id: expectedId, path, enabled };
        });
        return { provider: 'playwright-persistent-context', extensions, verified: true };
      }
      case 'install_unpacked_extension': {
        const extension = unpackedExtensionPath(input);
        if (current.browserMode === 'attach_preferred') {
          const cdp = await cdpInstallExtension(input, current, extension.path, extension.expectedId);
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
      case 'create_session':
      case 'open_page':
      case 'navigate': {
        const nativeProduct = stringValue(input.args.native_browser_product);
        const normalizedNativeProduct: MacOsBrowserProduct | undefined =
          nativeProduct === 'chrome' || nativeProduct === 'vivaldi' ? nativeProduct : undefined;
        const nativeWindowId = stringValue(input.args.native_window_id);
        const nativeTabId = stringValue(input.args.native_tab_id);
        const nativeActiveTab = input.args.native_active_tab === true;
        const hasNativeAdoption = Boolean(nativeProduct || nativeWindowId || nativeTabId || nativeActiveTab);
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
          if (nativeActiveTab) {
            if (nativeWindowId || nativeTabId) {
              throw new AssistantPluginError(
                'PLUGIN_ACTION_ARGUMENT_INVALID',
                'native_active_tab cannot be combined with native_window_id or native_tab_id.',
                { retryable: false },
              );
            }
            const configuredCandidates = (
              current.nativeBrowserCandidates ?? [...DEFAULT_USER_NATIVE_BROWSER_CANDIDATES]
            ).filter(
              (candidate): candidate is MacOsBrowserProduct => candidate === 'chrome' || candidate === 'vivaldi',
            );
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
          const urlsMatch = explicitNativeAdoptionUrlsMatch(requestedUrl, pageUrl, adoptedProduct);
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
          const title = metadata.title || '';
          const connection = refreshConnectionTab(
            {
              requestedMode: 'attach_preferred',
              mode: 'attach_preferred',
              provider: 'macos-apple-events',
              attached: true,
              browserProduct: adoptedProduct,
              tabInventory: [{ index: 0, key: tabKey(requestedUrl, title), url: requestedUrl, title }],
              sessionResume: {
                sessionId: target.sessionId,
                status: 'matched',
                reason:
                  nativeActiveTab && adoptedSystemFrontmost
                    ? 'Explicitly adopted the matching system-frontmost active user-owned native browser tab.'
                    : nativeActiveTab
                      ? 'Explicitly adopted the selected browser active tab; system-frontmost authority was not established.'
                      : 'Explicitly adopted an existing user-owned native browser tab.',
              },
            },
            requestedUrl,
            title,
            'saved_url',
            { ownership: 'user_owned', windowId: adoptedRef.windowId, tabId: adoptedRef.tabId },
          );
          const session = saveBrowserSession(input.repoRoot, sessionFromPage(target, requestedUrl, title, connection));
          return {
            provider: 'macos-apple-events',
            session,
            navigation: { url: requestedUrl },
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
            return {
              provider: browserResultProvider(connection.provider),
              session,
              navigation: diagnostics.navigation,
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
            return {
              provider: browserResultProvider(connection.provider),
              session,
              navigation: diagnostics.navigation,
              actionId: input.actionId,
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
      case 'get_text': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const selection = resolveBrowserEvaluationScope(page, input.args, connection);
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              url: target.url,
              ...(await extractText(
                selection.scope,
                stringValue(input.args.selector),
                positiveNumber(input.args.max_chars, DEFAULT_MAX_TEXT_CHARS),
              )),
              ...(selection.frame ? { frame: selection.frame } : {}),
              browserConnection: connection,
            };
          },
          { persistSession: true },
        );
      }
      case 'get_html': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const selection = resolveBrowserEvaluationScope(page, input.args, connection);
            const raw = await selection.scope.evaluate<string>(
              EXTRACTION_SCRIPTS.html(stringValue(input.args.selector)),
            );
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              url: target.url,
              ...(selection.frame ? { frame: selection.frame } : {}),
              browserConnection: connection,
              ...truncateText(raw, positiveNumber(input.args.max_chars, DEFAULT_MAX_TEXT_CHARS)),
            };
          },
          { persistSession: true },
        );
      }
      case 'query_selector':
      case 'query_all': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const limit = Math.min(positiveNumber(input.args.limit, 25), 100);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const selection = resolveBrowserEvaluationScope(page, input.args, connection);
            const matches = await selection.scope.evaluate<Array<Record<string, unknown>>>(
              EXTRACTION_SCRIPTS.query(
                selector,
                input.actionId === 'query_selector' ? 1 : limit,
                input.actionId === 'query_all' && input.args.from_end === true,
              ),
            );
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              url: target.url,
              selector,
              ...(selection.frame ? { frame: selection.frame } : {}),
              browserConnection: connection,
              ...(input.actionId === 'query_selector'
                ? { match: matches[0] ?? null, found: matches.length > 0 }
                : { matches, count: matches.length }),
            };
          },
          { persistSession: true },
        );
      }
      case 'get_attribute': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const attribute = requiredString(input.args.attribute, 'attribute');
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const selection = resolveBrowserEvaluationScope(page, input.args, connection);
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              url: target.url,
              selector,
              attribute,
              ...(selection.frame ? { frame: selection.frame } : {}),
              browserConnection: connection,
              value: await selection.scope.evaluate<string | null>(EXTRACTION_SCRIPTS.attribute(selector, attribute)),
            };
          },
          { persistSession: true },
        );
      }
      case 'list_frames': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const limit = Math.min(positiveNumber(input.args.limit, 50), 100);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            if (connection.provider === 'macos-apple-events' || !page.frames) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_FRAME_SCOPE_UNAVAILABLE',
                'Frame discovery requires a Playwright/CDP-controlled page; native Apple Events sessions fail closed.',
                {
                  retryable: false,
                  details: { provider: connection.provider },
                },
              );
            }
            const allFrames = page.frames();
            const frames = allFrames.slice(0, limit).map((frame) => ({ url: frame.url(), name: frame.name() }));
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              url: target.url,
              frames,
              count: allFrames.length,
              truncated: allFrames.length > frames.length,
              browserConnection: connection,
            };
          },
          { persistSession: true },
        );
      }
      case 'reconcile_effect': {
        const effectRequestId = requiredString(input.args.effect_request_id, 'effect_request_id');
        requiredString(input.args.session_id, 'session_id');
        const observationArgs = (prefix: 'applied' | 'not_applied'): Record<string, unknown> => ({
          session_id: input.args.session_id,
          ...(input.args.url !== undefined ? { url: input.args.url } : {}),
          ...(input.args.max_chars !== undefined ? { max_chars: input.args.max_chars } : {}),
          ...(input.args.frame_url !== undefined ? { frame_url: input.args.frame_url } : {}),
          ...(input.args.frame_name !== undefined ? { frame_name: input.args.frame_name } : {}),
          ...(input.args.frame_index !== undefined ? { frame_index: input.args.frame_index } : {}),
          ...(input.args[`${prefix}_url_contains_any`] !== undefined
            ? { url_contains_any: input.args[`${prefix}_url_contains_any`] }
            : {}),
          ...(input.args[`${prefix}_url_contains_none`] !== undefined
            ? { url_contains_none: input.args[`${prefix}_url_contains_none`] }
            : {}),
          ...(input.args[`${prefix}_text_contains_any`] !== undefined
            ? { text_contains_any: input.args[`${prefix}_text_contains_any`] }
            : {}),
          ...(input.args[`${prefix}_text_contains_none`] !== undefined
            ? { text_contains_none: input.args[`${prefix}_text_contains_none`] }
            : {}),
          ...(input.args[`${prefix}_selector`] !== undefined ? { selector: input.args[`${prefix}_selector`] } : {}),
        });
        const hasCriteria = (args: Record<string, unknown>) =>
          Object.keys(args).some(
            (key) => !['session_id', 'url', 'max_chars', 'frame_url', 'frame_name', 'frame_index'].includes(key),
          );
        const appliedArgs = observationArgs('applied');
        if (!hasCriteria(appliedArgs))
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'reconcile_effect requires at least one applied_* observation criterion.',
            { retryable: false },
          );
        const applied = await executeBrowserPluginAction({ ...input, actionId: 'verify_state', args: appliedArgs });
        if (applied.matched === true)
          return { effectRequestId, outcome: 'applied', output: applied, observation: applied };
        const notAppliedArgs = observationArgs('not_applied');
        if (hasCriteria(notAppliedArgs)) {
          const notApplied = await executeBrowserPluginAction({
            ...input,
            actionId: 'verify_state',
            args: notAppliedArgs,
          });
          if (notApplied.matched === true) return { effectRequestId, outcome: 'not_applied', observation: notApplied };
          return { effectRequestId, outcome: 'unknown', observation: { applied, notApplied } };
        }
        return { effectRequestId, outcome: 'unknown', observation: { applied } };
      }
      case 'verify_state': {
        requiredString(input.args.session_id, 'session_id');
        const target = resolveActionTarget(input.repoRoot, input.args);
        const expectedUrlRaw = stringValue(input.args.expected_url);
        const expectedUrl = expectedUrlRaw ? normalizedUrl(expectedUrlRaw) : undefined;
        const urlContains = stringValue(input.args.url_contains);
        const urlContainsAny = stringList(input.args.url_contains_any);
        const urlContainsNone = stringList(input.args.url_contains_none);
        const selector = stringValue(input.args.selector);
        const requireVisible = input.args.require_visible === true;
        const textContains = stringValue(input.args.text_contains);
        const textContainsAny = stringList(input.args.text_contains_any);
        const textContainsNone = stringList(input.args.text_contains_none);
        if (
          !expectedUrl &&
          !urlContains &&
          !urlContainsAny &&
          !urlContainsNone &&
          !selector &&
          !textContains &&
          !textContainsAny &&
          !textContainsNone
        ) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'verify_state requires at least one URL, selector, or text criterion.',
            { retryable: false },
          );
        }
        if (requireVisible && !selector) {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'require_visible requires selector.', {
            retryable: false,
          });
        }
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const selection = resolveBrowserEvaluationScope(page, input.args, connection);
            const observedUrl = selection.frame?.url ?? page.url();
            const checks: Array<Record<string, unknown>> = [];
            if (expectedUrl)
              checks.push({
                criterion: 'url_exact',
                expected: expectedUrl,
                observed: observedUrl,
                matched: observedUrl === expectedUrl,
              });
            if (urlContains)
              checks.push({
                criterion: 'url_contains',
                expected: urlContains,
                observed: observedUrl,
                matched: observedUrl.includes(urlContains),
              });
            if (urlContainsAny)
              checks.push({
                criterion: 'url_contains_any',
                expected: urlContainsAny,
                observed: observedUrl,
                matched: urlContainsAny.some((value) => observedUrl.includes(value)),
              });
            if (urlContainsNone)
              checks.push({
                criterion: 'url_contains_none',
                expected: urlContainsNone,
                observed: observedUrl,
                matched: urlContainsNone.every((value) => !observedUrl.includes(value)),
              });
            let observation:
              | {
                  verificationVersion?: unknown;
                  selectorExists?: unknown;
                  visible?: unknown;
                  textContains?: unknown;
                  textSample?: unknown;
                  textLength?: unknown;
                  truncated?: unknown;
                }
              | undefined;
            if (selector || textContains || textContainsAny || textContainsNone) {
              observation = await selection.scope.evaluate(
                verifyStateObservationScript(
                  selector,
                  textContains,
                  Math.min(positiveNumber(input.args.max_chars, 12_000), 100_000),
                ),
              );
              if (observation?.verificationVersion !== 1) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_VERIFY_STATE_UNAVAILABLE',
                  'Browser state observation returned an unsupported result.',
                  { retryable: true },
                );
              }
            }
            if (selector) {
              checks.push({
                criterion: 'selector_exists',
                expected: true,
                observed: observation?.selectorExists === true,
                matched: observation?.selectorExists === true,
                selector,
              });
              if (requireVisible) {
                checks.push({
                  criterion: 'selector_visible',
                  expected: true,
                  observed: observation?.visible === true,
                  matched: observation?.visible === true,
                  selector,
                });
              }
            }
            if (textContains) {
              checks.push({
                criterion: 'text_contains',
                expected: textContains,
                observed: observation?.textSample,
                matched: observation?.textContains === true,
                textLength: observation?.textLength,
                truncated: observation?.truncated,
                ...(selector ? { selector } : {}),
              });
            }
            const textSample = typeof observation?.textSample === 'string' ? observation.textSample : '';
            if (textContainsAny)
              checks.push({
                criterion: 'text_contains_any',
                expected: textContainsAny,
                observed: textSample,
                matched: textContainsAny.some((value) => textSample.includes(value)),
                textLength: observation?.textLength,
                truncated: observation?.truncated,
              });
            if (textContainsNone)
              checks.push({
                criterion: 'text_contains_none',
                expected: textContainsNone,
                observed: textSample,
                matched: textContainsNone.every((value) => !textSample.includes(value)),
                textLength: observation?.textLength,
                truncated: observation?.truncated,
              });
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              url: target.url,
              observedUrl,
              ...(selection.frame ? { frame: selection.frame } : {}),
              matched: checks.every((check) => check.matched === true),
              checks,
              browserConnection: connection,
            };
          },
          { requireExistingResource: true },
        );
      }
      case 'screenshot': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const file = screenshotFilePath(input.repoRoot, 'screenshot', target.sessionId, target.url);
        const selector = stringValue(input.args.selector);
        const screenshot = await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            let bytes: number;
            if (selector && page.locator) {
              bytes = (await page.locator(selector).screenshot({ path: file })).length;
            } else {
              bytes = (await page.screenshot({ path: file, fullPage: input.args.full_page === true })).length;
            }
            return {
              url: normalizedUrl(page.url()),
              title: await page.title(),
              path: file,
              relativePath: relative(input.repoRoot, file),
              bytes,
              fullPage: input.args.full_page === true,
              selector,
              browserConnection: connection,
            };
          },
        );
        return { provider: browserResultProvider(screenshot.browserConnection.provider), screenshot };
      }
      case 'extract_links':
      case 'extract_tables':
      case 'extract_forms':
      case 'snapshot_interactive': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const limit = Math.min(positiveNumber(input.args.limit, 50), 200);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const script =
              input.actionId === 'extract_links'
                ? EXTRACTION_SCRIPTS.links(limit)
                : input.actionId === 'extract_tables'
                  ? EXTRACTION_SCRIPTS.tables(limit)
                  : input.actionId === 'extract_forms'
                    ? EXTRACTION_SCRIPTS.forms(limit)
                    : EXTRACTION_SCRIPTS.interactive(limit);
            const selection =
              input.actionId === 'snapshot_interactive'
                ? resolveBrowserEvaluationScope(page, input.args, connection)
                : ({ scope: page } as BrowserFrameSelection);
            const evaluated = await selection.scope.evaluate<unknown>(script);
            const grounded =
              input.actionId === 'snapshot_interactive' &&
              evaluated &&
              typeof evaluated === 'object' &&
              !Array.isArray(evaluated)
                ? (evaluated as { geometryVersion?: unknown; viewport?: unknown; elements?: unknown })
                : undefined;
            let data = grounded && Array.isArray(grounded.elements) ? grounded.elements : evaluated;
            let viewport = grounded?.viewport;
            let frameViewport: unknown;
            let frameOffset: { x: number; y: number; width: number; height: number } | undefined;
            if (grounded?.geometryVersion === 1 && selection.frame && Array.isArray(grounded.elements)) {
              frameOffset = await resolveFrameViewportOffset(page, selection);
              if (!frameOffset) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
                  'Frame geometry offset was not available.',
                  { retryable: true },
                );
              }
              const topMetrics = await page.evaluate<{ viewportMetricsVersion?: unknown; viewport?: unknown }>(
                VIEWPORT_METRICS_SCRIPT,
              );
              if (topMetrics?.viewportMetricsVersion !== 1 || !topMetrics.viewport) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_FRAME_GEOMETRY_UNAVAILABLE',
                  'Top-level viewport metrics were not available for frame grounding.',
                  { retryable: true },
                );
              }
              frameViewport = grounded.viewport;
              viewport = topMetrics.viewport;
              data = translateFrameGroundingElements(grounded.elements, frameOffset, topMetrics.viewport);
            }
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              url: target.url,
              actionId: input.actionId,
              data,
              ...(selection.frame ? { frame: selection.frame } : {}),
              ...(grounded?.geometryVersion === 1 ? { geometryVersion: 1, viewport } : {}),
              ...(selection.frame && frameOffset
                ? { coordinateSpace: 'main_viewport_css', frameViewport, frameOffset }
                : {}),
              browserConnection: connection,
            };
          },
          { persistSession: true },
        );
      }
      case 'get_console_errors':
      case 'get_failed_requests': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (_page, diagnostics, connection) => {
            if (connection.provider === 'macos-apple-events') {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_DIAGNOSTICS_UNAVAILABLE',
                'Console and failed-request diagnostics require a Playwright/CDP-controlled page; native Apple Events sessions do not expose browser diagnostic events.',
                {
                  retryable: false,
                  details: { provider: connection.provider, actionId: input.actionId, sessionId: target.sessionId },
                },
              );
            }
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              url: target.url,
              navigation: diagnostics.navigation,
              browserConnection: connection,
              ...(input.actionId === 'get_console_errors'
                ? { consoleErrors: diagnostics.consoleErrors.slice(0, 50) }
                : { failedRequests: diagnostics.failedRequests.slice(0, 50) }),
            };
          },
          { persistSession: true },
        );
      }
      case 'activate_page': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            if (connection.provider === 'macos-apple-events') {
              await establishAuthoritativeNativeForeground(
                input,
                page,
                connection,
                target,
                browserNativeForegroundVerificationWaitMs(input.args.post_action_wait_ms),
              );
            } else {
              if (!page.bringToFront) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_ACTIVATION_UNSUPPORTED',
                  'The selected browser provider cannot bring the saved page to the foreground.',
                  { retryable: false },
                );
              }
              await page.bringToFront();
              await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            }
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'activate_page',
              'Activated the exact saved browser page in authoritative foreground state.',
              {},
            );
          },
        );
      }
      case 'click_text': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const text = requiredString(input.args.text, 'text');
        if (text.length > 200) {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'text must be 200 characters or fewer.', {
            retryable: false,
          });
        }
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const clicked = await page.evaluate(
              (payload) => {
                const args = payload as { text: string };
                const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
                const roots: Array<Document | ShadowRoot> = [document];
                const candidates: HTMLElement[] = [];
                for (let index = 0; index < roots.length; index += 1) {
                  const root = roots[index];
                  candidates.push(...Array.from(root.querySelectorAll<HTMLElement>('button,[role=button],a,div,span')));
                  for (const host of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
                    if (host.shadowRoot) roots.push(host.shadowRoot);
                  }
                }
                const matches = candidates
                  .filter((element) => normalize(element.innerText || element.textContent || '') === args.text)
                  .filter((element) => {
                    const style = getComputedStyle(element);
                    const rect = element.getBoundingClientRect();
                    return (
                      style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
                    );
                  })
                  .sort((left, right) => {
                    const childDelta = left.children.length - right.children.length;
                    if (childDelta !== 0) return childDelta;
                    const leftRect = left.getBoundingClientRect();
                    const rightRect = right.getBoundingClientRect();
                    return leftRect.width * leftRect.height - rightRect.width * rightRect.height;
                  });
                const element = matches[0];
                if (!element) throw new Error(`visible exact text not found: ${args.text}`);
                element.click();
                return {
                  tag: element.tagName.toLowerCase(),
                  className: element.className || '',
                  text: normalize(element.innerText || element.textContent || ''),
                };
              },
              { text },
            );
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'click_text',
              `Clicked exact visible text ${text}.`,
              { text, clicked },
            );
          },
        );
      }
      case 'click':
      case 'double_click':
      case 'hover':
      case 'focus':
      case 'check':
      case 'uncheck': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const timeoutMs = positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
        try {
          return await withPage(
            input.actionId,
            input.repoRoot,
            current,
            target,
            input.args,
            async (page, _diagnostics, connection) => {
              if (input.actionId === 'click' && openShadowSelectorParts(selector).length > 1) {
                const parts = openShadowSelectorParts(selector);
                await page.evaluate(
                  (payload) => {
                    const args = payload as { parts: string[] };
                    let root: Document | ShadowRoot = document;
                    for (let index = 0; index < args.parts.length - 1; index += 1) {
                      const host: Element | null = root.querySelector(args.parts[index]);
                      if (!host || !host.shadowRoot)
                        throw new Error(`Open shadow root not found for selector segment: ${args.parts[index]}`);
                      root = host.shadowRoot;
                    }
                    const element = root.querySelector(args.parts[args.parts.length - 1]) as HTMLElement | null;
                    if (!element || typeof element.click !== 'function')
                      throw new Error('Shadow selector did not resolve to a clickable element.');
                    element.click();
                    return true;
                  },
                  { parts },
                );
              } else if (input.actionId === 'click') await page.click(selector, { timeout: timeoutMs });
              else if (input.actionId === 'double_click') {
                if (page.dblclick) await page.dblclick(selector, { timeout: timeoutMs });
                else await page.click(selector, { timeout: timeoutMs, clickCount: 2 } as Record<string, unknown>);
              } else if (input.actionId === 'hover') {
                if (page.hover) await page.hover(selector, { timeout: timeoutMs });
              } else if (input.actionId === 'focus') {
                if (page.focus) await page.focus(selector, { timeout: timeoutMs });
              } else if (input.actionId === 'check') {
                if (page.check) await page.check(selector, { timeout: timeoutMs });
                else await page.click(selector, { timeout: timeoutMs });
              } else if (input.actionId === 'uncheck') {
                if (page.uncheck) await page.uncheck(selector, { timeout: timeoutMs });
                else await page.click(selector, { timeout: timeoutMs });
              }
              await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
              const summary =
                input.actionId === 'click'
                  ? `Clicked ${selector}.`
                  : input.actionId === 'double_click'
                    ? `Double-clicked ${selector}.`
                    : input.actionId === 'hover'
                      ? `Hovered ${selector}.`
                      : input.actionId === 'focus'
                        ? `Focused ${selector}.`
                        : input.actionId === 'check'
                          ? `Checked ${selector}.`
                          : `Unchecked ${selector}.`;
              return finalizeInteractiveAction(
                input.repoRoot,
                current,
                page,
                target,
                connection,
                input.actionId,
                summary,
                { selector },
              );
            },
          );
        } catch (error) {
          // Typed provider failures such as BROWSER_AUTOMATION_MUTATION_OUTCOME_UNKNOWN
          // already carry the mutation-replay authority. Re-wrapping them as retryable
          // PLUGIN_ACTION_FAILED invited blind replay of an unknown-outcome mutation.
          if (error instanceof AssistantPluginError) throw error;
          const message = error instanceof Error ? error.message : String(error);
          throw new AssistantPluginError(
            selectorUnavailableInTime(message) ? 'PLUGIN_BROWSER_SELECTOR_UNAVAILABLE' : 'PLUGIN_ACTION_FAILED',
            message,
            {
              retryable: true,
              details: { selector, repairHint: selectorRepairHint(selector, message) },
            },
          );
        }
      }
      case 'autofill_forge_vault_password': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        if (!stringValue(input.args.session_id) || !target.existingSession) {
          throw new AssistantPluginError(
            'FORGE_VAULT_BROWSER_SESSION_REQUIRED',
            'Forge vault fill requires an exact existing browser session.',
            { retryable: false },
          );
        }
        const expectedOrigin = requiredString(input.args.expected_origin, 'expected_origin');
        let parsedOrigin: URL;
        try {
          parsedOrigin = new URL(expectedOrigin);
        } catch {
          throw new AssistantPluginError(
            'FORGE_VAULT_BROWSER_ORIGIN_INVALID',
            'Forge vault fill requires an exact HTTPS origin.',
            { retryable: false },
          );
        }
        if (
          parsedOrigin.protocol !== 'https:' ||
          parsedOrigin.origin !== expectedOrigin ||
          parsedOrigin.username ||
          parsedOrigin.password
        ) {
          throw new AssistantPluginError(
            'FORGE_VAULT_BROWSER_ORIGIN_INVALID',
            'Forge vault fill requires an exact HTTPS origin without URL path.',
            { retryable: false },
          );
        }
        if (new URL(target.url).origin !== expectedOrigin) {
          throw new AssistantPluginError(
            'FORGE_VAULT_BROWSER_ORIGIN_MISMATCH',
            'The existing browser tab differs from the credential site.',
            { retryable: false },
          );
        }
        const selector = requiredString(input.args.selector, 'selector');
        const usernameSelector = requiredString(input.args.username_selector, 'username_selector');
        const credentialRef = requiredString(input.args.credential_ref, 'credential_ref');
        // Canonical credential grants are never cloned into external plugins.
        // Validate before reattaching the browser or reading Keychain.
        let account: string;
        try {
          const grant = assertCredentialUseAuthorized({
            controllerHome: input.controllerHome,
            credentialRef,
            endpoint: expectedOrigin,
            provider: 'forge_local_vault',
          });
          account = typeof grant.constraints?.account === 'string' ? grant.constraints.account : '';
          if (!account) throw new Error('VAULT_ACCOUNT_REQUIRED');
        } catch {
          throw new AssistantPluginError(
            'FORGE_VAULT_CREDENTIAL_NOT_AUTHORIZED',
            'No exact active canonical account grant exists for Forge vault fill.',
            { retryable: false },
          );
        }
        try {
          assertForgeLocalVaultUnlocked(input.controllerHome);
        } catch (error) {
          throw new AssistantPluginError(
            error instanceof ForgeLocalVaultBridgeError ? error.code : 'FORGE_VAULT_LOCAL_UNLOCK_REQUIRED',
            'A release-owned local vault service must already be unlocked on this Mac. A website grant cannot unlock it.',
            { retryable: false },
          );
        }
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            if (connection.provider === 'macos-apple-events') {
              throw new AssistantPluginError(
                'FORGE_VAULT_NATIVE_BROWSER_UNSAFE',
                'Local Forge vault passwords cannot traverse the macOS Apple Events JavaScript adapter.',
                { retryable: false },
              );
            }
            if (new URL(page.url()).origin !== expectedOrigin) {
              throw new AssistantPluginError(
                'FORGE_VAULT_BROWSER_ORIGIN_MISMATCH',
                'Browser origin changed before the trusted vault fill.',
                { retryable: false },
              );
            }
            try {
              const filled = await fillForgeVaultPasswordInComputer({
                controllerHome: input.controllerHome,
                credentialRef,
                origin: expectedOrigin,
                account,
                selector,
                usernameSelector,
                page,
                browserProvider: 'playwright',
              });
              return {
                ...filled,
                provider: browserResultProvider(connection.provider),
                sessionId: target.sessionId,
                origin: expectedOrigin,
                accountMatched: true,
                loginVerified: false,
                credentialMaterialReturned: false,
              };
            } catch {
              throw new AssistantPluginError(
                'FORGE_VAULT_FILL_REJECTED_OR_UNKNOWN',
                'Forge vault fill refused or could have changed the selected field; do not blindly replay.',
                { retryable: false, effectOutcome: 'outcome_unknown' },
              );
            }
          },
          { requireExistingResource: true },
        );
      }
      case 'autofill_saved_password': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        if (!stringValue(input.args.session_id) || !target.existingSession) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_PASSWORD_SESSION_REQUIRED',
            'Saved-password autofill requires an existing exact Browser session.',
            { retryable: false },
          );
        }
        const expectedOrigin = requiredString(input.args.expected_origin, 'expected_origin');
        let parsedOrigin: URL;
        try {
          parsedOrigin = new URL(expectedOrigin);
        } catch {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_PASSWORD_ORIGIN_INVALID',
            'Saved-password autofill requires an exact HTTPS origin.',
            { retryable: false },
          );
        }
        if (
          parsedOrigin.protocol !== 'https:' ||
          parsedOrigin.origin !== expectedOrigin ||
          parsedOrigin.username ||
          parsedOrigin.password
        ) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_PASSWORD_ORIGIN_INVALID',
            'Saved-password autofill requires an exact HTTPS origin without credentials or path.',
            { retryable: false },
          );
        }
        // Fail before opening, reattaching or activating any browser tab.
        // The live page origin is checked again inside withPage below.
        if (new URL(target.url).origin !== expectedOrigin) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_PASSWORD_ORIGIN_MISMATCH',
            'The saved browser session does not match the authorized password-form origin.',
            { retryable: false },
          );
        }
        const selector = requiredString(input.args.selector, 'selector');
        const usernameSelector = stringValue(input.args.username_selector);
        const credentialRef = stringValue(input.args.credential_ref);
        if ((usernameSelector && !credentialRef) || (!usernameSelector && credentialRef)) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_PASSWORD_ACCOUNT_BINDING_INVALID',
            'username_selector and credential_ref must be provided together.',
            { retryable: false },
          );
        }
        let expectedUsername: string | undefined;
        if (usernameSelector && credentialRef) {
          let grant;
          try {
            grant = assertCredentialUseAuthorized({
              controllerHome: input.controllerHome,
              credentialRef,
              endpoint: expectedOrigin,
              provider: 'browser_password_manager',
            });
          } catch {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_PASSWORD_CREDENTIAL_NOT_AUTHORIZED',
              'Saved-password autofill requires an active exact website credential authorization.',
              { retryable: false },
            );
          }
          expectedUsername = typeof grant.constraints?.account === 'string' ? grant.constraints.account.trim() : '';
          if (!expectedUsername) {
            throw new AssistantPluginError(
              'PLUGIN_BROWSER_PASSWORD_CREDENTIAL_BINDING_INVALID',
              'The active website credential authorization has no exact account binding.',
              { retryable: false },
            );
          }
        }
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            if (new URL(page.url()).origin !== expectedOrigin) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_ORIGIN_MISMATCH',
                'The exact browser tab is not at the authorized password-form origin.',
                { retryable: false },
              );
            }
            if (usernameSelector && expectedUsername) {
              const account = await page.evaluate<{ count: number; matches: boolean }>(
                (binding) => {
                  const accountBinding = binding as { selector: string; expected: string };
                  const elements = Array.from(document.querySelectorAll(accountBinding.selector));
                  const field = elements[0];
                  const actual =
                    field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field.value.trim() : '';
                  return {
                    count: elements.length,
                    matches: elements.length === 1 && actual === accountBinding.expected,
                  };
                },
                { selector: usernameSelector, expected: expectedUsername.trim() },
              );
              if (account.count !== 1) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_PASSWORD_ACCOUNT_FIELD_INVALID',
                  'username_selector must identify exactly one account field in the current top-level page.',
                  { retryable: false },
                );
              }
              if (!account.matches) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_PASSWORD_ACCOUNT_MISMATCH',
                  'The visible account does not match the authorized account for saved-password autofill.',
                  { retryable: false },
                );
              }
            }
            if (usernameSelector && expectedUsername) {
              const accountSafety = await page.evaluate<ReturnType<typeof inspectSavedPasswordTarget>>(
                inspectSavedPasswordTarget as unknown as (...args: unknown[]) => unknown,
                {
                  selector: usernameSelector,
                  kind: 'account',
                  expectedAccount: expectedUsername.trim(),
                },
              );
              if (
                accountSafety.count !== 1 ||
                !accountSafety.kindValid ||
                !accountSafety.actionable ||
                !accountSafety.matches
              ) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_PASSWORD_ACCOUNT_FIELD_NOT_ACTIONABLE',
                  'The exact authorized account input must be visible and enabled in the top-level page.',
                  { retryable: false },
                );
              }
            }
            // Never read a password value into the model, Runtime, provider receipt or logs.
            // The page may return only the presence of a nonempty password field.
            const checkField = async () =>
              await page.evaluate<{
                count: number;
                password: boolean;
                filled: boolean;
                bounds?: { x: number; y: number; visible: boolean };
              }>((candidate) => {
                const elements = Array.from(document.querySelectorAll(candidate as string));
                const field = elements[0];
                return {
                  count: elements.length,
                  password: field instanceof HTMLInputElement && field.type === 'password',
                  filled: field instanceof HTMLInputElement && field.type === 'password' && field.value.length > 0,
                  bounds:
                    field instanceof HTMLInputElement
                      ? (() => {
                          const rect = field.getBoundingClientRect();
                          const style = getComputedStyle(field);
                          const x = rect.left + rect.width / 2;
                          const y = rect.top + rect.height / 2;
                          const front = document.elementFromPoint(x, y);
                          return {
                            x,
                            y,
                            visible:
                              rect.width > 0 &&
                              rect.height > 0 &&
                              x >= 0 &&
                              y >= 0 &&
                              x < window.innerWidth &&
                              y < window.innerHeight &&
                              style.visibility !== 'hidden' &&
                              style.display !== 'none' &&
                              Number(style.opacity) !== 0 &&
                              (front === field || field.contains(front)),
                          };
                        })()
                      : undefined,
                };
              }, selector);
            const before = await checkField();
            const beforeSafety = await page.evaluate<ReturnType<typeof inspectSavedPasswordTarget>>(
              inspectSavedPasswordTarget as unknown as (...args: unknown[]) => unknown,
              {
                selector,
                kind: 'password',
              },
            );
            if (before.count !== 1 || !before.password) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_FIELD_INVALID',
                'Selector must identify exactly one password input in the current top-level page.',
                { retryable: false },
              );
            }
            if (
              beforeSafety.count !== 1 ||
              !beforeSafety.kindValid ||
              !beforeSafety.actionable ||
              !beforeSafety.bounds?.visible
            ) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_FIELD_NOT_ACTIONABLE',
                'Password input must be visible, enabled, unobscured and current even when pre-filled.',
                { retryable: false },
              );
            }
            if (!beforeSafety.filled) {
              if (
                !beforeSafety.bounds?.visible ||
                !Number.isFinite(beforeSafety.bounds.x) ||
                !Number.isFinite(beforeSafety.bounds.y)
              ) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_PASSWORD_FIELD_NOT_ACTIONABLE',
                  'The password field is not visibly actionable in the exact foreground tab.',
                  { retryable: false },
                );
              }
              if (!page.trustedInput && !page.mouse) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_PASSWORD_TRUSTED_INPUT_UNAVAILABLE',
                  'Native saved-password autofill requires the trusted OS/browser input provider.',
                  { retryable: false },
                );
              }
              try {
                // Synthetic DOM click does not activate Chrome/iCloud Passwords suggestions.
                // Route a real pointer click through the existing trusted-input provider.
                if (page.trustedInput) {
                  await page.trustedInput({
                    kind: 'click',
                    x: beforeSafety.bounds!.x,
                    y: beforeSafety.bounds!.y,
                    button: 'left',
                    clickCount: 1,
                  });
                } else {
                  await page.mouse!.click(beforeSafety.bounds!.x, beforeSafety.bounds!.y, {
                    button: 'left',
                    clickCount: 1,
                  });
                }
              } catch {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_PASSWORD_AUTOFILL_OUTCOME_UNKNOWN',
                  'Password-field focus may have occurred; observe the exact tab instead of replaying.',
                  { retryable: false, effectOutcome: 'outcome_unknown' },
                );
              }
            }
            if (new URL(page.url()).origin !== expectedOrigin) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_AUTOFILL_OUTCOME_UNKNOWN',
                'The browser changed origins during autofill; inspect the resulting session before continuing.',
                { retryable: false, effectOutcome: 'outcome_unknown' },
              );
            }
            const after = await checkField();
            const afterSafety = await page.evaluate<ReturnType<typeof inspectSavedPasswordTarget>>(
              inspectSavedPasswordTarget as unknown as (...args: unknown[]) => unknown,
              {
                selector,
                kind: 'password',
              },
            );
            if (
              afterSafety.count !== 1 ||
              !afterSafety.kindValid ||
              !afterSafety.actionable ||
              !afterSafety.bounds?.visible ||
              after.filled !== afterSafety.filled
            ) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_PASSWORD_AUTOFILL_OUTCOME_UNKNOWN',
                'The password target changed during autofill; inspect the session without replaying.',
                { retryable: false, effectOutcome: 'outcome_unknown' },
              );
            }
            return {
              provider: browserResultProvider(connection.provider),
              sessionId: target.sessionId,
              origin: expectedOrigin,
              ...(usernameSelector ? { accountMatched: true } : {}),
              passwordFieldFilled: after.count === 1 && after.password && after.filled,
              nextAction: after.count === 1 && after.password && after.filled ? 'verify_login' : 'complete_os_autofill',
              loginVerified: false,
              credentialMaterialReturned: false,
              browserConnection: connection,
            };
          },
          { requireExistingResource: true },
        );
      }
      case 'type':
      case 'fill': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const text = requiredString(input.args.text, 'text');
        const timeoutMs = positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            if (input.actionId === 'fill' || !page.type) await page.fill(selector, text, { timeout: timeoutMs });
            else await page.type(selector, text, { timeout: timeoutMs });
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              input.actionId,
              `${input.actionId} ${selector} with ${text.length} characters.`,
              {
                selector,
                textLength: text.length,
              },
            );
          },
        );
      }
      case 'select_option': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const values = Array.isArray(input.args.values) ? input.args.values.map(String) : [];
        if (values.length === 0)
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'values is required.', { retryable: false });
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            if (!page.selectOption) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_SELECT_OPTION_UNAVAILABLE',
                'The active browser provider cannot select options safely.',
                { retryable: false },
              );
            }
            const selectedValues = await page.selectOption(selector, values, {
              timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
            });
            if (!Array.isArray(selectedValues) || selectedValues.length === 0) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_SELECT_OPTION_FAILED',
                'The browser provider did not retain any requested option selection.',
                { retryable: true, details: { selector, requestedCount: values.length } },
              );
            }
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'select_option',
              `Selected ${values.length} option(s) on ${selector}.`,
              { selector, values, selectedValues },
            );
          },
        );
      }
      case 'run_steps': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        // No implicit tab adoption or creation: a batch acts only on a saved,
        // exact session. Validate the entire sequence before any effect.
        if (!stringValue(input.args.session_id) || !target.existingSession) {
          throw new AssistantPluginError(
            'PLUGIN_BROWSER_BATCH_SESSION_REQUIRED',
            'run_steps requires an existing exact Browser session_id.',
            { retryable: false },
          );
        }
        const rawSteps = input.args.steps;
        if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 8) {
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'run_steps requires 1–8 bounded steps.', {
            retryable: false,
          });
        }
        type StepAction = 'fill' | 'click' | 'press' | 'wait_for_selector';
        const steps: Array<{
          action: StepAction;
          selector: string;
          text?: string;
          key?: string;
          state?: WaitForSelectorState;
          timeoutMs: number;
        }> = [];
        let totalTextLength = 0;
        for (const [index, raw] of rawSteps.entries()) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Invalid browser step ${index}.`, {
              retryable: false,
            });
          }
          const step = raw as Record<string, unknown>;
          const action = step.action;
          const allowed: readonly string[] =
            action === 'fill'
              ? ['action', 'selector', 'text', 'timeout_ms']
              : action === 'press'
                ? ['action', 'selector', 'key', 'timeout_ms']
                : action === 'wait_for_selector'
                  ? ['action', 'selector', 'state', 'timeout_ms']
                  : ['action', 'selector', 'timeout_ms'];
          if (
            !['fill', 'click', 'press', 'wait_for_selector'].includes(String(action)) ||
            Object.keys(step).some((key) => !allowed.includes(key)) ||
            typeof step.selector !== 'string' ||
            !step.selector.trim() ||
            step.selector.length > 1000 ||
            (step.timeout_ms !== undefined &&
              (typeof step.timeout_ms !== 'number' ||
                !Number.isFinite(step.timeout_ms) ||
                step.timeout_ms < 100 ||
                step.timeout_ms > 8000)) ||
            (action === 'fill' && (typeof step.text !== 'string' || !step.text || step.text.length > 10000)) ||
            (action === 'press' && (typeof step.key !== 'string' || !step.key.trim() || step.key.length > 100)) ||
            (action === 'wait_for_selector' &&
              step.state !== undefined &&
              !['visible', 'hidden', 'attached', 'detached'].includes(String(step.state)))
          ) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              `Invalid browser step ${index} arguments.`,
              { retryable: false },
            );
          }
          if (action === 'fill') totalTextLength += (step.text as string).length;
          if (totalTextLength > 20000) {
            throw new AssistantPluginError(
              'PLUGIN_ACTION_ARGUMENT_INVALID',
              'Browser batch text exceeds 20000 characters.',
              { retryable: false },
            );
          }
          steps.push({
            action: action as StepAction,
            selector: (step.selector as string).trim(),
            ...(action === 'fill' ? { text: step.text as string } : {}),
            ...(action === 'press' ? { key: (step.key as string).trim() } : {}),
            ...(action === 'wait_for_selector' ? { state: waitForSelectorState(step.state) } : {}),
            timeoutMs: typeof step.timeout_ms === 'number' ? step.timeout_ms : 5000,
          });
        }
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const completed: Array<{ index: number; action: StepAction; selector: string; durationMs: number }> = [];
            let providerBatchCount = 0;
            let providerBatchStepCount = 0;
            let providerBatchDurationMs = 0;
            for (let index = 0; index < steps.length; ) {
              const step = steps[index]!;
              if (step.action !== 'wait_for_selector' && page.runMutationSteps) {
                const batch: Array<{
                  index: number;
                  action: 'fill' | 'click' | 'press';
                  selector: string;
                  text?: string;
                  key?: string;
                }> = [];
                let nextIndex = index;
                while (nextIndex < steps.length && steps[nextIndex]!.action !== 'wait_for_selector') {
                  const mutation = steps[nextIndex]!;
                  batch.push({
                    index: nextIndex,
                    action: mutation.action as 'fill' | 'click' | 'press',
                    selector: mutation.selector,
                    ...(mutation.text !== undefined ? { text: mutation.text } : {}),
                    ...(mutation.key !== undefined ? { key: mutation.key } : {}),
                  });
                  nextIndex += 1;
                }
                if (batch.length > 1) {
                  const startedAt = performance.now();
                  let result: Awaited<ReturnType<NonNullable<PageLike['runMutationSteps']>>>;
                  try {
                    result = await page.runMutationSteps(batch);
                  } catch {
                    throw new AssistantPluginError(
                      'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
                      `Browser mutation batch outcome is unknown from step ${index}; reconcile the exact session before any retry.`,
                      {
                        retryable: false,
                        effectOutcome: 'outcome_unknown',
                        details: {
                          actionId: 'run_steps',
                          batchStartIndex: index,
                          completedSteps: completed.length,
                          providerBatchSteps: batch.length,
                          batchOutcome: 'unknown',
                        },
                      },
                    );
                  }
                  providerBatchDurationMs += performance.now() - startedAt;
                  providerBatchCount += 1;
                  providerBatchStepCount += batch.length;
                  completed.push(...result.completed);
                  if (result.failure) {
                    throw new AssistantPluginError(
                      'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
                      `Browser batch stopped at step ${result.failure.index}; reconcile the exact session before any retry.`,
                      {
                        retryable: false,
                        effectOutcome: 'outcome_unknown',
                        details: {
                          actionId: 'run_steps',
                          failedIndex: result.failure.index,
                          completedSteps: completed.length,
                          stepAction: result.failure.action,
                          providerBatchSteps: batch.length,
                          batchOutcome: 'step_failed',
                        },
                      },
                    );
                  }
                  if (result.completed.length !== batch.length) {
                    throw new AssistantPluginError(
                      'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
                      `Browser mutation batch returned an incomplete result from step ${index}; reconcile the exact session before any retry.`,
                      {
                        retryable: false,
                        effectOutcome: 'outcome_unknown',
                        details: {
                          actionId: 'run_steps',
                          batchStartIndex: index,
                          completedSteps: completed.length,
                          providerBatchSteps: batch.length,
                          batchOutcome: 'incomplete',
                        },
                      },
                    );
                  }
                  index = nextIndex;
                  continue;
                }
              }
              const startedAt = performance.now();
              try {
                if (step.action === 'fill') await page.fill(step.selector, step.text!, { timeout: step.timeoutMs });
                else if (step.action === 'click') await page.click(step.selector, { timeout: step.timeoutMs });
                else if (step.action === 'press')
                  await page.press(step.selector, step.key!, { timeout: step.timeoutMs });
                else await page.waitForSelector(step.selector, { state: step.state, timeout: step.timeoutMs });
              } catch {
                // The failing step itself may have taken effect. Never continue,
                // replay this batch, or expose typed field contents in errors.
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_MUTATION_OUTCOME_UNKNOWN',
                  `Browser batch stopped at step ${index}; reconcile the exact session before any retry.`,
                  {
                    retryable: false,
                    effectOutcome: 'outcome_unknown',
                    details: {
                      actionId: 'run_steps',
                      failedIndex: index,
                      completedSteps: completed.length,
                      stepAction: step.action,
                    },
                  },
                );
              }
              completed.push({
                index,
                action: step.action,
                selector: step.selector,
                durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
              });
              index += 1;
            }
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'run_steps',
              `Completed ${completed.length} bounded browser steps.`,
              {
                completedSteps: completed.length,
                steps: completed,
                ...(providerBatchCount > 0
                  ? {
                      providerBatchCount,
                      providerBatchStepCount,
                      providerBatchDurationMs: Math.round(providerBatchDurationMs * 10) / 10,
                    }
                  : {}),
              },
            );
          },
          { requireExistingResource: true },
        );
      }
      case 'press': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const key = requiredString(input.args.key, 'key');
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            await page.press(selector, key, {
              timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
            });
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'press',
              `Pressed ${key} on ${selector}.`,
              {
                selector,
                key,
              },
            );
          },
        );
      }
      case 'keyboard_shortcut': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const key = requiredString(input.args.key, 'key');
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            if (page.keyboard?.press) await page.keyboard.press(key);
            else
              await page.press('body', key, {
                timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
              });
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'keyboard_shortcut',
              `Pressed shortcut ${key}.`,
              { key },
            );
          },
        );
      }
      case 'trusted_input': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const kind = requiredString(input.args.kind, 'kind');
        if (!['click', 'move', 'wheel', 'drag', 'key', 'text'].includes(kind)) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'kind must be click, move, wheel, drag, key, or text.',
            { retryable: false },
          );
        }
        const guardSelector = stringValue(input.args.guard_selector);
        const hasFrameScope = Boolean(stringValue(input.args.frame_url) || stringValue(input.args.frame_name));
        if (hasFrameScope && !guardSelector) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'trusted_input frame scope requires guard_selector; trusted input coordinates are always main-viewport CSS pixels.',
            { retryable: false },
          );
        }
        if (guardSelector && kind !== 'click' && kind !== 'drag') {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'guard_selector is supported only for trusted_input click or drag.',
            { retryable: false },
          );
        }
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const nativeTrustedInput = connection.provider === 'macos-apple-events';
            if (nativeTrustedInput && !page.trustedInput) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
                'Native browser provider does not expose the stable macOS trusted-input broker.',
                { retryable: false, details: { provider: connection.provider, sessionId: target.sessionId } },
              );
            }
            if (!nativeTrustedInput && (!page.mouse || !page.keyboard)) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
                'Trusted browser input requires Playwright mouse/keyboard primitives or the stable native macOS trusted-input broker.',
                { retryable: false, details: { provider: connection.provider, sessionId: target.sessionId } },
              );
            }
            const button = input.args.button === 'middle' || input.args.button === 'right' ? input.args.button : 'left';
            let guard: Record<string, unknown> | undefined;
            if (guardSelector) {
              const point =
                kind === 'click'
                  ? { x: requiredFiniteNumber(input.args.x, 'x', 0), y: requiredFiniteNumber(input.args.y, 'y', 0) }
                  : {
                      x: requiredFiniteNumber(input.args.from_x, 'from_x', 0),
                      y: requiredFiniteNumber(input.args.from_y, 'from_y', 0),
                    };
              const selection = resolveBrowserEvaluationScope(page, input.args, connection);
              const observed = await selection.scope.evaluate<{
                trustedInputGuardVersion?: unknown;
                found?: unknown;
                visible?: unknown;
                selectorError?: unknown;
                bounds?: {
                  x?: unknown;
                  y?: unknown;
                  width?: unknown;
                  height?: unknown;
                  right?: unknown;
                  bottom?: unknown;
                };
              }>(trustedInputGuardScript(guardSelector));
              if (
                observed?.trustedInputGuardVersion !== 1 ||
                observed.found !== true ||
                observed.visible !== true ||
                !observed.bounds
              ) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                  'Trusted input guard selector is missing or not visibly actionable.',
                  {
                    retryable: true,
                    details: {
                      selector: guardSelector,
                      frame: selection.frame,
                      found: observed?.found,
                      visible: observed?.visible,
                      selectorError: observed?.selectorError,
                    },
                  },
                );
              }
              const finite = (value: unknown, field: string): number => {
                if (typeof value !== 'number' || !Number.isFinite(value)) {
                  throw new AssistantPluginError(
                    'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                    `Trusted input guard ${field} is not finite.`,
                    { retryable: true },
                  );
                }
                return value;
              };
              let bounds = {
                x: finite(observed.bounds.x, 'bounds.x'),
                y: finite(observed.bounds.y, 'bounds.y'),
                width: finite(observed.bounds.width, 'bounds.width'),
                height: finite(observed.bounds.height, 'bounds.height'),
                right: finite(observed.bounds.right, 'bounds.right'),
                bottom: finite(observed.bounds.bottom, 'bounds.bottom'),
              };
              if (selection.frame) {
                const offset = await resolveFrameViewportOffset(page, selection);
                if (!offset)
                  throw new AssistantPluginError(
                    'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                    'Trusted input frame offset is unavailable.',
                    { retryable: true },
                  );
                bounds = {
                  ...bounds,
                  x: bounds.x + offset.x,
                  y: bounds.y + offset.y,
                  right: bounds.right + offset.x,
                  bottom: bounds.bottom + offset.y,
                };
              }
              const metrics = await page.evaluate<{
                viewportMetricsVersion?: unknown;
                viewport?: { width?: unknown; height?: unknown };
              }>(VIEWPORT_METRICS_SCRIPT);
              const viewportWidth =
                metrics?.viewportMetricsVersion === 1 &&
                typeof metrics.viewport?.width === 'number' &&
                Number.isFinite(metrics.viewport.width)
                  ? metrics.viewport.width
                  : undefined;
              const viewportHeight =
                metrics?.viewportMetricsVersion === 1 &&
                typeof metrics.viewport?.height === 'number' &&
                Number.isFinite(metrics.viewport.height)
                  ? metrics.viewport.height
                  : undefined;
              if (viewportWidth === undefined || viewportHeight === undefined) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                  'Trusted input guard could not verify the top-level viewport.',
                  { retryable: true },
                );
              }
              const targetInViewport =
                bounds.right > 0 && bounds.bottom > 0 && bounds.x < viewportWidth && bounds.y < viewportHeight;
              const pointInViewport =
                point.x >= 0 && point.y >= 0 && point.x < viewportWidth && point.y < viewportHeight;
              const pointInsideTarget =
                point.x >= bounds.x && point.x <= bounds.right && point.y >= bounds.y && point.y <= bounds.bottom;
              if (!targetInViewport || !pointInViewport || !pointInsideTarget) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_TRUSTED_INPUT_GUARD_MISMATCH',
                  'Trusted input coordinates no longer match the guarded selector geometry.',
                  {
                    retryable: true,
                    details: {
                      selector: guardSelector,
                      frame: selection.frame,
                      point,
                      bounds,
                      targetInViewport,
                      pointInViewport,
                      pointInsideTarget,
                    },
                  },
                );
              }
              guard = {
                selector: guardSelector,
                ...(selection.frame ? { frame: selection.frame } : {}),
                point,
                bounds,
                targetInViewport: true,
                pointInViewport: true,
                pointInsideTarget: true,
              };
            }
            let trustedRequest: Record<string, unknown>;
            if (kind === 'click') {
              const x = requiredFiniteNumber(input.args.x, 'x', 0);
              const y = requiredFiniteNumber(input.args.y, 'y', 0);
              const clickCount = Math.min(Math.max(positiveNumber(input.args.click_count, 1), 1), 3);
              trustedRequest = { kind, x, y, button, clickCount };
              if (!nativeTrustedInput) await page.mouse!.click(x, y, { button, clickCount });
            } else if (kind === 'move') {
              const x = requiredFiniteNumber(input.args.x, 'x', 0);
              const y = requiredFiniteNumber(input.args.y, 'y', 0);
              const steps = Math.min(Math.max(positiveNumber(input.args.steps, 1), 1), 100);
              trustedRequest = { kind, x, y, steps };
              if (!nativeTrustedInput) await page.mouse!.move(x, y, { steps });
            } else if (kind === 'wheel') {
              const deltaX = requiredFiniteNumber(input.args.delta_x, 'delta_x');
              const deltaY = requiredFiniteNumber(input.args.delta_y, 'delta_y');
              trustedRequest = { kind, deltaX, deltaY };
              if (!nativeTrustedInput) await page.mouse!.wheel(deltaX, deltaY);
            } else if (kind === 'drag') {
              const fromX = requiredFiniteNumber(input.args.from_x, 'from_x', 0);
              const fromY = requiredFiniteNumber(input.args.from_y, 'from_y', 0);
              const toX = requiredFiniteNumber(input.args.to_x, 'to_x', 0);
              const toY = requiredFiniteNumber(input.args.to_y, 'to_y', 0);
              const steps = Math.min(Math.max(positiveNumber(input.args.steps, 10), 1), 100);
              trustedRequest = { kind, fromX, fromY, toX, toY, button, steps };
              if (!nativeTrustedInput) {
                await page.mouse!.move(fromX, fromY);
                await page.mouse!.down({ button });
                try {
                  await page.mouse!.move(toX, toY, { steps });
                } finally {
                  await page.mouse!.up({ button });
                }
              }
            } else if (kind === 'key') {
              const key = requiredString(input.args.key, 'key');
              trustedRequest = { kind, key };
              if (!nativeTrustedInput) await page.keyboard!.press(key);
            } else {
              const text = typeof input.args.text === 'string' ? input.args.text : undefined;
              if (text === undefined || text.length > 10_000) {
                throw new AssistantPluginError(
                  'PLUGIN_ACTION_ARGUMENT_INVALID',
                  'text is required and must be at most 10000 characters.',
                  { retryable: false },
                );
              }
              trustedRequest = { kind, text };
              if (!nativeTrustedInput) {
                if (!page.keyboard!.insertText) {
                  throw new AssistantPluginError(
                    'PLUGIN_BROWSER_TRUSTED_INPUT_UNAVAILABLE',
                    'This Playwright page does not expose trusted text insertion.',
                    { retryable: false },
                  );
                }
                await page.keyboard!.insertText(text);
              }
            }
            if (nativeTrustedInput) await page.trustedInput!(trustedRequest);
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'trusted_input',
              `Sent trusted browser input (${kind}).`,
              { kind, ...(guard ? { guard } : {}) },
            );
          },
        );
      }
      case 'dispatch_event': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const event = requiredString(input.args.event, 'event');
        if (!/^[A-Za-z][A-Za-z0-9:_-]{0,63}$/.test(event)) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'event must be a simple DOM event name (letters, digits, colon, underscore, or hyphen; max 64 chars).',
            { retryable: false },
          );
        }
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            const dispatched = await page.evaluate(
              (payload) => {
                const args = payload as { selector: string; event: string };
                const element = document.querySelector(args.selector);
                if (!element) throw new Error(`element not found: ${args.selector}`);
                const domEvent = new CustomEvent(args.event, { bubbles: true, composed: true, cancelable: true });
                const accepted = element.dispatchEvent(domEvent);
                return { accepted, defaultPrevented: domEvent.defaultPrevented };
              },
              { selector, event },
            );
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'dispatch_event',
              `Dispatched ${event} on ${selector}.`,
              {
                selector,
                event,
                dispatched,
              },
            );
          },
        );
      }
      case 'wait_for_selector': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const state = waitForSelectorState(input.args.state);
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            await page.waitForSelector(selector, {
              state,
              timeout: positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS),
            });
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'wait_for_selector',
              `Observed ${selector} in state ${state}.`,
              {
                selector,
                state,
              },
            );
          },
        );
      }
      case 'attach_local_file': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const single = stringValue(input.args.file_path);
        const many = stringList(input.args.file_paths);
        if (single && many) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'Use either file_path or file_paths, not both.',
            { retryable: false },
          );
        }
        const requested = many ?? (single ? [single] : []);
        if (requested.length === 0 || requested.length > 32) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'attach_local_file requires file_path or 1-32 file_paths.',
            { retryable: false },
          );
        }
        const resolved = resolveBrowserAttachmentPaths(input, requested, stringValue(input.args.target_key));
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            await page.evaluate(
              (payload) => {
                const args = payload as { selector: string; count: number };
                const el = document.querySelector(args.selector) as HTMLInputElement | null;
                if (!(el instanceof HTMLInputElement) || el.type !== 'file')
                  throw new Error(`file input not found: ${args.selector}`);
                if (args.count > 1 && !el.multiple)
                  throw new Error(`file input does not allow multiple files: ${args.selector}`);
              },
              { selector, count: resolved.length },
            );
            if (typeof page.setInputFiles !== 'function') {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_FILE_ATTACH_UNSUPPORTED',
                'The selected browser provider does not support local file attachment.',
                { retryable: false },
              );
            }
            await page.setInputFiles(selector, resolved.length === 1 ? resolved[0] : resolved);
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            const fileNames = resolved.map((path) => basename(path));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'attach_local_file',
              `Attached ${resolved.length} local file(s) to ${selector}.`,
              {
                selector,
                fileCount: resolved.length,
                fileNames,
                ...(resolved.length === 1 ? { fileName: fileNames[0] } : {}),
              },
            );
          },
        );
      }
      case 'await_file_transfer': {
        const target = resolveActionTarget(input.repoRoot, input.args);
        const selector = requiredString(input.args.selector, 'selector');
        const requestedName = stringValue(input.args.suggested_name);
        const downloadDir = browserStateDir(input.repoRoot, 'downloads');
        mkdirSync(downloadDir, { recursive: true });
        return await withPage(
          input.actionId,
          input.repoRoot,
          current,
          target,
          input.args,
          async (page, _diagnostics, connection) => {
            if (connection.provider === 'macos-apple-events') {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_NATIVE_ACTION_UNSUPPORTED',
                'Native Apple Events attachment does not support download capture. Use CDP or a managed browser context.',
                { retryable: false },
              );
            }
            if (!page.waitForEvent) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_DOWNLOAD_UNAVAILABLE',
                'The selected Playwright page does not expose download events; refusing to fabricate a download artifact.',
                { retryable: false, details: { provider: connection.provider } },
              );
            }
            const timeout = positiveNumber(input.args.timeout_ms, current.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
            let download: BrowserDownloadLike;
            try {
              [download] = await Promise.all([
                page.waitForEvent('download', { timeout }),
                page.click(selector, { timeout }),
              ]);
            } catch (error) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_DOWNLOAD_FAILED',
                'Browser download did not start successfully after the authorized click.',
                {
                  retryable: true,
                  details: { selector, cause: error instanceof Error ? error.message : String(error) },
                },
              );
            }
            const browserSuggestedName = download.suggestedFilename();
            if (
              isBlockedExecutableArtifactName(browserSuggestedName) ||
              isBlockedExecutableArtifactName(requestedName)
            ) {
              await download.delete?.().catch(() => undefined);
              throw new AssistantPluginError(
                'PLUGIN_POLICY_BLOCKED',
                'Downloaded executable files are not retained or auto-opened and were discarded.',
                {
                  retryable: false,
                  details: { suggestedFilename: browserSuggestedName },
                },
              );
            }
            if (download.failure) {
              const failure = await download.failure();
              if (failure) {
                throw new AssistantPluginError(
                  'PLUGIN_BROWSER_DOWNLOAD_FAILED',
                  'Browser reported that the download failed.',
                  { retryable: true, details: { selector, cause: failure } },
                );
              }
            }
            const safeName = safeDownloadArtifactName(requestedName, browserSuggestedName);
            const dest = uniqueDownloadArtifactPath(downloadDir, safeName);
            try {
              await download.saveAs(dest);
            } catch (error) {
              rmSync(dest, { force: true });
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_DOWNLOAD_FAILED',
                'Browser download could not be saved into Forge artifact storage.',
                {
                  retryable: true,
                  details: { selector, cause: error instanceof Error ? error.message : String(error) },
                },
              );
            }
            if (!existsSync(dest)) {
              throw new AssistantPluginError(
                'PLUGIN_BROWSER_DOWNLOAD_FAILED',
                'Browser download save completed without producing an artifact; refusing false success.',
                { retryable: true, details: { selector } },
              );
            }
            await delay(browserExplicitPostActionWaitMs(input.args.post_action_wait_ms));
            return finalizeInteractiveAction(
              input.repoRoot,
              current,
              page,
              target,
              connection,
              'await_file_transfer',
              `Captured download artifact for ${selector}.`,
              {
                selector,
                download: {
                  path: dest,
                  relativePath: relative(input.repoRoot, dest),
                  fileName: basename(dest),
                  browserSuggestedName,
                  autoOpened: false,
                },
              },
            );
          },
        );
      }
      default:
        throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `browser/${input.actionId} is not supported.`, {
          retryable: false,
        });
    }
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
