/**
 * Browser plugin configuration normalization, schema migration, validation,
 * profile path resolution, and URL/argument parsing policy.
 *
 * Extracted from plugins/browser-adapter.ts so deterministic config/input
 * rules stay decoupled from Playwright/CDP/native browser session execution.
 */
import { existsSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { MAX_BROWSER_CDP_ENDPOINT_CANDIDATES } from '../../../packages/plugin-runtime/browser/runtime-contract';
import type {
  BrowserCdpAttachFallback,
  BrowserMode,
  BrowserProfileMode,
  BrowserSessionState,
} from '../../../packages/protocols/browser/index';
import type { MacOsBrowserProduct } from './browser-macos-bridge';
import { browserStateDir } from './browser-session-store';
import { AssistantPluginError } from './errors';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_TEXT_CHARS = 20_000;
export const DEFAULT_CDP_DISCOVERY_TIMEOUT_MS = 1_500;
export const MAX_CDP_DISCOVERY_TIMEOUT_MS = 5_000;

export type WaitUntil = 'load' | 'domcontentloaded' | 'networkidle';
export type WaitForSelectorState = 'attached' | 'detached' | 'visible' | 'hidden';
export type BrowserChannel = 'chromium' | 'chrome' | 'chrome-beta' | 'chrome-dev' | 'chrome-canary';
export type BrowserNativeAttachMode = 'auto' | 'disabled';

export const CURRENT_BROWSER_CONFIG_SCHEMA_VERSION = 3 as const;
export const DEFAULT_USER_BROWSER_CHANNEL: BrowserChannel = 'chrome';
export const DEFAULT_USER_NATIVE_BROWSER_CANDIDATES: MacOsBrowserProduct[] = ['chrome', 'vivaldi'];

export interface BrowserPluginConfig {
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

export type PersistedBrowserPluginConfig = Partial<Omit<BrowserPluginConfig, 'schemaVersion'>> & {
  schemaVersion?: 1 | 2 | 3;
};

export interface BrowserProfileSelection {
  profileDir: string;
  profileDirectory?: string;
  selectedProfilePath: string;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

export function requiredFiniteNumber(value: unknown, name: string, min = -100_000, max = 100_000): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `${name} must be a finite number between ${min} and ${max}.`,
      { retryable: false },
    );
  }
  return value;
}

export function browserProfileMode(value: unknown): BrowserProfileMode | undefined {
  return value === 'repo_local' || value === 'custom' ? value : undefined;
}

export function browserMode(value: unknown): BrowserMode | undefined {
  return value === 'client_webview_preferred' ||
    value === 'attach_preferred' ||
    value === 'managed_persistent' ||
    value === 'isolated'
    ? value
    : undefined;
}

export function browserChannel(value: unknown): BrowserChannel | undefined {
  return value === 'chromium' ||
    value === 'chrome' ||
    value === 'chrome-beta' ||
    value === 'chrome-dev' ||
    value === 'chrome-canary'
    ? value
    : undefined;
}

export function browserCdpAttachFallback(value: unknown): BrowserCdpAttachFallback | undefined {
  return value === 'managed_persistent' || value === 'fail_closed' ? value : undefined;
}

export function browserNativeAttachMode(value: unknown): BrowserNativeAttachMode | undefined {
  return value === 'auto' || value === 'disabled' ? value : undefined;
}

export function browserProductList(value: unknown): MacOsBrowserProduct[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value
    .map((entry) => String(entry).trim().toLowerCase())
    .filter((entry): entry is MacOsBrowserProduct => entry === 'chrome' || entry === 'vivaldi');
  return normalized.length > 0 ? Array.from(new Set(normalized)) : undefined;
}

export function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value.map((entry) => String(entry).trim()).filter(Boolean);
  return normalized.length > 0 ? Array.from(new Set(normalized)) : undefined;
}

export function defaultProfileDir(repoRoot: string): string {
  return join(browserStateDir(repoRoot, 'profiles'), 'default');
}

export function isolatedProfileDir(repoRoot: string, sessionId: string): string {
  return join(browserStateDir(repoRoot, 'profiles'), 'isolated', sessionId.replace(/[^a-zA-Z0-9_-]/g, '_'));
}

export function resolveConfiguredPath(repoRoot: string, value: string): string {
  return resolve(repoRoot, value);
}

