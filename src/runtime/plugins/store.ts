import { createHash, randomUUID } from 'crypto';
import { MAX_PLUGIN_ACTION_TIMEOUT_MS } from '../../../packages/plugin-runtime/external/index';
import { join } from 'path';
import type { RepositoryRecord } from '../../core/repository/types';
import {
  CONTROLLER_SCOPE_REPO_ID,
  FORGE_INSTANCE_SCOPE_KEY,
  controllerSystemRoot,
  ensureControllerHome,
  repositoryControllerRoot,
} from '../../effects/controller-home';
import { listRepositories } from '../repositories/registry';
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'fs';
import type { ExecutionJob, ResourceClaimSpec } from '../execution/jobs/types';
import {
  claimControllerSystem,
  claimGitRefsWithMode,
  claimHostService,
  claimProviderState,
  claimRepositoryState,
  providerStateResourceKey,
} from '../execution/process-runtime/resource-claims';
import { appendRuntimeEvent } from '../evidence/event-ledger';
import { redactSensitiveText, redactSensitiveValue } from '../evidence/sensitive-output';
import { readJsonFile, sanitizeFileComponent, writeJsonAtomic } from '../shared/json-files';
import { createFirstPartyPluginAdapterMap } from './first-party-registry';
import { applyFirstPartyPluginStateOverride } from './first-party-state';
import {
  reconcileFirstPartyExternalPluginRegistration,
  reconcileFirstPartyExternalPluginRegistrations,
} from './first-party-external-registration';
import { migrateLegacyControllerPluginConfigs } from './config-store';
import { getExternalPluginAdapter, listExternalPluginAdapters } from './external-adapter';
import {
  AssistantPluginError,
  isAssistantPluginError,
  toAssistantPluginError,
  type AssistantPluginEffectOutcome,
} from './errors';
import {
  findActivePluginCapabilityAuthorizationById,
  findActivePluginCapabilityAuthorization,
  migrateControllerPluginCapabilityAuthorizations,
  pluginCapabilityAuthorizationOwnerScope,
  recordPluginCapabilityAuthorization,
  type PluginCapabilityAuthorizationGrant,
} from './capability-authorization-grants';
import { markControllerContextProjectionDirty } from '../projections/controller-context';
import {
  acquireExecutionLeasesAsync,
  releaseExactExecutionLeasesAsync,
  renewExecutionLeases,
} from '../resources/leases/store';
import { iosSimulatorResourceKey } from '../resources/claims/conflicts';
import { isRuntimeWriteFenceError } from '../root/write-fence';
import { ControllerLockContentionError } from '../../effects/controller-locks';
import type {
  AssistantPluginAdapter,
  AssistantPluginActionDescriptor,
  AssistantPluginActionExecutionInput,
  AssistantPluginActionExecutionPorts,
  AssistantPluginActionRequest,
  AssistantPluginAuthorizationContext,
  AssistantPluginManifest,
  AssistantPluginRegistryIndex,
  AssistantPluginRegistryIndexEntry,
} from './types';

const PLUGIN_ADAPTERS = createFirstPartyPluginAdapterMap();

function resolvePluginAdapter(controllerHome: string, pluginId: string): AssistantPluginAdapter | undefined {
  return PLUGIN_ADAPTERS.get(pluginId) ?? getExternalPluginAdapter(controllerHome, pluginId);
}

/** Provider registrations stay addressable for Computer and diagnostics. Public execution does not. */
export function pluginProviderIsInternal(controllerHome: string, pluginId: string): boolean {
  if (PLUGIN_ADAPTERS.has(pluginId)) return false;
  return getExternalPluginAdapter(controllerHome, pluginId)?.exposure === 'internal';
}

function assertPublicPlugin(controllerHome: string, pluginId: string): void {
  if (!pluginProviderIsInternal(controllerHome, pluginId)) return;
  throw new Error(`PLUGIN_PROVIDER_NOT_PUBLIC: ${pluginId} is an internal Computer provider. Use the computer plugin.`);
}

function listPluginAdapters(controllerHome: string): AssistantPluginAdapter[] {
  const firstParty = [...PLUGIN_ADAPTERS.values()].filter((adapter) => adapter.exposure !== 'internal');
  const external = listExternalPluginAdapters(controllerHome).filter(
    (adapter) => !PLUGIN_ADAPTERS.has(adapter.pluginId) && adapter.exposure !== 'internal',
  );
  return [...firstParty, ...external];
}

export function assistantPluginScope(
  pluginId: string,
  controllerHome?: string,
): AssistantPluginAdapter['scope'] | undefined {
  return (
    PLUGIN_ADAPTERS.get(pluginId)?.scope ??
    (controllerHome ? getExternalPluginAdapter(controllerHome, pluginId)?.scope : undefined)
  );
}

const PLUGIN_MANIFEST_LIVE_CACHE_TTL_MS = 5_000;
const PLUGIN_MANIFEST_STORED_CACHE_TTL_MS = Number.POSITIVE_INFINITY;

interface PluginManifestCacheEntry<T> {
  createdAt: number;
  value: T;
}

const pluginManifestListCache = new Map<string, PluginManifestCacheEntry<AssistantPluginManifest[]>>();
const pluginManifestDiscoveryListCache = new Map<string, PluginManifestCacheEntry<AssistantPluginManifest[]>>();
const pluginManifestItemCache = new Map<string, PluginManifestCacheEntry<AssistantPluginManifest>>();

function now(): string {
  return new Date().toISOString();
}

const CONTROLLER_PLUGIN_CACHE_SCOPE = 'controller';
const CONTROLLER_PLUGIN_GRANT_SCOPE = 'controller:global';
const CONTROLLER_PLUGIN_SCOPE_KEY = FORGE_INSTANCE_SCOPE_KEY;

interface PluginActionScopeContext {
  kind: 'controller' | 'repository';
  scopeKey: string;
  grantRepoId: string;
  root: string;
  checkoutId?: string;
  repository?: RepositoryRecord;
}

function repositoryPluginActionScope(repository: RepositoryRecord): PluginActionScopeContext {
  return {
    kind: 'repository',
    scopeKey: repository.repoId,
    grantRepoId: repository.repoId,
    root: repository.canonicalRoot,
    checkoutId: repository.activeCheckoutId,
    repository,
  };
}

function controllerPluginActionScope(controllerHome: string): PluginActionScopeContext {
  return {
    kind: 'controller',
    scopeKey: CONTROLLER_PLUGIN_SCOPE_KEY,
    grantRepoId: CONTROLLER_PLUGIN_GRANT_SCOPE,
    root: controllerSystemRoot(controllerHome),
  };
}

function pluginActionExecutionFields(scope: PluginActionScopeContext): { repoId: string; repoRoot: string } {
  // Adapter fields are a compatibility projection. controller:global identifies
  // the Grant/config domain; it is not a Repository Registry identity.
  return { repoId: scope.grantRepoId, repoRoot: scope.root };
}

function controllerPluginsRoot(controllerHome: string): string {
  return join(controllerSystemRoot(controllerHome), 'plugins');
}

function controllerManifestPath(controllerHome: string, pluginId: string): string {
  return join(controllerPluginsRoot(controllerHome), 'manifests', `${sanitizeFileComponent(pluginId)}.json`);
}

function controllerIndexPath(controllerHome: string): string {
  return join(controllerPluginsRoot(controllerHome), 'index.json');
}

function adapterMatchesController(adapter: AssistantPluginAdapter): boolean {
  return (adapter.scope ?? 'repository') === 'controller';
}

function adapterMatchesRepository(adapter: AssistantPluginAdapter, _repository: RepositoryRecord): boolean {
  return (adapter.scope ?? 'repository') === 'repository' || adapter.repositorySurface === true;
}

/** Repository-owned phone actions do not consume Controller legacy plugin state. */
function repositoryComputerPhysicalAction(
  adapter: AssistantPluginAdapter | undefined,
  request: Pick<AssistantPluginActionRequest, 'pluginId' | 'actionId'>,
): adapter is AssistantPluginAdapter {
  return (
    request.pluginId === 'computer' &&
    request.actionId.startsWith('physical_device_') &&
    adapter?.repositorySurface === true
  );
}

const controllerPluginStateMigrationFingerprints = new Map<string, string>();

/** Retire obsolete per-repository manifest projections for plugins now owned by Controller. */
function retireRepositoryPluginManifestProjections(controllerHome: string, pluginIds: readonly string[]): string[] {
  const targetIds = new Set(pluginIds);
  const changed = new Set<string>();
  const repositoriesRoot = join(controllerHome, 'repositories');
  if (!existsSync(repositoriesRoot)) return [];
  const rootStat = lstatSync(repositoriesRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`PLUGIN_MANIFEST_LEGACY_PATH_INVALID: ${repositoriesRoot}`);
  }

  for (const repoId of readdirSync(repositoriesRoot).sort()) {
    const repositoryRoot = join(repositoriesRoot, repoId);
    let repositoryStat;
    try {
      repositoryStat = lstatSync(repositoryRoot);
    } catch {
      continue;
    }
    if (repositoryStat.isSymbolicLink() || !repositoryStat.isDirectory()) continue;
    const pluginsRoot = join(repositoryRoot, 'plugins');
    let pluginsStat;
    try {
      pluginsStat = lstatSync(pluginsRoot);
    } catch {
      continue;
    }
    if (pluginsStat.isSymbolicLink() || !pluginsStat.isDirectory()) continue;

    const manifestsRoot = join(pluginsRoot, 'manifests');
    let manifestsStat;
    try {
      manifestsStat = lstatSync(manifestsRoot);
    } catch {
      manifestsStat = undefined;
    }
    if (manifestsStat?.isDirectory() && !manifestsStat.isSymbolicLink()) {
      for (const pluginId of targetIds) {
        const path = join(manifestsRoot, `${sanitizeFileComponent(pluginId)}.json`);
        try {
          const stat = lstatSync(path);
          if (stat.isFile() || stat.isSymbolicLink()) {
            rmSync(path, { force: true });
            changed.add(pluginId);
          }
        } catch {
          // No projection for this plugin in this repository.
        }
      }
      try {
        if (readdirSync(manifestsRoot).length === 0) rmSync(manifestsRoot, { recursive: true, force: true });
      } catch {
        // An unrelated concurrent projection write owns the remaining directory.
      }
    }

    const registryPath = join(pluginsRoot, 'index.json');
    try {
      const registryStat = lstatSync(registryPath);
      if (registryStat.isSymbolicLink() || !registryStat.isFile()) continue;
      const index = readJsonFile<AssistantPluginRegistryIndex>(registryPath);
      const plugins = index.plugins.filter((entry) => !targetIds.has(entry.pluginId));
      if (plugins.length !== index.plugins.length) {
        for (const entry of index.plugins) if (targetIds.has(entry.pluginId)) changed.add(entry.pluginId);
        writeJsonAtomic(registryPath, { ...index, updatedAt: now(), plugins });
      }
    } catch {
      // A malformed historical index is not authority; source adapter scope is.
    }
  }
  return [...changed];
}

/**
 * Single entry point for one-way Controller plugin-state migration. Repository
 * identity is consulted only to enumerate historical files and Work attribution;
 * it never chooses the current plugin/config/Grant scope.
 */
function ensureControllerPluginStateMigrated(controllerHome: string, force = false): string[] {
  const repositories = listRepositories(controllerHome, { includeRemoved: true }).map((repository) => ({
    repoId: repository.repoId,
    canonicalRoot: repository.canonicalRoot,
  }));
  const pluginIds = listControllerPluginIds(controllerHome);
  const fingerprint = JSON.stringify({
    repositories: repositories
      .map((repository) => [repository.repoId, repository.canonicalRoot])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
    pluginIds,
  });
  if (!force && controllerPluginStateMigrationFingerprints.get(controllerHome) === fingerprint) return [];

  const changedConfigIds = migrateLegacyControllerPluginConfigs(
    controllerHome,
    (pluginId, value) => {
      if (pluginId === 'browser') {
        const normalizer = PLUGIN_ADAPTERS.get('browser')?.normalizeLegacyConfig;
        if (!normalizer) throw new Error('PLUGIN_CONFIG_MIGRATION_INVALID: browser schema owner missing');
        return normalizer(value);
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`PLUGIN_CONFIG_MIGRATION_INVALID: ${pluginId} must contain a JSON object`);
      }
      return value as object;
    },
    repositories,
  );
  const changedGrantIds = migrateControllerPluginCapabilityAuthorizations(controllerHome, pluginIds);
  const receiptMigrationFingerprint = createHash('sha256').update(fingerprint).digest('hex');
  const changedReceiptIds = migrateControllerPluginActionReceipts(
    controllerHome,
    pluginIds,
    receiptMigrationFingerprint,
    force,
  );
  // Adapters that keep a repository surface also keep their per-repository
  // manifest projections; retiring them would orphan the repository-bound
  // action surface (for example computer's physical_device_* actions).
  const controllerOwnedRepositoryManifestIds = pluginIds.filter(
    (pluginId) => PLUGIN_ADAPTERS.get(pluginId)?.repositorySurface !== true,
  );
  const changedRepositoryManifestIds = retireRepositoryPluginManifestProjections(
    controllerHome,
    controllerOwnedRepositoryManifestIds,
  );

  const refreshIds = new Set([...changedConfigIds, ...changedRepositoryManifestIds]);
  for (const pluginId of refreshIds) {
    invalidateAssistantPluginManifestCache(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, pluginId);
    removeControllerPluginManifestProjection(controllerHome, pluginId);
  }
  controllerPluginStateMigrationFingerprints.set(controllerHome, fingerprint);
  return [...new Set([...changedConfigIds, ...changedGrantIds, ...changedReceiptIds, ...changedRepositoryManifestIds])];
}

function computeControllerManifest(
  controllerHome: string,
  pluginId: string,
  resolvedAdapter?: AssistantPluginAdapter,
): AssistantPluginManifest {
  const adapter = resolvedAdapter ?? resolvePluginAdapter(controllerHome, pluginId);
  if (!adapter || !adapterMatchesController(adapter)) throw new Error(`PLUGIN_NOT_FOUND: ${pluginId}`);
  const previous = readControllerStoredPluginManifest(controllerHome, pluginId);
  const root = controllerSystemRoot(controllerHome);
  const builtRaw = adapter.buildManifest(previous?.revision ?? 0, previous?.updatedAt, root, {
    controllerHome,
    repoId: CONTROLLER_PLUGIN_GRANT_SCOPE,
    repoRoot: root,
    controllerScoped: true,
  });
  const built = PLUGIN_ADAPTERS.has(pluginId) ? applyFirstPartyPluginStateOverride(controllerHome, builtRaw) : builtRaw;
  const changed = !previous || fingerprintManifest(previous) !== fingerprintManifest(built);
  return {
    ...built,
    revision: previous ? (changed ? previous.revision + 1 : previous.revision) : 1,
    updatedAt: changed ? now() : (previous?.updatedAt ?? built.updatedAt),
  };
}

