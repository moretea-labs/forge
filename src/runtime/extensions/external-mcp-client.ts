import { accessSync, constants, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  assertValidExternalMcpHttpUrl,
  type ExternalMcpBearerTokenFileRef,
  type ExternalMcpServerConfig,
} from '../../../packages/protocols/client/external-mcp-contract';
import { executeGovernedEffect, type EffectClass } from '../effects/broker';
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
  repoId?: string;
  requestId?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface CallExternalMcpToolResult {
  id: string;
  toolName: string;
  readOnly: boolean;
  isError: boolean;
  content: unknown;
  structuredContent?: unknown;
  receiptId?: string;
  replayed?: boolean;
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

interface BearerTokenInspection {
  configured: boolean;
  present: boolean;
  source?: 'env' | 'file';
  missingEnvVar?: string;
  fileFailureReason?: 'token_file_unreadable' | 'token_file_empty' | 'token_file_invalid_json' | 'token_json_key_missing';
}

function inspectExternalMcpBearerToken(
  server: ExternalMcpServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): { token?: string; inspection: BearerTokenInspection } {
  const envVarName = server.bearerTokenEnvVar?.trim() || undefined;
  const fileRef: ExternalMcpBearerTokenFileRef | undefined = server.bearerTokenFile;
  const hasFileRef = Boolean(fileRef?.path?.trim());
  const configured = Boolean(envVarName || hasFileRef);

  if (envVarName) {
    const fromEnv = env[envVarName]?.trim();
    if (fromEnv) {
      return {
        token: fromEnv,
        inspection: { configured: true, present: true, source: 'env' },
      };
    }
  }

  let fileFailureReason: BearerTokenInspection['fileFailureReason'];
  if (hasFileRef && fileRef) {
    const resolvedPath = expandHomePath(fileRef.path);
    let raw: string;
    try {
      raw = readFileSync(resolvedPath, 'utf8').trim();
    } catch {
      fileFailureReason = 'token_file_unreadable';
      raw = '';
    }
    if (!fileFailureReason) {
      if (!raw) {
        fileFailureReason = 'token_file_empty';
      } else if (fileRef.jsonKey?.trim()) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          const extracted = readJsonDotPath(parsed, fileRef.jsonKey.trim());
          if (extracted) {
            return {
              token: extracted,
              inspection: { configured: true, present: true, source: 'file' },
            };
          }
          fileFailureReason = 'token_json_key_missing';
        } catch {
          fileFailureReason = 'token_file_invalid_json';
        }
      } else {
        return {
          token: raw,
          inspection: { configured: true, present: true, source: 'file' },
        };
      }
    }
  }

  return {
    inspection: {
      configured,
      present: false,
      ...(envVarName ? { missingEnvVar: envVarName } : {}),
      ...(fileFailureReason ? { fileFailureReason } : {}),
    },
  };
}

export function resolveExternalMcpBearerToken(
  server: ExternalMcpServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return inspectExternalMcpBearerToken(server, env).token;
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

const DEFAULT_EXTERNAL_MCP_TIMEOUT_MS = 15_000;
const MIN_EXTERNAL_MCP_TIMEOUT_MS = 250;
const MAX_EXTERNAL_MCP_TIMEOUT_MS = 120_000;

const STDIO_SAFE_BASE_ENV_KEYS =
  process.platform === 'win32'
    ? [
        'APPDATA',
        'COMSPEC',
        'HOMEDRIVE',
        'HOMEPATH',
        'LOCALAPPDATA',
        'PATH',
        'Path',
        'PATHEXT',
        'PROCESSOR_ARCHITECTURE',
        'PROGRAMFILES',
        'SYSTEMDRIVE',
        'SYSTEMROOT',
        'TEMP',
        'TMP',
        'USERNAME',
        'USERPROFILE',
      ]
    : ['HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'];

export function buildExternalMcpStdioEnv(
  server: ExternalMcpServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of STDIO_SAFE_BASE_ENV_KEYS) {
    const value = env[key];
    if (typeof value === 'string' && !value.startsWith('()')) {
      result[key] = value;
    }
  }
  for (const rawKey of server.envKeys ?? []) {
    const key = rawKey.trim();
    if (!key) continue;
    const value = env[key];
    if (typeof value === 'string' && !value.startsWith('()')) {
      result[key] = value;
    }
  }
  return result;
}

function resolveExternalMcpTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return DEFAULT_EXTERNAL_MCP_TIMEOUT_MS;
  }
  return Math.max(MIN_EXTERNAL_MCP_TIMEOUT_MS, Math.min(Math.round(timeoutMs), MAX_EXTERNAL_MCP_TIMEOUT_MS));
}

