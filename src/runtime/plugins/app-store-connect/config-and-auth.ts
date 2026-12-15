import { createPrivateKey, sign } from 'crypto';
import { accessSync, constants as fsConstants, existsSync, promises as fsPromises, statSync } from 'fs';
import type { AssistantPluginHealth, AssistantPluginPermissionScope } from '../types';
import { AssistantPluginError, toAssistantPluginError } from '../errors';
import { readControllerPluginConfig, writeControllerPluginConfig } from '../config-store';
import { buildQueryString, encodeBase64Url } from '../google-shared';

export const APP_STORE_CONNECT_PLUGIN_ID = 'app_store_connect';
export const API_BASE_URL = 'https://api.appstoreconnect.apple.com';
export const DEFAULT_TIMEOUT_MS = 60_000;
const PRIVATE_KEY_READ_MAX_ATTEMPTS = 4;
const PRIVATE_KEY_READ_RETRY_BASE_MS = 10;

export type AppStoreConnectProviderKind = 'mock' | 'app-store-connect-api';

export interface AppStoreConnectPluginConfig {
  schemaVersion: 1;
  enabled: boolean;
  provider: AppStoreConnectProviderKind;
  issuerId?: string;
  keyId?: string;
  privateKeyPath?: string;
  teamId?: string;
  defaultAppId?: string;
  defaultLocale?: string;
  defaultTimeoutMs?: number;
}

export interface AppStoreConnectAuthState {
  provider: AppStoreConnectProviderKind;
  ready: boolean;
  authenticated: boolean;
  probed: boolean;
  credentialSource?: string;
  issuerId?: string;
  keyId?: string;
  errors: string[];
  warnings: string[];
}

export interface AppStoreConnectXcodeAuthenticationReference {
  privateKeyPath: string;
  keyId: string;
  issuerId: string;
}

