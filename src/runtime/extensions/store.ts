import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  isSubsystemCapabilityGranted,
  type BotExtensionToolDescriptor,
  type ComponentManifest,
  type ExtensionBackupBundle,
  type ExtensionBackupEntry,
  type ExtensionBackupMode,
  type ExtensionKind,
  type ExtensionRegistryEntry,
  type SubsystemManifest,
  type UserPluginManifest,
} from '../../../packages/protocols/client/extensions-contract';
import {
  assertValidExtensionId,
  validateComponentManifest,
  validateSubsystemManifest,
  validateUserPluginManifest,
} from '../../../packages/protocols/client/extensions-contract';
import { resolveControllerHome } from '../../effects/controller-home';
import {
  applyRevokedCapabilitiesFilter,
  assertSafeCapabilities,
  assertSafeSubsystemSql,
  loadRevokedSubsystemCapabilities,
  recordRevokedSubsystemCapabilities,
  removeSubsystemRuntimeArtifacts,
} from './lifecycle-policy';
import {
  collectFilesRecursive,
  computeBackupDiffCounts,
  exportExternalMcpBackup,
  listExternalMcpServerIdsAtRoot,
  mergeExternalMcpServersAtRoot,
  verifyBackupEntries,
  verifyExternalMcpBackup,
} from './backup-helpers';

export const FORGE_SUBSYSTEM_DESIGN_SYSTEM_PROMPT = [
  'Forge Subsystem UI Design System (Precision Porcelain / Precision Graphite):',
  '1. De-SaaS-ification & Open Canvas: Do NOT render redundant top hero banners, marketing headers, or nested card walls; the host 40pt header already shows title, version, reload, info, export, and AI-modify actions.',
  '2. Theme Tokens (Light & Dark): In sandboxedWeb HTML/CSS, always style against host-injected CSS variables (var(--forge-bg), var(--forge-surface), var(--forge-surface-elevated), var(--forge-surface-recessed), var(--forge-ink), var(--forge-ink-secondary), var(--forge-ink-tertiary), var(--forge-accent), var(--forge-positive), var(--forge-warning), var(--forge-hairline), var(--forge-radius), var(--forge-font-sans)) instead of hardcoded SaaS indigo/slate palettes.',
  '3. Structure & Density: Use 0.5px/1px hairline dividers, flat open-canvas tables/lists, tabular numerals for metrics, and concise Chinese labels. Prefer native SDUI components (tabs, dataTable, chart, form) when standard CRUD + analytics suffice.',
].join('\n');

interface SqliteStatement {
  get(...parameters: unknown[]): unknown;
  all(...parameters: unknown[]): unknown[];
  run(...parameters: unknown[]): unknown;
  finalize?(): void;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  Database?: new (path: string) => SqliteDatabase;
  DatabaseSync?: new (path: string) => SqliteDatabase;
}

const require = createRequire(import.meta.url);

function openSqlite(dbPath: string): SqliteDatabase {
  mkdirSync(dirname(dbPath), { recursive: true });
  let mod: SqliteModule | undefined;
  try {
    mod = require('bun:sqlite') as SqliteModule;
  } catch {
    mod = require('node:sqlite') as SqliteModule;
  }
  const Ctor = mod.Database ?? mod.DatabaseSync;
  if (!Ctor) {
    throw new Error('SQLITE_RUNTIME_UNAVAILABLE');
  }
  return new Ctor(dbPath);
}

function assertPathInside(baseDir: string, targetPath: string, errorCode: string, displayPath: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(baseDir, targetPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel === '' || rel === '.' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    return resolvedTarget;
  }
  throw new Error(`${errorCode}: ${displayPath}`);
}

function createConsistentSqliteSnapshot(dbPath: string, destPath: string): void {
  mkdirSync(dirname(destPath), { recursive: true });
  if (existsSync(destPath)) {
    rmSync(destPath, { force: true });
  }
  const db = openSqlite(dbPath);
  try {
    const escapedDest = destPath.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escapedDest}'`);
  } catch {
    copyFileSync(dbPath, destPath);
  } finally {
    db.close();
  }
}

