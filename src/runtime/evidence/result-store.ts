import { createHash, randomUUID } from 'crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'fs';
import { join } from 'path';
import { controllerSystemRoot, repositoryControllerRoot } from '../../effects/controller-home';
import { readJsonFile, sanitizeFileComponent, writeJsonAtomic } from '../shared/json-files';
import {
  deleteOutputHandleIndexEntry,
  recordOutputHandleIndexEntry,
  readOutputHandleIndexEntry,
  refreshOutputHandleFingerprint,
  type OutputHandleStorage,
} from './output-handle-index';
import { redactSensitiveValue, type SensitiveRedactionCount } from './sensitive-output';

export interface ControllerResultRecord {
  schemaVersion: 1;
  resultId: string;
  resultRef: string;
  /** Repository provenance only. It is not part of the canonical result locator. */
  repoId?: string;
  sessionId: string;
  principalId: string;
  kind: 'inspection' | 'command' | 'validation' | 'finalization' | 'generic';
  byteLength: number;
  createdAt: string;
  redaction?: {
    schemaVersion: 1;
    sanitizedAt: string;
    redactionCount: number;
    types: string[];
  };
}

function canonicalResultRoot(controllerHome: string): string {
  const root = join(controllerSystemRoot(controllerHome), 'outputs', 'results');
  mkdirSync(join(root, 'records'), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, 'data'), { recursive: true, mode: 0o700 });
  return root;
}

function legacyResultRoot(controllerHome: string, repoId: string): string {
  return join(repositoryControllerRoot(controllerHome, repoId), 'results');
}

function resultRoot(controllerHome: string, storage: OutputHandleStorage): string {
  return storage.scope === 'instance'
    ? canonicalResultRoot(controllerHome)
    : legacyResultRoot(controllerHome, storage.repositoryId);
}

function recordPath(controllerHome: string, storage: OutputHandleStorage, resultId: string): string {
  return join(resultRoot(controllerHome, storage), 'records', `${sanitizeFileComponent(resultId)}.json`);
}

function dataPath(controllerHome: string, storage: OutputHandleStorage, resultId: string): string {
  return join(resultRoot(controllerHome, storage), 'data', `${sanitizeFileComponent(resultId)}.json`);
}

function writePrivateJson(path: string, value: unknown): void {
  writeJsonAtomic(path, value);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows or restricted filesystem. */
  }
}

function redactionMetadata(redactions: SensitiveRedactionCount[]): NonNullable<ControllerResultRecord['redaction']> {
  return {
    schemaVersion: 1,
    sanitizedAt: new Date().toISOString(),
    redactionCount: redactions.reduce((total, entry) => total + entry.count, 0),
    types: redactions.map((entry) => entry.type).sort(),
  };
}

function canonicalResultRef(resultId: string): string {
  return `result://${resultId}`;
}

function resultFingerprint(record: ControllerResultRecord, value: unknown): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        resultId: record.resultId,
        sessionId: record.sessionId,
        principalId: record.principalId,
        kind: record.kind,
        createdAt: record.createdAt,
        value,
      }),
    )
    .digest('hex');
}

function registerResult(
  controllerHome: string,
  record: ControllerResultRecord,
  value: unknown,
  storage: OutputHandleStorage,
): void {
  recordOutputHandleIndexEntry(controllerHome, {
    handleId: record.resultId,
    kind: 'result',
    storage,
    repositoryId: record.repoId,
    principalId: record.principalId,
    sessionId: record.sessionId,
    fingerprint: resultFingerprint(record, value),
  });
}

function parseRef(resultRef: string): { resultId: string; legacyRepoId?: string } {
  const normalized = resultRef.trim();
  const canonical = /^result:\/\/([^/]+)$/.exec(normalized);
  if (canonical) return { resultId: canonical[1]! };
  const legacy = /^result:\/\/([^/]+)\/([^/]+)$/.exec(normalized);
  if (legacy) return { legacyRepoId: legacy[1]!, resultId: legacy[2]! };
  throw new Error('RESULT_REF_INVALID: expected result://<resultId>');
}