export function now(): string {
  return new Date().toISOString();
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function positiveInteger(value: unknown): number | undefined {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : undefined;
}

export function boundedTimeout(value: unknown): number | undefined {
  const normalized = positiveInteger(value);
  return normalized && normalized <= 10 * 60_000 ? normalized : undefined;
}

function normalizeConfig(raw: Partial<AppStoreConnectPluginConfig>): AppStoreConnectPluginConfig {
  return {
    schemaVersion: 1,
    enabled: raw.enabled === true,
    provider: raw.provider === 'app-store-connect-api' ? 'app-store-connect-api' : 'mock',
    issuerId: stringValue(raw.issuerId),
    keyId: stringValue(raw.keyId),
    privateKeyPath: stringValue(raw.privateKeyPath),
    teamId: stringValue(raw.teamId),
    defaultAppId: stringValue(raw.defaultAppId),
    defaultLocale: stringValue(raw.defaultLocale) ?? 'en-US',
    defaultTimeoutMs: boundedTimeout(raw.defaultTimeoutMs),
  };
}

export function loadConfig(_repoRoot: string, controllerHome?: string, _repoId?: string): AppStoreConnectPluginConfig {
  const persisted = controllerHome
    ? readControllerPluginConfig<Partial<AppStoreConnectPluginConfig>>(controllerHome, APP_STORE_CONNECT_PLUGIN_ID)
    : undefined;
  return normalizeConfig(persisted ?? {});
}

function definedPatch(patch: Partial<AppStoreConnectPluginConfig>): Partial<AppStoreConnectPluginConfig> {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as Partial<AppStoreConnectPluginConfig>;
}

export function saveConfig(
  _repoRoot: string,
  patch: Partial<AppStoreConnectPluginConfig>,
  controllerHome?: string,
  _repoId?: string,
): AppStoreConnectPluginConfig {
  if (!controllerHome)
    throw new AssistantPluginError('PLUGIN_CONFIGURATION_INVALID', 'APP_STORE_CONNECT_CONTROLLER_CONTEXT_REQUIRED', {
      retryable: false,
    });
  const next = normalizeConfig({
    ...readControllerPluginConfig<Partial<AppStoreConnectPluginConfig>>(controllerHome, APP_STORE_CONNECT_PLUGIN_ID),
    ...definedPatch(patch),
  });
  return writeControllerPluginConfig(controllerHome, APP_STORE_CONNECT_PLUGIN_ID, next);
}

function envValue(name: string): string | undefined {
  return stringValue(process.env[name]);
}

interface AppStoreConnectPrivateKeyReference {
  available: boolean;
  source?: string;
  warning?: string;
}

function privateKeyPathReference(path: string, source: string): AppStoreConnectPrivateKeyReference {
  if (!existsSync(path)) {
    return { available: false, source, warning: 'Configured App Store Connect private key path does not exist.' };
  }
  try {
    if (!statSync(path).isFile()) {
      return {
        available: false,
        source,
        warning: 'Configured App Store Connect private key path is not a regular file.',
      };
    }
    accessSync(path, fsConstants.R_OK);
    return { available: true, source };
  } catch {
    // Capability discovery and auth_status are metadata reads. They must never
    // synchronously consume secret bytes just to decide whether a credential
    // reference is usable; filesystem contention (including macOS EDEADLK)
    // therefore degrades readiness instead of escaping as a raw read error.
    return { available: false, source, warning: 'Configured App Store Connect private key path is not readable.' };
  }
}

function privateKeyReference(config: AppStoreConnectPluginConfig): AppStoreConnectPrivateKeyReference {
  const inline = envValue('FORGE_ASC_PRIVATE_KEY');
  if (inline) return { available: true, source: 'env:FORGE_ASC_PRIVATE_KEY' };
  const envKeyPath = envValue('FORGE_ASC_PRIVATE_KEY_PATH');
  if (envKeyPath) return privateKeyPathReference(envKeyPath, 'env:FORGE_ASC_PRIVATE_KEY_PATH');
  if (config.privateKeyPath) return privateKeyPathReference(config.privateKeyPath, 'config:privateKeyPath');
  return { available: false };
}

function fsErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

async function readPrivateKeyFile(
  path: string,
  source: string,
): Promise<{ key?: string; source: string; warning?: string }> {
  for (let attempt = 1; attempt <= PRIVATE_KEY_READ_MAX_ATTEMPTS; attempt += 1) {
    try {
      return { key: await fsPromises.readFile(path, 'utf-8'), source };
    } catch (error) {
      const code = fsErrorCode(error);
      if (code === 'ENOENT') {
        return { source, warning: 'Configured App Store Connect private key path does not exist.' };
      }
      if (code === 'EDEADLK' && attempt < PRIVATE_KEY_READ_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, PRIVATE_KEY_READ_RETRY_BASE_MS * attempt));
        continue;
      }
      if (code === 'EDEADLK') {
        throw new AssistantPluginError(
          'PLUGIN_AUTH_REQUIRED',
          'Configured App Store Connect private key is not locally available. Keep File Provider/iCloud credentials downloaded or configure a stable local private_key_path.',
          { retryable: false, details: { credentialSource: source, code, localCredentialUnavailable: true } },
        );
      }
      throw new AssistantPluginError(
        'PLUGIN_AUTH_REQUIRED',
        'Configured App Store Connect private key could not be read.',
        { retryable: false, details: { credentialSource: source, code } },
      );
    }
  }
  throw new AssistantPluginError(
    'PLUGIN_AUTH_REQUIRED',
    'Configured App Store Connect private key is not locally available.',
    { retryable: false, details: { credentialSource: source, localCredentialUnavailable: true } },
  );
}

