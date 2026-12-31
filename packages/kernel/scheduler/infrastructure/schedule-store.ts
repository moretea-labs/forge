import { createHash, randomUUID } from 'crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { listUserRequests, recordUserRequest } from '../../identity/api/index';
import {
  applyScheduleDedupeImpl,
  buildScheduleDedupeReportImpl,
  cleanupScheduleOccurrenceHistoryImpl,
  type ScheduleDedupeApplyResult,
  type ScheduleDedupeReport,
  type ScheduleDuplicateGroup,
  type ScheduleDuplicateMember,
  type ScheduleHistoryCleanupResult,
} from './schedule-maintenance';
export type {
  ScheduleDedupeApplyResult,
  ScheduleDedupeReport,
  ScheduleDuplicateGroup,
  ScheduleDuplicateMember,
  ScheduleHistoryCleanupResult,
};
import {
  appendScheduleRuntimeEvent,
  readScheduleJsonFile,
  sanitizeScheduleFileComponent,
  schedulerRepositoryRoot,
  schedulerSystemRoot,
  withScheduleGlobalLock,
  writeScheduleJsonAtomic,
} from './storage-primitives';
import {
  type RepositorySchedule,
  type ScheduleDecision,
  type ScheduleOccurrence,
  type ScheduleDefinition,
  type ScheduleRuntimeState,
  extractScheduleDefinition,
  extractScheduleRuntimeState,
} from '../domain/schedule';

interface OccurrenceIndex {
  schemaVersion: 1;
  updatedAt: string;
  active: Array<{ occurrenceId: string; scheduleId: string; status: ScheduleOccurrence['status']; updatedAt: string }>;
  recent: Array<{
    occurrenceId: string;
    scheduleId: string;
    status: ScheduleOccurrence['status'];
    createdAt: string;
    updatedAt: string;
  }>;
}
interface ScheduleRequestRecord {
  schemaVersion: 1;
  requestId: string;
  semanticKey: string;
  scheduleId: string;
  repoId: string;
  createdAt: string;
}

class ScheduleStoreError extends Error {
  readonly code: 'SCHEDULE_REPOSITORY_PROVENANCE_MISMATCH';
  readonly scheduleId: string;

  constructor(scheduleId: string) {
    super(`SCHEDULE_REPOSITORY_PROVENANCE_MISMATCH: ${scheduleId}`);
    this.name = 'ScheduleStoreError';
    this.code = 'SCHEDULE_REPOSITORY_PROVENANCE_MISMATCH';
    this.scheduleId = scheduleId;
  }
}

type CreateScheduleInput = Omit<
  RepositorySchedule,
  'schemaVersion' | 'revision' | 'scheduleId' | 'createdAt' | 'updatedAt' | 'consecutiveFailures'
>;
type ScheduleMutableUpdate = Partial<
  Omit<
    RepositorySchedule,
    'schemaVersion' | 'revision' | 'scheduleId' | 'repoId' | 'requestId' | 'createdAt' | 'updatedAt'
  >
>;

export interface ScheduleOccurrenceHandoffInput {
  title: string;
  summary: string;
  reason: string;
  creationReason: 'ambiguous_outcome' | 'missing_authorization';
  blockingDecision: string;
  recommendedDecision: string;
  recommendedPrompt: string;
  statusSummary: string;
  blockedBy?: string[];
  attemptedActions?: string[];
  evidenceRefs?: Array<{ title: string; summary?: string; detailLevel?: 'summary' | 'detail' | 'raw' }>;
}

