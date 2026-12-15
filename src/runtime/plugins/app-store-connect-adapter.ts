import { createHash, createPrivateKey, sign } from 'crypto';
import { gunzipSync } from 'zlib';
import { accessSync, constants as fsConstants, createReadStream, createWriteStream, existsSync, promises as fsPromises, readFileSync, statSync } from 'fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'path';
import { listRepositories } from '../repositories/registry';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { tmpdir } from 'os';
import { UPLOAD_SIGNED_ARCHIVE, uploadSignedArchive } from './app-store-connect-build-upload';
import type {
  AssistantPluginActionDescriptor,
  AssistantPluginActionExecutionInput,
  AssistantPluginBuildContext,
  AssistantPluginCapability,
  AssistantPluginHealth,
  AssistantPluginManifest,
  AssistantPluginPermissionScope,
} from './types';
import { AssistantPluginError, toAssistantPluginError } from './errors';
import { readControllerPluginConfig, writeControllerPluginConfig } from './config-store';
import { buildQueryString, encodeBase64Url, stableMockId } from './google-shared';
import {
  type AscProductionWorkflowKind,
  AscWorkflowError,
  auditAscMetadataAndAso,
  executeAscProductionReleaseAction,
  monitorAscReviewAndFeedback,
  summarizeAscAnalytics,
} from './app-store-connect-workflows';
import {
  ASC_EXTRA_WRITE_SPECS,
  ASC_RELEASE_TYPES,
  DELETE_APP_SCREENSHOT_DESCRIPTOR,
  SUMMARIZE_ASC_ANALYTICS_DESCRIPTOR,
  buildAscExtraWriteRequest,
  buildCreateAppStoreVersionBody,
  localizationPatch,
  versionLocalizationPatch,
  xcodeCloudWorkflowPatch,
} from './app-store-connect-release-extras';

const APP_STORE_CONNECT_PLUGIN_ID = 'app_store_connect';
const API_BASE_URL = 'https://api.appstoreconnect.apple.com';
const DEFAULT_TIMEOUT_MS = 60_000;
const PRIVATE_KEY_READ_MAX_ATTEMPTS = 4;
const PRIVATE_KEY_READ_RETRY_BASE_MS = 10;

type AppStoreConnectProviderKind = 'mock' | 'app-store-connect-api';

interface AppStoreConnectPluginConfig {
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

interface AppStoreConnectAuthState {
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

function now(): string {
  return new Date().toISOString();
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : undefined;
}

function boundedTimeout(value: unknown): number | undefined {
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

function loadConfig(_repoRoot: string, controllerHome?: string, _repoId?: string): AppStoreConnectPluginConfig {
  const persisted = controllerHome ? readControllerPluginConfig<Partial<AppStoreConnectPluginConfig>>(controllerHome, APP_STORE_CONNECT_PLUGIN_ID) : undefined;
  return normalizeConfig(persisted ?? {});
}

function definedPatch(patch: Partial<AppStoreConnectPluginConfig>): Partial<AppStoreConnectPluginConfig> {
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<AppStoreConnectPluginConfig>;
}

function saveConfig(
  _repoRoot: string,
  patch: Partial<AppStoreConnectPluginConfig>,
  controllerHome?: string,
  _repoId?: string,
): AppStoreConnectPluginConfig {
  if (!controllerHome) throw new AssistantPluginError('PLUGIN_CONFIGURATION_INVALID', 'APP_STORE_CONNECT_CONTROLLER_CONTEXT_REQUIRED', { retryable: false });
  const next = normalizeConfig({ ...readControllerPluginConfig<Partial<AppStoreConnectPluginConfig>>(controllerHome, APP_STORE_CONNECT_PLUGIN_ID), ...definedPatch(patch) });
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
      return { available: false, source, warning: 'Configured App Store Connect private key path is not a regular file.' };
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

async function readPrivateKeyFile(path: string, source: string): Promise<{ key?: string; source: string; warning?: string }> {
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

async function privateKeyMaterial(config: AppStoreConnectPluginConfig): Promise<{ key?: string; source?: string; warning?: string }> {
  const inline = envValue('FORGE_ASC_PRIVATE_KEY');
  if (inline) return { key: inline.replace(/\\n/g, '\n'), source: 'env:FORGE_ASC_PRIVATE_KEY' };
  const envKeyPath = envValue('FORGE_ASC_PRIVATE_KEY_PATH');
  if (envKeyPath) return readPrivateKeyFile(envKeyPath, 'env:FORGE_ASC_PRIVATE_KEY_PATH');
  if (config.privateKeyPath) return readPrivateKeyFile(config.privateKeyPath, 'config:privateKeyPath');
  return {};
}

async function resolveLiveAuthStatus(config: AppStoreConnectPluginConfig): Promise<AppStoreConnectAuthState> {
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

function resolveAuth(config: AppStoreConnectPluginConfig): AppStoreConnectAuthState {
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
  if (!key.available) errors.push('Set FORGE_ASC_PRIVATE_KEY, FORGE_ASC_PRIVATE_KEY_PATH, or configure private_key_path.');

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
    throw new AssistantPluginError('PLUGIN_DISABLED', 'App Store Connect is disabled for this repository.', { retryable: false });
  }
  if (config.provider !== 'app-store-connect-api') {
    throw new AssistantPluginError('PLUGIN_DEPENDENCY_MISSING', 'Xcode provisioning requires the App Store Connect API provider.', { retryable: false });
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
    throw new AssistantPluginError('PLUGIN_DEPENDENCY_MISSING', 'Configured App Store Connect private key path does not exist.', { retryable: false });
  }
  if (!keyId || !issuerId) {
    throw new AssistantPluginError('PLUGIN_DEPENDENCY_MISSING', 'App Store Connect key id and issuer id are required for Xcode provisioning.', { retryable: false });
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
  if (value.length > 32) throw new AssistantPluginError('PLUGIN_AUTH_INVALID', 'Invalid ES256 signature integer length.', { retryable: false });
  if (value.length === 32) return value;
  return Buffer.concat([Buffer.alloc(32 - value.length), value]);
}

function derSignatureToJose(signature: Buffer): string {
  if (signature[0] !== 0x30) throw new AssistantPluginError('PLUGIN_AUTH_INVALID', 'Invalid DER signature sequence.', { retryable: false });
  let cursor = readLength(signature, 1).next;
  if (signature[cursor] !== 0x02) throw new AssistantPluginError('PLUGIN_AUTH_INVALID', 'Invalid DER signature R marker.', { retryable: false });
  const rLength = readLength(signature, cursor + 1);
  const r = signature.subarray(rLength.next, rLength.next + rLength.length);
  cursor = rLength.next + rLength.length;
  if (signature[cursor] !== 0x02) throw new AssistantPluginError('PLUGIN_AUTH_INVALID', 'Invalid DER signature S marker.', { retryable: false });
  const sLength = readLength(signature, cursor + 1);
  const s = signature.subarray(sLength.next, sLength.next + sLength.length);
  return Buffer.concat([derIntegerToJose(r), derIntegerToJose(s)]).toString('base64url');
}

async function createJwt(config: AppStoreConnectPluginConfig): Promise<string> {
  const issuerId = envValue('FORGE_ASC_ISSUER_ID') ?? config.issuerId;
  const keyId = envValue('FORGE_ASC_KEY_ID') ?? config.keyId;
  const key = (await privateKeyMaterial(config)).key;
  if (!issuerId || !keyId || !key) throw new AssistantPluginError('PLUGIN_AUTH_REQUIRED', 'App Store Connect API credentials are incomplete.', { retryable: false });

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = encodeBase64Url(JSON.stringify({ iss: issuerId, iat: issuedAt, exp: issuedAt + 20 * 60, aud: 'appstoreconnect-v1' }));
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
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key, key === 'demoAccountPassword' ? '[REDACTED]' : redactAscDemoPasswords(entry),
    ])) as T;
  }
  return value;
}

async function apiRequest<T>(config: AppStoreConnectPluginConfig, options: {
  path: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
  accept?: string;
}): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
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
      throw new AssistantPluginError('PLUGIN_AUTH_FAILED', 'App Store Connect rejected the API token.', { retryable: false, details: { status: response.status, providerError: parsed } });
    }
    if (response.status === 429) {
      throw new AssistantPluginError('PLUGIN_RATE_LIMITED', 'App Store Connect rate limited the request.', { retryable: true, details: { status: response.status, retryAfter: response.headers.get('retry-after') ?? undefined, providerError: parsed } });
    }
    if (response.status >= 500) {
      throw new AssistantPluginError('PLUGIN_PROVIDER_UNAVAILABLE', 'App Store Connect is temporarily unavailable.', { retryable: true, details: { status: response.status, providerError: parsed } });
    }
    if (!response.ok) {
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', `App Store Connect returned HTTP ${response.status}.`, { retryable: false, details: { status: response.status, providerError: parsed } });
    }
    return (parsed ?? {}) as T;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new AssistantPluginError('PLUGIN_PROVIDER_TIMEOUT', 'App Store Connect request timed out.', { retryable: true, details: { timeoutMs: options.timeoutMs ?? config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS } });
    }
    throw toAssistantPluginError(error, { code: 'PLUGIN_PROVIDER_ERROR', message: 'App Store Connect request failed.', retryable: true });
  } finally {
    clearTimeout(timeout);
  }
}

function userFacingAscStatus(config: AppStoreConnectPluginConfig, auth: AppStoreConnectAuthState): string {
  if (!config.enabled) return 'auth missing';
  if (config.provider === 'mock' && auth.ready) return 'ready';
  if (!auth.ready) return 'auth missing';
  return 'write gated';
}