async function privateKeyMaterial(
  config: AppStoreConnectPluginConfig,
): Promise<{ key?: string; source?: string; warning?: string }> {
  const inline = envValue('FORGE_ASC_PRIVATE_KEY');
  if (inline) return { key: inline.replace(/\\n/g, '\n'), source: 'env:FORGE_ASC_PRIVATE_KEY' };
  const envKeyPath = envValue('FORGE_ASC_PRIVATE_KEY_PATH');
  if (envKeyPath) return readPrivateKeyFile(envKeyPath, 'env:FORGE_ASC_PRIVATE_KEY_PATH');
  if (config.privateKeyPath) return readPrivateKeyFile(config.privateKeyPath, 'config:privateKeyPath');
  return {};
}

export async function resolveLiveAuthStatus(config: AppStoreConnectPluginConfig): Promise<AppStoreConnectAuthState> {
  const auth = resolveAuth(config);
  if (config.provider !== 'app-store-connect-api' || !config.enabled || !auth.ready) return auth;
  try {
    const material = await privateKeyMaterial(config);
    if (material.key) return auth;
    const detail = material.warning ?? 'Configured App Store Connect private key is not locally readable.';
    return { ...auth, ready: false, authenticated: false, errors: [...auth.errors, detail] };
  } catch (error) {
    if (error instanceof AssistantPluginError && error.code === 'PLUGIN_AUTH_REQUIRED') {
      const detail = error.message.replace(/^PLUGIN_AUTH_REQUIRED:\s*/, '');
      return { ...auth, ready: false, authenticated: false, errors: [...auth.errors, detail] };
    }
    throw error;
  }
}

export function resolveAuth(config: AppStoreConnectPluginConfig): AppStoreConnectAuthState {
  if (config.provider === 'mock') {
    return {
      provider: 'mock',
      ready: true,
      authenticated: true,
      probed: true,
      credentialSource: 'mock-provider',
      issuerId: config.issuerId,
      keyId: config.keyId,
      errors: [],
      warnings: ['Mock provider enabled. No Apple credentials are persisted or required.'],
    };
  }

  const issuerId = envValue('FORGE_ASC_ISSUER_ID') ?? config.issuerId;
  const keyId = envValue('FORGE_ASC_KEY_ID') ?? config.keyId;
  const key = privateKeyReference(config);
  const errors: string[] = [];
  const warnings: string[] = key.warning ? [key.warning] : [];
  if (!issuerId) errors.push('Set FORGE_ASC_ISSUER_ID or configure issuer_id.');
  if (!keyId) errors.push('Set FORGE_ASC_KEY_ID or configure key_id.');
  if (!key.available)
    errors.push('Set FORGE_ASC_PRIVATE_KEY, FORGE_ASC_PRIVATE_KEY_PATH, or configure private_key_path.');

  return {
    provider: 'app-store-connect-api',
    ready: errors.length === 0,
    authenticated: errors.length === 0,
    probed: true,
    credentialSource: key.source,
    issuerId,
    keyId,
    errors,
    warnings,
  };
}

export function resolveAppStoreConnectXcodeAuthenticationReference(
  repoRoot: string,
  controllerHome: string,
  repoId: string,
): AppStoreConnectXcodeAuthenticationReference {
  const config = loadConfig(repoRoot, controllerHome, repoId);
  if (!config.enabled) {
    throw new AssistantPluginError('PLUGIN_DISABLED', 'App Store Connect is disabled for this repository.', {
      retryable: false,
    });
  }
  if (config.provider !== 'app-store-connect-api') {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'Xcode provisioning requires the App Store Connect API provider.',
      { retryable: false },
    );
  }
  const privateKeyPath = envValue('FORGE_ASC_PRIVATE_KEY_PATH') ?? config.privateKeyPath;
  const keyId = envValue('FORGE_ASC_KEY_ID') ?? config.keyId;
  const issuerId = envValue('FORGE_ASC_ISSUER_ID') ?? config.issuerId;
  if (!privateKeyPath) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'Xcode provisioning requires a file-backed App Store Connect private key path; inline key material is not accepted for this path.',
      { retryable: false },
    );
  }
  if (!existsSync(privateKeyPath)) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'Configured App Store Connect private key path does not exist.',
      { retryable: false },
    );
  }
  if (!keyId || !issuerId) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'App Store Connect key id and issuer id are required for Xcode provisioning.',
      { retryable: false },
    );
  }
  return { privateKeyPath, keyId, issuerId };
}

