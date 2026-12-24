import {
  type BrokeredCredentialExecutionResult,
  type CredentialBusinessScope,
  type CredentialChallengeState,
  executeWithBrokeredCredential,
  normalizeCredentialOrigin,
  scrubSecretFromText,
} from '../safe-tooling/brokered-connection-authorization';

export type HttpConnectorKind = 'rest' | 'oauth' | 'webhook';
export type HttpConnectorMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const HTTP_CONNECTOR_DEFAULT_MAX_RESPONSE_BYTES = 65_536;
export const HTTP_CONNECTOR_HARD_MAX_RESPONSE_BYTES = 1_048_576;
export const HTTP_CONNECTOR_DEFAULT_TIMEOUT_MS = 15_000;
export const HTTP_CONNECTOR_HARD_MAX_TIMEOUT_MS = 60_000;

const HIGH_RISK_SCOPES = new Set<CredentialBusinessScope>(['publish', 'delete', 'payment']);

export interface HttpApiConnectorEndpointSpec {
  id: string;
  method: HttpConnectorMethod;
  pathTemplate: string;
  scope: CredentialBusinessScope;
  idempotent: boolean;
  requireIdempotencyKey?: boolean;
  allowedQueryKeys?: string[];
  maxResponseBytes?: number;
  timeoutMs?: number;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface HttpApiConnectorConfig {
  connectorId: string;
  displayName: string;
  kind: HttpConnectorKind;
  allowedOrigins: string[];
  endpoints: Record<string, HttpApiConnectorEndpointSpec>;
  allowInsecureLocalhostForTest?: boolean;
}

export interface HttpConnectorAuthInjection {
  type: 'bearer' | 'header';
  headerName?: string;
  secretMaterial: string;
}

export type HttpConnectorFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface HttpConnectorExecuteInput {
  endpointId: string;
  baseOrigin: string;
  pathParams?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  body?: unknown;
  idempotencyKey?: string;
  grantedScopes: CredentialBusinessScope[];
  explicitConfirmation?: boolean;
  auth?: HttpConnectorAuthInjection;
  fetchImpl?: HttpConnectorFetch;
}

export interface HttpConnectorExecutionResult {
  ok: true;
  connectorId: string;
  endpointId: string;
  method: HttpConnectorMethod;
  origin: string;
  status: number;
  idempotencyKey?: string;
  truncated: boolean;
  bodyBytes: number;
  maxResponseBytes: number;
  contentType: string;
  bodyText: string;
  bodyJson?: unknown;
}

export type HttpConnectorErrorCode =
  | 'HTTP_CONNECTOR_ENDPOINT_UNKNOWN'
  | 'HTTP_CONNECTOR_ORIGIN_NOT_ALLOWED'
  | 'HTTP_CONNECTOR_SSRF_BLOCKED'
  | 'HTTP_CONNECTOR_PATH_INVALID'
  | 'HTTP_CONNECTOR_QUERY_KEY_NOT_ALLOWED'
  | 'HTTP_CONNECTOR_HEADER_INVALID'
  | 'HTTP_CONNECTOR_SCOPE_DENIED'
  | 'HTTP_CONNECTOR_CONFIRMATION_REQUIRED'
  | 'HTTP_CONNECTOR_IDEMPOTENCY_KEY_REQUIRED'
  | 'HTTP_CONNECTOR_REDIRECT_BLOCKED'
  | 'HTTP_CONNECTOR_SECRET_LEAK_BLOCKED'
  | 'HTTP_CONNECTOR_HTTP_ERROR'
  | 'HTTP_CONNECTOR_TRANSPORT_ERROR';

export class HttpApiConnectorError extends Error {
  readonly code: HttpConnectorErrorCode;
  readonly retryable: boolean;
  readonly unknownEffect: boolean;
  readonly httpStatus?: number;