function schedulesRoot(controllerHome: string): string {
  return join(schedulerSystemRoot(controllerHome), 'schedules');
}
function legacySchedulesRoot(controllerHome: string, repoId: string): string {
  return join(schedulerRepositoryRoot(controllerHome, repoId), 'schedules');
}
function schedulePath(controllerHome: string, _repoId: string, scheduleId: string): string {
  return join(schedulesRoot(controllerHome), 'records', `${scheduleId}.json`);
}
function legacySchedulePath(controllerHome: string, repoId: string, scheduleId: string): string {
  return join(legacySchedulesRoot(controllerHome, repoId), 'records', `${scheduleId}.json`);
}
function occurrencePath(controllerHome: string, _repoId: string, occurrenceId: string): string {
  return join(schedulesRoot(controllerHome), 'occurrences', `${occurrenceId}.json`);
}
function legacyOccurrencePath(controllerHome: string, repoId: string, occurrenceId: string): string {
  return join(legacySchedulesRoot(controllerHome, repoId), 'occurrences', `${occurrenceId}.json`);
}
function decisionPath(controllerHome: string, _repoId: string, decisionId: string): string {
  return join(schedulesRoot(controllerHome), 'decisions', `${decisionId}.json`);
}
function legacyDecisionPath(controllerHome: string, repoId: string, decisionId: string): string {
  return join(legacySchedulesRoot(controllerHome, repoId), 'decisions', `${decisionId}.json`);
}
function occurrenceIndexPath(controllerHome: string, repoId: string): string {
  const key = createHash('sha256').update(repoId).digest('hex').slice(0, 24);
  return join(schedulesRoot(controllerHome), 'indexes', 'occurrences', `${key}.json`);
}
function requestTargetKey(
  input: Pick<RepositorySchedule, 'repoId' | 'scopeRef' | 'executionPlacement' | 'action'>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          scopeRef: input.scopeRef,
          executionPlacement: input.executionPlacement,
          repoId: input.repoId,
          actionTarget: input.action.target,
          operation: input.action.operation,
        }),
      ),
    )
    .digest('hex');
}
function requestPath(controllerHome: string, targetKey: string, requestId: string): string {
  return join(
    schedulesRoot(controllerHome),
    'indexes',
    'requests',
    targetKey,
    `${createHash('sha256').update(requestId).digest('hex')}.json`,
  );
}

export const SCHEDULE_OCCURRENCE_RECENT_LIMIT = 5_000;
export const SCHEDULE_CREATED_OCCURRENCE_STALE_MS = 5 * 60 * 1_000;

function boundedSchedulePolicy(schedule: RepositorySchedule): RepositorySchedule['policy'] {
  const policy = {
    ...schedule.policy,
    backoffBaseMinutes: Math.max(1, schedule.policy.backoffBaseMinutes ?? schedule.policy.cooldownMinutes ?? 1),
    backoffMaxMinutes: Math.max(1, schedule.policy.backoffMaxMinutes ?? 24 * 60),
  };
  return policy;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  return value;
}
function scheduleSemanticKey(input: CreateScheduleInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          repoId: input.repoId,
          name: input.name,
          trigger: input.trigger,
          policy: input.policy,
          action: input.action,
          stopConditions: input.stopConditions,
        }),
      ),
    )
    .digest('hex');
}
function emptyIndex(): OccurrenceIndex {
  return { schemaVersion: 1, updatedAt: new Date().toISOString(), active: [], recent: [] };
}
function readOccurrenceIndex(controllerHome: string, repoId: string): OccurrenceIndex {
  return readScheduleJsonFile<OccurrenceIndex>(occurrenceIndexPath(controllerHome, repoId), emptyIndex());
}
function upsertOccurrenceIndexUnlocked(controllerHome: string, occurrence: ScheduleOccurrence): void {
  const index = readOccurrenceIndex(controllerHome, occurrence.repoId);
  index.active = index.active.filter((entry) => entry.occurrenceId !== occurrence.occurrenceId);
  index.recent = index.recent.filter((entry) => entry.occurrenceId !== occurrence.occurrenceId);
  if (['created', 'queued', 'running'].includes(occurrence.status)) {
    index.active.push({
      occurrenceId: occurrence.occurrenceId,
      scheduleId: occurrence.scheduleId,
      status: occurrence.status,
      updatedAt: occurrence.updatedAt,
    });
  }
  index.recent.push({
    occurrenceId: occurrence.occurrenceId,
    scheduleId: occurrence.scheduleId,
    status: occurrence.status,
    createdAt: occurrence.createdAt,
    updatedAt: occurrence.updatedAt,
  });
  index.updatedAt = new Date().toISOString();
  index.active.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  index.recent.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  index.active = index.active.slice(-SCHEDULE_OCCURRENCE_RECENT_LIMIT);
  index.recent = index.recent.slice(0, SCHEDULE_OCCURRENCE_RECENT_LIMIT);
  writeScheduleJsonAtomic(occurrenceIndexPath(controllerHome, occurrence.repoId), index);
}

