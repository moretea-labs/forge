import { createHash } from 'crypto';
import type { AssistantPluginHealth, AssistantPluginLifecycleState, AssistantPluginPermissionScope } from './types';
import { AssistantPluginError, toAssistantPluginError } from './errors';
import { bootstrapManagedRuntimeEnv } from '../shared/managed-env';
import {
  GoogleCredentialStoreError,
  readStoredGoogleClientSecret,
  readStoredGoogleRefreshToken,
} from '../safe-tooling/google-credential-store';
import { recordUnattendedCredentialHandoff } from '../safe-tooling/brokered-connection-authorization';
import {
  readControllerPluginConfig,
  writeControllerPluginConfig,
  type PluginConfigAdapterContext,
} from './config-store';

export type GoogleProviderKind = 'mock' | 'google-workspace';
export type GoogleService = 'gmail' | 'calendar' | 'tasks';

export interface GooglePluginBaseConfig {
  schemaVersion: 1;
  enabled: boolean;
  provider: GoogleProviderKind;
  accountEmail?: string;
  defaultTimeoutMs?: number;
}

export interface GmailPluginConfig extends GooglePluginBaseConfig {
  defaultQuery?: string;
}

export interface GoogleCalendarPluginConfig extends GooglePluginBaseConfig {
  calendarId?: string;
  timezone?: string;
}

export interface GoogleTasksPluginConfig extends GooglePluginBaseConfig {
  taskListId?: string;
  includeCompleted?: boolean;
}

export type GooglePluginConfig = GmailPluginConfig | GoogleCalendarPluginConfig | GoogleTasksPluginConfig;

export interface GoogleAuthState {
  provider: GoogleProviderKind;
  ready: boolean;
  authenticated: boolean;
  probed: boolean;
  credentialSource?: string;
  accessToken?: string;
  refreshReady?: boolean;
  keychainLocked?: boolean;
  errors: string[];
  warnings: string[];
}

export interface GoogleApiRequestOptions {
  service: GoogleService;
  path: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  accessToken: string;
  timeoutMs?: number;
}

const REFRESH_REQUIRED_ACCESS_TOKEN = '__forge_refresh_required__';

interface CachedGoogleCredential {
  accessToken: string;
  expiresAt: number;
  source: string;
}

const GOOGLE_ACCESS_TOKEN_CACHE = new Map<GoogleService, CachedGoogleCredential>();
const VERIFIED_GOOGLE_TOKEN_FINGERPRINTS = new Map<string, number>();

function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function verifiedToken(token: string): boolean {
  const verifiedAt = VERIFIED_GOOGLE_TOKEN_FINGERPRINTS.get(tokenFingerprint(token));
  return Boolean(verifiedAt && Date.now() - verifiedAt < 24 * 60 * 60_000);
}

function cachedGoogleToken(service: GoogleService): CachedGoogleCredential | undefined {
  const cached = GOOGLE_ACCESS_TOKEN_CACHE.get(service);
  if (!cached || cached.expiresAt <= Date.now() + 30_000) return undefined;
  return cached;
}

function firstEnv(names: string[]): { name: string; value: string } | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return { name, value };
  }
  return undefined;
}

function refreshTokenEnvNames(service: GoogleService): string[] {
  return [
    `FORGE_${service.toUpperCase()}_REFRESH_TOKEN`,
    service === 'gmail' ? 'FORGE_GMAIL_REFRESH_TOKEN' : '',
    service === 'calendar' ? 'FORGE_GOOGLE_CALENDAR_REFRESH_TOKEN' : '',
    service === 'tasks' ? 'FORGE_GOOGLE_TASKS_REFRESH_TOKEN' : '',
    'FORGE_GOOGLE_WORKSPACE_REFRESH_TOKEN',
    'FORGE_GOOGLE_REFRESH_TOKEN',
  ].filter(Boolean);
}

function clientIdEnvNames(service: GoogleService): string[] {
  return [
    `FORGE_${service.toUpperCase()}_CLIENT_ID`,
    service === 'calendar' ? 'FORGE_GOOGLE_CALENDAR_CLIENT_ID' : '',
    service === 'tasks' ? 'FORGE_GOOGLE_TASKS_CLIENT_ID' : '',
    'FORGE_GOOGLE_WORKSPACE_CLIENT_ID',
    'FORGE_GOOGLE_CLIENT_ID',
  ].filter(Boolean);
}

