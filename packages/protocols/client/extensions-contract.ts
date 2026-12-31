/**
 * Canonical cross-client Extensions contract for `components` and `subsystems`.
 *
 * Mobile-ready by construction: contains zero macOS, SwiftUI, localhost,
 * Keychain, or absolute host filesystem assumptions.
 */

export type ExtensionKind = 'component' | 'subsystem' | 'plugin';

export * from './external-mcp-contract';

export type ExtensionTier = 'tier1_hot' | 'tier2_restart';

export type ComponentRendererKind = 'declarative_json' | 'mermaid' | 'sandboxed_web';

export type SubsystemUIMode = 'sdui' | 'sandboxed_web';

export type ExtensionBackupMode = 'design_only' | 'full_backup';

export interface ExtensionPermissionScope {
  /** Scoped storage namespace (defaults to the extension's own isolated store). */
  storageScope: 'isolated_sqlite' | 'none';
  /** Allowed external MCP capability prefixes (e.g. ['finance.', 'gmail.read']). */
  allowedCapabilities: string[];
  /** Network access is disabled by default inside sandboxed renderers. */
  allowNetwork: boolean;
}

export interface ComponentManifest {
  schemaVersion: 1;
  kind: 'component';
  id: string;
  version: number;
  enabled: boolean;
  tier: ExtensionTier;
  title: string;
  description: string;
  renderer: ComponentRendererKind;
  /** Natural-language or intent hints so the Bot knows when to use this component. */
  triggerHints: string[];
  /** JSON Schema (or field map) describing the payload the Bot should emit. */
  propsSchema: Record<string, unknown>;
  /** Theme tokens / CSS variables / layout configuration modifiable by Ask Agent. */
  styleTokens: Record<string, string>;
  /** Template string (e.g., Mermaid template, declarative JSON layout, or HTML fragment). */
  template: string;
  updatedAt: string;
}

export interface SubsystemMigrationSpec {
  version: number;
  description: string;
  /** Additive SQL statements executed idempotently against the subsystem's SQLite DB. */
  sql: string;
}

export interface SubsystemCapabilityActionSpec {
  /** Target Forge capability ID (e.g. 'bot.control', 'workflow.run', 'browser.session'). */
  capabilityId: string;
  /** Target action name within the capability. */
  action: string;
  /** Optional static default arguments merged beneath caller-supplied params. */
  staticArguments?: Record<string, unknown>;
}

export interface SubsystemActionSpec {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  /** Optional JSON Schema describing the expected output row or object shape. */
  outputSchema?: Record<string, unknown>;
  /** Declarative SQL query or named handler executed inside the subsystem's isolated SQLite store. */
  sqlTemplate?: string;
  /** Governed Forge capability action executed within `manifest.permissions.allowedCapabilities`. */
  capability?: SubsystemCapabilityActionSpec;
  /** Governed Workflow ID executed when `manifest.permissions.allowedCapabilities` grants `workflow.`. */
  workflowId?: string;
}

export interface ExtensionTrustSpec {
  /** SHA-256 hex digest of the reviewed extension artifact. */
  sha256: string;
  /** Explicit signer / reviewer identity that attested this artifact. */
  signer: string;
  /** Optional minimum compatible host client version. */
  minHostVersion?: string;
}

export interface SubsystemUISpec {
  mode: SubsystemUIMode;
  /** Entry HTML/JSON identifier relative to the subsystem's `ui/` directory. */
  entry: string;
}

export interface SubsystemManifest {
  schemaVersion: 1;
  kind: 'subsystem';
  id: string;
  version: number;
  enabled: boolean;
  tier: ExtensionTier;
  title: string;
  description: string;
  permissions: ExtensionPermissionScope;
  migrations: SubsystemMigrationSpec[];
  actions: SubsystemActionSpec[];
  ui: SubsystemUISpec;
  /** Optional component IDs owned or reused by this subsystem for Bot summaries. */
  linkedComponentIds: string[];
  updatedAt: string;
}