function loadResultAt(
  controllerHome: string,
  resultId: string,
  storage: OutputHandleStorage,
): { record: ControllerResultRecord; value: unknown } {
  const stored = readJsonFile<ControllerResultRecord>(recordPath(controllerHome, storage, resultId));
  if (stored.resultId !== resultId) throw new Error('RESULT_IDENTITY_MISMATCH');
  const value = readJsonFile<unknown>(dataPath(controllerHome, storage, resultId));
  const record: ControllerResultRecord = {
    ...stored,
    resultRef: canonicalResultRef(resultId),
    ...(storage.scope === 'legacy_repository' && !stored.repoId ? { repoId: storage.repositoryId } : {}),
  };
  return { record, value };
}

function resolveStoredResult(
  controllerHome: string,
  resultId: string,
  legacyRepoId?: string,
): { record: ControllerResultRecord; value: unknown; storage: OutputHandleStorage } {
  if (legacyRepoId) {
    const storage: OutputHandleStorage = { scope: 'legacy_repository', repositoryId: legacyRepoId };
    const loaded = loadResultAt(controllerHome, resultId, storage);
    registerResult(controllerHome, loaded.record, loaded.value, storage);
    return { ...loaded, storage };
  }

  const indexed = readOutputHandleIndexEntry(controllerHome, resultId);
  if (indexed) {
    if (indexed.kind !== 'result') throw new Error(`OUTPUT_HANDLE_KIND_MISMATCH: ${resultId}`);
    const loaded = loadResultAt(controllerHome, resultId, indexed.storage);
    if (resultFingerprint(loaded.record, loaded.value) !== indexed.fingerprint) {
      throw new Error(`OUTPUT_HANDLE_FINGERPRINT_MISMATCH: ${resultId}`);
    }
    return { ...loaded, storage: indexed.storage };
  }

  const storage: OutputHandleStorage = { scope: 'instance' };
  const canonicalRecord = recordPath(controllerHome, storage, resultId);
  if (!existsSync(canonicalRecord)) {
    throw new Error(
      `RESULT_LOCATOR_NOT_FOUND: ${resultId}; legacy results require their historical result://<repoId>/<resultId> reference once`,
    );
  }
  const loaded = loadResultAt(controllerHome, resultId, storage);
  registerResult(controllerHome, loaded.record, loaded.value, storage);
  return { ...loaded, storage };
}

function sanitizeResolvedResult(
  controllerHome: string,
  record: ControllerResultRecord,
  value: unknown,
  storage: OutputHandleStorage,
): { record: ControllerResultRecord; value: unknown; changed: boolean } {
  const sanitized = redactSensitiveValue(value);
  if (!sanitized.changed) return { record, value, changed: false };
  const next: ControllerResultRecord = {
    ...record,
    redaction: redactionMetadata(sanitized.redactions),
  };
  if (storage.scope === 'instance') {
    const previousFingerprint = resultFingerprint(record, value);
    const nextFingerprint = resultFingerprint(next, sanitized.value);
    const path = dataPath(controllerHome, storage, record.resultId);
    writePrivateJson(path, sanitized.value);
    next.byteLength = statSync(path).size;
    writePrivateJson(recordPath(controllerHome, storage, record.resultId), next);
    refreshOutputHandleFingerprint(controllerHome, {
      handleId: record.resultId,
      kind: 'result',
      expectedFingerprint: previousFingerprint,
      nextFingerprint,
    });
  }
  // Historical repository partitions are immutable after the cutover. Apply
  // current redaction in-memory without rewriting legacy bytes.
  return { record: next, value: sanitized.value, changed: true };
}