function sha256File(filePath: string): string {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function readJsonIfExists<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

export interface ExtensionRegistryState {
  schemaVersion: 1;
  entries: ExtensionRegistryEntry[];
}

export function resolveExtensionsRoot(controllerHome?: string): string {
  return join(resolveControllerHome(controllerHome), 'extensions');
}

function registryPath(controllerHome?: string): string {
  return join(resolveExtensionsRoot(controllerHome), 'registry.json');
}

function loadRegistry(controllerHome?: string): ExtensionRegistryState {
  return (
    readJsonIfExists<ExtensionRegistryState>(registryPath(controllerHome)) ?? {
      schemaVersion: 1,
      entries: [],
    }
  );
}

function saveRegistry(state: ExtensionRegistryState, controllerHome?: string): void {
  writeJsonAtomic(registryPath(controllerHome), state);
}

function upsertRegistryEntry(entry: ExtensionRegistryEntry, controllerHome?: string): void {
  const registry = loadRegistry(controllerHome);
  const index = registry.entries.findIndex((item) => item.kind === entry.kind && item.id === entry.id);
  if (index >= 0) {
    registry.entries[index] = entry;
  } else {
    registry.entries.push(entry);
  }
  saveRegistry(registry, controllerHome);
}

export function listExtensions(controllerHome?: string): ExtensionRegistryEntry[] {
  return loadRegistry(controllerHome).entries;
}

export function componentDir(id: string, controllerHome?: string): string {
  assertValidExtensionId(id);
  return join(resolveExtensionsRoot(controllerHome), 'components', id);
}

export function subsystemDir(id: string, controllerHome?: string): string {
  assertValidExtensionId(id);
  return join(resolveExtensionsRoot(controllerHome), 'subsystems', id);
}

export function pluginDir(id: string, controllerHome?: string): string {
  assertValidExtensionId(id);
  return join(resolveExtensionsRoot(controllerHome), 'plugins', id);
}

function extensionDir(kind: ExtensionKind, id: string, controllerHome?: string): string {
  if (kind === 'component') return componentDir(id, controllerHome);
  if (kind === 'subsystem') return subsystemDir(id, controllerHome);
  return pluginDir(id, controllerHome);
}

export interface ExtensionSaveOptions {
  /** Optional CAS guard: requires the currently active version to match (0 when not yet installed). */
  expectedActiveVersion?: number;
}

function assertExpectedActiveVersion(
  kind: ExtensionKind,
  id: string,
  expectedActiveVersion: number | undefined,
  controllerHome?: string,
): void {
  if (expectedActiveVersion === undefined) return;
  const current = loadRegistry(controllerHome).entries.find((item) => item.kind === kind && item.id === id);
  const currentVersion = current?.activeVersion ?? 0;
  if (currentVersion !== expectedActiveVersion) {
    throw new Error(
      `EXTENSION_VERSION_CONFLICT: ${kind}:${id} expected activeVersion=${expectedActiveVersion}, actual=${currentVersion}`,
    );
  }
}

export function saveComponent(
  manifest: ComponentManifest,
  controllerHome?: string,
  options?: ExtensionSaveOptions,
): ExtensionRegistryEntry {
  validateComponentManifest(manifest);
  assertExpectedActiveVersion('component', manifest.id, options?.expectedActiveVersion, controllerHome);
  const root = componentDir(manifest.id, controllerHome);
  const versionPath = join(root, 'versions', `v${manifest.version}`, 'manifest.json');
  writeJsonAtomic(versionPath, manifest);
  writeJsonAtomic(join(root, 'manifest.json'), manifest);

  const entry: ExtensionRegistryEntry = {
    kind: 'component',
    id: manifest.id,
    title: manifest.title,
    activeVersion: manifest.version,
    enabled: manifest.enabled,
    tier: manifest.tier,
    pendingRestart: manifest.tier === 'tier2_restart',
    updatedAt: manifest.updatedAt,
  };
  upsertRegistryEntry(entry, controllerHome);
  return entry;
}

export function getComponent(id: string, controllerHome?: string): ComponentManifest | undefined {
  return readJsonIfExists<ComponentManifest>(join(componentDir(id, controllerHome), 'manifest.json'));
}

export function rollbackComponentVersion(
  id: string,
  targetVersion: number,
  controllerHome?: string,
): ComponentManifest {
  const root = componentDir(id, controllerHome);
  const archived = readJsonIfExists<ComponentManifest>(join(root, 'versions', `v${targetVersion}`, 'manifest.json'));
  if (!archived) {
    throw new Error(`COMPONENT_VERSION_NOT_FOUND: ${id}@v${targetVersion}`);
  }
  const restored: ComponentManifest = {
    ...archived,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(join(root, 'manifest.json'), restored);
  upsertRegistryEntry(
    {
      kind: 'component',
      id: restored.id,
      title: restored.title,
      activeVersion: restored.version,
      enabled: restored.enabled,
      tier: restored.tier,
      pendingRestart: restored.tier === 'tier2_restart',
      updatedAt: restored.updatedAt,
    },
    controllerHome,
  );
  return restored;
}

export function setExtensionEnabled(
  kind: ExtensionKind,
  id: string,
  enabled: boolean,
  controllerHome?: string,
): ExtensionRegistryEntry {
  assertValidExtensionId(id);
  const registry = loadRegistry(controllerHome);
  const entry = registry.entries.find((item) => item.kind === kind && item.id === id);
  if (!entry) {
    throw new Error(`EXTENSION_NOT_FOUND: ${kind}:${id}`);
  }
  const now = new Date().toISOString();
  entry.enabled = enabled;
  entry.updatedAt = now;
  saveRegistry(registry, controllerHome);

  if (kind === 'component') {
    const manifest = getComponent(id, controllerHome);
    if (manifest) {
      writeJsonAtomic(join(componentDir(id, controllerHome), 'manifest.json'), {
        ...manifest,
        enabled,
        updatedAt: now,
      });
    }
  } else if (kind === 'subsystem') {
    const manifest = getSubsystem(id, controllerHome);
    if (manifest) {
      writeJsonAtomic(join(subsystemDir(id, controllerHome), 'manifest.json'), {
        ...manifest,
        enabled,
        updatedAt: now,
      });
    }
  } else {
    const manifest = getUserPlugin(id, controllerHome);
    if (manifest) {
      writeJsonAtomic(join(pluginDir(id, controllerHome), 'manifest.json'), {
        ...manifest,
        enabled,
        updatedAt: now,
      });
    }
  }
  return entry;
}

export function saveSubsystem(
  manifest: SubsystemManifest,
  uiFiles?: Record<string, string>,
  controllerHome?: string,
  options?: ExtensionSaveOptions,
): { entry: ExtensionRegistryEntry; snapshotPath?: string; appliedMigrations: number[] } {
  // Phase 1: Validate (contract, CAS version guard, capabilities, UI paths, SQL safety)
  validateSubsystemManifest(manifest);
  assertExpectedActiveVersion('subsystem', manifest.id, options?.expectedActiveVersion, controllerHome);
  assertSafeCapabilities(manifest.permissions.allowedCapabilities);
  const root = subsystemDir(manifest.id, controllerHome);
  const effectiveManifest = applyRevokedCapabilitiesFilter(root, manifest);
  const uiRoot = join(root, 'ui');
  assertPathInside(uiRoot, effectiveManifest.ui.entry, 'INVALID_UI_RELATIVE_PATH', effectiveManifest.ui.entry);
  if (uiFiles) {
    for (const relPath of Object.keys(uiFiles)) {
      assertPathInside(uiRoot, relPath, 'INVALID_UI_RELATIVE_PATH', relPath);
    }
  }
  for (const migration of effectiveManifest.migrations) {
    assertSafeSubsystemSql(migration.sql, `${effectiveManifest.id}@m${migration.version}`);
  }
  for (const action of effectiveManifest.actions) {
    if (action.sqlTemplate) {
      assertSafeSubsystemSql(action.sqlTemplate, `${effectiveManifest.id}.${action.name}`, true);
    }
  }

  // Phase 2: Stage immutable version bundle without mutating the currently active version
  const stagingRoot = join(root, 'staging', `v${effectiveManifest.version}-${Date.now()}`);
  mkdirSync(stagingRoot, { recursive: true });
  const dbPath = join(root, 'data.sqlite');
  let snapshotPath: string | undefined;
  const appliedMigrations: number[] = [];

  try {
    writeJsonAtomic(join(stagingRoot, 'manifest.json'), effectiveManifest);
    if (uiFiles) {
      const stagedUiRoot = join(stagingRoot, 'ui');
      for (const [relPath, content] of Object.entries(uiFiles)) {
        const stagedTarget = assertPathInside(stagedUiRoot, relPath, 'INVALID_UI_RELATIVE_PATH', relPath);
        mkdirSync(dirname(stagedTarget), { recursive: true });
        writeFileSync(stagedTarget, content, 'utf8');
      }
    }

    // Phase 3: Snapshot + transactional Migrate
    if (existsSync(dbPath)) {
      const snapDir = join(root, 'snapshots');
      mkdirSync(snapDir, { recursive: true });
      snapshotPath = join(snapDir, `data-${Date.now()}-before-v${manifest.version}.sqlite`);
      createConsistentSqliteSnapshot(dbPath, snapshotPath);
    }

    if (manifest.permissions.storageScope === 'isolated_sqlite') {
      const db = openSqlite(dbPath);
      try {
        db.exec(
          'CREATE TABLE IF NOT EXISTS _forge_migrations (version INTEGER PRIMARY KEY, description TEXT NOT NULL, applied_at TEXT NOT NULL)',
        );
        const appliedRows = db.prepare('SELECT version FROM _forge_migrations').all() as Array<{
          version: number;
        }>;
        const appliedSet = new Set(appliedRows.map((row) => row.version));
        const pendingMigrations = manifest.migrations.filter((migration) => !appliedSet.has(migration.version));
        if (pendingMigrations.length > 0) {
          db.exec('BEGIN IMMEDIATE');
          try {
            for (const migration of pendingMigrations) {
              db.exec(migration.sql);
              db.prepare('INSERT INTO _forge_migrations (version, description, applied_at) VALUES (?, ?, ?)').run(
                migration.version,
                migration.description,
                new Date().toISOString(),
              );
              appliedMigrations.push(migration.version);
            }
            db.exec('COMMIT');
          } catch (migrationError) {
            try {
              db.exec('ROLLBACK');
            } catch {
              // ignore rollback error when transaction already aborted
            }
            throw migrationError;
          }
        }
      } finally {
        db.close();
      }
    }

    // Phase 4: Ready -> Activate (archive immutable version, sync active UI/manifest, update registry)
    const versionRoot = join(root, 'versions', `v${manifest.version}`);
    const versionUiRoot = join(versionRoot, 'ui');
    if (uiFiles) {
      for (const [relPath, content] of Object.entries(uiFiles)) {
        const archivedTarget = assertPathInside(versionUiRoot, relPath, 'INVALID_UI_RELATIVE_PATH', relPath);
        mkdirSync(dirname(archivedTarget), { recursive: true });
        writeFileSync(archivedTarget, content, 'utf8');
        const activeTarget = assertPathInside(uiRoot, relPath, 'INVALID_UI_RELATIVE_PATH', relPath);
        mkdirSync(dirname(activeTarget), { recursive: true });
        writeFileSync(activeTarget, content, 'utf8');
      }
    }
    writeJsonAtomic(join(versionRoot, 'manifest.json'), effectiveManifest);
    writeJsonAtomic(join(root, 'manifest.json'), effectiveManifest);

    const entry: ExtensionRegistryEntry = {
      kind: 'subsystem',
      id: effectiveManifest.id,
      title: effectiveManifest.title,
      activeVersion: effectiveManifest.version,
      enabled: effectiveManifest.enabled,
      tier: effectiveManifest.tier,
      pendingRestart: effectiveManifest.tier === 'tier2_restart',
      updatedAt: effectiveManifest.updatedAt,
    };
    upsertRegistryEntry(entry, controllerHome);
    return { entry, snapshotPath, appliedMigrations };
  } catch (error) {
    if (snapshotPath && existsSync(snapshotPath) && appliedMigrations.length > 0) {
      try {
        copyFileSync(snapshotPath, dbPath);
      } catch {
        // best-effort recovery from pre-mutation consistent snapshot
      }
    }
    throw error;
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export function getSubsystem(id: string, controllerHome?: string): SubsystemManifest | undefined {
  return readJsonIfExists<SubsystemManifest>(join(subsystemDir(id, controllerHome), 'manifest.json'));
}

export function rollbackSubsystemVersion(
  id: string,
  targetVersion: number,
  controllerHome?: string,
): SubsystemManifest {
  const root = subsystemDir(id, controllerHome);
  const versionRoot = join(root, 'versions', `v${targetVersion}`);
  const archived = readJsonIfExists<SubsystemManifest>(join(versionRoot, 'manifest.json'));
  if (!archived) {
    throw new Error(`SUBSYSTEM_VERSION_NOT_FOUND: ${id}@v${targetVersion}`);
  }
  const versionUiRoot = join(versionRoot, 'ui');
  if (existsSync(versionUiRoot)) {
    const uiRoot = join(root, 'ui');
    for (const srcFile of collectFilesRecursive(versionUiRoot)) {
      const rel = relative(versionUiRoot, srcFile);
      const destFile = assertPathInside(uiRoot, rel, 'INVALID_UI_RELATIVE_PATH', rel);
      mkdirSync(dirname(destFile), { recursive: true });
      copyFileSync(srcFile, destFile);
    }
  }
  const restored: SubsystemManifest = applyRevokedCapabilitiesFilter(root, {
    ...archived,
    updatedAt: new Date().toISOString(),
  });
  writeJsonAtomic(join(root, 'manifest.json'), restored);
  upsertRegistryEntry(
    {
      kind: 'subsystem',
      id: restored.id,
      title: restored.title,
      activeVersion: restored.version,
      enabled: restored.enabled,
      tier: restored.tier,
      pendingRestart: restored.tier === 'tier2_restart',
      updatedAt: restored.updatedAt,
    },
    controllerHome,
  );
  return restored;
}

export function revokeSubsystemCapabilities(
  id: string,
  capabilitiesToRevoke: readonly string[],
  controllerHome?: string,
): SubsystemManifest {
  const manifest = getSubsystem(id, controllerHome);
  if (!manifest) throw new Error(`SUBSYSTEM_NOT_FOUND: ${id}`);
  const root = subsystemDir(id, controllerHome);
  const revoked = recordRevokedSubsystemCapabilities(root, capabilitiesToRevoke);
  const updated: SubsystemManifest = {
    ...manifest,
    permissions: {
      ...manifest.permissions,
      allowedCapabilities: manifest.permissions.allowedCapabilities.filter((cap) => !revoked.has(cap)),
    },
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(join(root, 'manifest.json'), updated);
  return updated;
}

export function saveUserPlugin(
  manifest: UserPluginManifest,
  controllerHome?: string,
  options?: ExtensionSaveOptions,
): ExtensionRegistryEntry {
  validateUserPluginManifest(manifest);
  assertExpectedActiveVersion('plugin', manifest.id, options?.expectedActiveVersion, controllerHome);
  const root = pluginDir(manifest.id, controllerHome);
  const versionPath = join(root, 'versions', `v${manifest.version}`, 'manifest.json');
  writeJsonAtomic(versionPath, manifest);
  writeJsonAtomic(join(root, 'manifest.json'), manifest);
  const entry: ExtensionRegistryEntry = {
    kind: 'plugin',
    id: manifest.id,
    title: manifest.title,
    activeVersion: manifest.version,
    enabled: manifest.enabled,
    tier: manifest.tier,
    pendingRestart: manifest.tier === 'tier2_restart',
    updatedAt: manifest.updatedAt,
  };
  upsertRegistryEntry(entry, controllerHome);
  return entry;
}

export function getUserPlugin(id: string, controllerHome?: string): UserPluginManifest | undefined {
  return readJsonIfExists<UserPluginManifest>(join(pluginDir(id, controllerHome), 'manifest.json'));
}

export function rollbackUserPluginVersion(
  id: string,
  targetVersion: number,
  controllerHome?: string,
): UserPluginManifest {
  const root = pluginDir(id, controllerHome);
  const archived = readJsonIfExists<UserPluginManifest>(join(root, 'versions', `v${targetVersion}`, 'manifest.json'));
  if (!archived) {
    throw new Error(`PLUGIN_VERSION_NOT_FOUND: ${id}@v${targetVersion}`);
  }
  const restored: UserPluginManifest = {
    ...archived,
    updatedAt: new Date().toISOString(),
  };
  writeJsonAtomic(join(root, 'manifest.json'), restored);
  upsertRegistryEntry(
    {
      kind: 'plugin',
      id: restored.id,
      title: restored.title,
      activeVersion: restored.version,
      enabled: restored.enabled,
      tier: restored.tier,
      pendingRestart: restored.tier === 'tier2_restart',
      updatedAt: restored.updatedAt,
    },
    controllerHome,
  );
  return restored;
}

export function uninstallExtension(
  kind: ExtensionKind,
  id: string,
  controllerHome?: string,
  options?: { retainData?: boolean },
): { removed: boolean; dataRetained: boolean; dataPath?: string } {
  assertValidExtensionId(id);
  const registry = loadRegistry(controllerHome);
  const nextEntries = registry.entries.filter((item) => !(item.kind === kind && item.id === id));
  const removedFromRegistry = nextEntries.length !== registry.entries.length;
  if (removedFromRegistry) saveRegistry({ ...registry, entries: nextEntries }, controllerHome);
  const targetDir = extensionDir(kind, id, controllerHome);
  const dirExisted = existsSync(targetDir);
  if (options?.retainData === true && kind === 'subsystem' && dirExisted) {
    const retained = removeSubsystemRuntimeArtifacts(targetDir);
    return { removed: removedFromRegistry || dirExisted, dataRetained: true, ...retained };
  }
  if (dirExisted) rmSync(targetDir, { recursive: true, force: true });
  return { removed: removedFromRegistry || dirExisted, dataRetained: false };
}

export function getSubsystemUiFile(
  id: string,
  relativePath?: string,
  controllerHome?: string,
): { id: string; entry: string; content: string } {
  const manifest = getSubsystem(id, controllerHome);
  if (!manifest) {
    throw new Error(`SUBSYSTEM_NOT_FOUND: ${id}`);
  }
  const targetRel = (relativePath?.trim() || manifest.ui.entry).trim();
  const uiRoot = join(subsystemDir(id, controllerHome), 'ui');
  const fullPath = assertPathInside(uiRoot, targetRel, 'INVALID_UI_RELATIVE_PATH', targetRel);
  if (!existsSync(fullPath)) {
    throw new Error(`SUBSYSTEM_UI_FILE_NOT_FOUND: ${id}/${targetRel}`);
  }
  return {
    id: manifest.id,
    entry: targetRel,
    content: readFileSync(fullPath, 'utf8'),
  };
}

export function getBotToolDescriptors(controllerHome?: string): BotExtensionToolDescriptor[] {
  const tools: BotExtensionToolDescriptor[] = [];
  for (const entry of listExtensions(controllerHome)) {
    if (!entry.enabled) continue;
    if (entry.kind === 'subsystem') {
      const manifest = getSubsystem(entry.id, controllerHome);
      if (!manifest?.enabled) continue;
      for (const action of manifest.actions) {
        tools.push({
          toolName: `subsystem.${manifest.id}.${action.name}`,
          kind: 'subsystem',
          tier: manifest.tier,
          extensionId: manifest.id,
          actionName: action.name,
          description: action.description,
          readOnly: action.readOnly,
          inputSchema: action.inputSchema,
        });
      }
    } else if (entry.kind === 'plugin') {
      const manifest = getUserPlugin(entry.id, controllerHome);
      if (!manifest?.enabled) continue;
      for (const action of manifest.actions) {
        tools.push({
          toolName: `plugin.${manifest.id}.${action.name}`,
          kind: 'plugin',
          tier: manifest.tier,
          extensionId: manifest.id,
          actionName: action.name,
          description: action.description,
          readOnly: action.readOnly,
          inputSchema: action.inputSchema,
        });
      }
    }
  }
  return tools;
}

function buildNamedSqliteParams(sqlTemplate: string, input: Record<string, unknown>): Record<string, unknown> {
  const bound: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key.startsWith(':') || key.startsWith('$') || key.startsWith('@')) {
      bound[key] = value;
      continue;
    }
    if (sqlTemplate.includes(`$${key}`)) {
      bound[`$${key}`] = value;
    } else if (sqlTemplate.includes(`@${key}`)) {
      bound[`@${key}`] = value;
    } else {
      bound[`:${key}`] = value;
    }
  }
  return bound;
}

function validateNamedActionParams(
  id: string,
  actionName: string,
  inputSchema: Record<string, unknown>,
  input: Record<string, unknown>,
): void {
  const required = inputSchema.required;
  if (Array.isArray(required)) {
    for (const field of required) {
      if (typeof field === 'string' && (input[field] === undefined || input[field] === null)) {
        throw new Error(`SUBSYSTEM_ACTION_MISSING_PARAM: ${id}.${actionName} requires "${field}"`);
      }
    }
  }
  const properties = inputSchema.properties;
  if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
    const propMap = properties as Record<string, Record<string, unknown>>;
    if (inputSchema.additionalProperties === false) {
      for (const key of Object.keys(input)) {
        if (!(key in propMap)) {
          throw new Error(`SUBSYSTEM_ACTION_UNEXPECTED_PARAM: ${id}.${actionName} forbids "${key}"`);
        }
      }
    }
    for (const [key, schema] of Object.entries(propMap)) {
      const value = input[key];
      if (value === undefined || value === null) continue;
      const expectedType = schema?.type;
      if (expectedType === 'string' && typeof value !== 'string') {
        throw new Error(`SUBSYSTEM_ACTION_INVALID_PARAM_TYPE: ${id}.${actionName}.${key} expected string`);
      }
      if (expectedType === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error(`SUBSYSTEM_ACTION_INVALID_PARAM_TYPE: ${id}.${actionName}.${key} expected number`);
      }
      if (expectedType === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) {
        throw new Error(`SUBSYSTEM_ACTION_INVALID_PARAM_TYPE: ${id}.${actionName}.${key} expected integer`);
      }
      if (expectedType === 'boolean' && typeof value !== 'boolean') {
        throw new Error(`SUBSYSTEM_ACTION_INVALID_PARAM_TYPE: ${id}.${actionName}.${key} expected boolean`);
      }
    }
  }
}

export function assertSubsystemCapabilityAllowed(id: string, capabilityId: string, controllerHome?: string): void {
  const manifest = getSubsystem(id, controllerHome);
  if (!manifest?.enabled) {
    throw new Error(`SUBSYSTEM_UNAVAILABLE: ${id}`);
  }
  const normalizedCap = capabilityId.trim();
  if (!normalizedCap) {
    throw new Error(`SUBSYSTEM_CAPABILITY_DENIED: ${id} empty capability`);
  }
  if (loadRevokedSubsystemCapabilities(subsystemDir(id, controllerHome)).has(normalizedCap)) {
    throw new Error(`SUBSYSTEM_CAPABILITY_DENIED: ${id} revoked "${normalizedCap}"`);
  }
  if (!isSubsystemCapabilityGranted(manifest.permissions.allowedCapabilities, normalizedCap)) {
    throw new Error(`SUBSYSTEM_CAPABILITY_DENIED: ${id} is not granted "${normalizedCap}"`);
  }
}

export function assertSubsystemNetworkAllowed(id: string, controllerHome?: string): void {
  const manifest = getSubsystem(id, controllerHome);
  if (!manifest?.enabled) {
    throw new Error(`SUBSYSTEM_UNAVAILABLE: ${id}`);
  }
  if (!manifest.permissions.allowNetwork) {
    throw new Error(`SUBSYSTEM_NETWORK_DENIED: ${id} has allowNetwork=false`);
  }
}

function validateOutputObject(
  id: string,
  actionName: string,
  schema: Record<string, unknown>,
  value: Record<string, unknown>,
): void {
  const required = schema.required;
  if (Array.isArray(required)) {
    for (const field of required) {
      if (typeof field === 'string' && (value[field] === undefined || value[field] === null)) {
        throw new Error(`SUBSYSTEM_ACTION_OUTPUT_INVALID: ${id}.${actionName} missing "${field}"`);
      }
    }
  }
  const properties = schema.properties;
  if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
    const propMap = properties as Record<string, Record<string, unknown>>;
    for (const [key, propSchema] of Object.entries(propMap)) {
      const actual = value[key];
      if (actual === undefined || actual === null) continue;
      const expectedType = propSchema?.type;
      if (expectedType === 'string' && typeof actual !== 'string') {
        throw new Error(`SUBSYSTEM_ACTION_OUTPUT_INVALID: ${id}.${actionName}.${key} expected string`);
      }
      if (expectedType === 'number' && (typeof actual !== 'number' || !Number.isFinite(actual))) {
        throw new Error(`SUBSYSTEM_ACTION_OUTPUT_INVALID: ${id}.${actionName}.${key} expected number`);
      }
      if (expectedType === 'integer' && (typeof actual !== 'number' || !Number.isInteger(actual))) {
        throw new Error(`SUBSYSTEM_ACTION_OUTPUT_INVALID: ${id}.${actionName}.${key} expected integer`);
      }
      if (expectedType === 'boolean' && typeof actual !== 'boolean') {
        throw new Error(`SUBSYSTEM_ACTION_OUTPUT_INVALID: ${id}.${actionName}.${key} expected boolean`);
      }
    }
  }
}

export function validateSubsystemActionOutput(
  id: string,
  actionName: string,
  outputSchema: Record<string, unknown> | undefined,
  output: unknown,
): void {
  if (!outputSchema) return;
  if (Array.isArray(output)) {
    const itemSchema =
      outputSchema.type === 'array' && outputSchema.items && typeof outputSchema.items === 'object'
        ? (outputSchema.items as Record<string, unknown>)
        : outputSchema;
    for (const row of output) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error(`SUBSYSTEM_ACTION_OUTPUT_INVALID: ${id}.${actionName} expected object row`);
      }
      validateOutputObject(id, actionName, itemSchema, row as Record<string, unknown>);
    }
    return;
  }
  if (!output || typeof output !== 'object') {
    throw new Error(`SUBSYSTEM_ACTION_OUTPUT_INVALID: ${id}.${actionName} expected object output`);
  }
  validateOutputObject(id, actionName, outputSchema, output as Record<string, unknown>);
}

