import { execFile, execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { CODEX_AUTOPILOT_ENDPOINT } from './types';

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
  | 'desktop_provider_unsupported'
  | 'desktop_profile_invalid'
  | 'endpoint_credential_missing'
  | 'endpoint_credential_access_blocked';

type ProviderSelection = {
  profile?: AutopilotProviderProfile;
  blocker?: AutopilotProviderBlocker;
};

const ENDPOINT_KEYCHAIN_SERVICE = 'com.moretea.forge.desktop.api';
const MANAGED_KEYCHAIN_SERVICE = 'com.moretea.forge.desktop.credential';
const KEYCHAIN_CACHE_TTL_MS = 15_000;
type KeychainLookupResult = { value: string | undefined; blocked: boolean };
const keychainApiKeyCache = new Map<string, { result: KeychainLookupResult; expiresAt: number }>();
const keychainApiKeyInFlight = new Map<string, Promise<KeychainLookupResult>>();

export function clearAutopilotProviderKeyCache(): void {
  keychainApiKeyCache.clear();
}

function profilePath(homeDir: string): string {
  return join(homeDir, 'Library', 'Application Support', 'com.moretea.forge.desktop', 'local-api.json');
}

export function isLocalOrPrivateHost(host: string): boolean {
  const h = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!h || h.startsWith('.') || h.endsWith('.') || h.includes('..')) return false;
  if (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '::1' ||
    (h.length > 6 && h.endsWith('.local'))
  ) {
    return true;
  }
  const rawParts = h.split('.');
  if (rawParts.length === 4 && rawParts.every((segment) => /^\d+$/.test(segment))) {
    const parts = rawParts.map(Number);
    if (parts.every((n) => n >= 0 && n <= 255)) {
      const [a, b] = parts;
      if (a === 127 || a === 10) return true;
      if (a === 192 && b === 168) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
    }
  }
  return false;
}

function validatedEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const trimmed = value.trim();
  const authority = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(trimmed)?.[1] ?? '';
  if (authority.includes('@')) return undefined;
  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
      return undefined;
    }
    const allowHttp = url.protocol === 'http:' && isLocalOrPrivateHost(host);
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

function isKeychainErrorBlocked(error: unknown): boolean {
  const err = error as { status?: number; code?: string } | undefined;
  return err?.code === 'ETIMEDOUT' || err?.status === 36 || err?.status === 51;
}

async function isKeychainItemBlockedAsync(service: string, account: string, error: unknown): Promise<boolean> {
  if (isKeychainErrorBlocked(error)) return true;
  const err = error as { status?: number } | undefined;
  // Exit status 44 is errSecItemNotFound; double-check item metadata without -w
  // asynchronously when the secret read failed for another reason so ACL blocks stay honest.
  if (err?.status === 44) return false;
  try {
    await execFileAsync('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account], {
      timeout: 1_000,
    });
    return true;
  } catch {
    return false;
  }
}

function runCredentialHelperSync(command: string, args: string[], input?: string): string {
  return execFileSync(command, args, {
    ...(input !== undefined ? { input } : {}),
    encoding: 'utf8',
    stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    timeout: 2_000,
  });
}