export function resolveProfileSelection(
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

export function normalizeConfig(raw: PersistedBrowserPluginConfig): BrowserPluginConfig {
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

export function migrateLegacyRepositoryConfig(raw: PersistedBrowserPluginConfig): PersistedBrowserPluginConfig {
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

export function parsedAbsoluteUrl(value: unknown): { raw: string; parsed: URL } {
  const raw = stringValue(value);
  if (!raw) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'url is required.', { retryable: false });
  try {
    return { raw, parsed: new URL(raw) };
  } catch {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'url must be absolute.', { retryable: false });
  }
}

export function unsupportedUrlProtocol(value: unknown, raw: string, protocol: string): never {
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

export function normalizedUrl(value: unknown): string {
  const { raw, parsed } = parsedAbsoluteUrl(value);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') unsupportedUrlProtocol(value, raw, parsed.protocol);
  return parsed.toString();
}

export function normalizedExplicitNativeAdoptionUrl(value: unknown): string {
  const { raw, parsed } = parsedAbsoluteUrl(value);
  if (!['https:', 'http:', 'chrome:', 'vivaldi:'].includes(parsed.protocol))
    unsupportedUrlProtocol(value, raw, parsed.protocol);
  return parsed.toString();
}

export function browserInternalUrlProduct(value: unknown): MacOsBrowserProduct | undefined {
  const { parsed } = parsedAbsoluteUrl(value);
  return parsed.protocol === 'chrome:' ? 'chrome' : parsed.protocol === 'vivaldi:' ? 'vivaldi' : undefined;
}

export function explicitNativeAdoptionUrlsMatch(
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

export function isExplicitNativeUserOwnedSession(session: BrowserSessionState): boolean {
  return (
    session.browser?.provider === 'macos-apple-events' &&
    session.browser.tab?.ownership === 'user_owned' &&
    (session.browser.browserProduct === 'chrome' || session.browser.browserProduct === 'vivaldi')
  );
}

export function normalizedSavedSessionUrl(session: BrowserSessionState): string {
  return isExplicitNativeUserOwnedSession(session)
    ? normalizedExplicitNativeAdoptionUrl(session.url)
    : normalizedUrl(session.url);
}

export function waitUntil(value: unknown): WaitUntil {
  return value === 'load' || value === 'networkidle' || value === 'domcontentloaded' ? value : 'domcontentloaded';
}

export function waitForSelectorState(value: unknown): WaitForSelectorState {
  return value === 'attached' || value === 'detached' || value === 'hidden' || value === 'visible' ? value : 'visible';
}

export function parseProfileModeInput(value: unknown): BrowserProfileMode | undefined {
  if (value === undefined) return undefined;
  const parsed = browserProfileMode(value);
  if (parsed) return parsed;
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'profile_mode must be repo_local or custom.', {
    retryable: false,
  });
}

export function parseBrowserModeInput(value: unknown): BrowserMode | undefined {
  if (value === undefined) return undefined;
  const parsed = browserMode(value);
  if (parsed) return parsed;
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    'browser_mode must be client_webview_preferred, attach_preferred, managed_persistent, or isolated.',
    { retryable: false },
  );
}

export function parseBrowserChannelInput(value: unknown): BrowserChannel | undefined {
  if (value === undefined) return undefined;
  const parsed = browserChannel(value);
  if (parsed) return parsed;
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    'browser_channel must be chromium, chrome, chrome-beta, chrome-dev, or chrome-canary.',
    { retryable: false },
  );
}

export function parseCdpAttachFallbackInput(value: unknown): BrowserCdpAttachFallback | undefined {
  if (value === undefined) return undefined;
  const parsed = browserCdpAttachFallback(value);
  if (parsed) return parsed;
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    'cdp_attach_fallback must be managed_persistent or fail_closed.',
    { retryable: false },
  );
}

export function parseNativeAttachModeInput(value: unknown): BrowserNativeAttachMode | undefined {
  if (value === undefined) return undefined;
  const parsed = browserNativeAttachMode(value);
  if (parsed) return parsed;
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'native_attach_mode must be auto or disabled.', {
    retryable: false,
  });
}

export function parseNativeBrowserCandidatesInput(value: unknown): MacOsBrowserProduct[] | undefined {
  if (value === undefined) return undefined;
  const parsed = browserProductList(value);
  if (parsed) return parsed;
  throw new AssistantPluginError(
    'PLUGIN_ACTION_ARGUMENT_INVALID',
    'native_browser_candidates must contain chrome and/or vivaldi.',
    { retryable: false },
  );
}

export function effectiveBrowserActionConfig(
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

export function cdpEndpoints(config: BrowserPluginConfig): string[] {
  return Array.from(
    new Set(
      [...(config.cdpEndpoint ? [config.cdpEndpoint] : []), ...(config.cdpEndpointCandidates ?? [])]
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ).slice(0, MAX_BROWSER_CDP_ENDPOINT_CANDIDATES);
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized === '[::1]';
}

export function cdpEndpointValidationError(endpoint: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return `Invalid CDP endpoint URL: ${endpoint}`;
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    return `CDP endpoint must use http, https, ws, or wss: ${endpoint}`;
  }
  const authority = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(endpoint.trim())?.[1] ?? '';
  if (authority.includes('@')) {
    return `CDP endpoint must not contain userinfo: ${endpoint}`;
  }
  if (parsed.username || parsed.password) {
    return `CDP endpoint must not contain credentials: ${endpoint}`;
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    return `CDP endpoint must be loopback-only: ${endpoint}`;
  }
  return undefined;
}

export function validateConfig(config: BrowserPluginConfig): string[] {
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

export function configWarnings(config: BrowserPluginConfig): string[] {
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

export function requiredString(value: unknown, field: string): string {
  const normalized = stringValue(value);
  if (!normalized) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${field} is required.`, { retryable: false });
  }
  return normalized;
}

export function comparableUrl(value: string): string {
  try {
    return new URL(value).toString();
  } catch {
    return value;
  }
}
