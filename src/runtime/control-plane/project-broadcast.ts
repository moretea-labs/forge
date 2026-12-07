import { createHash } from 'node:crypto';
import {
  listControlPlaneRecords,
  readControlPlaneRecord,
  readControlPlaneRecordWithinTransaction,
  withControlPlaneTransaction,
  writeControlPlaneRecordWithinTransaction,
  type ControlPlaneRecord,
} from './persistence/sqlite-store';

export const PROJECT_BROADCAST_SCHEMA_VERSION = 1 as const;
export const PROJECT_BROADCAST_NAMESPACE = 'project_broadcast' as const;
export const PROJECT_BROADCAST_CONSUMER_NAMESPACE = 'project_broadcast_consumer' as const;

export type ProjectBroadcastType =
  | 'fact'
  | 'recommendation'
  | 'decision'
  | 'priority'
  | 'constraint'
  | 'blocker'
  | 'delivery'
  | 'invalidation';

export type ProjectBroadcastEpistemicKind = 'fact' | 'recommendation' | 'user_authorized_decision';
export type ProjectBroadcastSeverity = 'info' | 'important' | 'urgent' | 'critical';
export type ProjectBroadcastStatus = 'active' | 'superseded' | 'expired';
export type ProjectBroadcastConsumptionAction = 'deliver' | 'ack' | 'apply' | 'defer';
export type ProjectBroadcastConsumptionState = 'delivered' | 'acked' | 'applied' | 'deferred';

export interface ProjectBroadcastAuthor {
  kind: 'agent' | 'controller' | 'user' | 'system';
  id: string;
}

export interface ProjectBroadcastProvenance {
  source: string;
  runId?: string;
  requirementId?: string;
  issueUrl?: string;
}

export interface ProjectBroadcastEvidenceRef {
  kind: string;
  ref: string;
  title?: string;
}

export interface ProjectBroadcastAudience {
  kind: 'all_project_agents' | 'agent' | 'role' | 'autopilot';
  ids?: string[];
}

export interface ProjectBroadcastEnvelopeV1 {
  schemaVersion: typeof PROJECT_BROADCAST_SCHEMA_VERSION;
  broadcastId: string;
  projectId: string;
  idempotencyKey: string;
  contentFingerprint: string;
  type: ProjectBroadcastType;
  epistemicKind: ProjectBroadcastEpistemicKind;
  severity: ProjectBroadcastSeverity;
  title: string;
  summary: string;
  author: ProjectBroadcastAuthor;
  provenance: ProjectBroadcastProvenance;
  observedAt: string;
  evidenceRefs: ProjectBroadcastEvidenceRef[];
  audience: ProjectBroadcastAudience;
  supersedes: string[];
  supersededBy?: string;
  expiresAt?: string;
  status: ProjectBroadcastStatus;
  /** Broadcasts are synchronized context only; never execution/approval authority. */
  grantsExecutionPermission: false;
}

export interface PublishProjectBroadcastInput {
  projectId: string;
  broadcastId?: string;
  idempotencyKey: string;
  type: ProjectBroadcastType;
  epistemicKind: ProjectBroadcastEpistemicKind;
  severity?: ProjectBroadcastSeverity;
  title: string;
  summary: string;
  author: ProjectBroadcastAuthor;
  provenance: ProjectBroadcastProvenance;
  observedAt?: string;
  evidenceRefs?: ProjectBroadcastEvidenceRef[];
  audience?: ProjectBroadcastAudience;
  supersedes?: string[];
  expiresAt?: string;
  expectedRevision?: number | null;
}

export interface PublishProjectBroadcastResult {
  kind: 'published' | 'duplicate';
  record: ControlPlaneRecord<ProjectBroadcastEnvelopeV1>;
  supersededIds: string[];
}

export interface ProjectBroadcastConsumerEntry {
  state: ProjectBroadcastConsumptionState;
  updatedAt: string;
  note?: string;
}

export interface ProjectBroadcastConsumerCursorV1 {
  schemaVersion: typeof PROJECT_BROADCAST_SCHEMA_VERSION;
  projectId: string;
  consumerId: string;
  cursorObservedAt?: string;
  lastBroadcastId?: string;
  states: Record<string, ProjectBroadcastConsumerEntry>;
  updatedAt: string;
}

export interface QueryProjectBroadcastsInput {
  projectId: string;
  consumerId?: string;
  audienceKind?: ProjectBroadcastAudience['kind'];
  audienceId?: string;
  sinceCursorObservedAt?: string;
  includeExpired?: boolean;
  includeSuperseded?: boolean;
  nowIso?: string;
  limit?: number;
  maxBytes?: number;
}