function readKeychainSecretSync(service: string, account: string): KeychainLookupResult {
  const cacheKey = `${service}::${account}`;
  const cached = keychainApiKeyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }
  try {
    const value = runCredentialHelperSync('/usr/bin/security', [
      'find-generic-password',
      '-s',
      service,
      '-a',
      account,
      '-w',
    ]).trim();
    const result: KeychainLookupResult = { value: value || undefined, blocked: false };
    keychainApiKeyCache.set(cacheKey, { result, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
    return result;
  } catch (error) {
    const result: KeychainLookupResult = {
      value: undefined,
      blocked: isKeychainErrorBlocked(error),
    };
    keychainApiKeyCache.set(cacheKey, { result, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
    return result;
  }
}

async function readKeychainSecretAsync(service: string, account: string): Promise<KeychainLookupResult> {
  const cacheKey = `${service}::${account}`;
  const cached = keychainApiKeyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }
  const existing = keychainApiKeyInFlight.get(cacheKey);
  if (existing) return existing;
  const lookup = (async (): Promise<KeychainLookupResult> => {
    try {
      const { stdout } = await execFileAsync(
        '/usr/bin/security',
        ['find-generic-password', '-s', service, '-a', account, '-w'],
        {
          encoding: 'utf8',
          timeout: 2_000,
        },
      );
      const result: KeychainLookupResult = { value: stdout.trim() || undefined, blocked: false };
      keychainApiKeyCache.set(cacheKey, { result, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
      return result;
    } catch (error) {
      const result: KeychainLookupResult = {
        value: undefined,
        blocked: await isKeychainItemBlockedAsync(service, account, error),
      };
      keychainApiKeyCache.set(cacheKey, { result, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
      return result;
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

function trustedDesktopHelperCandidates(homeDir: string): string[] {
  return [
    join(homeDir, 'Applications', 'Forge.app', 'Contents', 'MacOS', 'forge-desktop'),
    '/Applications/Forge.app/Contents/MacOS/forge-desktop',
  ].filter((candidate) => existsSync(candidate));
}

type TrustedHelperLookupResult =
  | { handled: true; result: KeychainLookupResult }
  | { handled: false };

function parseTrustedHelperOutput(stdout: string): TrustedHelperLookupResult {
  const line = stdout
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .pop();
  if (!line || !line.startsWith('{')) return { handled: false };
  try {
    const parsed = JSON.parse(line) as { ok?: unknown; secret?: unknown; code?: unknown };
    if (parsed.ok === true && typeof parsed.secret === 'string' && parsed.secret.trim()) {
      return { handled: true, result: { value: parsed.secret.trim(), blocked: false } };
    }
    if (parsed.ok === false && typeof parsed.code === 'string') {
      if (parsed.code === 'FORGE_DESKTOP_CREDENTIAL_NOT_FOUND') {
        return { handled: true, result: { value: undefined, blocked: false } };
      }
      if (parsed.code === 'FORGE_DESKTOP_CREDENTIAL_KEYCHAIN_ACCESS_NOT_TRUSTED') {
        return { handled: true, result: { value: undefined, blocked: true } };
      }
    }
    return { handled: false };
  } catch {
    return { handled: false };
  }
}

function readTrustedHelperCredentialSync(
  homeDir: string,
  credentialRef: string,
  normalizedEndpoint: string,
): TrustedHelperLookupResult {
  const cacheKey = `trusted-helper::${credentialRef}::${normalizedEndpoint}`;
  const cached = keychainApiKeyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { handled: true, result: cached.result };
  }
  const payload = JSON.stringify({ credentialRef, endpoint: normalizedEndpoint });
  for (const helper of trustedDesktopHelperCandidates(homeDir)) {
    try {
      const stdout = runCredentialHelperSync(helper, ['--resolve-managed-credential'], payload);
      const parsed = parseTrustedHelperOutput(stdout);
      if (parsed.handled) {
        keychainApiKeyCache.set(cacheKey, { result: parsed.result, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
        return parsed;
      }
    } catch (error) {
      const stdout = typeof (error as { stdout?: unknown })?.stdout === 'string'
        ? ((error as { stdout: string }).stdout)
        : '';
      const parsed = stdout ? parseTrustedHelperOutput(stdout) : { handled: false as const };
      if (parsed.handled) {
        keychainApiKeyCache.set(cacheKey, { result: parsed.result, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
        return parsed;
      }
      // Older helper binary without --resolve-managed-credential or unavailable; try next/fallback.
    }
  }
  return { handled: false };
}

async function readTrustedHelperCredentialAsync(
  homeDir: string,
  credentialRef: string,
  normalizedEndpoint: string,
): Promise<TrustedHelperLookupResult> {
  const cacheKey = `trusted-helper::${credentialRef}::${normalizedEndpoint}`;
  const cached = keychainApiKeyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { handled: true, result: cached.result };
  }
  const payload = JSON.stringify({ credentialRef, endpoint: normalizedEndpoint });
  for (const helper of trustedDesktopHelperCandidates(homeDir)) {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(
          helper,
          ['--resolve-managed-credential'],
          { encoding: 'utf8', timeout: 2_000 },
          (error, out) => {
            if (out && parseTrustedHelperOutput(out).handled) resolve(out);
            else if (error) reject(error);
            else resolve(out);
          },
        );
        child.stdin?.end(payload);
      });
      const parsed = parseTrustedHelperOutput(stdout);
      if (parsed.handled) {
        keychainApiKeyCache.set(cacheKey, { result: parsed.result, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
        return parsed;
      }
    } catch {
      // Older helper binary without --resolve-managed-credential or unavailable; try next/fallback.
    }
  }
  return { handled: false };
}

type CredentialLookupResolution = {
  key?: string;
  source: 'managed-credential' | 'endpoint-scoped' | 'missing';
  accessBlocked: boolean;
};

function resolveAutopilotProviderApiKeySync(
  endpoint: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  credentialRef?: string,
): CredentialLookupResolution {
  const normalized = validatedEndpoint(endpoint);
  if (!normalized) return { source: 'missing', accessBlocked: false };
  if (validatedEndpoint(env.FORGE_AUTOPILOT_API_ENDPOINT) === normalized) {
    const runtimeKey = env.FORGE_AUTOPILOT_API_KEY?.trim();
    if (runtimeKey) return { key: runtimeKey, source: 'endpoint-scoped', accessBlocked: false };
  }
  let accessBlocked = false;
  if (process.platform === 'darwin') {
    const resolvedRef = resolveCredentialRefForProfile(normalized, homeDir, credentialRef);
    if (resolvedRef) {
      const helperLookup = readTrustedHelperCredentialSync(homeDir, resolvedRef, normalized);
      if (helperLookup.handled) {
        if (helperLookup.result.value) {
          return { key: helperLookup.result.value, source: 'managed-credential', accessBlocked: false };
        }
        accessBlocked = accessBlocked || helperLookup.result.blocked;
      } else {
        const managed = readKeychainSecretSync(MANAGED_KEYCHAIN_SERVICE, resolvedRef);
        if (managed.value) return { key: managed.value, source: 'managed-credential', accessBlocked: false };
        accessBlocked = accessBlocked || managed.blocked;
      }
    }
    const endpointLookup = readKeychainSecretSync(ENDPOINT_KEYCHAIN_SERVICE, normalized);
    if (endpointLookup.value) return { key: endpointLookup.value, source: 'endpoint-scoped', accessBlocked: false };
    accessBlocked = accessBlocked || endpointLookup.blocked;
  }
  return { source: 'missing', accessBlocked };
}

async function resolveAutopilotProviderApiKeyAsync(
  endpoint: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  credentialRef?: string,
): Promise<CredentialLookupResolution> {
  const normalized = validatedEndpoint(endpoint);
  if (!normalized) return { source: 'missing', accessBlocked: false };
  if (validatedEndpoint(env.FORGE_AUTOPILOT_API_ENDPOINT) === normalized) {
    const runtimeKey = env.FORGE_AUTOPILOT_API_KEY?.trim();
    if (runtimeKey) return { key: runtimeKey, source: 'endpoint-scoped', accessBlocked: false };
  }
  let accessBlocked = false;
  if (process.platform === 'darwin') {
    const resolvedRef = resolveCredentialRefForProfile(normalized, homeDir, credentialRef);
    if (resolvedRef) {
      const helperLookup = await readTrustedHelperCredentialAsync(homeDir, resolvedRef, normalized);
      if (helperLookup.handled) {
        if (helperLookup.result.value) {
          return { key: helperLookup.result.value, source: 'managed-credential', accessBlocked: false };
        }
        accessBlocked = accessBlocked || helperLookup.result.blocked;
      } else {
        const managed = await readKeychainSecretAsync(MANAGED_KEYCHAIN_SERVICE, resolvedRef);
        if (managed.value) return { key: managed.value, source: 'managed-credential', accessBlocked: false };
        accessBlocked = accessBlocked || managed.blocked;
      }
    }
    const endpointLookup = await readKeychainSecretAsync(ENDPOINT_KEYCHAIN_SERVICE, normalized);
    if (endpointLookup.value) return { key: endpointLookup.value, source: 'endpoint-scoped', accessBlocked: false };
    accessBlocked = accessBlocked || endpointLookup.blocked;
  }
  return { source: 'missing', accessBlocked };
}

export function readAutopilotProviderApiKey(
  endpoint: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  credentialRef?: string,
): string | undefined {
  return resolveAutopilotProviderApiKeySync(endpoint, env, homeDir, credentialRef).key;
}

export async function readAutopilotProviderApiKeyAsync(
  endpoint: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  credentialRef?: string,
): Promise<string | undefined> {
  return (await resolveAutopilotProviderApiKeyAsync(endpoint, env, homeDir, credentialRef)).key;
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
  const lookup = resolveAutopilotProviderApiKeySync(profile.endpoint, env, homeDir, profile.credentialRef);
  if (lookup.key) {
    return {
      profile,
      ready: true,
      credentialSource: lookup.source,
    };
  }
  if (endpointAllowsNoKey(profile)) {
    return { profile, ready: true, credentialSource: 'optional-auth' };
  }
  return {
    profile,
    ready: false,
    credentialSource: 'missing',
    blocker: lookup.accessBlocked ? 'endpoint_credential_access_blocked' : 'endpoint_credential_missing',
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
  const lookup = await resolveAutopilotProviderApiKeyAsync(profile.endpoint, env, homeDir, profile.credentialRef);
  if (lookup.key) {
    return {
      profile,
      ready: true,
      credentialSource: lookup.source,
    };
  }
  if (endpointAllowsNoKey(profile)) {
    return { profile, ready: true, credentialSource: 'optional-auth' };
  }
  return {
    profile,
    ready: false,
    credentialSource: 'missing',
    blocker: lookup.accessBlocked ? 'endpoint_credential_access_blocked' : 'endpoint_credential_missing',
  };
}