export function createSchedule(controllerHome: string, input: CreateScheduleInput): RepositorySchedule {
  const requestId = input.requestId.trim();
  if (!requestId) throw new Error('SCHEDULE_REQUEST_ID_REQUIRED');
  const semanticKey = scheduleSemanticKey(input);
  const targetKey = requestTargetKey(input);
  return withScheduleGlobalLock(
    controllerHome,
    `schedule-request:${targetKey}:${createHash('sha256').update(requestId).digest('hex').slice(0, 16)}`,
    `create-schedule:${requestId}`,
    () => {
      const requestRecordPath = requestPath(controllerHome, targetKey, requestId);
      if (existsSync(requestRecordPath)) {
        const record = readScheduleJsonFile<ScheduleRequestRecord>(requestRecordPath);
        if (record.semanticKey !== semanticKey) throw new Error(`SCHEDULE_REQUEST_ID_CONFLICT: ${requestId}`);
        return getSchedule(controllerHome, input.repoId, record.scheduleId);
      }
      const timestamp = new Date().toISOString();
      const candidate: RepositorySchedule = {
        ...input,
        requestId,
        schemaVersion: 1,
        revision: 1,
        scheduleId: `SCH-${Date.now()}-${randomUUID().slice(0, 8)}`,
        createdAt: timestamp,
        updatedAt: timestamp,
        consecutiveFailures: 0,
      };
      const schedule: RepositorySchedule = { ...candidate, policy: boundedSchedulePolicy(candidate) };
      writeScheduleJsonAtomic(schedulePath(controllerHome, schedule.repoId, schedule.scheduleId), schedule);
      writeScheduleJsonAtomic(requestRecordPath, {
        schemaVersion: 1,
        requestId,
        semanticKey,
        scheduleId: schedule.scheduleId,
        repoId: schedule.repoId,
        createdAt: timestamp,
      } satisfies ScheduleRequestRecord);
      appendScheduleRuntimeEvent(controllerHome, {
        repoId: schedule.repoId,
        entityType: 'schedule',
        entityId: schedule.scheduleId,
        eventType: 'schedule_created',
        requestId,
        revision: schedule.revision,
        data: { name: schedule.name, shadowMode: schedule.policy.shadowMode },
      });
      return schedule;
    },
    10_000,
  );
}

export function getSchedule(controllerHome: string, repoId: string, scheduleId: string): RepositorySchedule {
  const canonicalPath = schedulePath(controllerHome, repoId, scheduleId);
  const legacyPath = legacySchedulePath(controllerHome, repoId, scheduleId);
  const canonicalSchedule = existsSync(canonicalPath)
    ? readScheduleJsonFile<RepositorySchedule>(canonicalPath)
    : undefined;
  const legacySchedule = existsSync(legacyPath) ? readScheduleJsonFile<RepositorySchedule>(legacyPath) : undefined;
  if (canonicalSchedule && legacySchedule && JSON.stringify(canonicalSchedule) !== JSON.stringify(legacySchedule)) {
    const canonicalRevision = Number.isFinite(canonicalSchedule.revision) ? canonicalSchedule.revision : 1;
    const legacyRevision = Number.isFinite(legacySchedule.revision) ? legacySchedule.revision : 1;
    if (canonicalRevision <= legacyRevision) throw new Error(`SCHEDULE_ID_COLLISION: ${scheduleId}`);
  }
  const schedule = canonicalSchedule ?? legacySchedule;
  if (!schedule) throw new Error(`SCHEDULE_NOT_FOUND: ${scheduleId}`);
  if (schedule.repoId !== repoId) throw new ScheduleStoreError(scheduleId);
  return {
    ...schedule,
    revision: Number.isFinite(schedule.revision) ? schedule.revision : 1,
    requestId: schedule.requestId || `legacy-schedule:${schedule.scheduleId}`,
    policy: boundedSchedulePolicy(schedule),
    consecutiveNoops: Math.max(0, schedule.consecutiveNoops ?? 0),
  };
}