async function withExternalMcpClient<T>(
  id: string,
  controllerHome: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs: number | undefined,
  fn: (
    client: Client,
    server: ExternalMcpServerConfig,
    ctx: { signal: AbortSignal; timeoutMs: number },
  ) => Promise<T>,
): Promise<T> {
  const server = getExternalMcpServer(id, controllerHome);
  if (!server) {
    throw new Error(`EXTERNAL_MCP_SERVER_NOT_FOUND: ${id}`);
  }
  if (!server.enabled) {
    throw new Error(`EXTERNAL_MCP_SERVER_DISABLED: ${id}`);
  }

  const sourceEnv = env ?? process.env;
  const resolvedTimeoutMs = resolveExternalMcpTimeoutMs(timeoutMs);
  const controller = new AbortController();

  let transport: StreamableHTTPClientTransport | StdioClientTransport;
  let stdioTransport: StdioClientTransport | undefined;

  if (server.transport === 'http') {
    if (!server.url) {
      throw new Error(`EXTERNAL_MCP_DIRECT_TRANSPORT_UNSUPPORTED: ${id} (${server.transport})`);
    }
    const headers = buildHttpHeaders(server, sourceEnv);
    transport = new StreamableHTTPClientTransport(assertValidExternalMcpHttpUrl(server.url), {
      requestInit: {
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        signal: controller.signal,
      },
    });
  } else if (server.transport === 'stdio') {
    const command = server.command?.trim() ?? '';
    if (!command) {
      throw new Error(`EXTERNAL_MCP_COMMAND_REQUIRED: ${id}`);
    }
    const stdioEnv = buildExternalMcpStdioEnv(server, sourceEnv);
    stdioTransport = new StdioClientTransport({
      command,
      args: server.args ?? [],
      env: stdioEnv,
      stderr: 'pipe',
    });
    // Drain child stderr so verbose MCP servers never block on a full pipe buffer.
    stdioTransport.stderr?.on('data', () => {});
    transport = stdioTransport;
  } else {
    throw new Error(`EXTERNAL_MCP_DIRECT_TRANSPORT_UNSUPPORTED: ${id} (${String(server.transport)})`);
  }

  const client = new Client({ name: 'forge', version: '1.10.24' });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const timeoutError = new Error(
        `EXTERNAL_MCP_REQUEST_TIMEOUT: ${server.id} exceeded ${resolvedTimeoutMs}ms`,
      );
      controller.abort(timeoutError);
      reject(timeoutError);
    }, resolvedTimeoutMs);
    timer.unref?.();
  });

  const workPromise = (async () => {
    await client.connect(transport);
    return await fn(client, server, { signal: controller.signal, timeoutMs: resolvedTimeoutMs });
  })();
  // Prevent unhandled rejections if timeout wins the race while teardown cancels in-flight RPCs.
  workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    const childPid = stdioTransport?.pid ?? null;
    if (timedOut && childPid !== null) {
      try {
        process.kill(childPid, 'SIGTERM');
      } catch {}
    }
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    if (childPid !== null) {
      try {
        process.kill(childPid, 0);
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {}
      } catch {
        // Child process already exited.
      }
    }
  }
}

