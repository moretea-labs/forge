import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import { ServerResponse } from 'http';
import { performance } from 'perf_hooks';
import { existsSync, watch } from 'fs';
import { dirname } from 'path';
import express, { type Request, type Response, type NextFunction } from 'express';
import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
  type NodeMcpRequestHandler,
} from '@modelcontextprotocol/node';
import { createMcpHandler, isLegacyRequest, type McpRequestContext } from '@modelcontextprotocol/server';
import { InvalidTokenError } from '@modelcontextprotocol/server-legacy/auth';
import {
  buildMultiRepositoryToolDefinitions,
  createCanonicalRuntimeProxy,
  createMcpToolContext,
  createForgeMcpServerFromContext,
  readCanonicalRuntimeToolSchema,
  type CanonicalRuntimeProxy,
  type CanonicalRuntimeToolSchema,
  type McpServerOptions,
} from '../server';
import {
  loadMcpServiceLocalConfig,
  mcpServiceOAuthTokenStorePath,
  parseMcpHttpAuthMode,
  readMcpServiceBearerToken,
  readMcpServiceOAuthPassphrase,
  type McpHttpAuthMode,
} from '../auth';
import { createMcpOAuthProvider, McpOAuthTokenStore } from '../oauth';
import { resolveMcpRepoRoot } from '../repo';
import { resolveControllerHome } from '../../../src/effects/controller-home';
import { readRuntimeGeneration } from '../../../src/runtime/control-plane/runtime-generation';
import { recordMcpHttpTransportSpan, recordMcpTransportEvent } from '../../../src/runtime/diagnostics/mcp-timing';
import { readRuntimeStatusSnapshot, runtimeStatusPath } from '../../../src/runtime/root/status';
import { mcpSessionLookupError } from '../../../src/runtime/shared/mcp-session-errors';
import { registerForgeDispatchHttpRoutes } from './dispatch-http';
export { mcpSessionLookupError };
export type { McpSessionLookupErrorResponse } from '../../../src/runtime/shared/mcp-session-errors';
import {
  FORGE_MCP_SCHEMA_VERSION,
  FORGE_TOOL_SURFACE,
  FORGE_VERSION,
} from '../../../src/runtime/shared/runtime-config';
import {
  McpSessionRegistry,
  type ClosableMcpTransport,
  type McpSessionRegistryOptions,
  type McpSessionRoute,
} from './session-registry';
import { getConfiguredPublicOrigin, getPublicOrigin, registerMcpOAuthHttpRoutes } from './oauth-http';
import {
  registerMcpHttpObservationRoutes,
  type McpAuthFailureEvent,
  type McpAuthFailureSnapshot,
} from './http-observation';
import { drainMcpPosts, reconcileActiveMcpPosts } from './http-post-lifecycle';
import { RUNTIME_MCP_CUTOVER_OUTCOME_UNKNOWN } from '../../../src/runtime/root/mcp-transport';
import { packageConnectorCutoverDrainIsActive } from '../../../src/runtime/root/package-connector-service';
export { isAllowedMcpOAuthRedirectUri, isIncompleteOAuthAuthorizeRequest } from './oauth-http';
import {
  connectionIdentity,
  ensureForgeInstanceIdentity,
  principal,
  type ForgeInstanceIdentity,
  type Principal,
} from '../../../packages/kernel/identity/api/index';

export interface McpHttpOptions extends McpServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  auth?: string;
}

function bearerFromRequest(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function principalIdentityFromRequest(req: Request): Principal {
  const auth = (req as unknown as { auth?: { clientId?: string } }).auth;
  if (auth?.clientId?.trim()) return principal(`oauth-client:${auth.clientId.trim()}`, 'oauth_client', 'mcp-oauth');
  return bearerFromRequest(req)
    ? principal('mcp-bearer-client', 'bearer_client', 'mcp-bearer')
    : principal('controller-http-client', 'controller', 'mcp-http');
}

function principalFromRequest(req: Request): string {
  return principalIdentityFromRequest(req).principalId;
}

export function isAuthorizedMcpHttpRequest(req: Request, expectedToken: string | null): boolean {
  if (!expectedToken) return false;
  return bearerFromRequest(req) === expectedToken;
}

function rawBodyToJson(body: Buffer): unknown | undefined {
  if (body.length === 0) return undefined;
  return JSON.parse(body.toString('utf-8'));
}

function isInitializeRequest(body: unknown): boolean {
  return typeof body === 'object' && body !== null && (body as Record<string, unknown>).method === 'initialize';
}

function initializeClientIdentity(req: Request, body: unknown, route: McpSessionRoute, principalId: string): string {
  const params =
    typeof body === 'object' && body !== null
      ? (body as { params?: { clientInfo?: { name?: unknown; version?: unknown } } }).params
      : undefined;
  const clientInfo = params?.clientInfo;
  const clientName =
    typeof clientInfo?.name === 'string' && clientInfo.name.trim() ? clientInfo.name.trim() : 'unknown-client';
  const clientVersion =
    typeof clientInfo?.version === 'string' && clientInfo.version.trim()
      ? clientInfo.version.trim()
      : 'unknown-version';
  const userAgent =
    typeof req.headers['user-agent'] === 'string' && req.headers['user-agent'].trim()
      ? req.headers['user-agent'].trim().slice(0, 160)
      : 'unknown-agent';
  return `${principalId}|${route}|${clientName}/${clientVersion}|${userAgent}`;
}

export function sendMcpSessionLookupError(res: Response, sessionId: string | undefined): void {
  const response = mcpSessionLookupError(sessionId);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Mcp-Session-Reset', 'reinitialize');
  res.setHeader('x-forge-session-reset', 'reinitialize');
  res.status(response.status).json(response.body);
}

export function mcpSessionToolSurfaceFingerprintIsCurrent(
  sessionFingerprint: string | undefined,
  currentFingerprint: string | undefined,
): boolean {
  // Missing metadata is tolerated for compatibility and transient
  // controller-home read failures. Once both sides are known, equality is the
  // schema fence. Runtime generation remains diagnostic-only.
  return !sessionFingerprint || !currentFingerprint || sessionFingerprint === currentFingerprint;
}

export async function resolveMcpSessionCurrentFingerprint(
  publishedFingerprint: string | undefined,
  loadRuntimeFingerprint?: () => Promise<string | undefined>,
): Promise<string | undefined> {
  // Runtime status publishes the exact schema fingerprint observed at session
  // initialization/cutover. Prefer that O(1) fence on the hot path. If the
  // publication is temporarily unavailable, retain the previous fail-safe
  // behavior by asking the Canonical Runtime directly.
  if (publishedFingerprint) return publishedFingerprint;
  return await loadRuntimeFingerprint?.();
}

export function isMcpToolsListRequest(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return (
    messages.length > 0 &&
    messages.every((message) => {
      if (!message || typeof message !== 'object') return false;
      return (message as { method?: unknown }).method === 'tools/list';
    })
  );
}

function sendMcpToolSurfaceReset(
  res: Response,
  sessionFingerprint: string | undefined,
  currentFingerprint: string | undefined,
): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Mcp-Session-Reset', 'reinitialize');
  res.setHeader('x-forge-session-reset', 'reinitialize');
  res.setHeader('x-forge-session-reset-reason', 'tool_surface_changed');
  res.status(404).json({
    error: 'session_not_found',
    code: 'MCP_TOOL_SURFACE_CHANGED',
    message: 'MCP Runtime tool surface changed; initialize a new session so tools/list is refreshed.',
    recoverable: true,
    action: 'reinitialize',
    previousFingerprint: sessionFingerprint,
    currentFingerprint,
  });
}