function persistScheduleRevision(
  controllerHome: string,
  current: RepositorySchedule,
  candidate: RepositorySchedule,
): RepositorySchedule {
  const next: RepositorySchedule = {
    ...candidate,
    schemaVersion: current.schemaVersion,
    revision: current.revision + 1,
    scheduleId: current.scheduleId,
    repoId: current.repoId,
    requestId: current.requestId,
    createdAt: current.createdAt,
    updatedAt: new Date().toISOString(),
    policy: boundedSchedulePolicy(candidate),
  };
  writeScheduleJsonAtomic(schedulePath(controllerHome, next.repoId, next.scheduleId), next);
  appendScheduleRuntimeEvent(controllerHome, {
    repoId: next.repoId,
    entityType: 'schedule',
    entityId: next.scheduleId,
    eventType: 'schedule_updated',
    requestId: next.requestId,
    revision: next.revision,
    data: { enabled: next.enabled, pausedReason: next.pausedReason },
  });
  return next;
}

/**
 * Persist a caller-owned Schedule snapshot only when its revision is still the
 * current authority. User/configuration mutations use this path so stale
 * writers fail closed instead of overwriting a newer decision.
 */
export function saveSchedule(controllerHome: string, schedule: RepositorySchedule): RepositorySchedule {
  return withScheduleGlobalLock(
    controllerHome,
    `schedule:${schedule.scheduleId}`,
    `save-schedule:${schedule.scheduleId}`,
    () => {
      const current = getSchedule(controllerHome, schedule.repoId, schedule.scheduleId);
      if (schedule.revision !== current.revision) {
        throw new Error(
          `SCHEDULE_REVISION_CONFLICT: ${schedule.scheduleId}:expected=${schedule.revision}:actual=${current.revision}`,
        );
      }
      return persistScheduleRevision(controllerHome, current, schedule);
    },
    10_000,
  );
}

/**
 * Apply runtime-owned settlement/observation fields to the latest Schedule
 * authority while holding the Schedule lock. Identity and revision fields are
 * never writable through this path. Long-running occurrences use this instead
 * of replaying a stale whole-record snapshot after user state may have changed.
 */
export function updateSchedule(
  controllerHome: string,
  repoId: string,
  scheduleId: string,
  update: (current: RepositorySchedule) => ScheduleMutableUpdate,
): RepositorySchedule {
  return withScheduleGlobalLock(
    controllerHome,
    `schedule:${scheduleId}`,
    `update-schedule:${scheduleId}`,
    () => {
      const current = getSchedule(controllerHome, repoId, scheduleId);
      const changes = update(current);
      return persistScheduleRevision(controllerHome, current, { ...current, ...changes });
    },
    10_000,
  );
}

export function listScheduleScopeIds(controllerHome: string): string[] {
  const scopes = new Set<string>();
  const root = join(schedulesRoot(controllerHome), 'records');
  try {
    for (const name of readdirSync(root)) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(root, name), 'utf8')) as { repoId?: unknown };
        if (typeof parsed.repoId === 'string' && parsed.repoId.trim()) {
          scopes.add(parsed.repoId.trim());
        }
      } catch {
        /* ignore unreadable or malformed schedule records during scope discovery */
      }
    }
  } catch {
    /* missing storage root is empty */
  }
  return [...scopes].sort();
}