function clientSecretEnvNames(service: GoogleService): string[] {
  return [
    `FORGE_${service.toUpperCase()}_CLIENT_SECRET`,
    service === 'calendar' ? 'FORGE_GOOGLE_CALENDAR_CLIENT_SECRET' : '',
    service === 'tasks' ? 'FORGE_GOOGLE_TASKS_CLIENT_SECRET' : '',
    'FORGE_GOOGLE_WORKSPACE_CLIENT_SECRET',
    'FORGE_GOOGLE_CLIENT_SECRET',
  ].filter(Boolean);
}

function refreshCredential(service: GoogleService): { name: string; value: string } | undefined {
  const fromEnv = firstEnv(refreshTokenEnvNames(service));
  if (fromEnv) return fromEnv;
  const stored = readStoredGoogleRefreshToken(service);
  return stored ? { name: stored.source, value: stored.token } : undefined;
}

function clientSecretCredential(service: GoogleService): { name: string; value: string } | undefined {
  const fromEnv = firstEnv(clientSecretEnvNames(service));
  if (fromEnv) return fromEnv;
  const stored = readStoredGoogleClientSecret(service);
  return stored ? { name: stored.source, value: stored.secret } : undefined;
}

function refreshCredentialsReady(service: GoogleService): boolean {
  return Boolean(refreshCredential(service) && firstEnv(clientIdEnvNames(service)));
}

export function installGoogleAccessToken(
  service: GoogleService,
  accessToken: string,
  expiresInSeconds = 3600,
  source = 'oauth',
): void {
  const token = accessToken.trim();
  if (!token) throw new Error('GOOGLE_ACCESS_TOKEN_REQUIRED');
  GOOGLE_ACCESS_TOKEN_CACHE.set(service, {
    accessToken: token,
    expiresAt: Date.now() + Math.max(60, expiresInSeconds) * 1000,
    source,
  });
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : undefined;
}

function defaultTimeoutMs(value: unknown): number | undefined {
  const normalized = positiveInteger(value);
  return normalized && normalized <= 10 * 60_000 ? normalized : undefined;
}

function normalizeBaseConfig(raw: Partial<GooglePluginBaseConfig>): GooglePluginBaseConfig {
  return {
    schemaVersion: 1,
    enabled: raw.enabled === true,
    provider: raw.provider === 'google-workspace' ? 'google-workspace' : 'mock',
    accountEmail: stringValue(raw.accountEmail),
    defaultTimeoutMs: defaultTimeoutMs(raw.defaultTimeoutMs),
  };
}

export function defaultGmailPluginConfig(): GmailPluginConfig {
  return {
    ...normalizeBaseConfig({}),
    defaultQuery: undefined,
  };
}

export function normalizeGmailPluginConfig(raw: Partial<GmailPluginConfig>): GmailPluginConfig {
  return {
    ...normalizeBaseConfig(raw),
    defaultQuery: stringValue(raw.defaultQuery),
  };
}

export function defaultGoogleCalendarPluginConfig(): GoogleCalendarPluginConfig {
  return {
    ...normalizeBaseConfig({}),
    calendarId: 'primary',
    timezone: undefined,
  };
}

export function normalizeGoogleCalendarPluginConfig(
  raw: Partial<GoogleCalendarPluginConfig>,
): GoogleCalendarPluginConfig {
  return {
    ...normalizeBaseConfig(raw),
    calendarId: stringValue(raw.calendarId) ?? 'primary',
    timezone: stringValue(raw.timezone),
  };
}

export function defaultGoogleTasksPluginConfig(): GoogleTasksPluginConfig {
  return {
    ...normalizeBaseConfig({}),
    taskListId: '@default',
    includeCompleted: false,
  };
}

export function normalizeGoogleTasksPluginConfig(raw: Partial<GoogleTasksPluginConfig>): GoogleTasksPluginConfig {
  return {
    ...normalizeBaseConfig(raw),
    taskListId: stringValue(raw.taskListId) ?? '@default',
    includeCompleted: raw.includeCompleted === true,
  };
}