export function invokeSubsystemAction(
  id: string,
  actionName: string,
  params: unknown[] | Record<string, unknown> = [],
  controllerHome?: string,
  options?: { requireReadOnly?: boolean },
): unknown {
  const manifest = getSubsystem(id, controllerHome);
  if (!manifest?.enabled) {
    throw new Error(`SUBSYSTEM_UNAVAILABLE: ${id}`);
  }
  if (manifest.permissions.storageScope !== 'isolated_sqlite') {
    throw new Error(`SUBSYSTEM_STORAGE_PERMISSION_DENIED: ${id}`);
  }
  const action = manifest.actions.find((item) => item.name === actionName);
  if (!action) {
    throw new Error(`SUBSYSTEM_ACTION_NOT_FOUND: ${id}.${actionName}`);
  }
  if (options?.requireReadOnly && !action.readOnly) {
    throw new Error(`SUBSYSTEM_ACTION_NOT_READONLY: ${id}.${actionName}`);
  }
  if (!action.sqlTemplate) {
    throw new Error(`SUBSYSTEM_ACTION_NO_SQL_TEMPLATE: ${id}.${actionName}`);
  }
  assertSafeSubsystemSql(action.sqlTemplate, `${id}.${actionName}`, true);
  if (action.readOnly) {
    const normalized = action.sqlTemplate.trim().toUpperCase();
    if (!normalized.startsWith('SELECT') && !normalized.startsWith('WITH')) {
      throw new Error(`READONLY_ACTION_FORBIDS_MUTATION: ${id}.${actionName}`);
    }
  }
  const dbPath = join(subsystemDir(id, controllerHome), 'data.sqlite');
  const db = openSqlite(dbPath);
  try {
    if (action.readOnly) {
      db.exec('PRAGMA query_only = ON');
    }
    const stmt = db.prepare(action.sqlTemplate);
    let result: unknown;
    if (Array.isArray(params)) {
      result = action.readOnly ? stmt.all(...params) : stmt.run(...params);
    } else {
      validateNamedActionParams(id, actionName, action.inputSchema, params);
      const named = buildNamedSqliteParams(action.sqlTemplate, params);
      result = action.readOnly ? stmt.all(named) : stmt.run(named);
    }
    stmt.finalize?.();
    validateSubsystemActionOutput(id, actionName, action.outputSchema, result);
    return result;
  } finally {
    db.close();
  }
}