export function listSchedules(controllerHome: string, repoId: string): RepositorySchedule[] {
  const ids = new Set<string>();
  for (const root of [
    join(schedulesRoot(controllerHome), 'records'),
    join(legacySchedulesRoot(controllerHome, repoId), 'records'),
  ]) {
    try {
      for (const name of readdirSync(root)) if (name.endsWith('.json')) ids.add(name.slice(0, -'.json'.length));
    } catch {
      /* missing storage root is empty */
    }
  }
  return [...ids]
    .flatMap((scheduleId) => {
      try {
        const schedule = getSchedule(controllerHome, repoId, scheduleId);
        return schedule.repoId === repoId ? [schedule] : [];
      } catch (error) {
        if (error instanceof ScheduleStoreError && error.code === 'SCHEDULE_REPOSITORY_PROVENANCE_MISMATCH') return [];
        throw error;
      }
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function deleteSchedule(controllerHome: string, repoId: string, scheduleId: string): RepositorySchedule {
  return withScheduleGlobalLock(
    controllerHome,
    `schedule:${scheduleId}`,
    `delete-schedule:${scheduleId}`,
    () => {
      const current = getSchedule(controllerHome, repoId, scheduleId);
      if (current.enabled) throw new Error(`SCHEDULE_DELETE_REQUIRES_PAUSED: ${scheduleId}`);
      if (listActiveOccurrences(controllerHome, repoId, scheduleId).length > 0) {
        throw new Error(`SCHEDULE_DELETE_ACTIVE_OCCURRENCE: ${scheduleId}`);
      }
      rmSync(schedulePath(controllerHome, repoId, scheduleId), { force: true });
      const requestRecordPath = requestPath(controllerHome, requestTargetKey(current), current.requestId);
      if (existsSync(requestRecordPath)) {
        const record = readScheduleJsonFile<ScheduleRequestRecord>(requestRecordPath);
        if (record.scheduleId === scheduleId) rmSync(requestRecordPath, { force: true });
      }
      appendScheduleRuntimeEvent(controllerHome, {
        repoId,
        entityType: 'schedule',
        entityId: scheduleId,
        eventType: 'schedule_deleted',
        requestId: current.requestId,
        revision: current.revision + 1,
        data: { name: current.name },
      });
      return current;
    },
    10_000,
  );
}

export function saveOccurrence(controllerHome: string, occurrence: ScheduleOccurrence): ScheduleOccurrence {
  const next = withScheduleGlobalLock(
    controllerHome,
    `schedule:${occurrence.scheduleId}`,
    `save-occurrence:${occurrence.occurrenceId}`,
    () => {
      const existingPath = occurrencePath(controllerHome, occurrence.repoId, occurrence.occurrenceId);
      const previous = existsSync(existingPath) ? readScheduleJsonFile<ScheduleOccurrence>(existingPath) : undefined;
      const expectedRevision = previous?.revision ?? 0;
      if (occurrence.revision !== expectedRevision) {
        throw new Error(
          `SCHEDULE_OCCURRENCE_REVISION_CONFLICT: ${occurrence.occurrenceId}:expected=${occurrence.revision}:actual=${expectedRevision}`,
        );
      }
      const saved = { ...occurrence, revision: expectedRevision + 1, updatedAt: new Date().toISOString() };
      writeScheduleJsonAtomic(existingPath, saved);
      upsertOccurrenceIndexUnlocked(controllerHome, saved);
      const schedule = getSchedule(controllerHome, saved.repoId, saved.scheduleId);
      appendScheduleRuntimeEvent(controllerHome, {
        repoId: saved.repoId,
        entityType: 'occurrence',
        entityId: saved.occurrenceId,
        eventType: `occurrence_${saved.status}`,
        requestId: `${schedule.requestId}:${saved.windowKey}`,
        revision: saved.revision,
        correlationId: saved.scheduleId,
        data: { decision: saved.decision, jobId: saved.jobId, reason: saved.reason },
      });
      return saved;
    },
    10_000,
  );
  return next;
}

export function getOccurrence(
  controllerHome: string,
  repoId: string,
  occurrenceId: string,
): ScheduleOccurrence | undefined {
  const canonicalPath = occurrencePath(controllerHome, repoId, occurrenceId);
  if (existsSync(canonicalPath)) {
    const occurrence = readScheduleJsonFile<ScheduleOccurrence>(canonicalPath);
    return occurrence.repoId === repoId ? occurrence : undefined;
  }
  const legacyPath = legacyOccurrencePath(controllerHome, repoId, occurrenceId);
  return existsSync(legacyPath) ? readScheduleJsonFile<ScheduleOccurrence>(legacyPath) : undefined;
}

export function recordScheduleOccurrenceHandoff(
  controllerHome: string,
  schedule: RepositorySchedule,
  occurrence: ScheduleOccurrence,
  input: ScheduleOccurrenceHandoffInput,
): ScheduleOccurrence {
  if (occurrence.handoffId) return occurrence;
  const handoffId = `schedule-${occurrence.occurrenceId}`;
  const evidenceRefs: NonNullable<ScheduleOccurrenceHandoffInput['evidenceRefs']> = [
    {
      title: `Occurrence ${occurrence.occurrenceId}`,
      summary: occurrence.reason ?? input.reason,
      detailLevel: 'summary' as const,
    },
  ];
  for (const ref of input.evidenceRefs ?? []) {
    evidenceRefs.push(ref);
    if (evidenceRefs.length >= 20) break;
  }
  const normalizedHandoffId = sanitizeScheduleFileComponent(handoffId);
  const existing = listUserRequests(controllerHome, 'all').find(
    (request) =>
      request.targetScope?.repoId === occurrence.repoId &&
      (request.requestId === normalizedHandoffId || request.presentation?.legacyHandoffId === normalizedHandoffId),
  );
  const actionRequired =
    input.creationReason === 'missing_authorization' ? ('grant_permission' as const) : ('product_decision' as const);
  const request =
    existing ??
    recordUserRequest(controllerHome, {
      requestId: normalizedHandoffId,
      kind: actionRequired === 'product_decision' ? 'user_decision_request' : 'user_action_request',
      rootCauseKey: ['user-request', occurrence.repoId, 'repo', input.creationReason, input.reason].join(':'),
      title: input.title,
      summary: input.summary,
      actionRequired,
      targetScope: {
        scopeKind: 'repository',
        scopeId: occurrence.repoId,
        repoId: occurrence.repoId,
      },
      presentation: {
        legacyHandoffId: normalizedHandoffId,
        severity: 'blocked',
        creationReason: input.creationReason,
        reason: input.reason,
        currentState: {
          repoId: occurrence.repoId,
          taskId: schedule.scheduleId,
          statusSummary: input.statusSummary,
          blockedBy: input.blockedBy,
        },
        attemptedActions: [
          `schedule:${schedule.scheduleId}`,
          `occurrence:${occurrence.occurrenceId}`,
          ...(input.attemptedActions ?? []),
        ].slice(0, 20),
        evidenceRefs,
        blockingDecision: input.blockingDecision,
        recommendedDecision: input.recommendedDecision,
        recommendedPrompt: input.recommendedPrompt,
        recommendedContinuationPrompt: input.recommendedPrompt,
        suggestedNextActions: [
          {
            label: 'Review handoff',
            tool: 'rh_inbox',
            operation: 'get',
            payload: { handoff_id: normalizedHandoffId },
            risk: 'readonly',
            confidence: 'high',
            reason: 'Review the bounded occurrence handoff before resuming automatic maintenance.',
          },
        ],
      },
    });
  const persistedHandoffId = request.presentation?.legacyHandoffId?.trim() || request.requestId;
  return saveOccurrence(controllerHome, { ...occurrence, handoffId: persistedHandoffId });
}

export function listActiveOccurrences(
  controllerHome: string,
  repoId: string,
  scheduleId?: string,
): ScheduleOccurrence[] {
  const index = readOccurrenceIndex(controllerHome, repoId);
  return index.active
    .filter((entry) => !scheduleId || entry.scheduleId === scheduleId)
    .flatMap((entry) => {
      const occurrence = getOccurrence(controllerHome, repoId, entry.occurrenceId);
      return occurrence ? [occurrence] : [];
    });
}

/**
 * A created occurrence must be settled by the same evaluateSchedule call that
 * creates it. If the process dies or an early Controller/Supervisor exception
 * escapes before that settlement, leaving it active permanently blocks the
 * schedule's maxActiveOccurrences admission. Reclaim only old `created`
 * records; queued/running work remains owned by the normal worker recovery
 * path.
 */
export function reclaimStaleCreatedOccurrences(
  controllerHome: string,
  repoId: string,
  scheduleId: string,
  nowMs = Date.now(),
  staleAfterMs = SCHEDULE_CREATED_OCCURRENCE_STALE_MS,
): ScheduleOccurrence[] {
  const threshold = Math.max(1_000, staleAfterMs);
  return listActiveOccurrences(controllerHome, repoId, scheduleId)
    .filter((occurrence) => occurrence.status === 'created')
    .filter((occurrence) => {
      const createdAt = Date.parse(occurrence.createdAt);
      return Number.isFinite(createdAt) && nowMs - createdAt >= threshold;
    })
    .map((occurrence) =>
      saveOccurrence(controllerHome, {
        ...occurrence,
        status: 'skipped',
        decision: 'operation_blocked',
        reason: `Orphaned created occurrence reclaimed after ${threshold}ms without Scheduler settlement.`,
      }),
    );
}

export function listOccurrences(
  controllerHome: string,
  repoId: string,
  scheduleId?: string,
  limit = 100,
): ScheduleOccurrence[] {
  const bounded = Math.max(1, Math.min(limit, 1000));
  const index = readOccurrenceIndex(controllerHome, repoId);
  const indexed = index.recent
    .filter((entry) => !scheduleId || entry.scheduleId === scheduleId)
    .slice(0, bounded)
    .flatMap((entry) => {
      const occurrence = getOccurrence(controllerHome, repoId, entry.occurrenceId);
      return occurrence ? [occurrence] : [];
    });
  if (indexed.length > 0) return indexed;

  const roots = [
    join(schedulesRoot(controllerHome), 'occurrences'),
    join(legacySchedulesRoot(controllerHome, repoId), 'occurrences'),
  ];
  try {
    const legacy = roots
      .flatMap((root) => {
        try {
          return readdirSync(root)
            .filter((name) => name.endsWith('.json'))
            .map((name) => readScheduleJsonFile<ScheduleOccurrence>(join(root, name)));
        } catch {
          return [];
        }
      })
      .filter((entry) => !scheduleId || entry.scheduleId === scheduleId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, bounded);
    if (legacy.length > 0) {
      withScheduleGlobalLock(
        controllerHome,
        `schedule-index:${repoId}`,
        `schedule-index-backfill:${repoId}`,
        () => {
          for (const occurrence of legacy) upsertOccurrenceIndexUnlocked(controllerHome, occurrence);
        },
        10_000,
      );
    }
    return legacy;
  } catch {
    return [];
  }
}

export function cleanupScheduleOccurrenceHistory(
  controllerHome: string,
  repoId: string,
  input: { maxEntries?: number; maxRemovals?: number } = {},
): ScheduleHistoryCleanupResult {
  return cleanupScheduleOccurrenceHistoryImpl(controllerHome, repoId, input, { readOccurrenceIndex, getOccurrence });
}

export function saveScheduleDecision(controllerHome: string, decision: ScheduleDecision): ScheduleDecision {
  return withScheduleGlobalLock(
    controllerHome,
    `schedule:${decision.scheduleId}`,
    `save-schedule-decision:${decision.decisionId}`,
    () => {
      const path = decisionPath(controllerHome, decision.repoId, decision.decisionId);
      if (existsSync(path)) return readScheduleJsonFile<ScheduleDecision>(path);
      writeScheduleJsonAtomic(path, decision);
      appendScheduleRuntimeEvent(controllerHome, {
        repoId: decision.repoId,
        entityType: 'schedule-decision',
        entityId: decision.decisionId,
        eventType: `schedule_decision_${decision.decision}`,
        requestId: decision.requestId,
        revision: decision.revision,
        correlationId: decision.occurrenceId,
        data: { scheduleId: decision.scheduleId, reason: decision.reason, evidence: decision.evidence },
      });
      return decision;
    },
    10_000,
  );
}

export function getScheduleDecision(
  controllerHome: string,
  repoId: string,
  decisionId: string,
): ScheduleDecision | undefined {
  const canonicalPath = decisionPath(controllerHome, repoId, decisionId);
  if (existsSync(canonicalPath)) {
    const decision = readScheduleJsonFile<ScheduleDecision>(canonicalPath);
    return decision.repoId === repoId ? decision : undefined;
  }
  const legacyPath = legacyDecisionPath(controllerHome, repoId, decisionId);
  return existsSync(legacyPath) ? readScheduleJsonFile<ScheduleDecision>(legacyPath) : undefined;
}

export function buildScheduleDedupeReport(controllerHome: string, repoId: string): ScheduleDedupeReport {
  return buildScheduleDedupeReportImpl(controllerHome, repoId, listSchedules);
}

export function applyScheduleDedupe(
  controllerHome: string,
  repoId: string,
  input: { dryRun?: unknown; confirmAuthorization?: unknown } = {},
): ScheduleDedupeApplyResult {
  return applyScheduleDedupeImpl(controllerHome, repoId, input, { listSchedules, getSchedule, saveSchedule });
}

export function getScheduleDefinition(controllerHome: string, repoId: string, scheduleId: string): ScheduleDefinition {
  const schedule = getSchedule(controllerHome, repoId, scheduleId);
  return extractScheduleDefinition(schedule);
}

export function getScheduleRuntimeState(
  controllerHome: string,
  repoId: string,
  scheduleId: string,
): ScheduleRuntimeState {
  const schedule = getSchedule(controllerHome, repoId, scheduleId);
  return extractScheduleRuntimeState(schedule);
}