  constructor(
    code: HttpConnectorErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      unknownEffect?: boolean;
      httpStatus?: number;
    },
  ) {
    super(message);
    this.name = 'HttpApiConnectorError';
    this.code = code;
    this.retryable = options?.retryable ?? false;
    this.unknownEffect = options?.unknownEffect ?? false;
    this.httpStatus = options?.httpStatus;
  }
}

const BLOCKED_EXACT_HOSTS = new Set(['localhost', '0.0.0.0', '::1', '::', 'metadata.google.internal', 'metadata']);

function isBlockedIpv6(host: string): boolean {
  if (host === '::' || host === '::1') return true;
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true; // fe80::/10 link-local
  return (
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('ff') || // ff00::/8 multicast
    host.startsWith('::ffff:') ||
    host.startsWith('0:0:0:0:0:ffff:')
  );
}

function isBlockedIpv4(host: string): boolean {
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4Match) return false;
  const octets = ipv4Match.slice(1).map((n) => Number(n));
  if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return a === 100 && b >= 64 && b <= 127;
}

function isBlockedPrivateHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host || host.startsWith('.') || host.includes('..')) return true;
  if (
    BLOCKED_EXACT_HOSTS.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return true;
  }
  if (host.includes(':')) {
    return isBlockedIpv6(host);
  }
  return isBlockedIpv4(host);
}

export function validateHttpConnectorTargetUrl(
  rawUrl: string,
  allowedOrigins: readonly string[],
  options?: { allowInsecureLocalhostForTest?: boolean },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpApiConnectorError('HTTP_CONNECTOR_PATH_INVALID', 'Invalid connector target URL.');
  }

  if (parsed.username || parsed.password) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_SSRF_BLOCKED',
      'Embedded credentials in connector target URL are forbidden.',
    );
  }

  const normalizedHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  const isLoopback = normalizedHost === '127.0.0.1' || normalizedHost === 'localhost' || normalizedHost === '::1';

  if (parsed.protocol !== 'https:') {
    if (!(options?.allowInsecureLocalhostForTest && parsed.protocol === 'http:' && isLoopback)) {
      throw new HttpApiConnectorError(
        'HTTP_CONNECTOR_SSRF_BLOCKED',
        `Unsupported protocol "${parsed.protocol}"; HTTPS is required.`,
      );
    }
  }

  if (isBlockedPrivateHost(parsed.hostname)) {
    if (!(options?.allowInsecureLocalhostForTest && isLoopback)) {
      throw new HttpApiConnectorError(
        'HTTP_CONNECTOR_SSRF_BLOCKED',
        `Target host "${parsed.hostname}" is blocked by SSRF policy.`,
      );
    }
  }

  const normalizedOrigin = normalizeCredentialOrigin(parsed.origin);
  const allowedSet = new Set(allowedOrigins.map((origin) => normalizeCredentialOrigin(origin)));
  if (!allowedSet.has(normalizedOrigin)) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_ORIGIN_NOT_ALLOWED',
      `Target origin "${normalizedOrigin}" is outside configured allowedOrigins.`,
    );
  }

  return parsed;
}

function renderPathTemplate(template: string, params?: Record<string, string>): string {
  if (!template.startsWith('/')) {
    throw new HttpApiConnectorError('HTTP_CONNECTOR_PATH_INVALID', 'Endpoint pathTemplate must start with "/".');
  }
  const rendered = template.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => {
    const raw = params?.[key];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new HttpApiConnectorError('HTTP_CONNECTOR_PATH_INVALID', `Missing required path parameter "${key}".`);
    }
    if (raw.includes('/') || raw.includes('\\') || raw.includes('..') || /[\r\n]/.test(raw)) {
      throw new HttpApiConnectorError('HTTP_CONNECTOR_PATH_INVALID', `Unsafe path parameter "${key}".`);
    }
    return encodeURIComponent(raw);
  });

  if (rendered.includes('..') || /%2e%2e/i.test(rendered) || /[\r\n]/.test(rendered)) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_PATH_INVALID',
      'Path traversal or control characters are forbidden in connector path.',
    );
  }
  return rendered;
}