export interface ExtensionRegistryEntry {
  kind: ExtensionKind;
  id: string;
  title: string;
  activeVersion: number;
  enabled: boolean;
  tier: ExtensionTier;
  /** True when a Tier 2 change was staged and requires client restart to load. */
  pendingRestart: boolean;
  updatedAt: string;
}

export interface ExtensionBackupEntry {
  kind: ExtensionKind;
  id: string;
  version: number;
  relativePath: string;
  sha256: string;
  includesData: boolean;
}

export interface ExtensionBackupExternalMcpServers {
  relativePath: string;
  sha256: string;
  serverIds: string[];
}

export interface ExtensionBackupBundle {
  schemaVersion: 1;
  bundleId: string;
  mode: ExtensionBackupMode;
  createdAt: string;
  entries: ExtensionBackupEntry[];
  externalMcpServers?: ExtensionBackupExternalMcpServers;
}

export interface BotExtensionToolDescriptor {
  toolName: string;
  kind?: 'subsystem' | 'plugin';
  tier?: ExtensionTier;
  extensionId: string;
  actionName: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}

export interface ParsedBotExtensionToolName {
  kind: 'subsystem' | 'plugin';
  extensionId: string;
  actionName: string;
}

export function parseBotExtensionToolName(toolName: string): ParsedBotExtensionToolName | null {
  const trimmed = toolName.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3) return null;
  const [kind, extensionId, actionName] = parts;
  if (kind !== 'subsystem' && kind !== 'plugin') return null;
  if (!/^[a-z][a-z0-9_-]{1,63}$/.test(extensionId)) return null;
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(actionName)) return null;
  return { kind, extensionId, actionName };
}

const VALID_EXTENSION_ID = /^[a-z][a-z0-9_-]{1,63}$/;

export function assertValidExtensionId(id: string): void {
  if (!VALID_EXTENSION_ID.test(id)) {
    throw new Error(`INVALID_EXTENSION_ID: "${id}" must match /^[a-z][a-z0-9_-]{1,63}$/`);
  }
}

const VALID_COMPONENT_RENDERERS: ReadonlySet<string> = new Set(['declarative_json', 'mermaid', 'sandboxed_web']);

export function validateComponentManifest(manifest: ComponentManifest): void {
  assertValidExtensionId(manifest.id);
  if (manifest.schemaVersion !== 1) {
    throw new Error(`UNSUPPORTED_COMPONENT_SCHEMA_VERSION: ${manifest.schemaVersion}`);
  }
  if (!Number.isInteger(manifest.version) || manifest.version < 1) {
    throw new Error(`INVALID_COMPONENT_VERSION: ${manifest.version}`);
  }
  if (!manifest.title.trim()) {
    throw new Error('COMPONENT_TITLE_REQUIRED');
  }
  if (!VALID_COMPONENT_RENDERERS.has(manifest.renderer)) {
    throw new Error(`INVALID_COMPONENT_RENDERER: ${manifest.renderer}`);
  }
}

export function validateComponentPayload(
  manifest: Pick<ComponentManifest, 'id' | 'propsSchema'>,
  payload: Record<string, unknown>,
): void {
  const schema = manifest.propsSchema;
  if (!schema || typeof schema !== 'object') return;
  const required = schema.required;
  if (Array.isArray(required)) {
    for (const field of required) {
      if (typeof field === 'string' && (payload[field] === undefined || payload[field] === null)) {
        throw new Error(`COMPONENT_PAYLOAD_MISSING_PROP: ${manifest.id} requires "${field}"`);
      }
    }
  }
  const properties = schema.properties;
  if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
    const propMap = properties as Record<string, Record<string, unknown>>;
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(payload)) {
        if (!(key in propMap)) {
          throw new Error(`COMPONENT_PAYLOAD_UNEXPECTED_PROP: ${manifest.id} forbids "${key}"`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(propMap)) {
      const value = payload[key];
      if (value === undefined || value === null) continue;
      const expectedType = propSchema?.type;
      if (expectedType === 'string' && typeof value !== 'string') {
        throw new Error(`COMPONENT_PAYLOAD_INVALID_TYPE: ${manifest.id}.${key} expected string`);
      }
      if (expectedType === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error(`COMPONENT_PAYLOAD_INVALID_TYPE: ${manifest.id}.${key} expected number`);
      }
      if (expectedType === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) {
        throw new Error(`COMPONENT_PAYLOAD_INVALID_TYPE: ${manifest.id}.${key} expected integer`);
      }
      if (expectedType === 'boolean' && typeof value !== 'boolean') {
        throw new Error(`COMPONENT_PAYLOAD_INVALID_TYPE: ${manifest.id}.${key} expected boolean`);
      }
      if (expectedType === 'array' && !Array.isArray(value)) {
        throw new Error(`COMPONENT_PAYLOAD_INVALID_TYPE: ${manifest.id}.${key} expected array`);
      }
    }
  }
}