export async function listExternalMcpTools(
  id: string,
  controllerHome?: string,
  options?: { filter?: string; limit?: number; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<ListExternalMcpToolsResult> {
  return withExternalMcpClient(id, controllerHome, options?.env, options?.timeoutMs, async (client, _server, ctx) => {
    const listed = await client.listTools(undefined, { signal: ctx.signal, timeout: ctx.timeoutMs });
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
  return withExternalMcpClient(
    input.id,
    input.controllerHome,
    input.env,
    input.timeoutMs,
    async (client, server, ctx) => {
      const listed = await client.listTools(undefined, { signal: ctx.signal, timeout: ctx.timeoutMs });
      const descriptor = listed.tools.find((tool) => tool.name === toolName);
      if (!descriptor) {
        throw new Error(`EXTERNAL_MCP_TOOL_NOT_FOUND: ${server.id}.${toolName}`);
      }
      const isReadOnly = descriptor.annotations?.readOnlyHint === true;
      const isDestructive = descriptor.annotations?.destructiveHint === true;
      const effectClass: EffectClass = isReadOnly ? 'readonly' : isDestructive ? 'destructive' : 'remote_write';
      const governed = await executeGovernedEffect({
        controllerHome: input.controllerHome,
        repoId: input.repoId,
        providerKind: 'external_mcp',
        providerId: server.id,
        actionId: toolName,
        requestId: input.requestId,
        readOnly: isReadOnly,
        effectClass,
        requireHumanConfirmation: !isReadOnly && server.requireHumanConfirmationForMutations,
        humanApprovalConfirmed: input.humanApprovalConfirmed,
        confirmationErrorMessage: `EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED: ${server.id}.${toolName} requires humanApprovalConfirmed=true`,
        argumentsSummary: input.arguments ?? {},
        origin: { surface: 'external_mcp', actor: server.id, correlationId: input.requestId },
        execute: async () => {
          const response = await client.callTool(
            {
              name: toolName,
              arguments: input.arguments ?? {},
            },
            { signal: ctx.signal, timeout: ctx.timeoutMs },
          );
          return {
            isError: response.isError === true,
            content: response.content,
            ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent } : {}),
          };
        },
      });
      return {
        id: server.id,
        toolName,
        readOnly: isReadOnly,
        isError: governed.data.isError,
        content: governed.data.content,
        ...(governed.data.structuredContent !== undefined
          ? { structuredContent: governed.data.structuredContent }
          : {}),
        ...(governed.receiptId ? { receiptId: governed.receiptId } : {}),
        ...(governed.replayed ? { replayed: true } : {}),
      };
    },
  );
}

export type ExternalMcpProbeStatus =
  | 'ready'
  | 'disabled'
  | 'auth_required'
  | 'credential_missing'
  | 'command_missing'
  | 'unreachable'
  | 'error';

export interface ExternalMcpProbeResult {
  id: string;
  transport: ExternalMcpServerConfig['transport'];
  enabled: boolean;
  ok: boolean;
  status: ExternalMcpProbeStatus;
  checkedAt: string;
  latencyMs: number;
  httpStatus?: number;
  oauthChallenge?: boolean;
  toolCount?: number;
  missingEnvKeys?: string[];
  detail?: string;
}

export interface ProbeExternalMcpServerOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  listToolsImpl?: (
    server: ExternalMcpServerConfig,
    headers: Record<string, string>,
    timeoutMs: number,
  ) => Promise<number>;
  resolveCommandImpl?: (command: string, env: NodeJS.ProcessEnv) => boolean;
  now?: () => number;
}

function isExecutableFile(candidatePath: string): boolean {
  try {
    accessSync(candidatePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultResolveCommand(command: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    return isExecutableFile(trimmed);
  }
  const pathValue = env.PATH ?? env.Path ?? '';
  if (!pathValue) return false;
  const extensions =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of pathValue.split(delimiter).filter(Boolean)) {
    for (const ext of extensions) {
      if (isExecutableFile(join(dir, `${trimmed}${ext}`))) {
        return true;
      }
    }
  }
  return false;
}

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization' && Boolean(headers[key]?.trim()));
}

async function defaultListToolsCount(
  server: ExternalMcpServerConfig,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('EXTERNAL_MCP_PROBE_TIMEOUT')), timeoutMs);
  timer.unref?.();
  const transport = new StreamableHTTPClientTransport(new URL(server.url!), {
    requestInit: {
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      signal: controller.signal,
    },
  });
  const client = new Client({ name: 'forge', version: '1.10.24' });
  try {
    await client.connect(transport);
    const listed = await client.listTools(undefined, { signal: controller.signal, timeout: timeoutMs });
    return listed.tools.length;
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

export async function probeExternalMcpServer(
  id: string,
  controllerHome?: string,
  options?: ProbeExternalMcpServerOptions,
): Promise<ExternalMcpProbeResult> {
  const nowFn = options?.now ?? Date.now;
  const startedAt = nowFn();
  const server = getExternalMcpServer(id, controllerHome);
  if (!server) {
    throw new Error(`EXTERNAL_MCP_SERVER_NOT_FOUND: ${id}`);
  }
  const checkedAt = new Date(startedAt).toISOString();
  const latency = () => Math.max(0, Math.round(nowFn() - startedAt));

  if (!server.enabled) {
    return {
      id: server.id,
      transport: server.transport,
      enabled: false,
      ok: false,
      status: 'disabled',
      checkedAt,
      latencyMs: latency(),
      detail: 'External MCP server is disabled.',
    };
  }

  const env = options?.env ?? process.env;

  if (server.transport === 'stdio') {
    const command = server.command?.trim() ?? '';
    const resolveCmd = options?.resolveCommandImpl ?? defaultResolveCommand;
    if (!command || !resolveCmd(command, env)) {
      return {
        id: server.id,
        transport: 'stdio',
        enabled: true,
        ok: false,
        status: 'command_missing',
        checkedAt,
        latencyMs: latency(),
        detail: `Stdio MCP command not found or not executable: ${command || '<empty>'}`,
      };
    }
    const missingEnvKeys = (server.envKeys ?? []).filter((key) => !env[key]?.trim());
    if (missingEnvKeys.length > 0) {
      return {
        id: server.id,
        transport: 'stdio',
        enabled: true,
        ok: false,
        status: 'credential_missing',
        checkedAt,
        latencyMs: latency(),
        missingEnvKeys,
        detail: `Missing required environment variables: ${missingEnvKeys.join(', ')}`,
      };
    }
    return {
      id: server.id,
      transport: 'stdio',
      enabled: true,
      ok: true,
      status: 'ready',
      checkedAt,
      latencyMs: latency(),
      detail: 'Stdio MCP command and declared environment keys are available.',
    };
  }

  if (!server.url) {
    return {
      id: server.id,
      transport: 'http',
      enabled: true,
      ok: false,
      status: 'error',
      checkedAt,
      latencyMs: latency(),
      detail: 'HTTP external MCP server is missing a URL.',
    };
  }

  const timeoutMs = Math.max(500, Math.min(options?.timeoutMs ?? 5_000, 15_000));
  const headers = buildHttpHeaders(server, env);
  const { inspection } = inspectExternalMcpBearerToken(server, env);

  if (inspection.configured && !inspection.present && !hasAuthorizationHeader(headers) && !server.oauthSupported) {
    const missingEnvKeys = inspection.missingEnvVar ? [inspection.missingEnvVar] : undefined;
    const reasons = [
      inspection.missingEnvVar ? `env var ${inspection.missingEnvVar} is unset` : undefined,
      inspection.fileFailureReason ? `token file check failed (${inspection.fileFailureReason})` : undefined,
    ].filter(Boolean);
    return {
      id: server.id,
      transport: 'http',
      enabled: true,
      ok: false,
      status: 'credential_missing',
      checkedAt,
      latencyMs: latency(),
      ...(missingEnvKeys ? { missingEnvKeys } : {}),
      detail: `Configured bearer credential unavailable: ${reasons.join('; ') || 'missing'}`,
    };
  }

  const listToolsCount = options?.listToolsImpl ?? defaultListToolsCount;
  let handshakeError: unknown;
  try {
    const toolCount = await listToolsCount(server, headers, timeoutMs);
    return {
      id: server.id,
      transport: 'http',
      enabled: true,
      ok: true,
      status: 'ready',
      checkedAt,
      latencyMs: latency(),
      toolCount,
      detail: `MCP handshake succeeded (${toolCount} tools).`,
    };
  } catch (error) {
    handshakeError = error;
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(server.url, {
      method: 'POST',
      headers: {
        ...headers,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'forge', version: '1.10.24' },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const wwwAuth = response.headers.get('www-authenticate');
    if (response.status === 401 || response.status === 403) {
      const oauthChallenge = Boolean(wwwAuth || (response.status === 401 && server.oauthSupported));
      return {
        id: server.id,
        transport: 'http',
        enabled: true,
        ok: false,
        status: 'auth_required',
        checkedAt,
        latencyMs: latency(),
        httpStatus: response.status,
        oauthChallenge,
        ...(inspection.missingEnvVar ? { missingEnvKeys: [inspection.missingEnvVar] } : {}),
        detail: oauthChallenge
          ? `HTTP ${response.status} OAuth/auth challenge required.`
          : `HTTP ${response.status} authentication required.`,
      };
    }

    const message = handshakeError instanceof Error ? handshakeError.message : String(handshakeError);
    return {
      id: server.id,
      transport: 'http',
      enabled: true,
      ok: false,
      status: 'error',
      checkedAt,
      latencyMs: latency(),
      httpStatus: response.status,
      detail: `HTTP ${response.status}; MCP handshake failed: ${message.slice(0, 240)}`,
    };
  } catch (probeError) {
    const message = probeError instanceof Error ? probeError.message : String(probeError);
    return {
      id: server.id,
      transport: 'http',
      enabled: true,
      ok: false,
      status: 'unreachable',
      checkedAt,
      latencyMs: latency(),
      detail: `External MCP endpoint unreachable: ${message.slice(0, 240)}`,
    };
  }
}