/**
 * A schema-fenced transport cannot be reused after the reset response. Delay
 * retirement until Express has flushed the reconnect instruction, then release
 * its session-local state. Execution identity is Controller-owned, not transport-owned.
 */
function retireAfterToolSurfaceReset(res: Response, registry: HttpSessionRegistry, sessionId: string): void {
  let retired = false;
  const retire = (): void => {
    if (retired) return;
    retired = true;
    void registry.close(sessionId, 'tool_surface_changed');
  };
  res.once('finish', retire);
  res.once('close', retire);
}

export function mcpRequestError(error: unknown) {
  const rawMessage = error instanceof Error ? error.message : String(error);
  if (rawMessage.includes(RUNTIME_MCP_CUTOVER_OUTCOME_UNKNOWN)) {
    return {
      status: 503 as const,
      body: {
        error: 'runtime_cutover_outcome_unknown' as const,
        code: RUNTIME_MCP_CUTOVER_OUTCOME_UNKNOWN,
        message:
          'The Canonical Runtime changed after this request was admitted. Reconcile the original request/effect identity before retrying.',
        recoverable: true as const,
        retryable: false as const,
        sessionPreserved: true as const,
        action: 'reconcile' as const,
      },
    };
  }
  const transient =
    /(?:\b502\b|\b503\b|\b429\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|CANONICAL_RUNTIME_TIMEOUT|server_busy|session_capacity|gateway)/i.test(
      rawMessage,
    );
  // An HTTP/transport exception is not proof that an admitted operation failed
  // before dispatch. Preserve its identity for reconciliation, regardless of
  // whether the observation failure itself appears transient.
  return {
    status: (transient ? 503 : 500) as 500 | 503,
    body: {
      error: 'request_failed' as const,
      code: (transient ? 'MCP_TRANSIENT_FAILURE' : 'MCP_REQUEST_FAILED') as
        | 'MCP_TRANSIENT_FAILURE'
        | 'MCP_REQUEST_FAILED',
      message:
        'The MCP response could not be observed. Reconcile the original request or Process identity before retrying.',
      recoverable: true as const,
      retryable: false as const,
      executionOutcome: 'unknown' as const,
      sessionPreserved: true as const,
      action: 'reconcile' as const,
    },
  };
}

export function sendMcpRequestError(res: Response, error: unknown): void {
  const response = mcpRequestError(error);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('x-forge-session-preserved', 'true');
  res.status(response.status).json(response.body);
}

function sendBearerUnauthorized(res: Response, description: string, hasConfiguredToken: boolean): void {
  res.setHeader('www-authenticate', 'Bearer realm="forge-mcp"');
  res.status(hasConfiguredToken ? 401 : 503).json({
    error: hasConfiguredToken ? 'unauthorized' : 'auth_not_configured',
    message: description,
  });
}

function sendOAuthUnauthorized(
  req: Request,
  res: Response,
  description: string,
  configuredOrigin: string | undefined,
  resourcePath = '/mcp',
): void {
  const resourceMetadataUrl = `${getPublicOrigin(req, configuredOrigin)}/.well-known/oauth-protected-resource${resourcePath}`;
  res.setHeader(
    'www-authenticate',
    `Bearer error="invalid_token", error_description="${description}", resource_metadata="${resourceMetadataUrl}"`,
  );
  res.status(401).json({ error: 'invalid_token', message: description });
}

function requireMcpHttpAuth(
  mode: McpHttpAuthMode,
  bearerToken: string | null,
  provider: ReturnType<typeof createMcpOAuthProvider> | null,
  configuredOrigin: string | undefined,
  resourcePath = '/mcp',
  onAuthFailure?: (failure: Omit<McpAuthFailureEvent, 'at'>) => void,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (mode === 'none') {
      next();
      return;
    }

    if (mode === 'bearer') {
      if (!isAuthorizedMcpHttpRequest(req, bearerToken)) {
        onAuthFailure?.({
          mode: 'bearer',
          reason: !bearerToken
            ? 'credentials_unavailable'
            : typeof req.headers.authorization === 'string'
              ? 'invalid_authorization'
              : 'missing_authorization',
          route: resourcePath,
        });
        sendBearerUnauthorized(
          res,
          bearerToken ? 'Missing or invalid Authorization header' : 'Bearer token is not configured',
          Boolean(bearerToken),
        );
        return;
      }
      next();
      return;
    }

    if (isAuthorizedMcpHttpRequest(req, bearerToken)) {
      next();
      return;
    }

    const token = bearerFromRequest(req);
    if (!token || !provider) {
      onAuthFailure?.({
        mode: 'oauth',
        reason: token ? 'credentials_unavailable' : 'missing_authorization',
        route: resourcePath,
      });
      sendOAuthUnauthorized(
        req,
        res,
        token ? 'OAuth is not configured' : 'Missing Authorization header',
        configuredOrigin,
        resourcePath,
      );
      return;
    }
    provider
      .verifyAccessToken(token)
      .then((authInfo) => {
        (req as unknown as Record<string, unknown>).auth = authInfo;
        next();
      })
      .catch((error: unknown) => {
        if (error instanceof InvalidTokenError) {
          onAuthFailure?.({ mode: 'oauth', reason: 'invalid_token', route: resourcePath });
          sendOAuthUnauthorized(req, res, error.message, configuredOrigin, resourcePath);
        } else {
          res.status(500).json({ error: 'server_error', message: 'Internal Server Error' });
        }
      });
  };
}

interface McpRuntimeStats {
  initializing: number;
  /** Canonical HTTP POST admission owner; one entry per unfinished response. */
  activePostStartedAt: Map<Response, number>;
  rejectedOverload: number;
  draining?: boolean;
  /** Authentication rejections observed by this Gateway process. */
  authFailures: McpAuthFailureSnapshot;
  /** Bounded stale responses removed from admission because no terminal event arrived. */
  reclaimedStalePosts?: number;
}

function positiveIntegerEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