const VALID_SUBSYSTEM_UI_MODES: ReadonlySet<string> = new Set(['sdui', 'sandboxed_web']);

export function isSubsystemCapabilityGranted(allowedCapabilities: readonly string[], capabilityId: string): boolean {
  const normalizedCap = capabilityId.trim();
  if (!normalizedCap) return false;
  return allowedCapabilities.some((grant) => {
    const trimmed = grant.trim();
    if (!trimmed || trimmed === '*' || trimmed === '**' || trimmed.startsWith('*')) return false;
    if (trimmed.endsWith('.')) return normalizedCap.startsWith(trimmed);
    return normalizedCap === trimmed || normalizedCap.startsWith(`${trimmed}.`);
  });
}

export function validateSubsystemManifest(manifest: SubsystemManifest): void {
  assertValidExtensionId(manifest.id);
  if (manifest.schemaVersion !== 1) {
    throw new Error(`UNSUPPORTED_SUBSYSTEM_SCHEMA_VERSION: ${manifest.schemaVersion}`);
  }
  if (!Number.isInteger(manifest.version) || manifest.version < 1) {
    throw new Error(`INVALID_SUBSYSTEM_VERSION: ${manifest.version}`);
  }
  if (!manifest.title.trim()) {
    throw new Error('SUBSYSTEM_TITLE_REQUIRED');
  }
  if (!VALID_SUBSYSTEM_UI_MODES.has(manifest.ui.mode)) {
    throw new Error(`UNSUPPORTED_SUBSYSTEM_UI_MODE: ${String(manifest.ui.mode)}`);
  }
  for (const action of manifest.actions) {
    const kindCount =
      Number(Boolean(action.sqlTemplate)) + Number(Boolean(action.capability)) + Number(Boolean(action.workflowId));
    if (kindCount > 1) {
      throw new Error(`SUBSYSTEM_ACTION_MULTIPLE_BACKENDS: ${manifest.id}.${action.name}`);
    }
    if (action.capability) {
      const capId = action.capability.capabilityId?.trim() ?? '';
      const capAction = action.capability.action?.trim() ?? '';
      if (!capId || !capAction) {
        throw new Error(`SUBSYSTEM_CAPABILITY_ACTION_INVALID: ${manifest.id}.${action.name}`);
      }
      if (capId === 'controller.extensions') {
        throw new Error(`SUBSYSTEM_SELF_CAPABILITY_FORBIDDEN: ${manifest.id}.${action.name}`);
      }
      if (!isSubsystemCapabilityGranted(manifest.permissions.allowedCapabilities, capId)) {
        throw new Error(`SUBSYSTEM_CAPABILITY_DENIED: ${manifest.id} is not granted "${capId}"`);
      }
    }
    if (action.workflowId !== undefined) {
      const wfId = action.workflowId.trim();
      if (!wfId) {
        throw new Error(`SUBSYSTEM_WORKFLOW_ID_REQUIRED: ${manifest.id}.${action.name}`);
      }
      if (
        !isSubsystemCapabilityGranted(manifest.permissions.allowedCapabilities, 'workflow.run') &&
        !isSubsystemCapabilityGranted(manifest.permissions.allowedCapabilities, `workflow.${wfId}`)
      ) {
        throw new Error(`SUBSYSTEM_CAPABILITY_DENIED: ${manifest.id} is not granted "workflow.run"`);
      }
    }
  }
  let previousMigrationVersion = 0;
  for (const migration of manifest.migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= previousMigrationVersion) {
      throw new Error(`NON_MONOTONIC_MIGRATION_VERSION: ${migration.version} after ${previousMigrationVersion}`);
    }
    previousMigrationVersion = migration.version;
  }
}

