import fs from 'node:fs';
import path from 'node:path';
import type { McpToolDefinition } from '../../packages/protocols/mcp/tool-contract';
import { applyRuntimeMcpToolNamePrefix } from '../../src/runtime/shared/mcp-tool-name';

export interface McpToolNamingConfig {
  prefix: string;
  environment: string;
  descriptionPrefix: string;
}

interface PersistedMcpNamingFile {
  toolPrefix?: unknown;
  env?: unknown;
  descriptionPrefix?: unknown;
}

const DEFAULT_ENVIRONMENT_DESCRIPTION_PREFIXES: Record<string, string> = {
  mac: '[Forge Mac / macOS - PRIMARY] Default environment for development tasks. ',
  macos: '[Forge Mac / macOS - PRIMARY] Default environment for development tasks. ',
  darwin: '[Forge Mac / macOS - PRIMARY] Default environment for development tasks. ',
  wsl: '[Forge WSL / Linux-WSL - SECONDARY] ONLY use when the user explicitly asks for WSL or Windows. NEVER use as a fallback for macOS tasks. ',
  windows:
    '[Forge Windows - SECONDARY] ONLY use when the user explicitly asks for Windows. NEVER use as a fallback for macOS tasks. ',
};

function readPersistedMcpNamingFile(env: NodeJS.ProcessEnv): PersistedMcpNamingFile {
  const controllerHome = (env.FORGE_CONTROLLER_HOME ?? '').trim();
  if (!controllerHome) return {};
  try {
    const filePath = path.join(controllerHome, 'mcp', 'naming.json');
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as PersistedMcpNamingFile) : {};
  } catch {
    return {};
  }
}

export function resolveMcpToolNamingConfig(env: NodeJS.ProcessEnv = process.env): McpToolNamingConfig {
  const persisted = readPersistedMcpNamingFile(env);
  const envPrefix = env.FORGE_MCP_TOOL_PREFIX;
  const prefix = (
    envPrefix !== undefined ? envPrefix : typeof persisted.toolPrefix === 'string' ? persisted.toolPrefix : ''
  ).trim();
  const envEnvironment = env.FORGE_MCP_ENV;
  const environment = (
    envEnvironment !== undefined ? envEnvironment : typeof persisted.env === 'string' ? persisted.env : ''
  )
    .trim()
    .toLowerCase();
  const envDescPrefix = env.FORGE_MCP_TOOL_DESCRIPTION_PREFIX;
  const explicitDescriptionPrefix = (
    envDescPrefix !== undefined
      ? envDescPrefix
      : typeof persisted.descriptionPrefix === 'string'
        ? persisted.descriptionPrefix
        : ''
  ).trim();
  let descriptionPrefix = '';
  if (explicitDescriptionPrefix) {
    descriptionPrefix = `${explicitDescriptionPrefix} `;
  } else if (environment) {
    descriptionPrefix = DEFAULT_ENVIRONMENT_DESCRIPTION_PREFIXES[environment] ?? `[Forge ${environment}] `;
  }
  return {
    prefix,
    environment,
    descriptionPrefix,
  };
}

export function applyMcpToolNamePrefix(
  name: string,
  config: McpToolNamingConfig = resolveMcpToolNamingConfig(),
): string {
  return applyRuntimeMcpToolNamePrefix(name, config.prefix);
}

export function stripMcpToolNamePrefix(
  name: string,
  config: McpToolNamingConfig = resolveMcpToolNamingConfig(),
): string {
  if (!config.prefix || !name.startsWith(config.prefix)) return name;
  return name.slice(config.prefix.length);
}

export function applyMcpToolNaming(
  definition: McpToolDefinition,
  config: McpToolNamingConfig = resolveMcpToolNamingConfig(),
): McpToolDefinition {
  if (!config.prefix && !config.descriptionPrefix) return definition;
  const nextName = applyMcpToolNamePrefix(definition.name, config);
  const baseDescription = definition.description ?? '';
  const nextDescription =
    config.descriptionPrefix && !baseDescription.startsWith(config.descriptionPrefix)
      ? `${config.descriptionPrefix}${baseDescription}`
      : definition.description;
  return {
    ...definition,
    name: nextName,
    ...(nextDescription !== undefined ? { description: nextDescription } : {}),
  };
}