function loadPluginConfig<T extends GooglePluginConfig>(
  repoRoot: string,
  context: Pick<PluginConfigAdapterContext, 'controllerHome' | 'repoId'> | undefined,
  pluginId: string,
  normalize: (raw: Partial<T>) => T,
  defaults: () => T,
): T {
  if (!context) return defaults();
  const persisted = readControllerPluginConfig<Partial<T>>(context.controllerHome, pluginId);
  return persisted ? normalize(persisted) : defaults();
}

function writePluginConfig<T extends GooglePluginConfig>(
  context: PluginConfigAdapterContext,
  pluginId: string,
  config: T,
): T {
  return writeControllerPluginConfig(context.controllerHome, pluginId, config);
}

export function loadGmailPluginConfig(
  repoRoot: string,
  context?: Pick<PluginConfigAdapterContext, 'controllerHome' | 'repoId'>,
): GmailPluginConfig {
  return loadPluginConfig(repoRoot, context, 'gmail', normalizeGmailPluginConfig, defaultGmailPluginConfig);
}

export function loadGoogleCalendarPluginConfig(
  repoRoot: string,
  context?: Pick<PluginConfigAdapterContext, 'controllerHome' | 'repoId'>,
): GoogleCalendarPluginConfig {
  return loadPluginConfig(
    repoRoot,
    context,
    'google-calendar',
    normalizeGoogleCalendarPluginConfig,
    defaultGoogleCalendarPluginConfig,
  );
}

export function loadGoogleTasksPluginConfig(
  repoRoot: string,
  context?: Pick<PluginConfigAdapterContext, 'controllerHome' | 'repoId'>,
): GoogleTasksPluginConfig {
  return loadPluginConfig(
    repoRoot,
    context,
    'google-tasks',
    normalizeGoogleTasksPluginConfig,
    defaultGoogleTasksPluginConfig,
  );
}

export type GooglePluginConfigPatch<T extends GooglePluginConfig> = Partial<Omit<T, 'schemaVersion'>>;

export function saveGmailPluginConfig(
  context: PluginConfigAdapterContext,
  patch: GooglePluginConfigPatch<GmailPluginConfig>,
): GmailPluginConfig {
  const current = loadGmailPluginConfig(context.repoRoot, context);
  return writePluginConfig(context, 'gmail', normalizeGmailPluginConfig({ ...current, ...patch }));
}

export function saveGoogleCalendarPluginConfig(
  context: PluginConfigAdapterContext,
  patch: GooglePluginConfigPatch<GoogleCalendarPluginConfig>,
): GoogleCalendarPluginConfig {
  const current = loadGoogleCalendarPluginConfig(context.repoRoot, context);
  return writePluginConfig(context, 'google-calendar', normalizeGoogleCalendarPluginConfig({ ...current, ...patch }));
}

export function saveGoogleTasksPluginConfig(
  context: PluginConfigAdapterContext,
  patch: GooglePluginConfigPatch<GoogleTasksPluginConfig>,
): GoogleTasksPluginConfig {
  const current = loadGoogleTasksPluginConfig(context.repoRoot, context);
  return writePluginConfig(context, 'google-tasks', normalizeGoogleTasksPluginConfig({ ...current, ...patch }));
}

function tokenEnvNames(service: GoogleService): string[] {
  switch (service) {
    case 'gmail':
      return ['FORGE_GMAIL_ACCESS_TOKEN', 'FORGE_GOOGLE_WORKSPACE_ACCESS_TOKEN', 'FORGE_GOOGLE_ACCESS_TOKEN'];
    case 'calendar':
      return ['FORGE_GOOGLE_CALENDAR_ACCESS_TOKEN', 'FORGE_GOOGLE_WORKSPACE_ACCESS_TOKEN', 'FORGE_GOOGLE_ACCESS_TOKEN'];
    case 'tasks':
      return ['FORGE_GOOGLE_TASKS_ACCESS_TOKEN', 'FORGE_GOOGLE_WORKSPACE_ACCESS_TOKEN', 'FORGE_GOOGLE_ACCESS_TOKEN'];
  }
}