function readLength(buffer: Buffer, offset: number): { length: number; next: number } {
  const first = buffer[offset];
  if (first < 0x80) return { length: first, next: offset + 1 };
  const bytes = first & 0x7f;
  let length = 0;
  for (let index = 0; index < bytes; index += 1) length = (length << 8) + buffer[offset + 1 + index];
  return { length, next: offset + 1 + bytes };
}

function derIntegerToJose(buffer: Buffer): Buffer {
  let value = buffer;
  while (value.length > 32 && value[0] === 0) value = value.subarray(1);
  if (value.length > 32)
    throw new AssistantPluginError('PLUGIN_AUTH_INVALID', 'Invalid ES256 signature integer length.', {
      retryable: false,
    });
  if (value.length === 32) return value;
  return Buffer.concat([Buffer.alloc(32 - value.length), value]);
}

function derSignatureToJose(signature: Buffer): string {
  if (signature[0] !== 0x30)
    throw new AssistantPluginError('PLUGIN_AUTH_INVALID', 'Invalid DER signature sequence.', { retryable: false });
  let cursor = readLength(signature, 1).next;
  if (signature[cursor] !== 0x02)
    throw new AssistantPluginError('PLUGIN_AUTH_INVALID', 'Invalid DER signature R marker.', { retryable: false });
  const rLength = readLength(signature, cursor + 1);
  const r = signature.subarray(rLength.next, rLength.next + rLength.length);
  cursor = rLength.next + rLength.length;
  if (signature[cursor] !== 0x02)
    throw new AssistantPluginError('PLUGIN_AUTH_INVALID', 'Invalid DER signature S marker.', { retryable: false });
  const sLength = readLength(signature, cursor + 1);
  const s = signature.subarray(sLength.next, sLength.next + sLength.length);
  return Buffer.concat([derIntegerToJose(r), derIntegerToJose(s)]).toString('base64url');
}

export async function createJwt(config: AppStoreConnectPluginConfig): Promise<string> {
  const issuerId = envValue('FORGE_ASC_ISSUER_ID') ?? config.issuerId;
  const keyId = envValue('FORGE_ASC_KEY_ID') ?? config.keyId;
  const key = (await privateKeyMaterial(config)).key;
  if (!issuerId || !keyId || !key)
    throw new AssistantPluginError('PLUGIN_AUTH_REQUIRED', 'App Store Connect API credentials are incomplete.', {
      retryable: false,
    });

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = encodeBase64Url(
    JSON.stringify({ iss: issuerId, iat: issuedAt, exp: issuedAt + 20 * 60, aud: 'appstoreconnect-v1' }),
  );
  const signingInput = `${header}.${payload}`;
  const privateKey = createPrivateKey({ key, format: 'pem' });
  const der = sign('sha256', Buffer.from(signingInput), privateKey);
  return `${signingInput}.${derSignatureToJose(der)}`;
}

// Apple's appStoreReviewDetail can be returned in JSON:API included[] as well as data.
// Do not leak the demo login password into tool results, errors, receipts or traces.
function redactAscDemoPasswords<T>(value: T): T {
  if (Array.isArray(value)) return value.map(redactAscDemoPasswords) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        key === 'demoAccountPassword' ? '[REDACTED]' : redactAscDemoPasswords(entry),
      ]),
    ) as T;
  }
  return value;
}

