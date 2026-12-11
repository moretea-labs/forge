import { createHash, randomUUID } from 'crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import {
  CONTROLLER_SCOPE_REPO_ID,
  controllerSystemRoot,
  ensureControllerHome,
  repositoryControllerRoot,
} from '../../effects/controller-home';
import type { ExecutionJob } from '../execution/jobs/types';
import { readJsonFile, sanitizeFileComponent, writeJsonAtomic } from '../shared/json-files';
import {
  CONTROLLER_PLUGIN_SCOPE_KEY,
  canonicalJsonValue,
  type PluginActionAuthorizationEvidence,
} from './action-admission';
import type { AssistantPluginEffectOutcome } from './errors';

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

export interface PluginActionRequestIndex {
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

function now(): string {
  return new Date().toISOString();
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

export function pluginActionRequestPath(controllerHome: string, requestId: string): string {
  const hash = createHash('sha256').update(requestId).digest('hex');
  const root = join(ensureControllerHome(controllerHome), 'indexes', 'plugin-actions', 'requests');
  mkdirSync(root, { recursive: true });
  return join(root, `${hash}.json`);
}

/** Publish a complete Plugin record only when its canonical path is absent.
 * Same-directory hard link is an atomic create-if-absent: no lock file,
 * partial JSON, overwrite, or second request state authority.
 */
export function publishPluginRecordOnce<T>(path: string, value: T): boolean {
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
export function recoverOrphanedPluginRequest(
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

export function pluginActionReceiptPath(controllerHome: string, scopeKey: string, receiptId: string): string {
  return join(pluginActionReceiptRoot(controllerHome, scopeKey), `${sanitizeFileComponent(receiptId)}.json`);
}

export function normalizePluginActionReceipt(receipt: PluginActionReceipt): PluginActionReceipt {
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

export function readPluginActionReceipt(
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
    JSON.stringify(canonicalJsonValue(left.result ?? null)) ===
      JSON.stringify(canonicalJsonValue(right.result ?? null)) &&
    JSON.stringify(canonicalJsonValue(left.error ?? null)) ===
      JSON.stringify(canonicalJsonValue(right.error ?? null)) &&
    JSON.stringify(canonicalJsonValue(left.authorization ?? null)) ===
      JSON.stringify(canonicalJsonValue(right.authorization ?? null))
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
export function migrateControllerPluginActionReceipts(
  controllerHome: string,
  pluginIds: readonly string[],
  fingerprint: string,
  options: {
    force?: boolean;
    isRepositoryComputerPhysicalAction: (pluginId: string, actionId: string) => boolean;
  },
): string[] {
  const marker = readControllerPluginActionReceiptMigrationMarker(controllerHome);
  if (!options.force && marker?.fingerprint === fingerprint) return [];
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
    if (options.isRepositoryComputerPhysicalAction(receipt.pluginId, receipt.actionId)) return false;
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

export function findPluginActionReceiptInStorage(
  controllerHome: string,
  receiptId: string,
): PluginActionReceipt | undefined {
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

export function readPluginActionReceiptForRequestInStorage(
  controllerHome: string,
  requestId: string,
  repositoryPhoneAction?: { repoId: string; pluginId: string; actionId: string },
): PluginActionReceipt | undefined {
  const path = pluginActionRequestPath(controllerHome, requestId);
  if (!existsSync(path)) return undefined;
  const index = readJsonFile<PluginActionRequestIndex>(path);
  if (index.requestId !== requestId) throw new Error('PLUGIN_RECEIPT_REQUEST_MISMATCH');
  const scopeKey = index.scopeKey?.trim() || index.repoId?.trim();
  if (!scopeKey) throw new Error('PLUGIN_RECEIPT_REQUEST_SCOPE_CORRUPT');
  if (repositoryPhoneAction && scopeKey !== repositoryPhoneAction.repoId)
    throw new Error(`REQUEST_ID_SCOPE_CONFLICT: ${requestId}`);
  if (
    repositoryPhoneAction &&
    ((index.pluginId && index.pluginId !== repositoryPhoneAction.pluginId) ||
      (index.actionId && index.actionId !== repositoryPhoneAction.actionId))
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
    repositoryPhoneAction &&
    (receipt.scopeKey !== repositoryPhoneAction.repoId ||
      receipt.pluginId !== repositoryPhoneAction.pluginId ||
      receipt.actionId !== repositoryPhoneAction.actionId)
  ) {
    throw new Error(`REQUEST_ID_SCOPE_CONFLICT: ${requestId}`);
  }
  return receipt;
}

export function compatibilityJobFromReceipt(receipt: PluginActionReceipt, checkoutId: string): ExecutionJob {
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

export function compatibilityPluginJobFromReceipt(receipt: PluginActionReceipt, checkoutId = 'unknown'): ExecutionJob {
  return compatibilityJobFromReceipt(receipt, checkoutId);
}
