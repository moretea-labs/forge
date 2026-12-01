import type { McpToolDefinition } from '../../packages/protocols/mcp/tool-contract';

export interface McpToolNamingConfig {
  prefix: string;
  environment: string;
  descriptionPrefix: string;
}

const DEFAULT_ENVIRONMENT_DESCRIPTION_PREFIXES: Record<string, string> = {
  mac: '[Forge Mac / macOS - PRIMARY] Default environment for development tasks. ',
  macos: '[Forge Mac / macOS - PRIMARY] Default environment for development tasks. ',
  darwin: '[Forge Mac / macOS - PRIMARY] Default environment for development tasks. ',
  wsl: '[Forge WSL / Linux-WSL - SECONDARY] ONLY use when the user explicitly asks for WSL or Windows. NEVER use as a fallback for macOS tasks. ',
  windows: '[Forge Windows - SECONDARY] ONLY use when the user explicitly asks for Windows. NEVER use as a fallback for macOS tasks. ',
};

export function resolveMcpToolNamingConfig(env: NodeJS.ProcessEnv = process.env): McpToolNamingConfig {
  const prefix = (env.FORGE_MCP_TOOL_PREFIX ?? '').trim();
  const environment = (env.FORGE_MCP_ENV ?? '').trim().toLowerCase();
  const explicitDescriptionPrefix = (env.FORGE_MCP_TOOL_DESCRIPTION_PREFIX ?? '').trim();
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
  if (!config.prefix || name.startsWith(config.prefix)) return name;
  return `${config.prefix}${name}`;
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
