import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import type {
  ClaimUserRequestInput,
  CreateUserRequestInput,
  ResolveUserRequestInput,
  UserRequest,
} from '../domain/user-request';

export const DEFAULT_USER_REQUEST_CLAIM_TTL_MS = 30 * 60 * 1000;
const MIN_USER_REQUEST_CLAIM_TTL_MS = 60 * 1000;
const MAX_USER_REQUEST_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

export function isUserRequestClaimActive(request: UserRequest, nowMs = Date.now()): boolean {
  if (request.status !== 'pending' || !request.claim) return false;
  const expiresAt = Date.parse(request.claim.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > nowMs;
}

interface UserRequestStoreData {
  schemaVersion: 1;
  requests: UserRequest[];
}

export function userRequestStorePath(controllerHome: string): string {
  return join(resolve(controllerHome), 'system', 'user-requests', 'requests.json');
}

function loadStore(controllerHome: string): UserRequestStoreData {
  const path = userRequestStorePath(controllerHome);
  if (!existsSync(path)) return { schemaVersion: 1, requests: [] };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('store must be an object');
    const record = raw as Record<string, unknown>;
    if (record.schemaVersion !== 1 || !Array.isArray(record.requests))
      throw new Error('schemaVersion/requests are invalid');
    return { schemaVersion: 1, requests: record.requests as UserRequest[] };
  } catch (error) {
    throw new Error(`USER_REQUEST_STORE_CORRUPT: ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function saveStore(controllerHome: string, store: UserRequestStoreData): void {
  const path = userRequestStorePath(controllerHome);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  renameSync(temporary, path);
}

function canonicalRequestIndex(requests: readonly UserRequest[], requestId: string): number {
  let selected = -1;
  let selectedAt = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < requests.length; index += 1) {
    const request = requests[index]!;
    if (request.requestId !== requestId) continue;
    const updatedAt = Date.parse(request.updatedAt);
    const comparableAt = Number.isFinite(updatedAt) ? updatedAt : Number.NEGATIVE_INFINITY;
    if (selected < 0 || comparableAt >= selectedAt) {
      selected = index;
      selectedAt = comparableAt;
    }
  }
  return selected;
}

function canonicalUserRequests(requests: readonly UserRequest[]): UserRequest[] {
  const canonical = new Map<string, { request: UserRequest; updatedAt: number }>();
  for (const request of requests) {
    const parsedAt = Date.parse(request.updatedAt);
    const updatedAt = Number.isFinite(parsedAt) ? parsedAt : Number.NEGATIVE_INFINITY;
    const current = canonical.get(request.requestId);
    // Match canonicalRequestIndex exactly: newest wins, and a later row wins ties.
    if (!current || updatedAt >= current.updatedAt) canonical.set(request.requestId, { request, updatedAt });
  }
  return [...canonical.values()].map((entry) => entry.request);
}

/**
 * Creates or coalesces a UserActionRequest / UserDecisionRequest.
 * If an active (pending) request exists with the exact same rootCauseKey,
 * return the existing record to guarantee deduplication across retries.
 */
export function recordUserRequest(controllerHome: string, input: CreateUserRequestInput): UserRequest {
  // Keep only the current UserRequest scope contract, never unchecked caller
  // properties or obsolete lifecycle attribution in persistent records.
  const scope = input.targetScope;
  if (scope && !['repository', 'project', 'requirement', 'workspace'].includes(scope.scopeKind)) {
    throw new Error('USER_REQUEST_TARGET_SCOPE_INVALID');
  }
  const targetScope = scope
    ? {
        scopeKind: scope.scopeKind,
        scopeId: scope.scopeId,
        ...(scope.repoId ? { repoId: scope.repoId } : {}),
        ...(scope.requirementId ? { requirementId: scope.requirementId } : {}),
      }
    : undefined;
  const rootCauseKey = input.rootCauseKey.trim();
  if (!rootCauseKey) throw new Error('USER_REQUEST_ROOT_CAUSE_KEY_REQUIRED');

  const store = loadStore(controllerHome);
  const explicitRequestId = input.requestId?.trim();
  if (explicitRequestId) {
    const identityMatches = store.requests.filter((request) => request.requestId === explicitRequestId);
    if (identityMatches.some((request) => request.rootCauseKey !== rootCauseKey)) {
      throw new Error(`USER_REQUEST_ID_CONFLICT: ${explicitRequestId}`);
    }
    if (identityMatches.length) {
      const existingIndex = canonicalRequestIndex(store.requests, explicitRequestId);
      const existing = store.requests[existingIndex]!;
      if (existing.status !== 'pending' || !input.presentation) return structuredClone(existing);
      const merged = {
        ...existing,
        presentation: { ...(existing.presentation ?? {}), ...input.presentation },
      };
      if (JSON.stringify(merged.presentation) !== JSON.stringify(existing.presentation ?? {})) {
        merged.updatedAt = (input.now ?? new Date()).toISOString();
        store.requests[existingIndex] = merged;
        saveStore(controllerHome, store);
        return structuredClone(merged);
      }
      return structuredClone(existing);
    }
  }

  // Coalescing: return matching pending request for the same semantic root cause.
  const existingIndex = store.requests.findIndex((r) => r.status === 'pending' && r.rootCauseKey === rootCauseKey);
  if (existingIndex >= 0) {
    const existing = store.requests[existingIndex]!;
    if (input.presentation) {
      const merged = {
        ...existing,
        presentation: { ...(existing.presentation ?? {}), ...input.presentation },
      };
      if (JSON.stringify(merged.presentation) !== JSON.stringify(existing.presentation ?? {})) {
        merged.updatedAt = (input.now ?? new Date()).toISOString();
        store.requests[existingIndex] = merged;
        saveStore(controllerHome, store);
        return structuredClone(merged);
      }
    }
    return structuredClone(existing);
  }

  const now = (input.now ?? new Date()).toISOString();
  const requestId = explicitRequestId || `usrreq_${randomUUID().replaceAll('-', '')}`;
  const record: UserRequest = {
    schemaVersion: 1,
    requestId,
    kind: input.kind,
    rootCauseKey,
    title: input.title.trim(),
    summary: input.summary.trim(),
    actionRequired: input.actionRequired,
    ...(targetScope ? { targetScope } : {}),
    ...(input.options ? { options: input.options } : {}),
    ...(input.presentation ? { presentation: input.presentation } : {}),
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };

  store.requests.push(record);
  saveStore(controllerHome, store);
  return record;
}

export function claimUserRequest(controllerHome: string, input: ClaimUserRequestInput): UserRequest {
  const requestId = input.requestId.trim();
  const claimedBy = input.claimedBy.trim();
  if (!requestId || !claimedBy) throw new Error('CLAIM_USER_REQUEST_ARGS_REQUIRED');

  const store = loadStore(controllerHome);
  const matchingIndexes = store.requests.flatMap((request, index) => (request.requestId === requestId ? [index] : []));
  if (!matchingIndexes.length) throw new Error(`USER_REQUEST_NOT_FOUND: ${requestId}`);
  const canonicalIndex = canonicalRequestIndex(store.requests, requestId);
  const current = store.requests[canonicalIndex]!;
  if (current.status !== 'pending') return structuredClone(current);

  const nowDate = input.now ?? new Date();
  const nowMs = nowDate.getTime();
  if (isUserRequestClaimActive(current, nowMs) && current.claim!.claimedBy !== claimedBy && !input.force) {
    throw new Error(
      `USER_REQUEST_ALREADY_CLAIMED: ${requestId} is claimed by ${current.claim!.claimedBy} until ${current.claim!.expiresAt}`,
    );
  }

  const rawTtl = typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs)
    ? Math.trunc(input.ttlMs)
    : DEFAULT_USER_REQUEST_CLAIM_TTL_MS;
  const ttlMs = Math.max(MIN_USER_REQUEST_CLAIM_TTL_MS, Math.min(rawTtl, MAX_USER_REQUEST_CLAIM_TTL_MS));
  const nowIso = nowDate.toISOString();
  const claim = {
    claimedBy,
    claimedAt: nowIso,
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
  };

  for (const index of matchingIndexes) {
    const entry = store.requests[index]!;
    if (entry.status !== 'pending') continue;
    store.requests[index] = {
      ...entry,
      claim,
      updatedAt: nowIso,
    };
  }
  saveStore(controllerHome, store);
  const updatedIndex = canonicalRequestIndex(store.requests, requestId);
  return structuredClone(store.requests[updatedIndex >= 0 ? updatedIndex : canonicalIndex]!);
}

export function resolveUserRequest(controllerHome: string, input: ResolveUserRequestInput): UserRequest {
  const requestId = input.requestId.trim();
  const decision = input.decision.trim();
  const resolvedBy = input.resolvedBy.trim();
  if (!requestId || !decision || !resolvedBy) throw new Error('RESOLVE_USER_REQUEST_ARGS_REQUIRED');

  const store = loadStore(controllerHome);
  const matchingIndexes = store.requests.flatMap((request, index) => (request.requestId === requestId ? [index] : []));
  if (!matchingIndexes.length) throw new Error(`USER_REQUEST_NOT_FOUND: ${requestId}`);
  const canonicalIndex = canonicalRequestIndex(store.requests, requestId);
  const now = (input.now ?? new Date()).toISOString();
  let changed = false;
  for (const index of matchingIndexes) {
    const current = store.requests[index]!;
    if (current.status !== 'pending') continue;
    store.requests[index] = {
      ...current,
      status: 'resolved',
      resolution: { decision, resolvedBy, resolvedAt: now },
      updatedAt: now,
    };
    changed = true;
  }
  if (changed) saveStore(controllerHome, store);
  const resolvedCanonicalIndex = canonicalRequestIndex(store.requests, requestId);
  return structuredClone(store.requests[resolvedCanonicalIndex >= 0 ? resolvedCanonicalIndex : canonicalIndex]!);
}

export function getUserRequest(controllerHome: string, requestId: string): UserRequest | undefined {
  const normalized = requestId.trim();
  if (!normalized) return undefined;
  const store = loadStore(controllerHome);
  const index = canonicalRequestIndex(store.requests, normalized);
  return index >= 0 ? structuredClone(store.requests[index]!) : undefined;
}

export function listUserRequests(
  controllerHome: string,
  status?: 'pending' | 'resolved' | 'cancelled' | 'all',
): UserRequest[] {
  const store = loadStore(controllerHome);
  return canonicalUserRequests(store.requests)
    .filter((r) => !status || status === 'all' || r.status === status)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .map((r) => structuredClone(r));
}
