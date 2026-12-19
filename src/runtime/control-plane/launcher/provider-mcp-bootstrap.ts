import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import type { ExternalMcpServerConfig } from '../../../../packages/protocols/client/external-mcp-contract';
import { resolveExternalMcpBearerToken } from '../../extensions/external-mcp-client';
import { listExternalMcpServers } from '../../extensions/external-mcp-store';
import { forgeRuntimeServicePaths, readForgeRuntimeServiceConfig } from '../../root/service';
import { observeRuntimeStatus, readRuntimeStatusSnapshot } from '../../root/status';

export const FORGE_RUNTIME_MCP_TOKEN_ENV = 'FORGE_RUNTIME_MCP_TOKEN';

export interface ProviderMcpBootstrap {
  url: string;
  bearerTokenEnvVar: typeof FORGE_RUNTIME_MCP_TOKEN_ENV;
  principalId: string;
  sessionId: string;
  env: NodeJS.ProcessEnv;
  externalMcpServers?: ExternalMcpServerConfig[];
}

export interface ProviderMcpBootstrapArgsOptions {
  /** Inject enabled Forge-registered external MCP servers (default true; set false for forge-mcp-only). */
  includeExternalMcpServers?: boolean;
}

export interface ProviderMcpReservationIdentity {
  principalId: string;
  sessionId: string;
}

export function providerMcpReservationIdentity(
  provider: 'codex' | 'claude',
  reservationId: string,
): ProviderMcpReservationIdentity {
  const suffix = reservationId.trim();
  if (!suffix) throw new Error('LAUNCHER_RESERVATION_ID_REQUIRED');
  return {
    principalId: `external:${provider}:${suffix}`,
    sessionId: `external-session:${provider}:${suffix}`,
  };
}

function runtimeMcpUrl(controllerHome: string): string {
  const observed = observeRuntimeStatus(controllerHome);
  if (!observed.running || !observed.ready) {
    throw new Error(`LAUNCHER_RUNTIME_MCP_NOT_READY: ${observed.reasonCodes.join(',') || 'runtime_not_ready'}`);
  }
  const snapshot = readRuntimeStatusSnapshot(controllerHome);
  if (snapshot?.endpoint?.trim()) return snapshot.endpoint.trim();
  const config = readForgeRuntimeServiceConfig(forgeRuntimeServicePaths(controllerHome).configPath);
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const renderedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${renderedHost}:${config.port}/mcp`;
}

const EXACT_ENV_VAR_HEADER_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;

export function externalMcpBearerTokenEnvVar(serverId: string): string {
  const trimmed = serverId.trim();
  const normalized = trimmed
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 8).toUpperCase();
  return `FORGE_EXT_MCP_TOKEN_${normalized || 'SERVER'}_${digest}`;
}

function resolveEffectiveBearerTokenEnvVar(
  server: ExternalMcpServerConfig,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  const declared = server.bearerTokenEnvVar?.trim();
  if (declared) {
    if (!env || env[declared]?.trim()) return declared;
    if (server.bearerTokenFile?.path?.trim()) {
      const syntheticVar = externalMcpBearerTokenEnvVar(server.id);
      if (env[syntheticVar]?.trim()) return syntheticVar;
    }
    return declared;
  }
  if (server.bearerTokenFile?.path?.trim()) {
    const syntheticVar = externalMcpBearerTokenEnvVar(server.id);
    if (env?.[syntheticVar]?.trim()) return syntheticVar;
  }
  return undefined;
}

function partitionCodexHttpHeaders(headers: Record<string, string> | undefined): {
  httpHeaders: Record<string, string>;
  envHttpHeaders: Record<string, string>;
} {
  const httpHeaders: Record<string, string> = {};
  const envHttpHeaders: Record<string, string> = {};
  if (!headers) return { httpHeaders, envHttpHeaders };
  for (const [key, value] of Object.entries(headers)) {
    const match = EXACT_ENV_VAR_HEADER_RE.exec(value.trim());
    if (match?.[1]) {
      envHttpHeaders[key] = match[1];
    } else {
      httpHeaders[key] = value;
    }
  }
  return { httpHeaders, envHttpHeaders };
}

function loadEnabledExternalMcpServers(controllerHome: string): ExternalMcpServerConfig[] {
  try {
    return listExternalMcpServers(controllerHome, { enabledOnly: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[forge] Failed to load external MCP servers: ${detail}`);
    return [];
  }
}

