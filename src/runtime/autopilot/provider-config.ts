import { execFile, execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { CODEX_AUTOPILOT_ENDPOINT } from './codex-model-round';

const execFileAsync = promisify(execFile);

export type AutopilotProviderProtocol = 'chat_completions' | 'responses';

export interface AutopilotProviderProfile {
  endpoint: string;
  protocol: AutopilotProviderProtocol;
  model: string;
  credentialRef?: string;
  authOptional?: boolean;
  source: 'runtime-environment' | 'desktop-local-api' | 'authorized-policy';
}

export type AutopilotProviderBlocker =
  | 'profile_missing'
  | 'codex_transport_unsupported'
  | 'desktop_provider_unsupported'
  | 'desktop_profile_invalid'
  | 'endpoint_credential_missing';

type ProviderSelection = {
  profile?: AutopilotProviderProfile;
  blocker?: AutopilotProviderBlocker;
};

const ENDPOINT_KEYCHAIN_SERVICE = 'com.moretea.forge.desktop.api';
const MANAGED_KEYCHAIN_SERVICE = 'com.moretea.forge.desktop.credential';
const KEYCHAIN_CACHE_TTL_MS = 15_000;
const keychainApiKeyCache = new Map<string, { value: string | undefined; expiresAt: number }>();
const keychainApiKeyInFlight = new Map<string, Promise<string | undefined>>();

export function clearAutopilotProviderKeyCache(): void {
  keychainApiKeyCache.clear();
}

function profilePath(homeDir: string): string {
  return join(homeDir, 'Library', 'Application Support', 'com.moretea.forge.desktop', 'local-api.json');
}

export function isLocalOrPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local')) {
    return true;
  }
  const parts = h.split('.').map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function validatedEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    const allowHttp = url.protocol === 'http:' && isLocalOrPrivateHost(url.hostname);
    if ((url.protocol !== 'https:' && !allowHttp) || url.username || url.password || url.search || url.hash) {
      return undefined;
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

function localApiProfile(
  value: unknown,
): Pick<AutopilotProviderProfile, 'endpoint' | 'protocol' | 'model' | 'credentialRef' | 'authOptional'> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const profile = value as Record<string, unknown>;
  const endpoint = validatedEndpoint(profile.endpoint);
  const model = typeof profile.model === 'string' ? profile.model.trim() : '';
  const protocol =
    profile.apiProtocol === 'responses'
      ? 'responses'
      : profile.apiProtocol === 'openai'
        ? 'chat_completions'
        : undefined;
  if (!endpoint || !model || model.length > 120 || !protocol) return undefined;
  const credentialRef =
    typeof profile.credentialRef === 'string' && /^cred_[A-Za-z0-9_-]{1,96}$/.test(profile.credentialRef.trim())
      ? profile.credentialRef.trim()
      : undefined;
  const authOptional = profile.authOptional === true;
  return {
    endpoint,
    protocol,
    model,
    ...(credentialRef ? { credentialRef } : {}),
    ...(authOptional ? { authOptional } : {}),
  };
}

function selectedDesktopProfileId(parsed: Record<string, unknown>): string {
  const selected =
    typeof parsed.defaultProvider === 'string'
      ? parsed.defaultProvider.trim()
      : typeof parsed.provider === 'string'
        ? parsed.provider.trim()
        : '';
  return selected.startsWith('api:') ? selected.slice('api:'.length) : '';
}

function selectedSchemaV2ApiProfile(parsed: Record<string, unknown>): ProviderSelection {
  const profiles = Array.isArray(parsed.apiProfiles) ? parsed.apiProfiles : [];
  const selection = typeof parsed.defaultProvider === 'string' ? parsed.defaultProvider.trim() : 'api';
  if (selection === 'codex_chatgpt') {
    return {
      profile: {
        endpoint: CODEX_AUTOPILOT_ENDPOINT,
        protocol: 'responses',
        model: 'codex-chatgpt',
        authOptional: true,
        source: 'desktop-local-api',
      },
    };
  }
  if (selection !== 'api' && !/^api:[A-Za-z0-9._-]{1,64}$/.test(selection)) {
    return { blocker: 'desktop_provider_unsupported' };
  }
  const selectedId = selectedDesktopProfileId(parsed);
  const selected = selectedId
    ? profiles.find((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        return (entry as Record<string, unknown>).id === selectedId;
      })
    : profiles[0];
  const profile = localApiProfile(selected);
  if (!profile) return { blocker: 'desktop_profile_invalid' };
  return {
    profile: { ...profile, source: 'desktop-local-api' },
  };
}