export function resolveGoogleAuth(
  service: GoogleService,
  config: GooglePluginConfig,
  options: { repoRoot?: string; controllerHome?: string } = {},
): GoogleAuthState {
  bootstrapManagedRuntimeEnv({ repoRoot: options.repoRoot, controllerHome: options.controllerHome });
  if (config.provider === 'mock') {
    return {
      provider: 'mock',
      ready: true,
      authenticated: true,
      probed: true,
      credentialSource: 'mock',
      refreshReady: false,
      errors: [],
      warnings: ['Mock provider enabled. No external credentials are persisted or required.'],
    };
  }
  const cached = cachedGoogleToken(service);
  const configured = firstEnv(tokenEnvNames(service));
  const token = cached?.accessToken ?? configured?.value;
  const probed = Boolean(token && verifiedToken(token));
  let refreshReady = false;
  let keychainLocked = false;
  let keychainLockError: GoogleCredentialStoreError | undefined;
  try {
    refreshReady = refreshCredentialsReady(service);
  } catch (error) {
    if (error instanceof GoogleCredentialStoreError && error.code === 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED') {
      keychainLocked = true;
      keychainLockError = error;
    } else {
      throw error;
    }
  }
  if (token) {
    const warnings = probed ? [] : ['Google access token is configured but has not passed a live provider probe yet.'];
    if (keychainLocked) {
      warnings.push(
        'macOS Login Keychain is locked; unattended refresh token reads will fail until Keychain is unlocked.',
      );
    }
    return {
      provider: 'google-workspace',
      ready: true,
      authenticated: true,
      probed,
      credentialSource: cached?.source ?? `env:${configured?.name}`,
      accessToken: token,
      refreshReady,
      ...(keychainLocked ? { keychainLocked: true } : {}),
      errors: [],
      warnings,
    };
  }
  if (keychainLocked && keychainLockError) {
    if (options.controllerHome) {
      recordUnattendedCredentialHandoff(options.controllerHome, keychainLockError, {
        credentialRef: `google:${service}`,
        origin: 'https://oauth2.googleapis.com',
      });
    }
    return {
      provider: 'google-workspace',
      ready: false,
      authenticated: false,
      probed: false,
      refreshReady: false,
      keychainLocked: true,
      errors: [keychainLockError.message],
      warnings: [
        'macOS Login Keychain is locked; unlock Login Keychain to resume unattended Google Workspace token refresh.',
      ],
    };
  }
  if (refreshReady) {
    const refresh = refreshCredential(service);
    return {
      provider: 'google-workspace',
      ready: true,
      authenticated: true,
      probed: false,
      refreshReady: true,
      credentialSource: refresh?.name,
      accessToken: REFRESH_REQUIRED_ACCESS_TOKEN,
      errors: [],
      warnings: [
        'A refresh token is stored, but Google has not verified it. A matching OAuth client secret may also be required by the provider.',
      ],
    };
  }
  return {
    provider: 'google-workspace',
    ready: false,
    authenticated: false,
    probed: false,
    refreshReady: false,
    errors: [`Complete workspace_auth_login_prepare or set one of ${tokenEnvNames(service).join(', ')}.`],
    warnings: [],
  };
}

export type GoogleReadinessMode =
  | 'disabled'
  | 'keychain_locked'
  | 'missing_token'
  | 'live_token_unverified'
  | 'mock_provider_ready'
  | 'live_provider_ready';

export function resolveGoogleReadinessMode(config: GooglePluginConfig, auth: GoogleAuthState): GoogleReadinessMode {
  if (!config.enabled) return 'disabled';
  if (config.provider === 'mock' && auth.ready) return 'mock_provider_ready';
  if (config.provider === 'google-workspace' && auth.ready && auth.probed) return 'live_provider_ready';
  if (config.provider === 'google-workspace' && auth.authenticated) return 'live_token_unverified';
  if (config.provider === 'google-workspace' && auth.keychainLocked) return 'keychain_locked';
  return 'missing_token';
}

export function googleDiscoveryPluginState(
  config: GooglePluginConfig,
  displayName: string,
): {
  lifecycleState: AssistantPluginLifecycleState;
  lifecycleReason: string;
  health: AssistantPluginHealth;
} {
  const checkedAt = new Date().toISOString();
  if (!config.enabled) {
    return {
      lifecycleState: 'disabled',
      lifecycleReason: `${displayName} plugin is disabled.`,
      health: {
        state: 'disabled',
        checkedAt,
        ready: false,
        probed: false,
        errors: [],
        warnings: ['Plugin is disabled. Enable it before using Google provider actions.'],
        details: {
          provider: config.provider,
          accountEmail: config.accountEmail,
          discoveryOnly: true,
          readinessDeferred: true,
          readinessMode: 'disabled',
          userFacingStatus: 'disabled',
        },
      },
    };
  }
  const warning = `Discovery-only ${displayName} manifest; live OAuth/Keychain readiness is verified on demand.`;
  return {
    lifecycleState: 'enabled',
    lifecycleReason: warning,
    health: {
      state: 'degraded',
      checkedAt,
      ready: false,
      probed: false,
      errors: [],
      warnings: [warning],
      details: {
        provider: config.provider,
        accountEmail: config.accountEmail,
        discoveryOnly: true,
        readinessDeferred: true,
        readinessMode: 'live_token_unverified',
        userFacingStatus: 'unprobed',
      },
    },
  };
}