const PROTECTED_CALLER_HEADERS = new Set(['authorization', 'host', 'cookie']);

function validateCallerHeader(key: string, value: string): string {
  const trimmedKey = key.trim();
  if (!trimmedKey || /[\r\n:]/.test(trimmedKey) || /[\r\n]/.test(value)) {
    throw new HttpApiConnectorError('HTTP_CONNECTOR_HEADER_INVALID', `Invalid header "${key}".`);
  }
  if (PROTECTED_CALLER_HEADERS.has(trimmedKey.toLowerCase())) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_HEADER_INVALID',
      `Caller may not directly override protected header "${trimmedKey}".`,
    );
  }
  return trimmedKey;
}

function applyAuthHeader(out: Record<string, string>, auth: HttpConnectorAuthInjection): void {
  if (!auth.secretMaterial || /[\r\n]/.test(auth.secretMaterial)) {
    throw new HttpApiConnectorError('HTTP_CONNECTOR_HEADER_INVALID', 'Invalid auth secret material.');
  }
  if (auth.type === 'bearer') {
    out.Authorization = `Bearer ${auth.secretMaterial}`;
    return;
  }
  const headerName = (auth.headerName ?? 'X-API-Key').trim();
  if (!headerName || /[\r\n:]/.test(headerName)) {
    throw new HttpApiConnectorError('HTTP_CONNECTOR_HEADER_INVALID', 'Invalid auth headerName.');
  }
  out[headerName] = auth.secretMaterial;
}

function sanitizeHeaders(
  rawHeaders: Record<string, string> | undefined,
  auth: HttpConnectorAuthInjection | undefined,
  idempotencyKey: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders ?? {})) {
    out[validateCallerHeader(key, value)] = value;
  }
  if (idempotencyKey) {
    if (/[\r\n]/.test(idempotencyKey)) {
      throw new HttpApiConnectorError('HTTP_CONNECTOR_HEADER_INVALID', 'Invalid idempotencyKey header value.');
    }
    out['Idempotency-Key'] = idempotencyKey;
  }
  if (auth) {
    applyAuthHeader(out, auth);
  }
  return out;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bodyBytes: number; truncated: boolean }> {
  const rawBuffer = new Uint8Array(await response.arrayBuffer());
  const bodyBytes = rawBuffer.byteLength;
  const truncated = bodyBytes > maxBytes;
  const slice = truncated ? rawBuffer.subarray(0, maxBytes) : rawBuffer;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(slice);
  return { text, bodyBytes, truncated };
}

function resolveAuthorizedEndpoint(
  config: HttpApiConnectorConfig,
  input: HttpConnectorExecuteInput,
): HttpApiConnectorEndpointSpec {
  const endpoint = config.endpoints[input.endpointId];
  if (!endpoint) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_ENDPOINT_UNKNOWN',
      `Unknown endpoint "${input.endpointId}" for connector "${config.connectorId}".`,
    );
  }
  if (!input.grantedScopes.includes(endpoint.scope)) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_SCOPE_DENIED',
      `Endpoint "${endpoint.id}" requires scope "${endpoint.scope}".`,
    );
  }
  if (HIGH_RISK_SCOPES.has(endpoint.scope) && !input.explicitConfirmation) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_CONFIRMATION_REQUIRED',
      `High-risk scope "${endpoint.scope}" requires explicit confirmation.`,
    );
  }
  if (endpoint.requireIdempotencyKey && !input.idempotencyKey?.trim()) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_IDEMPOTENCY_KEY_REQUIRED',
      `Endpoint "${endpoint.id}" requires an explicit idempotencyKey.`,
    );
  }
  return endpoint;
}