export function readControllerStoredPluginManifest(
  controllerHome: string,
  pluginId: string,
): AssistantPluginManifest | undefined {
  try {
    const canonicalPath = controllerManifestPath(controllerHome, pluginId);
    return existsSync(canonicalPath) ? readJsonFile<AssistantPluginManifest>(canonicalPath) : undefined;
  } catch {
    return undefined;
  }
}

function listControllerPluginIds(controllerHome: string): string[] {
  return listPluginAdapters(controllerHome)
    .filter(adapterMatchesController)
    .map((adapter) => adapter.pluginId)
    .sort();
}

export function listControllerPluginDiscoveryManifests(controllerHome: string): AssistantPluginManifest[] {
  const cacheKey = discoveryListCacheKey(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE);
  const cached = readPluginManifestCache(pluginManifestDiscoveryListCache, cacheKey);
  if (cached) return cached;
  const root = controllerSystemRoot(controllerHome);
  const manifests = listControllerPluginIds(controllerHome)
    .map((pluginId) => {
      const adapter = resolvePluginAdapter(controllerHome, pluginId);
      if (!adapter || !adapterMatchesController(adapter)) return undefined;
      const previous = readControllerStoredPluginManifest(controllerHome, pluginId);
      const builder = adapter.buildDiscoveryManifest ?? adapter.buildManifest;
      return builder(previous?.revision ?? 0, previous?.updatedAt, root, {
        controllerHome,
        repoId: CONTROLLER_PLUGIN_GRANT_SCOPE,
        repoRoot: root,
        controllerScoped: true,
      });
    })
    .filter((manifest): manifest is AssistantPluginManifest => Boolean(manifest))
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  return writePluginManifestCache(pluginManifestDiscoveryListCache, cacheKey, manifests);
}

export function listControllerPluginManifests(
  controllerHome: string,
  options: ListAssistantPluginManifestsOptions = {},
): AssistantPluginManifest[] {
  const preferStored = options.preferStored === true && options.forceRefresh !== true;
  const fallbackToLive = options.fallbackToLive !== false || !preferStored;
  // Stored-only observations are read-only. Legacy migration belongs to an
  // explicit plugin discovery/refresh or execution path, never a status read.
  if (!preferStored || fallbackToLive) ensureControllerPluginStateMigrated(controllerHome);
  const cacheKey = listCacheKey(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, preferStored, fallbackToLive);
  if (options.forceRefresh !== true) {
    const cached = readPluginManifestCache(
      pluginManifestListCache,
      cacheKey,
      preferStored ? PLUGIN_MANIFEST_STORED_CACHE_TTL_MS : PLUGIN_MANIFEST_LIVE_CACHE_TTL_MS,
    );
    if (cached) return cached;
  }
  const manifests = listControllerPluginIds(controllerHome)
    .map((pluginId) => {
      if (preferStored) {
        const stored = readControllerStoredPluginManifest(controllerHome, pluginId);
        if (stored) return stored;
        if (!fallbackToLive) return undefined;
      }
      return computeControllerManifest(controllerHome, pluginId);
    })
    .filter((manifest): manifest is AssistantPluginManifest => Boolean(manifest))
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  primePluginManifestItemCache(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, manifests, preferStored);
  return writePluginManifestCache(pluginManifestListCache, cacheKey, manifests);
}

function getControllerPluginManifestForExecution(
  controllerHome: string,
  pluginId: string,
  adapter: AssistantPluginAdapter,
): { manifest: AssistantPluginManifest; providerIdentityPrevalidated: boolean } {
  const cacheKey = itemCacheKey(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, pluginId, false);
  const cached = readPluginManifestCache(pluginManifestItemCache, cacheKey);
  const wrap = (manifest: AssistantPluginManifest) => ({
    manifest,
    providerIdentityPrevalidated: manifest.enabled && manifest.health.probed && manifest.health.ready,
  });
  if (cached) return wrap(cached);
  return wrap(
    writePluginManifestCache(
      pluginManifestItemCache,
      cacheKey,
      computeControllerManifest(controllerHome, pluginId, adapter),
    ),
  );
}

export function getControllerPluginManifest(controllerHome: string, pluginId: string): AssistantPluginManifest {
  ensureControllerPluginStateMigrated(controllerHome);
  const adapter = resolvePluginAdapter(controllerHome, pluginId);
  if (!adapter || !adapterMatchesController(adapter)) throw new Error(`PLUGIN_NOT_FOUND: ${pluginId}`);
  return getControllerPluginManifestForExecution(controllerHome, pluginId, adapter).manifest;
}

function writeControllerRegistry(
  controllerHome: string,
  manifests: AssistantPluginManifest[],
): AssistantPluginRegistryIndex {
  const index: AssistantPluginRegistryIndex = {
    schemaVersion: 1,
    updatedAt: now(),
    plugins: manifests
      .map((manifest) => ({
        ...pluginIndexEntry(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, manifest),
        manifestPath: controllerManifestPath(controllerHome, manifest.pluginId),
      }))
      .sort((left, right) => left.pluginId.localeCompare(right.pluginId)),
  };
  writeJsonAtomic(controllerIndexPath(controllerHome), index);
  return index;
}

export function syncControllerPluginRegistry(controllerHome: string) {
  reconcileFirstPartyExternalPluginRegistrations(controllerHome);
  ensureControllerPluginStateMigrated(controllerHome, true);
  invalidateAssistantPluginManifestCache(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE);
  const manifests = listControllerPluginManifests(controllerHome, { forceRefresh: true });
  for (const manifest of manifests)
    writeJsonAtomic(controllerManifestPath(controllerHome, manifest.pluginId), manifest);
  return { manifests, index: writeControllerRegistry(controllerHome, manifests) };
}

export function syncControllerPluginManifest(controllerHome: string, pluginId: string) {
  reconcileFirstPartyExternalPluginRegistration(controllerHome, pluginId);
  ensureControllerPluginStateMigrated(controllerHome);
  invalidateAssistantPluginManifestCache(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, pluginId);
  const manifest = computeControllerManifest(controllerHome, pluginId);
  writeJsonAtomic(controllerManifestPath(controllerHome, pluginId), manifest);
  cacheAssistantPluginManifest(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, manifest, false);
  cacheAssistantPluginManifest(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, manifest, true);
  const manifests = listControllerPluginIds(controllerHome)
    .map((candidate) =>
      candidate === pluginId
        ? manifest
        : (readControllerStoredPluginManifest(controllerHome, candidate) ??
          cachedManifestForRepository(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, candidate)),
    )
    .filter((entry): entry is AssistantPluginManifest => Boolean(entry))
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  return { manifest, index: writeControllerRegistry(controllerHome, manifests) };
}

export function removeControllerPluginManifestProjection(controllerHome: string, pluginId: string) {
  invalidateAssistantPluginManifestCache(controllerHome, CONTROLLER_PLUGIN_CACHE_SCOPE, pluginId);
  rmSync(controllerManifestPath(controllerHome, pluginId), { force: true });
  const current = readJsonFile<AssistantPluginRegistryIndex>(controllerIndexPath(controllerHome), {
    schemaVersion: 1,
    updatedAt: now(),
    plugins: [],
  });
  const next = {
    ...current,
    updatedAt: now(),
    plugins: current.plugins.filter((entry) => entry.pluginId !== pluginId),
  };
  writeJsonAtomic(controllerIndexPath(controllerHome), next);
  return next;
}

function cloneCacheValue<T>(value: T): T {
  return structuredClone(value);
}

function listCacheKey(controllerHome: string, repoId: string, preferStored: boolean, fallbackToLive: boolean): string {
  const mode = preferStored ? (fallbackToLive ? 'stored-with-live-fallback' : 'stored-only') : 'live';
  return `${controllerHome}::${repoId}::list::${mode}`;
}

function itemCacheKey(controllerHome: string, repoId: string, pluginId: string, preferStored: boolean): string {
  return `${controllerHome}::${repoId}::item::${pluginId}::${preferStored ? 'stored' : 'live'}`;
}

function discoveryListCacheKey(controllerHome: string, repoId: string): string {
  return `${controllerHome}::${repoId}::discovery`;
}

function readPluginManifestCache<T>(
  cache: Map<string, PluginManifestCacheEntry<T>>,
  key: string,
  maxAgeMs = PLUGIN_MANIFEST_LIVE_CACHE_TTL_MS,
): T | undefined {
  const cached = cache.get(key);
  if (!cached) return undefined;
  if (Number.isFinite(maxAgeMs) && Date.now() - cached.createdAt > maxAgeMs) {
    cache.delete(key);
    return undefined;
  }
  return cloneCacheValue(cached.value);
}

function writePluginManifestCache<T>(cache: Map<string, PluginManifestCacheEntry<T>>, key: string, value: T): T {
  cache.set(key, {
    createdAt: Date.now(),
    value: cloneCacheValue(value),
  });
  return cloneCacheValue(value);
}

function primePluginManifestItemCache(
  controllerHome: string,
  repoId: string,
  manifests: AssistantPluginManifest[],
  preferStored: boolean,
): void {
  for (const manifest of manifests) {
    pluginManifestItemCache.set(itemCacheKey(controllerHome, repoId, manifest.pluginId, preferStored), {
      createdAt: Date.now(),
      value: cloneCacheValue(manifest),
    });
  }
}

function cacheAssistantPluginManifest(
  controllerHome: string,
  repoId: string,
  manifest: AssistantPluginManifest,
  preferStored: boolean,
): void {
  pluginManifestItemCache.set(itemCacheKey(controllerHome, repoId, manifest.pluginId, preferStored), {
    createdAt: Date.now(),
    value: cloneCacheValue(manifest),
  });
}

function invalidateAssistantPluginManifestCache(controllerHome: string, repoId: string, pluginId?: string): void {
  const prefix = `${controllerHome}::${repoId}::`;
  for (const key of pluginManifestListCache.keys()) {
    if (key.startsWith(prefix)) pluginManifestListCache.delete(key);
  }
  for (const key of pluginManifestDiscoveryListCache.keys()) {
    if (key.startsWith(prefix)) pluginManifestDiscoveryListCache.delete(key);
  }
  if (pluginId) {
    pluginManifestItemCache.delete(itemCacheKey(controllerHome, repoId, pluginId, false));
    pluginManifestItemCache.delete(itemCacheKey(controllerHome, repoId, pluginId, true));
    return;
  }
  for (const key of pluginManifestItemCache.keys()) {
    if (key.startsWith(prefix)) pluginManifestItemCache.delete(key);
  }
}

function invalidatePluginManifestCacheAcrossAllScopes(controllerHome: string, pluginId: string): void {
  const controllerPrefix = `${controllerHome}::`;
  for (const key of pluginManifestListCache.keys()) {
    if (key.startsWith(controllerPrefix)) pluginManifestListCache.delete(key);
  }
  for (const key of pluginManifestDiscoveryListCache.keys()) {
    if (key.startsWith(controllerPrefix)) pluginManifestDiscoveryListCache.delete(key);
  }
  const suffixFalse = `::${pluginId}::false`;
  const suffixTrue = `::${pluginId}::true`;
  for (const key of pluginManifestItemCache.keys()) {
    if (key.startsWith(controllerPrefix) && (key.endsWith(suffixFalse) || key.endsWith(suffixTrue))) {
      pluginManifestItemCache.delete(key);
    }
  }
}

export function clearAssistantPluginManifestCacheForTest(): void {
  pluginManifestListCache.clear();
  pluginManifestDiscoveryListCache.clear();
  pluginManifestItemCache.clear();
}

function pluginsRoot(controllerHome: string, repoId: string): string {
  return join(repositoryControllerRoot(controllerHome, repoId), 'plugins');
}

function manifestPath(controllerHome: string, repoId: string, pluginId: string): string {
  return join(pluginsRoot(controllerHome, repoId), 'manifests', `${sanitizeFileComponent(pluginId)}.json`);
}

function indexPath(controllerHome: string, repoId: string): string {
  return join(pluginsRoot(controllerHome, repoId), 'index.json');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

function fingerprintManifest(value: AssistantPluginManifest): string {
  return JSON.stringify({
    ...value,
    revision: 0,
    updatedAt: '',
    health: { ...value.health, checkedAt: '' },
  });
}

function pluginIndexEntry(
  controllerHome: string,
  repoId: string,
  manifest: AssistantPluginManifest,
): AssistantPluginRegistryIndexEntry {
  return {
    pluginId: manifest.pluginId,
    provider: manifest.provider,
    displayName: manifest.displayName,
    enabled: manifest.enabled,
    lifecycleState: manifest.lifecycle.state,
    healthState: manifest.health.state,
    revision: manifest.revision,
    manifestPath: manifestPath(controllerHome, repoId, manifest.pluginId),
    updatedAt: manifest.updatedAt,
  };
}

function readStoredManifest(
  controllerHome: string,
  repoId: string,
  pluginId: string,
): AssistantPluginManifest | undefined {
  const canonicalPath = manifestPath(controllerHome, repoId, pluginId);
  try {
    return existsSync(canonicalPath) ? readJsonFile<AssistantPluginManifest>(canonicalPath) : undefined;
  } catch {
    return undefined;
  }
}

/** Read-only persisted plugin projection. This never probes or rebuilds a provider manifest. */
export function readStoredAssistantPluginManifest(
  controllerHome: string,
  repository: RepositoryRecord,
  pluginId: string,
): AssistantPluginManifest | undefined {
  return readStoredManifest(controllerHome, repository.repoId, pluginId);
}

function cachedManifestForRepository(
  controllerHome: string,
  repoId: string,
  pluginId: string,
): AssistantPluginManifest | undefined {
  return (
    readPluginManifestCache(
      pluginManifestItemCache,
      itemCacheKey(controllerHome, repoId, pluginId, true),
      PLUGIN_MANIFEST_STORED_CACHE_TTL_MS,
    ) ?? readPluginManifestCache(pluginManifestItemCache, itemCacheKey(controllerHome, repoId, pluginId, false))
  );
}

function computeManifest(
  controllerHome: string,
  repository: RepositoryRecord,
  pluginId: string,
  resolvedAdapter?: AssistantPluginAdapter,
): AssistantPluginManifest {
  const adapter = resolvedAdapter ?? resolvePluginAdapter(controllerHome, pluginId);
  if (!adapter || !adapterMatchesRepository(adapter, repository)) throw new Error(`PLUGIN_NOT_FOUND: ${pluginId}`);
  const previous = readStoredManifest(controllerHome, repository.repoId, pluginId);
  const builtRaw = adapter.buildManifest(previous?.revision ?? 0, previous?.updatedAt, repository.canonicalRoot, {
    controllerHome,
    repoId: repository.repoId,
    repoRoot: repository.canonicalRoot,
    controllerScoped: false,
  });
  const built = PLUGIN_ADAPTERS.has(pluginId) ? applyFirstPartyPluginStateOverride(controllerHome, builtRaw) : builtRaw;
  const changed = !previous || fingerprintManifest(previous) !== fingerprintManifest(built);
  return {
    ...built,
    revision: previous ? (changed ? previous.revision + 1 : previous.revision) : 1,
    updatedAt: changed ? now() : (previous?.updatedAt ?? built.updatedAt),
  };
}

function writeRegistry(
  controllerHome: string,
  repoId: string,
  manifests: AssistantPluginManifest[],
): AssistantPluginRegistryIndex {
  const index: AssistantPluginRegistryIndex = {
    schemaVersion: 1,
    updatedAt: now(),
    plugins: manifests
      .map((manifest) => pluginIndexEntry(controllerHome, repoId, manifest))
      .sort((left, right) => left.pluginId.localeCompare(right.pluginId)),
  };
  writeJsonAtomic(indexPath(controllerHome, repoId), index);
  return index;
}

export function browserRemoteResourceKey(
  pluginId: string,
  args: Record<string, unknown> | undefined,
  requestId?: string,
): string {
  // Browser and Computer browser actions share one native BrowserSession
  // authority. Scope their remote claims identically so distinct sessions do
  // not contend globally, while the same session/tab remains mutually fenced.
  if (pluginId !== 'browser' && pluginId !== 'computer') return providerStateResourceKey(pluginId);
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const browserProduct = text(args?.native_browser_product);
  const windowId = text(args?.native_window_id);
  const tabId = text(args?.native_tab_id);
  const sessionId = text(args?.session_id);
  const exactNativeTab = (browserProduct === 'chrome' || browserProduct === 'vivaldi') && Boolean(windowId && tabId);
  const identity = exactNativeTab
    ? `native-tab:${browserProduct}:${windowId}:${tabId}`
    : args?.native_active_tab === true
      ? `native-active-tab:${browserProduct === 'chrome' || browserProduct === 'vivaldi' ? browserProduct : 'auto'}`
      : sessionId
        ? `session:${sessionId}`
        : requestId
          ? `request:${requestId}`
          : undefined;
  if (!identity) return providerStateResourceKey('browser');
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 24);
  return `provider-resource:browser:${digest}`;
}

