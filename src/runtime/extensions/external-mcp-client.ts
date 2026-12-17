import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type {
  ExternalMcpBearerTokenFileRef,
  ExternalMcpServerConfig,
} from '../../../packages/protocols/client/external-mcp-contract';
import { getExternalMcpServer } from './external-mcp-store';

export interface ExternalMcpToolSummary {
  name: string;
  description?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  inputSchema?: Record<string, unknown>;
}

export interface ListExternalMcpToolsResult {
  id: string;
  totalCount: number;
  tools: ExternalMcpToolSummary[];
}

export interface CallExternalMcpToolInput {
  id: string;
  toolName: string;
  arguments?: Record<string, unknown>;
  humanApprovalConfirmed?: boolean;
  controllerHome?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CallExternalMcpToolResult {
  id: string;
  toolName: string;
  readOnly: boolean;
  isError: boolean;
  content: unknown;
  structuredContent?: unknown;
}

function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function readJsonDotPath(root: unknown, dotPath: string): string | undefined {
  let current: unknown = root;
  for (const segment of dotPath.split('.').map((s) => s.trim()).filter(Boolean)) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === 'string' && current.trim() ? current.trim() : undefined;
}

export function resolveExternalMcpBearerToken(
  server: ExternalMcpServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (server.bearerTokenEnvVar?.trim()) {
    const fromEnv = env[server.bearerTokenEnvVar.trim()]?.trim();
    if (fromEnv) return fromEnv;
  }
  const fileRef: ExternalMcpBearerTokenFileRef | undefined = server.bearerTokenFile;
  if (fileRef?.path?.trim()) {
    const resolvedPath = expandHomePath(fileRef.path);
    const raw = readFileSync(resolvedPath, 'utf8').trim();
    if (!raw) return undefined;
    if (fileRef.jsonKey?.trim()) {
      const parsed = JSON.parse(raw) as unknown;
      return readJsonDotPath(parsed, fileRef.jsonKey.trim());
    }
    return raw;
  }
  return undefined;
}

function buildHttpHeaders(
  server: ExternalMcpServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (server.headers) {
    for (const [key, value] of Object.entries(server.headers)) {
      headers[key] = value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, name: string) => env[name] ?? '');
    }
  }
  if (!headers.Authorization && !headers.authorization) {
    const token = resolveExternalMcpBearerToken(server, env);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

async function withExternalMcpClient<T>(
  id: string,
  controllerHome: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  fn: (client: Client, server: ExternalMcpServerConfig) => Promise<T>,
): Promise<T> {
  const server = getExternalMcpServer(id, controllerHome);
  if (!server) {
    throw new Error(`EXTERNAL_MCP_SERVER_NOT_FOUND: ${id}`);
  }
  if (!server.enabled) {
    throw new Error(`EXTERNAL_MCP_SERVER_DISABLED: ${id}`);
  }
  if (server.transport !== 'http' || !server.url) {
    throw new Error(`EXTERNAL_MCP_DIRECT_TRANSPORT_UNSUPPORTED: ${id} (${server.transport})`);
  }

  const headers = buildHttpHeaders(server, env ?? process.env);
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
  });
  const client = new Client({ name: 'forge', version: '1.10.24' });
  await client.connect(transport);
  try {
    return await fn(client, server);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function listExternalMcpTools(
  id: string,
  controllerHome?: string,
  options?: { filter?: string; limit?: number; env?: NodeJS.ProcessEnv },
): Promise<ListExternalMcpToolsResult> {
  return withExternalMcpClient(id, controllerHome, options?.env, async (client) => {
    const listed = await client.listTools();
    const filter = options?.filter?.trim().toLowerCase();
    const filtered = filter
      ? listed.tools.filter(
          (tool) =>
            tool.name.toLowerCase().includes(filter) ||
            (tool.description ?? '').toLowerCase().includes(filter),
        )
      : listed.tools;
    const limit = Math.max(1, Math.min(options?.limit ?? 50, 200));
    return {
      id,
      totalCount: filtered.length,
      tools: filtered.slice(0, limit).map((tool) => ({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.annotations?.readOnlyHint !== undefined
          ? { readOnlyHint: tool.annotations.readOnlyHint }
          : {}),
        ...(tool.annotations?.destructiveHint !== undefined
          ? { destructiveHint: tool.annotations.destructiveHint }
          : {}),
        ...(tool.inputSchema ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}),
      })),
    };
  });
}

export async function callExternalMcpTool(
  input: CallExternalMcpToolInput,
): Promise<CallExternalMcpToolResult> {
  const toolName = input.toolName.trim();
  if (!toolName) {
    throw new Error('EXTERNAL_MCP_TOOL_NAME_REQUIRED');
  }
  return withExternalMcpClient(input.id, input.controllerHome, input.env, async (client, server) => {
    const listed = await client.listTools();
    const descriptor = listed.tools.find((tool) => tool.name === toolName);
    if (!descriptor) {
      throw new Error(`EXTERNAL_MCP_TOOL_NOT_FOUND: ${server.id}.${toolName}`);
    }
    const isReadOnly = descriptor.annotations?.readOnlyHint === true;
    if (!isReadOnly && server.requireHumanConfirmationForMutations && input.humanApprovalConfirmed !== true) {
      throw new Error(
        `EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED: ${server.id}.${toolName} requires humanApprovalConfirmed=true`,
      );
    }
    const response = await client.callTool({
      name: toolName,
      arguments: input.arguments ?? {},
    });
    return {
      id: server.id,
      toolName,
      readOnly: isReadOnly,
      isError: response.isError === true,
      content: response.content,
      ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent } : {}),
    };
  });
}
