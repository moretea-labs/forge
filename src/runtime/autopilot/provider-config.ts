import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export type AutopilotProviderProtocol = 'chat_completions' | 'responses';

export type AutopilotProvider = 'deepseek' | 'joycode';

export interface AutopilotProviderProfile {
  provider: AutopilotProvider;
  endpoint: string;
  protocol: AutopilotProviderProtocol;
  model: string;
  source: 'runtime-environment' | 'desktop-local-api' | 'desktop-joycode' | 'default';
}

const KEYCHAIN_SERVICE = 'com.moretea.forge.desktop.api';
const ZRO_ENDPOINT = 'https://zro.moonmath.ai/v1';
const JOYCODE_ENDPOINT = 'https://api-ai.jd.com';
const JOYCODE_DEFAULT_MODEL = 'JoyAI-Code-1.6';
const DEFAULT_PROFILE: AutopilotProviderProfile = {
  provider: 'deepseek',
  endpoint: 'https://api.deepseek.com',
  protocol: 'chat_completions',
  model: 'deepseek-chat',
  source: 'default',
};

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

function selectedDesktopProvider(parsed: Record<string, unknown>): string {
  if (typeof parsed.defaultProvider === 'string') return parsed.defaultProvider.trim();
  if (typeof parsed.provider === 'string') return parsed.provider.trim();
  return '';
}

function joyCodeProfile(parsed: Record<string, unknown>): AutopilotProviderProfile {
  const model = typeof parsed.joyCodeModel === 'string' ? parsed.joyCodeModel.trim() : '';
  return {
    provider: 'joycode',
    endpoint: JOYCODE_ENDPOINT,
    protocol: 'chat_completions',
    model: model && model.length <= 120 ? model : JOYCODE_DEFAULT_MODEL,
    source: 'desktop-joycode',
  };
}

function selectedSchemaV2ApiProfile(
  parsed: Record<string, unknown>,
  selectedProvider: string,
): AutopilotProviderProfile | undefined {
  if (selectedProvider !== 'api' && !selectedProvider.startsWith('api:')) return undefined;
  const profiles = Array.isArray(parsed.apiProfiles) ? parsed.apiProfiles : [];
  const selectedId = selectedProvider.startsWith('api:') ? selectedProvider.slice('api:'.length) : undefined;
  const selected = selectedId
    ? profiles.find((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        return (entry as Record<string, unknown>).id === selectedId;
      })
    : profiles[0];
  const profile = localApiProfile(selected);
  if (!profile) return undefined;
  return { provider: 'deepseek', ...profile, source: 'desktop-local-api' };
}

// A headless Runtime can select an API profile without a desktop install.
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
  return {
    // The persisted deepseek discriminator currently selects the generic HTTP API runner.
    // It is not a model brand restriction; migrate it with the unified Provider registry.
    provider: 'deepseek',
    endpoint: normalized,
    protocol,
    model: normalizedModel,
    source: 'runtime-environment',
  };
}

export function readAutopilotProviderProfile(
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): AutopilotProviderProfile {
  const runtimeProfile = runtimeApiProfile(env);
  if (runtimeProfile) return runtimeProfile;
  const path = profilePath(homeDir);
  if (!existsSync(path)) return { ...DEFAULT_PROFILE };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const selectedProvider = selectedDesktopProvider(parsed);
    if (selectedProvider === 'joycode') return joyCodeProfile(parsed);

    const schemaV2Profile = selectedSchemaV2ApiProfile(parsed, selectedProvider);
    if (schemaV2Profile) return schemaV2Profile;

    // Schema v1 compatibility for older Desktop installations.
    const legacy = localApiProfile(parsed);
    return legacy ? { provider: 'deepseek', ...legacy, source: 'desktop-local-api' } : { ...DEFAULT_PROFILE };
  } catch {
    return { ...DEFAULT_PROFILE };
  }
}

function readZroApiKey(homeDir: string): string | undefined {
  const path = join(homeDir, '.config', 'zro', 'credentials.json');
  if (!existsSync(path)) return undefined;
  try {
    const text = readFileSync(path, 'utf8');
    if (text.length > 64 * 1024) return undefined;
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const key = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '';
    return key && key.length <= 4096 ? key : undefined;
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
  // A Runtime-supplied credential is scoped to its explicitly configured endpoint.
  if (validatedEndpoint(env.FORGE_AUTOPILOT_API_ENDPOINT) === normalized) {
    const runtimeKey = env.FORGE_AUTOPILOT_API_KEY?.trim();
    if (runtimeKey) return runtimeKey;
  }
  if (normalized === ZRO_ENDPOINT) {
    const zroKey = readZroApiKey(homeDir);
    if (zroKey) return zroKey;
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
      // Keychain is preferred; environment support remains for non-Desktop Runtime installs.
    }
  }
  // Legacy DeepSeek environment credentials must not be sent to unrelated API endpoints.
  return normalized === DEFAULT_PROFILE.endpoint
    ? env.FORGE_DEEPSEEK_API_KEY?.trim() || env.DEEPSEEK_API_KEY?.trim() || undefined
    : undefined;
}

function joyCodeReady(homeDir = homedir()): boolean {
  const helper =
    process.env.FORGE_DESKTOP_HELPER_PATH?.trim() ||
    join(homeDir, 'Applications', 'Forge.app', 'Contents', 'MacOS', 'forge-desktop');
  if (!existsSync(helper)) return false;
  try {
    const output = execFileSync(helper, ['--native-bridge'], {
      input: JSON.stringify({ operation: 'read_local_api_settings', arguments: {} }),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 5_000,
      maxBuffer: 256 * 1024,
    });
    const envelope = JSON.parse(output) as { ok?: boolean; data?: Record<string, unknown> };
    return envelope.ok === true && envelope.data?.joyCodeReady === true;
  } catch {
    return false;
  }
}

export function autopilotProviderReadiness(): {
  profile: AutopilotProviderProfile;
  ready: boolean;
  credentialSource: 'zro-local-config' | 'macos-keychain-or-env' | 'desktop-joycode-session' | 'missing';
} {
  const profile = readAutopilotProviderProfile();
  if (profile.provider === 'joycode') {
    const ready = joyCodeReady();
    return { profile, ready, credentialSource: ready ? 'desktop-joycode-session' : 'missing' };
  }
  const ready = Boolean(readAutopilotProviderApiKey(profile.endpoint));
  const credentialSource = ready
    ? profile.endpoint === ZRO_ENDPOINT
      ? 'zro-local-config'
      : 'macos-keychain-or-env'
    : 'missing';
  return { profile, ready, credentialSource };
}
