import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertValidExternalMcpServerId,
  validateExternalMcpServerConfig,
  type ExternalMcpServerConfig,
} from '../../../packages/protocols/client/external-mcp-contract';
import { resolveExtensionsRoot } from './store';

export interface ExternalMcpRegistryState {
  schemaVersion: 1;
  servers: ExternalMcpServerConfig[];
}

export type UpsertExternalMcpServerInput = Omit<
  ExternalMcpServerConfig,
  'schemaVersion' | 'updatedAt' | 'requireHumanConfirmationForMutations'
> & {
  schemaVersion?: 1;
  requireHumanConfirmationForMutations?: boolean;
  updatedAt?: string;
};

function externalMcpRegistryPath(controllerHome?: string): string {
  return join(resolveExtensionsRoot(controllerHome), 'mcp-servers.json');
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function loadRegistry(controllerHome?: string): ExternalMcpRegistryState {
  const path = externalMcpRegistryPath(controllerHome);
  if (!existsSync(path)) {
    return { schemaVersion: 1, servers: [] };
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ExternalMcpRegistryState>;
  return {
    schemaVersion: 1,
    servers: Array.isArray(parsed.servers) ? parsed.servers : [],
  };
}

function saveRegistry(state: ExternalMcpRegistryState, controllerHome?: string): void {
  writeJsonAtomic(externalMcpRegistryPath(controllerHome), state);
}

export function listExternalMcpServers(
  controllerHome?: string,
  options?: { enabledOnly?: boolean },
): ExternalMcpServerConfig[] {
  const servers = loadRegistry(controllerHome).servers;
  return options?.enabledOnly ? servers.filter((server) => server.enabled) : servers;
}

export function getExternalMcpServer(
  id: string,
  controllerHome?: string,
): ExternalMcpServerConfig | undefined {
  assertValidExternalMcpServerId(id);
  const normalizedId = id.trim();
  return loadRegistry(controllerHome).servers.find((server) => server.id === normalizedId);
}

export function upsertExternalMcpServer(
  input: UpsertExternalMcpServerInput,
  controllerHome?: string,
): ExternalMcpServerConfig {
  const normalized: ExternalMcpServerConfig = {
    schemaVersion: 1,
    id: input.id.trim(),
    title: input.title.trim(),
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    enabled: input.enabled,
    transport: input.transport,
    ...(input.transport === 'http'
      ? {
          url: input.url?.trim(),
          ...(input.bearerTokenEnvVar?.trim() ? { bearerTokenEnvVar: input.bearerTokenEnvVar.trim() } : {}),
          ...(input.bearerTokenFile?.path?.trim()
            ? {
                bearerTokenFile: {
                  path: input.bearerTokenFile.path.trim(),
                  ...(input.bearerTokenFile.jsonKey?.trim()
                    ? { jsonKey: input.bearerTokenFile.jsonKey.trim() }
                    : {}),
                },
              }
            : {}),
          ...(input.headers && Object.keys(input.headers).length > 0 ? { headers: { ...input.headers } } : {}),
          oauthSupported: input.oauthSupported ?? Boolean(input.url?.trim().startsWith('https://')),
        }
      : {
          command: input.command?.trim(),
          ...(input.args && input.args.length > 0 ? { args: [...input.args] } : {}),
          ...(input.envKeys && input.envKeys.length > 0 ? { envKeys: [...new Set(input.envKeys.map((k) => k.trim()))] } : {}),
        }),
    requireHumanConfirmationForMutations: input.requireHumanConfirmationForMutations ?? true,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  };

  validateExternalMcpServerConfig(normalized);

  const registry = loadRegistry(controllerHome);
  const index = registry.servers.findIndex((item) => item.id === normalized.id);
  if (index >= 0) {
    registry.servers[index] = normalized;
  } else {
    registry.servers.push(normalized);
  }
  saveRegistry(registry, controllerHome);
  return normalized;
}

export function setExternalMcpServerEnabled(
  id: string,
  enabled: boolean,
  controllerHome?: string,
): ExternalMcpServerConfig {
  assertValidExternalMcpServerId(id);
  const normalizedId = id.trim();
  const registry = loadRegistry(controllerHome);
  const existing = registry.servers.find((item) => item.id === normalizedId);
  if (!existing) {
    throw new Error(`EXTERNAL_MCP_SERVER_NOT_FOUND: ${normalizedId}`);
  }
  const updated: ExternalMcpServerConfig = {
    ...existing,
    enabled,
    updatedAt: new Date().toISOString(),
  };
  validateExternalMcpServerConfig(updated);
  registry.servers = registry.servers.map((item) => (item.id === normalizedId ? updated : item));
  saveRegistry(registry, controllerHome);
  return updated;
}

export function removeExternalMcpServer(
  id: string,
  controllerHome?: string,
): { removed: boolean } {
  assertValidExternalMcpServerId(id);
  const normalizedId = id.trim();
  const registry = loadRegistry(controllerHome);
  const nextServers = registry.servers.filter((item) => item.id !== normalizedId);
  const removed = nextServers.length !== registry.servers.length;
  if (removed) {
    saveRegistry({ schemaVersion: 1, servers: nextServers }, controllerHome);
  }
  return { removed };
}
