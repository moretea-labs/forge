import type { BrowserCdpSessionLike } from '../browser-cdp-session';
import type { MacOsBrowserCreateTabEvidence, MacOsBrowserProduct, MacOsBrowserTabRef } from '../browser-macos-bridge';
import type { BrowserPluginConfig, BrowserProfileSelection } from '../browser-config-policy';
import type { AssistantPluginActionExecutionInput, AssistantPluginHealth } from '../types';
import type {
  BrowserConnectionFallback,
  BrowserMode,
  BrowserProfileMode,
  BrowserSessionConnectionState,
  BrowserSessionInventoryItem,
  BrowserSessionResumeDiagnostic,
  BrowserSessionState,
  BrowserTabMatchReason,
  BrowserTabResumeState,
  CdpAttachAttempt,
} from '../../../../packages/protocols/browser/index';

export type BrowserSessionInventory = {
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

export interface BrowserActionTarget {
  sessionId: string;
  url: string;
  existingSession?: BrowserSessionState;
  captureAfterAction?: boolean;
}

export interface BrowserActionScreenshot {
  path: string;
  relativePath: string;
  bytes: number;
}

export type BrowserExtensionTargetLike = { url(): string };

export type BrowserContextLike = {
  pages(): PageLike[];
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
  browser?(): BrowserLike | null;
  serviceWorkers?(): BrowserExtensionTargetLike[];
  backgroundPages?(): BrowserExtensionTargetLike[];
};

export type BrowserLike = {
  contexts(): BrowserContextLike[];
  newContext?(): Promise<BrowserContextLike>;
  newBrowserCDPSession?(): Promise<BrowserCdpSessionLike>;
  close?(): Promise<void>;
  disconnect?(): Promise<void> | void;
};

export type FrameLike = {
  url(): string;
  name(): string;
  evaluate<T>(expression: string | ((...args: unknown[]) => unknown), arg?: unknown): Promise<T>;
  click?(selector: string, options?: Record<string, unknown>): Promise<void>;
  dblclick?(selector: string, options?: Record<string, unknown>): Promise<void>;
  hover?(selector: string, options?: Record<string, unknown>): Promise<void>;
  focus?(selector: string, options?: Record<string, unknown>): Promise<void>;
  check?(selector: string, options?: Record<string, unknown>): Promise<void>;
  uncheck?(selector: string, options?: Record<string, unknown>): Promise<void>;
  fill?(selector: string, value: string, options?: Record<string, unknown>): Promise<void>;
  type?(selector: string, value: string, options?: Record<string, unknown>): Promise<void>;
  frameElement?(): Promise<{ boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> }>;
};

export type BrowserDownloadLike = {
  suggestedFilename(): string;
  saveAs(path: string): Promise<void>;
  failure?(): Promise<string | null>;
  delete?(): Promise<void>;
};

export type PageLike = {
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

export type PlaywrightRuntime = {
  chromium: {
    launchPersistentContext(userDataDir: string, options: Record<string, unknown>): Promise<BrowserContextLike>;
    connectOverCDP?(endpointURL: string, options?: Record<string, unknown>): Promise<BrowserLike>;
  };
};

export interface BrowserPluginRuntimeHooks {
  now(): string;
  moduleAvailable(name: string, repoRoot?: string): boolean;
  loadPlaywright(repoRoot?: string): PlaywrightRuntime;
  fetchJson(url: string, timeoutMs: number): Promise<unknown>;
  activateNativeBrowserApplication(
    input: AssistantPluginActionExecutionInput,
    product: MacOsBrowserProduct,
  ): Promise<void>;
  listProcesses(): Array<{ pid: number; command: string }>;
  signalProcess(pid: number, signal: NodeJS.Signals): boolean;
  launchProcess(executable: string, args: string[]): { pid?: number };
  allocateLoopbackPort(): Promise<number>;
  connectBrowserCdp(endpoint: string, timeoutMs: number): Promise<BrowserCdpSessionLike>;
}

export interface ManagedBrowserContextState {
  repoRoot: string;
  profilePath: string;
  context: BrowserContextLike;
  pagesBySession: Map<string, PageLike>;
}

export interface BrowserTabInventoryEntry {
  index: number;
  key: string;
  url: string;
  title?: string;
  ownerToken?: string;
}

export interface BrowserConnectionSummary {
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

export interface BrowserOpenHandle {
  page: PageLike;
  diagnostics: PageDiagnostics;
  connection: BrowserConnectionSummary;
  close(): Promise<void>;
}

export interface PageDiagnostics {
  consoleErrors: Array<{ type: string; text: string }>;
  failedRequests: Array<{ url: string; method?: string; status?: number; failure?: string }>;
  navigation?: { url: string; status?: number };
}

export type BrowserEvaluationScope = Pick<PageLike, 'evaluate' | 'readText'>;

export type BrowserFrameSelection = {
  scope: BrowserEvaluationScope;
  frame?: { url: string; name: string };
  frameHandle?: FrameLike;
};

export interface BrowserActionRuntimeDeps {
  BROWSER_PLUGIN_ID: string;
  runtimeHooks: BrowserPluginRuntimeHooks;
  managedBrowserContexts: Map<string, Promise<ManagedBrowserContextState>>;
  managedExtensionPaths: Map<string, Set<string>>;
  browserExplicitSessionRequiresExistingResource: (
    actionId: string,
    explicitSessionId: string | undefined,
    existingSessionPresent: boolean,
  ) => boolean;
  saveConfig: (
    input: Pick<AssistantPluginActionExecutionInput, 'controllerHome' | 'repoId' | 'repoRoot'>,
    patch: Partial<BrowserPluginConfig>,
  ) => BrowserPluginConfig;
  sessionIdFor: (url: string) => string;
  resolveActionTarget: (repoRoot: string, args: Record<string, unknown>) => BrowserActionTarget;
  sessionFromPage: (
    target: BrowserActionTarget,
    pageUrl: string,
    title: string,
    connection?: BrowserConnectionSummary,
  ) => BrowserSessionState;
  screenshotFilePath: (repoRoot: string, actionId: string, sessionId: string, url: string) => string;
  safeDownloadArtifactName: (requestedName: string | undefined, browserSuggestedName: string | undefined) => string;
  isBlockedExecutableArtifactName: (name: string | undefined) => boolean;
  uniqueDownloadArtifactPath: (downloadDir: string, fileName: string) => string;
  browserResultProvider: (
    provider: BrowserSessionConnectionState['provider'] | BrowserConnectionSummary['provider'] | undefined,
  ) => 'playwright' | 'macos-apple-events';
  delay: (ms: number) => Promise<void>;
  nativeBrowserTabTargetId: (product: MacOsBrowserProduct, ref: MacOsBrowserTabRef) => string;
  selectedProfile: (
    config: BrowserPluginConfig,
    repoRoot: string,
    activeMode?: BrowserMode,
    sessionId?: string,
  ) => BrowserProfileSelection;
  establishAuthoritativeNativeForeground: (
    input: AssistantPluginActionExecutionInput,
    page: PageLike,
    connection: BrowserConnectionSummary,
    target: BrowserActionTarget,
    waitMs: number,
  ) => Promise<{ frontmost: boolean; active: boolean }>;
  tabKey: (url: string, title?: string) => string;
  refreshConnectionTab: (
    connection: BrowserConnectionSummary,
    pageUrl: string,
    title: string,
    matchedBy?: BrowserTabMatchReason,
    ownership?: Pick<BrowserTabResumeState, 'ownership' | 'ownerToken' | 'windowId' | 'tabId'>,
  ) => BrowserConnectionSummary;
  waitForCdpEndpoint: (endpoint: string, timeoutMs: number) => Promise<CdpAttachAttempt>;
  managedContextKey: (profile: BrowserProfileSelection) => string;
  evictManagedContext: (key: string) => Promise<void>;
  closeManagedContextsForRepo: (repoRoot: string, options?: { strict?: boolean }) => Promise<void>;
  managedContextState: (
    runtime: PlaywrightRuntime,
    repoRoot: string,
    config: BrowserPluginConfig,
    profile: BrowserProfileSelection,
  ) => Promise<ManagedBrowserContextState>;
  runtimeManagedPageForSession: (
    repoRoot: string,
    config: BrowserPluginConfig,
    session: BrowserSessionState,
  ) => Promise<{ page: PageLike; profile: BrowserProfileSelection } | undefined>;
  closeManagedSessionPage: (
    repoRoot: string,
    config: BrowserPluginConfig,
    session: BrowserSessionState,
  ) => Promise<boolean>;
  closeAttachedCdpSessionPage: (
    repoRoot: string,
    config: BrowserPluginConfig,
    session: BrowserSessionState,
  ) => Promise<boolean>;
  browserLevelCdp: (
    repoRoot: string,
    config: BrowserPluginConfig,
  ) => Promise<{ browser: BrowserLike; session: BrowserCdpSessionLike; endpoint: string } | undefined>;
  closeBrowserLevelCdp: (handle: { browser: BrowserLike; session: BrowserCdpSessionLike }) => Promise<void>;
  withPage: <T>(
    actionId: string,
    repoRoot: string,
    config: BrowserPluginConfig,
    target: BrowserActionTarget,
    args: Record<string, unknown>,
    run: (page: PageLike, diagnostics: PageDiagnostics, connection: BrowserConnectionSummary) => Promise<T>,
    options?: { persistSession?: boolean; requireExistingResource?: boolean; pruneStaleSessionMetadata?: boolean },
  ) => Promise<T>;
  listSavedSessions: (repoRoot: string) => BrowserSessionState[];
  inspectSavedSessions: (
    repoRoot: string,
    config: BrowserPluginConfig,
    options?: { pruneDead?: boolean; nativeOnly?: boolean },
  ) => Promise<BrowserSessionInventory>;
  resolveBrowserEvaluationScope: (
    page: PageLike,
    args: Record<string, unknown>,
    connection: BrowserConnectionSummary,
  ) => BrowserFrameSelection;
  resolveFrameViewportOffset: (
    page: PageLike,
    selection: BrowserFrameSelection,
  ) => Promise<{ x: number; y: number; width: number; height: number } | undefined>;
  extractText: (
    scope: BrowserEvaluationScope,
    selector: string | undefined,
    maxChars: number,
  ) => Promise<Record<string, unknown>>;
  readPageIdentity: (
    page: PageLike,
    connection?: BrowserConnectionSummary,
    expectedUrl?: string,
    preferObservedDom?: boolean,
    preferVerifiedActivation?: boolean,
  ) => Promise<{ url: string; title: string }>;
  finalizeInteractiveAction: (
    repoRoot: string,
    config: BrowserPluginConfig,
    page: PageLike,
    target: BrowserActionTarget,
    connection: BrowserConnectionSummary,
    actionId: string,
    summary: string,
    extra?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  health: (config: BrowserPluginConfig, repoRoot?: string) => AssistantPluginHealth;
  resolveBrowserAttachmentPaths: (
    input: AssistantPluginActionExecutionInput,
    requested: string[],
    targetKey?: string,
  ) => string[];
  executeBrowserPluginAction: (input: AssistantPluginActionExecutionInput) => Promise<Record<string, unknown>>;
}

export interface BrowserActionContext {
  input: AssistantPluginActionExecutionInput;
  current: BrowserPluginConfig;
  deps: BrowserActionRuntimeDeps;
}

export interface BrowserConnectionLifecycleDeps {
  getRuntimeHooks: () => BrowserPluginRuntimeHooks;
  managedBrowserContexts: Map<string, Promise<ManagedBrowserContextState>>;
  managedExtensionPaths: Map<string, Set<string>>;
  attachDiagnostics: (page: PageLike) => PageDiagnostics;
  delay: (ms: number) => Promise<void>;
  inventoryTabs: (context: BrowserContextLike) => Promise<BrowserTabInventoryEntry[]>;
  isBlankPage: (url: string) => boolean;
  nativeReplacementAssignmentProvenanceProvesTarget: (
    evidence: MacOsBrowserCreateTabEvidence | undefined,
    requestedUrl: string,
    replacementRef: MacOsBrowserTabRef,
  ) => boolean;
  nativeReplacementMismatchDiagnostic: (input: {
    requestedUrl: string;
    actualUrl: string;
    previousUrl?: string;
    obsoleteRef?: MacOsBrowserTabRef;
    replacementRef?: MacOsBrowserTabRef;
  }) => {
    sameTargetOrigin: boolean;
    samePreviousOrigin: boolean;
    samePreviousUrl: boolean;
    sameTabRef: boolean;
    actualScheme: string;
  };
  nativeReplacementPostAssignmentUrlMatchesTarget: (
    requestedUrl: string,
    actualUrl: string,
    assignmentProvenanceProven: boolean,
  ) => boolean;
  nativeReplacementUrlMatchesTarget: (requestedUrl: string, actualUrl: string) => boolean;
  readPageIdentity: (
    page: PageLike,
    connection?: BrowserConnectionSummary,
    expectedUrl?: string,
    preferObservedDom?: boolean,
    preferVerifiedActivation?: boolean,
  ) => Promise<{ url: string; title: string }>;
  refreshConnectionTab: (
    connection: BrowserConnectionSummary,
    pageUrl: string,
    title: string,
    matchedBy?: BrowserTabMatchReason,
    ownership?: Pick<BrowserTabResumeState, 'ownership' | 'ownerToken' | 'windowId' | 'tabId'>,
  ) => BrowserConnectionSummary;
  sameOrigin: (left: string, right: string) => boolean;
  selectPage: (
    context: BrowserContextLike,
    target: BrowserActionTarget,
    options?: { allowBlank?: boolean; allowNewPage?: boolean; bringToFront?: boolean; requireOwnedToken?: boolean },
  ) => Promise<{
    page: PageLike;
    matchedBy: BrowserTabMatchReason;
    inventory: BrowserTabInventoryEntry[];
    selectedEntry?: BrowserTabInventoryEntry;
    sessionResume?: BrowserSessionResumeDiagnostic;
  }>;
  selectedProfile: (
    config: BrowserPluginConfig,
    repoRoot: string,
    activeMode?: BrowserMode,
    sessionId?: string,
  ) => BrowserProfileSelection;
  sessionFromPage: (
    target: BrowserActionTarget,
    pageUrl: string,
    title: string,
    connection?: BrowserConnectionSummary,
  ) => BrowserSessionState;
  settleNativeCreatedPageIdentity: (
    page: {
      waitForLoadState: (state?: string, options?: Record<string, unknown>) => Promise<void>;
      identity: () => Promise<{ url: string; title: string }>;
    },
    state: string,
    timeoutMs: number,
    target?: { requestedUrl: string; previousUrl?: string },
  ) => Promise<{ url: string; title: string }>;
  tabKey: (url: string, title?: string) => string;
}