export async function apiRequest<T>(
  config: AppStoreConnectPluginConfig,
  options: {
    path: string;
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    timeoutMs?: number;
    accept?: string;
  },
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const url = `${API_BASE_URL}${options.path}${buildQueryString(options.query ?? {})}`;
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        authorization: `Bearer ${await createJwt(config)}`,
        accept: options.accept ?? 'application/json',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const raw = await response.text();
    const parsed = raw ? redactAscDemoPasswords(JSON.parse(raw) as Record<string, unknown>) : undefined;
    if (response.status === 401 || response.status === 403) {
      throw new AssistantPluginError('PLUGIN_AUTH_FAILED', 'App Store Connect rejected the API token.', {
        retryable: false,
        details: { status: response.status, providerError: parsed },
      });
    }
    if (response.status === 429) {
      throw new AssistantPluginError('PLUGIN_RATE_LIMITED', 'App Store Connect rate limited the request.', {
        retryable: true,
        details: {
          status: response.status,
          retryAfter: response.headers.get('retry-after') ?? undefined,
          providerError: parsed,
        },
      });
    }
    if (response.status >= 500) {
      throw new AssistantPluginError('PLUGIN_PROVIDER_UNAVAILABLE', 'App Store Connect is temporarily unavailable.', {
        retryable: true,
        details: { status: response.status, providerError: parsed },
      });
    }
    if (!response.ok) {
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', `App Store Connect returned HTTP ${response.status}.`, {
        retryable: false,
        details: { status: response.status, providerError: parsed },
      });
    }
    return (parsed ?? {}) as T;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new AssistantPluginError('PLUGIN_PROVIDER_TIMEOUT', 'App Store Connect request timed out.', {
        retryable: true,
        details: { timeoutMs: options.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS },
      });
    }
    throw toAssistantPluginError(error, {
      code: 'PLUGIN_PROVIDER_ERROR',
      message: 'App Store Connect request failed.',
      retryable: true,
    });
  } finally {
    clearTimeout(timeout);
  }
}

export function userFacingAscStatus(config: AppStoreConnectPluginConfig, auth: AppStoreConnectAuthState): string {
  if (!config.enabled) return 'auth missing';
  if (config.provider === 'mock' && auth.ready) return 'ready';
  if (!auth.ready) return 'auth missing';
  return 'write gated';
}

export function pluginState(
  config: AppStoreConnectPluginConfig,
  auth: AppStoreConnectAuthState,
): { lifecycleState: 'enabled' | 'disabled' | 'degraded' | 'error'; health: AssistantPluginHealth } {
  const missingAuth = config.enabled && config.provider !== 'mock' && !auth.ready;
  const lifecycleState = !config.enabled ? 'disabled' : auth.ready ? 'enabled' : missingAuth ? 'degraded' : 'error';
  const healthState = !config.enabled ? 'disabled' : auth.ready ? 'ready' : missingAuth ? 'degraded' : 'error';
  return {
    lifecycleState,
    health: {
      state: healthState,
      checkedAt: now(),
      ready: config.enabled && auth.ready,
      probed: config.enabled ? auth.probed : false,
      errors: config.enabled && !missingAuth ? [...auth.errors] : [],
      warnings: !config.enabled
        ? ['Plugin is disabled. Enable it before using App Store Connect actions.']
        : [...auth.warnings, ...(missingAuth ? auth.errors : [])],
      details: {
        provider: config.provider,
        issuerId: auth.issuerId ? 'configured' : undefined,
        keyId: auth.keyId ? 'configured' : undefined,
        teamId: config.teamId,
        defaultAppId: config.defaultAppId,
        defaultLocale: config.defaultLocale,
        credentialSource: auth.credentialSource,
        credentialPersistence: 'private keys are read from environment or local path and are never persisted by forge',
        userFacingStatus: userFacingAscStatus(config, auth),
        readinessMode: !config.enabled
          ? 'disabled'
          : config.provider === 'mock'
            ? 'mock_provider_ready'
            : auth.ready
              ? 'live_provider_ready'
              : 'auth_missing',
        writePolicy: 'remote writes require confirmAuthorization; production actions require strong confirmation text',
      },
    },
  };
}