export interface QueryProjectBroadcastsResult {
  projectId: string;
  items: Array<
    ControlPlaneRecord<ProjectBroadcastEnvelopeV1> & {
      consumerState?: ProjectBroadcastConsumerEntry;
    }
  >;
  truncatedByBudget: boolean;
  totalCandidateCount: number;
  consumerCursor?: ProjectBroadcastConsumerCursorV1;
}

const MAX_TITLE_CHARS = 200;
const MAX_SUMMARY_CHARS = 1_000;
const DEFAULT_QUERY_LIMIT = 20;
const DEFAULT_MAX_BYTES = 16_384;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function boundText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}...`;
}

function requireNonEmpty(value: string | undefined, code: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(code);
  return trimmed;
}

function broadcastStorageKey(projectId: string, idempotencyKey: string): string {
  return 'bcast_' + sha256(`${projectId}|${idempotencyKey}`).slice(0, 32);
}

function consumerStorageKey(projectId: string, consumerId: string): string {
  return 'bcast_consumer_' + sha256(`${projectId}|${consumerId}`).slice(0, 32);
}

function computeContentFingerprint(input: {
  projectId: string;
  type: ProjectBroadcastType;
  epistemicKind: ProjectBroadcastEpistemicKind;
  title: string;
  summary: string;
  observedAt: string;
}): string {
  return sha256(
    JSON.stringify([
      input.projectId,
      input.type,
      input.epistemicKind,
      input.title,
      input.summary,
      input.observedAt,
    ]),
  );
}

function isBroadcastExpired(envelope: ProjectBroadcastEnvelopeV1, nowMs: number): boolean {
  if (envelope.status === 'expired') return true;
  if (!envelope.expiresAt) return false;
  const expiresMs = Date.parse(envelope.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function matchesAudience(
  envelope: ProjectBroadcastEnvelopeV1,
  audienceKind?: ProjectBroadcastAudience['kind'],
  audienceId?: string,
): boolean {
  if (!audienceKind) return true;
  if (envelope.audience.kind === 'all_project_agents') return true;
  if (envelope.audience.kind !== audienceKind) return false;
  if (audienceId && envelope.audience.ids && envelope.audience.ids.length > 0) {
    return envelope.audience.ids.includes(audienceId);
  }
  return true;
}

export function publishProjectBroadcast(
  controllerHome: string,
  input: PublishProjectBroadcastInput,
): PublishProjectBroadcastResult {
  const projectId = requireNonEmpty(input.projectId, 'PROJECT_BROADCAST_PROJECT_ID_REQUIRED');
  const idempotencyKey = requireNonEmpty(input.idempotencyKey, 'PROJECT_BROADCAST_IDEMPOTENCY_KEY_REQUIRED');
  const title = boundText(requireNonEmpty(input.title, 'PROJECT_BROADCAST_TITLE_REQUIRED'), MAX_TITLE_CHARS);
  const summary = boundText(requireNonEmpty(input.summary, 'PROJECT_BROADCAST_SUMMARY_REQUIRED'), MAX_SUMMARY_CHARS);
  const observedAt = input.observedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(observedAt))) {
    throw new Error('PROJECT_BROADCAST_OBSERVED_AT_INVALID');
  }
  if (input.expiresAt !== undefined && !Number.isFinite(Date.parse(input.expiresAt))) {
    throw new Error('PROJECT_BROADCAST_EXPIRES_AT_INVALID');
  }

  const key = broadcastStorageKey(projectId, idempotencyKey);
  const broadcastId = input.broadcastId?.trim() || key;
  const contentFingerprint = computeContentFingerprint({
    projectId,
    type: input.type,
    epistemicKind: input.epistemicKind,
    title,
    summary,
    observedAt,
  });

  return withControlPlaneTransaction(controllerHome, (database) => {
    const existing = readControlPlaneRecordWithinTransaction<ProjectBroadcastEnvelopeV1>(
      database,
      PROJECT_BROADCAST_NAMESPACE,
      projectId,
      key,
    );
    if (existing) {
      if (existing.value.contentFingerprint !== contentFingerprint) {
        throw new Error('PROJECT_BROADCAST_IDEMPOTENCY_CONFLICT');
      }
      return { kind: 'duplicate', record: existing, supersededIds: [] };
    }

    const supersedes = [...new Set((input.supersedes ?? []).map((id) => id.trim()).filter(Boolean))];
    const supersededIds: string[] = [];
    for (const targetKey of supersedes) {
      const target = readControlPlaneRecordWithinTransaction<ProjectBroadcastEnvelopeV1>(
        database,
        PROJECT_BROADCAST_NAMESPACE,
        projectId,
        targetKey,
      );
      if (!target || target.value.status === 'superseded') continue;
      writeControlPlaneRecordWithinTransaction(database, {
        namespace: PROJECT_BROADCAST_NAMESPACE,
        scope: projectId,
        key: target.key,
        schemaVersion: PROJECT_BROADCAST_SCHEMA_VERSION,
        value: {
          ...target.value,
          status: 'superseded',
          supersededBy: broadcastId,
        },
        action: 'project_broadcast_superseded',
        expectedRevision: target.revision,
      });
      supersededIds.push(target.value.broadcastId);
    }

    const value: ProjectBroadcastEnvelopeV1 = {
      schemaVersion: PROJECT_BROADCAST_SCHEMA_VERSION,
      broadcastId,
      projectId,
      idempotencyKey,
      contentFingerprint,
      type: input.type,
      epistemicKind: input.epistemicKind,
      severity: input.severity ?? 'info',
      title,
      summary,
      author: { ...input.author },
      provenance: { ...input.provenance },
      observedAt,
      evidenceRefs: (input.evidenceRefs ?? []).slice(0, 16).map((ref) => ({ ...ref })),
      audience: input.audience ? { ...input.audience } : { kind: 'all_project_agents' },
      supersedes,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      status: 'active',
      grantsExecutionPermission: false,
    };

    const record = writeControlPlaneRecordWithinTransaction(database, {
      namespace: PROJECT_BROADCAST_NAMESPACE,
      scope: projectId,
      key,
      schemaVersion: PROJECT_BROADCAST_SCHEMA_VERSION,
      value,
      action: 'project_broadcast_published',
      expectedRevision: input.expectedRevision ?? null,
    });

    return { kind: 'published', record, supersededIds };
  });
}

export function supersedeProjectBroadcast(
  controllerHome: string,
  input: {
    projectId: string;
    broadcastKey: string;
    supersededById: string;
    expectedRevision?: number;
  },
): ControlPlaneRecord<ProjectBroadcastEnvelopeV1> {
  const projectId = requireNonEmpty(input.projectId, 'PROJECT_BROADCAST_PROJECT_ID_REQUIRED');
  const broadcastKey = requireNonEmpty(input.broadcastKey, 'PROJECT_BROADCAST_ID_REQUIRED');
  const supersededById = requireNonEmpty(input.supersededById, 'PROJECT_BROADCAST_SUPERSEDED_BY_REQUIRED');

  return withControlPlaneTransaction(controllerHome, (database) => {
    const existing = readControlPlaneRecordWithinTransaction<ProjectBroadcastEnvelopeV1>(
      database,
      PROJECT_BROADCAST_NAMESPACE,
      projectId,
      broadcastKey,
    );
    if (!existing) throw new Error('PROJECT_BROADCAST_NOT_FOUND');
    if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
      throw new Error('PROJECT_BROADCAST_REVISION_CONFLICT');
    }
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: PROJECT_BROADCAST_NAMESPACE,
      scope: projectId,
      key: existing.key,
      schemaVersion: PROJECT_BROADCAST_SCHEMA_VERSION,
      value: {
        ...existing.value,
        status: 'superseded',
        supersededBy: supersededById,
      },
      action: 'project_broadcast_superseded',
      expectedRevision: existing.revision,
    });
  });
}

function stateForConsumptionAction(action: ProjectBroadcastConsumptionAction): ProjectBroadcastConsumptionState {
  if (action === 'deliver') return 'delivered';
  if (action === 'ack') return 'acked';
  if (action === 'apply') return 'applied';
  return 'deferred';
}

export function recordProjectBroadcastConsumption(
  controllerHome: string,
  input: {
    projectId: string;
    consumerId: string;
    broadcastKey: string;
    action: ProjectBroadcastConsumptionAction;
    note?: string;
    nowIso?: string;
  },
): ControlPlaneRecord<ProjectBroadcastConsumerCursorV1> {
  const projectId = requireNonEmpty(input.projectId, 'PROJECT_BROADCAST_PROJECT_ID_REQUIRED');
  const consumerId = requireNonEmpty(input.consumerId, 'PROJECT_BROADCAST_CONSUMER_ID_REQUIRED');
  const broadcastKey = requireNonEmpty(input.broadcastKey, 'PROJECT_BROADCAST_ID_REQUIRED');
  const nowIso = input.nowIso ?? new Date().toISOString();
  const key = consumerStorageKey(projectId, consumerId);

  return withControlPlaneTransaction(controllerHome, (database) => {
    const broadcast = readControlPlaneRecordWithinTransaction<ProjectBroadcastEnvelopeV1>(
      database,
      PROJECT_BROADCAST_NAMESPACE,
      projectId,
      broadcastKey,
    );
    if (!broadcast) throw new Error('PROJECT_BROADCAST_NOT_FOUND');

    const existing = readControlPlaneRecordWithinTransaction<ProjectBroadcastConsumerCursorV1>(
      database,
      PROJECT_BROADCAST_CONSUMER_NAMESPACE,
      projectId,
      key,
    );
    const prevStates = existing?.value.states ?? {};
    const nextCursorObservedAt =
      !existing?.value.cursorObservedAt || broadcast.value.observedAt > existing.value.cursorObservedAt
        ? broadcast.value.observedAt
        : existing.value.cursorObservedAt;

    const nextValue: ProjectBroadcastConsumerCursorV1 = {
      schemaVersion: PROJECT_BROADCAST_SCHEMA_VERSION,
      projectId,
      consumerId,
      cursorObservedAt: nextCursorObservedAt,
      lastBroadcastId: broadcast.value.broadcastId,
      states: {
        ...prevStates,
        [broadcast.value.broadcastId]: {
          state: stateForConsumptionAction(input.action),
          updatedAt: nowIso,
          ...(input.note ? { note: boundText(input.note, 300) } : {}),
        },
      },
      updatedAt: nowIso,
    };

    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: PROJECT_BROADCAST_CONSUMER_NAMESPACE,
      scope: projectId,
      key,
      schemaVersion: PROJECT_BROADCAST_SCHEMA_VERSION,
      value: nextValue,
      action: `project_broadcast_${input.action}`,
      expectedRevision: existing?.revision ?? null,
    });
  });
}

export function queryProjectBroadcasts(
  controllerHome: string,
  input: QueryProjectBroadcastsInput,
): QueryProjectBroadcastsResult {
  const projectId = requireNonEmpty(input.projectId, 'PROJECT_BROADCAST_PROJECT_ID_REQUIRED');
  const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? DEFAULT_QUERY_LIMIT)));
  const maxBytes = Math.max(512, Math.min(262_144, Math.floor(input.maxBytes ?? DEFAULT_MAX_BYTES)));

  const consumerCursor = input.consumerId
    ? readControlPlaneRecord<ProjectBroadcastConsumerCursorV1>(
        controllerHome,
        PROJECT_BROADCAST_CONSUMER_NAMESPACE,
        projectId,
        consumerStorageKey(projectId, input.consumerId),
      )?.value
    : undefined;

  const sinceCursor = input.sinceCursorObservedAt;

  const records = listControlPlaneRecords<ProjectBroadcastEnvelopeV1>(controllerHome, {
    namespace: PROJECT_BROADCAST_NAMESPACE,
    scope: projectId,
    limit: 500,
  })
    .filter((record) => {
      const env = record.value;
      if (!input.includeSuperseded && env.status === 'superseded') return false;
      if (!input.includeExpired && isBroadcastExpired(env, nowMs)) return false;
      if (sinceCursor && env.observedAt <= sinceCursor) return false;
      if (!matchesAudience(env, input.audienceKind, input.audienceId)) return false;
      return true;
    })
    .sort((left, right) => right.value.observedAt.localeCompare(left.value.observedAt));

  const items: QueryProjectBroadcastsResult['items'] = [];
  let accumulatedBytes = 0;
  let truncatedByBudget = false;

  for (const record of records) {
    if (items.length >= limit) {
      truncatedByBudget = true;
      break;
    }
    const consumerState = consumerCursor?.states[record.value.broadcastId];
    const projected = { ...record, ...(consumerState ? { consumerState } : {}) };
    const entryBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');
    if (items.length > 0 && accumulatedBytes + entryBytes > maxBytes) {
      truncatedByBudget = true;
      break;
    }
    accumulatedBytes += entryBytes;
    items.push(projected);
  }

  return {
    projectId,
    items,
    truncatedByBudget,
    totalCandidateCount: records.length,
    ...(consumerCursor ? { consumerCursor } : {}),
  };
}
