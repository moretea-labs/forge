import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export interface ClientBrowserHostManifest {
  protocolVersion: number;
  pid: number;
  endpoint: string;
  healthEndpoint: string;
  token: string;
  startedAt: string;
  capabilities: string[];
}

export interface ClientBrowserHealthResult {
  ok: boolean;
  protocolVersion?: number;
  pid?: number;
  tabCount?: number;
  capabilities?: string[];
}

export function defaultClientBrowserManifestPath(): string {
  const override = process.env.FORGE_CLIENT_BROWSER_MANIFEST?.trim();
  if (override) return override;
  return join(homedir(), '.forge', 'runtime', 'client-browser-host.json');
}

export interface ClientBrowserUserPreference {
  preferClientWebView: boolean;
}

export function defaultClientBrowserPreferencePath(): string {
  const override = process.env.FORGE_CLIENT_BROWSER_PREFERENCE?.trim();
  if (override) return override;
  return join(homedir(), '.forge', 'runtime', 'client-browser-preference.json');
}

export function readClientBrowserPreference(
  preferencePath = defaultClientBrowserPreferencePath(),
): ClientBrowserUserPreference {
  if (!existsSync(preferencePath)) return { preferClientWebView: false };
  try {
    const raw = JSON.parse(readFileSync(preferencePath, 'utf8')) as Partial<ClientBrowserUserPreference>;
    return { preferClientWebView: raw.preferClientWebView === true };
  } catch {
    return { preferClientWebView: false };
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export function readClientBrowserHostManifest(
  manifestPath = defaultClientBrowserManifestPath(),
): ClientBrowserHostManifest | undefined {
  if (!existsSync(manifestPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<ClientBrowserHostManifest>;
    if (
      raw.protocolVersion !== 1 ||
      typeof raw.pid !== 'number' ||
      typeof raw.endpoint !== 'string' ||
      typeof raw.healthEndpoint !== 'string' ||
      typeof raw.token !== 'string' ||
      !raw.endpoint.startsWith('http://127.0.0.1:') ||
      !raw.token
    ) {
      return undefined;
    }
    if (!isProcessAlive(raw.pid)) {
      return undefined;
    }
    return {
      protocolVersion: raw.protocolVersion,
      pid: raw.pid,
      endpoint: raw.endpoint,
      healthEndpoint: raw.healthEndpoint,
      token: raw.token,
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
      capabilities: Array.isArray(raw.capabilities)
        ? raw.capabilities.filter((c): c is string => typeof c === 'string')
        : [],
    };
  } catch {
    return undefined;
  }
}

export async function probeClientBrowserHost(options?: {
  manifestPath?: string;
  timeoutMs?: number;
}): Promise<{ manifest: ClientBrowserHostManifest; health: ClientBrowserHealthResult } | undefined> {
  const manifest = readClientBrowserHostManifest(options?.manifestPath);
  if (!manifest) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 1_500);
  try {
    const response = await fetch(manifest.healthEndpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${manifest.token}` },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const health = (await response.json()) as ClientBrowserHealthResult;
    if (!health?.ok) return undefined;
    return { manifest, health };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function callClientBrowserRpc<T = unknown>(
  method: string,
  params: Record<string, unknown>,
  options?: {
    manifest?: ClientBrowserHostManifest;
    manifestPath?: string;
    timeoutMs?: number;
  },
): Promise<T> {
  const manifest = options?.manifest ?? readClientBrowserHostManifest(options?.manifestPath);
  if (!manifest) {
    throw new Error('CLIENT_BROWSER_HOST_UNAVAILABLE');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 20_000);
  try {
    const response = await fetch(manifest.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${manifest.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `forge_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        method,
        params,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`CLIENT_BROWSER_RPC_HTTP_${response.status}`);
    }
    const payload = (await response.json()) as {
      result?: T;
      error?: { code?: number; message?: string };
    };
    if (payload.error) {
      throw new Error(payload.error.message || 'CLIENT_BROWSER_RPC_ERROR');
    }
    return payload.result as T;
  } finally {
    clearTimeout(timer);
  }
}