export function resolveProviderMcpBootstrap(
  controllerHome: string,
  provider: 'codex' | 'claude',
  reservationId: string,
  options?: ProviderMcpBootstrapArgsOptions,
): ProviderMcpBootstrap {
  const config = readForgeRuntimeServiceConfig(forgeRuntimeServicePaths(controllerHome).configPath);
  const token = readFileSync(config.authTokenFile, 'utf8').trim();
  if (!token) throw new Error('LAUNCHER_RUNTIME_MCP_TOKEN_EMPTY');
  const identity = providerMcpReservationIdentity(provider, reservationId);
  const includeExternalMcpServers = options?.includeExternalMcpServers !== false;
  const externalMcpServers = includeExternalMcpServers
    ? loadEnabledExternalMcpServers(controllerHome)
    : [];
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    [FORGE_RUNTIME_MCP_TOKEN_ENV]: token,
  };
  if (!includeExternalMcpServers) {
    for (const key of Object.keys(childEnv)) {
      if (key.startsWith('FORGE_EXT_MCP_TOKEN_')) {
        delete childEnv[key];
      }
    }
  }
  for (const server of externalMcpServers) {
    if (!server.enabled || server.id === 'forge' || server.transport !== 'http') continue;
    if (!server.bearerTokenFile?.path?.trim()) continue;
    const declaredEnvVar = server.bearerTokenEnvVar?.trim();
    if (declaredEnvVar && childEnv[declaredEnvVar]?.trim()) continue;
    const resolvedToken = resolveExternalMcpBearerToken(server, childEnv);
    if (resolvedToken) {
      childEnv[externalMcpBearerTokenEnvVar(server.id)] = resolvedToken;
    }
  }
  return {
    url: runtimeMcpUrl(controllerHome),
    bearerTokenEnvVar: FORGE_RUNTIME_MCP_TOKEN_ENV,
    principalId: identity.principalId,
    sessionId: identity.sessionId,
    env: childEnv,
    ...(externalMcpServers.length > 0 ? { externalMcpServers } : {}),
  };
}