function runtimeApiProfile(env: NodeJS.ProcessEnv): AutopilotProviderProfile | undefined {
  const endpoint = env.FORGE_AUTOPILOT_API_ENDPOINT;
  const model = env.FORGE_AUTOPILOT_API_MODEL;
  const protocol = env.FORGE_AUTOPILOT_API_PROTOCOL;
  if (endpoint === undefined && model === undefined && protocol === undefined) return undefined;
  const normalized = validatedEndpoint(endpoint);
  const normalizedModel = model?.trim();
  if (
    !normalized ||
    !normalizedModel ||
    normalizedModel.length > 120 ||
    (protocol !== 'chat_completions' && protocol !== 'responses')
  ) {
    throw new Error('AUTOPILOT_RUNTIME_API_PROFILE_INVALID');
  }
  return { endpoint: normalized, protocol, model: normalizedModel, source: 'runtime-environment' };
}

export function resolveAutopilotProviderSelection(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): ProviderSelection {
  const runtimeProfile = runtimeApiProfile(env);
  if (runtimeProfile) return { profile: runtimeProfile };
  const path = profilePath(homeDir);
  if (!existsSync(path)) return { blocker: 'profile_missing' };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (parsed.schemaVersion === 2 || Array.isArray(parsed.apiProfiles)) {
      return selectedSchemaV2ApiProfile(parsed);
    }
    const legacy = localApiProfile(parsed);
    return legacy ? { profile: { ...legacy, source: 'desktop-local-api' } } : { blocker: 'desktop_profile_invalid' };
  } catch {
    return { blocker: 'desktop_profile_invalid' };
  }
}

export function readAutopilotProviderProfile(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): AutopilotProviderProfile | undefined {
  return resolveAutopilotProviderSelection(homeDir, env).profile;
}