export function pluginStateFromGoogleAuth(
  config: GooglePluginConfig,
  auth: GoogleAuthState,
): {
  lifecycleState: AssistantPluginLifecycleState;
  health: AssistantPluginHealth;
} {
  const readinessMode = resolveGoogleReadinessMode(config, auth);
  const ready = readinessMode === 'mock_provider_ready' || readinessMode === 'live_provider_ready';
  const lifecycleState: AssistantPluginLifecycleState = !config.enabled ? 'disabled' : ready ? 'enabled' : 'degraded';
  const userFacingStatus =
    readinessMode === 'disabled'
      ? 'disabled'
      : readinessMode === 'mock_provider_ready'
        ? 'mock ready'
        : readinessMode === 'live_provider_ready'
          ? 'ready'
          : readinessMode === 'live_token_unverified'
            ? 'live token unverified'
            : readinessMode === 'keychain_locked'
              ? 'keychain locked'
              : 'live token missing';
  return {
    lifecycleState,
    health: {
      state: !config.enabled ? 'disabled' : ready ? 'ready' : 'degraded',
      checkedAt: new Date().toISOString(),
      ready: config.enabled && ready,
      probed: config.enabled ? auth.probed : false,
      errors: !config.enabled || auth.authenticated ? [] : auth.errors,
      warnings: !config.enabled
        ? ['Plugin is disabled. Enable it before using Google provider actions.']
        : auth.warnings,
      details: {
        provider: config.provider,
        accountEmail: config.accountEmail,
        credentialSource: auth.credentialSource,
        credentialPersistence:
          'tokens are loaded from managed process secrets and are never written to repository state',
        refreshReady: auth.refreshReady === true,
        readinessMode,
        userFacingStatus,
      },
    },
  };
}

export function googlePermission(
  scope: string,
  mode: 'read' | 'write',
  description: string,
  granted: boolean,
): AssistantPluginPermissionScope {
  return {
    scope,
    mode,
    description,
    granted,
    required: true,
  };
}

export function buildQueryString(query: Record<string, string | number | boolean | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.set(key, String(value));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}

function serviceBaseUrl(service: GoogleService): string {
  switch (service) {
    case 'gmail':
      return 'https://gmail.googleapis.com';
    case 'calendar':
      return 'https://www.googleapis.com';
    case 'tasks':
      return 'https://tasks.googleapis.com';
  }
}

async function refreshGoogleAccessToken(service: GoogleService, timeoutMs: number): Promise<string | undefined> {
  const refreshToken = refreshCredential(service);
  const clientId = firstEnv(clientIdEnvNames(service));
  const clientSecret = clientSecretCredential(service);
  if (!refreshToken || !clientId) return undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken.value,
      client_id: clientId.value,
    });
    if (clientSecret) body.set('client_secret', clientSecret.value);
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: controller.signal,
    });
    const raw = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      parsed = { raw };
    }
    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token.trim() : '';
    if (!response.ok || !accessToken) {
      const missingSecret =
        parsed.error === 'invalid_request' &&
        typeof parsed.error_description === 'string' &&
        /client_secret is missing/i.test(parsed.error_description);
      throw new AssistantPluginError(
        'PLUGIN_AUTH_FAILED',
        missingSecret
          ? 'Google OAuth client secret is missing for the configured client. Restore its matching secret in macOS Keychain, or reauthorize with a new OAuth client.'
          : 'Google refresh token exchange failed.',
        {
          retryable: false,
          details: { service, status: response.status, providerError: parsed },
        },
      );
    }
    const expiresIn = typeof parsed.expires_in === 'number' ? Math.max(60, parsed.expires_in) : 3600;
    installGoogleAccessToken(service, accessToken, expiresIn, `refresh:${refreshToken.name}`);
    return accessToken;
  } finally {
    clearTimeout(timeout);
  }
}