export function writeControllerResult(input: {
  controllerHome: string;
  repoId?: string;
  sessionId: string;
  principalId: string;
  kind: ControllerResultRecord['kind'];
  value: unknown;
}): ControllerResultRecord {
  const resultId = `res_${randomUUID().replace(/-/g, '')}`;
  const resultRef = canonicalResultRef(resultId);
  const storage: OutputHandleStorage = { scope: 'instance' };
  const path = dataPath(input.controllerHome, storage, resultId);
  const sanitized = redactSensitiveValue(input.value);
  writePrivateJson(path, sanitized.value);
  const record: ControllerResultRecord = {
    schemaVersion: 1,
    resultId,
    resultRef,
    ...(input.repoId?.trim() ? { repoId: input.repoId.trim() } : {}),
    sessionId: input.sessionId,
    principalId: input.principalId,
    kind: input.kind,
    byteLength: statSync(path).size,
    createdAt: new Date().toISOString(),
    ...(sanitized.changed ? { redaction: redactionMetadata(sanitized.redactions) } : {}),
  };
  writePrivateJson(recordPath(input.controllerHome, storage, resultId), record);
  registerResult(input.controllerHome, record, sanitized.value, storage);
  return record;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slices a string without splitting UTF-16 surrogate pairs across page or
 * snippet boundaries (#742 Result Runtime Unicode boundary integrity).
 */
export function sliceUnicodeSafe(
  text: string,
  rawStart: number,
  maxCodeUnits: number,
): { chunk: string; start: number; end: number } {
  let start = Math.max(0, Math.min(text.length, rawStart));
  if (
    start > 0 &&
    start < text.length &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start -= 1;
  }
  let end = Math.min(text.length, start + Math.max(1, maxCodeUnits));
  if (
    end > start &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    if (end - 1 > start) {
      end -= 1;
    } else {
      end += 1;
    }
  }
  return { chunk: text.slice(start, end), start, end };
}

function authorizeRecord(record: ControllerResultRecord, sessionId: string, principalId: string): void {
  if (record.sessionId !== sessionId || record.principalId !== principalId)
    throw new Error('RESULT_ACCESS_DENIED: result belongs to another session or principal');
}

export function readControllerResult(input: {
  controllerHome: string;
  resultRef: string;
  sessionId: string;
  principalId: string;
  cursor?: number;
  limit?: number;
}): { record: ControllerResultRecord; items: unknown; cursor: number; nextCursor?: number; truncated: boolean } {
  const parsed = parseRef(input.resultRef);
  const resolved = resolveStoredResult(input.controllerHome, parsed.resultId, parsed.legacyRepoId);
  authorizeRecord(resolved.record, input.sessionId, input.principalId);
  const sanitized = sanitizeResolvedResult(input.controllerHome, resolved.record, resolved.value, resolved.storage);
  const value = sanitized.value;
  const cursor = Math.max(0, Math.trunc(input.cursor ?? 0));
  const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 100)));
  if (Array.isArray(value)) {
    const items = value.slice(cursor, cursor + limit);
    return {
      record: sanitized.record,
      items,
      cursor,
      ...(cursor + items.length < value.length ? { nextCursor: cursor + items.length } : {}),
      truncated: cursor + items.length < value.length,
    };
  }
  if (typeof value === 'string') {
    const page = sliceUnicodeSafe(value, cursor, limit * 4_096);
    return {
      record: sanitized.record,
      items: page.chunk,
      cursor: page.start,
      ...(page.end < value.length ? { nextCursor: page.end } : {}),
      truncated: page.end < value.length,
    };
  }
  if (value && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).items)) {
    const source = (value as Record<string, unknown>).items as unknown[];
    const items = source.slice(cursor, cursor + limit);
    return {
      record: sanitized.record,
      items,
      cursor,
      ...(cursor + items.length < source.length ? { nextCursor: cursor + items.length } : {}),
      truncated: cursor + items.length < source.length,
    };
  }
  if (value && typeof value === 'object') {
    const source = JSON.stringify(value, null, 2);
    const page = sliceUnicodeSafe(source, cursor, limit * 4_096);
    return {
      record: sanitized.record,
      items: page.chunk,
      cursor: page.start,
      ...(page.end < source.length ? { nextCursor: page.end } : {}),
      truncated: page.end < source.length,
    };
  }
  return { record: sanitized.record, items: value, cursor, truncated: false };
}