const MAX_MCP_SESSIONS = positiveIntegerEnv('FORGE_MCP_MAX_SESSIONS', 64);
const MAX_MCP_SESSIONS_PER_PRINCIPAL = positiveIntegerEnv('FORGE_MCP_MAX_SESSIONS_PER_PRINCIPAL', MAX_MCP_SESSIONS);
const MAX_INITIALIZING_SESSIONS = positiveIntegerEnv('FORGE_MCP_MAX_INITIALIZING_SESSIONS', 8);
const MAX_POSTS_PER_SESSION = positiveIntegerEnv('FORGE_MCP_MAX_POSTS_PER_SESSION', 8);
const MAX_ACTIVE_POSTS = positiveIntegerEnv('FORGE_MCP_MAX_ACTIVE_POSTS', 32);
const MCP_SESSION_IDLE_TTL_MS = positiveIntegerEnv('FORGE_MCP_SESSION_IDLE_TTL_MS', 15 * 60_000);
const MCP_STREAM_LEASE_MS = positiveIntegerEnv('FORGE_MCP_STREAM_LEASE_MS', 30 * 60_000);
const MCP_SESSION_ABSOLUTE_LIFETIME_MS = positiveIntegerEnv('FORGE_MCP_SESSION_ABSOLUTE_LIFETIME_MS', 2 * 60 * 60_000);
// Expiry observation stays within a bounded fraction of the shortest configured session lifetime.
const MCP_SESSION_PRUNE_INTERVAL_MS = Math.max(
  25,
  Math.min(
    60_000,
    Math.floor(Math.min(MCP_SESSION_IDLE_TTL_MS, MCP_STREAM_LEASE_MS, MCP_SESSION_ABSOLUTE_LIFETIME_MS) / 4),
  ),
);
const MCP_ACTIVE_POST_STALL_MS = positiveIntegerEnv('FORGE_MCP_ACTIVE_POST_STALL_MS', 10 * 60_000);

function sendMcpGatewayDraining(res: Response): void {
  res.setHeader('retry-after', '1');
  res.status(503).json({
    error: 'gateway_draining',
    code: 'MCP_GATEWAY_DRAINING',
    message: 'Gateway is shutting down; this request was not admitted.',
    recoverable: true,
    retryable: true,
    action: 'reconnect',
  });
}

function sendReleaseCutoverDraining(res: Response): void {
  res.setHeader('retry-after', '1');
  res.status(503).json({
    error: 'release_cutover_draining',
    code: 'MCP_RELEASE_CUTOVER_DRAINING',
    message: 'This Connector is draining admitted MCP requests for a Runtime release cutover; retry shortly.',
    recoverable: true,
    retryable: true,
    sessionPreserved: true,
    action: 'retry',
  });
}

function connectorCutoverDrainActive(req: Request, controllerHome?: string): boolean {
  if (!controllerHome || !req.socket.localPort) return false;
  return packageConnectorCutoverDrainIsActive(controllerHome, `http://127.0.0.1:${req.socket.localPort}/mcp`);
}

/**
 * Reconcile the POST admission registry. Bun does not report client aborts, so
 * terminal event listeners alone cannot release admission capacity; apply the
 * existing stall/stream bounds as the bounded liveness authority.
 */
function reconcileRuntimeMcpPosts(stats: McpRuntimeStats): void {
  reconcileActiveMcpPosts(stats, {
    stalledPostMs: MCP_ACTIVE_POST_STALL_MS,
    streamLeaseMs: MCP_STREAM_LEASE_MS,
  });
}

export function admitMcpPost(
  stats: McpRuntimeStats,
  res: Response,
  cutoverDrain?: { controllerHome: string; connectorEndpoint: string },
): boolean {
  if (stats.draining) {
    sendMcpGatewayDraining(res);
    return false;
  }
  if (
    cutoverDrain &&
    packageConnectorCutoverDrainIsActive(cutoverDrain.controllerHome, cutoverDrain.connectorEndpoint)
  ) {
    sendReleaseCutoverDraining(res);
    return false;
  }
  reconcileRuntimeMcpPosts(stats);
  if (stats.activePostStartedAt.size >= MAX_ACTIVE_POSTS) {
    stats.rejectedOverload += 1;
    res.setHeader('retry-after', '1');
    res.status(503).json({
      error: 'server_busy',
      code: 'MCP_SERVER_BUSY',
      message: 'Too many MCP requests are active; retry shortly',
      recoverable: true,
      retryable: true,
      sessionPreserved: true,
      action: 'retry',
    });
    return false;
  }

  stats.activePostStartedAt.set(res, Date.now());
  const release = (): void => {
    if (!stats.activePostStartedAt.has(res)) return;
    stats.activePostStartedAt.delete(res);
    res.off('finish', release);
    res.off('close', release);
  };
  res.once('finish', release);
  res.once('close', release);
  return true;
}

type McpToolContext = ReturnType<typeof createMcpToolContext>;
type HttpSessionRegistry = McpSessionRegistry<NodeStreamableHTTPServerTransport, McpToolContext>;

/**
 * Public HTTP transport registry. It owns transport admission/leases and
 * transport-local observability only; closing a transport session must never
 * invalidate durable execution authority.
 */
export function createMcpHttpSessionRegistry<
  TTransport extends ClosableMcpTransport = NodeStreamableHTTPServerTransport,
  TContext = McpToolContext,
>(options: McpSessionRegistryOptions<TTransport, TContext> = {}): McpSessionRegistry<TTransport, TContext> {
  return new McpSessionRegistry<TTransport, TContext>({
    maximumSessions: MAX_MCP_SESSIONS,
    maximumSessionsPerPrincipal: MAX_MCP_SESSIONS_PER_PRINCIPAL,
    idleTtlMs: MCP_SESSION_IDLE_TTL_MS,
    streamLeaseMs: MCP_STREAM_LEASE_MS,
    absoluteLifetimeMs: MCP_SESSION_ABSOLUTE_LIFETIME_MS,
    activePostStallMs: MCP_ACTIVE_POST_STALL_MS,
    ...options,
  });
}

function principalIdFromModernRequestContext(context: McpRequestContext): string {
  const clientId = context.authInfo?.clientId?.trim();
  if (clientId) return `oauth-client:${clientId}`;
  const authorization = context.requestInfo?.headers.get('authorization')?.trim() ?? '';
  return /^Bearer\s+/i.test(authorization) ? 'mcp-bearer-client' : 'controller-http-client';
}

function createMcpHttpHandler(
  baseOptions: McpServerOptions,
  resolveRuntimeSchema: ((context: McpToolContext) => Promise<CanonicalRuntimeToolSchema | undefined>) | undefined,
  sharedRuntimeProxy: CanonicalRuntimeProxy | undefined,
  legacy: 'reject' | 'stateless',
): { handler: ReturnType<typeof createMcpHandler>; nodeHandler: NodeMcpRequestHandler } {
  const exchange = new AsyncLocalStorage<{ response: ServerResponse; body: unknown }>();
  const handler = createMcpHandler(
    async (requestContext) => {
      const toolContext = createMcpToolContext({
        ...baseOptions,
        sessionId: baseOptions.sessionId ?? randomUUID(),
        principalId: principalIdFromModernRequestContext(requestContext),
      });
      const current = exchange.getStore();
      if (current) observeMcpHttpToolCallResponse(current.response, current.body, toolContext);
      const runtimeSchema = await resolveRuntimeSchema?.(toolContext);
      return createForgeMcpServerFromContext(toolContext, runtimeSchema, sharedRuntimeProxy);
    },
    { legacy, responseMode: 'auto' },
  );
  const nodeHandler = toNodeHandler(handler);
  return {
    handler,
    nodeHandler: (req, res, body) => {
      if (!(res instanceof ServerResponse)) return nodeHandler(req, res, body);
      captureMcpHttpRequestStart(req, res, (req.url ?? '/mcp').split('?')[0] ?? '/mcp');
      return exchange.run({ response: res, body }, () => nodeHandler(req, res, body));
    },
  };
}