function pluginState(config: AppStoreConnectPluginConfig, auth: AppStoreConnectAuthState): { lifecycleState: 'enabled' | 'disabled' | 'degraded' | 'error'; health: AssistantPluginHealth } {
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

function permission(scope: string, mode: 'read' | 'write', description: string, granted: boolean): AssistantPluginPermissionScope {
  return { scope, mode, description, granted, required: true };
}

function permissions(ready: boolean): AssistantPluginPermissionScope[] {
  return [
    permission('appstoreconnect.apps.read', 'read', 'Read App Store Connect apps, versions, localizations, builds, and TestFlight groups.', ready),
    permission('appstoreconnect.developer_resources.read', 'read', 'Read Apple Developer bundle IDs, capabilities, certificates, devices, and provisioning profiles.', ready),
    permission('appstoreconnect.metadata.write', 'write', 'Patch App Store Connect metadata after dry-run review and authorization.', ready),
    permission('appstoreconnect.screenshots.write', 'write', 'Upload and order App Store screenshots in verified app/version/locale/device sets.', ready),
    permission('appstoreconnect.assets.write', 'write', 'Upload and manage reusable App Store Asset Library media and placements.', ready),
    permission('appstoreconnect.testflight.write', 'write', 'Assign builds to TestFlight groups and prepare beta review submissions.', ready),
    permission('appstoreconnect.release.write', 'write', 'Create App Store versions and gated review submissions.', ready),
    permission('appstoreconnect.xcodecloud.read', 'read', 'Read Xcode Cloud products and workflow configuration.', ready),
    permission('appstoreconnect.xcodecloud.write', 'write', 'Update Xcode Cloud workflow configuration after dry-run review and strong confirmation.', ready),
    permission('appstoreconnect.analytics.read', 'read', 'Read first-party Analytics, search keywords and ASO measurements.', ready),
    permission('appstoreconnect.analytics.write', 'write', 'Request Apple Analytics reports.', ready),
    permission('appstoreconnect.commerce.read', 'read', 'Read In-App Purchases and subscriptions.', ready),
    permission('appstoreconnect.commerce.write', 'write', 'Manage In-App Purchases.', ready),
    permission('appstoreconnect.reviews.read', 'read', 'Read customer reviews and summaries.', ready),
    permission('appstoreconnect.reviews.write', 'write', 'Reply to customer reviews.', ready),
    permission('appstoreconnect.reports.read', 'read', 'Download Apple Sales and Finance gzip reports.', ready),
    permission('appstoreconnect.team.read','read','Inspect App Store Connect users and access without modifying invitations.',ready),
    permission('appstoreconnect.webhooks.read','read','Inspect existing webhooks and delivery outcomes.',ready),
    permission('appstoreconnect.diagnostics.read','read','Read Apple performance and power metrics.',ready),
  ];
}


// Apple API resources remain the authority. These fixed paths only expose typed, bounded reads;
// callers cannot supply an arbitrary URL, method, or API path.
interface AscReadSpec {
  id: string; title: string; scope: string; path: string; required: string[];
  filters?: Record<string, string>; fixedQuery?: Record<string, string>; accept?: string;
}
const additionalAscReads: AscReadSpec[] = [
  { id: 'get_app_store_version', title: 'Read App Store version', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreVersions/:version_id', required: ['version_id'], fixedQuery: { include: 'build,app,appStoreReviewDetail' }, },
  { id: 'get_app_store_version_build', title: 'Read App Store version build', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreVersions/:version_id/build', required: ['version_id'], },
  { id: 'get_review_submission', title: 'Read review submission', scope: 'appstoreconnect.apps.read', path: '/v1/reviewSubmissions/:review_submission_id', required: ['review_submission_id'], },
  { id: 'list_review_submission_items', title: 'List review submission items', scope: 'appstoreconnect.apps.read', path: '/v1/reviewSubmissions/:review_submission_id/items', required: ['review_submission_id'], },
  { id: 'get_app_store_version_phased_release', title: 'Read phased release state and rollout day', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreVersions/:version_id/appStoreVersionPhasedRelease', required: ['version_id'] },
  { id: 'get_app_store_review_detail_by_id', title: 'Read App Review contact and demo requirements by resource ID', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreReviewDetails/:detail_id', required: ['detail_id'] },
  { id: 'list_app_store_review_attachments', title: 'List App Review attachment processing states', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreReviewDetails/:detail_id/appStoreReviewAttachments', required: ['detail_id'] },
  { id: 'get_app_store_review_attachment', title: 'Read an App Review attachment processing state', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreReviewAttachments/:attachment_id', required: ['attachment_id'] },
  { id: 'list_app_store_review_attachment_ids', title: 'List App Review attachment resource IDs', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreReviewDetails/:detail_id/relationships/appStoreReviewAttachments', required: ['detail_id'] },
  { id: 'get_review_submission_item', title: 'Read one App Review submission item and state', scope: 'appstoreconnect.apps.read', path: '/v1/reviewSubmissionItems/:item_id', required: ['item_id'] },
  { id: 'list_review_submission_item_ids', title: 'List App Review submission item identifiers', scope: 'appstoreconnect.apps.read', path: '/v1/reviewSubmissions/:review_submission_id/relationships/items', required: ['review_submission_id'] },
  { id: 'get_app_store_review_detail', title: 'Read App Review details', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreVersions/:version_id/appStoreReviewDetail', required: ['version_id'], },
  { id: 'get_app_store_version_localization', title: 'Read version-localized ASO metadata', scope: 'appstoreconnect.analytics.read', path: '/v1/appStoreVersionLocalizations/:localization_id', required: ['localization_id'] },
  { id: 'list_version_localization_search_keywords', title: 'Read keywords configured for one App Store version localization', scope: 'appstoreconnect.analytics.read', path: '/v1/appStoreVersionLocalizations/:localization_id/searchKeywords', required: ['localization_id'], filters: { 'locale': 'filter[locale]', 'platform': 'filter[platform]' } },
  { id: 'get_app_info_localization', title: 'Read localized App Store name and subtitle', scope: 'appstoreconnect.analytics.read', path: '/v1/appInfoLocalizations/:localization_id', required: ['localization_id'] },
  { id: 'list_search_keywords', title: 'List configured App Store keywords', scope: 'appstoreconnect.analytics.read', path: '/v1/apps/:app_id/searchKeywords', required: [], filters: { 'locale': 'filter[locale]', 'platform': 'filter[platform]' }, },
  { id: 'list_analytics_report_requests', title: 'List Analytics report requests', scope: 'appstoreconnect.analytics.read', path: '/v1/apps/:app_id/analyticsReportRequests', required: [], },
  { id: 'get_analytics_report_request', title: 'Read Analytics request', scope: 'appstoreconnect.analytics.read', path: '/v1/analyticsReportRequests/:report_request_id', required: ['report_request_id'], },
  { id: 'list_analytics_reports', title: 'List Analytics reports', scope: 'appstoreconnect.analytics.read', path: '/v1/analyticsReportRequests/:report_request_id/reports', required: ['report_request_id'], filters: { 'category': 'filter[category]' }, },
  { id: 'get_analytics_report', title: 'Read Apple Analytics report definition', scope: 'appstoreconnect.analytics.read', path: '/v1/analyticsReports/:report_id', required: ['report_id'] },
  { id: 'get_analytics_report_instance', title: 'Read Analytics instance processing date and granularity', scope: 'appstoreconnect.analytics.read', path: '/v1/analyticsReportInstances/:instance_id', required: ['instance_id'] },
  { id: 'list_analytics_report_instances', title: 'List report periods', scope: 'appstoreconnect.analytics.read', path: '/v1/analyticsReports/:report_id/instances', required: ['report_id'], filters: { 'granularity': 'filter[granularity]', 'processing_date': 'filter[processingDate]' }, },
  { id: 'list_analytics_report_segments', title: 'List downloadable report segments', scope: 'appstoreconnect.analytics.read', path: '/v1/analyticsReportInstances/:instance_id/segments', required: ['instance_id'], },
  { id: 'get_analytics_report_segment', title: 'Get report segment URL and checksum', scope: 'appstoreconnect.analytics.read', path: '/v1/analyticsReportSegments/:segment_id', required: ['segment_id'], },
  { id: 'list_customer_reviews', title: 'List customer reviews', scope: 'appstoreconnect.reviews.read', path: '/v1/apps/:app_id/customerReviews', required: [], filters: { 'rating': 'filter[rating]', 'territory': 'filter[territory]' }, },
  { id: 'get_customer_review', title: 'Read customer review', scope: 'appstoreconnect.reviews.read', path: '/v1/customerReviews/:review_id', required: ['review_id'], },
  { id: 'list_customer_review_summaries', title: 'Read Apple review summaries', scope: 'appstoreconnect.reviews.read', path: '/v1/apps/:app_id/customerReviewSummarizations', required: ['platform'], filters: { 'platform': 'filter[platform]', 'territory': 'filter[territory]' }, },
  { id: 'list_in_app_purchases', title: 'List in-app purchases v2', scope: 'appstoreconnect.commerce.read', path: '/v1/apps/:app_id/inAppPurchasesV2', required: [], },
  { id: 'get_in_app_purchase', title: 'Read in-app purchase v2', scope: 'appstoreconnect.commerce.read', path: '/v2/inAppPurchases/:purchase_id', required: ['purchase_id'], },
  { id: 'list_in_app_purchase_versions', title: 'List in-app purchase versions', scope: 'appstoreconnect.commerce.read', path: '/v2/inAppPurchases/:purchase_id/versions', required: ['purchase_id'], },
  { id: 'list_in_app_purchase_offer_codes', title: 'List in-app purchase offer codes', scope: 'appstoreconnect.commerce.read', path: '/v2/inAppPurchases/:purchase_id/offerCodes', required: ['purchase_id'], },
  { id: 'get_in_app_purchase_offer_code', title: 'Read in-app purchase offer code', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchaseOfferCodes/:offer_code_id', required: ['offer_code_id'], },
  { id: 'list_in_app_purchase_offer_code_one_time_use_codes', title: 'List IAP offer code one-time-use batches', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchaseOfferCodes/:offer_code_id/oneTimeUseCodes', required: ['offer_code_id'], },
  { id: 'list_in_app_purchase_offer_code_custom_codes', title: 'List IAP offer code custom codes', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchaseOfferCodes/:offer_code_id/customCodes', required: ['offer_code_id'], },
  { id: 'get_in_app_purchase_offer_code_one_time_use_code', title: 'Read IAP offer code one-time-use batch', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchaseOfferCodeOneTimeUseCodes/:one_time_code_id', required: ['one_time_code_id'], },
  { id: 'list_subscription_groups', title: 'List subscription groups', scope: 'appstoreconnect.commerce.read', path: '/v1/apps/:app_id/subscriptionGroups', required: [], },
  { id: 'list_subscriptions', title: 'List subscriptions in a group', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionGroups/:group_id/subscriptions', required: ['group_id'], },
  { id: 'get_subscription', title: 'Read subscription', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptions/:subscription_id', required: ['subscription_id'], },
  { id: 'get_in_app_purchase_version', title: 'Read IAP metadata version', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchaseVersions/:version_id', required: ['version_id'],  },
  { id: 'list_in_app_purchase_version_localizations', title: 'List IAP version localizations', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchaseVersions/:version_id/localizations', required: ['version_id'],  },
  { id: 'get_in_app_purchase_localization', title: 'Read IAP v2 localization', scope: 'appstoreconnect.commerce.read', path: '/v2/inAppPurchaseLocalizations/:localization_id', required: ['localization_id'],  },
  { id: 'get_in_app_purchase_price_schedule', title: 'Read IAP price schedule', scope: 'appstoreconnect.commerce.read', path: '/v2/inAppPurchases/:purchase_id/iapPriceSchedule', required: ['purchase_id'],  },
  { id: 'list_in_app_purchase_price_points', title: 'List IAP price points', scope: 'appstoreconnect.commerce.read', path: '/v2/inAppPurchases/:purchase_id/pricePoints', required: ['purchase_id'], filters: {'territory':'filter[territory]'},  },
  { id: 'get_in_app_purchase_price_point', title: 'Read IAP price point', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchasePricePoints/:price_point_id', required: ['price_point_id'],  },
  { id: 'get_in_app_purchase_price_schedule_resource', title: 'Read IAP price schedule resource', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchasePriceSchedules/:schedule_id', required: ['schedule_id'],  },
  { id: 'list_in_app_purchase_manual_prices', title: 'Read scheduled manual IAP prices', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchasePriceSchedules/:schedule_id/manualPrices', required: ['schedule_id'], filters: {'territory':'filter[territory]'},  },
  { id: 'list_in_app_purchase_automatic_prices', title: 'Read scheduled automatic IAP prices', scope: 'appstoreconnect.commerce.read', path: '/v1/inAppPurchasePriceSchedules/:schedule_id/automaticPrices', required: ['schedule_id'], filters: {'territory':'filter[territory]'},  },
  { id: 'get_subscription_group', title: 'Read subscription group', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionGroups/:group_id', required: ['group_id'],  },
  { id: 'list_subscription_group_versions', title: 'List subscription group metadata versions', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionGroups/:group_id/versions', required: ['group_id'],  },
  { id: 'get_subscription_group_version', title: 'Read subscription group version', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionGroupVersions/:version_id', required: ['version_id'],  },
  { id: 'list_subscription_group_version_localizations', title: 'List subscription group version localizations', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionGroupVersions/:version_id/localizations', required: ['version_id'],  },
  { id: 'list_subscription_versions', title: 'List subscription metadata versions', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptions/:subscription_id/versions', required: ['subscription_id'], filters: {'state':'filter[state]'},  },
  { id: 'get_subscription_version', title: 'Read subscription metadata version', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionVersions/:version_id', required: ['version_id'],  },
  { id: 'list_subscription_version_localizations', title: 'List subscription version localizations', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionVersions/:version_id/localizations', required: ['version_id'],  },
  { id: 'list_subscription_version_images', title: 'List subscription version images', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionVersions/:version_id/images', required: ['version_id'],  },
  { id: 'get_subscription_localization', title: 'Read subscription v2 localization', scope: 'appstoreconnect.commerce.read', path: '/v2/subscriptionLocalizations/:localization_id', required: ['localization_id'],  },
  { id: 'list_subscription_prices', title: 'List subscription scheduled prices', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptions/:subscription_id/prices', required: ['subscription_id'], filters: {'territory':'filter[territory]','plan_type':'filter[planType]'},  },
  { id: 'list_subscription_price_points', title: 'List subscription price points', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptions/:subscription_id/pricePoints', required: ['subscription_id', 'territory'], filters: {'territory':'filter[territory]'},  },
  { id: 'get_subscription_price', title: 'Read subscription price', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionPrices/:price_id', required: ['price_id'],  },
  { id: 'get_subscription_price_point', title: 'Read subscription price point', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptionPricePoints/:point_id', required: ['point_id'],  },
  { id: 'list_subscription_introductory_offers', title: 'List subscription introductory offers', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptions/:subscription_id/introductoryOffers', required: ['subscription_id'],  },
  { id: 'list_subscription_offer_codes', title: 'List subscription offer codes', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptions/:subscription_id/offerCodes', required: ['subscription_id'],  },
  { id: 'list_subscription_promotional_offers', title: 'List subscription promotional offers', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptions/:subscription_id/promotionalOffers', required: ['subscription_id'],  },
  { id: 'get_subscription_availability', title: 'Read subscription territory availability', scope: 'appstoreconnect.commerce.read', path: '/v1/subscriptions/:subscription_id/subscriptionAvailability', required: ['subscription_id'],  },
  { id: 'get_app_price_schedule', title: 'Read app price schedule', scope: 'appstoreconnect.commerce.read', path: '/v1/apps/:app_id/appPriceSchedule', required: [],  },
  { id: 'list_app_price_points', title: 'List app price points', scope: 'appstoreconnect.commerce.read', path: '/v1/apps/:app_id/appPricePoints', required: [], filters: {'territory':'filter[territory]'},  },
  { id: 'get_app_availability', title: 'Read app territory availability', scope: 'appstoreconnect.apps.read', path: '/v1/apps/:app_id/appAvailabilityV2', required: [],  },
  { id: 'list_app_store_version_experiments', title: 'List App Store product page experiments', scope: 'appstoreconnect.analytics.read', path: '/v1/appStoreVersions/:version_id/appStoreVersionExperiments', required: ['version_id'],  },
  { id: 'list_beta_feedback_crash_submissions', title: 'List beta crash feedback', scope: 'appstoreconnect.apps.read', path: '/v1/apps/:app_id/betaFeedbackCrashSubmissions', required: [],  },
  { id: 'list_beta_feedback_screenshot_submissions', title: 'List beta screenshots feedback', scope: 'appstoreconnect.apps.read', path: '/v1/apps/:app_id/betaFeedbackScreenshotSubmissions', required: [],  },
  { id: 'list_prerelease_versions', title: 'List pre-release TestFlight versions', scope: 'appstoreconnect.apps.read', path: '/v1/apps/:app_id/preReleaseVersions', required: [],  },
  { id: 'list_beta_app_localizations', title: 'List TestFlight app localizations', scope: 'appstoreconnect.apps.read', path: '/v1/apps/:app_id/betaAppLocalizations', required: [],  },
  { id: 'get_app_asset_library', title: 'Read Apple App Asset Library for app', scope: 'appstoreconnect.apps.read', path: '/v1/apps/:app_id/assetLibrary', required: [] },
  { id: 'list_app_asset_library_reference_data', title: 'List App Asset Library size and format specifications', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraryRefData', required: [] },
  { id: 'get_app_asset_library_image', title: 'Read App Asset Library image processing state', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraryImages/:asset_id', required: ['asset_id'] },
  { id: 'get_app_asset_library_video', title: 'Read App Asset Library video processing state', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraryVideos/:asset_id', required: ['asset_id'] },
  { id: 'list_app_asset_library_image_placements', title: 'List App Asset Library image placements', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraryImages/:asset_id/placements', required: ['asset_id'], filters: {'placement_type':'filter[placementType]', 'placement_group':'filter[placementGroup]'} },

  { id: 'get_asset_library_placement', title: 'Read one reusable App Store asset placement', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraryPlacements/:placement_id', required: ['placement_id'] },
  { id: 'list_version_asset_library_placements', title: 'List screenshot and preview placements for a version localization', scope: 'appstoreconnect.apps.read', path: '/v1/appStoreVersionLocalizations/:localization_id/placements', required: ['localization_id'], filters: { 'placement_type': 'filter[placementType]', 'placement_group': 'filter[placementGroup]' }, fixedQuery: { sort: 'placementGroupPosition' } },
  { id: 'list_asset_library_placement_ids', title: 'List asset placement IDs for an image', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraryImages/:asset_id/relationships/placements', required: ['asset_id'] },
  { id: 'list_app_asset_library_images', title: 'List App Store asset library images', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraries/:library_id/images', required: ['library_id'], filters: {'reference_name':'filter[referenceName]','state':'filter[state]','category':'filter[category]','spec_id':'filter[specId]'} },

  { id: 'list_app_asset_library_video_placements', title: 'List reusable video placements', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraryVideos/:asset_id/placements', required: ['asset_id'], filters: { 'placement_type': 'filter[placementType]', 'placement_group': 'filter[placementGroup]' } },
  { id: 'list_asset_library_video_placement_ids', title: 'List reusable video placement IDs', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraryVideos/:asset_id/relationships/placements', required: ['asset_id'] },
  { id: 'list_app_asset_library_videos', title: 'List App Store asset library videos', scope: 'appstoreconnect.apps.read', path: '/v1/appAssetLibraries/:library_id/videos', required: ['library_id'], filters:{'reference_name':'filter[referenceName]','state':'filter[state]','category':'filter[category]','spec_id':'filter[specId]'} },
  { id: 'get_beta_group', title: 'Read TestFlight beta group', scope: 'appstoreconnect.apps.read', path: '/v1/betaGroups/:group_id', required: ['group_id'] },
  { id: 'get_beta_tester', title: 'Read TestFlight beta tester', scope: 'appstoreconnect.apps.read', path: '/v1/betaTesters/:tester_id', required: ['tester_id'] },
  { id: 'list_beta_group_testers', title: 'List TestFlight group testers', scope: 'appstoreconnect.apps.read', path: '/v1/betaGroups/:group_id/betaTesters', required: ['group_id'] },
  { id: 'list_beta_group_builds', title: 'List TestFlight group builds', scope: 'appstoreconnect.apps.read', path: '/v1/betaGroups/:group_id/builds', required: ['group_id'] },
  { id: 'list_beta_tester_groups', title: 'List TestFlight beta tester groups', scope: 'appstoreconnect.apps.read', path: '/v1/betaTesters/:tester_id/betaGroups', required: ['tester_id'] },
  { id: 'get_build_beta_detail', title: 'Read TestFlight internal/external build status', scope: 'appstoreconnect.apps.read', path: '/v1/builds/:build_id/buildBetaDetail', required: ['build_id'] },
  { id: 'get_xcode_cloud_build_run', title: 'Read Xcode Cloud build run', scope: 'appstoreconnect.xcodecloud.read', path: '/v1/ciBuildRuns/:run_id', required: ['run_id'] },
  { id: 'list_xcode_cloud_build_actions', title: 'List Xcode Cloud build actions', scope: 'appstoreconnect.xcodecloud.read', path: '/v1/ciBuildRuns/:run_id/actions', required: ['run_id'] },
  { id: 'list_team_users', title: 'List App Store Connect team users', scope: 'appstoreconnect.team.read', path: '/v1/users', required: [], filters: { 'username':'filter[username]', 'role':'filter[roles]' } },
  { id: 'get_team_user', title: 'Read team user role and access', scope: 'appstoreconnect.team.read', path: '/v1/users/:user_id', required: ['user_id'] },
  { id: 'list_user_visible_apps', title: 'List apps visible to a team user', scope: 'appstoreconnect.team.read', path: '/v1/users/:user_id/visibleApps', required: ['user_id'] },
  { id: 'list_pending_user_invitations', title: 'List pending App Store Connect invitations', scope: 'appstoreconnect.team.read', path: '/v1/userInvitations', required: [] },
  { id: 'get_user_invitation', title: 'Read pending user invitation', scope: 'appstoreconnect.team.read', path: '/v1/userInvitations/:invitation_id', required: ['invitation_id'] },
  { id: 'list_app_categories', title: 'List official App Store categories', scope: 'appstoreconnect.apps.read', path: '/v1/appCategories', required: [], filters: { 'platform':'filter[platforms]', 'has_parent':'exists[parent]' } },
  { id: 'get_app_category', title: 'Read App Store category information', scope: 'appstoreconnect.apps.read', path: '/v1/appCategories/:category_id', required: ['category_id'] },
  { id: 'get_age_rating_declaration', title: 'Read age rating declaration', scope: 'appstoreconnect.apps.read', path: '/v1/appInfos/:info_id/ageRatingDeclaration', required: ['info_id'] },
  { id: 'list_accessibility_declarations', title: 'List published app accessibility declarations', scope: 'appstoreconnect.apps.read', path: '/v1/apps/:app_id/accessibilityDeclarations', required: [], filters: { 'device_family':'filter[deviceFamily]', 'state':'filter[state]' } },
  { id: 'list_app_webhooks', title: 'List App Store Connect app webhooks', scope: 'appstoreconnect.webhooks.read', path: '/v1/apps/:app_id/webhooks', required: [] },
  { id: 'get_app_webhook', title: 'Read webhook configuration', scope: 'appstoreconnect.webhooks.read', path: '/v1/webhooks/:webhook_id', required: ['webhook_id'] },
  { id: 'list_webhook_deliveries', title: 'List webhook delivery diagnostics', scope: 'appstoreconnect.webhooks.read', path: '/v1/webhooks/:webhook_id/deliveries', required: ['webhook_id'], filters: { 'state':'filter[deliveryState]' } },
  { id: 'get_app_power_performance', title: 'Get App power and performance metric report', scope: 'appstoreconnect.diagnostics.read', path: '/v1/apps/:app_id/perfPowerMetrics', required: [], filters: { 'device_type':'filter[deviceType]', 'metric_type':'filter[metricType]', 'platform':'filter[platform]' }, accept: 'application/vnd.apple.xcode-metrics+json, application/json' },
  { id: 'get_build_power_performance', title: 'Get build power and performance metric report', scope: 'appstoreconnect.diagnostics.read', path: '/v1/builds/:build_id/perfPowerMetrics', required: ['build_id'], filters: { 'device_type':'filter[deviceType]', 'metric_type':'filter[metricType]', 'platform':'filter[platform]' }, accept: 'application/vnd.apple.xcode-metrics+json, application/json' },
  { id: 'list_app_store_version_experiments_v2', title: 'Read modern App Store product page experiments', scope: 'appstoreconnect.analytics.read', path: '/v1/appStoreVersions/:version_id/appStoreVersionExperimentsV2', required: ['version_id'], filters: { 'state':'filter[state]' } },
  { id: 'list_build_uploads', title: 'List Build Upload resources', scope: 'appstoreconnect.apps.read', path: '/v1/apps/:app_id/buildUploads', required: [], },
  { id: 'list_xcode_cloud_build_runs', title: 'List Xcode Cloud build runs', scope: 'appstoreconnect.xcodecloud.read', path: '/v1/ciWorkflows/:workflow_id/buildRuns', required: ['workflow_id'], },
  { id: 'list_custom_product_pages', title: 'List custom product pages', scope: 'appstoreconnect.analytics.read', path: '/v1/apps/:app_id/appCustomProductPages', required: [], },
  { id: 'list_in_app_events', title: 'List in-app events', scope: 'appstoreconnect.analytics.read', path: '/v1/apps/:app_id/appEvents', required: [], },
];

function additionalAscActions(): AssistantPluginActionDescriptor[] {
  const reads = additionalAscReads.map((spec): AssistantPluginActionDescriptor => {
    const properties: Record<string, { type: 'string' | 'number' }> = {};
    for (const key of new Set([...spec.required, ...Array.from(spec.path.matchAll(/:([a-z_]+)/g), (m) => m[1]!), ...Object.keys(spec.filters ?? {})])) {
      if (key !== 'app_id') properties[key] = { type: 'string' };
    }
    if (spec.path.includes(':app_id')) properties.app_id = { type: 'string' };
    properties.limit = { type: 'number' };
    if (!spec.id.startsWith('get_')) properties.cursor = { type: 'string' };
    return {
      actionId: spec.id, title: spec.title, description: spec.title + ' through the official App Store Connect API.',
      readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000,
      cancellable: true, idempotent: true, scopes: [spec.scope],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: { type: 'object', properties, required: spec.required, additionalProperties: false },
    };
  });
  const writes: Array<{ id: string; title: string; scope: string; fields: string[]; required: string[]; confirmation: 'authorization' | 'strong_confirmation' }> = [
    { id: 'create_app_store_version_phased_release', title: 'Enable staged rollout for an App Store version', scope: 'appstoreconnect.release.write', fields: ['version_id'], required: ['version_id'], confirmation: 'strong_confirmation' },
    { id: 'update_app_store_version_phased_release', title: 'Pause resume or complete App Store staged rollout', scope: 'appstoreconnect.release.write', fields: ['phased_release_id','state'], required: ['phased_release_id','state'], confirmation: 'strong_confirmation' },
    { id: 'delete_app_store_version_phased_release', title: 'Cancel inactive staged rollout', scope: 'appstoreconnect.release.write', fields: ['phased_release_id'], required: ['phased_release_id'], confirmation: 'strong_confirmation' },
    { id: 'set_app_store_version_build', title: 'Associate processed build with App Store version', scope: 'appstoreconnect.release.write', fields: ['version_id','build_id'], required: ['version_id','build_id'], confirmation: 'strong_confirmation' },
    { id: 'add_review_submission_item', title: 'Add version or purchase version to review submission', scope: 'appstoreconnect.release.write', fields: ['review_submission_id','item_type','item_id'], required: ['review_submission_id','item_type','item_id'], confirmation: 'strong_confirmation' },
    ...ASC_EXTRA_WRITE_SPECS,
    { id: 'update_app_store_review_detail', title: 'Update App Review contact and notes', scope: 'appstoreconnect.metadata.write', fields: ['review_detail_id','contact_first_name','contact_last_name','contact_phone','contact_email','notes','demo_account_required'], required: ['review_detail_id'], confirmation: 'authorization' },
    { id: 'request_analytics_report', title: 'Request historical snapshot or ongoing Analytics reports', scope: 'appstoreconnect.analytics.write', fields: ['app_id','access_type'], required: ['access_type'], confirmation: 'authorization' },
    { id: 'delete_analytics_report_request', title: 'Delete Apple Analytics request and stop its ongoing reports', scope: 'appstoreconnect.analytics.write', fields: ['report_request_id'], required: ['report_request_id'], confirmation: 'strong_confirmation' },
    { id: 'create_in_app_purchase', title: 'Create in-app purchase v2', scope: 'appstoreconnect.commerce.write', fields: ['app_id','name','product_id','purchase_type'], required: ['name','product_id','purchase_type'], confirmation: 'strong_confirmation' },
    { id: 'update_in_app_purchase', title: 'Update in-app purchase v2', scope: 'appstoreconnect.commerce.write', fields: ['purchase_id','name','review_note','family_sharable'], required: ['purchase_id'], confirmation: 'authorization' },
    { id: 'create_customer_review_response', title: 'Respond to customer review', scope: 'appstoreconnect.reviews.write', fields: ['review_id','response_body'], required: ['review_id','response_body'], confirmation: 'strong_confirmation' },

    { id: 'create_asset_library_placement', title: 'Place a reusable asset on an App Store surface', scope: 'appstoreconnect.assets.write', fields: ['asset_id','asset_kind','target_type','localization_id','placement_type','placement_group'], required: ['asset_id','asset_kind','target_type','localization_id','placement_type','placement_group'], confirmation: 'strong_confirmation' },
    { id: 'delete_asset_library_placement', title: 'Remove one asset placement without deleting its image', scope: 'appstoreconnect.assets.write', fields: ['placement_id'], required: ['placement_id'], confirmation: 'strong_confirmation' },
    { id: 'order_asset_library_placements', title: 'Set exact placement order for one localization and group', scope: 'appstoreconnect.assets.write', fields: ['target_type','localization_id','placement_group','placement_ids'], required: ['target_type','localization_id','placement_group','placement_ids'], confirmation: 'strong_confirmation' },
    { id: 'update_asset_library_image', title: 'Rename or archive a reusable App Store image', scope: 'appstoreconnect.assets.write', fields: ['asset_id','reference_name','archived'], required: ['asset_id'], confirmation: 'strong_confirmation' },

    { id: 'update_asset_library_video', title: 'Rename set preview frame or archive reusable App Store video', scope: 'appstoreconnect.assets.write', fields: ['asset_id','reference_name','preview_frame_time_code','archived'], required: ['asset_id'], confirmation: 'strong_confirmation' },
    { id: 'delete_asset_library_video', title: 'Delete unplaced reusable App Store video', scope: 'appstoreconnect.assets.write', fields: ['asset_id'], required: ['asset_id'], confirmation: 'strong_confirmation' },
    { id: 'delete_asset_library_image', title: 'Delete unplaced image from App Store Asset Library', scope: 'appstoreconnect.assets.write', fields: ['asset_id'], required: ['asset_id'], confirmation: 'strong_confirmation' },
    { id: 'create_beta_group', title: 'Create TestFlight beta group', scope: 'appstoreconnect.testflight.write', fields: ['app_id','name','is_internal_group','public_link_enabled','public_link_limit'], required: ['name'], confirmation: 'strong_confirmation' },
    { id: 'update_beta_group', title: 'Update TestFlight group and public-link settings', scope: 'appstoreconnect.testflight.write', fields: ['group_id','name','public_link_enabled','public_link_limit'], required: ['group_id'], confirmation: 'strong_confirmation' },
    { id: 'create_beta_tester', title: 'Invite a TestFlight beta tester', scope: 'appstoreconnect.testflight.write', fields: ['group_id','email','first_name','last_name'], required: ['group_id','email'], confirmation: 'strong_confirmation' },
    { id: 'assign_beta_tester_to_group', title: 'Assign existing tester to TestFlight group', scope: 'appstoreconnect.testflight.write', fields: ['group_id','tester_id'], required: ['group_id','tester_id'], confirmation: 'strong_confirmation' },
    { id: 'remove_beta_tester_from_group', title: 'Revoke TestFlight group access for a tester', scope: 'appstoreconnect.testflight.write', fields: ['group_id','tester_id'], required: ['group_id','tester_id'], confirmation: 'strong_confirmation' },
    { id: 'remove_build_from_beta_group', title: 'Revoke TestFlight group access to a build', scope: 'appstoreconnect.testflight.write', fields: ['group_id','build_id'], required: ['group_id','build_id'], confirmation: 'strong_confirmation' },
    { id: 'send_beta_tester_invitation', title: 'Send or resend TestFlight invitation', scope: 'appstoreconnect.testflight.write', fields: ['app_id','tester_id'], required: ['tester_id'], confirmation: 'strong_confirmation' },
    { id: 'delete_beta_group', title: 'Delete TestFlight group and its build access', scope: 'appstoreconnect.testflight.write', fields: ['group_id'], required: ['group_id'], confirmation: 'strong_confirmation' },
    { id: 'delete_beta_tester', title: 'Remove TestFlight tester from all apps', scope: 'appstoreconnect.testflight.write', fields: ['tester_id'], required: ['tester_id'], confirmation: 'strong_confirmation' },
    { id: 'start_xcode_cloud_build', title: 'Start Xcode Cloud build (may consume quota)', scope: 'appstoreconnect.xcodecloud.write', fields: ['workflow_id'], required: ['workflow_id'], confirmation: 'strong_confirmation' },
    { id: 'create_in_app_purchase_version', title: 'Create versioned IAP review metadata draft', scope: 'appstoreconnect.commerce.write', fields: ['purchase_id'], required: ['purchase_id'], confirmation: 'strong_confirmation' },
    { id: 'create_in_app_purchase_version_localization', title: 'Create IAP version localization v2', scope: 'appstoreconnect.commerce.write', fields: ['version_id','locale','name','description'], required: ['version_id','locale','name'], confirmation: 'authorization' },
    { id: 'update_in_app_purchase_version_localization', title: 'Update IAP localization v2', scope: 'appstoreconnect.commerce.write', fields: ['localization_id','name','description'], required: ['localization_id'], confirmation: 'authorization' },
    { id: 'create_subscription_group', title: 'Create subscription group', scope: 'appstoreconnect.commerce.write', fields: ['app_id','reference_name'], required: ['reference_name'], confirmation: 'strong_confirmation' },
    { id: 'create_subscription', title: 'Create auto-renewable subscription', scope: 'appstoreconnect.commerce.write', fields: ['group_id','name','product_id','subscription_period','family_sharable'], required: ['group_id','name','product_id','subscription_period'], confirmation: 'strong_confirmation' },
    { id: 'create_subscription_version', title: 'Create subscription metadata version', scope: 'appstoreconnect.commerce.write', fields: ['subscription_id'], required: ['subscription_id'], confirmation: 'strong_confirmation' },
    { id: 'create_subscription_version_localization', title: 'Create subscription version localization v2', scope: 'appstoreconnect.commerce.write', fields: ['version_id','locale','name','description'], required: ['version_id','locale','name'], confirmation: 'authorization' },
    { id: 'create_subscription_group_version', title: 'Create subscription group metadata version', scope: 'appstoreconnect.commerce.write', fields: ['group_id'], required: ['group_id'], confirmation: 'strong_confirmation' },
    { id: 'create_subscription_group_version_localization', title: 'Create subscription group localization v2', scope: 'appstoreconnect.commerce.write', fields: ['version_id','locale','name','custom_app_name'], required: ['version_id','locale','name'], confirmation: 'authorization' },
    { id: 'create_in_app_purchase_price_schedule', title: 'Create or change IAP base-territory price schedule', scope: 'appstoreconnect.commerce.write', fields: ['purchase_id','price_point_id','base_territory','start_date'], required: ['purchase_id','price_point_id','base_territory'], confirmation: 'strong_confirmation' },
    { id: 'create_subscription_price', title: 'Set or schedule a subscription price in one territory', scope: 'appstoreconnect.commerce.write', fields: ['subscription_id','price_point_id','start_date','plan_type'], required: ['subscription_id','price_point_id'], confirmation: 'strong_confirmation' },
  ];
  const reports: AssistantPluginActionDescriptor[] = [
    { actionId: 'check_release_readiness', title: 'Inspect App Store release prerequisites', description: 'Read Apple-owned build, localized metadata and review details without submitting. Returns candidate/unverified, never guarantees Apple acceptance.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 90_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: [{ resource:'remote', mode:'read' }], argumentsSchema: { type:'object',properties:{version_id:{type:'string'},app_id:{type:'string'}},required:['version_id'],additionalProperties:false } },
    { actionId:'summarize_analytics_instance',title:'Aggregate all bounded Apple Analytics instance segments',description:'Verify all segments or reject overflow and pagination, no duplicate history store.',readOnly:true,risk:'readonly',confirmation:'none',defaultTimeoutMs:180_000,cancellable:true,idempotent:true,scopes:['appstoreconnect.analytics.read'],resourceClaims:[{resource:'remote',mode:'read'}],argumentsSchema:{type:'object',properties:{instance_id:{type:'string'},group_by:{type:'string'},metric:{type:'string'},filter_column:{type:'string'},filter_value:{type:'string'},max_groups:{type:'number'},max_segments:{type:'number'}},required:['instance_id','group_by'],additionalProperties:false}},
    { actionId: 'summarize_analytics_segment', title: 'Summarize a historical Apple Analytics segment', description: 'Read a checksum-verified Apple segment and aggregate any one or two available dimensions; no local history database.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 60_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.analytics.read'], resourceClaims: [{resource:'remote',mode:'read'}], argumentsSchema: {type:'object',properties:{segment_id:{type:'string'},group_by:{type:'string'},metric:{type:'string'},filter_column:{type:'string'},filter_value:{type:'string'},max_groups:{type:'number'}},required:['segment_id','group_by'],additionalProperties:false} },
    { actionId: 'read_analytics_segment_data', title: 'Read Analytics data segment', description: 'Download and verify a signed Apple Analytics TSV segment.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 60_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.analytics.read'], resourceClaims: [{resource:'remote',mode:'read'}], argumentsSchema: {type:'object',properties:{segment_id:{type:'string'},max_rows:{type:'number'}},required:['segment_id'],additionalProperties:false} },
    ...['sales', 'finance'].map((kind): AssistantPluginActionDescriptor => ({ actionId: 'read_' + kind + '_report', title: 'Read Apple ' + kind + ' report', description: 'Download and decode a bounded Apple gzip report.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 60_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.reports.read'], resourceClaims: [{resource:'remote',mode:'read'}], argumentsSchema: {type:'object',properties:{vendor_number:{type:'string'},report_date:{type:'string'},region_code:{type:'string'},frequency:{type:'string'},report_type:{type:'string'},report_sub_type:{type:'string'},version:{type:'string'},max_rows:{type:'number'}},required:kind==='finance'?['vendor_number','report_date','region_code']:['vendor_number','report_date'],additionalProperties:false} })),
  ];
  return [...reads, ...reports, ...writes.map((spec): AssistantPluginActionDescriptor => {
    const properties: Record<string, unknown> = { dry_run: { type: 'boolean' } };
    for (const field of spec.fields) properties[field] = field === 'placement_ids' ? { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 } : field === 'release_type' ? { type: 'string', enum: [...ASC_RELEASE_TYPES] } : { type: ['demo_account_required','family_sharable','is_internal_group','public_link_enabled','archived'].includes(field) ? 'boolean' : field === 'public_link_limit' ? 'number' : 'string' };
    return {
      actionId: spec.id, title: spec.title, description: spec.title + '. Review dry_run before applying.',
      readOnly: false, risk: 'remote_write', confirmation: spec.confirmation,
      ...(spec.confirmation === 'strong_confirmation' ? { requiredConfirmationText: spec.id.replaceAll('_', '-') } : {}),
      defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: [spec.scope],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: { type: 'object', properties, required: spec.required, additionalProperties: false },
    };
  })];
}

async function listAppTerritoryAvailabilities(config: AppStoreConnectPluginConfig, args: Record<string, unknown>) {
  const app = requiredArg(args, 'app_id');
  const cursor = args.cursor === undefined ? undefined : requiredArg(args, 'cursor');
  const territoryId = args.territory_id === undefined ? undefined : requiredArg(args, 'territory_id');
  if (territoryId && !/^[A-Z]{3}$/.test(territoryId)) {
    throw new AssistantPluginError('PLUGIN_INVALID_ARGUMENT', 'territory_id must be a three-letter territory code.', { retryable: false });
  }
  // Availability IDs are opaque Apple resources, not necessarily the App ID.
  const availability = await apiRequest<{ data?: { type?: string; id?: string } }>(config, {
    path: `/v1/apps/${encodeURIComponent(app)}/appAvailabilityV2`,
  });
  const id = availability.data?.id;
  if (availability.data?.type !== 'appAvailabilities' || typeof id !== 'string' ||
      !id.trim() || id.trim() !== id || id.length > 256) {
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple app availability resource is missing or malformed.', { retryable: false });
  }
  const response = await apiRequest<Record<string, unknown>>(config, {
    path: `/v2/appAvailabilities/${encodeURIComponent(id)}/territoryAvailabilities`,
    query: {
      include: 'territory', limit: limit(args.limit, 200), cursor,
      'fields[territoryAvailabilities]': 'available,releaseDate,contentStatuses,territory',
    },
  });
  if (!territoryId) return response;
  const belongsToTerritory = (value: unknown): boolean => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const relationships = (value as Record<string, unknown>).relationships;
    if (!relationships || typeof relationships !== 'object' || Array.isArray(relationships)) return false;
    const territory = (relationships as Record<string, unknown>).territory;
    if (!territory || typeof territory !== 'object' || Array.isArray(territory)) return false;
    const data = (territory as Record<string, unknown>).data;
    return Boolean(data && typeof data === 'object' && !Array.isArray(data)
      && (data as Record<string, unknown>).id === territoryId);
  };
  return {
    ...response,
    ...(Array.isArray(response.data) ? { data: response.data.filter(belongsToTerritory) } : {}),
    ...(Array.isArray(response.included) ? {
      included: response.included.filter((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
        const resource = value as Record<string, unknown>;
        return resource.type !== 'territories' || resource.id === territoryId;
      }),
    } : {}),
  };
}

function additionalAscReadRequest(spec: AscReadSpec, args: Record<string, unknown>, config: AppStoreConnectPluginConfig) {
  for (const required of spec.required) requiredArg(args, required);
  const path = spec.path.replace(/:([a-z_]+)/g, (_match, key: string) =>
    encodeURIComponent(key === 'app_id' ? appId(args, config) : requiredArg(args, key)));
  const query: Record<string, string | number | undefined> = { ...spec.fixedQuery };
  for (const [arg, parameter] of Object.entries(spec.filters ?? {})) query[parameter] = stringValue(args[arg]);
  if (!spec.id.startsWith('get_')) {
    query.limit = limit(args.limit);
    if (args.cursor !== undefined) query.cursor = requiredArg(args, 'cursor');
  }
  return { path, query, ...(spec.accept ? {accept:spec.accept} : {}) };
}

function additionalAscWriteRequest(actionId: string, args: Record<string, unknown>, config: AppStoreConnectPluginConfig):
  { path: string; method: 'POST' | 'PATCH' | 'DELETE'; body?: unknown } | undefined {
  const resource = (type: string, id: string) => ({ data: { type, id } });



  if (actionId === 'remove_beta_tester_from_group' || actionId === 'remove_build_from_beta_group') {
    const groupId = encodeURIComponent(requiredArg(args, 'group_id'));
    const isTester = actionId === 'remove_beta_tester_from_group';
    const type = isTester ? 'betaTesters' : 'builds';
    const id = requiredArg(args, isTester ? 'tester_id' : 'build_id');
    return { method: 'DELETE', path: '/v1/betaGroups/' + groupId + '/relationships/' + type,
      body: { data: [{ type, id }] } };
  }
  if (actionId === 'send_beta_tester_invitation')
    return { method: 'POST', path: '/v1/betaTesterInvitations',
      body: { data: { type: 'betaTesterInvitations', relationships: {
        app: resource('apps', appId(args, config)),
        betaTester: resource('betaTesters', requiredArg(args, 'tester_id')),
      } } } };
  if (actionId === 'delete_beta_group' || actionId === 'delete_beta_tester') {
    const group = actionId === 'delete_beta_group';
    const id = requiredArg(args, group ? 'group_id' : 'tester_id');
    return { method: 'DELETE', path: '/v1/' + (group ? 'betaGroups/' : 'betaTesters/') + encodeURIComponent(id) };
  }


  if (actionId === 'create_asset_library_placement') {
    const kind = requiredArg(args, 'asset_kind');
    if (!['image', 'video'].includes(kind))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'asset_kind must be image or video.', { retryable: false });
    const target = requiredArg(args, 'target_type');
    const targetTypes: Record<string, string> = {
      appStoreVersionLocalization: 'appStoreVersionLocalizations',
      appCustomProductPageLocalization: 'appCustomProductPageLocalizations',
      appEventLocalization: 'appEventLocalizations',
      appStoreVersionExperimentTreatmentLocalization: 'appStoreVersionExperimentTreatmentLocalizations',
    };
    const type = targetTypes[target];
    if (!type) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported asset placement target.', { retryable: false });
    const placementType = requiredArg(args, 'placement_type');
    const placementGroup = requiredArg(args, 'placement_group');
    if (!/^[A-Z][A-Z0-9_]+$/.test(placementType) || !/^[A-Z][A-Z0-9_]+$/.test(placementGroup))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Placement type/group must be Apple reference-data identifiers.', { retryable: false });
    return { method: 'POST', path: '/v1/appAssetLibraryPlacements', body: { data: {
      type: 'appAssetLibraryPlacements', attributes: { placementType, placementGroup },
      relationships: {
        [kind]: resource(kind === 'image' ? 'appAssetLibraryImages' : 'appAssetLibraryVideos', requiredArg(args, 'asset_id')),
        [target]: resource(type, requiredArg(args, 'localization_id')),
      },
    } } };
  }
  if (actionId === 'order_asset_library_placements') {
    const target = requiredArg(args, 'target_type');
    const types: Record<string, string> = {
      appStoreVersionLocalization: 'appStoreVersionLocalizations',
      appCustomProductPageLocalization: 'appCustomProductPageLocalizations',
      appStoreVersionExperimentTreatmentLocalization: 'appStoreVersionExperimentTreatmentLocalizations',
    };
    const targetType = types[target];
    if (!targetType) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported ordering target.', { retryable: false });
    const ids = args.placement_ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 10 ||
        !ids.every(v => typeof v === 'string' && v.length > 0) || new Set(ids).size !== ids.length)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Provide 1-10 distinct placement IDs in desired order.', { retryable: false });
    return { method: 'POST', path: '/v1/appAssetLibraryPlacementOrderingRequests', body: { data: {
      type: 'appAssetLibraryPlacementOrderingRequests',
      attributes: { placementGroup: requiredArg(args, 'placement_group') },
      relationships: {
        orderedPlacements: { data: ids.map(id => ({ type: 'appAssetLibraryPlacements', id })) },
        [target]: resource(targetType, requiredArg(args, 'localization_id')),
      },
    } } };
  }
  if (actionId === 'delete_asset_library_placement')
    return { method: 'DELETE', path: '/v1/appAssetLibraryPlacements/' + encodeURIComponent(requiredArg(args, 'placement_id')) };
  if (actionId === 'update_asset_library_image') {
    const id = requiredArg(args, 'asset_id');
    const attrs: Record<string, unknown> = {};
    if (args.reference_name !== undefined) attrs.referenceName = requiredArg(args, 'reference_name');
    if (args.archived !== undefined) {
      if (args.archived !== true) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Only archived=true is supported.', { retryable: false });
      attrs.archived = true;
    }
    if (!Object.keys(attrs).length) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No image fields to change.', { retryable: false });
    return { method: 'PATCH', path: '/v1/appAssetLibraryImages/' + encodeURIComponent(id),
      body: { data: { type: 'appAssetLibraryImages', id, attributes: attrs } } };
  }

  if (actionId === 'update_asset_library_video') {
    const id = requiredArg(args,'asset_id');
    const attrs: Record<string,unknown> = {};
    if (args.reference_name !== undefined) attrs.referenceName = requiredArg(args,'reference_name');
    if (args.preview_frame_time_code !== undefined) {
      const timecode = requiredArg(args,'preview_frame_time_code');
      if (!/^(?:[0-1]?\d|2[0-3]):[0-5]\d:[0-5]\d:\d{2}$/.test(timecode))
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID','Invalid video preview frame timecode (HH:MM:SS:FF).',{retryable:false});
      attrs.previewFrameTimeCode=timecode;
    }
    if (args.archived !== undefined) {
      if (args.archived !== true)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID','Only archived=true is supported.',{retryable:false});
      attrs.archived=true;
    }
    if (!Object.keys(attrs).length)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID','No video fields to change.',{retryable:false});
    return {method:'PATCH',path:'/v1/appAssetLibraryVideos/'+encodeURIComponent(id),
      body:{data:{type:'appAssetLibraryVideos',id,attributes:attrs}}};
  }
  if (actionId === 'delete_asset_library_video')
    return {method:'DELETE',path:'/v1/appAssetLibraryVideos/'+encodeURIComponent(requiredArg(args,'asset_id'))};
  if (actionId === 'delete_asset_library_image')
    return { method: 'DELETE', path: '/v1/appAssetLibraryImages/' + encodeURIComponent(requiredArg(args, 'asset_id')) };
  if (actionId === 'create_beta_group' || actionId === 'update_beta_group') {
    const create = actionId === 'create_beta_group';
    const groupId = create ? undefined : requiredArg(args, 'group_id');
    const attrs: Record<string, unknown> = {};
    if (args.name !== undefined) attrs.name = requiredArg(args, 'name');
    if (create) attrs.isInternalGroup = args.is_internal_group === true;
    if (args.public_link_enabled !== undefined) attrs.publicLinkEnabled = args.public_link_enabled;
    if (args.public_link_limit !== undefined) {
      const max = args.public_link_limit;
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > 10_000)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Public link limit must be an integer from 1 to 10000.', {retryable:false});
      attrs.publicLinkLimit = max;
    }
    if (!create && Object.keys(attrs).length === 0)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No beta group fields to change.', {retryable:false});
    return { method: create ? 'POST' : 'PATCH', path: create ? '/v1/betaGroups' : '/v1/betaGroups/' + encodeURIComponent(groupId!),
      body: {data: {type:'betaGroups', ...(groupId ? {id:groupId} : {}), attributes:attrs,
        ...(create ? {relationships:{app:resource('apps',appId(args,config))}} : {})}}};
  }
  if (actionId === 'create_beta_tester') {
    const email = requiredArg(args, 'email');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Tester email is invalid.', {retryable:false});
    const attrs: Record<string, unknown> = {email};
    if (args.first_name !== undefined) attrs.firstName = args.first_name;
    if (args.last_name !== undefined) attrs.lastName = args.last_name;
    return {method:'POST',path:'/v1/betaTesters',body:{data:{
      type:'betaTesters', attributes:attrs, relationships:{betaGroups:{data:[
        {type:'betaGroups',id:requiredArg(args,'group_id')},
      ]}},
    }}};
  }
  if (actionId === 'assign_beta_tester_to_group') return {
    method:'POST',path:'/v1/betaGroups/' + encodeURIComponent(requiredArg(args,'group_id')) + '/relationships/betaTesters',
    body:{data:[{type:'betaTesters',id:requiredArg(args,'tester_id')}]},
  };
  if (actionId === 'start_xcode_cloud_build') return {
    method:'POST',path:'/v1/ciBuildRuns',body:{data:{type:'ciBuildRuns',attributes:{},
      relationships:{workflow:resource('ciWorkflows',requiredArg(args,'workflow_id'))}}},
  };
  if (actionId === 'create_in_app_purchase_version')
    return { method: 'POST', path: '/v1/inAppPurchaseVersions', body: { data: {
      type: 'inAppPurchaseVersions', relationships: { inAppPurchase: resource('inAppPurchases', requiredArg(args, 'purchase_id')) },
    } } };
  if (actionId === 'create_in_app_purchase_version_localization' || actionId === 'update_in_app_purchase_version_localization') {
    const update = actionId.startsWith('update_');
    const id = update ? requiredArg(args, 'localization_id') : undefined;
    const attrs: Record<string, unknown> = {};
    for (const key of ['locale','name','description']) if (args[key] !== undefined && (!update || key !== 'locale')) attrs[key] = args[key];
    if (update && Object.keys(attrs).length === 0)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No localization fields to update.', { retryable: false });
    return {
      method: update ? 'PATCH' : 'POST', path: update ? '/v2/inAppPurchaseLocalizations/' + encodeURIComponent(id!) : '/v2/inAppPurchaseLocalizations',
      body: { data: { type: 'inAppPurchaseLocalizations', ...(id ? {id} : {}), attributes: attrs,
        ...(update ? {} : { relationships: { version: resource('inAppPurchaseVersions', requiredArg(args, 'version_id')) } }) } },
    };
  }
  if (actionId === 'create_subscription_group')
    return { method: 'POST', path: '/v1/subscriptionGroups', body: { data: {
      type: 'subscriptionGroups', attributes: { referenceName: requiredArg(args, 'reference_name') },
      relationships: { app: resource('apps', appId(args, config)) },
    } } };
  if (actionId === 'create_subscription') {
    const period = requiredArg(args, 'subscription_period');
    if (!['ONE_WEEK','ONE_MONTH','TWO_MONTHS','THREE_MONTHS','SIX_MONTHS','ONE_YEAR'].includes(period))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid subscription period.', { retryable: false });
    const attrs: Record<string, unknown> = { name: requiredArg(args, 'name'),
      productId: requiredArg(args, 'product_id'), subscriptionPeriod: period };
    if (args.family_sharable !== undefined) attrs.familySharable = args.family_sharable;
    return { method: 'POST', path: '/v1/subscriptions', body: { data: {
      type: 'subscriptions', attributes: attrs,
      relationships: { group: resource('subscriptionGroups', requiredArg(args, 'group_id')) },
    } } };
  }
  if (actionId === 'create_subscription_version')
    return { method: 'POST', path: '/v1/subscriptionVersions', body: { data: {
      type: 'subscriptionVersions', relationships: { subscription: resource('subscriptions', requiredArg(args, 'subscription_id')) },
    } } };
  if (actionId === 'create_subscription_version_localization') {
    const attrs: Record<string, unknown> = { locale: requiredArg(args, 'locale'), name: requiredArg(args, 'name') };
    if (args.description !== undefined) attrs.description = args.description;
    return { method: 'POST', path: '/v2/subscriptionLocalizations', body: { data: {
      type: 'subscriptionLocalizations', attributes: attrs,
      relationships: { version: resource('subscriptionVersions', requiredArg(args, 'version_id')) },
    } } };
  }
  if (actionId === 'create_subscription_group_version')
    return { method: 'POST', path: '/v1/subscriptionGroupVersions', body: { data: {
      type: 'subscriptionGroupVersions', relationships: { subscriptionGroup: resource('subscriptionGroups', requiredArg(args, 'group_id')) },
    } } };
  if (actionId === 'create_subscription_group_version_localization') {
    const attrs: Record<string, unknown> = { locale: requiredArg(args, 'locale'), name: requiredArg(args, 'name') };
    if (args.custom_app_name !== undefined) attrs.customAppName = args.custom_app_name;
    return { method: 'POST', path: '/v2/subscriptionGroupLocalizations', body: { data: {
      type: 'subscriptionGroupLocalizations', attributes: attrs,
      relationships: { version: resource('subscriptionGroupVersions', requiredArg(args, 'version_id')) },
    } } };
  }

  if (actionId === 'create_in_app_purchase_price_schedule') {
    const purchaseId = requiredArg(args, 'purchase_id');
    const pointId = requiredArg(args, 'price_point_id');
    const territory = requiredArg(args, 'base_territory');
    const date = args.start_date === undefined ? null : requiredArg(args, 'start_date');
    if (!/^[A-Z]{3}$/.test(territory))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Base territory must be an Apple three-letter territory code.', { retryable: false });
    if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid IAP price start date.', { retryable: false });
    // Apple JSON:API inline-create IDs must use the `${local-id}` marker in both the
    // relationship reference and included[]; a bare ID is rejected with HTTP 409
    // ENTITY_ERROR.INCLUDED.INVALID_ID (#733).
    const inlineId = '${price-1}';
    return { method: 'POST', path: '/v1/inAppPurchasePriceSchedules', body: {
      data: { type: 'inAppPurchasePriceSchedules', relationships: {
        inAppPurchase: resource('inAppPurchases', purchaseId),
        baseTerritory: resource('territories', territory),
        manualPrices: { data: [{type:'inAppPurchasePrices', id:inlineId}] },
      } },
      included: [{ type: 'inAppPurchasePrices', id: inlineId, attributes: { startDate: date },
        relationships: {
          inAppPurchaseV2: resource('inAppPurchases', purchaseId),
          inAppPurchasePricePoint: resource('inAppPurchasePricePoints', pointId),
        },
      }],
    } };
  }
  if (actionId === 'create_subscription_price') {
    const attrs: Record<string, unknown> = { startDate: args.start_date === undefined ? null : requiredArg(args, 'start_date') };
    if (args.plan_type !== undefined) {
      const plan = requiredArg(args, 'plan_type');
      if (!['MONTHLY','UPFRONT'].includes(plan))
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid subscription price plan type.', { retryable: false });
      attrs.planType = plan;
    }
    return { method: 'POST', path: '/v1/subscriptionPrices', body: { data: {
      type: 'subscriptionPrices', attributes: attrs,
      relationships: { subscription: resource('subscriptions', requiredArg(args, 'subscription_id')),
        subscriptionPricePoint: resource('subscriptionPricePoints', requiredArg(args, 'price_point_id')) },
    } } };
  }

  if (actionId === 'create_app_store_version_phased_release')
    return { method: 'POST', path: '/v1/appStoreVersionPhasedReleases', body: { data: {
      type: 'appStoreVersionPhasedReleases', attributes: { phasedReleaseState: 'INACTIVE' },
      relationships: { appStoreVersion: resource('appStoreVersions', requiredArg(args, 'version_id')) },
    } } };
  if (actionId === 'update_app_store_version_phased_release') {
    const state = requiredArg(args, 'state');
    if (!['ACTIVE','PAUSED','COMPLETE'].includes(state))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID',
        'Phased release update state must be ACTIVE, PAUSED or COMPLETE.', {retryable:false});
    const id = requiredArg(args, 'phased_release_id');
    return { method: 'PATCH', path: '/v1/appStoreVersionPhasedReleases/' + encodeURIComponent(id),
      body: { data: { type: 'appStoreVersionPhasedReleases', id,
        attributes: { phasedReleaseState: state } } } };
  }
  if (actionId === 'delete_app_store_version_phased_release')
    return { method: 'DELETE', path: '/v1/appStoreVersionPhasedReleases/' +
      encodeURIComponent(requiredArg(args, 'phased_release_id')) };

  if (actionId === 'set_app_store_version_build')
    return { method: 'PATCH', path: '/v1/appStoreVersions/' + encodeURIComponent(requiredArg(args, 'version_id')) + '/relationships/build',
      body: { data: { type: 'builds', id: requiredArg(args, 'build_id') } } };
  if (actionId === 'add_review_submission_item') {
    const type = requiredArg(args, 'item_type');
    if (!['appStoreVersions', 'inAppPurchaseVersions', 'subscriptionVersions', 'subscriptionGroupVersions'].includes(type))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported review submission item type.', { retryable: false });
    return { method: 'POST', path: '/v1/reviewSubmissionItems', body: { data: {
      type: 'reviewSubmissionItems', relationships: {
        reviewSubmission: resource('reviewSubmissions', requiredArg(args, 'review_submission_id')),
        [type === 'appStoreVersions' ? 'appStoreVersion' : type === 'inAppPurchaseVersions' ? 'inAppPurchaseVersion' :
          type === 'subscriptionVersions' ? 'subscriptionVersion' : 'subscriptionGroupVersion']:
          resource(type, requiredArg(args, 'item_id')),
      },
    } } };
  }
  const extraWrite = buildAscExtraWriteRequest(actionId, args);
  if (extraWrite) return extraWrite;
  if (actionId === 'update_app_store_review_detail') {
    const id = requiredArg(args, 'review_detail_id');
    const fields: Record<string, string> = { contact_first_name: 'contactFirstName', contact_last_name: 'contactLastName',
      contact_phone: 'contactPhone', contact_email: 'contactEmail', notes: 'notes', demo_account_required: 'demoAccountRequired' };
    const attrs: Record<string, unknown> = {};
    for (const [name, target] of Object.entries(fields)) if (args[name] !== undefined) attrs[target] = args[name];
    if (!Object.keys(attrs).length) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No App Review fields to change.', { retryable: false });
    return { method: 'PATCH', path: '/v1/appStoreReviewDetails/' + encodeURIComponent(id),
      body: { data: { type: 'appStoreReviewDetails', id, attributes: attrs } } };
  }
  if (actionId === 'delete_analytics_report_request')
    return { method: 'DELETE', path: '/v1/analyticsReportRequests/' + encodeURIComponent(requiredArg(args, 'report_request_id')) };
  if (actionId === 'request_analytics_report') {
    const accessType = requiredArg(args, 'access_type');
    if (!['ONGOING', 'ONE_TIME_SNAPSHOT'].includes(accessType))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'access_type must be ONGOING or ONE_TIME_SNAPSHOT.', { retryable: false });
    return { method: 'POST', path: '/v1/analyticsReportRequests', body: { data: {
      type: 'analyticsReportRequests', attributes: { accessType },
      relationships: { app: resource('apps', appId(args, config)) },
    } } };
  }
  if (actionId === 'create_in_app_purchase') {
    const kind = requiredArg(args, 'purchase_type');
    if (!['CONSUMABLE','NON_CONSUMABLE','NON_RENEWING_SUBSCRIPTION'].includes(kind))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid in-app purchase type.', { retryable: false });
    return { method: 'POST', path: '/v2/inAppPurchases', body: { data: {
      type: 'inAppPurchases', attributes: { name: requiredArg(args, 'name'), productId: requiredArg(args, 'product_id'), inAppPurchaseType: kind },
      relationships: { app: resource('apps', appId(args, config)) },
    } } };
  }
  if (actionId === 'update_in_app_purchase') {
    const id = requiredArg(args, 'purchase_id');
    const attrs: Record<string, unknown> = {};
    if (args.name !== undefined) attrs.name = args.name;
    if (args.review_note !== undefined) attrs.reviewNote = args.review_note;
    if (args.family_sharable !== undefined) attrs.familySharable = args.family_sharable;
    if (!Object.keys(attrs).length) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'No purchase fields to change.', { retryable: false });
    return { method: 'PATCH', path: '/v2/inAppPurchases/' + encodeURIComponent(id),
      body: { data: { type: 'inAppPurchases', id, attributes: attrs } } };
  }
  if (actionId === 'create_customer_review_response')
    return { method: 'POST', path: '/v1/customerReviewResponses', body: { data: {
      type: 'customerReviewResponses', attributes: { responseBody: requiredArg(args, 'response_body') },
      relationships: { review: resource('customerReviews', requiredArg(args, 'review_id')) },
    } } };
  return undefined;
}


const ASC_MAX_COMPRESSED = 16 * 1024 * 1024;
const ASC_MAX_UNCOMPRESSED = 64 * 1024 * 1024;

function decodeAppleReport(buffer: Buffer, requestedRows: unknown) {
  const text = gunzipSync(buffer, { maxOutputLength: ASC_MAX_UNCOMPRESSED }).toString('utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter(Boolean);
  const columns = (lines.shift() ?? '').split('\t');
  const maxRows = typeof requestedRows === 'number' && Number.isInteger(requestedRows)
    ? Math.min(500, Math.max(1, requestedRows)) : 100;
  return { columns, rows: lines.slice(0, maxRows).map(line => line.split('\t')),
    totalRows: lines.length, truncated: lines.length > maxRows, format: 'tsv' };
}


function summarizeAppleAnalyticsTsv(buffer: Buffer, args: Record<string, unknown>, groupCeiling = 100) {
  const text = gunzipSync(buffer, {maxOutputLength: ASC_MAX_UNCOMPRESSED}).toString('utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const header = lines.shift() ?? '';
  const columns = header.split('\t');
  const groupBy = requiredArg(args, 'group_by').split(',').map(v => v.trim()).filter(Boolean);
  if (groupBy.length < 1 || groupBy.length > 2 || new Set(groupBy).size !== groupBy.length)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Specify one or two distinct comma-separated grouping columns.', {retryable:false});
  const metric = stringValue(args.metric) ?? 'Counts';
  const indices = groupBy.map(v => columns.indexOf(v));
  const metricIndex = columns.indexOf(metric);
  const filterColumn = stringValue(args.filter_column);
  const filterIndex = filterColumn ? columns.indexOf(filterColumn) : -1;
  const filterValue = stringValue(args.filter_value);
  if (metricIndex < 0 || indices.includes(-1) || (filterColumn && (filterIndex < 0 || filterValue === undefined)))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Grouping, metric or filter column is absent from Apple report TSV.', {
      retryable:false, details:{availableColumns:columns},
    });
  const totals = new Map<string, {dimensions:Record<string,string>;total:number;sourceRows:number}>();
  let counted = 0;
  let excluded = 0;
  for (const line of lines) {
    if (!line) continue;
    const fields = line.split('\t');
    if (filterColumn && fields[filterIndex] !== filterValue) {excluded++;continue;}
    const value = Number(fields[metricIndex]);
    if (!Number.isFinite(value)) {excluded++;continue;}
    const values = indices.map(i => fields[i] ?? '');
    const key = JSON.stringify(values);
    const previous = totals.get(key) ?? {dimensions:Object.fromEntries(groupBy.map((name,i)=>[name,values[i]])),total:0,sourceRows:0};
    previous.total += value;
    previous.sourceRows++;
    totals.set(key,previous);
    counted++;
  }
  const maxGroups = typeof args.max_groups === 'number' && Number.isInteger(args.max_groups)
    ? Math.max(1,Math.min(groupCeiling,args.max_groups)) : 50;
  const sorted = [...totals.values()].sort((a,b)=>b.total-a.total);
  return {groupBy,metric,filter:filterColumn?{column:filterColumn,value:filterValue}:null,
    groups:sorted.slice(0,maxGroups),distinctGroups:sorted.length,sourceRows:counted,
    excludedRows:excluded,truncated:sorted.length>maxGroups,
    precision:'sum_of_report_rows',notes:'Sum only measures present in this Apple segment; not a global App Store total.'};
}

async function fetchAppleGzip(url: string, expectedMd5?: string, config?: AppStoreConnectPluginConfig): Promise<Buffer> {
  const target = new URL(url);
  // Signed URLs come from Apple's authenticated segment metadata; do not forward the Apple JWT to S3.
  if (target.protocol !== 'https:' || !(target.hostname === 'api.appstoreconnect.apple.com'
    || target.hostname.endsWith('.apple.com') || target.hostname.endsWith('.amazonaws.com')))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unexpected report download host.', { retryable: false });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: 'error',
      headers: config ? { authorization: 'Bearer ' + await createJwt(config), accept: 'application/a-gzip' }
        : { accept: 'application/a-gzip' } });
    if (!response.ok) throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple report download failed.', {
      retryable: response.status >= 500 || response.status === 429, details: { status: response.status },
    });
    if (Number(response.headers.get('content-length')) > ASC_MAX_COMPRESSED)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Report exceeds the inline download limit.', { retryable: false });
    if (!response.body)
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple report response did not include a body.', {retryable:false});
    // Stop at the actual byte ceiling, even when Content-Length is absent/incorrect.
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > ASC_MAX_COMPRESSED) {
          await reader.cancel();
          throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Report exceeds the inline download limit.', {retryable:false});
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks, received);
    if (expectedMd5 && createHash('md5').update(bytes).digest('hex').toLowerCase() !== expectedMd5.toLowerCase())
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple Analytics checksum mismatch.', { retryable: false });
    return bytes;
  } finally {
    clearTimeout(timer);
  }
}


async function summarizeAppleAnalyticsInstance(config: AppStoreConnectPluginConfig, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id=requiredArg(args,'instance_id');
  const maxSegments=typeof args.max_segments==='number' && Number.isInteger(args.max_segments)
    ? Math.max(1,Math.min(12,args.max_segments)):8;
  const result=await apiRequest<{data:Array<{id:string;attributes?:{checksum?:string;url?:string;sizeInBytes?:number}}>;links?:{next?:string|null}}>(config,{
    path:'/v1/analyticsReportInstances/'+encodeURIComponent(id)+'/segments',query:{limit:maxSegments+1},
  });
  if (result.links?.next || (result.data??[]).length>maxSegments)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID','Too many segments for bounded full-instance aggregation.',{
      retryable:false,details:{instanceId:id,maxSegments,additionalPage:!!result.links?.next},
    });
  if (!(result.data?.length))
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple Analytics instance has no downloadable segments yet.', {retryable:true});
  const all=new Map<string,{dimensions:Record<string,string>;total:number;sourceRows:number}>();
  let size=0,rows=0,excluded=0;
  const ids:string[]=[];
  for (const item of result.data??[]) {
    const {url,checksum,sizeInBytes}=item.attributes??{};
    if (!url || !item.id || !checksum || !/^[a-f0-9]{32}$/i.test(checksum))
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple Analytics segment lacks a verifiable URL, ID or MD5 checksum.', {retryable:false});
    if (size+(sizeInBytes??0)>64*1024*1024)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID','Report instance exceeds the 64 MiB aggregate download limit.',{retryable:false});
    const bytes=await fetchAppleGzip(url,checksum);
    size+=bytes.length;
    if (size>64*1024*1024)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID','Report instance exceeds the 64 MiB aggregate download limit.',{retryable:false});
    const summary=summarizeAppleAnalyticsTsv(bytes,{...args,max_groups:10_000},10_000);
    if (summary.truncated)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID','Too many distinct groups to aggregate exactly.',{retryable:false});
    rows+=summary.sourceRows;excluded+=summary.excludedRows;
    for (const value of summary.groups) {
      const key=JSON.stringify(summary.groupBy.map(col=>value.dimensions[col]));
      const found=all.get(key)??{dimensions:value.dimensions,total:0,sourceRows:0};
      if (!all.has(key) && all.size >= 10_000)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Too many distinct groups to aggregate exactly.', {retryable:false});
      found.total+=value.total;found.sourceRows+=value.sourceRows;all.set(key,found);
    }
    ids.push(item.id);
  }
  const maxGroups=typeof args.max_groups==='number'&&Number.isInteger(args.max_groups)
    ?Math.min(100,Math.max(1,args.max_groups)):50;
  const sorted=[...all.values()].sort((a,b)=>b.total-a.total);
  return {instanceId:id,complete:true,segmentCount:ids.length,segments:ids,compressedBytes:size,
    checksumVerified:true,groupBy:requiredArg(args,'group_by').split(',').map(x=>x.trim()),
    metric:stringValue(args.metric)??'Counts',sourceRows:rows,excludedRows:excluded,
    groups:sorted.slice(0,maxGroups),distinctGroups:sorted.length,truncated:sorted.length>maxGroups,
    precision:'sum_of_complete_report_instance_segments',
    notes:'Complete for this Apple instance only; not all report instances or unique users across dates.'};
}

async function downloadAppleReport(config: AppStoreConnectPluginConfig, actionId: string, args: Record<string, unknown>):
  Promise<Record<string, unknown>> {
  if (actionId === 'read_analytics_segment_data' || actionId === 'summarize_analytics_segment') {
    const id = requiredArg(args, 'segment_id');
    const segment = await apiRequest<{ data: { attributes?: { checksum?: string; url?: string; sizeInBytes?: number } } }>(config,
      { path: '/v1/analyticsReportSegments/' + encodeURIComponent(id) });
    const { checksum, url, sizeInBytes } = segment.data.attributes ?? {};
    if (!url) throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple did not return a segment URL.', { retryable: false });
    if (sizeInBytes && sizeInBytes > ASC_MAX_COMPRESSED)
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Segment exceeds the inline download limit.', { retryable: false });
    const bytes = await fetchAppleGzip(url, checksum);
    return { segmentId: id, checksumVerified: !!checksum, compressedBytes: bytes.length,
      ...(actionId === 'summarize_analytics_segment'
        ? summarizeAppleAnalyticsTsv(bytes, args) : decodeAppleReport(bytes, args.max_rows)) };
  }
  const finance = actionId === 'read_finance_report';
  const date = requiredArg(args, 'report_date');
  if (!(finance ? /^\d{4}-\d{2}$/.test(date) : /^\d{4}-\d{2}-\d{2}$/.test(date)))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid report date format.', { retryable: false });
  const vendor = requiredArg(args, 'vendor_number');
  const query = finance
    ? { 'filter[regionCode]': requiredArg(args, 'region_code'), 'filter[reportDate]': date,
      'filter[reportType]': stringValue(args.report_type) ?? 'FINANCIAL', 'filter[vendorNumber]': vendor }
    : { 'filter[frequency]': stringValue(args.frequency) ?? 'DAILY', 'filter[reportDate]': date,
      'filter[reportType]': stringValue(args.report_type) ?? 'SALES',
      'filter[reportSubType]': stringValue(args.report_sub_type) ?? 'SUMMARY',
      'filter[vendorNumber]': vendor, 'filter[version]': stringValue(args.version) ?? '1_0' };
  const bytes = await fetchAppleGzip(API_BASE_URL + (finance ? '/v1/financeReports' : '/v1/salesReports')
    + buildQueryString(query), undefined, config);
  return { reportType: finance ? 'finance' : 'sales', reportDate: date,
    compressedBytes: bytes.length, ...decodeAppleReport(bytes, args.max_rows) };
}


/**
 * Read-only evidence, not an alternative Apple acceptance gate. Apple remains
 * authoritative for completeness and the outcome of Submit for App Review.
 */
async function inspectAppStoreReleaseReadiness(config: AppStoreConnectPluginConfig, args: Record<string, unknown>):
  Promise<Record<string, unknown>> {
  const versionId = requiredArg(args, 'version_id');
  const basePath = '/v1/appStoreVersions/' + encodeURIComponent(versionId);
  const versionResponse = await apiRequest<{
    data: { id: string; attributes?: { versionString?: string; appStoreState?: string; platform?: string };
      relationships?: { app?: { data?: { id?: string } | null }; build?: { data?: { id?: string } | null };
        appStoreReviewDetail?: { data?: { id?: string } | null } } };
  }>(config, { path: basePath, query: { include: 'app,build,appStoreReviewDetail' } });
  const version = versionResponse.data;
  if (!version || version.id !== versionId)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple returned a different App Store version.', { retryable: false });
  const appleAppId = version.relationships?.app?.data?.id;
  const expectedAppId = stringValue(args.app_id) ?? config.defaultAppId;
  if (expectedAppId && appleAppId !== expectedAppId)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'App Store version does not belong to the selected app.', { retryable: false });
  const blockers: string[] = [];
  const evidence: Record<string, unknown> = { versionId, appId: appleAppId,
    versionString: version.attributes?.versionString, state: version.attributes?.appStoreState,
    platform: version.attributes?.platform };
  const buildId = version.relationships?.build?.data?.id;
  if (!buildId) blockers.push('No App Store build assigned to this version.');
  else {
    const buildResponse = await apiRequest<{
      data: { id: string; attributes?: { processingState?: string; expired?: boolean; version?: string } };
    }>(config, { path: basePath + '/build' });
    const attrs = buildResponse.data.attributes;
    evidence.build = { id: buildId, processingState: attrs?.processingState, expired: attrs?.expired === true };
    if (buildResponse.data.id !== buildId || attrs?.expired || attrs?.processingState !== 'VALID')
      blockers.push('App Store build is not confirmed valid and unexpired.');
  }
  const localizationResponse = await apiRequest<{
    data: Array<{ id: string; attributes?: { locale?: string; description?: string; supportUrl?: string } }>;
  }>(config, { path: basePath + '/appStoreVersionLocalizations', query: { limit: 100 } });
  const localizations = localizationResponse.data ?? [];
  evidence.localizations = localizations.map(item => ({
    locale: item.attributes?.locale,
    descriptionPresent: !!item.attributes?.description?.trim(),
    supportUrlPresent: !!item.attributes?.supportUrl?.trim(),
  }));
  if (!localizations.length) blockers.push('No App Store version localizations found.');
  for (const loc of localizations) {
    if (!loc.attributes?.description?.trim() || !loc.attributes?.supportUrl?.trim())
      blockers.push('Required description/support URL appears incomplete for ' + (loc.attributes?.locale ?? loc.id) + '.');
  }
  const reviewId = version.relationships?.appStoreReviewDetail?.data?.id;
  if (!reviewId) blockers.push('No App Review details linked to this version.');
  else {
    const detailResponse = await apiRequest<{
      data: { id: string; attributes?: { contactEmail?: string; contactPhone?: string; contactFirstName?: string;
        contactLastName?: string } };
    }>(config, { path: basePath + '/appStoreReviewDetail' });
    const attrs = detailResponse.data?.attributes;
    const contactComplete = !!attrs?.contactEmail && !!attrs?.contactPhone
      && !!attrs?.contactFirstName && !!attrs?.contactLastName;
    evidence.reviewDetail = { id: reviewId, contactComplete };
    if (!contactComplete) blockers.push('App Review contact details appear incomplete.');
  }
  return { preflightOnly: true, appleSubmissionAcceptanceVerified: false,
    result: blockers.length ? 'incomplete' : 'candidate_unverified',
    blockers, evidence,
    notVerified: [
      'Screenshot device coverage and asset processing state',
      'App Privacy, age rating, trade/export compliance and availability',
      'All required fields and eligibility accepted by the Apple submission endpoint',
    ],
  };
}

function capabilities(): AssistantPluginCapability[] {
  return [
    {
      capabilityId: 'app-store-read',
      title: 'App Store Status',
      description: 'Query apps, versions, localizations, builds, TestFlight groups/testers, and review submissions.',
      scopes: ['appstoreconnect.apps.read'],
      actions: [
        'auth_status', 'list_apps', 'list_app_store_versions', 'list_app_store_version_localizations',
        'get_app_info', 'list_app_infos', 'list_builds', 'list_testflight_builds', 'get_build_detail',
        'list_beta_groups', 'list_beta_testers', 'list_review_submissions',
        'list_app_territory_availabilities',
      ],
    },
    {
      capabilityId: 'developer-resources-read',
      title: 'Apple Developer Resources',
      description: 'Read Certificates, Identifiers & Profiles resources to diagnose provisioning authorization without mutating Apple Developer state.',
      scopes: ['appstoreconnect.developer_resources.read'],
      actions: ['list_bundle_ids', 'list_bundle_id_capabilities', 'list_certificates', 'list_devices', 'list_profiles'],
    },
    {
      capabilityId: 'app-store-screenshots', title: 'App Store Screenshots',
      description: 'Read screenshot sets and safely upload, order, or delete localized screenshots through official Apple endpoints.',
      scopes: ['appstoreconnect.apps.read', 'appstoreconnect.screenshots.write'],
      actions: ['list_app_screenshot_sets', 'list_app_screenshots', 'upload_app_screenshot', 'reorder_app_screenshots', 'delete_app_screenshot'],
    },
    {
      capabilityId: 'app-store-metadata',
      title: 'App Metadata Update',
      description: 'Create, preview, and apply metadata localization updates with dry-run support.',
      scopes: ['appstoreconnect.metadata.write'],
      actions: [
        'create_app_info_localization', 'preview_app_info_localization_update', 'update_app_info_localization',
        'create_app_store_version_localization', 'preview_app_store_version_metadata_update', 'update_app_store_version_metadata',
      ],
    },
    {
      capabilityId: 'app-store-testflight',
      title: 'TestFlight Operations',
      description: 'Assign builds to beta groups and prepare beta App Review submissions with strong confirmation.',
      scopes: ['appstoreconnect.testflight.write'],
      actions: ['assign_build_to_beta_group', 'submit_beta_app_review', 'create_beta_group', 'update_beta_group', 'create_beta_tester', 'assign_beta_tester_to_group', 'remove_beta_tester_from_group', 'remove_build_from_beta_group', 'send_beta_tester_invitation', 'delete_beta_group', 'delete_beta_tester', ...additionalAscReads.filter(s => ['get_beta_group','get_beta_tester','list_beta_group_testers','list_beta_group_builds','list_beta_tester_groups','get_build_beta_detail'].includes(s.id)).map(s=>s.id)],
    },
    {
      capabilityId: 'app-store-release',
      title: 'Release Operations',
      description: 'Create App Store versions and gated review submissions with strong confirmation.',
      scopes: ['appstoreconnect.release.write'],
      actions: ['upload_signed_archive', 'create_app_store_version', 'update_app_store_version', 'create_review_submission', 'submit_for_review', 'cancel_review_submission', 'set_app_store_version_build', 'release_app_store_version', 'add_review_submission_item', 'delete_review_submission_item', 'get_app_store_version', 'get_app_store_version_build', 'get_review_submission', 'list_review_submission_items', 'get_app_store_review_detail', 'get_app_store_review_detail_by_id', 'list_app_store_review_attachments', 'get_app_store_review_attachment', 'list_app_store_review_attachment_ids', 'get_review_submission_item', 'list_review_submission_item_ids', 'get_app_store_version_phased_release', 'create_app_store_version_phased_release', 'update_app_store_version_phased_release', 'delete_app_store_version_phased_release', 'update_app_store_review_detail', 'check_release_readiness', 'execute_production_release_workflow'],
      // Additional release/version reads are advertised in the commerce and ASO groups below.
    },
    {capabilityId:'app-asset-library',title:'App Asset Library',description:'Read reusable assets, upload pinned images and place/order approved assets through official Apple endpoints.',scopes:['appstoreconnect.apps.read','appstoreconnect.assets.write'],actions:['get_app_asset_library','list_app_asset_library_reference_data','list_app_asset_library_images','get_app_asset_library_image','list_app_asset_library_image_placements','get_asset_library_placement','list_version_asset_library_placements','upload_asset_library_image','upload_asset_library_video','create_asset_library_placement','order_asset_library_placements','delete_asset_library_placement','update_asset_library_image','delete_asset_library_image','update_asset_library_video','delete_asset_library_video','list_app_asset_library_video_placements','list_asset_library_video_placement_ids']},
    {capabilityId:'team-access-read',title:'Team and Access',description:'Read Apple user roles, pending invitations and visible App access.',scopes:['appstoreconnect.team.read'],actions:additionalAscReads.filter(s=>s.scope==='appstoreconnect.team.read').map(s=>s.id)},
    {capabilityId:'webhooks-read',title:'Webhook Delivery Diagnostics',description:'Read Apple webhook configuration and delivery state.',scopes:['appstoreconnect.webhooks.read'],actions:additionalAscReads.filter(s=>s.scope==='appstoreconnect.webhooks.read').map(s=>s.id)},
    {capabilityId:'performance-read',title:'Power and Performance Metrics',description:'Read Apple App and build performance metrics.',scopes:['appstoreconnect.diagnostics.read'],actions:additionalAscReads.filter(s=>s.scope==='appstoreconnect.diagnostics.read').map(s=>s.id)},
    { capabilityId: 'sales-finance', title: 'Sales and Finance Reports', description: 'Download bounded official TSV reports.', scopes: ['appstoreconnect.reports.read', 'appstoreconnect.analytics.read'], actions: ['read_sales_report', 'read_finance_report', 'read_analytics_segment_data'] },
    { capabilityId: 'analytics-and-aso', title: 'Analytics and ASO', description: 'Read Apple Analytics reports, historical snapshots, keyword configuration, and store discovery.', scopes: ['appstoreconnect.analytics.read','appstoreconnect.analytics.write'], actions: [...additionalAscReads.filter(s => s.scope === 'appstoreconnect.analytics.read').map(s => s.id), 'request_analytics_report','delete_analytics_report_request','read_analytics_segment_data','summarize_analytics_segment','summarize_analytics_instance','audit_metadata_and_aso','summarize_asc_analytics'] },
    { capabilityId: 'commerce', title: 'In-App Purchases and Subscriptions', description: 'Read products, subscriptions and manage IAP v2.', scopes: ['appstoreconnect.commerce.read','appstoreconnect.commerce.write'], actions: [...additionalAscReads.filter(s => s.scope === 'appstoreconnect.commerce.read').map(s => s.id), ...['create_in_app_purchase','update_in_app_purchase','create_in_app_purchase_version','create_in_app_purchase_version_localization','update_in_app_purchase_version_localization','create_subscription_group','create_subscription','create_subscription_version','create_subscription_version_localization','create_subscription_group_version','create_subscription_group_version_localization','create_subscription_price','create_in_app_purchase_price_schedule']] },
    { capabilityId: 'customer-reviews', title: 'Customer Reviews', description: 'Read ratings and response to reviews.', scopes: ['appstoreconnect.reviews.read','appstoreconnect.reviews.write'], actions: [...additionalAscReads.filter(s => s.scope === 'appstoreconnect.reviews.read').map(s => s.id), 'create_customer_review_response', 'monitor_review_and_feedback'] },
    {
      capabilityId: 'xcode-cloud-workflows',
      title: 'Xcode Cloud Workflows',
      description: 'Read Xcode Cloud products/workflows and preview or update a fixed workflow configuration through the official App Store Connect API.',
      scopes: ['appstoreconnect.xcodecloud.read', 'appstoreconnect.xcodecloud.write'],
      actions: ['list_xcode_cloud_products', 'list_xcode_cloud_workflows', 'get_xcode_cloud_workflow', 'preview_xcode_cloud_workflow_update', 'update_xcode_cloud_workflow', 'get_xcode_cloud_build_run','list_xcode_cloud_build_actions','start_xcode_cloud_build'],
    },
  ];
}

function actions(): AssistantPluginActionDescriptor[] {
  const readRemote = [{ resource: 'remote' as const, mode: 'read' as const }];
  const writeRemote = [{ resource: 'remote' as const, mode: 'exclusive' as const }];
  return [
    {
      actionId: 'list_app_territory_availabilities', title: 'Read app territory availability',
      description: 'Resolve the exact app availability resource and return official territory status and pagination without inferring storefront downloadability.',
      readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 90_000,
      cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote,
      argumentsSchema: { type: 'object', properties: {
        app_id: { type: 'string' }, territory_id: { type: 'string', pattern: '^[A-Z]{3}', minLength: 3, maxLength: 3 },
        limit: { type: 'number', minimum: 1, maximum: 200 }, cursor: { type: 'string' },
      }, required: ['app_id'], additionalProperties: false },
    },
    {
      actionId: 'configure', title: 'Configure App Store Connect plugin', description: 'Enable official App Store Connect API access and save non-secret defaults.', readOnly: false, risk: 'workspace_write', confirmation: 'authorization', defaultTimeoutMs: 30_000, cancellable: true, idempotent: true,
      scopes: ['appstoreconnect.apps.read', 'appstoreconnect.developer_resources.read', 'appstoreconnect.metadata.write', 'appstoreconnect.screenshots.write', 'appstoreconnect.assets.write', 'appstoreconnect.testflight.write', 'appstoreconnect.release.write', 'appstoreconnect.xcodecloud.read', 'appstoreconnect.xcodecloud.write'], resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: { type: 'object', properties: { enabled: { type: 'boolean' }, provider: { type: 'string', enum: ['mock', 'app-store-connect-api'] }, issuer_id: { type: 'string' }, key_id: { type: 'string' }, private_key_path: { type: 'string' }, clear_private_key_path: { type: 'boolean' }, clear_api_identity: { type: 'boolean' }, team_id: { type: 'string' }, clear_team_id: { type: 'boolean' }, default_app_id: { type: 'string' }, clear_default_app_id: { type: 'boolean' }, default_locale: { type: 'string' }, default_timeout_ms: { type: 'number' } }, additionalProperties: false },
    },
    { actionId: 'auth_status', title: 'Check App Store Connect auth', description: 'Report API readiness without returning secrets.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 10_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: [], argumentsSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { actionId: 'list_apps', title: 'List apps', description: 'List App Store Connect apps, optionally filtered by bundle ID or name.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { bundle_id: { type: 'string' }, name: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_bundle_ids', title: 'List Apple Developer bundle IDs', description: 'Read registered Bundle IDs, optionally filtered by exact identifier or name.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.developer_resources.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { identifier: { type: 'string' }, name: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_bundle_id_capabilities', title: 'List Bundle ID capabilities', description: 'Read enabled capabilities for one exact Apple Developer Bundle ID resource.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.developer_resources.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { bundle_id_resource_id: { type: 'string' }, limit: { type: 'number' } }, required: ['bundle_id_resource_id'], additionalProperties: false } },
    { actionId: 'list_certificates', title: 'List Apple Developer certificates', description: 'Read certificates available to the current Apple Developer API identity.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.developer_resources.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { certificate_type: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_devices', title: 'List Apple Developer devices', description: 'Read registered devices, optionally filtered by UDID.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.developer_resources.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { udid: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_profiles', title: 'List provisioning profiles', description: 'Read Apple Developer provisioning profiles, optionally filtered by profile name or type.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.developer_resources.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { name: { type: 'string' }, profile_type: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_app_store_versions', title: 'List App Store versions', description: 'List App Store versions for one app.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, platform: { type: 'string' }, version_string: { type: 'string' }, app_version_state: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_app_store_version_localizations', title: 'List App Store version localizations', description: 'List localizations for one App Store version.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { version_id: { type: 'string' }, locale: { type: 'string' }, limit: { type: 'number' } }, required: ['version_id'], additionalProperties: false } },
    { actionId: 'list_app_screenshot_sets', title: 'List localized screenshot sets', description: 'Read device screenshot sets for a verified exact App/version/locale.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 60_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, version_id: { type: 'string' }, localization_id: { type: 'string' }, locale: { type: 'string' } }, required: ['app_id', 'version_id', 'localization_id', 'locale'], additionalProperties: false } },
    { actionId: 'list_app_screenshots', title: 'List localized screenshots', description: 'Read screenshot upload state and checksum for an exact device screenshot set.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 60_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, version_id: { type: 'string' }, localization_id: { type: 'string' }, locale: { type: 'string' }, display_type: { type: 'string' } }, required: ['app_id', 'version_id', 'localization_id', 'locale', 'display_type'], additionalProperties: false } },
    {actionId:'upload_asset_library_video',title:'Stream reusable Apple Asset Library video',description:'SHA-256 pin a checkout-contained MP4/M4V/MOV up to 500 MB, inspect Apple library and duplicate reference name, reserve once, stream signed byte ranges without JWT, commit uploaded=true, then read processing state; no placement or review.',readOnly:false,risk:'remote_write',confirmation:'strong_confirmation',requiredConfirmationText:'upload-asset-library-video',defaultTimeoutMs:600_000,cancellable:true,idempotent:false,scopes:['appstoreconnect.assets.write'],resourceClaims:writeRemote,argumentsSchema:{type:'object',properties:{app_id:{type:'string'},file_path:{type:'string'},expected_sha256:{type:'string'},reference_name:{type:'string'},category:{type:'string',enum:['APP_SCREENSHOTS_AND_PREVIEWS','CREATIVE_ASSETS']},preview_frame_time_code:{type:'string'},dry_run:{type:'boolean'}},required:['file_path','expected_sha256','reference_name','category'],additionalProperties:false}},
    {actionId:'upload_asset_library_image',title:'Upload reusable Apple Asset Library image',description:'Read a pinned PNG/JPEG in checkout, verify app library and reference name, reserve once, PUT Apple signed segments without JWT, commit uploaded=true, and read exact processing state; never auto-place or submit.',readOnly:false,risk:'remote_write',confirmation:'strong_confirmation',requiredConfirmationText:'upload-asset-library-image',defaultTimeoutMs:180_000,cancellable:true,idempotent:false,scopes:['appstoreconnect.assets.write'],resourceClaims:writeRemote,argumentsSchema:{type:'object',properties:{app_id:{type:'string'},file_path:{type:'string'},expected_sha256:{type:'string'},reference_name:{type:'string'},category:{type:'string',enum:['APP_SCREENSHOTS_AND_PREVIEWS','CREATIVE_ASSETS']},dry_run:{type:'boolean'}},required:['file_path','expected_sha256','reference_name','category'],additionalProperties:false}},
    UPLOAD_SIGNED_ARCHIVE,
    { actionId: 'upload_app_screenshot', title: 'Upload localized App screenshot', description: 'Verify exact App/version/locale/device, reserve Apple upload, PUT signed byte ranges, commit MD5, return processing state. Reconcile by checksum before retry.', readOnly: false, risk: 'remote_write', confirmation: 'authorization', defaultTimeoutMs: 180_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.screenshots.write'], resourceClaims: writeRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, version_id: { type: 'string' }, localization_id: { type: 'string' }, locale: { type: 'string' }, display_type: { type: 'string' }, file_path: { type: 'string' }, expected_sha256: { type: 'string' }, dry_run: { type: 'boolean' } }, required: ['app_id', 'version_id', 'localization_id', 'locale', 'display_type', 'file_path'], additionalProperties: false } },
    { actionId: 'reorder_app_screenshots', title: 'Reorder localized screenshots', description: 'Replace exact screenshot ID order after reconciling same-set membership and processing state.', readOnly: false, risk: 'remote_write', confirmation: 'authorization', defaultTimeoutMs: 90_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.screenshots.write'], resourceClaims: writeRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, version_id: { type: 'string' }, localization_id: { type: 'string' }, locale: { type: 'string' }, display_type: { type: 'string' }, screenshot_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 }, dry_run: { type: 'boolean' } }, required: ['app_id', 'version_id', 'localization_id', 'locale', 'display_type', 'screenshot_ids'], additionalProperties: false } },
    DELETE_APP_SCREENSHOT_DESCRIPTOR,
    { actionId: 'get_app_info', title: 'Get app info', description: 'Get App Info records and localizations for one app.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' } }, additionalProperties: false } },
    { actionId: 'list_app_infos', title: 'List app infos', description: 'List App Info records for one app.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_builds', title: 'List builds', description: 'List recent builds for one app with processing state fields.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_testflight_builds', title: 'List TestFlight builds', description: 'List builds with TestFlight processing/export compliance fields.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'get_build_detail', title: 'Get build detail', description: 'Get one build record with processing and TestFlight attributes.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { build_id: { type: 'string' } }, required: ['build_id'], additionalProperties: false } },
    { actionId: 'list_beta_groups', title: 'List TestFlight beta groups', description: 'List TestFlight beta groups for one app.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_beta_testers', title: 'List beta testers', description: 'List TestFlight beta testers for one app.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_review_submissions', title: 'List review submissions', description: 'List App Store review submissions for one app when available.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.apps.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_xcode_cloud_products', title: 'List Xcode Cloud products', description: 'List Xcode Cloud products, optionally filtered to an App Store Connect app.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.xcodecloud.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false } },
    { actionId: 'list_xcode_cloud_workflows', title: 'List Xcode Cloud workflows', description: 'List workflows for one exact Xcode Cloud product.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.xcodecloud.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { product_id: { type: 'string' }, limit: { type: 'number' } }, required: ['product_id'], additionalProperties: false } },
    { actionId: 'get_xcode_cloud_workflow', title: 'Get Xcode Cloud workflow', description: 'Read one Xcode Cloud workflow including start conditions and actions.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 45_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.xcodecloud.read'], resourceClaims: readRemote, argumentsSchema: { type: 'object', properties: { workflow_id: { type: 'string' } }, required: ['workflow_id'], additionalProperties: false } },
    { actionId: 'preview_xcode_cloud_workflow_update', title: 'Preview Xcode Cloud workflow update', description: 'Build the fixed ciWorkflows PATCH request without sending it.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 10_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.xcodecloud.write'], resourceClaims: [], argumentsSchema: { type: 'object', properties: { workflow_id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, is_enabled: { type: 'boolean' }, clean: { type: 'boolean' }, container_file_path: { type: 'string' }, branch_start_condition: { type: ['object', 'null'], additionalProperties: true }, tag_start_condition: { type: ['object', 'null'], additionalProperties: true }, pull_request_start_condition: { type: ['object', 'null'], additionalProperties: true }, scheduled_start_condition: { type: ['object', 'null'], additionalProperties: true }, manual_branch_start_condition: { type: ['object', 'null'], additionalProperties: true }, manual_tag_start_condition: { type: ['object', 'null'], additionalProperties: true }, manual_pull_request_start_condition: { type: ['object', 'null'], additionalProperties: true }, actions: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['workflow_id'], additionalProperties: false } },
    { actionId: 'update_xcode_cloud_workflow', title: 'Update Xcode Cloud workflow', description: 'Patch one exact Xcode Cloud workflow through the official App Store Connect API. Use dry_run=true before applying.', readOnly: false, risk: 'remote_write', confirmation: 'strong_confirmation', requiredConfirmationText: 'update-xcode-cloud-workflow', defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.xcodecloud.write'], resourceClaims: writeRemote, argumentsSchema: { type: 'object', properties: { workflow_id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, is_enabled: { type: 'boolean' }, clean: { type: 'boolean' }, container_file_path: { type: 'string' }, branch_start_condition: { type: ['object', 'null'], additionalProperties: true }, tag_start_condition: { type: ['object', 'null'], additionalProperties: true }, pull_request_start_condition: { type: ['object', 'null'], additionalProperties: true }, scheduled_start_condition: { type: ['object', 'null'], additionalProperties: true }, manual_branch_start_condition: { type: ['object', 'null'], additionalProperties: true }, manual_tag_start_condition: { type: ['object', 'null'], additionalProperties: true }, manual_pull_request_start_condition: { type: ['object', 'null'], additionalProperties: true }, actions: { type: 'array', items: { type: 'object', additionalProperties: true } }, dry_run: { type: 'boolean' } }, required: ['workflow_id'], additionalProperties: false } },
    { actionId: 'preview_app_info_localization_update', title: 'Preview app metadata update', description: 'Build the App Info Localization PATCH payload without sending it.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 10_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.metadata.write'], resourceClaims: [], argumentsSchema: { type: 'object', properties: { localization_id: { type: 'string' }, name: { type: 'string' }, subtitle: { type: 'string' }, privacy_policy_url: { type: 'string' }, privacy_policy_text: { type: 'string' } }, required: ['localization_id'], additionalProperties: false } },
    { actionId: 'update_app_info_localization', title: 'Update app metadata localization', description: 'Patch App Store Connect App Info Localization metadata through the official API. Use dry_run=true before applying.', readOnly: false, risk: 'remote_write', confirmation: 'authorization', defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.metadata.write'], resourceClaims: writeRemote, argumentsSchema: { type: 'object', properties: { localization_id: { type: 'string' }, name: { type: 'string' }, subtitle: { type: 'string' }, privacy_policy_url: { type: 'string' }, privacy_policy_text: { type: 'string' }, dry_run: { type: 'boolean' } }, required: ['localization_id'], additionalProperties: false } },
    { actionId: 'preview_app_store_version_metadata_update', title: 'Preview version metadata update', description: 'Build the App Store Version Localization PATCH payload without sending it.', readOnly: true, risk: 'readonly', confirmation: 'none', defaultTimeoutMs: 10_000, cancellable: true, idempotent: true, scopes: ['appstoreconnect.metadata.write'], resourceClaims: [], argumentsSchema: { type: 'object', properties: { localization_id: { type: 'string' }, description: { type: 'string' }, keywords: { type: 'string' }, marketing_url: { type: 'string' }, promotional_text: { type: 'string' }, support_url: { type: 'string' }, whats_new: { type: 'string' } }, required: ['localization_id'], additionalProperties: false } },
    { actionId: 'update_app_store_version_metadata', title: 'Update version metadata localization', description: 'Patch App Store Version Localization metadata. Use dry_run=true before applying.', readOnly: false, risk: 'remote_write', confirmation: 'authorization', defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.metadata.write'], resourceClaims: writeRemote, argumentsSchema: { type: 'object', properties: { localization_id: { type: 'string' }, description: { type: 'string' }, keywords: { type: 'string' }, marketing_url: { type: 'string' }, promotional_text: { type: 'string' }, support_url: { type: 'string' }, whats_new: { type: 'string' }, dry_run: { type: 'boolean' } }, required: ['localization_id'], additionalProperties: false } },
    {
      actionId: 'create_app_store_version', title: 'Create App Store version', description: 'Create a new App Store version for an app platform (defaults release_type to AFTER_APPROVAL). Requires strong confirmation.',
      readOnly: false, risk: 'remote_write', confirmation: 'strong_confirmation', requiredConfirmationText: 'create-app-store-version',
      defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.release.write'], resourceClaims: writeRemote,
      argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, version_string: { type: 'string' }, platform: { type: 'string', enum: ['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS'] }, copyright: { type: 'string' }, release_type: { type: 'string', enum: [...ASC_RELEASE_TYPES] }, earliest_release_date: { type: 'string' }, dry_run: { type: 'boolean' } }, required: ['version_string'], additionalProperties: false },
    },
    {
      actionId: 'assign_build_to_beta_group', title: 'Assign build to TestFlight group', description: 'Add a build to a TestFlight beta group. Requires strong confirmation.',
      readOnly: false, risk: 'remote_write', confirmation: 'strong_confirmation', requiredConfirmationText: 'assign-testflight-build',
      defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.testflight.write'], resourceClaims: writeRemote,
      argumentsSchema: { type: 'object', properties: { build_id: { type: 'string' }, beta_group_id: { type: 'string' }, dry_run: { type: 'boolean' } }, required: ['build_id', 'beta_group_id'], additionalProperties: false },
    },
    {
      actionId: 'submit_beta_app_review', title: 'Submit beta App Review', description: 'Create a beta app review submission for a build. Requires strong confirmation.',
      readOnly: false, risk: 'remote_write', confirmation: 'strong_confirmation', requiredConfirmationText: 'submit-beta-review',
      defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.testflight.write'], resourceClaims: writeRemote,
      argumentsSchema: { type: 'object', properties: { build_id: { type: 'string' }, dry_run: { type: 'boolean' } }, required: ['build_id'], additionalProperties: false },
    },
    {
      actionId: 'create_review_submission', title: 'Create review submission', description: 'Create an App Store review submission shell for an app. Requires strong confirmation.',
      readOnly: false, risk: 'remote_write', confirmation: 'strong_confirmation', requiredConfirmationText: 'submit-app-review',
      defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.release.write'], resourceClaims: writeRemote,
      argumentsSchema: { type: 'object', properties: { app_id: { type: 'string' }, platform: { type: 'string', enum: ['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS'] }, dry_run: { type: 'boolean' } }, additionalProperties: false },
    },
    {
      actionId: 'submit_for_review', title: 'Submit for App Review', description: 'Submit an existing review submission. Requires strong confirmation. Prefer dry_run first.',
      readOnly: false, risk: 'remote_write', confirmation: 'strong_confirmation', requiredConfirmationText: 'submit-app-review',
      defaultTimeoutMs: 60_000, cancellable: true, idempotent: false, scopes: ['appstoreconnect.release.write'], resourceClaims: writeRemote,
      argumentsSchema: { type: 'object', properties: { review_submission_id: { type: 'string' }, dry_run: { type: 'boolean' } }, required: ['review_submission_id'], additionalProperties: false },
    },
    {
      actionId: 'monitor_review_and_feedback',
      title: 'Monitor App Review submission and customer feedback',
      description: 'Compose review submission state, item rejections, and recent customer review ratings strictly over atomic App Store Connect read actions.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 90_000,
      cancellable: true,
      idempotent: true,
      scopes: ['appstoreconnect.apps.read', 'appstoreconnect.reviews.read'],
      resourceClaims: readRemote,
      argumentsSchema: {
        type: 'object',
        properties: {
          review_submission_id: { type: 'string' },
          app_id: { type: 'string' },
          low_rating_threshold: { type: 'number', minimum: 1, maximum: 5 },
        },
        required: ['review_submission_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'audit_metadata_and_aso',
      title: 'Audit localized App Store metadata and ASO compliance',
      description: 'Compose localized version description, app name/subtitle length checks, marketingUrl coverage, and search keyword utilization strictly over atomic App Store Connect read actions. Supports either explicit localization IDs or app-level multi-locale auto-discovery via app_id.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 90_000,
      cancellable: true,
      idempotent: true,
      scopes: ['appstoreconnect.analytics.read', 'appstoreconnect.apps.read'],
      resourceClaims: readRemote,
      argumentsSchema: {
        type: 'object',
        properties: {
          app_id: { type: 'string' },
          version_id: { type: 'string' },
          platform: { type: 'string', enum: ['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS'] },
          version_localization_id: { type: 'string' },
          app_info_localization_id: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'execute_production_release_workflow',
      title: 'Execute gated App Store production release workflow',
      description: 'Run a production release workflow (submit_for_review, release_phased_update, distribute_testflight) over an allowlisted atomic action with dry_run default, explicit CONFIRM PRODUCTION phrase gating, and unknown-effect error semantics.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'execute-production-release-workflow',
      defaultTimeoutMs: 90_000,
      cancellable: false,
      idempotent: false,
      scopes: ['appstoreconnect.release.write', 'appstoreconnect.testflight.write'],
      resourceClaims: writeRemote,
      argumentsSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['submit_for_review', 'release_phased_update', 'distribute_testflight'] },
          version_id: { type: 'string' },
          atomic_action_id: {
            type: 'string',
            enum: [
              'create_review_submission',
              'submit_for_review',
              'cancel_review_submission',
              'create_app_store_version_phased_release',
              'update_app_store_version_phased_release',
              'release_app_store_version',
              'assign_build_to_beta_group',
              'submit_beta_app_review',
            ],
          },
          atomic_args: { type: 'object' },
          dry_run: { type: 'boolean' },
          confirm_production: { type: 'boolean' },
          confirmation_phrase: { type: 'string' },
        },
        required: ['kind', 'version_id', 'atomic_action_id', 'atomic_args'],
        additionalProperties: false,
      },
    },
    SUMMARIZE_ASC_ANALYTICS_DESCRIPTOR,
    ...additionalAscActions(),
  ];
}


type AscScreenshotResource = {
  id: string;
  attributes?: {
    locale?: string; platform?: string; appStoreState?: string; screenshotDisplayType?: string; fileName?: string; fileSize?: number;
    sourceFileChecksum?: string | null; assetDeliveryState?: { state?: string; errors?: unknown[] };
    uploadOperations?: Array<{ method: string; url: string; offset: number; length: number;
      requestHeaders?: Array<{ name: string; value: string }> }>;
  };
  relationships?: Record<string, { data?: { id: string } | null }>;
};
type AscScreenshotResponse = { data: AscScreenshotResource };
type AscScreenshotList = { data: AscScreenshotResource[] };
function safeScreenshot(resource: AscScreenshotResource): Record<string, unknown> {
  return { id: resource.id, fileName: resource.attributes?.fileName, fileSize: resource.attributes?.fileSize,
    sourceFileChecksum: resource.attributes?.sourceFileChecksum ?? null,
    state: resource.attributes?.assetDeliveryState?.state,
    processingErrorCount: resource.attributes?.assetDeliveryState?.errors?.length ?? 0 };
}
async function verifyScreenshotOwner(config: AppStoreConnectPluginConfig, args: Record<string, unknown>, options: { requireEditable?: boolean } = {}): Promise<string> {
  const requireEditable = options.requireEditable !== false;
  const app = requiredArg(args, 'app_id'), versionId = requiredArg(args, 'version_id');
  const locId = requiredArg(args, 'localization_id'), locale = requiredArg(args, 'locale');
  // Use the exact App's version and that version's localization collections:
  // JSON:API relationships may contain only links, not linkage data.
  const versions = await apiRequest<AscScreenshotList>(config, { path: '/v1/apps/' + encodeURIComponent(app) + '/appStoreVersions', query: { limit: 200 } });
  const exactVersion = versions.data?.find((v) => v.id === versionId);
  const badState = requireEditable && exactVersion?.attributes?.appStoreState !== 'PREPARE_FOR_SUBMISSION';
  if (!exactVersion || exactVersion.attributes?.platform !== 'IOS' || badState)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', requireEditable ? 'Screenshot target must be an editable iOS version of the specified App.' : 'Screenshot target must be an iOS version of the specified App.', { retryable: false });
  const localizations = await apiRequest<AscScreenshotList>(config, { path: '/v1/appStoreVersions/' + encodeURIComponent(versionId) + '/appStoreVersionLocalizations', query: { 'filter[locale]': locale, limit: 200 } });
  if (!localizations.data?.some((loc) => loc.id === locId && loc.attributes?.locale === locale))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Screenshot version/locale ownership mismatch.', { retryable: false });
  return locId;
}
function screenshotType(args: Record<string, unknown>): string {
  const display = requiredArg(args, 'display_type');
  if (!/^APP_(IPHONE|IPAD|WATCH|APPLE_TV|DESKTOP|APPLE_VISION_PRO)[A-Z0-9_]*$/.test(display))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Unsupported screenshot display type.', { retryable: false });
  return display;
}
async function listScreenshotSets(config: AppStoreConnectPluginConfig, localizationId: string): Promise<AscScreenshotResource[]> {
  const response = await apiRequest<AscScreenshotList>(config, {
    path: '/v1/appStoreVersionLocalizations/' + encodeURIComponent(localizationId) + '/appScreenshotSets', query: { limit: 100 },
  });
  if (!Array.isArray(response.data)) throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Malformed screenshot sets.', { retryable: false });
  return response.data;
}
async function findScreenshotSet(config: AppStoreConnectPluginConfig, locId: string, display: string, create: boolean): Promise<string | undefined> {
  const matches = (await listScreenshotSets(config, locId)).filter((s) => s.attributes?.screenshotDisplayType === display);
  if (matches.length > 1) throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Duplicate device screenshot sets.', { retryable: false });
  if (matches.length) return matches[0].id;
  if (!create) return undefined;
  const created = await apiRequest<AscScreenshotResponse>(config, { path: '/v1/appScreenshotSets', method: 'POST',
    body: { data: { type: 'appScreenshotSets', attributes: { screenshotDisplayType: display },
      relationships: { appStoreVersionLocalization: { data: { type: 'appStoreVersionLocalizations', id: locId } } } } } });
  if (!created.data?.id) throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple did not return a screenshot set ID.', { retryable: false });
  return created.data.id;
}
async function listScreenshots(config: AppStoreConnectPluginConfig, setId: string): Promise<AscScreenshotResource[]> {
  const response = await apiRequest<AscScreenshotList>(config, {
    path: '/v1/appScreenshotSets/' + encodeURIComponent(setId) + '/appScreenshots', query: { limit: 100 },
  });
  if (!Array.isArray(response.data)) throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Malformed screenshot inventory.', { retryable: false });
  return response.data;
}
function authorizedCheckoutRoots(repoRoot: string, controllerHome?: string): string[] {
  const roots = new Set<string>();
  if (repoRoot) roots.add(repoRoot);
  if (controllerHome) {
    try {
      for (const repo of listRepositories(controllerHome, { includeRemoved: false })) {
        if (repo.enabled === false || repo.removedAt) continue;
        if (repo.canonicalRoot) roots.add(repo.canonicalRoot);
        for (const checkout of repo.checkouts ?? []) {
          if (checkout.localRoot && checkout.lifecycle !== 'removed') roots.add(checkout.localRoot);
        }
      }
    } catch {
      // Isolated test controllerHome may not have a repository registry; fall back to repoRoot.
    }
  }
  return [...roots];
}

function strictlyInsideRoot(root: string, target: string): string | undefined {
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return undefined;
  return rel;
}

async function resolveAuthorizedCheckoutFile(
  repoRoot: string,
  inputPath: string,
  controllerHome: string | undefined,
  outsideErrorMessage: string,
): Promise<{ path: string; relativePath: string }> {
  const resolvedRoots: string[] = [];
  for (const candidate of authorizedCheckoutRoots(repoRoot, controllerHome)) {
    try {
      resolvedRoots.push(await fsPromises.realpath(candidate));
    } catch {
      // Skip unreadable or non-existent roots
    }
  }
  if (isAbsolute(inputPath)) {
    let target: string;
    try {
      target = await fsPromises.realpath(inputPath);
    } catch {
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', outsideErrorMessage, { retryable: false });
    }
    for (const root of resolvedRoots) {
      const rel = strictlyInsideRoot(root, target);
      if (rel) return { path: target, relativePath: rel };
    }
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', outsideErrorMessage, { retryable: false });
  }
  const primaryRoot = resolvedRoots[0];
  if (primaryRoot) {
    const target = await fsPromises.realpath(resolve(primaryRoot, inputPath));
    const rel = strictlyInsideRoot(primaryRoot, target);
    if (rel) return { path: target, relativePath: rel };
  }
  throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', outsideErrorMessage, { retryable: false });
}

async function screenshotFile(repoRoot: string, inputPath: string, controllerHome?: string) {
  const { path, relativePath: rel } = await resolveAuthorizedCheckoutFile(
    repoRoot,
    inputPath,
    controllerHome,
    'Screenshot file must be inside the authorized checkout.',
  );
  const stat = await fsPromises.stat(path);
  if (!stat.isFile() || stat.size === 0 || stat.size > 25 * 1024 * 1024)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Screenshot must be a nonempty image under 25 MiB.', { retryable: false });
  const bytes = await fsPromises.readFile(path), name = basename(path), ext = extname(name).toLowerCase();
  const jpeg = (ext === '.jpg' || ext === '.jpeg') && bytes[0] === 0xff && bytes[1] === 0xd8;
  const png = ext === '.png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (!jpeg && !png) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Screenshot image extension/signature mismatch.', { retryable: false });
  return { bytes, name, relativePath: rel, sha256: createHash('sha256').update(bytes).digest('hex'), md5: createHash('md5').update(bytes).digest('hex') };
}

async function assetVideoFile(repoRoot: string, inputPath: string, controllerHome?: string) {
  const { path, relativePath: rel } = await resolveAuthorizedCheckoutFile(
    repoRoot,
    inputPath,
    controllerHome,
    'Video must be inside the authorized checkout.',
  );
  const stat = await fsPromises.stat(path);
  if (!stat.isFile() || stat.size === 0 || stat.size > 524_288_000)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Video must be a nonempty file up to 500 MiB (524288000 bytes).', {retryable:false});
  const name = basename(path);
  if (!['.mp4','.m4v','.mov'].includes(extname(name).toLowerCase()))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Video file must be .mp4, .m4v, or .mov.', {retryable:false});
  const handle = await fsPromises.open(path,'r');
  const prefix = Buffer.alloc(12);
  try { await handle.read(prefix,0,12,0); } finally { await handle.close(); }
  if (prefix.toString('ascii',4,8) !== 'ftyp')
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Video file signature does not match MP4/QuickTime.', {retryable:false});
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path,{highWaterMark:1024*1024})) hash.update(chunk as Buffer);
  const after = await fsPromises.stat(path);
  if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Video file changed during SHA-256 verification.', {retryable:false});
  return {path,relativePath:rel,name,size:stat.size,sha256:hash.digest('hex')};
}

async function uploadAppleSignedParts(parts: NonNullable<NonNullable<AscScreenshotResource['attributes']>['uploadOperations']>, source: Buffer | {path:string;size:number}): Promise<void> {
  const size = Buffer.isBuffer(source) ? source.length : source.size;
  const ordered = [...parts].sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  for (const part of ordered) {
    if (!Number.isSafeInteger(part.offset) || !Number.isSafeInteger(part.length) || part.length <= 0 ||
        part.offset !== cursor || part.length + cursor > size || part.method !== 'PUT')
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Invalid or non-contiguous Apple upload range.', { retryable: false });
    const url = new URL(part.url);
    if (url.protocol !== 'https:' || !(url.hostname === 'apple.com' || url.hostname.endsWith('.apple.com')) ||
        url.username || url.password)
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Unexpected Apple upload host.', { retryable: false });
    for (const h of part.requestHeaders ?? [])
      if (!/^(content-type|content-length|content-md5|x-amz-[a-z0-9-]+|x-apple-[a-z0-9-]+)$/i.test(h.name) ||
          (h.name.toLowerCase() === 'content-length' && h.value !== String(part.length)))
        throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Unexpected Apple upload header.', { retryable: false });
    cursor += part.length;
  }
  if (!ordered.length || cursor !== size)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple upload operations do not cover the file.', { retryable: false });
  for (const part of ordered) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Buffer.isBuffer(source) ? DEFAULT_TIMEOUT_MS : 180_000);
    const stream = Buffer.isBuffer(source) ? undefined : createReadStream(source.path,{
      start:part.offset,end:part.offset+part.length-1,highWaterMark:1024*1024,
    });
    try {
      const headers = new Headers();
      for (const h of part.requestHeaders ?? []) headers.set(h.name,h.value);
      // Node's Fetch requires duplex=half for a streaming body. The exact Content-Length
      // prevents implicit chunked transfer to Apple's signed PUT endpoint.
      if (stream) headers.set('content-length',String(part.length));
      const body = Buffer.isBuffer(source)
        ? new Uint8Array(source.subarray(part.offset,part.offset+part.length))
        : (Readable.toWeb(stream!) as unknown as BodyInit);
      const request: RequestInit & {duplex?:'half'} = {method:'PUT',headers,body,redirect:'manual',
        signal:controller.signal,...(stream?{duplex:'half' as const}:{})};
      const response = await fetch(part.url, request);
      if (!response.ok) throw new Error('UPLOAD_HTTP_ERROR');
    } catch {
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Screenshot part outcome is unknown. Reconcile reservation before retry.', {
        retryable: false, details: { offset: part.offset, length: part.length } });
    } finally { clearTimeout(timer); stream?.destroy(); }
  }
}
async function waitForScreenshotProcessing(config: AppStoreConnectPluginConfig, screenshotId: string, md5: string):
  Promise<{ resource: AscScreenshotResource; complete: boolean }> {
  // Apple commits asynchronously: UPLOAD_COMPLETE means accepted, not processed.
  // Bounded polling never repeats a reservation or an uncertain upload/commit.
  const deadline = Date.now() + 45_000;
  for (;;) {
    const response = await apiRequest<AscScreenshotResponse>(config, {
      path: '/v1/appScreenshots/' + encodeURIComponent(screenshotId),
      timeoutMs: 15_000,
    });
    const resource = response.data;
    if (!resource || resource.id !== screenshotId)
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple screenshot identity readback failed; inspect before retry.', {
        retryable: false, details: { screenshotId } });
    const checksum = resource.attributes?.sourceFileChecksum?.toLowerCase();
    if (checksum && checksum !== md5)
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple screenshot checksum mismatch; inspect before retry.', {
        retryable: false, details: { screenshotId } });
    const state = resource.attributes?.assetDeliveryState?.state;
    if (state === 'FAILED')
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple screenshot processing failed; inspect before retry.', {
        retryable: false, details: { screenshotId, processingErrorCount: resource.attributes?.assetDeliveryState?.errors?.length ?? 0 } });
    if (state === 'COMPLETE') {
      if (checksum !== md5)
        throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple screenshot completed without a confirmed checksum; inspect before retry.', {
          retryable: false, details: { screenshotId } });
      return { resource, complete: true };
    }
    if (Date.now() >= deadline) {
      if (state !== 'UPLOAD_COMPLETE')
        throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple screenshot commit state is unresolved; inspect before retry.', {
          retryable: false, details: { screenshotId, state: state ?? null } });
      return { resource, complete: false };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2_500, deadline - Date.now())));
  }
}
async function uploadOfficialScreenshot(config: AppStoreConnectPluginConfig, args: Record<string, unknown>, repoRoot: string, controllerHome?: string): Promise<Record<string, unknown>> {
  const file = await screenshotFile(repoRoot, requiredArg(args, 'file_path'), controllerHome);
  if (args.expected_sha256 && (stringValue(args.expected_sha256)?.toLowerCase() !== file.sha256))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Screenshot SHA-256 differs from expected.', { retryable: false });
  const display = screenshotType(args), loc = await verifyScreenshotOwner(config, args);
  const existingSet = await findScreenshotSet(config, loc, display, false);
  const existing = existingSet ? await listScreenshots(config, existingSet) : [];
  const sameName = existing.filter((r) => r.attributes?.fileName === file.name);
  if (sameName.length > 1)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Multiple screenshots share the source filename; inspect before retry.', {
      retryable: false, details: { screenshotIds: sameName.map((r) => r.id) } });
  const complete = sameName.find((r) => r.attributes?.sourceFileChecksum?.toLowerCase() === file.md5 &&
    r.attributes?.assetDeliveryState?.state === 'COMPLETE');
  if (complete) return { applied: false, alreadyPresent: true, processingComplete: true, setId: existingSet, screenshot: safeScreenshot(complete) };
  const committed = sameName.find((r) => r.attributes?.sourceFileChecksum?.toLowerCase() === file.md5 &&
    r.attributes?.assetDeliveryState?.state === 'UPLOAD_COMPLETE');
  if (committed) {
    const processed = await waitForScreenshotProcessing(config, committed.id, file.md5);
    return { applied: false, alreadyPresent: true, processingComplete: processed.complete, setId: existingSet,
      screenshot: safeScreenshot(processed.resource) };
  }
  if (sameName.length) throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Same filename has different, failed or uncommitted contents; inspect before retry.', {
    retryable: false, details: { screenshotIds: sameName.map((r) => r.id), states: sameName.map((r) => r.attributes?.assetDeliveryState?.state) } });
  if (existing.length >= 10) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Device set has ten screenshots already.', { retryable: false });
  if (args.dry_run === true) return { dryRun: true, appId: args.app_id, versionId: args.version_id, locale: args.locale,
    displayType: display, setId: existingSet ?? null, wouldCreateSet: !existingSet,
    file: { relativePath: file.relativePath, name: file.name, size: file.bytes.length, sha256: file.sha256 } };
  const setId = existingSet ?? await findScreenshotSet(config, loc, display, true);
  if (!setId) throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Could not resolve screenshot set.', { retryable: false });
  const reservation = await apiRequest<AscScreenshotResponse>(config, { path: '/v1/appScreenshots', method: 'POST',
    body: { data: { type: 'appScreenshots', attributes: { fileName: file.name, fileSize: file.bytes.length },
      relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: setId } } } } } });
  const r = reservation.data;
  if (!r?.id || !r.attributes?.uploadOperations)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple reservation is incomplete; reconcile before retry.', { retryable: false });
  await uploadAppleSignedParts(r.attributes.uploadOperations, file.bytes);
  await apiRequest<AscScreenshotResponse>(config, { path: '/v1/appScreenshots/' + encodeURIComponent(r.id),
    method: 'PATCH', body: { data: { type: 'appScreenshots', id: r.id,
      attributes: { uploaded: true, sourceFileChecksum: file.md5 } } } });
  const processed = await waitForScreenshotProcessing(config, r.id, file.md5);
  return { applied: true, setId, sha256: file.sha256, processingComplete: processed.complete,
    screenshot: safeScreenshot(processed.resource),
    ...(processed.complete ? {} : { note: 'Apple accepted the upload but processing remains pending. Read the exact screenshot set before further action.' }) };
}



type AscAssetLibraryMediaResource = {
  type?: string;
  id: string;
  attributes?: {
    state?: string;
    stateDetails?: unknown;
    referenceName?: string;
    fileName?: string;
    fileSize?: number;
    specId?: string | null;
    uploadOperations?: NonNullable<AscScreenshotResource['attributes']>['uploadOperations'];
  };
};
async function uploadAppAssetLibraryMedia(config: AppStoreConnectPluginConfig, args: Record<string, unknown>, repoRoot: string,
  mediaKind: 'image' | 'video', controllerHome?: string): Promise<Record<string, unknown>> {
  const file = mediaKind === 'image' ? await screenshotFile(repoRoot, requiredArg(args, 'file_path'), controllerHome)
    : await assetVideoFile(repoRoot, requiredArg(args, 'file_path'), controllerHome);
  const fileSize = 'bytes' in file ? file.bytes.length : file.size;
  const resourceType = mediaKind === 'image' ? 'appAssetLibraryImages' : 'appAssetLibraryVideos';
  const libraryCollection = mediaKind === 'image' ? 'images' : 'videos';
  const expectedHash = requiredArg(args, 'expected_sha256').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || expectedHash !== file.sha256)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Asset SHA-256 differs from the approved value.', { retryable:false });
  const category = requiredArg(args, 'category');
  if (!['APP_SCREENSHOTS_AND_PREVIEWS', 'CREATIVE_ASSETS'].includes(category))
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid Apple Asset Library category.', { retryable:false });
  const referenceName = requiredArg(args, 'reference_name');
  const id = appId(args, config);
  const library = await apiRequest<{data:{id?:string;type?:string}}>(config, {
    path: '/v1/apps/' + encodeURIComponent(id) + '/assetLibrary',
  });
  const libraryId = library.data?.id;
  if (!libraryId || library.data.type !== 'appAssetLibraries')
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple did not confirm the selected app asset library.', { retryable:false });
  // Apple's referenceName filter avoids silently reserving duplicate media on a repeated request.
  const existing = await apiRequest<{data:AscAssetLibraryMediaResource[];links?:{next?:string|null}}>(config, {
    path: '/v1/appAssetLibraries/' + encodeURIComponent(libraryId) + '/' + libraryCollection,
    query: { 'filter[referenceName]': referenceName, limit: 200 },
  });
  if (!Array.isArray(existing.data) || existing.links?.next)
    throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Asset library inventory is incomplete; inspect before reserving.', { retryable:false });
  const duplicates = existing.data.filter(item => item.attributes?.referenceName === referenceName);
  if (duplicates.length)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Reference name already belongs to an Apple asset; inspect its state before retry.', {
      retryable:false, details:{existingAssetIds:duplicates.map(v=>v.id), states:duplicates.map(v=>v.attributes?.state)},
    });
  const attributes: Record<string,unknown> = {fileName:file.name,fileSize,category,referenceName};
  if (mediaKind === 'video' && args.preview_frame_time_code !== undefined) {
    const timecode = requiredArg(args,'preview_frame_time_code');
    if (!/^(?:[0-1]?[0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]:[0-9]{2}$/.test(timecode))
      throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Invalid video preview frame timecode (HH:MM:SS:FF).', {retryable:false});
    attributes.previewFrameTimeCode = timecode;
  }
  const body = {data: {type:resourceType,attributes,
    relationships:{assetLibrary:{data:{type:'appAssetLibraries',id:libraryId}}}}};
  if (args.dry_run === true) return {dryRun:true,appId:id,libraryId,referenceName,
    file:{relativePath:file.relativePath,name:file.name,size:fileSize,sha256:file.sha256},
    request:{method:'POST',path:'/v1/'+resourceType,body},
    note:'No reservation, upload, commit or placement was executed.'};
  let snapshotRoot: string | undefined;
  try {
    let content: Buffer | { path: string; size: number };
    if ('bytes' in file) {
      content = file.bytes;
    } else {
      snapshotRoot = await fsPromises.mkdtemp(join(tmpdir(), 'forge-asc-video-'));
      const snapshotPath = join(snapshotRoot, 'video');
      // Bound copying even if the source grows, then verify the exact bytes we will send.
      await pipeline(
        createReadStream(file.path, { end: file.size }),
        createWriteStream(snapshotPath, { flags: 'wx', mode: 0o600 }),
      );
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(snapshotPath)) hash.update(chunk as Buffer);
      if ((await fsPromises.stat(snapshotPath)).size !== file.size || hash.digest('hex') !== expectedHash) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Video file changed before upload.', { retryable: false });
      }
      content = { path: snapshotPath, size: file.size };
    }
    const reservation = await apiRequest<{data:AscAssetLibraryMediaResource}>(config, {
      path:'/v1/'+resourceType,method:'POST',body,
    });
    const assetId = reservation.data?.id;
    const parts = reservation.data?.attributes?.uploadOperations;
    if (!assetId || reservation.data.type !== resourceType || !Array.isArray(parts))
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple asset reservation is incomplete; inspect before retry.', {
        retryable:false,details:{assetId:assetId??null},
      });
    try {
      await uploadAppleSignedParts(parts,content);
      // New Asset Library media commits only uploaded=true, never legacy sourceFileChecksum.
      await apiRequest(config,{path:'/v1/'+resourceType+'/'+encodeURIComponent(assetId),method:'PATCH',
        body:{data:{type:resourceType,id:assetId,attributes:{uploaded:true}}}});
    } catch {
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Asset upload or commit outcome is uncertain; inspect this asset before retry.', {
        retryable:false, details:{assetId},
      });
    }
    const readback = await apiRequest<{data:AscAssetLibraryMediaResource}>(config,{
      path:'/v1/'+resourceType+'/'+encodeURIComponent(assetId),
    });
    if (readback.data?.id !== assetId)
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR','Apple asset identity readback failed; inspect before retry.',{
        retryable:false, details:{assetId},
      });
    const state = readback.data.attributes?.state ?? null;
    if (state === 'FAILED')
      throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR','Apple asset processing failed; inspect stateDetails.',{
        retryable:false, details:{assetId,state},
      });
    return {applied:true,mediaKind,assetId,libraryId,sha256:file.sha256,referenceName,state,
      specId:readback.data.attributes?.specId??null,
      readyToPlace:state==='PREPARE_FOR_SUBMISSION'||state==='APPROVED',
      note:'This creates a reusable library asset only. Placements and App Review remain separate actions.'};
  } finally {
    // Cleanup failure must not replace a remote write receipt.
    if (snapshotRoot) await fsPromises.rm(snapshotRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

function appId(args: Record<string, unknown>, config: AppStoreConnectPluginConfig): string {
  const value = stringValue(args.app_id) ?? config.defaultAppId;
  if (!value) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'app_id is required when no default_app_id is configured.', { retryable: false });
  return value;
}

function limit(value: unknown, fallback = 25): number {
  const normalized = positiveInteger(value) ?? fallback;
  return Math.min(Math.max(normalized, 1), 200);
}

function requiredArg(args: Record<string, unknown>, name: string): string {
  const value = stringValue(args[name]);
  if (!value) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${name} is required.`, { retryable: false });
  return value;
}

function mockBuild(id: string) {
  return {
    type: 'builds',
    id: stableMockId('build', { id }),
    attributes: {
      version: '42',
      uploadedDate: now(),
      processingState: 'VALID',
      expired: false,
      usesNonExemptEncryption: false,
      minOsVersion: '17.0',
    },
  };
}

function mockResponse(actionId: string, args: Record<string, unknown>, config: AppStoreConnectPluginConfig): Record<string, unknown> {
  if (actionId === 'list_app_territory_availabilities')
    return { data: [], meta: { provider: 'mock', appId: requiredArg(args, 'app_id') } };
  const id = stringValue(args.app_id) ?? config.defaultAppId ?? stableMockId('app', args);
  const additionalRead = additionalAscReads.find(spec => spec.id === actionId);
  if (actionId === 'upload_asset_library_image' || actionId === 'upload_asset_library_video')
    throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', 'Mock provider cannot upload or commit media bytes; use live provider dry_run for preflight.', {retryable:false});
  if (actionId === 'summarize_analytics_instance')
    return {instanceId:requiredArg(args,'instance_id'),complete:true,segmentCount:0,groups:[],provider:'mock'};
  if (actionId === 'check_release_readiness')
    return { preflightOnly: true, appleSubmissionAcceptanceVerified: false, result: 'candidate_unverified', blockers: [], evidence: {versionId: requiredArg(args, 'version_id')}, notVerified: ['Mock provider has no real Apple submission evidence'], provider:'mock' };
  if (['read_analytics_segment_data','summarize_analytics_segment','read_sales_report','read_finance_report'].includes(actionId))
    return { columns:['Date','Units'], rows:[['2026-11-01','2']], totalRows:1, truncated:false, format:'tsv', provider:'mock' };
  if (additionalRead) return { data: [], meta: { provider: 'mock', resource: additionalAscReadRequest(additionalRead, args, config).path } };
  const additionalWrite = additionalAscWriteRequest(actionId, args, config);
  if (additionalWrite) return { dryRun: args.dry_run === true, request: additionalWrite, provider: 'mock', applied: args.dry_run !== true };
  if (actionId === 'auth_status') {
    return {
      ready: true,
      provider: 'mock',
      warnings: ['Mock provider enabled.'],
      userFacingStatus: 'ready',
      readinessMode: 'mock_provider_ready',
    };
  }
  if (actionId === 'list_app_screenshot_sets') return { data: [{ id: stableMockId('screenshot_set', args), displayType: stringValue(args.display_type) ?? 'APP_IPHONE_61' }], provider: 'mock' };
  if (actionId === 'list_app_screenshots') return { setId: stableMockId('screenshot_set', args), data: [], provider: 'mock' };
  if (actionId === 'upload_app_screenshot' || actionId === 'reorder_app_screenshots')
    throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', 'Mock mode cannot perform screenshot uploads or reordering.', { retryable: false });
  if (actionId === 'delete_app_screenshot')
    throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', 'Mock mode cannot perform screenshot deletion.', { retryable: false });
  if (actionId === 'list_apps') return { data: [{ type: 'apps', id, attributes: { name: 'Mock App', bundleId: stringValue(args.bundle_id) ?? 'com.example.app', sku: 'MOCK' } }], meta: { provider: 'mock' } };
  if (actionId === 'list_app_store_versions') return { data: [{ type: 'appStoreVersions', id: stableMockId('version', { id }), attributes: { versionString: '1.0.0', appStoreState: 'PREPARE_FOR_SUBMISSION', platform: 'IOS' } }] };
  if (actionId === 'list_app_store_version_localizations') {
    return {
      data: [{
        type: 'appStoreVersionLocalizations',
        id: stableMockId('vloc', { version: args.version_id }),
        attributes: { locale: config.defaultLocale, description: 'Mock description', keywords: 'mock,app', whatsNew: 'Bug fixes' },
      }],
    };
  }
  if (actionId === 'get_app_info' || actionId === 'list_app_infos') {
    return {
      data: [{ type: 'appInfos', id: stableMockId('info', { id }) }],
      included: [{ type: 'appInfoLocalizations', id: stableMockId('loc', { id }), attributes: { locale: config.defaultLocale, name: 'Mock App' } }],
    };
  }
  if (actionId === 'list_builds' || actionId === 'list_testflight_builds') {
    return {
      data: [mockBuild(id)],
      meta: {
        provider: 'mock',
        testFlightFields: ['processingState', 'usesNonExemptEncryption', 'expired', 'uploadedDate'],
      },
    };
  }
  if (actionId === 'get_build_detail') {
    const buildId = stringValue(args.build_id) ?? stableMockId('build', args);
    return { data: { ...mockBuild(id), id: buildId } };
  }
  if (actionId === 'list_beta_groups') return { data: [{ type: 'betaGroups', id: stableMockId('beta', { id }), attributes: { name: 'Internal Testers', isInternalGroup: true } }] };
  if (actionId === 'list_beta_testers') {
    return {
      data: [{
        type: 'betaTesters',
        id: stableMockId('tester', { id }),
        attributes: { firstName: 'Mock', lastName: 'Tester', email: 'tester@example.com', state: 'ACCEPTED' },
      }],
    };
  }
  if (actionId === 'list_bundle_ids') return { data: [{ type: 'bundleIds', id: stableMockId('bundle_id', args), attributes: { identifier: stringValue(args.identifier) ?? 'com.example.app', name: stringValue(args.name) ?? 'Mock Bundle ID', platform: 'IOS' } }] };
  if (actionId === 'list_bundle_id_capabilities') return { data: [{ type: 'bundleIdCapabilities', id: stableMockId('bundle_capability', args), attributes: { capabilityType: 'ICLOUD', settings: [] } }] };
  if (actionId === 'list_certificates') return { data: [{ type: 'certificates', id: stableMockId('certificate', args), attributes: { certificateType: stringValue(args.certificate_type) ?? 'DEVELOPMENT', displayName: 'Mock Certificate' } }] };
  if (actionId === 'list_devices') return { data: [{ type: 'devices', id: stableMockId('device', args), attributes: { udid: stringValue(args.udid) ?? 'MOCK-UDID', name: 'Mock iPhone', platform: 'IOS', status: 'ENABLED' } }] };
  if (actionId === 'list_profiles') return { data: [{ type: 'profiles', id: stableMockId('profile', args), attributes: { name: stringValue(args.name) ?? 'Mock Profile', profileType: stringValue(args.profile_type) ?? 'IOS_APP_DEVELOPMENT', profileState: 'ACTIVE' } }] };
  if (actionId === 'list_xcode_cloud_products') return { data: [{ type: 'ciProducts', id: stableMockId('ci_product', { id }), attributes: { name: 'Mock Xcode Cloud Product', productType: 'APP' } }] };
  if (actionId === 'list_xcode_cloud_workflows') return { data: [{ type: 'ciWorkflows', id: stableMockId('ci_workflow', { product: args.product_id }), attributes: { name: 'CI', isEnabled: true, clean: false } }] };
  if (actionId === 'get_xcode_cloud_workflow') return { data: { type: 'ciWorkflows', id: requiredArg(args, 'workflow_id'), attributes: { name: 'CI', isEnabled: true, branchStartCondition: {} } } };
  if (actionId === 'preview_xcode_cloud_workflow_update' || (actionId === 'update_xcode_cloud_workflow' && args.dry_run === true)) {
    const body = xcodeCloudWorkflowPatch(args);
    return { dryRun: true, request: { method: 'PATCH', path: `/v1/ciWorkflows/${requiredArg(args, 'workflow_id')}`, body }, provider: 'mock' };
  }
  if (actionId === 'update_xcode_cloud_workflow') return { dryRun: false, provider: 'mock', data: xcodeCloudWorkflowPatch(args).data, applied: true };
  if (actionId === 'list_review_submissions') {
    return {
      data: [{
        type: 'reviewSubmissions',
        id: stableMockId('review', { id }),
        attributes: { state: 'READY_FOR_REVIEW', platform: 'IOS', submittedDate: null },
      }],
    };
  }
  if (actionId === 'preview_app_info_localization_update' || (actionId === 'update_app_info_localization' && args.dry_run === true)) {
    return { dryRun: true, request: { method: 'PATCH', path: `/v1/appInfoLocalizations/${stringValue(args.localization_id) ?? ''}`, body: localizationPatch(args) }, provider: 'mock' };
  }
  if (actionId === 'update_app_info_localization') {
    return { dryRun: false, provider: 'mock', data: localizationPatch(args).data, applied: true };
  }
  if (actionId === 'preview_app_store_version_metadata_update' || (actionId === 'update_app_store_version_metadata' && args.dry_run === true)) {
    return { dryRun: true, request: { method: 'PATCH', path: `/v1/appStoreVersionLocalizations/${stringValue(args.localization_id) ?? ''}`, body: versionLocalizationPatch(args) }, provider: 'mock' };
  }
  if (actionId === 'update_app_store_version_metadata') {
    return { dryRun: false, provider: 'mock', data: versionLocalizationPatch(args).data, applied: true };
  }
  if (actionId === 'create_app_store_version') {
    const body = buildCreateAppStoreVersionBody(id, args);
    if (args.dry_run === true) return { dryRun: true, request: { method: 'POST', path: '/v1/appStoreVersions', body }, provider: 'mock' };
    return { dryRun: false, provider: 'mock', data: { ...body.data, id: stableMockId('version', body) }, applied: true };
  }
  if (actionId === 'assign_build_to_beta_group') {
    const buildId = requiredArg(args, 'build_id');
    const betaGroupId = requiredArg(args, 'beta_group_id');
    const body = { data: [{ type: 'builds', id: buildId }] };
    if (args.dry_run === true) {
      return { dryRun: true, request: { method: 'POST', path: `/v1/betaGroups/${betaGroupId}/relationships/builds`, body }, provider: 'mock' };
    }
    return { dryRun: false, provider: 'mock', assigned: true, buildId, betaGroupId };
  }
  if (actionId === 'submit_beta_app_review') {
    const buildId = requiredArg(args, 'build_id');
    const body = { data: { type: 'betaAppReviewSubmissions', relationships: { build: { data: { type: 'builds', id: buildId } } } } };
    if (args.dry_run === true) return { dryRun: true, request: { method: 'POST', path: '/v1/betaAppReviewSubmissions', body }, provider: 'mock' };
    return { dryRun: false, provider: 'mock', data: { type: 'betaAppReviewSubmissions', id: stableMockId('beta_review', { buildId }), attributes: { betaReviewState: 'WAITING_FOR_REVIEW' } }, applied: true };
  }
  if (actionId === 'create_review_submission') {
    const body = {
      data: {
        type: 'reviewSubmissions',
        attributes: { platform: stringValue(args.platform) ?? 'IOS' },
        relationships: { app: { data: { type: 'apps', id } } },
      },
    };
    if (args.dry_run === true) return { dryRun: true, request: { method: 'POST', path: '/v1/reviewSubmissions', body }, provider: 'mock' };
    return { dryRun: false, provider: 'mock', data: { ...body.data, id: stableMockId('review', body) }, applied: true };
  }
  if (actionId === 'submit_for_review') {
    const reviewSubmissionId = requiredArg(args, 'review_submission_id');
    const body = { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: reviewSubmissionId } } } } };
    if (args.dry_run === true) {
      return {
        dryRun: true,
        request: { method: 'PATCH', path: `/v1/reviewSubmissions/${reviewSubmissionId}`, body: { data: { type: 'reviewSubmissions', id: reviewSubmissionId, attributes: { submitted: true } } } },
        provider: 'mock',
        note: 'Production submit is gated; dry_run never calls Apple.',
      };
    }
    return {
      dryRun: false,
      provider: 'mock',
      data: { type: 'reviewSubmissions', id: reviewSubmissionId, attributes: { state: 'WAITING_FOR_REVIEW', submittedDate: now() } },
      applied: true,
      related: body,
    };
  }
  throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `app_store_connect/${actionId} is not supported.`, { retryable: false });
}

function buildAppStoreConnectManifestInternal(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
  context?: AssistantPluginBuildContext,
  discoveryOnly = false,
): AssistantPluginManifest {
  const effectiveRepoRoot = repoRoot ?? context?.repoRoot ?? process.cwd();
  const config = loadConfig(effectiveRepoRoot, context?.controllerHome, context?.repoId);
  const checkedAt = now();
  const base = {
    schemaVersion: 1 as const,
    manifestVersion: 1 as const,
    revision: Math.max(1, previousRevision || 1),
    pluginId: APP_STORE_CONNECT_PLUGIN_ID,
    provider: 'apple',
    displayName: 'App Store Connect API Plugin',
    pluginVersion: '1.15.0',
    authority: { strategy: 'derived' as const, duplicateStateAllowed: false as const, sourceOfTruth: ['controller-global:system/plugins/config/app-store-connect.json', 'legacy-import-only:system/plugins/profiles|repositories/<repoId>/plugins/config|.forge/plugins|.repo-harness/plugins', 'env:FORGE_ASC_*'] },
    enabled: config.enabled,
    capabilities: capabilities(),
    actions: actions(),
    updatedAt: previousUpdatedAt ?? checkedAt,
  };
  if (discoveryOnly) {
    const enabled = config.enabled;
    const warning = enabled
      ? 'Discovery-only App Store Connect manifest; live Apple API credential readiness is verified on demand.'
      : 'App Store Connect plugin is disabled.';
    return {
      ...base,
      lifecycle: { state: enabled ? 'enabled' : 'disabled', reason: warning },
      health: {
        state: enabled ? 'degraded' : 'disabled',
        checkedAt,
        ready: false,
        probed: false,
        errors: [],
        warnings: [warning],
        details: {
          provider: config.provider,
          discoveryOnly: true,
          readinessDeferred: true,
          userFacingStatus: enabled ? 'unprobed' : 'disabled',
        },
      },
      permissions: permissions(false),
    };
  }
  const auth = resolveAuth(config);
  const state = pluginState(config, auth);
  return {
    ...base,
    lifecycle: { state: state.lifecycleState, reason: !config.enabled ? 'App Store Connect plugin is disabled.' : auth.ready ? 'App Store Connect API credentials are ready.' : auth.errors[0] ?? auth.warnings[0] },
    health: state.health,
    permissions: permissions(config.enabled && auth.ready),
  };
}

export function buildAppStoreConnectDiscoveryManifest(previousRevision = 0, previousUpdatedAt?: string, repoRoot?: string, context?: AssistantPluginBuildContext): AssistantPluginManifest {
  return buildAppStoreConnectManifestInternal(previousRevision, previousUpdatedAt, repoRoot, context, true);
}

export function buildAppStoreConnectPluginManifest(previousRevision = 0, previousUpdatedAt?: string, repoRoot?: string, context?: AssistantPluginBuildContext): AssistantPluginManifest {
  return buildAppStoreConnectManifestInternal(previousRevision, previousUpdatedAt, repoRoot, context, false);
}

const ASC_HIGH_LEVEL_WORKFLOW_ACTION_IDS = new Set([
  'monitor_review_and_feedback',
  'audit_metadata_and_aso',
  'summarize_asc_analytics',
  'execute_production_release_workflow',
]);

const ASC_PRODUCTION_WORKFLOW_ALLOWLIST: Record<AscProductionWorkflowKind, readonly string[]> = {
  submit_for_review: ['create_review_submission', 'submit_for_review', 'cancel_review_submission'],
  release_phased_update: [
    'create_app_store_version_phased_release',
    'update_app_store_version_phased_release',
    'release_app_store_version',
  ],
  distribute_testflight: ['assign_build_to_beta_group', 'submit_beta_app_review'],
};

function isAscProductionWorkflowKind(value: unknown): value is AscProductionWorkflowKind {
  return value === 'submit_for_review' || value === 'release_phased_update' || value === 'distribute_testflight';
}

function asPlainObject(value: unknown, fieldName: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${fieldName} must be an object.`, {
      retryable: false,
    });
  }
  return value as Record<string, unknown>;
}