function applyEndpointQueryParams(
  url: URL,
  endpoint: HttpApiConnectorEndpointSpec,
  query: HttpConnectorExecuteInput['query'],
): void {
  if (!query) return;
  const allowedKeys = endpoint.allowedQueryKeys ? new Set(endpoint.allowedQueryKeys) : null;
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    if (allowedKeys && !allowedKeys.has(k)) {
      throw new HttpApiConnectorError(
        'HTTP_CONNECTOR_QUERY_KEY_NOT_ALLOWED',
        `Query parameter "${k}" is not allowed on endpoint "${endpoint.id}".`,
      );
    }
    url.searchParams.set(k, String(v));
  }
}

function buildConnectorRequestBody(
  headers: Record<string, string>,
  endpoint: HttpApiConnectorEndpointSpec,
  body: unknown,
): string | undefined {
  if (body === undefined || endpoint.method === 'GET' || endpoint.method === 'HEAD') {
    return undefined;
  }
  const requestBody = typeof body === 'string' ? body : JSON.stringify(body);
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  return requestBody;
}

async function performConnectorFetch(
  fetchFn: HttpConnectorFetch,
  url: URL,
  endpoint: HttpApiConnectorEndpointSpec,
  headers: Record<string, string>,
  requestBody: string | undefined,
  timeoutMs: number,
  authSecret: string | undefined,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url.toString(), {
      method: endpoint.method,
      headers,
      body: requestBody,
      redirect: 'manual',
      signal: controller.signal,
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const safeMsg = authSecret ? scrubSecretFromText(rawMsg, authSecret) : rawMsg;
    const isMutatingNonIdempotent = endpoint.method !== 'GET' && endpoint.method !== 'HEAD' && !endpoint.idempotent;
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_TRANSPORT_ERROR',
      `Transport failure calling "${endpoint.id}": ${safeMsg}`,
      {
        retryable: !isMutatingNonIdempotent,
        unknownEffect: isMutatingNonIdempotent,
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

function assertConnectorResponseOk(
  response: Response,
  endpoint: HttpApiConnectorEndpointSpec,
  text: string,
  secret: string | undefined,
): void {
  if (secret && secret.length >= 6 && text.includes(secret)) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_SECRET_LEAK_BLOCKED',
      'Blocked response because raw secret material was echoed in response payload.',
      { httpStatus: response.status, retryable: false, unknownEffect: false },
    );
  }
  if (response.ok) return;

  const safeSnippet = secret ? scrubSecretFromText(text.slice(0, 240), secret) : text.slice(0, 240);
  const retryableStatus = response.status === 429 || response.status >= 500;
  const safeMethod = endpoint.idempotent || endpoint.method === 'GET' || endpoint.method === 'HEAD';
  throw new HttpApiConnectorError(
    'HTTP_CONNECTOR_HTTP_ERROR',
    `HTTP ${response.status} from "${endpoint.id}": ${safeSnippet}`,
    {
      httpStatus: response.status,
      retryable: retryableStatus && safeMethod,
      unknownEffect: response.status >= 500 && !endpoint.idempotent && endpoint.method !== 'GET',
    },
  );
}

function parseConnectorJsonBody(text: string, contentType: string, truncated: boolean): unknown {
  if (truncated || !contentType.toLowerCase().includes('json') || text.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function executeHttpApiConnector(
  config: HttpApiConnectorConfig,
  input: HttpConnectorExecuteInput,
): Promise<HttpConnectorExecutionResult> {
  const endpoint = resolveAuthorizedEndpoint(config, input);
  const renderedPath = renderPathTemplate(endpoint.pathTemplate, input.pathParams);
  const url = validateHttpConnectorTargetUrl(
    new URL(renderedPath, input.baseOrigin).toString(),
    config.allowedOrigins,
    { allowInsecureLocalhostForTest: config.allowInsecureLocalhostForTest },
  );
  applyEndpointQueryParams(url, endpoint, input.query);

  const trimmedIdempotencyKey = input.idempotencyKey?.trim();
  const headers = sanitizeHeaders(input.headers, input.auth, trimmedIdempotencyKey);
  const requestBody = buildConnectorRequestBody(headers, endpoint, input.body);

  const maxResponseBytes = Math.min(
    Math.max(1, endpoint.maxResponseBytes ?? HTTP_CONNECTOR_DEFAULT_MAX_RESPONSE_BYTES),
    HTTP_CONNECTOR_HARD_MAX_RESPONSE_BYTES,
  );
  const timeoutMs = Math.min(
    Math.max(100, endpoint.timeoutMs ?? HTTP_CONNECTOR_DEFAULT_TIMEOUT_MS),
    HTTP_CONNECTOR_HARD_MAX_TIMEOUT_MS,
  );

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const response = await performConnectorFetch(
    fetchFn,
    url,
    endpoint,
    headers,
    requestBody,
    timeoutMs,
    input.auth?.secretMaterial,
  );

  if (response.status >= 300 && response.status < 400) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_REDIRECT_BLOCKED',
      `Connector blocked HTTP ${response.status} redirect to prevent SSRF/origin escape.`,
      { httpStatus: response.status, retryable: false, unknownEffect: false },
    );
  }

  const { text, bodyBytes, truncated } = await readBoundedResponseText(response, maxResponseBytes);
  assertConnectorResponseOk(response, endpoint, text, input.auth?.secretMaterial);

  const contentType = response.headers.get('content-type') ?? 'text/plain';
  const bodyJson = parseConnectorJsonBody(text, contentType, truncated);

  return {
    ok: true,
    connectorId: config.connectorId,
    endpointId: endpoint.id,
    method: endpoint.method,
    origin: url.origin,
    status: response.status,
    ...(trimmedIdempotencyKey ? { idempotencyKey: trimmedIdempotencyKey } : {}),
    truncated,
    bodyBytes,
    maxResponseBytes,
    contentType,
    bodyText: text,
    ...(bodyJson !== undefined ? { bodyJson } : {}),
  };
}

export interface BrokeredHttpConnectorExecuteInput
  extends Omit<HttpConnectorExecuteInput, 'auth' | 'grantedScopes' | 'explicitConfirmation'> {
  controllerHome: string;
  credentialRef: string;
  executionNodeId: string;
  account?: string;
  authScheme?: 'bearer' | 'header';
  authHeaderName?: string;
  challengeState?: CredentialChallengeState;
  humanApprovalConfirmed?: boolean;
  resolveSecret: () => Promise<string> | string;
}

export async function executeBrokeredHttpApiConnector(
  config: HttpApiConnectorConfig,
  input: BrokeredHttpConnectorExecuteInput,
): Promise<BrokeredCredentialExecutionResult<HttpConnectorExecutionResult>> {
  const endpoint = config.endpoints[input.endpointId];
  if (!endpoint) {
    throw new HttpApiConnectorError(
      'HTTP_CONNECTOR_ENDPOINT_UNKNOWN',
      `Unknown endpoint '${input.endpointId}' on connector '${config.connectorId}'.`,
    );
  }
  const authScheme = input.authScheme ?? 'bearer';
  return executeWithBrokeredCredential({
    controllerHome: input.controllerHome,
    credentialRef: input.credentialRef,
    endpoint: input.baseOrigin,
    executionNodeId: input.executionNodeId,
    businessScope: endpoint.scope,
    account: input.account,
    executionChannel: 'direct_api',
    challengeState: input.challengeState,
    humanApprovalConfirmed: input.humanApprovalConfirmed,
    resolveSecret: input.resolveSecret,
    execute: (secretMaterial, binding) =>
      executeHttpApiConnector(config, {
        endpointId: input.endpointId,
        baseOrigin: input.baseOrigin,
        pathParams: input.pathParams,
        query: input.query,
        headers: input.headers,
        body: input.body,
        idempotencyKey: input.idempotencyKey,
        grantedScopes: binding.allowedBusinessScopes,
        explicitConfirmation: input.humanApprovalConfirmed,
        auth: {
          type: authScheme,
          ...(input.authHeaderName ? { headerName: input.authHeaderName } : {}),
          secretMaterial,
        },
        fetchImpl: input.fetchImpl,
      }),
  });
}