export function createModernMcpHttpHandler(
  baseOptions: McpServerOptions,
  resolveRuntimeSchema?: (context: McpToolContext) => Promise<CanonicalRuntimeToolSchema | undefined>,
  sharedRuntimeProxy?: CanonicalRuntimeProxy,
): { handler: ReturnType<typeof createMcpHandler>; nodeHandler: NodeMcpRequestHandler } {
  return createMcpHttpHandler(baseOptions, resolveRuntimeSchema, sharedRuntimeProxy, 'reject');
}

export function createStatelessMcpHttpHandler(
  baseOptions: McpServerOptions,
  resolveRuntimeSchema?: (context: McpToolContext) => Promise<CanonicalRuntimeToolSchema | undefined>,
  sharedRuntimeProxy?: CanonicalRuntimeProxy,
): { handler: ReturnType<typeof createMcpHandler>; nodeHandler: NodeMcpRequestHandler } {
  return createMcpHttpHandler(baseOptions, resolveRuntimeSchema, sharedRuntimeProxy, 'stateless');
}

async function handleMcpPost(
  req: Request,
  res: Response,
  baseOptions: McpServerOptions,
  registry: HttpSessionRegistry,
  stats: McpRuntimeStats,
  route: McpSessionRoute,
  forgeInstance: ForgeInstanceIdentity,
  currentToolSurfaceFingerprint: () => string | undefined,
  resolveRuntimeSchema?: (context: McpToolContext) => Promise<CanonicalRuntimeToolSchema | undefined>,
  sharedRuntimeProxy?: CanonicalRuntimeProxy,
  statelessHandler?: NodeMcpRequestHandler,
  statelessLegacyWithoutSession = false,
): Promise<void> {
  let body: unknown;
  try {
    body = rawBodyToJson(req.body as Buffer);
  } catch (_error) {
    res.status(400).json({ error: 'invalid JSON request body' });
    return;
  }
  const connectorEndpoint = req.socket.localPort ? `http://127.0.0.1:${req.socket.localPort}/mcp` : undefined;
  if (
    !admitMcpPost(
      stats,
      res,
      baseOptions.controllerHome && connectorEndpoint
        ? { controllerHome: baseOptions.controllerHome, connectorEndpoint }
        : undefined,
    )
  )
    return;
  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  if (statelessHandler) {
    const webRequest = await toWebRequest(req, body);
    const legacyRequest = await isLegacyRequest(webRequest, body);
    if (!legacyRequest || (statelessLegacyWithoutSession && !sessionId)) {
      await statelessHandler(req, res, body);
      return;
    }
  }
  if (isInitializeRequest(body)) {
    if (sessionId) {
      res.setHeader('Mcp-Session-Reset', 'reinitialized');
      res.setHeader('x-forge-session-reset', 'reinitialized');
    }
    if (stats.initializing >= MAX_INITIALIZING_SESSIONS) {
      stats.rejectedOverload += 1;
      res.setHeader('retry-after', '1');
      res.status(503).json({
        error: 'server_busy',
        code: 'MCP_SERVER_BUSY',
        message: 'Too many MCP sessions are initializing; retry shortly',
        recoverable: true,
        retryable: true,
        sessionPreserved: true,
        action: 'retry',
      });
      return;
    }
    stats.initializing += 1;
    let transport: NodeStreamableHTTPServerTransport | undefined;
    let reservationId: string | undefined;
    let initializedSessionId: string | undefined;
    try {
      const principalIdentity = principalIdentityFromRequest(req);
      const principalId = principalIdentity.principalId;
      const connection = connectionIdentity({
        instance: forgeInstance,
        adapterId: 'mcp-http',
        principal: principalIdentity,
      });
      const clientIdentity = initializeClientIdentity(req, body, route, principalId);
      reservationId = await registry.reserveForInitialize({
        principalId,
        connectionId: connection.connectionId,
        route,
        ...(principalId === 'mcp-bearer-client' ? { enforcePrincipalCapacity: false } : {}),
        ...(sessionId ? { supersedeSessionId: sessionId } : {}),
      });
      if (!reservationId) {
        stats.rejectedOverload += 1;
        res.setHeader('retry-after', '1');
        res.status(503).json({
          error: 'session_capacity',
          code: 'MCP_SESSION_CAPACITY',
          message: 'All MCP sessions are executing active requests; retry shortly',
          recoverable: true,
          retryable: true,
          sessionPreserved: true,
          action: 'retry',
        });
        return;
      }
      const sessionContext = createMcpToolContext({
        ...baseOptions,
        sessionId: `mcp_${randomUUID().replace(/-/g, '')}`,
        principalId,
      });
      const runtimeSchema = await resolveRuntimeSchema?.(sessionContext);
      let server: ReturnType<typeof createForgeMcpServerFromContext> | undefined;
      transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId: string): void => {
          registry.commitInitialize(reservationId!, {
            sessionId: newSessionId,
            transport: transport!,
            toolContext: sessionContext,
            route,
            principalId,
            connectionId: connection.connectionId,
            clientIdentity,
            toolSurfaceFingerprint: runtimeSchema?.fingerprint ?? currentToolSurfaceFingerprint(),
            toolNames: runtimeSchema?.toolNames,
            notifyToolListChanged: async () => {
              await server?.sendToolListChanged();
            },
            ...(runtimeSchema && resolveRuntimeSchema
              ? {
                  refreshToolSurface: async () => {
                    const refreshed = await resolveRuntimeSchema(sessionContext);
                    if (!refreshed || !runtimeSchema) return undefined;
                    runtimeSchema.definitions = refreshed.definitions;
                    runtimeSchema.toolNames = refreshed.toolNames;
                    runtimeSchema.fingerprint = refreshed.fingerprint;
                    return {
                      toolSurfaceFingerprint: refreshed.fingerprint,
                      toolNames: refreshed.toolNames,
                    };
                  },
                }
              : {}),
          });
          initializedSessionId = newSessionId;
        },
      });
      transport.onclose = () => {
        if (transport?.sessionId) registry.detach(transport.sessionId);
      };
      server = createForgeMcpServerFromContext(sessionContext, runtimeSchema, sharedRuntimeProxy);
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
      if (
        initializedSessionId &&
        'controllerHome' in sessionContext &&
        typeof sessionContext.controllerHome === 'string'
      ) {
        recordMcpTransportEvent(sessionContext.controllerHome, {
          kind: 'session_initialized',
          sessionId: initializedSessionId,
          connectionId: connection.connectionId,
          route,
          principalId,
        });
      }
    } finally {
      if (initializedSessionId) registry.endPost(initializedSessionId);
      if (reservationId) registry.releaseInitialize(reservationId);
      stats.initializing = Math.max(0, stats.initializing - 1);
      if (!transport?.sessionId) await transport?.close().catch(() => undefined);
    }
    return;
  }
  if (sessionId) {
    const managed = registry.get(sessionId);
    if (managed && managed.route === route && managed.principalId === principalFromRequest(req)) {
      if (managed.inFlightPosts >= MAX_POSTS_PER_SESSION) {
        stats.rejectedOverload += 1;
        res.setHeader('retry-after', '1');
        res.status(429).json({ error: 'session_busy', message: 'Too many MCP requests are active; retry shortly' });
        return;
      }
      registry.beginPost(sessionId);
      observeMcpHttpToolCallResponse(res, body, managed.toolContext);
      try {
        const currentFingerprint = await resolveMcpSessionCurrentFingerprint(
          currentToolSurfaceFingerprint(),
          resolveRuntimeSchema ? async () => (await resolveRuntimeSchema(managed.toolContext))?.fingerprint : undefined,
        );
        if (!mcpSessionToolSurfaceFingerprintIsCurrent(managed.toolSurfaceFingerprint, currentFingerprint)) {
          // Standard MCP hot refresh: allow an explicitly requested tools/list
          // to replace the live session's mutable Runtime schema snapshot. Hosts
          // that ignore list_changed and call directly still hit the reset fence.
          if (isMcpToolsListRequest(body)) {
            const refreshed = await registry.refreshToolSurface(sessionId);
            if (refreshed && (!currentFingerprint || refreshed.toolSurfaceFingerprint === currentFingerprint)) {
              await managed.transport.handleRequest(req, res, body);
              return;
            }
          }
          sendMcpToolSurfaceReset(res, managed.toolSurfaceFingerprint, currentFingerprint);
          retireAfterToolSurfaceReset(res, registry, sessionId);
          return;
        }
        await managed.transport.handleRequest(req, res, body);
      } finally {
        registry.endPost(sessionId);
      }
      return;
    }
  }
  sendMcpSessionLookupError(res, sessionId);
}