export function searchControllerResult(input: {
  controllerHome: string;
  resultRef: string;
  sessionId: string;
  principalId: string;
  query: string;
  limit?: number;
}): { record: ControllerResultRecord; matches: Array<{ line: number; text: string }>; truncated: boolean } {
  const parsed = parseRef(input.resultRef);
  const resolved = resolveStoredResult(input.controllerHome, parsed.resultId, parsed.legacyRepoId);
  authorizeRecord(resolved.record, input.sessionId, input.principalId);
  const sanitized = sanitizeResolvedResult(input.controllerHome, resolved.record, resolved.value, resolved.storage);
  const value = sanitized.value;
  const query = input.query.trim().toLowerCase();
  if (!query) throw new Error('RESULT_QUERY_REQUIRED');
  const lines = JSON.stringify(value, null, 2).split(/\r?\n/);
  const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 100)));
  const matches = lines
    .flatMap((text, index) =>
      text.toLowerCase().includes(query) ? [{ line: index + 1, text: sliceUnicodeSafe(text, 0, 2_000).chunk }] : [],
    )
    .slice(0, limit);
  return {
    record: sanitized.record,
    matches,
    truncated: lines.filter((text) => text.toLowerCase().includes(query)).length > matches.length,
  };
}

/** Bounded maintenance of the canonical instance Result store only. */
export function sanitizeControllerResultStore(
  controllerHome: string,
  _repoId: string,
  limit = 10_000,
): {
  scanned: number;
  changed: number;
  failed: number;
  resultIds: string[];
} {
  const storage: OutputHandleStorage = { scope: 'instance' };
  const root = canonicalResultRoot(controllerHome);
  const recordsDir = join(root, 'records');
  let scanned = 0;
  let changed = 0;
  let failed = 0;
  const resultIds: string[] = [];
  const maximum = Math.max(1, Math.min(100_000, Math.trunc(limit)));
  for (const entry of readdirSync(recordsDir).sort()) {
    if (!entry.endsWith('.json')) continue;
    if (scanned >= maximum) break;
    scanned += 1;
    try {
      const record = readJsonFile<ControllerResultRecord>(join(recordsDir, entry));
      if (!record?.resultId || !existsSync(dataPath(controllerHome, storage, record.resultId))) {
        failed += 1;
        continue;
      }
      const raw = readJsonFile<unknown>(dataPath(controllerHome, storage, record.resultId));
      const sanitized = sanitizeResolvedResult(controllerHome, record, raw, storage);
      if (sanitized.changed) {
        changed += 1;
        resultIds.push(record.resultId);
      }
    } catch {
      failed += 1;
    }
  }
  return { scanned, changed, failed, resultIds };
}

export interface ControllerResultStoreCleanupReport {
  inspected: number;
  eligible: number;
  removed: number;
  protectedSkipped: number;
  reclaimedBytes: number;
  failed: number;
  scanTruncated: boolean;
  budgetExhausted: boolean;
  removedResultIds: string[];
}