function claimsForPluginActionScope(
  action: AssistantPluginActionDescriptor,
  scope: PluginActionScopeContext,
  trustedPluginId: string,
  args?: Record<string, unknown>,
  requestId?: string,
): ResourceClaimSpec[] {
  const pluginId = trustedPluginId.trim().replace(/[^a-zA-Z0-9._-]+/g, '-');
  if (!pluginId) throw new Error('PLUGIN_ID_REQUIRED_FOR_RESOURCE_CLAIMS');
  const providerStateIdentity =
    pluginId === 'computer' || pluginId === 'desktop_operator' ? 'desktop_operator' : pluginId;
  const claims = action.resourceClaims.map((claim) => {
    if (claim.resource === 'git-refs' && scope.kind !== 'controller') {
      return claimGitRefsWithMode(scope.scopeKey, claim.mode);
    }
    if (claim.resource === 'provider-state') {
      return claimProviderState(providerStateIdentity, claim.mode);
    }
    return {
      ...(claim.resource === 'remote'
        ? { resourceKey: browserRemoteResourceKey(pluginId, args, requestId), mode: claim.mode }
        : scope.kind === 'controller'
          ? claimControllerSystem(claim.resource, claim.mode)
          : claimRepositoryState(scope.scopeKey, claim.mode)),
    };
  });
  if (pluginId === 'ios' && ['build', 'xcode_test', 'smoke_review', 'agent_device_prepare'].includes(action.actionId)) {
    claims.push(claimHostService('ios-build'));
  }
  // The Process Runtime and iOS plugin must arbitrate the same physical
  // Simulator rather than independent provider-local / repository locks.
  if (
    pluginId === 'ios' &&
    ['xcode_test', 'smoke_review', 'launch_simulator', 'capture_screenshot', 'agent_device_prepare'].includes(
      action.actionId,
    )
  )
    claims.push({ resourceKey: iosSimulatorResourceKey(args?.udid ?? args?.device), mode: 'write' });
  return claims;
}

export function claimsForAssistantPluginAction(
  action: AssistantPluginActionDescriptor,
  repository: RepositoryRecord,
  trustedPluginId: string,
  args?: Record<string, unknown>,
  requestId?: string,
): ResourceClaimSpec[] {
  return claimsForPluginActionScope(action, repositoryPluginActionScope(repository), trustedPluginId, args, requestId);
}

async function withAssistantPluginResourceLeases<T>(
  controllerHome: string,
  scope: PluginActionScopeContext,
  action: AssistantPluginActionDescriptor,
  request: AssistantPluginActionRequest,
  operation: () => Promise<T>,
): Promise<T> {
  const claims = claimsForPluginActionScope(action, scope, request.pluginId, request.args, request.requestId).map(
    (claim) => ({
      ...claim,
      repoId: scope.scopeKey,
      ...(scope.checkoutId ? { checkoutId: scope.checkoutId } : {}),
    }),
  );
  if (claims.length === 0) return operation();

  // requestId is the semantic idempotency key, but before its receipt/index is
  // persisted two concurrent replays can enter this function. Give each live
  // invocation a distinct lease owner so the later replay contends on the
  // first invocation's declared resource instead of silently accumulating a
  // second same-owner lease and then failing exact release with LEASE_SET_MISMATCH.
  const ownerJobId = `plugin:${request.requestId}:${randomUUID()}`;
  const timeoutMs = Math.max(5_000, clampPluginActionTimeoutMs(request.timeoutMs, action.defaultTimeoutMs));
  const acquisition = await acquireExecutionLeasesAsync(controllerHome, scope.scopeKey, ownerJobId, claims, {
    ttlMs: timeoutMs + 60_000,
    // This lease exists only to fence concurrent invocations of one external
    // effect. It is not Scheduler/recovery authority, so derived projection,
    // event-ledger, and wake side effects must never participate in the effect
    // outcome. The lease file + fencing token remain cross-process durable for
    // the bounded invocation and expire if its process dies.
    visibility: 'ephemeral',
    ownerIdentity: {
      repositoryId: scope.scopeKey,
      checkoutId: scope.checkoutId ?? CONTROLLER_PLUGIN_SCOPE_KEY,
      worktreeId: scope.checkoutId ?? CONTROLLER_PLUGIN_SCOPE_KEY,
      branch: 'workflow-plugin-action',
      principalId: request.origin.actor?.trim() || 'workflow-plugin-action',
      controllerInstanceId:
        process.env.FORGE_RUNTIME_INSTANCE_ID?.trim() ||
        process.env.FORGE_WRITER_INSTANCE_ID?.trim() ||
        process.env.FORGE_DAEMON_INSTANCE_ID?.trim() ||
        `process:${process.pid}`,
      controllerGeneration:
        process.env.FORGE_RUNTIME_INCARNATION_GENERATION?.trim() ||
        process.env.FORGE_WRITER_GENERATION?.trim() ||
        process.env.FORGE_ACTIVE_RUNTIME_REVISION?.trim() ||
        'unbound',
    },
  });
  if (!acquisition.acquired) {
    const blockers = acquisition.blockers.slice(0, 16).map((blocker) => ({
      resourceKey: blocker.resourceKey,
      ownerJobId: blocker.ownerJobId,
      leaseId: blocker.leaseId,
      mode: blocker.mode,
      ...(blocker.ownerIdentityDigest ? { ownerIdentityDigest: blocker.ownerIdentityDigest } : {}),
      ...('expiresAt' in blocker && typeof blocker.expiresAt === 'string' ? { expiresAt: blocker.expiresAt } : {}),
    }));
    // Managed Process failures often surface only the error message, not details.
    // Include the existing owner's non-secret identity/expiry so the caller can
    // distinguish a live input owner from an expired/fenced one without bypassing
    // the canonical global lease or exposing its fencing token.
    const primary = blockers[0];
    const ownerEvidence = primary
      ? ` Blocking ${primary.resourceKey}: owner=${primary.ownerJobId}, lease=${primary.leaseId}` +
        (primary.expiresAt ? `, expiresAt=${primary.expiresAt}` : '') +
        (primary.ownerIdentityDigest ? `, ownerDigest=${primary.ownerIdentityDigest}` : '') +
        '.'
      : '';
    throw new AssistantPluginError(
      'PLUGIN_RESOURCE_CONTENTION',
      `${request.pluginId}/${request.actionId} could not acquire its declared resource claims before dispatch.${ownerEvidence}`,
      { retryable: true, details: { blockers } },
    );
  }
  const expected = acquisition.leases.map((lease) => ({
    leaseId: lease.leaseId,
    fencingToken: lease.fencingToken,
    repoId: lease.repoId,
    checkoutId: lease.checkoutId,
    resourceKey: lease.resourceKey,
    ownerIdentityDigest: lease.ownerIdentityDigest,
  }));
  // Native file attachment can outlive the nominal action timeout while many
  // bounded Apple Events stage bytes. Keep the same exact lease alive only
  // while its one invocation is executing; crashed owners still expire.
  let heartbeatError: unknown;
  const heartbeat = setInterval(() => {
    try {
      renewExecutionLeases(controllerHome, scope.scopeKey, ownerJobId, timeoutMs + 60_000, expected);
    } catch (error) {
      if (error instanceof ControllerLockContentionError) return; // Retry the existing lock next tick.
      clearInterval(heartbeat);
      if (!isRuntimeWriteFenceError(error)) heartbeatError = error;
    }
  }, 5_000);
  heartbeat.unref?.();
  let retainForReconciliation = false;
  let cleanupUnknown: AssistantPluginError | undefined;
  let result: Awaited<ReturnType<typeof operation>> | undefined;
  try {
    result = await operation();
    if (heartbeatError) {
      throw new AssistantPluginError(
        'PLUGIN_RESOURCE_LEASE_LOST',
        `${request.pluginId}/${request.actionId} lost its exact execution lease during dispatch; reconcile the external effect before another attempt.`,
        {
          retryable: false,
          effectOutcome: 'outcome_unknown',
          details: { cause: heartbeatError instanceof Error ? heartbeatError.message : String(heartbeatError) },
        },
      );
    }
    const nestedResult =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>).result
        : undefined;
    retainForReconciliation = Boolean(
      nestedResult &&
        typeof nestedResult === 'object' &&
        !Array.isArray(nestedResult) &&
        (nestedResult as Record<string, unknown>).outcome === 'outcome_unknown',
    );
  } catch (error) {
    retainForReconciliation = isAssistantPluginError(error) && error.effectOutcome === 'outcome_unknown';
    clearInterval(heartbeat);
    if (!retainForReconciliation) {
      try {
        await releaseExactExecutionLeasesAsync(controllerHome, scope.scopeKey, ownerJobId, expected, {
          visibility: 'ephemeral',
        });
      } catch (cleanupError) {
        // Prefer the original dispatch error when cleanup fails under a Runtime
        // write fence; otherwise surface cleanup as outcome_unknown after throw.
        if (!isRuntimeWriteFenceError(cleanupError)) {
          cleanupUnknown = new AssistantPluginError(
            'PLUGIN_RESOURCE_LEASE_CLEANUP_UNKNOWN',
            `${request.pluginId}/${request.actionId} completed dispatch but exact lease cleanup failed; reconcile the external effect.`,
            {
              retryable: false,
              effectOutcome: 'outcome_unknown',
              details: { cause: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) },
            },
          );
        }
      }
    }
    if (cleanupUnknown) throw cleanupUnknown;
    throw error;
  }
  clearInterval(heartbeat);
  if (!retainForReconciliation) {
    try {
      await releaseExactExecutionLeasesAsync(controllerHome, scope.scopeKey, ownerJobId, expected, {
        visibility: 'ephemeral',
      });
    } catch (error) {
      // A successful provider effect can rotate Runtime authority (for example
      // a fenced Runtime cutover). The old sidecar must not release leases
      // after it is fenced, but that cleanup denial must not overwrite the
      // already-known provider result. The canonical successor Runtime can
      // reclaim this ephemeral lease from its fenced owner immediately.
      if (!isRuntimeWriteFenceError(error)) {
        // Cleanup is not proof the provider failed. A lease that expired
        // after dispatch must be reconciled, never recorded as a definite
        // failed external effect (which could invite an unsafe replay).
        throw new AssistantPluginError(
          'PLUGIN_RESOURCE_LEASE_CLEANUP_UNKNOWN',
          `${request.pluginId}/${request.actionId} completed dispatch but exact lease cleanup failed; reconcile the external effect.`,
          {
            retryable: false,
            effectOutcome: 'outcome_unknown',
            details: { cause: error instanceof Error ? error.message : String(error) },
          },
        );
      }
    }
  }
  return result;
}

function semanticKey(
  scope: PluginActionScopeContext,
  pluginId: string,
  actionId: string,
  args: Record<string, unknown>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(canonical(args)))
    .digest('hex')
    .slice(0, 20);
  return `plugin-action:${scope.scopeKey}:${pluginId}:${actionId}:${digest}`;
}

function validatePrimitive(type: string, value: unknown): boolean {
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'object') return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (type === 'array') return Array.isArray(value);
  return true;
}