interface McpHttpRequestStart {
  startedAtMs: number;
  startedAt: string;
  route: string;
  ingressRequestId: string;
  upstreamRequestId?: string;
  clientTraceId?: string;
  cloudflareRay?: string;
  clientStartedAt?: string;
  clientStartObserved: boolean;
  clientToGatewayMs?: number;
}

export interface McpToolCallTraceRequest {
  rpcId: string | number;
  tool: string;
  forwardedSessionId?: string;
}

const mcpHttpRequestStarts = new WeakMap<ServerResponse, McpHttpRequestStart>();

type McpHttpRequestLike = Pick<Parameters<NodeMcpRequestHandler>[0], 'headers' | 'url'>;

function safeDiagnosticHeader(req: Pick<McpHttpRequestLike, 'headers'>, name: string): string | undefined {
  const value = req.headers[name];
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= 128 ? normalized : undefined;
}

function captureMcpHttpRequestStart(req: McpHttpRequestLike, res: ServerResponse, route: string): McpHttpRequestStart {
  const existing = mcpHttpRequestStarts.get(res);
  if (existing) return existing;

  const receivedAtMs = Date.now();
  const clientStartedAtHeader = safeDiagnosticHeader(req, 'x-forge-client-started-at');
  const clientStartedAtMs = clientStartedAtHeader ? Date.parse(clientStartedAtHeader) : Number.NaN;
  const clientStartedAt = Number.isFinite(clientStartedAtMs) ? new Date(clientStartedAtMs).toISOString() : undefined;
  // Client clocks are not authoritative. Record the timestamp for correlation,
  // but only expose a latency estimate for non-negative deltas within 10 minutes.
  const clientToGatewayMs =
    Number.isFinite(clientStartedAtMs) &&
    receivedAtMs >= clientStartedAtMs &&
    receivedAtMs - clientStartedAtMs <= 10 * 60 * 1000
      ? receivedAtMs - clientStartedAtMs
      : undefined;
  const traceparent = safeDiagnosticHeader(req, 'traceparent');
  const traceparentId = traceparent && /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i.exec(traceparent)?.[1];
  const candidateClientTraceId = safeDiagnosticHeader(req, 'x-forge-client-trace-id') ?? traceparentId;
  const upstreamRequestId = safeDiagnosticHeader(req, 'x-request-id');
  const cloudflareRay = safeDiagnosticHeader(req, 'cf-ray');
  const start: McpHttpRequestStart = {
    startedAtMs: performance.now(),
    startedAt: new Date(receivedAtMs).toISOString(),
    route,
    ingressRequestId: randomUUID(),
    ...(upstreamRequestId && /^[A-Za-z0-9._:-]{1,128}$/.test(upstreamRequestId) ? { upstreamRequestId } : {}),
    ...(candidateClientTraceId && /^[A-Za-z0-9._:-]{1,128}$/.test(candidateClientTraceId)
      ? { clientTraceId: candidateClientTraceId }
      : {}),
    ...(cloudflareRay && /^[A-Za-z0-9-]{1,128}$/.test(cloudflareRay) ? { cloudflareRay } : {}),
    ...(clientStartedAt ? { clientStartedAt } : {}),
    clientStartObserved: Boolean(clientStartedAt),
    ...(typeof clientToGatewayMs === 'number' ? { clientToGatewayMs } : {}),
  };
  mcpHttpRequestStarts.set(res, start);
  res.setHeader('x-forge-ingress-request-id', start.ingressRequestId);
  return start;
}

export function mcpToolCallTraceRequests(body: unknown): McpToolCallTraceRequest[] {
  const requests = Array.isArray(body) ? body : [body];
  const traces: McpToolCallTraceRequest[] = [];

  for (const value of requests) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const request = value as Record<string, unknown>;
    if (request.method !== 'tools/call') continue;
    if (typeof request.id !== 'string' && typeof request.id !== 'number') continue;

    const params = request.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) continue;
    const parameters = params as Record<string, unknown>;
    if (typeof parameters.name !== 'string' || !parameters.name.trim()) continue;

    const meta = parameters._meta;
    const metaRecord =
      meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : undefined;
    const forwarding = metaRecord?.forgeRuntimeForwarding;
    const forwardingRecord =
      forwarding && typeof forwarding === 'object' && !Array.isArray(forwarding)
        ? (forwarding as Record<string, unknown>)
        : undefined;
    const forwardedSessionId = typeof forwardingRecord?.sessionId === 'string' ? forwardingRecord.sessionId.trim() : '';

    traces.push({
      rpcId: request.id,
      tool: parameters.name.trim(),
      ...(forwardedSessionId ? { forwardedSessionId } : {}),
    });
  }

  return traces;
}