export function exportExtensionBackup(options: {
  mode: ExtensionBackupMode;
  controllerHome?: string;
  outputDir?: string;
  filter?: { kind: ExtensionKind; id: string };
}): { bundleDir: string; bundle: ExtensionBackupBundle } {
  const root = resolveExtensionsRoot(options.controllerHome);
  const bundleId = options.filter
    ? `${options.mode === 'full_backup' ? 'backup' : 'blueprint'}-${options.filter.kind}-${options.filter.id}-${Date.now()}`
    : `backup-${Date.now()}`;
  const bundleDir = options.outputDir ?? join(root, 'backups', bundleId);
  mkdirSync(bundleDir, { recursive: true });

  const entries: ExtensionBackupEntry[] = [];
  const registry = loadRegistry(options.controllerHome);
  const selectedEntries = options.filter
    ? registry.entries.filter((item) => item.kind === options.filter?.kind && item.id === options.filter?.id)
    : registry.entries;

  for (const item of selectedEntries) {
    const sourceRoot = extensionDir(item.kind, item.id, options.controllerHome);
    for (const srcFile of collectFilesRecursive(sourceRoot)) {
      const relToExt = relative(root, srcFile).replaceAll('\\', '/');
      const isDataFile = relToExt.endsWith('/data.sqlite') || relToExt.includes('/snapshots/');
      if ((options.mode === 'design_only' && isDataFile) || relToExt.includes('/snapshots/')) continue;
      const destFile = join(bundleDir, 'payload', relToExt);
      mkdirSync(dirname(destFile), { recursive: true });
      if (relToExt.endsWith('/data.sqlite')) {
        createConsistentSqliteSnapshot(srcFile, destFile);
      } else {
        copyFileSync(srcFile, destFile);
      }
      entries.push({
        kind: item.kind,
        id: item.id,
        version: item.activeVersion,
        relativePath: relToExt,
        sha256: sha256File(destFile),
        includesData: isDataFile,
      });
    }
  }

  const externalMcpServers = options.filter ? undefined : exportExternalMcpBackup(root, bundleDir);
  const bundle: ExtensionBackupBundle = {
    schemaVersion: 1,
    bundleId,
    mode: options.mode,
    createdAt: new Date().toISOString(),
    entries,
    ...(externalMcpServers ? { externalMcpServers } : {}),
  };
  writeJsonAtomic(join(bundleDir, 'bundle.json'), bundle);
  return { bundleDir, bundle };
}

