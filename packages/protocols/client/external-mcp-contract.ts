/**
 * Canonical cross-client contract for generic external MCP server registrations.
 *
 * Vendor-agnostic and mobile-ready: never embeds personal credentials or
 * host-specific secrets. Remote HTTP servers use OAuth or env-referenced bearer
 * tokens; stdio servers forward only explicitly named env keys.
 */

export type ExternalMcpTransportKind = 'http' | 'stdio';

export interface ExternalMcpBearerTokenFileRef {
  /** Path to a local token file (supports leading "~/" for user home; no ".." traversal). */
  path: string;
  /** Optional dot-separated JSON key path (e.g. "token" or "auth.accessToken") when the file is JSON. */
  jsonKey?: string;
}

export interface ExternalMcpServerConfig {
  schemaVersion: 1;
  /** Stable identifier (e.g. "vercel", "linear", "supabase"); "forge" is reserved. */
  id: string;
  title: string;
  description?: string;
  enabled: boolean;
  transport: ExternalMcpTransportKind;
  /** Required when transport === 'http'. Must be https:// or loopback http://. */
  url?: string;
  /** Optional environment variable name carrying a bearer token (never a raw secret). */
  bearerTokenEnvVar?: string;
  /** Optional local file reference carrying a bearer token (e.g. CLI auth.json; never a raw secret). */
  bearerTokenFile?: ExternalMcpBearerTokenFileRef;
  /** Optional static or env-interpolated HTTP headers (e.g. "${MY_TOKEN}"). */
  headers?: Record<string, string>;
  /** Indicates the remote HTTP endpoint supports interactive OAuth (default true for https). */
  oauthSupported?: boolean;
  /** Required when transport === 'stdio' (e.g. "npx"). */
  command?: string;
  /** Optional CLI arguments when transport === 'stdio'. */
  args?: string[];
  /** Optional host environment variable names to expose to stdio server processes. */
  envKeys?: string[];
  /** Keeps human confirmation enabled for mutating MCP tool calls (default true). */
  requireHumanConfirmationForMutations: boolean;
  updatedAt: string;
}

const VALID_EXTERNAL_MCP_ID = /^[a-z][a-z0-9_-]{1,63}$/;
const VALID_ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const RESERVED_EXTERNAL_MCP_IDS = new Set(['forge']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function assertValidExternalMcpServerId(id: string): void {
  const normalized = id.trim();
  if (!VALID_EXTERNAL_MCP_ID.test(normalized)) {
    throw new Error(`INVALID_EXTERNAL_MCP_ID: "${id}" must match /^[a-z][a-z0-9_-]{1,63}$/`);
  }
  if (RESERVED_EXTERNAL_MCP_IDS.has(normalized)) {
    throw new Error(`RESERVED_EXTERNAL_MCP_ID: "${normalized}" is reserved for Forge runtime MCP`);
  }
}

export function assertValidExternalMcpHttpUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`EXTERNAL_MCP_INVALID_URL: ${trimmed}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`EXTERNAL_MCP_INVALID_URL: ${trimmed}`);
  }
  const schemeSep = trimmed.indexOf('://');
  if (schemeSep >= 0) {
    const afterScheme = trimmed.slice(schemeSep + 3);
    const authorityEnd = afterScheme.search(/[/?#]/);
    const rawAuthority = authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
    if (rawAuthority.includes('\\')) {
      throw new Error(`EXTERNAL_MCP_INVALID_URL: ${trimmed}`);
    }
    if (rawAuthority.includes('@')) {
      throw new Error(`EXTERNAL_MCP_URL_CREDENTIALS_FORBIDDEN: ${trimmed}`);
    }
  }
  if (parsed.username || parsed.password) {
    throw new Error(`EXTERNAL_MCP_URL_CREDENTIALS_FORBIDDEN: ${trimmed}`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname && !hostname.startsWith('[') && (hostname.startsWith('.') || hostname.endsWith('.') || hostname.includes('..'))) {
    throw new Error(`EXTERNAL_MCP_INVALID_URL: ${trimmed}`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`EXTERNAL_MCP_INSECURE_URL: ${trimmed}`);
  }
  if (!hostname) {
    throw new Error(`EXTERNAL_MCP_INVALID_URL: ${trimmed}`);
  }
  return parsed;
}

export function validateExternalMcpServerConfig(config: ExternalMcpServerConfig): void {
  if (config.schemaVersion !== 1) {
    throw new Error(`UNSUPPORTED_EXTERNAL_MCP_SCHEMA_VERSION: ${String(config.schemaVersion)}`);
  }
  assertValidExternalMcpServerId(config.id);
  if (!config.title?.trim()) {
    throw new Error(`EXTERNAL_MCP_TITLE_REQUIRED: ${config.id}`);
  }
  if (config.transport !== 'http' && config.transport !== 'stdio') {
    throw new Error(`INVALID_EXTERNAL_MCP_TRANSPORT: ${String(config.transport)}`);
  }

  if (config.transport === 'http') {
    const rawUrl = config.url?.trim() ?? '';
    if (!rawUrl) {
      throw new Error(`EXTERNAL_MCP_URL_REQUIRED: ${config.id}`);
    }
    assertValidExternalMcpHttpUrl(rawUrl);
    if (config.bearerTokenEnvVar !== undefined) {
      const envVar = config.bearerTokenEnvVar.trim();
      if (!VALID_ENV_VAR_NAME.test(envVar)) {
        throw new Error(`EXTERNAL_MCP_INVALID_BEARER_ENV_VAR: ${config.bearerTokenEnvVar}`);
      }
    }
    if (config.bearerTokenFile !== undefined) {
      const tokenPath = config.bearerTokenFile.path?.trim() ?? '';
      if (!tokenPath || tokenPath.split(/[\\/]/).includes('..')) {
        throw new Error(`EXTERNAL_MCP_INVALID_BEARER_TOKEN_FILE: ${config.id}`);
      }
      if (config.bearerTokenFile.jsonKey !== undefined && !config.bearerTokenFile.jsonKey.trim()) {
        throw new Error(`EXTERNAL_MCP_INVALID_BEARER_TOKEN_JSON_KEY: ${config.id}`);
      }
    }
    if (config.headers !== undefined) {
      if (typeof config.headers !== 'object' || Array.isArray(config.headers)) {
        throw new Error(`EXTERNAL_MCP_INVALID_HEADERS: ${config.id}`);
      }
      for (const [key, value] of Object.entries(config.headers)) {
        if (!key.trim() || typeof value !== 'string') {
          throw new Error(`EXTERNAL_MCP_INVALID_HEADER_ENTRY: ${config.id}.${key}`);
        }
      }
    }
  } else {
    if (!config.command?.trim()) {
      throw new Error(`EXTERNAL_MCP_COMMAND_REQUIRED: ${config.id}`);
    }
    if (config.args !== undefined) {
      if (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== 'string')) {
        throw new Error(`EXTERNAL_MCP_INVALID_ARGS: ${config.id}`);
      }
    }
    if (config.envKeys !== undefined) {
      if (
        !Array.isArray(config.envKeys) ||
        config.envKeys.some((key) => typeof key !== 'string' || !VALID_ENV_VAR_NAME.test(key.trim()))
      ) {
        throw new Error(`EXTERNAL_MCP_INVALID_ENV_KEYS: ${config.id}`);
      }
    }
  }
}
