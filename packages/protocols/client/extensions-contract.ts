/**
 * Canonical cross-client Extensions contract for `components` and `subsystems`.
 *
 * Mobile-ready by construction: contains zero macOS, SwiftUI, localhost,
 * Keychain, or absolute host filesystem assumptions.
 */

export type ExtensionKind = 'component' | 'subsystem';

export type ExtensionTier = 'tier1_hot' | 'tier2_restart';

export type ComponentRendererKind = 'declarative_json' | 'mermaid' | 'sandboxed_web';

export type SubsystemUIMode = 'sdui' | 'sandboxed_web' | 'native_bundle';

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

export interface SubsystemActionSpec {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  /** Optional JSON Schema describing the expected output row or object shape. */
  outputSchema?: Record<string, unknown>;
  /** Declarative SQL query or named handler executed inside the subsystem's sandbox. */
  sqlTemplate?: string;
}

export interface NativeBundleTrustSpec {
  /** SHA-256 hex digest of the reviewed native bundle artifact. */
  sha256: string;
  /** Explicit signer / reviewer identity that attested this native bundle. */
  signer: string;
  /** Optional minimum compatible host client version. */
  minHostVersion?: string;
}

export interface SubsystemUISpec {
  mode: SubsystemUIMode;
  /** Entry HTML/JSON/bundle identifier relative to the subsystem's `ui/` directory. */
  entry: string;
  /** Optional native bundle identifier when `tier === 'tier2_restart'`. */
  nativeBundleId?: string;
  /** Explicit trust & signature attestation required when `mode === 'native_bundle'`. */
  nativeBundleTrust?: NativeBundleTrustSpec;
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

export interface ExtensionBackupBundle {
  schemaVersion: 1;
  bundleId: string;
  mode: ExtensionBackupMode;
  createdAt: string;
  entries: ExtensionBackupEntry[];
}

export interface BotExtensionToolDescriptor {
  toolName: string;
  extensionId: string;
  actionName: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}

const VALID_EXTENSION_ID = /^[a-z][a-z0-9_-]{1,63}$/;

export function assertValidExtensionId(id: string): void {
  if (!VALID_EXTENSION_ID.test(id)) {
    throw new Error(`INVALID_EXTENSION_ID: "${id}" must match /^[a-z][a-z0-9_-]{1,63}$/`);
  }
}

const VALID_COMPONENT_RENDERERS: ReadonlySet<string> = new Set([
  'declarative_json',
  'mermaid',
  'sandboxed_web',
]);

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
  if (manifest.ui.mode === 'native_bundle') {
    if (manifest.tier !== 'tier2_restart') {
      throw new Error(`NATIVE_BUNDLE_REQUIRES_TIER2_RESTART: ${manifest.id}`);
    }
    if (!manifest.ui.nativeBundleId?.trim()) {
      throw new Error(`NATIVE_BUNDLE_ID_REQUIRED: ${manifest.id}`);
    }
    const trust = manifest.ui.nativeBundleTrust;
    if (!trust || !/^[a-f0-9]{64}$/i.test(trust.sha256) || !trust.signer.trim()) {
      throw new Error(`NATIVE_BUNDLE_TRUST_REQUIRED: ${manifest.id}`);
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