function rehydrateRestoredExtension(kind: ExtensionKind, id: string, controllerHome?: string): boolean {
  const loaded =
    kind === 'component'
      ? getComponent(id, controllerHome)
      : kind === 'subsystem'
        ? getSubsystem(id, controllerHome)
        : getUserPlugin(id, controllerHome);
  if (!loaded) return false;
  const manifest =
    kind === 'subsystem'
      ? applyRevokedCapabilitiesFilter(subsystemDir(id, controllerHome), loaded as SubsystemManifest)
      : loaded;
  if (kind === 'subsystem' && manifest !== loaded) writeJsonAtomic(join(subsystemDir(id, controllerHome), 'manifest.json'), manifest);
  const pendingRestart = manifest.tier === 'tier2_restart';
  upsertRegistryEntry(
    {
      kind,
      id: manifest.id,
      title: manifest.title,
      activeVersion: manifest.version,
      enabled: manifest.enabled,
      tier: manifest.tier,
      pendingRestart,
      updatedAt: manifest.updatedAt,
    },
    controllerHome,
  );
  return pendingRestart;
}

export function previewExtensionBackup(options: { bundleDir: string; controllerHome?: string }): {
  bundle: ExtensionBackupBundle;
  valid: boolean;
  errors: string[];
  itemCount: number;
  willAddCount: number;
  willOverwriteCount: number;
} {
  const bundle = readJsonIfExists<ExtensionBackupBundle>(join(options.bundleDir, 'bundle.json'));
  if (bundle?.schemaVersion !== 1) throw new Error('INVALID_EXTENSION_BACKUP_BUNDLE');
  const payloadRoot = resolve(options.bundleDir, 'payload');
  const errors: string[] = [];
  try {
    verifyBackupEntries(bundle.entries, payloadRoot);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  let verifiedServerIds: string[] | undefined;
  try {
    verifiedServerIds = verifyExternalMcpBackup(bundle.externalMcpServers, payloadRoot).map((server) => server.id);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  const uniqueItems = new Set<string>(bundle.entries.map((e) => `${e.kind}:${e.id}`));
  for (const serverId of verifiedServerIds ?? bundle.externalMcpServers?.serverIds ?? []) {
    uniqueItems.add(`mcp_server:${serverId}`);
  }
  const existingKeys = new Set<string>(
    loadRegistry(options.controllerHome).entries.map((item) => `${item.kind}:${item.id}`),
  );
  for (const serverId of listExternalMcpServerIdsAtRoot(resolveExtensionsRoot(options.controllerHome))) {
    existingKeys.add(`mcp_server:${serverId}`);
  }
  return {
    bundle,
    valid: errors.length === 0,
    errors,
    ...computeBackupDiffCounts(uniqueItems, existingKeys),
  };
}

export function importExtensionBackup(options: { bundleDir: string; controllerHome?: string }): {
  restoredIds: string[];
  pendingRestartIds: string[];
} {
  const bundle = readJsonIfExists<ExtensionBackupBundle>(join(options.bundleDir, 'bundle.json'));
  if (bundle?.schemaVersion !== 1) throw new Error('INVALID_EXTENSION_BACKUP_BUNDLE');
  const root = resolveExtensionsRoot(options.controllerHome);
  const payloadRoot = resolve(options.bundleDir, 'payload');
  verifyBackupEntries(bundle.entries, payloadRoot);
  const verifiedExternalMcpServers = verifyExternalMcpBackup(bundle.externalMcpServers, payloadRoot);

  const restoredExtensionKeys = new Set<string>();
  const restoredIds = new Set<string>();
  const pendingRestartIds = new Set<string>();
  for (const entry of bundle.entries) {
    const srcFile = assertPathInside(payloadRoot, entry.relativePath, 'BACKUP_ENTRY_MISSING', entry.relativePath);
    const destFile = assertPathInside(root, entry.relativePath, 'INVALID_RESTORE_PATH', entry.relativePath);
    mkdirSync(dirname(destFile), { recursive: true });
    copyFileSync(srcFile, destFile);
    const key = `${entry.kind}:${entry.id}`;
    restoredExtensionKeys.add(key);
    restoredIds.add(key);
  }
  for (const key of restoredExtensionKeys) {
    const [kind, id] = key.split(':') as [ExtensionKind, string];
    if (rehydrateRestoredExtension(kind, id, options.controllerHome)) {
      pendingRestartIds.add(id);
    }
  }
  for (const key of mergeExternalMcpServersAtRoot(root, verifiedExternalMcpServers)) {
    restoredIds.add(key);
  }
  return {
    restoredIds: [...restoredIds],
    pendingRestartIds: [...pendingRestartIds],
  };
}