function formatTomlStringTable(record: Record<string, string>): string {
  return `{${Object.entries(record)
    .map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`)
    .join(',')}}`;
}

function codexExternalMcpConfigArgs(
  servers: readonly ExternalMcpServerConfig[] | undefined,
  env?: NodeJS.ProcessEnv,
): string[] {
  if (!servers || servers.length === 0) return [];
  const args: string[] = [];
  for (const server of servers) {
    if (!server.enabled || server.id === 'forge') continue;
    if (server.transport === 'http' && server.url) {
      const fields = [`url=${JSON.stringify(server.url)}`];
      const bearerEnvVar = resolveEffectiveBearerTokenEnvVar(server, env);
      if (bearerEnvVar) {
        fields.push(`bearer_token_env_var=${JSON.stringify(bearerEnvVar)}`);
      }
      const { httpHeaders, envHttpHeaders } = partitionCodexHttpHeaders(server.headers);
      if (Object.keys(httpHeaders).length > 0) {
        fields.push(`http_headers=${formatTomlStringTable(httpHeaders)}`);
      }
      if (Object.keys(envHttpHeaders).length > 0) {
        fields.push(`env_http_headers=${formatTomlStringTable(envHttpHeaders)}`);
      }
      args.push('-c', `mcp_servers.${server.id}={${fields.join(', ')}}`);
    } else if (server.transport === 'stdio' && server.command) {
      const fields = [`command=${JSON.stringify(server.command)}`];
      if (server.args && server.args.length > 0) {
        fields.push(`args=[${server.args.map((arg) => JSON.stringify(arg)).join(', ')}]`);
      }
      if (server.envKeys && server.envKeys.length > 0) {
        fields.push(`env_vars=[${server.envKeys.map((key) => JSON.stringify(key)).join(', ')}]`);
      }
      args.push('-c', `mcp_servers.${server.id}={${fields.join(', ')}}`);
    }
  }
  return args;
}

export function codexMcpConfigArgs(
  bootstrap: ProviderMcpBootstrap,
  options?: ProviderMcpBootstrapArgsOptions,
): string[] {
  const headers = {
    'X-Forge-Forwarded-Principal-Id': bootstrap.principalId,
    'X-Forge-Forwarded-Session-Id': bootstrap.sessionId,
    'X-Forge-Forwarded-Controller-Type': 'codex',
  };
  const headerTable = formatTomlStringTable(headers);
  const externalArgs =
    options?.includeExternalMcpServers === false
      ? []
      : codexExternalMcpConfigArgs(bootstrap.externalMcpServers, bootstrap.env);
  return [
    // Replace the entire table: Codex rejects a merged URL + persisted stdio
    // transport even when command/args are overridden separately.
    '-c', `mcp_servers.forge={url=${JSON.stringify(bootstrap.url)}, bearer_token_env_var=${JSON.stringify(bootstrap.bearerTokenEnvVar)}, http_headers=${headerTable}}`,
    // Keep the explicit URL override visible for diagnostics; the complete
    // table above has already removed the persisted stdio transport.
    '-c', `mcp_servers.forge.url=${JSON.stringify(bootstrap.url)}`,
    ...externalArgs,
  ];
}

export function claudeMcpConfigArgs(
  bootstrap: ProviderMcpBootstrap,
  options?: ProviderMcpBootstrapArgsOptions,
): string[] {
  // Claude expands env references in HTTP MCP headers. Never put a secret in
  // argv, persisted config, or diagnostics; the child receives it in env.
  const headers = {
    'Authorization': `Bearer \${${bootstrap.bearerTokenEnvVar}}`,
    'X-Forge-Forwarded-Principal-Id': bootstrap.principalId,
    'X-Forge-Forwarded-Session-Id': bootstrap.sessionId,
    'X-Forge-Forwarded-Controller-Type': 'claude',
  };
  const mcpServers: Record<string, unknown> = {};
  if (options?.includeExternalMcpServers !== false && bootstrap.externalMcpServers) {
    for (const server of bootstrap.externalMcpServers) {
      if (!server.enabled || server.id === 'forge') continue;
      if (server.transport === 'http' && server.url) {
        const serverHeaders: Record<string, string> = { ...(server.headers ?? {}) };
        const hasAuthHeader = Object.keys(serverHeaders).some((k) => k.toLowerCase() === 'authorization');
        const bearerEnvVar = resolveEffectiveBearerTokenEnvVar(server, bootstrap.env);
        if (bearerEnvVar && !hasAuthHeader) {
          serverHeaders.Authorization = `Bearer \${${bearerEnvVar}}`;
        }
        mcpServers[server.id] = {
          type: 'http',
          url: server.url,
          ...(Object.keys(serverHeaders).length > 0 ? { headers: serverHeaders } : {}),
        };
      } else if (server.transport === 'stdio' && server.command) {
        const envMap =
          server.envKeys && server.envKeys.length > 0
            ? Object.fromEntries(server.envKeys.map((key) => [key, `\${${key}}`]))
            : undefined;
        mcpServers[server.id] = {
          type: 'stdio',
          command: server.command,
          ...(server.args && server.args.length > 0 ? { args: server.args } : {}),
          ...(envMap ? { env: envMap } : {}),
        };
      }
    }
  }
  // Canonical Forge runtime MCP is always written last so external entries can never shadow it.
  mcpServers.forge = { type: 'http', url: bootstrap.url, headers };
  return [
    '--strict-mcp-config',
    '--mcp-config', JSON.stringify({ mcpServers }),
  ];
}