function permission(
  scope: string,
  mode: 'read' | 'write',
  description: string,
  granted: boolean,
): AssistantPluginPermissionScope {
  return { scope, mode, description, granted, required: true };
}

export function permissions(ready: boolean): AssistantPluginPermissionScope[] {
  return [
    permission(
      'appstoreconnect.apps.read',
      'read',
      'Read App Store Connect apps, versions, localizations, builds, and TestFlight groups.',
      ready,
    ),
    permission(
      'appstoreconnect.developer_resources.read',
      'read',
      'Read Apple Developer bundle IDs, capabilities, certificates, devices, and provisioning profiles.',
      ready,
    ),
    permission(
      'appstoreconnect.metadata.write',
      'write',
      'Patch App Store Connect metadata after dry-run review and authorization.',
      ready,
    ),
    permission(
      'appstoreconnect.screenshots.write',
      'write',
      'Upload and order App Store screenshots in verified app/version/locale/device sets.',
      ready,
    ),
    permission(
      'appstoreconnect.assets.write',
      'write',
      'Upload and manage reusable App Store Asset Library media and placements.',
      ready,
    ),
    permission(
      'appstoreconnect.testflight.write',
      'write',
      'Assign builds to TestFlight groups and prepare beta review submissions.',
      ready,
    ),
    permission(
      'appstoreconnect.release.write',
      'write',
      'Create App Store versions and gated review submissions.',
      ready,
    ),
    permission(
      'appstoreconnect.xcodecloud.read',
      'read',
      'Read Xcode Cloud products and workflow configuration.',
      ready,
    ),
    permission(
      'appstoreconnect.xcodecloud.write',
      'write',
      'Update Xcode Cloud workflow configuration after dry-run review and strong confirmation.',
      ready,
    ),
    permission(
      'appstoreconnect.analytics.read',
      'read',
      'Read first-party Analytics, search keywords and ASO measurements.',
      ready,
    ),
    permission('appstoreconnect.analytics.write', 'write', 'Request Apple Analytics reports.', ready),
    permission('appstoreconnect.commerce.read', 'read', 'Read In-App Purchases and subscriptions.', ready),
    permission('appstoreconnect.commerce.write', 'write', 'Manage In-App Purchases.', ready),
    permission('appstoreconnect.reviews.read', 'read', 'Read customer reviews and summaries.', ready),
    permission('appstoreconnect.reviews.write', 'write', 'Reply to customer reviews.', ready),
    permission('appstoreconnect.reports.read', 'read', 'Download Apple Sales and Finance gzip reports.', ready),
    permission(
      'appstoreconnect.team.read',
      'read',
      'Inspect App Store Connect users and access without modifying invitations.',
      ready,
    ),
    permission('appstoreconnect.webhooks.read', 'read', 'Inspect existing webhooks and delivery outcomes.', ready),
    permission('appstoreconnect.diagnostics.read', 'read', 'Read Apple performance and power metrics.', ready),
  ];
}

// Apple API resources remain the authority. These fixed paths only expose typed, bounded reads;
// callers cannot supply an arbitrary URL, method, or API path.

export function appId(args: Record<string, unknown>, config: AppStoreConnectPluginConfig): string {
  const value = stringValue(args.app_id) ?? config.defaultAppId;
  if (!value)
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'app_id is required when no default_app_id is configured.',
      { retryable: false },
    );
  return value;
}

export function limit(value: unknown, fallback = 25): number {
  const normalized = positiveInteger(value) ?? fallback;
  return Math.min(Math.max(normalized, 1), 200);
}

export function requiredArg(args: Record<string, unknown>, name: string): string {
  const value = stringValue(args[name]);
  if (!value)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${name} is required.`, { retryable: false });
  return value;
}