function validateSchemaNode(schema: Record<string, unknown>, value: unknown, path: string): void {
  const type = typeof schema.type === 'string' ? schema.type : undefined;
  if (type && !validatePrimitive(type, value)) {
    throw new Error(`PLUGIN_ACTION_ARGUMENT_INVALID: ${path} must be ${type}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => entry === value)) {
    throw new Error(`PLUGIN_ACTION_ARGUMENT_INVALID: ${path} must be one of ${schema.enum.join(', ')}`);
  }
  if (type === 'object') {
    const objectValue = value as Record<string, unknown>;
    const properties =
      schema.properties && typeof schema.properties === 'object'
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    for (const key of required) {
      if (!(key in objectValue)) throw new Error(`PLUGIN_ACTION_ARGUMENT_INVALID: ${path}.${key} is required`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(objectValue)) {
        if (!(key in properties)) throw new Error(`PLUGIN_ACTION_ARGUMENT_INVALID: ${path}.${key} is not allowed`);
      }
    }
    for (const [key, childSchema] of Object.entries(properties)) {
      if (key in objectValue && objectValue[key] !== undefined) {
        validateSchemaNode(childSchema, objectValue[key], `${path}.${key}`);
      }
    }
  }
  if (type === 'array' && Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    for (const [index, entry] of value.entries()) {
      validateSchemaNode(schema.items as Record<string, unknown>, entry, `${path}[${index}]`);
    }
  }
}

function validateActionArguments(
  action: AssistantPluginActionDescriptor,
  args: Record<string, unknown>,
): Record<string, unknown> {
  validateSchemaNode(action.argumentsSchema, args, 'arguments');
  return canonical(args) as Record<string, unknown>;
}

function enforceConfirmation(action: AssistantPluginActionDescriptor, request: AssistantPluginActionRequest): void {
  // Ordinary authorization is delegated to the host AI/tool permission model.
  // Forge keeps only the explicit strong-confirmation boundary for
  // destructive or irreversible plugin operations.
  if (action.confirmation === 'none') return;
  if (action.confirmation === 'authorization') {
    if (action.requiredConfirmationText) {
      if (request.confirmAuthorization !== true) {
        throw new Error(
          `PLUGIN_CONFIRMATION_REQUIRED: ${request.pluginId}/${request.actionId} requires confirmAuthorization=true`,
        );
      }
      if (request.confirmationText !== action.requiredConfirmationText) {
        throw new Error(
          `PLUGIN_CONFIRMATION_TEXT_REQUIRED: provide confirmationText=${action.requiredConfirmationText}`,
        );
      }
    }
    return;
  }
  if (action.confirmation === 'strong_confirmation') {
    if (request.confirmAuthorization !== true) {
      throw new Error(
        `PLUGIN_CONFIRMATION_REQUIRED: ${request.pluginId}/${request.actionId} requires confirmAuthorization=true`,
      );
    }
    if (!action.requiredConfirmationText || request.confirmationText !== action.requiredConfirmationText) {
      throw new Error(
        `PLUGIN_CONFIRMATION_TEXT_REQUIRED: provide confirmationText=${action.requiredConfirmationText ?? ''}`,
      );
    }
  }
}

export interface PluginActionAuthorizationEvidence {
  source: 'none' | 'host_permission_model' | 'capability_grant' | 'strong_confirmation';
  reusable: boolean;
  capabilityId?: string;
  target?: { kind: string; id: string };
  grantId?: string;
  established?: boolean;
  lookupError?: string;
  persistenceError?: string;
}

function actionForManifest(manifest: AssistantPluginManifest, actionId: string): AssistantPluginActionDescriptor {
  const action = manifest.actions.find((entry) => entry.actionId === actionId);
  if (!action) throw new Error(`PLUGIN_ACTION_NOT_FOUND: ${manifest.pluginId}/${actionId}`);
  return action;
}

function reusableCapabilityId(manifest: AssistantPluginManifest, action: AssistantPluginActionDescriptor): string {
  const matches = manifest.capabilities
    .filter((capability) => capability.actions.includes(action.actionId))
    .map((capability) => capability.capabilityId)
    .filter(Boolean)
    .sort();
  if (matches.length === 1) return matches[0]!;
  // One Computer capability covers every action in that capability. A provider
  // group that lists the same action is not a second permission.
  const computerCapabilities = matches.filter((capabilityId) => capabilityId.startsWith('computer.'));
  if (computerCapabilities.length === 1) return computerCapabilities[0]!;
  // Remaining overlaps are ambiguous privilege boundaries. Fall back to
  // action-local reuse instead of silently choosing a broader capability.
  return `action:${action.actionId}`;
}

const INTERACTIVE_PLUGIN_AUTHORIZATION_SURFACES = new Set(['mcp', 'local-ui', 'chatgpt-action']);

function originMayEstablishCapabilityAuthorization(origin: AssistantPluginActionExecutionInput['origin']): boolean {
  return INTERACTIVE_PLUGIN_AUTHORIZATION_SURFACES.has(origin.surface);
}

function requiresAutomatedWriteAuthorization(origin: AssistantPluginActionExecutionInput['origin']): boolean {
  return ['schedule', 'reconciliation', 'system'].includes(origin.surface);
}

const AUTHORIZATION_RISK_RANK: Record<AssistantPluginActionDescriptor['risk'], number> = {
  readonly: 0,
  workspace_write: 1,
  remote_write: 2,
  destructive: 3,
};

function authorizationTargetMatches(
  left: PluginCapabilityAuthorizationGrant['target'],
  right: PluginCapabilityAuthorizationGrant['target'],
): boolean {
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    (left.identityFingerprint ?? '') === (right.identityFingerprint ?? '')
  );
}

async function resolveAutomatedWriteAuthorization(input: {
  controllerHome: string;
  scope: PluginActionScopeContext;
  adapter: AssistantPluginAdapter;
  manifest: AssistantPluginManifest;
  action: AssistantPluginActionDescriptor;
  args: Record<string, unknown>;
  origin: AssistantPluginActionExecutionInput['origin'];
  requestId: string;
  jobId?: string;
  authorizationGrantRefs?: readonly string[];
}): Promise<PluginCapabilityAuthorizationGrant | undefined> {
  if (input.action.readOnly) return undefined;
  if (input.action.confirmation === 'strong_confirmation') {
    throw new AssistantPluginError(
      'EXTERNAL_EFFECT_AUTHORIZATION_REQUIRED',
      `${input.manifest.pluginId}/${input.action.actionId} requires an interactive strong confirmation.`,
      { retryable: false },
    );
  }
  const refs = [...new Set((input.authorizationGrantRefs ?? []).map((ref) => ref.trim()).filter(Boolean))];
  if (refs.length === 0 || !input.adapter.resolveAuthorizationContext) {
    throw new AssistantPluginError(
      'EXTERNAL_EFFECT_AUTHORIZATION_REQUIRED',
      `${input.manifest.pluginId}/${input.action.actionId} requires an active Workflow capability grant.`,
      { retryable: false },
    );
  }
  const targetContext = await input.adapter.resolveAuthorizationContext({
    controllerHome: input.controllerHome,
    ...pluginActionExecutionFields(input.scope),
    pluginId: input.manifest.pluginId,
    actionId: input.action.actionId,
    requestId: input.requestId,
    args: input.args,
    origin: input.origin,
    jobId: input.jobId,
    authorizationGrantRefs: refs,
  });
  if (!targetContext) {
    throw new AssistantPluginError(
      'PLUGIN_CAPABILITY_GRANT_TARGET_UNAVAILABLE',
      `${input.manifest.pluginId}/${input.action.actionId} did not resolve an exact authorization target.`,
      { retryable: false },
    );
  }
  const capabilityId = reusableCapabilityId(input.manifest, input.action);
  const grant = refs
    .map((ref) => findActivePluginCapabilityAuthorizationById(input.controllerHome, ref))
    .find(
      (candidate) =>
        candidate &&
        candidate.repoId === input.scope.grantRepoId &&
        candidate.pluginId === input.manifest.pluginId &&
        candidate.capabilityId === capabilityId &&
        authorizationTargetMatches(candidate.target, targetContext.target) &&
        input.action.scopes.every((scope) => candidate.scopes.includes(scope)) &&
        AUTHORIZATION_RISK_RANK[candidate.riskCeiling] >= AUTHORIZATION_RISK_RANK[input.action.risk],
    );
  if (!grant) {
    throw new AssistantPluginError(
      'PLUGIN_CAPABILITY_GRANT_NOT_FOUND',
      `${input.manifest.pluginId}/${input.action.actionId} has no active grant for this exact target.`,
      { retryable: false },
    );
  }
  return grant;
}

function authorizationTargetSummary(context: AssistantPluginAuthorizationContext): { kind: string; id: string } {
  return { kind: context.target.kind, id: context.target.id };
}

function authorizationError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

function initialAuthorizationEvidence(
  manifest: AssistantPluginManifest,
  action: AssistantPluginActionDescriptor,
): PluginActionAuthorizationEvidence {
  if (action.confirmation === 'none') return { source: 'none', reusable: false };
  const capabilityId = reusableCapabilityId(manifest, action);
  if (action.confirmation === 'strong_confirmation') {
    return { source: 'strong_confirmation', reusable: false, capabilityId };
  }
  return { source: 'host_permission_model', reusable: false, capabilityId };
}

export type ListAssistantPluginManifestsOptions = {
  /**
   * Prefer previously persisted manifests for connector/status hot paths.
   * Live adapter rebuild (including host probes such as Xcode) runs only when
   * no stored manifest exists, unless fallbackToLive=false, or when forceRefresh is true.
   */
  preferStored?: boolean;
  /** Materialized projections set this false so a cold summary never synchronously probes providers. */
  fallbackToLive?: boolean;
  forceRefresh?: boolean;
};

function listAssistantPluginIds(controllerHome: string, repository: RepositoryRecord): string[] {
  return listPluginAdapters(controllerHome)
    .filter((adapter) => adapterMatchesRepository(adapter, repository))
    .map((adapter) => adapter.pluginId)
    .sort((left, right) => left.localeCompare(right));
}

export function listAssistantPluginDiscoveryManifests(
  controllerHome: string,
  repository: RepositoryRecord,
): AssistantPluginManifest[] {
  const cacheKey = discoveryListCacheKey(controllerHome, repository.repoId);
  const cached = readPluginManifestCache(pluginManifestDiscoveryListCache, cacheKey);
  if (cached) return cached;
  const manifests = listAssistantPluginIds(controllerHome, repository)
    .map((pluginId) => {
      const adapter = resolvePluginAdapter(controllerHome, pluginId);
      if (!adapter || !adapterMatchesRepository(adapter, repository)) return undefined;
      const previous = readStoredManifest(controllerHome, repository.repoId, pluginId);
      const builder = adapter.buildDiscoveryManifest ?? adapter.buildManifest;
      return builder(previous?.revision ?? 0, previous?.updatedAt, repository.canonicalRoot, {
        controllerHome,
        repoId: repository.repoId,
        repoRoot: repository.canonicalRoot,
        controllerScoped: false,
      });
    })
    .filter((manifest): manifest is AssistantPluginManifest => Boolean(manifest))
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  return writePluginManifestCache(pluginManifestDiscoveryListCache, cacheKey, manifests);
}

export function listAssistantPluginManifests(
  controllerHome: string,
  repository: RepositoryRecord,
  options: ListAssistantPluginManifestsOptions = {},
): AssistantPluginManifest[] {
  const preferStored = options.preferStored === true && options.forceRefresh !== true;
  const fallbackToLive = options.fallbackToLive !== false || !preferStored;
  // Stored-only observations are read-only. Legacy migration belongs to an
  // explicit plugin discovery/refresh or execution path, never a status read.
  if (!preferStored || fallbackToLive) ensureControllerPluginStateMigrated(controllerHome);
  const cacheKey = listCacheKey(controllerHome, repository.repoId, preferStored, fallbackToLive);
  if (options.forceRefresh !== true) {
    // Stored manifests are persisted snapshots. Their freshness is governed by
    // explicit registry/config mutation invalidation, not a wall-clock trust
    // window. Live execution manifests retain the short identity-validation TTL.
    const cached = readPluginManifestCache(
      pluginManifestListCache,
      cacheKey,
      preferStored ? PLUGIN_MANIFEST_STORED_CACHE_TTL_MS : PLUGIN_MANIFEST_LIVE_CACHE_TTL_MS,
    );
    if (cached) return cached;
  }
  const manifests = listAssistantPluginIds(controllerHome, repository)
    .map((pluginId) => {
      if (preferStored) {
        const stored = readStoredManifest(controllerHome, repository.repoId, pluginId);
        if (stored) return stored;
        if (!fallbackToLive) return undefined;
      }
      return computeManifest(controllerHome, repository, pluginId);
    })
    .filter((manifest): manifest is AssistantPluginManifest => Boolean(manifest))
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  primePluginManifestItemCache(controllerHome, repository.repoId, manifests, preferStored);
  return writePluginManifestCache(pluginManifestListCache, cacheKey, manifests);
}

function getAssistantPluginManifestForExecution(
  controllerHome: string,
  repository: RepositoryRecord,
  pluginId: string,
  adapter: AssistantPluginAdapter,
): { manifest: AssistantPluginManifest; providerIdentityPrevalidated: boolean } {
  const executionResult = (manifest: AssistantPluginManifest) => ({
    manifest,
    // A cached manifest is only a bounded proof when the probe itself passed.
    // If it is degraded or stale, make the external adapter revalidate its
    // identity before it can route an action.
    providerIdentityPrevalidated: manifest.enabled && manifest.health.probed && manifest.health.ready,
  });
  const cacheKey = itemCacheKey(controllerHome, repository.repoId, pluginId, false);
  const cached = readPluginManifestCache(pluginManifestItemCache, cacheKey);
  // The live item cache is populated only from computeManifest(), which already
  // validates external provider identity/health. Its 5s TTL is therefore the
  // bounded identity-validation window; do not repeat a manifest RPC on every
  // hot action inside that same window. Stored-cache entries use a distinct key.
  if (cached) return executionResult(cached);
  const manifest = computeManifest(controllerHome, repository, pluginId, adapter);
  return executionResult(writePluginManifestCache(pluginManifestItemCache, cacheKey, manifest));
}

export function getAssistantPluginManifest(
  controllerHome: string,
  repository: RepositoryRecord,
  pluginId: string,
): AssistantPluginManifest {
  ensureControllerPluginStateMigrated(controllerHome);
  const adapter = resolvePluginAdapter(controllerHome, pluginId);
  if (!adapter) throw new Error(`PLUGIN_NOT_FOUND: ${pluginId}`);
  // A controller-scoped adapter with a repository surface (computer keeps the
  // repository-bound physical_device_* actions) must still resolve the
  // repository build for repository-scoped reads and action execution;
  // diverting it to the controller manifest would hide those actions and
  // break their execution with PLUGIN_ACTION_NOT_FOUND.
  if (adapterMatchesController(adapter) && adapter.repositorySurface !== true)
    return getControllerPluginManifestForExecution(controllerHome, pluginId, adapter).manifest;
  if (!adapterMatchesRepository(adapter, repository)) throw new Error(`PLUGIN_NOT_FOUND: ${pluginId}`);
  return getAssistantPluginManifestForExecution(controllerHome, repository, pluginId, adapter).manifest;
}

/** Resolve a repository action without triggering unrelated Controller migrations. */
export function getAssistantPluginManifestForAction(
  controllerHome: string,
  repository: RepositoryRecord,
  request: Pick<AssistantPluginActionRequest, 'pluginId' | 'actionId'>,
): AssistantPluginManifest {
  const adapter = resolvePluginAdapter(controllerHome, request.pluginId);
  if (repositoryComputerPhysicalAction(adapter, request)) {
    return getAssistantPluginManifestForExecution(controllerHome, repository, request.pluginId, adapter).manifest;
  }
  return getAssistantPluginManifest(controllerHome, repository, request.pluginId);
}

export function syncAssistantPluginRegistry(
  controllerHome: string,
  repository: RepositoryRecord,
): { manifests: AssistantPluginManifest[]; index: AssistantPluginRegistryIndex } {
  ensureControllerPluginStateMigrated(controllerHome, true);
  invalidateAssistantPluginManifestCache(controllerHome, repository.repoId);
  const manifests = listAssistantPluginManifests(controllerHome, repository, { forceRefresh: true });
  for (const manifest of manifests) {
    writeJsonAtomic(manifestPath(controllerHome, repository.repoId, manifest.pluginId), manifest);
  }
  markControllerContextProjectionDirty(repository.canonicalRoot, 'plugin:registry-synced');
  return {
    manifests,
    index: writeRegistry(controllerHome, repository.repoId, manifests),
  };
}

export function syncAssistantPluginManifest(
  controllerHome: string,
  repository: RepositoryRecord,
  pluginId: string,
): { manifest: AssistantPluginManifest; index: AssistantPluginRegistryIndex } {
  ensureControllerPluginStateMigrated(controllerHome);
  invalidateAssistantPluginManifestCache(controllerHome, repository.repoId, pluginId);
  const manifest = computeManifest(controllerHome, repository, pluginId);
  writeJsonAtomic(manifestPath(controllerHome, repository.repoId, manifest.pluginId), manifest);
  markControllerContextProjectionDirty(repository.canonicalRoot, `plugin:${pluginId}:synced`);
  cacheAssistantPluginManifest(controllerHome, repository.repoId, manifest, false);
  cacheAssistantPluginManifest(controllerHome, repository.repoId, manifest, true);
  const manifests = listAssistantPluginIds(controllerHome, repository)
    .map((candidatePluginId) => {
      if (candidatePluginId === pluginId) return manifest;
      return (
        readStoredManifest(controllerHome, repository.repoId, candidatePluginId) ??
        cachedManifestForRepository(controllerHome, repository.repoId, candidatePluginId)
      );
    })
    .filter((entry): entry is AssistantPluginManifest => Boolean(entry))
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId));
  return {
    manifest,
    index: writeRegistry(controllerHome, repository.repoId, manifests),
  };
}

/** Remove one persisted plugin projection without probing or rebuilding unrelated providers. */
export function removeAssistantPluginManifestProjection(
  controllerHome: string,
  repository: RepositoryRecord,
  pluginId: string,
): AssistantPluginRegistryIndex {
  invalidateAssistantPluginManifestCache(controllerHome, repository.repoId, pluginId);
  rmSync(manifestPath(controllerHome, repository.repoId, pluginId), { force: true });
  const current = readJsonFile<AssistantPluginRegistryIndex>(indexPath(controllerHome, repository.repoId), {
    schemaVersion: 1,
    updatedAt: now(),
    plugins: [],
  });
  const next: AssistantPluginRegistryIndex = {
    ...current,
    updatedAt: now(),
    plugins: current.plugins.filter((entry) => entry.pluginId !== pluginId),
  };
  writeJsonAtomic(indexPath(controllerHome, repository.repoId), next);
  markControllerContextProjectionDirty(repository.canonicalRoot, `plugin:${pluginId}:removed`);
  return next;
}

export function clampPluginActionTimeoutMs(requestedTimeoutMs: number | undefined, defaultTimeoutMs: number): number {
  const effective = Number.isFinite(requestedTimeoutMs) ? requestedTimeoutMs! : defaultTimeoutMs;
  return Math.min(Math.max(1_000, Math.trunc(effective)), MAX_PLUGIN_ACTION_TIMEOUT_MS);
}

function resolveRepositoryPluginActionScope(
  controllerHome: string,
  repository: RepositoryRecord,
  request: AssistantPluginActionRequest,
): PluginActionScopeContext {
  const adapter = resolvePluginAdapter(controllerHome, request.pluginId);
  if (!repositoryComputerPhysicalAction(adapter, request)) ensureControllerPluginStateMigrated(controllerHome);
  return adapter && adapterMatchesController(adapter) && adapter.repositorySurface !== true
    ? controllerPluginActionScope(controllerHome)
    : repositoryPluginActionScope(repository);
}

interface PreparedPluginActionExecution {
  adapter: AssistantPluginAdapter;
  manifestLookup: { manifest: AssistantPluginManifest; providerIdentityPrevalidated: boolean };
  manifest: AssistantPluginManifest;
  action: AssistantPluginActionDescriptor;
  normalizedArgs: Record<string, unknown>;
  timeoutMs: number;
}

function preparePluginActionExecution(
  controllerHome: string,
  scope: PluginActionScopeContext,
  input: {
    pluginId: string;
    actionId: string;
    args: Record<string, unknown>;
    timeoutMs?: number;
    enforceFirstPartyDisabledError?: boolean;
  },
): PreparedPluginActionExecution {
  const adapter = resolvePluginAdapter(controllerHome, input.pluginId);
  if (!adapter) throw new Error(`PLUGIN_NOT_FOUND: ${input.pluginId}`);
  const manifestLookup =
    scope.kind === 'controller'
      ? getControllerPluginManifestForExecution(controllerHome, input.pluginId, adapter)
      : getAssistantPluginManifestForExecution(controllerHome, scope.repository!, input.pluginId, adapter);
  const manifest = manifestLookup.manifest;
  const action = actionForManifest(manifest, input.actionId);
  if (!manifest.enabled && action.actionId !== 'configure') {
    if (input.enforceFirstPartyDisabledError) {
      if (PLUGIN_ADAPTERS.has(input.pluginId)) {
        throw new AssistantPluginError('PLUGIN_DISABLED', `${input.pluginId} is disabled.`, { retryable: false });
      }
    } else {
      throw new Error(`PLUGIN_DISABLED: ${input.pluginId} is disabled`);
    }
  }
  const normalizedArgs = validateActionArguments(action, input.args);
  const timeoutMs = clampPluginActionTimeoutMs(input.timeoutMs, action.defaultTimeoutMs);
  return { adapter, manifestLookup, manifest, action, normalizedArgs, timeoutMs };
}

export function isDirectPluginReadAction(action: AssistantPluginActionDescriptor): boolean {
  return (
    action.executionMode !== 'direct_non_persistent' &&
    action.remoteEffectCompletion === undefined &&
    action.readOnly === true &&
    action.risk === 'readonly' &&
    action.confirmation === 'none' &&
    action.idempotent === true
  );
}

export function isDirectNonPersistentPluginAction(action: AssistantPluginActionDescriptor): boolean {
  if (
    action.executionMode !== 'direct_non_persistent' ||
    action.remoteEffectCompletion !== undefined ||
    action.resourceClaims.length !== 0
  ) {
    return false;
  }

  // Direct non-persistent actions are provider-local operations that must never
  // enter the durable effect/receipt path. They are intentionally limited to
  // either a pure provider read or a provider-local workspace effect. Remote
  // writes/destructive effects still require the normal durable application
  // path and its reconciliation authority.
  if (action.readOnly) {
    return (
      action.risk === 'readonly' &&
      (action.confirmation === 'none' || action.confirmation === 'authorization') &&
      action.idempotent === true
    );
  }
  return (
    action.risk === 'workspace_write' && (action.confirmation === 'authorization' || action.confirmation === 'none')
  );
}

async function executePluginDirectNonPersistentInScope(
  controllerHome: string,
  scope: PluginActionScopeContext,
  request: AssistantPluginActionRequest,
): Promise<{
  manifest: AssistantPluginManifest;
  action: AssistantPluginActionDescriptor;
  result: Record<string, unknown>;
}> {
  const adapter = resolvePluginAdapter(controllerHome, request.pluginId);
  if (!adapter) throw new Error(`PLUGIN_NOT_FOUND: ${request.pluginId}`);
  assertPublicPlugin(controllerHome, request.pluginId);
  if (PLUGIN_ADAPTERS.get(request.pluginId) !== adapter) {
    throw new Error(`PLUGIN_DIRECT_NON_PERSISTENT_FIRST_PARTY_REQUIRED: ${request.pluginId}/${request.actionId}`);
  }
  const manifestLookup =
    scope.kind === 'controller'
      ? getControllerPluginManifestForExecution(controllerHome, request.pluginId, adapter)
      : getAssistantPluginManifestForExecution(controllerHome, scope.repository!, request.pluginId, adapter);
  const manifest = manifestLookup.manifest;
  const action = actionForManifest(manifest, request.actionId);
  if (!manifest.enabled && action.actionId !== 'configure') {
    throw new Error(`PLUGIN_DISABLED: ${request.pluginId} is disabled`);
  }
  if (action.executionMode !== 'direct_non_persistent') {
    throw new Error(`PLUGIN_DIRECT_NON_PERSISTENT_NOT_ALLOWED: ${request.pluginId}/${request.actionId}`);
  }
  if (!isDirectNonPersistentPluginAction(action)) {
    throw new Error(`PLUGIN_DIRECT_NON_PERSISTENT_CONTRACT_INVALID: ${request.pluginId}/${request.actionId}`);
  }
  if (action.confirmation === 'authorization' && request.confirmAuthorization !== true) {
    throw new Error(
      `PLUGIN_DIRECT_NON_PERSISTENT_AUTHORIZATION_REQUIRED: ${request.pluginId}/${request.actionId} requires confirm_authorization=true for this invocation`,
    );
  }
  const normalizedArgs = validateActionArguments(action, request.args ?? {});
  enforceConfirmation(action, { ...request, args: normalizedArgs });
  if (requiresAutomatedWriteAuthorization(request.origin)) {
    await resolveAutomatedWriteAuthorization({
      controllerHome,
      scope,
      adapter,
      manifest,
      action,
      args: normalizedArgs,
      origin: request.origin,
      requestId: request.requestId,
      authorizationGrantRefs: request.authorizationGrantRefs,
    });
  }
  const result = await adapter.executeAction({
    controllerHome,
    ...pluginActionExecutionFields(scope),
    pluginId: request.pluginId,
    actionId: request.actionId,
    requestId: request.requestId,
    args: normalizedArgs,
    origin: request.origin,
    timeoutMs: clampPluginActionTimeoutMs(request.timeoutMs, action.defaultTimeoutMs),
    signal: request.signal,
    authorizationGrantRefs: request.authorizationGrantRefs,
    providerIdentityPrevalidated: manifestLookup.providerIdentityPrevalidated,
  });
  return { manifest, action, result };
}

export function executeAssistantPluginDirectNonPersistent(
  controllerHome: string,
  repository: RepositoryRecord,
  request: AssistantPluginActionRequest,
) {
  return executePluginDirectNonPersistentInScope(
    controllerHome,
    resolveRepositoryPluginActionScope(controllerHome, repository, request),
    request,
  );
}

export function executeControllerPluginDirectNonPersistent(
  controllerHome: string,
  request: AssistantPluginActionRequest,
) {
  ensureControllerPluginStateMigrated(controllerHome);
  return executePluginDirectNonPersistentInScope(controllerHome, controllerPluginActionScope(controllerHome), request);
}

async function executePluginReadDirectInScope(
  controllerHome: string,
  scope: PluginActionScopeContext,
  request: AssistantPluginActionRequest,
): Promise<{
  manifest: AssistantPluginManifest;
  action: AssistantPluginActionDescriptor;
  result: Record<string, unknown>;
  receipt: PluginActionReceipt;
}> {
  assertPublicPlugin(controllerHome, request.pluginId);
  const prepared = preparePluginActionExecution(controllerHome, scope, {
    pluginId: request.pluginId,
    actionId: request.actionId,
    args: request.args ?? {},
    timeoutMs: request.timeoutMs,
  });
  const { manifest, action, normalizedArgs, timeoutMs } = prepared;
  if (!isDirectPluginReadAction(action)) {
    throw new Error(`PLUGIN_DIRECT_READ_NOT_ALLOWED: ${request.pluginId}/${request.actionId}`);
  }
  enforceConfirmation(action, { ...request, args: normalizedArgs });
  const result = await executePluginActionInScope(
    scope,
    {
      controllerHome,
      ...pluginActionExecutionFields(scope),
      pluginId: request.pluginId,
      actionId: request.actionId,
      requestId: request.requestId,
      args: normalizedArgs,
      origin: request.origin,
      timeoutMs,
      signal: request.signal,
      authorizationGrantRefs: request.authorizationGrantRefs,
    },
    prepared,
  );
  const createdAt = new Date().toISOString();
  const resultDigest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  const observationSemanticKey = semanticKey(scope, request.pluginId, request.actionId, normalizedArgs);
  const observationActor = request.origin?.actor?.trim() ?? '';
  // Observation evidence is content-addressed so repeated identical reads do not create
  // an unbounded receipt trail. This remains provenance only, never replay/effect state.
  const receiptId = `PLG-OBS-${createHash('sha256')
    .update(`${observationSemanticKey}:${resultDigest}:${observationActor}`)
    .digest('hex')
    .slice(0, 24)}`;
  const receipt: PluginActionReceipt = {
    schemaVersion: 1,
    receiptId,
    requestId: request.requestId,
    scopeKey: scope.scopeKey,
    ...(scope.repository ? { repoId: scope.repository.repoId } : {}),
    pluginId: request.pluginId,
    actionId: request.actionId,
    semanticKey: observationSemanticKey,
    status: 'succeeded',
    createdAt,
    ...(request.origin ? { origin: request.origin } : {}),
    observationOnly: true,
    resultDigest,
  };
  // Direct reads stay on the inline fast path. Persist only a compact observation
  // receipt, never provider result content and never request replay state.
  writeJsonAtomic(pluginActionReceiptPath(controllerHome, scope.scopeKey, receiptId), receipt);
  return { manifest, action, result, receipt };
}

export function executeAssistantPluginReadDirect(
  controllerHome: string,
  repository: RepositoryRecord,
  request: AssistantPluginActionRequest,
) {
  return executePluginReadDirectInScope(
    controllerHome,
    resolveRepositoryPluginActionScope(controllerHome, repository, request),
    request,
  );
}

export function executeControllerPluginReadDirect(controllerHome: string, request: AssistantPluginActionRequest) {
  ensureControllerPluginStateMigrated(controllerHome);
  return executePluginReadDirectInScope(controllerHome, controllerPluginActionScope(controllerHome), request);
}

export interface PluginActionReceipt {
  schemaVersion: 1;
  receiptId: string;
  requestId: string;
  /** Canonical plugin-action receipt scope: `instance` for controller plugins, repository id otherwise. */
  scopeKey: string;
  /** Repository provenance only; absent for controller-scoped plugin actions. */
  repoId?: string;
  pluginId: string;
  actionId: string;
  semanticKey: string;
  status: 'succeeded' | 'failed';
  /** Durable semantic disposition for an attempted external/local effect. */
  effectOutcome?: AssistantPluginEffectOutcome;
  createdAt: string;
  origin?: { surface: string; actor?: string; correlationId?: string };
  authorization?: PluginActionAuthorizationEvidence;
  result?: Record<string, unknown>;
  error?: { code: string; message: string; retryable?: boolean; details?: Record<string, unknown> };
  /** True for a compact direct-read observation; it is evidence, never an effect-completion authority. */
  observationOnly?: boolean;
  /** SHA-256 of the direct-read result. Result content is intentionally not persisted for observation-only receipts. */
  resultDigest?: string;
}

interface PluginActionRequestIndex {
  requestId: string;
  scopeKey: string;
  repoId?: string;
  receiptId: string;
  semanticKey: string;
  createdAt: string;
  pluginId?: string;
  actionId?: string;
  /** Owner of an index claim published before the external provider call. */
  claimOwnerPid?: number;
}

function pluginActionReceiptRoot(controllerHome: string, scopeKey: string): string {
  const root =
    scopeKey === CONTROLLER_PLUGIN_SCOPE_KEY
      ? join(controllerSystemRoot(controllerHome), 'plugin-action-receipts')
      : join(repositoryControllerRoot(controllerHome, scopeKey), 'plugin-action-receipts');
  mkdirSync(root, { recursive: true });
  return root;
}

function legacyControllerPluginActionReceiptPath(controllerHome: string, receiptId: string): string {
  return join(
    repositoryControllerRoot(controllerHome, CONTROLLER_SCOPE_REPO_ID),
    'plugin-action-receipts',
    `${sanitizeFileComponent(receiptId)}.json`,
  );
}

function pluginActionRequestPath(controllerHome: string, requestId: string): string {
  const hash = createHash('sha256').update(requestId).digest('hex');
  const root = join(ensureControllerHome(controllerHome), 'indexes', 'plugin-actions', 'requests');
  mkdirSync(root, { recursive: true });
  return join(root, `${hash}.json`);
}

/** Publish a complete Plugin record only when its canonical path is absent.
 * Same-directory hard link is an atomic create-if-absent: no lock file,
 * partial JSON, overwrite, or second request state authority.
 */
function publishPluginRecordOnce<T>(path: string, value: T): boolean {
  const staged = `${path}.${process.pid}.${randomUUID()}.pending`;
  try {
    writeJsonAtomic(staged, value);
    try {
      linkSync(staged, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    rmSync(staged, { force: true });
  }
}

function pluginClaimOwnerAlive(index: PluginActionRequestIndex): boolean {
  if (!Number.isSafeInteger(index.claimOwnerPid) || (index.claimOwnerPid ?? 0) <= 0) return false;
  try {
    process.kill(index.claimOwnerPid!, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Reconcile a dead pre-dispatch claimant, never retry the provider effect. */
function recoverOrphanedPluginRequest(
  home: string,
  requestPath: string,
  index: PluginActionRequestIndex,
): PluginActionReceipt | undefined {
  // Old terminal indexes have no claim metadata; a missing legacy Receipt is corrupt.
  if (!index.pluginId || !index.actionId || !index.claimOwnerPid) {
    throw new Error(`PLUGIN_RECEIPT_LOST: ${index.requestId}`);
  }
  if (pluginClaimOwnerAlive(index)) return undefined;
  const current = readJsonFile<PluginActionRequestIndex>(requestPath);
  if (
    current.requestId !== index.requestId ||
    current.receiptId !== index.receiptId ||
    current.scopeKey !== index.scopeKey ||
    current.semanticKey !== index.semanticKey
  ) {
    throw new Error(`PLUGIN_RECEIPT_REQUEST_MISMATCH: ${index.requestId}`);
  }
  const terminal = readPluginActionReceipt(home, current.scopeKey, current.receiptId);
  if (terminal) return terminal;
  if (pluginClaimOwnerAlive(current)) return undefined;
  const failure = {
    code: 'PLUGIN_ACTION_OUTCOME_UNKNOWN',
    message: 'The original request ended without a Receipt; external effects must be reconciled, never replayed.',
    retryable: false,
  };
  const receipt: PluginActionReceipt = {
    schemaVersion: 1,
    receiptId: current.receiptId,
    requestId: current.requestId,
    scopeKey: current.scopeKey,
    ...(current.repoId ? { repoId: current.repoId } : {}),
    pluginId: current.pluginId!,
    actionId: current.actionId!,
    semanticKey: current.semanticKey,
    status: 'failed',
    effectOutcome: 'outcome_unknown',
    createdAt: current.createdAt,
    result: { outcome: 'outcome_unknown', error: failure },
    error: failure,
  };
  const path = pluginActionReceiptPath(home, current.scopeKey, current.receiptId);
  return publishPluginRecordOnce(path, receipt)
    ? receipt
    : readPluginActionReceipt(home, current.scopeKey, current.receiptId);
}

function pluginActionReceiptPath(controllerHome: string, scopeKey: string, receiptId: string): string {
  return join(pluginActionReceiptRoot(controllerHome, scopeKey), `${sanitizeFileComponent(receiptId)}.json`);
}

function normalizePluginActionReceipt(receipt: PluginActionReceipt): PluginActionReceipt {
  const scopeKey =
    receipt.scopeKey?.trim() ||
    (receipt.repoId === CONTROLLER_SCOPE_REPO_ID ? CONTROLLER_PLUGIN_SCOPE_KEY : receipt.repoId?.trim()) ||
    '';
  if (!scopeKey) throw new Error('PLUGIN_RECEIPT_SCOPE_CORRUPT');
  const repoId = scopeKey === CONTROLLER_PLUGIN_SCOPE_KEY ? undefined : (receipt.repoId ?? scopeKey);
  return {
    schemaVersion: 1,
    receiptId: receipt.receiptId,
    requestId: receipt.requestId,
    scopeKey,
    ...(repoId ? { repoId } : {}),
    pluginId: receipt.pluginId,
    actionId: receipt.actionId,
    semanticKey: receipt.semanticKey,
    status: receipt.status,
    ...(receipt.effectOutcome !== undefined ? { effectOutcome: receipt.effectOutcome } : {}),
    createdAt: receipt.createdAt,
    ...(receipt.origin !== undefined ? { origin: receipt.origin } : {}),
    ...(receipt.authorization !== undefined ? { authorization: receipt.authorization } : {}),
    ...(receipt.result !== undefined ? { result: receipt.result } : {}),
    ...(receipt.error !== undefined ? { error: receipt.error } : {}),
    ...(receipt.observationOnly !== undefined ? { observationOnly: receipt.observationOnly } : {}),
    ...(receipt.resultDigest !== undefined ? { resultDigest: receipt.resultDigest } : {}),
  };
}

function readPluginActionReceipt(
  controllerHome: string,
  scopeKey: string,
  receiptId: string,
): PluginActionReceipt | undefined {
  const path = pluginActionReceiptPath(controllerHome, scopeKey, receiptId);
  if (existsSync(path)) return normalizePluginActionReceipt(readJsonFile<PluginActionReceipt>(path));
  if (scopeKey === CONTROLLER_PLUGIN_SCOPE_KEY || scopeKey === CONTROLLER_SCOPE_REPO_ID) {
    const legacyPath = legacyControllerPluginActionReceiptPath(controllerHome, receiptId);
    if (existsSync(legacyPath)) return normalizePluginActionReceipt(readJsonFile<PluginActionReceipt>(legacyPath));
  }
  return undefined;
}

function rawPluginActionReceiptAt(path: string): PluginActionReceipt | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    const value = JSON.parse(readFileSync(path, 'utf8')) as PluginActionReceipt;
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      typeof value.receiptId !== 'string' ||
      typeof value.requestId !== 'string' ||
      typeof value.pluginId !== 'string' ||
      typeof value.actionId !== 'string' ||
      typeof value.semanticKey !== 'string'
    )
      return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function rawPluginReceiptPath(controllerHome: string, scopeKey: string, receiptId: string): string {
  return scopeKey === CONTROLLER_PLUGIN_SCOPE_KEY
    ? join(controllerSystemRoot(controllerHome), 'plugin-action-receipts', `${sanitizeFileComponent(receiptId)}.json`)
    : join(
        repositoryControllerRoot(controllerHome, scopeKey),
        'plugin-action-receipts',
        `${sanitizeFileComponent(receiptId)}.json`,
      );
}

function findLegacyPluginReceiptPath(
  controllerHome: string,
  receiptId: string,
): { scopeKey: string; path: string } | undefined {
  const repositoriesRoot = join(controllerHome, 'repositories');
  if (!existsSync(repositoriesRoot)) return undefined;
  const rootStat = lstatSync(repositoriesRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return undefined;
  const matches: { scopeKey: string; path: string }[] = [];
  for (const scopeKey of readdirSync(repositoriesRoot).sort()) {
    const repositoryRoot = join(repositoriesRoot, scopeKey);
    let repositoryStat;
    try {
      repositoryStat = lstatSync(repositoryRoot);
    } catch {
      continue;
    }
    if (repositoryStat.isSymbolicLink() || !repositoryStat.isDirectory()) continue;
    const receiptsRoot = join(repositoryRoot, 'plugin-action-receipts');
    let receiptsStat;
    try {
      receiptsStat = lstatSync(receiptsRoot);
    } catch {
      continue;
    }
    if (receiptsStat.isSymbolicLink() || !receiptsStat.isDirectory()) continue;
    const path = join(receiptsRoot, `${sanitizeFileComponent(receiptId)}.json`);
    const receipt = rawPluginActionReceiptAt(path);
    if (receipt) matches.push({ scopeKey, path });
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function migratedPluginSemanticKey(receipt: PluginActionReceipt, oldScopeKey: string): string | undefined {
  const globalPrefix = `plugin-action:${CONTROLLER_PLUGIN_SCOPE_KEY}:`;
  if (receipt.semanticKey.startsWith(globalPrefix)) return receipt.semanticKey;
  const oldPrefix = `plugin-action:${oldScopeKey}:`;
  if (!receipt.semanticKey.startsWith(oldPrefix)) return undefined;
  return `${globalPrefix}${receipt.semanticKey.slice(oldPrefix.length)}`;
}

function samePluginReceiptOutcome(left: PluginActionReceipt, right: PluginActionReceipt): boolean {
  return (
    left.receiptId === right.receiptId &&
    left.requestId === right.requestId &&
    left.pluginId === right.pluginId &&
    left.actionId === right.actionId &&
    left.status === right.status &&
    left.effectOutcome === right.effectOutcome &&
    left.createdAt === right.createdAt &&
    JSON.stringify(canonical(left.result ?? null)) === JSON.stringify(canonical(right.result ?? null)) &&
    JSON.stringify(canonical(left.error ?? null)) === JSON.stringify(canonical(right.error ?? null)) &&
    JSON.stringify(canonical(left.authorization ?? null)) === JSON.stringify(canonical(right.authorization ?? null))
  );
}

interface ControllerPluginActionReceiptMigrationMarker {
  schemaVersion: 1;
  fingerprint: string;
  migratedAt: string;
}

function controllerPluginActionReceiptMigrationMarkerPath(controllerHome: string): string {
  return join(controllerSystemRoot(controllerHome), 'plugin-action-receipts-migration.json');
}

function readControllerPluginActionReceiptMigrationMarker(
  controllerHome: string,
): ControllerPluginActionReceiptMigrationMarker | undefined {
  try {
    const raw = readJsonFile<Record<string, unknown>>(controllerPluginActionReceiptMigrationMarkerPath(controllerHome));
    if (raw?.schemaVersion !== 1 || typeof raw.fingerprint !== 'string' || typeof raw.migratedAt !== 'string')
      return undefined;
    return raw as unknown as ControllerPluginActionReceiptMigrationMarker;
  } catch {
    // This marker is only a performance receipt. A missing/corrupt marker is safe
    // to rebuild because the legacy receipt migration is idempotent.
    return undefined;
  }
}

/**
 * Moves already-recorded user-plugin effects into the Controller receipt scope.
 * The provider is never called here: receipt bytes and the request index move
 * atomically in authority order so retries still deduplicate and unknown effects
 * are never replayed.
 */
function migrateControllerPluginActionReceipts(
  controllerHome: string,
  pluginIds: readonly string[],
  fingerprint: string,
  force = false,
): string[] {
  const marker = readControllerPluginActionReceiptMigrationMarker(controllerHome);
  if (!force && marker?.fingerprint === fingerprint) return [];
  const controllerPluginIds = new Set(pluginIds);
  const changed = new Set<string>();
  const requestRoot = join(ensureControllerHome(controllerHome), 'indexes', 'plugin-actions', 'requests');
  const globalReceiptRoot = join(controllerSystemRoot(controllerHome), 'plugin-action-receipts');

  const migrateReceipt = (
    sourcePath: string,
    oldScopeKey: string,
    receipt: PluginActionReceipt,
    index: PluginActionRequestIndex | undefined,
    indexPath: string,
  ): boolean => {
    if (!controllerPluginIds.has(receipt.pluginId) || receipt.observationOnly === true) return false;
    if (repositoryComputerPhysicalAction(resolvePluginAdapter(controllerHome, receipt.pluginId), receipt)) return false;
    if (!receipt.receiptId || !receipt.requestId) return false;
    const recordedScope = receipt.scopeKey?.trim() || receipt.repoId?.trim() || oldScopeKey;
    if (recordedScope !== oldScopeKey && recordedScope !== CONTROLLER_PLUGIN_SCOPE_KEY) return false;
    if (
      index &&
      (index.requestId !== receipt.requestId ||
        index.receiptId !== receipt.receiptId ||
        index.semanticKey !== receipt.semanticKey)
    )
      return false;

    const semanticKey = migratedPluginSemanticKey(receipt, oldScopeKey);
    if (!semanticKey) return false;
    const nextReceipt = normalizePluginActionReceipt({
      ...receipt,
      scopeKey: CONTROLLER_PLUGIN_SCOPE_KEY,
      repoId: undefined,
      semanticKey,
    });
    const destinationPath = join(globalReceiptRoot, `${sanitizeFileComponent(receipt.receiptId)}.json`);
    if (sourcePath !== destinationPath) {
      const existing = rawPluginActionReceiptAt(destinationPath);
      if (existing && !samePluginReceiptOutcome(existing, nextReceipt)) return false;
      writeJsonAtomic(destinationPath, nextReceipt);
    } else if (
      receipt.scopeKey !== CONTROLLER_PLUGIN_SCOPE_KEY ||
      receipt.repoId ||
      receipt.semanticKey !== semanticKey
    ) {
      writeJsonAtomic(destinationPath, nextReceipt);
    }

    const nextIndex: PluginActionRequestIndex = index
      ? {
          requestId: index.requestId,
          scopeKey: CONTROLLER_PLUGIN_SCOPE_KEY,
          receiptId: index.receiptId,
          semanticKey,
          createdAt: index.createdAt,
          ...(index.pluginId !== undefined ? { pluginId: index.pluginId } : {}),
          ...(index.actionId !== undefined ? { actionId: index.actionId } : {}),
          ...(index.claimOwnerPid !== undefined ? { claimOwnerPid: index.claimOwnerPid } : {}),
        }
      : {
          requestId: receipt.requestId,
          scopeKey: CONTROLLER_PLUGIN_SCOPE_KEY,
          receiptId: receipt.receiptId,
          semanticKey,
          createdAt: receipt.createdAt,
        };
    writeJsonAtomic(indexPath, nextIndex);
    if (sourcePath !== destinationPath) rmSync(sourcePath, { force: true });
    changed.add(receipt.pluginId);
    return true;
  };

  if (existsSync(requestRoot)) {
    const requestStat = lstatSync(requestRoot);
    if (!requestStat.isSymbolicLink() && requestStat.isDirectory()) {
      for (const name of readdirSync(requestRoot)
        .filter((entry) => entry.endsWith('.json'))
        .sort()) {
        const indexPath = join(requestRoot, name);
        let index: PluginActionRequestIndex;
        try {
          const stat = lstatSync(indexPath);
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          index = readJsonFile<PluginActionRequestIndex>(indexPath);
        } catch {
          continue;
        }
        if (!index.requestId || !index.receiptId) continue;
        let oldScopeKey = index.scopeKey?.trim() || index.repoId?.trim() || '';
        if (!oldScopeKey) continue;
        let sourcePath = rawPluginReceiptPath(controllerHome, oldScopeKey, index.receiptId);
        let receipt = rawPluginActionReceiptAt(sourcePath);
        if (!receipt && oldScopeKey === CONTROLLER_PLUGIN_SCOPE_KEY) {
          const legacy = findLegacyPluginReceiptPath(controllerHome, index.receiptId);
          if (legacy) {
            oldScopeKey = legacy.scopeKey;
            sourcePath = legacy.path;
            receipt = rawPluginActionReceiptAt(sourcePath);
          }
        }
        if (!receipt || !controllerPluginIds.has(receipt.pluginId)) continue;
        if (
          oldScopeKey === CONTROLLER_PLUGIN_SCOPE_KEY &&
          sourcePath === rawPluginReceiptPath(controllerHome, CONTROLLER_PLUGIN_SCOPE_KEY, index.receiptId)
        ) {
          continue;
        }
        migrateReceipt(sourcePath, oldScopeKey, receipt, index, indexPath);
      }
    }
  }

  const repositoriesRoot = join(controllerHome, 'repositories');
  if (existsSync(repositoriesRoot)) {
    const rootStat = lstatSync(repositoriesRoot);
    if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
      for (const scopeKey of readdirSync(repositoriesRoot).sort()) {
        const repositoryRoot = join(repositoriesRoot, scopeKey);
        let repositoryStat;
        try {
          repositoryStat = lstatSync(repositoryRoot);
        } catch {
          continue;
        }
        if (repositoryStat.isSymbolicLink() || !repositoryStat.isDirectory()) continue;
        const receiptsRoot = join(repositoryRoot, 'plugin-action-receipts');
        let receiptsStat;
        try {
          receiptsStat = lstatSync(receiptsRoot);
        } catch {
          continue;
        }
        if (receiptsStat.isSymbolicLink() || !receiptsStat.isDirectory()) continue;
        for (const name of readdirSync(receiptsRoot)
          .filter((entry) => entry.endsWith('.json'))
          .sort()) {
          const sourcePath = join(receiptsRoot, name);
          const receipt = rawPluginActionReceiptAt(sourcePath);
          if (!receipt || !controllerPluginIds.has(receipt.pluginId) || receipt.observationOnly === true) continue;
          const indexPath = pluginActionRequestPath(controllerHome, receipt.requestId);
          if (existsSync(indexPath)) continue;
          migrateReceipt(sourcePath, scopeKey, receipt, undefined, indexPath);
        }
      }
    }
  }

  writeJsonAtomic(controllerPluginActionReceiptMigrationMarkerPath(controllerHome), {
    schemaVersion: 1,
    fingerprint,
    migratedAt: now(),
  } satisfies ControllerPluginActionReceiptMigrationMarker);
  return [...changed];
}

export function findPluginActionReceipt(controllerHome: string, receiptId: string): PluginActionReceipt | undefined {
  ensureControllerPluginStateMigrated(controllerHome);
  const home = ensureControllerHome(controllerHome);
  // Controller-scoped plugins (for example Local System) live under system/, not
  // repositories/. They are first-class evidence producers and must be searched too.
  const controllerReceipt =
    readPluginActionReceipt(home, CONTROLLER_PLUGIN_SCOPE_KEY, receiptId) ??
    // One-way read compatibility for pre-cutover controller receipts only.
    readPluginActionReceipt(home, CONTROLLER_SCOPE_REPO_ID, receiptId);
  if (controllerReceipt) return controllerReceipt;
  const repositoriesRoot = join(home, 'repositories');
  try {
    for (const repoId of readdirSync(repositoriesRoot)) {
      const receipt = readPluginActionReceipt(home, repoId, receiptId);
      if (receipt) return receipt;
    }
  } catch {
    /* no repositories */
  }
  return undefined;
}

/** Exact request lookup for subordinate Workflow recovery; never dispatches an action. */
export function readPluginActionReceiptForRequest(
  controllerHome: string,
  requestId: string,
  repositoryAction?: { repoId: string; pluginId: string; actionId: string },
): PluginActionReceipt | undefined {
  const repositoryPhone =
    repositoryAction &&
    repositoryComputerPhysicalAction(resolvePluginAdapter(controllerHome, repositoryAction.pluginId), repositoryAction);
  if (!repositoryPhone) ensureControllerPluginStateMigrated(controllerHome);
  const path = pluginActionRequestPath(controllerHome, requestId);
  if (!existsSync(path)) return undefined;
  const index = readJsonFile<PluginActionRequestIndex>(path);
  if (index.requestId !== requestId) throw new Error('PLUGIN_RECEIPT_REQUEST_MISMATCH');
  const scopeKey = index.scopeKey?.trim() || index.repoId?.trim();
  if (!scopeKey) throw new Error('PLUGIN_RECEIPT_REQUEST_SCOPE_CORRUPT');
  if (repositoryPhone && scopeKey !== repositoryAction.repoId)
    throw new Error(`REQUEST_ID_SCOPE_CONFLICT: ${requestId}`);
  if (
    repositoryPhone &&
    ((index.pluginId && index.pluginId !== repositoryAction.pluginId) ||
      (index.actionId && index.actionId !== repositoryAction.actionId))
  ) {
    throw new Error(`REQUEST_ID_SCOPE_CONFLICT: ${requestId}`);
  }
  const receipt =
    readPluginActionReceipt(controllerHome, scopeKey, index.receiptId) ??
    recoverOrphanedPluginRequest(controllerHome, path, index);
  if (!receipt) return undefined;
  if (
    receipt.receiptId !== index.receiptId ||
    receipt.requestId !== requestId ||
    receipt.semanticKey !== index.semanticKey
  )
    throw new Error('PLUGIN_RECEIPT_LOST');
  if (
    repositoryPhone &&
    (receipt.scopeKey !== repositoryAction.repoId ||
      receipt.pluginId !== repositoryAction.pluginId ||
      receipt.actionId !== repositoryAction.actionId)
  ) {
    throw new Error(`REQUEST_ID_SCOPE_CONFLICT: ${requestId}`);
  }
  return receipt;
}

export function compatibilityPluginJobFromReceipt(receipt: PluginActionReceipt, checkoutId = 'unknown'): ExecutionJob {
  return compatibilityJobFromReceipt(receipt, checkoutId);
}

function compatibilityJobFromReceipt(receipt: PluginActionReceipt, checkoutId: string): ExecutionJob {
  return {
    schemaVersion: 1,
    revision: 1,
    jobId: receipt.receiptId,
    repoId: receipt.repoId ?? receipt.scopeKey,
    checkoutId,
    type: 'plugin-action',
    status:
      receipt.effectOutcome === 'outcome_unknown'
        ? 'human_attention_required'
        : receipt.status === 'succeeded'
          ? 'succeeded'
          : 'failed',
    priority: 'P2',
    requestId: receipt.requestId,
    semanticKey: receipt.semanticKey,
    payload: {
      operation: 'plugin_action_execute',
      target: 'runtime',
      arguments: {
        pluginId: receipt.pluginId,
        actionId: receipt.actionId,
      },
    },
    origin: receipt.origin ?? { surface: 'mcp', actor: 'plugin_action_execute', correlationId: receipt.requestId },
    resourceClaims: [],
    createdAt: receipt.createdAt,
    updatedAt: receipt.createdAt,
    attempt: 1,
    maxAttempts: 1,
    result: receipt.result,
    error: receipt.error
      ? {
          code: receipt.error.code,
          message: receipt.error.message,
          retryable: receipt.error.retryable === true,
          ...(receipt.error.details ? { details: structuredClone(receipt.error.details) } : {}),
        }
      : undefined,
  } as unknown as ExecutionJob;
}

/**
 * Deterministic plugin action path: validate → authorize/confirm → invoke adapter → receipt.
 * Does not create ExecutionJobs or call a model.
 */
async function submitPluginAction(
  controllerHome: string,
  scope: PluginActionScopeContext,
  request: AssistantPluginActionRequest,
  executionPorts?: AssistantPluginActionExecutionPorts,
): Promise<{
  manifest: AssistantPluginManifest;
  action: AssistantPluginActionDescriptor;
  job: ExecutionJob;
  deduplicated: boolean;
  result?: Record<string, unknown>;
  receipt: PluginActionReceipt;
  authorization?: PluginActionAuthorizationEvidence;
}> {
  const adapter = resolvePluginAdapter(controllerHome, request.pluginId);
  if (!adapter) throw new Error(`PLUGIN_NOT_FOUND: ${request.pluginId}`);
  assertPublicPlugin(controllerHome, request.pluginId);
  const manifest =
    scope.kind === 'controller'
      ? getControllerPluginManifest(controllerHome, request.pluginId)
      : getAssistantPluginManifestForAction(controllerHome, scope.repository!, request);
  const action = actionForManifest(manifest, request.actionId);
  if (!manifest.enabled && action.actionId !== 'configure') {
    throw new Error(`PLUGIN_DISABLED: ${request.pluginId} is disabled`);
  }
  if (action.executionMode === 'direct_non_persistent') {
    throw new Error(`PLUGIN_DIRECT_NON_PERSISTENT_RECEIPT_PATH_FORBIDDEN: ${request.pluginId}/${request.actionId}`);
  }
  const normalizedArgs = validateActionArguments(action, request.args ?? {});
  enforceConfirmation(action, { ...request, args: normalizedArgs });

  const key = semanticKey(scope, request.pluginId, request.actionId, normalizedArgs);
  const requestPath = pluginActionRequestPath(controllerHome, request.requestId);
  if (existsSync(requestPath)) {
    const index = readJsonFile<PluginActionRequestIndex>(requestPath);
    if (index.semanticKey !== key) {
      throw new Error(`REQUEST_ID_CONFLICT: ${request.requestId} already belongs to ${index.semanticKey}`);
    }
    const existingScopeKey = index.scopeKey?.trim() || index.repoId?.trim();
    if (!existingScopeKey) throw new Error(`PLUGIN_RECEIPT_REQUEST_SCOPE_CORRUPT: ${request.requestId}`);
    if (existingScopeKey !== scope.scopeKey) {
      throw new Error(`REQUEST_ID_SCOPE_CONFLICT: ${request.requestId} already belongs to ${existingScopeKey}`);
    }
    if (
      index.requestId !== request.requestId ||
      (index.pluginId && index.pluginId !== request.pluginId) ||
      (index.actionId && index.actionId !== request.actionId)
    ) {
      throw new Error(`REQUEST_ID_CONFLICT: ${request.requestId} belongs to another Plugin request`);
    }
    const existing =
      readPluginActionReceipt(controllerHome, existingScopeKey, index.receiptId) ??
      recoverOrphanedPluginRequest(controllerHome, requestPath, index);
    if (!existing) {
      throw new AssistantPluginError(
        'PLUGIN_RESOURCE_CONTENTION',
        `${request.pluginId}/${request.actionId} is still owned by the original request.`,
        { retryable: true },
      );
    }
    return {
      manifest,
      action,
      job: compatibilityJobFromReceipt(existing, scope.checkoutId ?? CONTROLLER_PLUGIN_SCOPE_KEY),
      deduplicated: true,
      result: existing.result,
      receipt: existing,
      authorization: existing.authorization,
    };
  }

  const createdAt = new Date().toISOString();
  const receiptId = `PLG-${Date.now()}-${createHash('sha256').update(request.requestId).digest('hex').slice(0, 8)}`;
  const capabilityId = reusableCapabilityId(manifest, action);
  let claimedBeforeDispatch = false;
  let providerCompleted = false;
  let authorization = initialAuthorizationEvidence(manifest, action);
  let authorizationContext: AssistantPluginAuthorizationContext | undefined;
  let activeAuthorizationGrant: PluginCapabilityAuthorizationGrant | undefined;
  if (requiresAutomatedWriteAuthorization(request.origin)) {
    activeAuthorizationGrant = await resolveAutomatedWriteAuthorization({
      controllerHome,
      scope,
      adapter,
      manifest,
      action,
      args: normalizedArgs,
      origin: request.origin,
      requestId: request.requestId,
      jobId: receiptId,
      authorizationGrantRefs: request.authorizationGrantRefs,
    });
    if (activeAuthorizationGrant) {
      authorization = {
        source: 'capability_grant',
        reusable: true,
        capabilityId,
        target: activeAuthorizationGrant.target,
        grantId: activeAuthorizationGrant.grantId,
      };
    }
  }
  if (scope.repository) {
    appendRuntimeEvent(controllerHome, {
      repoId: scope.repository.repoId,
      entityType: 'plugin',
      entityId: manifest.pluginId,
      eventType: 'plugin_action_requested',
      requestId: request.requestId,
      revision: manifest.revision,
      data: {
        actionId: action.actionId,
        receiptId,
        risk: action.risk,
        confirmation: action.confirmation,
        capabilityId,
        authorizationReuseSupported:
          action.confirmation === 'authorization' && Boolean(adapter.resolveAuthorizationContext),
      },
    });
  }

  try {
    if (
      action.confirmation === 'authorization' &&
      adapter.resolveAuthorizationContext &&
      originMayEstablishCapabilityAuthorization(request.origin)
    ) {
      authorizationContext = await adapter.resolveAuthorizationContext({
        controllerHome,
        ...pluginActionExecutionFields(scope),
        pluginId: request.pluginId,
        actionId: request.actionId,
        requestId: request.requestId,
        args: normalizedArgs,
        origin: request.origin,
        jobId: receiptId,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      });
      if (authorizationContext) {
        authorization = {
          source: 'host_permission_model',
          reusable: false,
          capabilityId,
          target: authorizationTargetSummary(authorizationContext),
        };
        try {
          activeAuthorizationGrant = findActivePluginCapabilityAuthorization(controllerHome, {
            ownerScope: pluginCapabilityAuthorizationOwnerScope(request.origin),
            repoId: scope.grantRepoId,
            pluginId: request.pluginId,
            capabilityId,
            target: authorizationContext.target,
            scopes: action.scopes,
            risk: action.risk,
          });
          if (activeAuthorizationGrant) {
            authorization = {
              source: 'capability_grant',
              reusable: true,
              capabilityId,
              target: authorizationTargetSummary(authorizationContext),
              grantId: activeAuthorizationGrant.grantId,
            };
          }
        } catch (error) {
          authorization = {
            ...authorization,
            lookupError: authorizationError(error),
          };
        }
      }
    }

    if (action.requiresExplicitCapabilityGrant && !activeAuthorizationGrant) {
      throw new AssistantPluginError(
        'PLUGIN_CAPABILITY_GRANT_REQUIRED',
        `${manifest.pluginId}/${action.actionId} requires an explicit reusable capability grant for its exact target. Run the dedicated authorization action first.`,
      );
    }

    const result = await withAssistantPluginResourceLeases(controllerHome, scope, action, request, () => {
      // The request index itself is the serialized pre-dispatch claim.
      // Atomic create-if-absent prevents cross-process duplicate dispatch.
      const claimed = publishPluginRecordOnce(requestPath, {
        requestId: request.requestId,
        scopeKey: scope.scopeKey,
        ...(scope.repository ? { repoId: scope.repository.repoId } : {}),
        receiptId,
        semanticKey: key,
        pluginId: request.pluginId,
        actionId: request.actionId,
        claimOwnerPid: process.pid,
        createdAt,
      } satisfies PluginActionRequestIndex);
      if (!claimed) {
        throw new AssistantPluginError(
          'PLUGIN_RESOURCE_CONTENTION',
          `${request.pluginId}/${request.actionId} already has a durable request claim.`,
          { retryable: true },
        );
      }
      claimedBeforeDispatch = true;
      const effectiveTimeoutMs = clampPluginActionTimeoutMs(request.timeoutMs, action.defaultTimeoutMs);
      return executePluginActionInScope(scope, {
        controllerHome,
        ...pluginActionExecutionFields(scope),
        pluginId: request.pluginId,
        actionId: request.actionId,
        requestId: request.requestId,
        args: normalizedArgs,
        origin: request.origin,
        jobId: receiptId,
        timeoutMs: effectiveTimeoutMs,
        signal: request.signal,
        authorizationGrantRefs: request.authorizationGrantRefs,
        authorizedTarget: activeAuthorizationGrant?.target ?? authorizationContext?.target,
        executionPorts,
        deadlineAtMs: Date.now() + effectiveTimeoutMs,
      });
    });
    providerCompleted = true;
    // create_session materializes the exact provider/session identity during
    // execution, so its authorization target cannot always be resolved before
    // the action runs. Resolve that postcondition once after a successful
    // interactive bootstrap, then persist the same exact-target grant path as
    // every other authorization-class Browser action. Scheduled execution
    // still remains grant-only because this branch is interactive-origin only.
    if (
      action.actionId === 'create_session' &&
      action.confirmation === 'authorization' &&
      !authorizationContext &&
      originMayEstablishCapabilityAuthorization(request.origin) &&
      adapter.resolveAuthorizationContext
    ) {
      authorizationContext = await adapter.resolveAuthorizationContext({
        controllerHome,
        ...pluginActionExecutionFields(scope),
        pluginId: request.pluginId,
        actionId: request.actionId,
        requestId: request.requestId,
        args: normalizedArgs,
        origin: request.origin,
        jobId: receiptId,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      });
    }

    if (
      action.confirmation === 'authorization' &&
      authorizationContext &&
      !activeAuthorizationGrant &&
      originMayEstablishCapabilityAuthorization(request.origin)
    ) {
      try {
        const grant = recordPluginCapabilityAuthorization(controllerHome, {
          ownerScope: pluginCapabilityAuthorizationOwnerScope(request.origin),
          repoId: scope.grantRepoId,
          pluginId: request.pluginId,
          capabilityId,
          target: authorizationContext.target,
          scopes: action.scopes,
          riskCeiling: action.risk,
          expiresInMinutes: authorizationContext.expiresInMinutes,
        });
        authorization = {
          source: 'host_permission_model',
          reusable: true,
          capabilityId,
          target: authorizationTargetSummary(authorizationContext),
          grantId: grant.grantId,
          established: true,
          ...(authorization.lookupError ? { lookupError: authorization.lookupError } : {}),
        };
      } catch (error) {
        authorization = {
          ...authorization,
          reusable: false,
          persistenceError: authorizationError(error),
        };
      }
    }

    const resultWithLineage = result;
    const receipt: PluginActionReceipt = {
      schemaVersion: 1,
      receiptId,
      requestId: request.requestId,
      scopeKey: scope.scopeKey,
      ...(scope.repository ? { repoId: scope.repository.repoId } : {}),
      pluginId: request.pluginId,
      actionId: request.actionId,
      semanticKey: key,
      status: 'succeeded',
      createdAt,
      origin: request.origin,
      authorization,
      result: resultWithLineage,
    };
    writeJsonAtomic(pluginActionReceiptPath(controllerHome, scope.scopeKey, receiptId), receipt);
    const nextManifest =
      scope.kind === 'controller'
        ? getControllerPluginManifest(controllerHome, request.pluginId)
        : getAssistantPluginManifestForAction(controllerHome, scope.repository!, request);
    return {
      manifest: nextManifest,
      action,
      job: compatibilityJobFromReceipt(receipt, scope.checkoutId ?? CONTROLLER_PLUGIN_SCOPE_KEY),
      deduplicated: false,
      result: resultWithLineage,
      receipt,
      authorization,
    };
  } catch (error) {
    // A competing invocation owns no claim; a completed effect must never be
    // rewritten as failed if terminal persistence or result projection fails.
    if (!claimedBeforeDispatch || providerCompleted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const code = isAssistantPluginError(error)
      ? error.code
      : (/^([A-Z][A-Z0-9_]+)/.exec(message)?.[1] ?? 'PLUGIN_ACTION_FAILED');
    const effectOutcome: AssistantPluginEffectOutcome = isAssistantPluginError(error) ? error.effectOutcome : 'failed';
    const outcomeUnknown = effectOutcome === 'outcome_unknown';
    const failure: NonNullable<PluginActionReceipt['error']> = {
      code,
      message: redactSensitiveText(message).text,
      ...(isAssistantPluginError(error) ? { retryable: error.retryable } : {}),
    };
    // Error evidence stays compact; oversized provider diagnostics must not
    // turn failure settlement into an unbounded persistence write.
    if (isAssistantPluginError(error) && error.details) {
      try {
        const details = redactSensitiveValue(error.details).value;
        if (Buffer.byteLength(JSON.stringify(details), 'utf8') <= 8_192) failure.details = details;
      } catch {
        // Non-JSON provider diagnostics cannot override the settled failure.
      }
    }
    const outcomeResult = outcomeUnknown ? { outcome: 'outcome_unknown', error: failure } : undefined;
    const receipt: PluginActionReceipt = {
      schemaVersion: 1,
      receiptId,
      requestId: request.requestId,
      scopeKey: scope.scopeKey,
      ...(scope.repository ? { repoId: scope.repository.repoId } : {}),
      pluginId: request.pluginId,
      actionId: request.actionId,
      semanticKey: key,
      status: 'failed',
      effectOutcome,
      createdAt,
      origin: request.origin,
      authorization,
      ...(outcomeResult ? { result: outcomeResult } : {}),
      error: failure,
    };
    writeJsonAtomic(pluginActionReceiptPath(controllerHome, scope.scopeKey, receiptId), receipt);
    if (outcomeUnknown) {
      return {
        manifest,
        action,
        job: compatibilityJobFromReceipt(receipt, scope.checkoutId ?? CONTROLLER_PLUGIN_SCOPE_KEY),
        deduplicated: false,
        result: outcomeResult,
        receipt,
        authorization,
      };
    }
    throw error;
  }
}

export function submitAssistantPluginAction(
  controllerHome: string,
  repository: RepositoryRecord,
  request: AssistantPluginActionRequest,
  executionPorts?: AssistantPluginActionExecutionPorts,
) {
  return submitPluginAction(
    controllerHome,
    resolveRepositoryPluginActionScope(controllerHome, repository, request),
    request,
    executionPorts,
  );
}

export function submitControllerPluginAction(
  controllerHome: string,
  request: AssistantPluginActionRequest,
  executionPorts?: AssistantPluginActionExecutionPorts,
) {
  ensureControllerPluginStateMigrated(controllerHome);
  return submitPluginAction(controllerHome, controllerPluginActionScope(controllerHome), request, executionPorts);
}

async function executePluginActionInScope(
  scope: PluginActionScopeContext,
  input: AssistantPluginActionExecutionInput,
  preResolved?: PreparedPluginActionExecution,
): Promise<Record<string, unknown>> {
  const prepared =
    preResolved ??
    preparePluginActionExecution(input.controllerHome, scope, {
      pluginId: input.pluginId,
      actionId: input.actionId,
      args: input.args,
      timeoutMs: input.timeoutMs,
      enforceFirstPartyDisabledError: true,
    });
  const { adapter, manifestLookup, manifest, action, normalizedArgs, timeoutMs } = prepared;
  if (action.executionMode === 'direct_non_persistent') {
    throw new Error(`PLUGIN_DIRECT_NON_PERSISTENT_APPLICATION_PATH_REQUIRED: ${input.pluginId}/${input.actionId}`);
  }
  if (requiresAutomatedWriteAuthorization(input.origin)) {
    await resolveAutomatedWriteAuthorization({
      controllerHome: input.controllerHome,
      scope,
      adapter,
      manifest,
      action,
      args: normalizedArgs,
      origin: input.origin,
      requestId: input.requestId,
      jobId: input.jobId,
      authorizationGrantRefs: input.authorizationGrantRefs,
    });
  }
  try {
    const result = await adapter.executeAction({
      ...input,
      ...pluginActionExecutionFields(scope),
      args: normalizedArgs,
      timeoutMs,
      providerIdentityPrevalidated: manifestLookup.providerIdentityPrevalidated,
    });
    for (const affectedPluginId of adapter.affectedPluginIdsAfterAction?.(input.actionId, result) ?? []) {
      if (!affectedPluginId || affectedPluginId === input.pluginId) continue;
      const affectedAdapter = resolvePluginAdapter(input.controllerHome, affectedPluginId);
      invalidatePluginManifestCacheAcrossAllScopes(input.controllerHome, affectedPluginId);
      if (scope.kind === 'controller') {
        if (affectedAdapter && adapterMatchesController(affectedAdapter)) {
          syncControllerPluginManifest(input.controllerHome, affectedPluginId);
        } else {
          removeControllerPluginManifestProjection(input.controllerHome, affectedPluginId);
        }
        for (const repo of listRepositories(input.controllerHome, { includeRemoved: false })) {
          if (affectedAdapter && adapterMatchesRepository(affectedAdapter, repo)) {
            syncAssistantPluginManifest(input.controllerHome, repo, affectedPluginId);
          }
        }
      } else {
        const repository = scope.repository!;
        if (affectedAdapter && adapterMatchesRepository(affectedAdapter, repository)) {
          syncAssistantPluginManifest(input.controllerHome, repository, affectedPluginId);
        } else {
          rmSync(manifestPath(input.controllerHome, repository.repoId, affectedPluginId), { force: true });
        }
      }
    }
    const refreshManifest = adapter.shouldRefreshManifestAfterAction?.(input.actionId) ?? true;
    const nextManifest = refreshManifest
      ? scope.kind === 'controller'
        ? syncControllerPluginManifest(input.controllerHome, input.pluginId).manifest
        : syncAssistantPluginManifest(input.controllerHome, scope.repository!, input.pluginId).manifest
      : manifest;
    if (scope.repository) {
      appendRuntimeEvent(input.controllerHome, {
        repoId: scope.repository.repoId,
        entityType: 'plugin',
        entityId: input.pluginId,
        eventType: 'plugin_action_succeeded',
        requestId: input.requestId,
        revision: nextManifest.revision,
        data: {
          actionId: input.actionId,
          jobId: input.jobId,
          resultKeys: Object.keys(result).slice(0, 20),
          lifecycleState: nextManifest.lifecycle.state,
          healthState: nextManifest.health.state,
        },
      });
    }
    return {
      schemaVersion: 1,
      plugin: {
        pluginId: nextManifest.pluginId,
        provider: nextManifest.provider,
        revision: nextManifest.revision,
        lifecycle: nextManifest.lifecycle,
        health: nextManifest.health,
      },
      action: {
        actionId: action.actionId,
        confirmation: action.confirmation,
        risk: action.risk,
        requestId: input.requestId,
      },
      result,
    };
  } catch (error) {
    const pluginError = toAssistantPluginError(error, {
      code: 'PLUGIN_ACTION_FAILED',
      message: `Plugin action ${input.pluginId}/${input.actionId} failed.`,
      retryable: true,
      details: {
        pluginId: input.pluginId,
        actionId: input.actionId,
      },
    });
    const nextManifest =
      scope.kind === 'controller'
        ? syncControllerPluginManifest(input.controllerHome, input.pluginId).manifest
        : syncAssistantPluginManifest(input.controllerHome, scope.repository!, input.pluginId).manifest;
    if (scope.repository) {
      appendRuntimeEvent(input.controllerHome, {
        repoId: scope.repository.repoId,
        entityType: 'plugin',
        entityId: input.pluginId,
        eventType: 'plugin_action_failed',
        requestId: input.requestId,
        revision: nextManifest.revision,
        data: {
          actionId: input.actionId,
          jobId: input.jobId,
          code: pluginError.code,
          retryable: pluginError.retryable,
        },
      });
    }
    throw new AssistantPluginError(pluginError.code, pluginError.message.replace(/^[^:]+:\s*/, ''), {
      retryable: pluginError.retryable,
      details: pluginError.details,
    });
  }
}

export function executeControllerScopedPluginAction(
  input: Omit<AssistantPluginActionExecutionInput, 'repoId' | 'repoRoot'>,
): Promise<Record<string, unknown>> {
  const scope = controllerPluginActionScope(input.controllerHome);
  return executePluginActionInScope(scope, {
    ...input,
    ...pluginActionExecutionFields(scope),
  });
}

export function executeAssistantPluginAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  const repository = {
    repoId: input.repoId,
    canonicalRoot: input.repoRoot,
    activeCheckoutId: 'active',
  } as RepositoryRecord;
  return executePluginActionInScope(repositoryPluginActionScope(repository), input);
}