export type UserPluginRuntimeKind = 'http_connector' | 'external_socket' | 'local_script';

export interface UserPluginHttpEndpointSpec {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate: string;
  scope: string;
  idempotent: boolean;
  requireIdempotencyKey?: boolean;
  allowedQueryKeys?: string[];
  maxResponseBytes?: number;
  timeoutMs?: number;
}

export interface UserPluginActionSpec {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  httpEndpoint?: UserPluginHttpEndpointSpec;
}

export interface UserPluginWebhookSpec {
  signatureHeader: string;
  signatureAlgorithm: 'hmac-sha256';
  signaturePrefix?: string;
  timestampHeader?: string;
  maxSkewSeconds?: number;
  allowedEventTypes?: string[];
}

export interface UserPluginManifest {
  schemaVersion: 1;
  kind: 'plugin';
  id: string;
  version: number;
  enabled: boolean;
  tier: ExtensionTier;
  title: string;
  description: string;
  pluginRuntime: UserPluginRuntimeKind;
  /** Allowed HTTPS origins when pluginRuntime === 'http_connector' (SSRF-safe). */
  allowedOrigins?: string[];
  /** Reference to a brokered credential in Forge Credentials (#288); never store raw secrets. */
  credentialRef?: string;
  /** How the brokered credential secret is injected into outbound HTTP requests. */
  authScheme?: 'bearer' | 'header';
  /** Header name used when authScheme === 'header' (defaults to 'X-API-Key'). */
  authHeaderName?: string;
  permissions: ExtensionPermissionScope;
  actions: UserPluginActionSpec[];
  webhook?: UserPluginWebhookSpec;
  trust?: ExtensionTrustSpec;
  updatedAt: string;
}

const VALID_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_PLUGIN_RUNTIMES = new Set<UserPluginRuntimeKind>(['http_connector', 'external_socket', 'local_script']);