function observeMcpHttpToolCallResponse(res: ServerResponse, body: unknown, toolContext: McpToolContext): void {
  const started = mcpHttpRequestStarts.get(res);
  if (!started) return;

  const requests = mcpToolCallTraceRequests(body);
  if (requests.length === 0) return;

  const context = toolContext as unknown as {
    controllerHome?: unknown;
    sessionId?: unknown;
    runtimeSourceRoot?: unknown;
  };
  const controllerHome = context.controllerHome;
  const contextSessionId = context.sessionId;
  if (typeof controllerHome !== 'string' || typeof contextSessionId !== 'string') return;

  const isCanonicalRuntime = typeof context.runtimeSourceRoot === 'string' && context.runtimeSourceRoot.length > 0;
  const layer = isCanonicalRuntime ? 'canonical_runtime' : 'public_gateway';
  let finalized = false;
  const finalize = (outcome: 'finished' | 'closed'): void => {
    if (finalized) return;
    finalized = true;

    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, performance.now() - started.startedAtMs);
    for (const request of requests) {
      const sessionId = isCanonicalRuntime ? (request.forwardedSessionId ?? contextSessionId) : contextSessionId;
      recordMcpHttpTransportSpan(controllerHome, {
        sessionId,
        layer,
        ingressRequestId: started.ingressRequestId,
        ...(started.upstreamRequestId ? { upstreamRequestId: started.upstreamRequestId } : {}),
        ...(started.clientTraceId ? { clientTraceId: started.clientTraceId } : {}),
        ...(started.cloudflareRay ? { cloudflareRay: started.cloudflareRay } : {}),
        ...(started.clientStartedAt ? { clientStartedAt: started.clientStartedAt } : {}),
        clientStartObserved: started.clientStartObserved,
        ...(typeof started.clientToGatewayMs === 'number' ? { clientToGatewayMs: started.clientToGatewayMs } : {}),
        rpcId: request.rpcId,
        tool: request.tool,
        route: started.route,
        startedAt: started.startedAt,
        finishedAt,
        durationMs,
        statusCode: res.statusCode,
        outcome,
      });
    }
    mcpHttpRequestStarts.delete(res);
  };

  res.once('finish', () => finalize('finished'));
  res.once('close', () => finalize(res.writableFinished ? 'finished' : 'closed'));
}

async function handleMcpGet(
  req: Request,
  res: Response,
  registry: HttpSessionRegistry,
  route: McpSessionRoute,
  currentToolSurfaceFingerprint: () => string | undefined,
  resolveRuntimeSchema?: (context: McpToolContext) => Promise<CanonicalRuntimeToolSchema | undefined>,
  controllerHome?: string,
): Promise<void> {
  if (connectorCutoverDrainActive(req, controllerHome)) {
    sendReleaseCutoverDraining(res);
    return;
  }
  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const managed = sessionId ? registry.get(sessionId) : undefined;
  if (!managed || managed.route !== route || managed.principalId !== principalFromRequest(req)) {
    sendMcpSessionLookupError(res, sessionId);
    return;
  }
  registry.beginStream(sessionId!);
  let released = false;
  const releaseStream = (): void => {
    if (released) return;
    released = true;
    registry.endStream(sessionId!);
  };
  req.once('aborted', releaseStream);
  res.once('close', releaseStream);
  try {
    const currentFingerprint = await resolveMcpSessionCurrentFingerprint(
      currentToolSurfaceFingerprint(),
      resolveRuntimeSchema ? async () => (await resolveRuntimeSchema(managed.toolContext))?.fingerprint : undefined,
    );
    if (!mcpSessionToolSurfaceFingerprintIsCurrent(managed.toolSurfaceFingerprint, currentFingerprint)) {
      sendMcpToolSurfaceReset(res, managed.toolSurfaceFingerprint, currentFingerprint);
      retireAfterToolSurfaceReset(res, registry, sessionId!);
      return;
    }
    await managed.transport.handleRequest(req, res);
  } finally {
    req.off('aborted', releaseStream);
    res.off('close', releaseStream);
    releaseStream();
  }
}

async function handleMcpDelete(
  req: Request,
  res: Response,
  registry: HttpSessionRegistry,
  route: McpSessionRoute,
): Promise<void> {
  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  const managed = sessionId ? registry.get(sessionId) : undefined;
  if (!managed || managed.route !== route || managed.principalId !== principalFromRequest(req)) {
    sendMcpSessionLookupError(res, sessionId);
    return;
  }
  registry.setPendingCloseReason(sessionId!, 'client_delete');
  await managed.transport.handleRequest(req, res);
  if (registry.get(sessionId!)) await registry.close(sessionId!, 'client_delete');
}