function toTypedAscWorkflowError(error: unknown): never {
  if (error instanceof AscWorkflowError) {
    throw new AssistantPluginError(error.code, error.message, {
      retryable: error.retryable,
      effectOutcome: error.unknownEffect ? 'outcome_unknown' : 'failed',
    });
  }
  throw toAssistantPluginError(error, { code: 'PLUGIN_PROVIDER_ERROR', message: 'App Store Connect workflow failed.', retryable: false });
}

async function executeHighLevelAscWorkflow(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  const executeAtomic = (actionId: string, args: Record<string, unknown>) =>
    executeAppStoreConnectPluginAction({
      ...input,
      actionId,
      args,
    });

  try {
    if (input.actionId === 'monitor_review_and_feedback') {
      const lowRatingRaw = input.args.low_rating_threshold;
      let lowRatingThreshold: number | undefined;
      if (lowRatingRaw !== undefined) {
        if (typeof lowRatingRaw !== 'number' || !Number.isFinite(lowRatingRaw) || lowRatingRaw < 1 || lowRatingRaw > 5) {
          throw new AssistantPluginError(
            'PLUGIN_ACTION_ARGUMENT_INVALID',
            'low_rating_threshold must be a number between 1 and 5.',
            { retryable: false },
          );
        }
        lowRatingThreshold = lowRatingRaw;
      }
      return (await monitorAscReviewAndFeedback(executeAtomic, {
        reviewSubmissionId: requiredArg(input.args, 'review_submission_id'),
        appId: stringValue(input.args.app_id),
        lowRatingThreshold,
      })) as unknown as Record<string, unknown>;
    }

    if (input.actionId === 'audit_metadata_and_aso') {
      const versionLocalizationId = stringValue(input.args.version_localization_id);
      const appInfoLocalizationId = stringValue(input.args.app_info_localization_id);
      if ((versionLocalizationId && !appInfoLocalizationId) || (!versionLocalizationId && appInfoLocalizationId)) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'Provide both version_localization_id and app_info_localization_id for single-locale audit, or omit both to auto-audit all locales by app_id.',
          { retryable: false },
        );
      }
      return (await auditAscMetadataAndAso(executeAtomic, {
        appId: stringValue(input.args.app_id),
        versionId: stringValue(input.args.version_id),
        platform: stringValue(input.args.platform),
        versionLocalizationId,
        appInfoLocalizationId,
      })) as unknown as Record<string, unknown>;
    }

    if (input.actionId === 'summarize_asc_analytics') {
      const lowRatingRaw = input.args.low_rating_threshold;
      const lowRatingThreshold =
        typeof lowRatingRaw === 'number' && Number.isFinite(lowRatingRaw) && lowRatingRaw >= 1 && lowRatingRaw <= 5
          ? lowRatingRaw
          : undefined;
      return (await summarizeAscAnalytics(executeAtomic, {
        appId: stringValue(input.args.app_id),
        category: stringValue(input.args.category),
        reportRequestId: stringValue(input.args.report_request_id),
        reportId: stringValue(input.args.report_id),
        granularity: stringValue(input.args.granularity),
        processingDate: stringValue(input.args.processing_date),
        groupBy: stringValue(input.args.group_by),
        metric: stringValue(input.args.metric),
        maxGroups: typeof input.args.max_groups === 'number' ? input.args.max_groups : undefined,
        maxSegments: typeof input.args.max_segments === 'number' ? input.args.max_segments : undefined,
        vendorNumber: stringValue(input.args.vendor_number),
        reportDate: stringValue(input.args.report_date),
        frequency: stringValue(input.args.frequency),
        reportType: stringValue(input.args.report_type),
        reportSubType: stringValue(input.args.report_sub_type),
        version: stringValue(input.args.version),
        lowRatingThreshold,
      })) as unknown as Record<string, unknown>;
    }

    const kindRaw = input.args.kind;
    if (!isAscProductionWorkflowKind(kindRaw)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        'kind must be one of submit_for_review, release_phased_update, or distribute_testflight.',
        { retryable: false },
      );
    }
    const versionId = requiredArg(input.args, 'version_id');
    const atomicActionId = requiredArg(input.args, 'atomic_action_id');
    if (!ASC_PRODUCTION_WORKFLOW_ALLOWLIST[kindRaw].includes(atomicActionId)) {
      throw new AssistantPluginError(
        'PLUGIN_ACTION_ARGUMENT_INVALID',
        `atomic_action_id "${atomicActionId}" is not allowed for production workflow "${kindRaw}".`,
        { retryable: false },
      );
    }
    const atomicArgs = asPlainObject(input.args.atomic_args, 'atomic_args');
    const dryRun = typeof input.args.dry_run === 'boolean' ? input.args.dry_run : true;
    const confirmProduction = input.args.confirm_production === true;
    const confirmationPhrase = stringValue(input.args.confirmation_phrase);
    return (await executeAscProductionReleaseAction(executeAtomic, {
      kind: kindRaw,
      versionId,
      atomicActionId,
      atomicArgs,
      dryRun,
      confirmProduction,
      confirmationPhrase,
    })) as unknown as Record<string, unknown>;
  } catch (error) {
    return toTypedAscWorkflowError(error);
  }
}