export function cleanupControllerResultStore(
  controllerHome: string,
  options: {
    nowMs?: number;
    ttlMs?: number;
    maxRemovals?: number;
    maxScan?: number;
    protectedResultIds?: ReadonlySet<string> | readonly string[];
  } = {},
): ControllerResultStoreCleanupReport {
  const storage: OutputHandleStorage = { scope: 'instance' };
  const root = canonicalResultRoot(controllerHome);
  const recordsDir = join(root, 'records');
  const dataDir = join(root, 'data');
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = Math.max(60_000, Math.trunc(options.ttlMs ?? 7 * 24 * 60 * 60_000));
  const maxRemovals = Math.max(0, Math.min(100_000, Math.trunc(options.maxRemovals ?? 1_000)));
  const maxScan = Math.max(1, Math.min(100_000, Math.trunc(options.maxScan ?? 20_000)));
  const recordEntries = readdirSync(recordsDir).filter((entry) => entry.endsWith('.json'));
  const candidates = recordEntries
    .map((entry) => {
      const path = join(recordsDir, entry);
      try {
        return { entry, mtimeMs: statSync(path).mtimeMs };
      } catch {
        return { entry, mtimeMs: Number.POSITIVE_INFINITY };
      }
    })
    .sort((left, right) => left.mtimeMs - right.mtimeMs)
    .slice(0, maxScan);

  const protectedIds =
    options.protectedResultIds instanceof Set ? options.protectedResultIds : new Set(options.protectedResultIds ?? []);
  let eligible = 0;
  let removed = 0;
  let protectedSkipped = 0;
  let reclaimedBytes = 0;
  let failed = 0;
  const removedResultIds: string[] = [];

  for (const candidate of candidates) {
    let record: ControllerResultRecord;
    const recordFile = join(recordsDir, candidate.entry);
    try {
      record = readJsonFile<ControllerResultRecord>(recordFile);
      if (!record?.resultId || !record.createdAt) {
        failed += 1;
        continue;
      }
    } catch {
      failed += 1;
      continue;
    }
    const createdAtMs = Date.parse(record.createdAt);
    if (!Number.isFinite(createdAtMs) || nowMs - createdAtMs < ttlMs) continue;
    if (protectedIds.has(record.resultId)) {
      protectedSkipped += 1;
      continue;
    }
    eligible += 1;
    if (removed >= maxRemovals) continue;

    const dataFile = dataPath(controllerHome, storage, record.resultId);
    let bytes = 0;
    try {
      bytes += statSync(recordFile).size;
    } catch {}
    try {
      bytes += statSync(dataFile).size;
    } catch {}

    try {
      // Drop the locator first. If cleanup is interrupted before the record is
      // removed, the normal canonical fallback can safely recreate the index.
      deleteOutputHandleIndexEntry(controllerHome, {
        handleId: record.resultId,
        kind: 'result',
      });
      // Remove the record before its data so an interrupted cleanup can leave at
      // worst an unreachable data sidecar, never a canonical record with missing data.
      rmSync(recordFile, { force: true });
      rmSync(dataFile, { force: true });
      removed += 1;
      reclaimedBytes += bytes;
      removedResultIds.push(record.resultId);
    } catch {
      failed += 1;
    }
  }

  // Reclaim orphaned data sidecars left by an interrupted write or cleanup
  // (data/<id>.json without a matching records/<id>.json) within the remaining scan/removal budget.
  const remainingScan = Math.max(0, maxScan - candidates.length);
  const dataEntries = remainingScan > 0 ? readdirSync(dataDir).filter((entry) => entry.endsWith('.json')) : [];
  const orphanCandidates = dataEntries
    .flatMap((entry) => {
      const path = join(dataDir, entry);
      try {
        const stat = statSync(path);
        return [{ entry, path, mtimeMs: Number(stat.mtimeMs), size: Number(stat.size) }];
      } catch {
        return [];
      }
    })
    .sort((left, right) => left.mtimeMs - right.mtimeMs)
    .slice(0, remainingScan);

  for (const orphan of orphanCandidates) {
    if (existsSync(join(recordsDir, orphan.entry))) continue;
    if (nowMs - orphan.mtimeMs < ttlMs) continue;
    const resultId = orphan.entry.slice(0, -'.json'.length);
    if (protectedIds.has(resultId)) {
      protectedSkipped += 1;
      continue;
    }
    eligible += 1;
    if (removed >= maxRemovals) continue;
    try {
      deleteOutputHandleIndexEntry(controllerHome, {
        handleId: resultId,
        kind: 'result',
      });
      rmSync(orphan.path, { force: true });
      removed += 1;
      reclaimedBytes += orphan.size;
      removedResultIds.push(resultId);
    } catch {
      failed += 1;
    }
  }

  return {
    inspected: candidates.length + orphanCandidates.length,
    eligible,
    removed,
    protectedSkipped,
    reclaimedBytes,
    failed,
    scanTruncated: recordEntries.length > candidates.length || dataEntries.length > orphanCandidates.length,
    budgetExhausted: eligible > removed && removed >= maxRemovals,
    removedResultIds,
  };
}