export async function startMcpHttp(opts: McpHttpOptions): Promise<void> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 8765;
  const controllerHome = resolveControllerHome(opts.controllerHome);
  const forgeInstance = ensureForgeInstanceIdentity({
    controllerHome,
    preferredInstanceId: process.env.FORGE_INSTANCE_ID?.trim(),
  });
  const serviceConfig = loadMcpServiceLocalConfig(controllerHome);
  const configuredForgeInstanceId = serviceConfig?.identity?.forgeInstanceId?.trim();
  if (configuredForgeInstanceId && configuredForgeInstanceId !== forgeInstance.instanceId) {
    throw new Error(
      `MCP_FORGE_INSTANCE_ID_MISMATCH: config=${configuredForgeInstanceId} kernel=${forgeInstance.instanceId}`,
    );
  }
  const profile = opts.profile ?? serviceConfig?.profile ?? 'controller';
  // A controller Gateway can serve registered repositories without selecting
  // one at startup. Do not turn its launchd working directory into an
  // implicit repository, especially for package Runtime snapshots.
  const repoRoot = profile === 'controller' && !opts.repo?.trim() ? undefined : resolveMcpRepoRoot(opts.repo ?? '.');
  const authMode = parseMcpHttpAuthMode(opts.auth ?? serviceConfig?.auth?.mode);
  const authToken = opts.authToken ?? readMcpServiceBearerToken(controllerHome);
  const oauthPassphrase = authMode === 'oauth' ? readMcpServiceOAuthPassphrase(controllerHome) : null;
  const tokenStore =
    authMode === 'oauth' ? new McpOAuthTokenStore(mcpServiceOAuthTokenStorePath(controllerHome)) : null;
  tokenStore?.load();
  const oauthProvider = tokenStore ? createMcpOAuthProvider(tokenStore) : null;
  const configuredPublicOrigin = getConfiguredPublicOrigin(serviceConfig);
  const sessionRegistry = createMcpHttpSessionRegistry<NodeStreamableHTTPServerTransport, McpToolContext>({
    onSessionClosed: (session, reason) => {
      recordMcpTransportEvent(controllerHome, {
        kind: reason === 'transport_close' ? 'interruption' : 'session_closed',
        sessionId: session.sessionId,
        connectionId: session.connectionId,
        route: session.route,
        principalId: session.principalId,
        reason,
      });
    },
  });
  const runtimeStats: McpRuntimeStats = {
    initializing: 0,
    activePostStartedAt: new Map(),
    rejectedOverload: 0,
    authFailures: { total: 0, bearer: 0, oauth: 0 },
  };
  const recordAuthFailure = (failure: Omit<McpAuthFailureEvent, 'at'>): void => {
    const evidence = runtimeStats.authFailures;
    evidence.total += 1;
    evidence[failure.mode] += 1;
    evidence.last = { ...failure, at: new Date().toISOString() };
  };
  const toolContext = createMcpToolContext({ ...opts, repo: repoRoot, controllerHome, profile });
  const baseOptions: McpServerOptions = {
    repo: repoRoot,
    controllerHome,
    profile,
    enableChatgptBrowser: opts.enableChatgptBrowser,
    enableDevRunner: opts.enableDevRunner,
    devRunnerAgents: opts.devRunnerAgents,
    devRunnerTimeoutMs: opts.devRunnerTimeoutMs,
    devRunnerMaxTimeoutMs: opts.devRunnerMaxTimeoutMs,
  };
  const runtimeControllerHome = 'controllerHome' in toolContext ? toolContext.controllerHome : undefined;
  const sharedRuntimeProxy =
    runtimeControllerHome && 'controllerHome' in toolContext && !toolContext.runtimeSourceRoot
      ? createCanonicalRuntimeProxy(toolContext)
      : undefined;
  const currentRuntimeGeneration = () =>
    runtimeControllerHome ? readRuntimeGeneration(runtimeControllerHome) : undefined;
  const currentRuntimeToolSurfaceFingerprint = () =>
    runtimeControllerHome ? readRuntimeStatusSnapshot(runtimeControllerHome)?.toolSurfaceFingerprint : undefined;
  let observedRuntimeToolSurfaceFingerprint = currentRuntimeToolSurfaceFingerprint();
  let toolSurfaceNotificationTimer: ReturnType<typeof setTimeout> | undefined;
  const runtimeStatusDirectory = runtimeControllerHome ? dirname(runtimeStatusPath(runtimeControllerHome)) : undefined;
  const runtimeStatusWatcher =
    runtimeStatusDirectory && existsSync(runtimeStatusDirectory)
      ? watch(runtimeStatusDirectory, { persistent: false }, (_event, filename) => {
          if (String(filename ?? '') !== 'status.json') return;
          if (toolSurfaceNotificationTimer) clearTimeout(toolSurfaceNotificationTimer);
          toolSurfaceNotificationTimer = setTimeout(() => {
            const currentFingerprint = currentRuntimeToolSurfaceFingerprint();
            if (!currentFingerprint || currentFingerprint === observedRuntimeToolSurfaceFingerprint) return;
            observedRuntimeToolSurfaceFingerprint = currentFingerprint;
            void sessionRegistry.notifyToolListChanged(currentFingerprint);
          }, 25);
          toolSurfaceNotificationTimer.unref();
        })
      : undefined;
  runtimeStatusWatcher?.on('error', () => undefined);
  const resolveRuntimeSchema = runtimeControllerHome
    ? async (context: McpToolContext): Promise<CanonicalRuntimeToolSchema | undefined> => {
        if (!('controllerHome' in context)) return undefined;
        return await readCanonicalRuntimeToolSchema(context, sharedRuntimeProxy);
      }
    : undefined;
  const toolSurface =
    toolContext.policy.profile === 'controller' ? FORGE_TOOL_SURFACE : `${toolContext.policy.profile}-legacy-v1`;
  const toolSurfaceSchemaVersion = toolContext.policy.profile === 'controller' ? FORGE_MCP_SCHEMA_VERSION : 1;
  const forgeVersion = FORGE_VERSION;
  const app = express();
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    const isMcpRoute = ['/mcp', '/mcp-grok', '/mcp-bearer'].includes(req.path);
    if (req.method === 'POST' && isMcpRoute) {
      captureMcpHttpRequestStart(req, res, req.path);
    }
    if (runtimeStats.draining && isMcpRoute) {
      sendMcpGatewayDraining(res);
      return;
    }
    next();
  });

  registerMcpHttpObservationRoutes({
    app,
    toolContext,
    sessionRegistry,
    runtimeStats,
    runtimeControllerHome,
    transportControllerHome: controllerHome,
    repoRoot,
    forgeInstanceId: forgeInstance.instanceId,
    currentRuntimeToolSurfaceFingerprint,
    toolSurface,
    toolSurfaceSchemaVersion,
    forgeVersion,
    authMode,
    authTokenConfigured: Boolean(authToken),
    oauthPassphraseConfigured: Boolean(oauthPassphrase),
    oauthAuthorizationCodeDiagnostics: oauthProvider ? () => oauthProvider.authorizationCodeDiagnostics() : undefined,
    configuredPublicOrigin,
    host,
    port,
    enableChatgptBrowser: opts.enableChatgptBrowser === true,
    localController: {
      enabled: serviceConfig?.localController?.enabled ?? profile === 'controller',
      host: serviceConfig?.localController?.host ?? '127.0.0.1',
      port: serviceConfig?.localController?.port ?? 8766,
    },
    maxInitializingSessions: MAX_INITIALIZING_SESSIONS,
    maxActivePosts: MAX_ACTIVE_POSTS,
    activePostStallMs: MCP_ACTIVE_POST_STALL_MS,
    streamLeaseMs: MCP_STREAM_LEASE_MS,
  });

  registerForgeDispatchHttpRoutes(app, {
    controllerHome: runtimeControllerHome ?? controllerHome,
    serverVersion: `forge-${String(forgeVersion)}`,
  });

  if (authMode === 'oauth' && oauthProvider) {
    registerMcpOAuthHttpRoutes(app, oauthProvider, oauthPassphrase ?? '', configuredPublicOrigin);
  }

  const setMcpResponseHeaders = (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('x-forge-tool-surface', toolSurface);
    res.setHeader('x-forge-version', String(forgeVersion));
    res.setHeader('x-forge-schema-version', String(toolSurfaceSchemaVersion));
    next();
  };

  // The primary ChatGPT endpoint is stateless for new requests in both MCP
  // eras. The SDK's legacy fallback serves 2025-era POSTs per request without
  // allocating Mcp-Session-Id. Existing sessionful clients that still present
  // a session id remain on the bounded compatibility path.
  const statelessMcp = createStatelessMcpHttpHandler(baseOptions, resolveRuntimeSchema, sharedRuntimeProxy);
  const modernMcp = createModernMcpHttpHandler(baseOptions, resolveRuntimeSchema, sharedRuntimeProxy);

  // Primary MCP path: OAuth (or bearer when --auth bearer).
  app.use('/mcp', setMcpResponseHeaders);
  app.post(
    '/mcp',
    requireMcpHttpAuth(authMode, authToken, oauthProvider, configuredPublicOrigin, '/mcp', recordAuthFailure),
    express.raw({ type: '*/*', limit: '1mb' }),
    (req, res) => {
      handleMcpPost(
        req,
        res,
        baseOptions,
        sessionRegistry,
        runtimeStats,
        '/mcp',
        forgeInstance,
        currentRuntimeToolSurfaceFingerprint,
        resolveRuntimeSchema,
        sharedRuntimeProxy,
        statelessMcp.nodeHandler,
        true,
      ).catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );
  app.get(
    '/mcp',
    requireMcpHttpAuth(authMode, authToken, oauthProvider, configuredPublicOrigin, '/mcp', recordAuthFailure),
    (req, res) => {
      if (!req.headers['mcp-session-id']) {
        statelessMcp.nodeHandler(req, res).catch((error: unknown) => {
          if (!res.headersSent) sendMcpRequestError(res, error);
        });
        return;
      }
      handleMcpGet(
        req,
        res,
        sessionRegistry,
        '/mcp',
        currentRuntimeToolSurfaceFingerprint,
        resolveRuntimeSchema,
        controllerHome,
      ).catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );
  app.delete(
    '/mcp',
    requireMcpHttpAuth(authMode, authToken, oauthProvider, configuredPublicOrigin, '/mcp', recordAuthFailure),
    (req, res) => {
      if (!req.headers['mcp-session-id']) {
        statelessMcp.nodeHandler(req, res).catch((error: unknown) => {
          if (!res.headersSent) sendMcpRequestError(res, error);
        });
        return;
      }
      handleMcpDelete(req, res, sessionRegistry, '/mcp').catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );

  // Legacy Grok OAuth resource. New Grok connectors should use canonical /mcp.
  app.use('/mcp-grok', setMcpResponseHeaders);
  app.post(
    '/mcp-grok',
    requireMcpHttpAuth(authMode, authToken, oauthProvider, configuredPublicOrigin, '/mcp-grok', recordAuthFailure),
    express.raw({ type: '*/*', limit: '1mb' }),
    (req, res) => {
      handleMcpPost(
        req,
        res,
        baseOptions,
        sessionRegistry,
        runtimeStats,
        '/mcp-grok',
        forgeInstance,
        currentRuntimeToolSurfaceFingerprint,
        resolveRuntimeSchema,
        sharedRuntimeProxy,
        modernMcp.nodeHandler,
      ).catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );
  app.get(
    '/mcp-grok',
    requireMcpHttpAuth(authMode, authToken, oauthProvider, configuredPublicOrigin, '/mcp-grok', recordAuthFailure),
    (req, res) => {
      handleMcpGet(
        req,
        res,
        sessionRegistry,
        '/mcp-grok',
        currentRuntimeToolSurfaceFingerprint,
        resolveRuntimeSchema,
        controllerHome,
      ).catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );
  app.delete(
    '/mcp-grok',
    requireMcpHttpAuth(authMode, authToken, oauthProvider, configuredPublicOrigin, '/mcp-grok', recordAuthFailure),
    (req, res) => {
      handleMcpDelete(req, res, sessionRegistry, '/mcp-grok').catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );

  // Bearer-only MCP path for clients that can send Authorization headers. Never advertises OAuth resource_metadata.
  app.use('/mcp-bearer', setMcpResponseHeaders);
  app.post(
    '/mcp-bearer',
    requireMcpHttpAuth('bearer', authToken, null, configuredPublicOrigin, '/mcp-bearer', recordAuthFailure),
    express.raw({ type: '*/*', limit: '1mb' }),
    (req, res) => {
      handleMcpPost(
        req,
        res,
        baseOptions,
        sessionRegistry,
        runtimeStats,
        '/mcp-bearer',
        forgeInstance,
        currentRuntimeToolSurfaceFingerprint,
        resolveRuntimeSchema,
        sharedRuntimeProxy,
        modernMcp.nodeHandler,
      ).catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );
  app.get(
    '/mcp-bearer',
    requireMcpHttpAuth('bearer', authToken, null, configuredPublicOrigin, '/mcp-bearer', recordAuthFailure),
    (req, res) => {
      handleMcpGet(
        req,
        res,
        sessionRegistry,
        '/mcp-bearer',
        currentRuntimeToolSurfaceFingerprint,
        resolveRuntimeSchema,
        controllerHome,
      ).catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );
  app.delete(
    '/mcp-bearer',
    requireMcpHttpAuth('bearer', authToken, null, configuredPublicOrigin, '/mcp-bearer', recordAuthFailure),
    (req, res) => {
      handleMcpDelete(req, res, sessionRegistry, '/mcp-bearer').catch((error: unknown) => {
        if (!res.headersSent) sendMcpRequestError(res, error);
      });
    },
  );

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

  const cleanupTimer = setInterval(() => {
    void sessionRegistry.prune();
    // A client that disconnects before the response settles may never produce a
    // terminal event (Bun), so admission slots also need a time-bounded sweep.
    reconcileRuntimeMcpPosts(runtimeStats);
  }, MCP_SESSION_PRUNE_INTERVAL_MS);
  cleanupTimer.unref();

  const httpServer = app.listen(port, host);
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 70_000;
  httpServer.requestTimeout = 120_000;

  httpServer.on('close', () => {
    clearInterval(cleanupTimer);
    if (toolSurfaceNotificationTimer) clearTimeout(toolSurfaceNotificationTimer);
    runtimeStatusWatcher?.close();
    void sessionRegistry.closeAll('shutdown');
    void statelessMcp.handler.close();
    void modernMcp.handler.close();
    void sharedRuntimeProxy?.close();
  });

  await new Promise<void>((resolve) => {
    httpServer.once('listening', resolve);
  });
  const authLabel =
    authMode === 'oauth'
      ? oauthPassphrase
        ? 'oauth'
        : 'oauth-missing'
      : authMode === 'bearer'
        ? authToken
          ? 'bearer'
          : 'missing'
        : 'none';
  console.error(
    `forge mcp http listening on http://${host}:${port}/mcp (auth: ${authLabel}), http://${host}:${port}/mcp-grok (auth: ${authLabel}), and http://${host}:${port}/mcp-bearer (auth: bearer)`,
  );

  const shutdown = () => {
    if (runtimeStats.draining) return;
    runtimeStats.draining = true;
    // Keep the listener alive during drain to explicitly reject new arrivals.
    // Response completion owns POST liveness, not the SDK handler's return.
    void drainMcpPosts(runtimeStats, async () => {
      await sessionRegistry.closeAll('shutdown');
      await modernMcp.handler.close();
      await sharedRuntimeProxy?.close();
      tokenStore?.flush();
      httpServer.close(() => process.exit(0));
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