export async function executeAppStoreConnectPluginAction(input: AssistantPluginActionExecutionInput): Promise<Record<string, unknown>> {
  const config = loadConfig(input.repoRoot, input.controllerHome, input.repoId);
  if (input.actionId === 'configure') {
    const args = input.args;
    const next = saveConfig(input.repoRoot, {
      enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
      provider: args.provider === 'app-store-connect-api' ? 'app-store-connect-api' : args.provider === 'mock' ? 'mock' : undefined,
      issuerId: args.clear_api_identity === true ? '' : stringValue(args.issuer_id),
      keyId: args.clear_api_identity === true ? '' : stringValue(args.key_id),
      privateKeyPath: args.clear_private_key_path === true ? '' : stringValue(args.private_key_path),
      teamId: args.clear_team_id === true ? '' : stringValue(args.team_id),
      defaultAppId: args.clear_default_app_id === true ? '' : stringValue(args.default_app_id),
      defaultLocale: stringValue(args.default_locale),
      defaultTimeoutMs: boundedTimeout(args.default_timeout_ms),
    }, input.controllerHome, input.repoId);
    return { config: next, auth: resolveAuth(next) };
  }

  if (ASC_HIGH_LEVEL_WORKFLOW_ACTION_IDS.has(input.actionId)) {
    if (config.provider !== 'mock') {
      const workflowAuth = resolveAuth(config);
      if (!config.enabled || !workflowAuth.ready) {
        throw new AssistantPluginError('PLUGIN_NOT_READY', 'App Store Connect plugin is not ready.', {
          retryable: false,
          details: { enabled: config.enabled, errors: workflowAuth.errors },
        });
      }
    }
    return executeHighLevelAscWorkflow(input);
  }

  if (config.provider === 'mock') return mockResponse(input.actionId, input.args, config);
  const auth = resolveAuth(config);
  if (input.actionId === 'auth_status') {
    const liveAuth = await resolveLiveAuthStatus(config);
    return {
      ready: config.enabled && liveAuth.ready,
      provider: liveAuth.provider,
      issuerId: liveAuth.issuerId ? 'configured' : undefined,
      keyId: liveAuth.keyId ? 'configured' : undefined,
      credentialSource: liveAuth.credentialSource,
      errors: liveAuth.errors,
      warnings: liveAuth.warnings,
      userFacingStatus: userFacingAscStatus(config, liveAuth),
    };
  }
  if (!config.enabled || !auth.ready) throw new AssistantPluginError('PLUGIN_NOT_READY', 'App Store Connect plugin is not ready.', { retryable: false, details: { enabled: config.enabled, errors: auth.errors } });

  if (input.actionId === 'upload_signed_archive') return uploadSignedArchive({ args: input.args, repoRoot: input.repoRoot, authorizedRoots: authorizedCheckoutRoots(input.repoRoot, input.controllerHome), teamId: config.teamId,
    read: (path, query) => apiRequest(config, { path, query }), auth: () => resolveAppStoreConnectXcodeAuthenticationReference(input.repoRoot, input.controllerHome, input.repoId) });

  if (input.actionId === 'check_release_readiness') return inspectAppStoreReleaseReadiness(config, input.args);
  if (input.actionId === 'list_app_territory_availabilities') return listAppTerritoryAvailabilities(config, input.args);
  if (input.actionId === 'upload_asset_library_image' || input.actionId === 'upload_asset_library_video')
    return uploadAppAssetLibraryMedia(config, input.args, input.repoRoot,
      input.actionId === 'upload_asset_library_image' ? 'image' : 'video', input.controllerHome);
  if (input.actionId === 'summarize_analytics_instance') return summarizeAppleAnalyticsInstance(config,input.args);
  if (['read_analytics_segment_data','summarize_analytics_segment','read_sales_report','read_finance_report'].includes(input.actionId))
    return downloadAppleReport(config, input.actionId, input.args);
  const additionalRead = additionalAscReads.find(spec => spec.id === input.actionId);
  if (additionalRead) {
    const result = await apiRequest<Record<string, unknown>>(config, additionalAscReadRequest(additionalRead, input.args, config));
    if (input.actionId === 'get_app_store_review_detail' && result.data && typeof result.data === 'object') {
      const data = result.data as { attributes?: Record<string, unknown> };
      if (data.attributes && Object.hasOwn(data.attributes, 'demoAccountPassword')) {
        return { ...result, data: { ...data, attributes: { ...data.attributes, demoAccountPassword: '[REDACTED]' } } };
      }
    }
    return result;
  }
  const additionalWrite = additionalAscWriteRequest(input.actionId, input.args, config);
  if (additionalWrite) {
    if (input.args.dry_run === true) return { dryRun: true, request: additionalWrite };
    return apiRequest(config, additionalWrite);
  }

  switch (input.actionId) {
    case 'list_apps':
      return apiRequest(config, { path: '/v1/apps', query: { 'filter[bundleId]': stringValue(input.args.bundle_id), 'filter[name]': stringValue(input.args.name), limit: limit(input.args.limit) } });
    case 'list_bundle_ids':
      return apiRequest(config, { path: '/v1/bundleIds', query: { 'filter[identifier]': stringValue(input.args.identifier), 'filter[name]': stringValue(input.args.name), limit: limit(input.args.limit) } });
    case 'list_bundle_id_capabilities':
      return apiRequest(config, { path: `/v1/bundleIds/${encodeURIComponent(requiredArg(input.args, 'bundle_id_resource_id'))}/bundleIdCapabilities`, query: { limit: limit(input.args.limit) } });
    case 'list_certificates':
      return apiRequest(config, { path: '/v1/certificates', query: { 'filter[certificateType]': stringValue(input.args.certificate_type), limit: limit(input.args.limit) } });
    case 'list_devices':
      return apiRequest(config, { path: '/v1/devices', query: { 'filter[udid]': stringValue(input.args.udid), limit: limit(input.args.limit) } });
    case 'list_profiles':
      return apiRequest(config, { path: '/v1/profiles', query: { 'filter[name]': stringValue(input.args.name), 'filter[profileType]': stringValue(input.args.profile_type), limit: limit(input.args.limit) } });
    case 'list_app_store_versions':
      return apiRequest(config, { path: `/v1/apps/${encodeURIComponent(appId(input.args, config))}/appStoreVersions`, query: { 'filter[platform]': stringValue(input.args.platform), 'filter[versionString]': stringValue(input.args.version_string), 'filter[appVersionState]': stringValue(input.args.app_version_state), limit: limit(input.args.limit) } });
    case 'list_app_store_version_localizations':
      return apiRequest(config, {
        path: `/v1/appStoreVersions/${encodeURIComponent(requiredArg(input.args, 'version_id'))}/appStoreVersionLocalizations`,
        query: { 'filter[locale]': stringValue(input.args.locale), limit: limit(input.args.limit) },
      });
    case 'list_app_screenshot_sets': {
      const locId = await verifyScreenshotOwner(config, input.args, { requireEditable: false });
      const sets = await listScreenshotSets(config, locId);
      return { data: sets.map((s) => ({ id: s.id, displayType: s.attributes?.screenshotDisplayType })) };
    }
    case 'list_app_screenshots': {
      const loc = await verifyScreenshotOwner(config, input.args, { requireEditable: false });
      const display = screenshotType(input.args);
      const setId = await findScreenshotSet(config, loc, display, false);
      return { setId: setId ?? null, data: setId ? (await listScreenshots(config, setId)).map(safeScreenshot) : [] };
    }
    case 'upload_app_screenshot':
      return uploadOfficialScreenshot(config, input.args, input.repoRoot, input.controllerHome);
    case 'reorder_app_screenshots': {
      const loc = await verifyScreenshotOwner(config, input.args);
      const setId = await findScreenshotSet(config, loc, screenshotType(input.args), false);
      if (!setId) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Cannot reorder a missing screenshot set.', { retryable: false });
      const original = await listScreenshots(config, setId);
      const next = input.args.screenshot_ids;
      if (!Array.isArray(next) || next.some((id) => typeof id !== 'string') ||
          next.length !== original.length || new Set(next).size !== original.length ||
          original.some((entry) => !next.includes(entry.id) || !entry.attributes?.sourceFileChecksum ||
            entry.attributes?.assetDeliveryState?.state !== 'COMPLETE'))
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Reorder requires exactly all committed IDs in the same screenshot set.', { retryable: false });
      if (next.every((id, i) => id === original[i].id))
        return { applied: false, alreadyOrdered: true, setId, screenshotIds: next };
      if (input.args.dry_run === true) return { dryRun: true, setId, screenshotIds: next };
      await apiRequest(config, { path: '/v1/appScreenshotSets/' + encodeURIComponent(setId) + '/relationships/appScreenshots',
        method: 'PATCH', body: { data: next.map((id) => ({ type: 'appScreenshots', id })) } });
      const checked = await listScreenshots(config, setId);
      if (!next.every((id, i) => id === checked[i]?.id))
        throw new AssistantPluginError('PLUGIN_PROVIDER_ERROR', 'Apple screenshot order does not match the requested order after write.', { retryable: false });
      return { applied: true, setId, screenshotIds: next };
    }
    case 'delete_app_screenshot': {
      const loc = await verifyScreenshotOwner(config, input.args);
      const setId = await findScreenshotSet(config, loc, screenshotType(input.args), false);
      if (!setId) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Cannot delete from a missing screenshot set.', { retryable: false });
      const screenshotId = requiredArg(input.args, 'screenshot_id');
      const existing = await listScreenshots(config, setId);
      if (!existing.some((entry) => entry.id === screenshotId))
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'Screenshot ID does not belong to the verified screenshot set.', { retryable: false });
      const request = { method: 'DELETE' as const, path: '/v1/appScreenshots/' + encodeURIComponent(screenshotId) };
      if (input.args.dry_run === true) return { dryRun: true, request, setId, screenshotId };
      await apiRequest(config, request);
      return { deleted: true, setId, screenshotId };
    }
    case 'get_app_info':
    case 'list_app_infos':
      return apiRequest(config, { path: `/v1/apps/${encodeURIComponent(appId(input.args, config))}/appInfos`, query: { include: 'appInfoLocalizations', limit: limit(input.args.limit) } });
    case 'list_builds':
    case 'list_testflight_builds':
      return apiRequest(config, {
        path: '/v1/builds',
        query: {
          'filter[app]': appId(input.args, config),
          limit: limit(input.args.limit),
          'fields[builds]': 'version,uploadedDate,expirationDate,expired,processingState,usesNonExemptEncryption,minOsVersion,iconAssetToken',
        },
      });
    case 'get_build_detail':
      return apiRequest(config, {
        path: `/v1/builds/${encodeURIComponent(requiredArg(input.args, 'build_id'))}`,
        query: {
          'fields[builds]': 'version,uploadedDate,expirationDate,expired,processingState,usesNonExemptEncryption,minOsVersion,iconAssetToken',
          include: 'buildBetaDetail,preReleaseVersion',
        },
      });
    case 'list_beta_groups':
      return apiRequest(config, { path: '/v1/betaGroups', query: { 'filter[app]': appId(input.args, config), limit: limit(input.args.limit) } });
    case 'list_beta_testers':
      return apiRequest(config, { path: '/v1/betaTesters', query: { 'filter[apps]': appId(input.args, config), limit: limit(input.args.limit) } });
    case 'list_review_submissions':
      return apiRequest(config, { path: '/v1/reviewSubmissions', query: { 'filter[app]': appId(input.args, config), limit: limit(input.args.limit) } });
    case 'list_xcode_cloud_products':
      return apiRequest(config, { path: '/v1/ciProducts', query: { 'filter[app]': stringValue(input.args.app_id), limit: limit(input.args.limit) } });
    case 'list_xcode_cloud_workflows':
      return apiRequest(config, { path: `/v1/ciProducts/${encodeURIComponent(requiredArg(input.args, 'product_id'))}/workflows`, query: { limit: limit(input.args.limit), 'fields[ciWorkflows]': 'name,description,branchStartCondition,tagStartCondition,pullRequestStartCondition,scheduledStartCondition,manualBranchStartCondition,manualTagStartCondition,manualPullRequestStartCondition,actions,isEnabled,isLockedForEditing,clean,containerFilePath,lastModifiedDate' } });
    case 'get_xcode_cloud_workflow':
      return apiRequest(config, { path: `/v1/ciWorkflows/${encodeURIComponent(requiredArg(input.args, 'workflow_id'))}`, query: { 'fields[ciWorkflows]': 'name,description,branchStartCondition,tagStartCondition,pullRequestStartCondition,scheduledStartCondition,manualBranchStartCondition,manualTagStartCondition,manualPullRequestStartCondition,actions,isEnabled,isLockedForEditing,clean,containerFilePath,lastModifiedDate,product,repository,xcodeVersion,macOsVersion', include: 'product,repository,xcodeVersion,macOsVersion' } });
    case 'preview_xcode_cloud_workflow_update': {
      const body = xcodeCloudWorkflowPatch(input.args);
      return { dryRun: true, request: { method: 'PATCH', path: `/v1/ciWorkflows/${requiredArg(input.args, 'workflow_id')}`, body } };
    }
    case 'update_xcode_cloud_workflow': {
      const workflowId = requiredArg(input.args, 'workflow_id');
      const body = xcodeCloudWorkflowPatch(input.args);
      if (input.args.dry_run === true) return { dryRun: true, request: { method: 'PATCH', path: `/v1/ciWorkflows/${workflowId}`, body } };
      return apiRequest(config, { path: `/v1/ciWorkflows/${encodeURIComponent(workflowId)}`, method: 'PATCH', body });
    }
    case 'preview_app_info_localization_update':
      return { dryRun: true, request: { method: 'PATCH', path: `/v1/appInfoLocalizations/${stringValue(input.args.localization_id) ?? ''}`, body: localizationPatch(input.args) } };
    case 'update_app_info_localization': {
      const body = localizationPatch(input.args);
      const localizationId = stringValue(input.args.localization_id) ?? '';
      if (input.args.dry_run === true) return { dryRun: true, request: { method: 'PATCH', path: `/v1/appInfoLocalizations/${localizationId}`, body } };
      return apiRequest(config, { path: `/v1/appInfoLocalizations/${encodeURIComponent(localizationId)}`, method: 'PATCH', body });
    }
    case 'preview_app_store_version_metadata_update':
      return { dryRun: true, request: { method: 'PATCH', path: `/v1/appStoreVersionLocalizations/${stringValue(input.args.localization_id) ?? ''}`, body: versionLocalizationPatch(input.args) } };
    case 'update_app_store_version_metadata': {
      const body = versionLocalizationPatch(input.args);
      const localizationId = stringValue(input.args.localization_id) ?? '';
      if (input.args.dry_run === true) return { dryRun: true, request: { method: 'PATCH', path: `/v1/appStoreVersionLocalizations/${localizationId}`, body } };
      return apiRequest(config, { path: `/v1/appStoreVersionLocalizations/${encodeURIComponent(localizationId)}`, method: 'PATCH', body });
    }
    case 'create_app_store_version': {
      const body = buildCreateAppStoreVersionBody(appId(input.args, config), input.args);
      if (input.args.dry_run === true) return { dryRun: true, request: { method: 'POST', path: '/v1/appStoreVersions', body } };
      return apiRequest(config, { path: '/v1/appStoreVersions', method: 'POST', body });
    }
    case 'assign_build_to_beta_group': {
      const buildId = requiredArg(input.args, 'build_id');
      const betaGroupId = requiredArg(input.args, 'beta_group_id');
      const body = { data: [{ type: 'builds', id: buildId }] };
      if (input.args.dry_run === true) {
        return { dryRun: true, request: { method: 'POST', path: `/v1/betaGroups/${betaGroupId}/relationships/builds`, body } };
      }
      return apiRequest(config, { path: `/v1/betaGroups/${encodeURIComponent(betaGroupId)}/relationships/builds`, method: 'POST', body });
    }
    case 'submit_beta_app_review': {
      const buildId = requiredArg(input.args, 'build_id');
      const body = {
        data: {
          type: 'betaAppReviewSubmissions',
          relationships: { build: { data: { type: 'builds', id: buildId } } },
        },
      };
      if (input.args.dry_run === true) return { dryRun: true, request: { method: 'POST', path: '/v1/betaAppReviewSubmissions', body } };
      return apiRequest(config, { path: '/v1/betaAppReviewSubmissions', method: 'POST', body });
    }
    case 'create_review_submission': {
      const body = {
        data: {
          type: 'reviewSubmissions',
          attributes: { platform: stringValue(input.args.platform) ?? 'IOS' },
          relationships: { app: { data: { type: 'apps', id: appId(input.args, config) } } },
        },
      };
      if (input.args.dry_run === true) return { dryRun: true, request: { method: 'POST', path: '/v1/reviewSubmissions', body } };
      return apiRequest(config, { path: '/v1/reviewSubmissions', method: 'POST', body });
    }
    case 'submit_for_review': {
      const reviewSubmissionId = requiredArg(input.args, 'review_submission_id');
      const body = {
        data: {
          type: 'reviewSubmissions',
          id: reviewSubmissionId,
          attributes: { submitted: true },
        },
      };
      if (input.args.dry_run === true) {
        return { dryRun: true, request: { method: 'PATCH', path: `/v1/reviewSubmissions/${reviewSubmissionId}`, body } };
      }
      return apiRequest(config, { path: `/v1/reviewSubmissions/${encodeURIComponent(reviewSubmissionId)}`, method: 'PATCH', body });
    }
    default:
      throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `app_store_connect/${input.actionId} is not supported.`, { retryable: false });
  }
}

export const appStoreConnectPluginAdapter = {
  pluginId: APP_STORE_CONNECT_PLUGIN_ID,
  scope: 'controller' as const,
  buildDiscoveryManifest: buildAppStoreConnectDiscoveryManifest,
  buildManifest: buildAppStoreConnectPluginManifest,
  executeAction: executeAppStoreConnectPluginAction,
};