export function validateUserPluginManifest(manifest: UserPluginManifest): void {
  if (manifest.schemaVersion !== 1 || manifest.kind !== 'plugin') {
    throw new Error('INVALID_PLUGIN_MANIFEST_HEADER');
  }
  assertValidExtensionId(manifest.id);
  if (!Number.isInteger(manifest.version) || manifest.version < 1) {
    throw new Error(`INVALID_EXTENSION_VERSION: ${manifest.version}`);
  }
  if (!manifest.title.trim()) {
    throw new Error('PLUGIN_TITLE_REQUIRED');
  }
  if (!manifest.description.trim()) {
    throw new Error('PLUGIN_DESCRIPTION_REQUIRED');
  }
  if (!VALID_PLUGIN_RUNTIMES.has(manifest.pluginRuntime)) {
    throw new Error(`INVALID_PLUGIN_RUNTIME: ${String(manifest.pluginRuntime)}`);
  }
  if (manifest.pluginRuntime !== 'http_connector' && manifest.tier !== 'tier2_restart') {
    throw new Error(`USER_PLUGIN_RUNTIME_REQUIRES_TIER2_RESTART: ${manifest.id}`);
  }
  if (!Array.isArray(manifest.actions) || manifest.actions.length === 0) {
    throw new Error(`USER_PLUGIN_ACTIONS_REQUIRED: ${manifest.id}`);
  }
  if (manifest.pluginRuntime === 'http_connector') {
    if (!Array.isArray(manifest.allowedOrigins) || manifest.allowedOrigins.length === 0) {
      throw new Error(`USER_PLUGIN_ALLOWED_ORIGINS_REQUIRED: ${manifest.id}`);
    }
    for (const rawOrigin of manifest.allowedOrigins) {
      let parsed: URL;
      try {
        parsed = new URL(rawOrigin);
      } catch {
        throw new Error(`USER_PLUGIN_INVALID_ORIGIN: ${rawOrigin}`);
      }
      if (
        parsed.protocol !== 'https:' ||
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash
      ) {
        throw new Error(`USER_PLUGIN_INSECURE_OR_INVALID_ORIGIN: ${rawOrigin}`);
      }
    }
  }
  const seenNames = new Set<string>();
  for (const action of manifest.actions) {
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(action.name)) {
      throw new Error(`INVALID_PLUGIN_ACTION_NAME: ${action.name}`);
    }
    if (seenNames.has(action.name)) {
      throw new Error(`DUPLICATE_PLUGIN_ACTION_NAME: ${action.name}`);
    }
    seenNames.add(action.name);
    if (!action.inputSchema || typeof action.inputSchema !== 'object' || Array.isArray(action.inputSchema)) {
      throw new Error(`INVALID_PLUGIN_ACTION_INPUT_SCHEMA: ${action.name}`);
    }
    if (manifest.pluginRuntime === 'http_connector') {
      const ep = action.httpEndpoint;
      if (!ep || !VALID_HTTP_METHODS.has(ep.method) || !ep.pathTemplate.startsWith('/') || !ep.scope.trim()) {
        throw new Error(`INVALID_PLUGIN_HTTP_ENDPOINT: ${action.name}`);
      }
    }
  }
  if (manifest.webhook) {
    if (!manifest.webhook.signatureHeader?.trim()) {
      throw new Error(`USER_PLUGIN_WEBHOOK_SIGNATURE_HEADER_REQUIRED: ${manifest.id}`);
    }
    if (manifest.webhook.signatureAlgorithm !== 'hmac-sha256') {
      throw new Error(`USER_PLUGIN_WEBHOOK_ALGORITHM_UNSUPPORTED: ${manifest.id}`);
    }
    if (
      manifest.webhook.maxSkewSeconds !== undefined &&
      (!Number.isInteger(manifest.webhook.maxSkewSeconds) || manifest.webhook.maxSkewSeconds <= 0)
    ) {
      throw new Error(`USER_PLUGIN_WEBHOOK_INVALID_SKEW: ${manifest.id}`);
    }
  }
}

export function createUserPluginScaffold(input: {
  id: string;
  title: string;
  description?: string;
  pluginRuntime?: UserPluginRuntimeKind;
  allowedOrigins?: string[];
  credentialRef?: string;
}): UserPluginManifest {
  const runtime = input.pluginRuntime ?? 'http_connector';
  const manifest: UserPluginManifest = {
    schemaVersion: 1,
    kind: 'plugin',
    id: input.id,
    version: 1,
    enabled: true,
    tier: runtime === 'http_connector' ? 'tier1_hot' : 'tier2_restart',
    title: input.title,
    description: input.description ?? `${input.title} user-authored Forge plugin`,
    pluginRuntime: runtime,
    ...(runtime === 'http_connector' ? { allowedOrigins: input.allowedOrigins ?? ['https://api.example.com'] } : {}),
    ...(input.credentialRef ? { credentialRef: input.credentialRef } : {}),
    permissions: {
      storageScope: 'none',
      allowedCapabilities: [],
      allowNetwork: runtime === 'http_connector',
    },
    actions: [
      {
        name: 'health_check',
        description: `Verify ${input.title} connectivity`,
        readOnly: true,
        inputSchema: { type: 'object', properties: {} },
        ...(runtime === 'http_connector'
          ? {
              httpEndpoint: {
                method: 'GET',
                pathTemplate: '/health',
                scope: 'read',
                idempotent: true,
              },
            }
          : {}),
      },
    ],
    updatedAt: new Date().toISOString(),
  };
  validateUserPluginManifest(manifest);
  return manifest;
}