async function googleFetch(
  options: GoogleApiRequestOptions,
  accessToken: string,
): Promise<{ response: Response; parsed: Record<string, unknown> }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 60_000);
  const url = `${serviceBaseUrl(options.service)}${options.path}${buildQueryString(options.query ?? {})}`;
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const raw = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      parsed = { raw };
    }
    return { response, parsed };
  } finally {
    clearTimeout(timeout);
  }
}

export function clearGoogleAuthCachesForTest(): void {
  GOOGLE_ACCESS_TOKEN_CACHE.clear();
  VERIFIED_GOOGLE_TOKEN_FINGERPRINTS.clear();
}

export async function googleApiRequest<T>(options: GoogleApiRequestOptions): Promise<T> {
  try {
    const cached = cachedGoogleToken(options.service);
    let accessToken = cached?.accessToken ?? options.accessToken;
    if (accessToken === REFRESH_REQUIRED_ACCESS_TOKEN && refreshCredentialsReady(options.service)) {
      accessToken = (await refreshGoogleAccessToken(options.service, options.timeoutMs ?? 60_000)) ?? accessToken;
    }
    let attempt = await googleFetch(options, accessToken);
    if (
      (attempt.response.status === 401 || attempt.response.status === 403) &&
      refreshCredentialsReady(options.service)
    ) {
      const refreshed = await refreshGoogleAccessToken(options.service, options.timeoutMs ?? 60_000);
      if (refreshed) {
        accessToken = refreshed;
        attempt = await googleFetch(options, accessToken);
      }
    }
    const { response, parsed } = attempt;
    if (response.status === 401 || response.status === 403) {
      throw new AssistantPluginError('PLUGIN_AUTH_FAILED', 'Google provider rejected the access token.', {
        retryable: false,
        details: {
          service: options.service,
          status: response.status,
          providerError: parsed,
          refreshReady: refreshCredentialsReady(options.service),
        },
      });
    }
    if (response.status === 429) {
      throw new AssistantPluginError('PLUGIN_RATE_LIMITED', 'Google provider rate limited the request.', {
        retryable: true,
        details: {
          service: options.service,
          status: response.status,
          retryAfter: response.headers.get('retry-after') ?? undefined,
          providerError: parsed,
        },
      });
    }
    if (response.status >= 500) {
      throw new AssistantPluginError('PLUGIN_PROVIDER_UNAVAILABLE', 'Google provider is temporarily unavailable.', {
        retryable: true,
        details: { service: options.service, status: response.status, providerError: parsed },
      });
    }
    if (!response.ok) {
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', `Google provider returned HTTP ${response.status}.`, {
        retryable: false,
        details: { service: options.service, status: response.status, providerError: parsed },
      });
    }
    VERIFIED_GOOGLE_TOKEN_FINGERPRINTS.set(tokenFingerprint(accessToken), Date.now());
    const current = cachedGoogleToken(options.service);
    if (current?.accessToken === accessToken)
      GOOGLE_ACCESS_TOKEN_CACHE.set(options.service, {
        ...current,
        expiresAt: Math.max(current.expiresAt, Date.now() + 60_000),
      });
    return parsed as T;
  } catch (error) {
    if (error instanceof GoogleCredentialStoreError && error.code === 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED') {
      throw new AssistantPluginError('PLUGIN_AUTH_FAILED', error.message, {
        retryable: false,
        details: { service: options.service, keychainLocked: true, code: error.code },
      });
    }
    if (error instanceof Error && error.name === 'AbortError') {
      throw new AssistantPluginError('PLUGIN_PROVIDER_TIMEOUT', 'Google provider request timed out.', {
        retryable: true,
        details: { service: options.service, timeoutMs: options.timeoutMs ?? 60_000 },
      });
    }
    throw toAssistantPluginError(error, {
      code: 'PLUGIN_PROVIDER_ERROR',
      message: 'Google provider request failed.',
      retryable: true,
      details: { service: options.service },
    });
  }
}

export function encodeBase64Url(value: string): string {
  return Buffer.from(value, 'utf-8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function stableMockId(prefix: string, payload: Record<string, unknown>): string {
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
  return `${prefix}_${digest}`;
}