function readKeychainSecretSync(service: string, account: string): string | undefined {
  const cacheKey = `${service}::${account}`;
  const cached = keychainApiKeyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  try {
    const value = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2_000,
      },
    ).trim();
    const resolved = value || undefined;
    keychainApiKeyCache.set(cacheKey, { value: resolved, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
    return resolved;
  } catch {
    keychainApiKeyCache.set(cacheKey, { value: undefined, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
    return undefined;
  }
}

async function readKeychainSecretAsync(service: string, account: string): Promise<string | undefined> {
  const cacheKey = `${service}::${account}`;
  const cached = keychainApiKeyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const existing = keychainApiKeyInFlight.get(cacheKey);
  if (existing) return existing;
  const lookup = (async (): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync(
        '/usr/bin/security',
        ['find-generic-password', '-s', service, '-a', account, '-w'],
        {
          encoding: 'utf8',
          timeout: 2_000,
        },
      );
      const resolved = stdout.trim() || undefined;
      keychainApiKeyCache.set(cacheKey, { value: resolved, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
      return resolved;
    } catch {
      keychainApiKeyCache.set(cacheKey, { value: undefined, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
      return undefined;
    } finally {
      keychainApiKeyInFlight.delete(cacheKey);
    }
  })();
  keychainApiKeyInFlight.set(cacheKey, lookup);
  return lookup;
}

function resolveCredentialRefForProfile(
  normalizedEndpoint: string,
  homeDir: string,
  explicitCredentialRef?: string,
): string | undefined {
  if (explicitCredentialRef && /^cred_[A-Za-z0-9_-]{1,96}$/.test(explicitCredentialRef)) {
    return explicitCredentialRef;
  }
  const path = profilePath(homeDir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const profiles = Array.isArray(parsed.apiProfiles) ? parsed.apiProfiles : [];
    const selectedId = selectedDesktopProfileId(parsed);
    const matching =
      profiles.find((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        const row = entry as Record<string, unknown>;
        return row.id === selectedId && validatedEndpoint(row.endpoint) === normalizedEndpoint;
      }) ??
      profiles.find((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        return validatedEndpoint((entry as Record<string, unknown>).endpoint) === normalizedEndpoint;
      });
    const ref =
      matching && typeof matching === 'object'
        ? (matching as Record<string, unknown>).credentialRef
        : undefined;
    return typeof ref === 'string' && /^cred_[A-Za-z0-9_-]{1,96}$/.test(ref.trim()) ? ref.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function readAutopilotProviderApiKey(
  endpoint: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  credentialRef?: string,
): string | undefined {
  const normalized = validatedEndpoint(endpoint);
  if (!normalized) return undefined;
  if (validatedEndpoint(env.FORGE_AUTOPILOT_API_ENDPOINT) === normalized) {
    const runtimeKey = env.FORGE_AUTOPILOT_API_KEY?.trim();
    if (runtimeKey) return runtimeKey;
  }
  if (process.platform === 'darwin') {
    const resolvedRef = resolveCredentialRefForProfile(normalized, homeDir, credentialRef);
    if (resolvedRef) {
      const managedKey = readKeychainSecretSync(MANAGED_KEYCHAIN_SERVICE, resolvedRef);
      if (managedKey) return managedKey;
    }
    const endpointKey = readKeychainSecretSync(ENDPOINT_KEYCHAIN_SERVICE, normalized);
    if (endpointKey) return endpointKey;
  }
  return undefined;
}

export async function readAutopilotProviderApiKeyAsync(
  endpoint: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  credentialRef?: string,
): Promise<string | undefined> {
  const normalized = validatedEndpoint(endpoint);
  if (!normalized) return undefined;
  if (validatedEndpoint(env.FORGE_AUTOPILOT_API_ENDPOINT) === normalized) {
    const runtimeKey = env.FORGE_AUTOPILOT_API_KEY?.trim();
    if (runtimeKey) return runtimeKey;
  }
  if (process.platform === 'darwin') {
    const resolvedRef = resolveCredentialRefForProfile(normalized, homeDir, credentialRef);
    if (resolvedRef) {
      const managedKey = await readKeychainSecretAsync(MANAGED_KEYCHAIN_SERVICE, resolvedRef);
      if (managedKey) return managedKey;
    }
    const endpointKey = await readKeychainSecretAsync(ENDPOINT_KEYCHAIN_SERVICE, normalized);
    if (endpointKey) return endpointKey;
  }
  return undefined;
}

function endpointAllowsNoKey(profile: AutopilotProviderProfile): boolean {
  if (profile.authOptional) return true;
  try {
    return isLocalOrPrivateHost(new URL(profile.endpoint).hostname);
  } catch {
    return false;
  }
}

export function autopilotProviderReadiness(
  pinnedPolicy?: Pick<AutopilotProviderProfile, 'endpoint' | 'protocol' | 'model'>,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): {
  profile?: AutopilotProviderProfile;
  ready: boolean;
  credentialSource: 'managed-credential' | 'endpoint-scoped' | 'optional-auth' | 'missing';
  blocker?: AutopilotProviderBlocker;
} {
  const selection: ProviderSelection = pinnedPolicy
    ? { profile: { ...pinnedPolicy, source: 'authorized-policy' } }
    : resolveAutopilotProviderSelection(homeDir, env);
  const profile = selection.profile;
  if (!profile || selection.blocker) {
    return { profile, ready: false, credentialSource: 'missing', blocker: selection.blocker ?? 'profile_missing' };
  }
  const hasKey = Boolean(readAutopilotProviderApiKey(profile.endpoint, env, homeDir, profile.credentialRef));
  if (hasKey) {
    return {
      profile,
      ready: true,
      credentialSource: profile.credentialRef ? 'managed-credential' : 'endpoint-scoped',
    };
  }
  if (endpointAllowsNoKey(profile)) {
    return { profile, ready: true, credentialSource: 'optional-auth' };
  }
  return {
    profile,
    ready: false,
    credentialSource: 'missing',
    blocker: 'endpoint_credential_missing',
  };
}

export async function autopilotProviderReadinessAsync(
  pinnedPolicy?: Pick<AutopilotProviderProfile, 'endpoint' | 'protocol' | 'model'>,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  profile?: AutopilotProviderProfile;
  ready: boolean;
  credentialSource: 'managed-credential' | 'endpoint-scoped' | 'optional-auth' | 'missing';
  blocker?: AutopilotProviderBlocker;
}> {
  const selection: ProviderSelection = pinnedPolicy
    ? { profile: { ...pinnedPolicy, source: 'authorized-policy' } }
    : resolveAutopilotProviderSelection(homeDir, env);
  const profile = selection.profile;
  if (!profile || selection.blocker) {
    return { profile, ready: false, credentialSource: 'missing', blocker: selection.blocker ?? 'profile_missing' };
  }
  const hasKey = Boolean(await readAutopilotProviderApiKeyAsync(profile.endpoint, env, homeDir, profile.credentialRef));
  if (hasKey) {
    return {
      profile,
      ready: true,
      credentialSource: profile.credentialRef ? 'managed-credential' : 'endpoint-scoped',
    };
  }
  if (endpointAllowsNoKey(profile)) {
    return { profile, ready: true, credentialSource: 'optional-auth' };
  }
  return {
    profile,
    ready: false,
    credentialSource: 'missing',
    blocker: 'endpoint_credential_missing',
  };
}
