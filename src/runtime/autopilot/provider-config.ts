import { execFile, execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export type AutopilotProviderProtocol = 'chat_completions' | 'responses';

export interface AutopilotProviderProfile {
  endpoint: string;
  protocol: AutopilotProviderProtocol;
  model: string;
  source: 'runtime-environment' | 'desktop-local-api' | 'authorized-policy';
}

export type AutopilotProviderBlocker =
  | 'profile_missing'
  | 'codex_transport_unsupported'
  | 'desktop_provider_unsupported'
  | 'desktop_profile_invalid'
  | 'managed_credential_transport_unsupported'
  | 'endpoint_credential_missing';

type ProviderSelection = {
  profile?: AutopilotProviderProfile;
  blocker?: AutopilotProviderBlocker;
};

const KEYCHAIN_SERVICE = 'com.moretea.forge.desktop.api';
const KEYCHAIN_CACHE_TTL_MS = 15_000;
const keychainApiKeyCache = new Map<string, { value: string | undefined; expiresAt: number }>();
const keychainApiKeyInFlight = new Map<string, Promise<string | undefined>>();

export function clearAutopilotProviderKeyCache(): void {
  keychainApiKeyCache.clear();
}

function profilePath(homeDir: string): string {
  return join(homeDir, 'Library', 'Application Support', 'com.moretea.forge.desktop', 'local-api.json');
}

function validatedEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return undefined;
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

function localApiProfile(
  value: unknown,
): Pick<AutopilotProviderProfile, 'endpoint' | 'protocol' | 'model'> | undefined {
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
  return { endpoint, protocol, model };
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
  if (selection === 'codex_chatgpt') return { blocker: 'codex_transport_unsupported' };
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
  // The current legacy runner has no managed credential-use transport.
  // Do not substitute a historical endpoint key for a selected credential ref.
  const managed =
    selected &&
    typeof selected === 'object' &&
    typeof (selected as Record<string, unknown>).credentialRef === 'string' &&
    Boolean((selected as Record<string, unknown>).credentialRef);
  return {
    profile: { ...profile, source: 'desktop-local-api' },
    ...(managed ? { blocker: 'managed_credential_transport_unsupported' as const } : {}),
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
    // Read-only migration compatibility for the historical single generic API slot.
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

export function readAutopilotProviderApiKey(
  endpoint: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
): string | undefined {
  const normalized = validatedEndpoint(endpoint);
  if (!normalized) return undefined;
  if (validatedEndpoint(env.FORGE_AUTOPILOT_API_ENDPOINT) === normalized) {
    const runtimeKey = env.FORGE_AUTOPILOT_API_KEY?.trim();
    if (runtimeKey) return runtimeKey;
  }
  if (process.platform === 'darwin') {
    const cached = keychainApiKeyCache.get(normalized);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    try {
      const value = execFileSync(
        '/usr/bin/security',
        ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', normalized, '-w'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2_000,
        },
      ).trim();
      const resolved = value || undefined;
      keychainApiKeyCache.set(normalized, { value: resolved, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
      if (resolved) return resolved;
    } catch {
      keychainApiKeyCache.set(normalized, { value: undefined, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
      // A missing endpoint-scoped Keychain credential simply means the profile is not ready.
    }
  }
  return undefined;
}

export async function readAutopilotProviderApiKeyAsync(
  endpoint: string,
  env: NodeJS.ProcessEnv = process.env,
  _homeDir = homedir(),
): Promise<string | undefined> {
  const normalized = validatedEndpoint(endpoint);
  if (!normalized) return undefined;
  if (validatedEndpoint(env.FORGE_AUTOPILOT_API_ENDPOINT) === normalized) {
    const runtimeKey = env.FORGE_AUTOPILOT_API_KEY?.trim();
    if (runtimeKey) return runtimeKey;
  }
  if (process.platform === 'darwin') {
    const cached = keychainApiKeyCache.get(normalized);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const existing = keychainApiKeyInFlight.get(normalized);
    if (existing) return existing;
    const lookup = (async (): Promise<string | undefined> => {
      try {
        const { stdout } = await execFileAsync(
          '/usr/bin/security',
          ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', normalized, '-w'],
          {
            encoding: 'utf8',
            timeout: 2_000,
          },
        );
        const resolved = stdout.trim() || undefined;
        keychainApiKeyCache.set(normalized, { value: resolved, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
        return resolved;
      } catch {
        keychainApiKeyCache.set(normalized, { value: undefined, expiresAt: Date.now() + KEYCHAIN_CACHE_TTL_MS });
        return undefined;
      } finally {
        keychainApiKeyInFlight.delete(normalized);
      }
    })();
    keychainApiKeyInFlight.set(normalized, lookup);
    return lookup;
  }
  return undefined;
}

export function autopilotProviderReadiness(
  pinnedPolicy?: Pick<AutopilotProviderProfile, 'endpoint' | 'protocol' | 'model'>,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): {
  profile?: AutopilotProviderProfile;
  ready: boolean;
  credentialSource: 'endpoint-scoped' | 'missing';
  blocker?: AutopilotProviderBlocker;
} {
  // Existing grants explicitly pin the legacy endpoint transport. The current
  // desktop default is irrelevant to the credential of that authorized Run.
  const selection: ProviderSelection = pinnedPolicy
    ? { profile: { ...pinnedPolicy, source: 'authorized-policy' } }
    : resolveAutopilotProviderSelection(homeDir, env);
  const profile = selection.profile;
  if (!profile || selection.blocker) {
    return { profile, ready: false, credentialSource: 'missing', blocker: selection.blocker ?? 'profile_missing' };
  }
  const ready = Boolean(readAutopilotProviderApiKey(profile.endpoint, env, homeDir));
  return {
    profile,
    ready,
    credentialSource: ready ? 'endpoint-scoped' : 'missing',
    ...(ready ? {} : { blocker: 'endpoint_credential_missing' as const }),
  };
}

export async function autopilotProviderReadinessAsync(
  pinnedPolicy?: Pick<AutopilotProviderProfile, 'endpoint' | 'protocol' | 'model'>,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  profile?: AutopilotProviderProfile;
  ready: boolean;
  credentialSource: 'endpoint-scoped' | 'missing';
  blocker?: AutopilotProviderBlocker;
}> {
  const selection: ProviderSelection = pinnedPolicy
    ? { profile: { ...pinnedPolicy, source: 'authorized-policy' } }
    : resolveAutopilotProviderSelection(homeDir, env);
  const profile = selection.profile;
  if (!profile || selection.blocker) {
    return { profile, ready: false, credentialSource: 'missing', blocker: selection.blocker ?? 'profile_missing' };
  }
  const ready = Boolean(await readAutopilotProviderApiKeyAsync(profile.endpoint, env, homeDir));
  return {
    profile,
    ready,
    credentialSource: ready ? 'endpoint-scoped' : 'missing',
    ...(ready ? {} : { blocker: 'endpoint_credential_missing' as const }),
  };
}
