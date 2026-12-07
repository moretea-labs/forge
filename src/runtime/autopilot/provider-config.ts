import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export type AutopilotProviderProtocol = 'chat_completions' | 'responses';

export interface AutopilotProviderProfile {
  endpoint: string;
  protocol: AutopilotProviderProtocol;
  model: string;
  source: 'runtime-environment' | 'desktop-local-api';
}

const KEYCHAIN_SERVICE = 'com.moretea.forge.desktop.api';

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
  const selected = typeof parsed.defaultProvider === 'string'
    ? parsed.defaultProvider.trim()
    : typeof parsed.provider === 'string'
      ? parsed.provider.trim()
      : '';
  return selected.startsWith('api:') ? selected.slice('api:'.length) : '';
}

function selectedSchemaV2ApiProfile(parsed: Record<string, unknown>): AutopilotProviderProfile | undefined {
  const profiles = Array.isArray(parsed.apiProfiles) ? parsed.apiProfiles : [];
  const selectedId = selectedDesktopProfileId(parsed);
  const selected = selectedId
    ? profiles.find((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        return (entry as Record<string, unknown>).id === selectedId;
      })
    : profiles[0];
  const profile = localApiProfile(selected);
  return profile ? { ...profile, source: 'desktop-local-api' } : undefined;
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

export function readAutopilotProviderProfile(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): AutopilotProviderProfile | undefined {
  const runtimeProfile = runtimeApiProfile(env);
  if (runtimeProfile) return runtimeProfile;
  const path = profilePath(homeDir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const schemaV2Profile = selectedSchemaV2ApiProfile(parsed);
    if (schemaV2Profile) return schemaV2Profile;

    // Read-only migration compatibility for the historical single generic API slot.
    const legacy = localApiProfile(parsed);
    return legacy ? { ...legacy, source: 'desktop-local-api' } : undefined;
  } catch {
    return undefined;
  }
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
      if (value) return value;
    } catch {
      // A missing endpoint-scoped Keychain credential simply means the profile is not ready.
    }
  }
  return undefined;
}

export function autopilotProviderReadiness(): {
  profile?: AutopilotProviderProfile;
  ready: boolean;
  credentialSource: 'endpoint-scoped' | 'missing';
} {
  const profile = readAutopilotProviderProfile();
  if (!profile) return { ready: false, credentialSource: 'missing' };
  const ready = Boolean(readAutopilotProviderApiKey(profile.endpoint));
  return {
    profile,
    ready,
    credentialSource: ready ? 'endpoint-scoped' : 'missing',
  };
}
