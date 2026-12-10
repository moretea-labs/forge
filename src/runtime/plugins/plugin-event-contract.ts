import { createHash } from 'node:crypto';
import type { EventEnvelopeV1, EventSourceAdapter } from '../../../packages/kernel/events';
import {
  readControlPlaneRecord,
  withControlPlaneTransaction,
  readControlPlaneRecordWithinTransaction,
  writeControlPlaneRecordWithinTransaction,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';
import type { EventRuleEvaluationContext } from '../../../packages/kernel/events';
import type { RepositoryRecord } from '../../core/repository/types';
import { recordEventIngress, type EventIngressReceiptV1 } from '../events/event-ingress-receipt';
import {
  processEventIngressWithRules,
  type ProcessEventIngressResult,
} from '../events/event-ingress-pipeline';
import type { EventWorkflowRuntimeDependencies } from '../events/event-workflow-runtime';

export const PLUGIN_EVENT_CHECKPOINT_SCHEMA_VERSION = 1 as const;
export const PLUGIN_EVENT_CHECKPOINT_NAMESPACE = 'plugin_event_checkpoint' as const;
const SCOPE = 'global';

const DEFAULT_EVENT_FAILURE_BACKOFF_BASE_MS = 5_000;
const DEFAULT_EVENT_FAILURE_BACKOFF_MAX_MS = 300_000;

export interface PluginEventCheckpointV1 {
  schemaVersion: typeof PLUGIN_EVENT_CHECKPOINT_SCHEMA_VERSION;
  checkpointKey: string;
  source: string;
  scopeKey: string;
  cursor?: string;
  lastEventId?: string;
  lastObservedAt: string;
  unchangedPollCount: number;
  consecutiveFailureCount?: number;
  lastError?: string;
  lastFailedAt?: string;
  nextRetryAt?: string;
}

export interface IngestPluginEventObservationInput<TObservation> {
  controllerHome: string;
  adapter: EventSourceAdapter<TObservation>;
  observation: TObservation;
  receivedAt: string;
  scopeKey: string;
  cursor?: string;
  requiredScopes?: readonly string[];
  allowedScopes?: readonly string[];
  filterEventTypes?: readonly string[];
}

export interface IngestPluginEventObservationResult {
  ingested: Array<ControlPlaneRecord<EventIngressReceiptV1>>;
  duplicates: Array<ControlPlaneRecord<EventIngressReceiptV1>>;
  filteredCount: number;
  skippedUnchanged: boolean;
  requiresModelWakeup: boolean;
  checkpoint: ControlPlaneRecord<PluginEventCheckpointV1>;
}

function checkpointStorageKey(source: string, scopeKey: string): string {
  return 'plugin_evt_ckpt_' + createHash('sha256').update(`${source}|${scopeKey}`).digest('hex');
}

export function readPluginEventCheckpoint(
  controllerHome: string,
  source: string,
  scopeKey: string,
): ControlPlaneRecord<PluginEventCheckpointV1> | undefined {
  const key = checkpointStorageKey(source, scopeKey);
  const record = readControlPlaneRecord<PluginEventCheckpointV1>(
    controllerHome,
    PLUGIN_EVENT_CHECKPOINT_NAMESPACE,
    SCOPE,
    key,
  );
  return record ?? undefined;
}

export function writePluginEventCheckpoint(input: {
  controllerHome: string;
  source: string;
  scopeKey: string;
  observedAt: string;
  cursor?: string;
  lastEventId?: string;
  unchanged: boolean;
}): ControlPlaneRecord<PluginEventCheckpointV1> {
  const key = checkpointStorageKey(input.source, input.scopeKey);
  return withControlPlaneTransaction(input.controllerHome, (database) => {
    const existing = readControlPlaneRecordWithinTransaction<PluginEventCheckpointV1>(
      database,
      PLUGIN_EVENT_CHECKPOINT_NAMESPACE,
      SCOPE,
      key,
    );
    const prev = existing?.value;
    const nextValue: PluginEventCheckpointV1 = {
      schemaVersion: PLUGIN_EVENT_CHECKPOINT_SCHEMA_VERSION,
      checkpointKey: key,
      source: input.source,
      scopeKey: input.scopeKey,
      ...(input.cursor !== undefined
        ? { cursor: input.cursor }
        : prev?.cursor !== undefined
          ? { cursor: prev.cursor }
          : {}),
      ...(input.lastEventId !== undefined
        ? { lastEventId: input.lastEventId }
        : prev?.lastEventId !== undefined
          ? { lastEventId: prev.lastEventId }
          : {}),
      lastObservedAt: input.observedAt,
      unchangedPollCount: input.unchanged ? (prev?.unchangedPollCount ?? 0) + 1 : 0,
      consecutiveFailureCount: 0,
    };
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: PLUGIN_EVENT_CHECKPOINT_NAMESPACE,
      scope: SCOPE,
      key,
      schemaVersion: PLUGIN_EVENT_CHECKPOINT_SCHEMA_VERSION,
      value: nextValue,
      action: input.unchanged ? 'plugin_event_poll_unchanged' : 'plugin_event_checkpoint_advanced',
      expectedRevision: existing?.revision ?? null,
    });
  });
}


export function recordPluginEventPollFailure(input: {
  controllerHome: string;
  source: string;
  scopeKey: string;
  failedAt: string;
  error: string;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}): ControlPlaneRecord<PluginEventCheckpointV1> {
  const key = checkpointStorageKey(input.source, input.scopeKey);
  const failedAtMs = Date.parse(input.failedAt);
  const effectiveFailedAtMs = Number.isFinite(failedAtMs) ? failedAtMs : Date.now();
  const baseBackoffMs = Math.max(100, input.baseBackoffMs ?? DEFAULT_EVENT_FAILURE_BACKOFF_BASE_MS);
  const maxBackoffMs = Math.max(baseBackoffMs, input.maxBackoffMs ?? DEFAULT_EVENT_FAILURE_BACKOFF_MAX_MS);

  return withControlPlaneTransaction(input.controllerHome, (database) => {
    const existing = readControlPlaneRecordWithinTransaction<PluginEventCheckpointV1>(
      database,
      PLUGIN_EVENT_CHECKPOINT_NAMESPACE,
      SCOPE,
      key,
    );
    const prev = existing?.value;
    const nextFailures = (prev?.consecutiveFailureCount ?? 0) + 1;
    const backoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.max(0, nextFailures - 1));
    const nextValue: PluginEventCheckpointV1 = {
      schemaVersion: PLUGIN_EVENT_CHECKPOINT_SCHEMA_VERSION,
      checkpointKey: key,
      source: input.source,
      scopeKey: input.scopeKey,
      ...(prev?.cursor !== undefined ? { cursor: prev.cursor } : {}),
      ...(prev?.lastEventId !== undefined ? { lastEventId: prev.lastEventId } : {}),
      lastObservedAt: prev?.lastObservedAt ?? input.failedAt,
      unchangedPollCount: prev?.unchangedPollCount ?? 0,
      consecutiveFailureCount: nextFailures,
      lastError: input.error.slice(0, 500),
      lastFailedAt: input.failedAt,
      nextRetryAt: new Date(effectiveFailedAtMs + backoffMs).toISOString(),
    };
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: PLUGIN_EVENT_CHECKPOINT_NAMESPACE,
      scope: SCOPE,
      key,
      schemaVersion: PLUGIN_EVENT_CHECKPOINT_SCHEMA_VERSION,
      value: nextValue,
      action: 'plugin_event_poll_failed',
      expectedRevision: existing?.revision ?? null,
    });
  });
}

function enforceRequiredScopes(requiredScopes: readonly string[] = [], allowedScopes?: readonly string[]): void {
  if (requiredScopes.length === 0) return;
  if (!allowedScopes) {
    throw new Error(`PLUGIN_EVENT_SCOPE_DENIED: missing scopes [${requiredScopes.join(', ')}]`);
  }
  const granted = new Set(allowedScopes);
  const missing = requiredScopes.filter((scope) => !granted.has(scope));
  if (missing.length > 0) {
    throw new Error(`PLUGIN_EVENT_SCOPE_DENIED: missing scopes [${missing.join(', ')}]`);
  }
}

/**
 * Canonical plugin event ingress pipeline (#744 P0-04, #718):
 * 1. Enforce declared scope permissions before normalizing/persisting.
 * 2. Normalize observation via EventSourceAdapter into EventEnvelopeV1.
 * 3. Apply deterministic event-type filter.
 * 4. Persist durable ingress receipts with idempotency/dedupe.
 * 5. Advance checkpoint; unchanged polls never wake a model.
 */
export function ingestPluginEventObservation<TObservation>(
  input: IngestPluginEventObservationInput<TObservation>,
): IngestPluginEventObservationResult {
  enforceRequiredScopes(input.requiredScopes, input.allowedScopes);

  const normalized: readonly EventEnvelopeV1[] = input.adapter.normalize(input.observation, {
    receivedAt: input.receivedAt,
  });

  const filterSet = input.filterEventTypes ? new Set(input.filterEventTypes) : undefined;
  const accepted: EventEnvelopeV1[] = [];
  let filteredCount = 0;
  for (const envelope of normalized) {
    if (filterSet && !filterSet.has(envelope.eventType)) {
      filteredCount += 1;
      continue;
    }
    accepted.push(envelope);
  }

  const ingested: Array<ControlPlaneRecord<EventIngressReceiptV1>> = [];
  const duplicates: Array<ControlPlaneRecord<EventIngressReceiptV1>> = [];
  for (const envelope of accepted) {
    const receipt = recordEventIngress(input.controllerHome, envelope);
    if (receipt.kind === 'received') {
      ingested.push(receipt.record);
    } else {
      duplicates.push(receipt.record);
    }
  }

  const unchanged = ingested.length === 0;
  const lastEventId = accepted[accepted.length - 1]?.eventId;
  const checkpoint = writePluginEventCheckpoint({
    controllerHome: input.controllerHome,
    source: input.adapter.descriptor.source,
    scopeKey: input.scopeKey,
    observedAt: input.receivedAt,
    cursor: input.cursor,
    lastEventId,
    unchanged,
  });

  return {
    ingested,
    duplicates,
    filteredCount,
    skippedUnchanged: unchanged,
    requiresModelWakeup: ingested.length > 0,
    checkpoint,
  };
}

export interface IngestAndProcessPluginEventObservationInput<TObservation>
  extends IngestPluginEventObservationInput<TObservation> {
  evaluationContext?: EventRuleEvaluationContext;
  repository?: RepositoryRecord;
  timeoutMs?: number;
  dependencies?: EventWorkflowRuntimeDependencies;
}

export interface IngestAndProcessPluginEventObservationResult extends IngestPluginEventObservationResult {
  pipelineResults: ProcessEventIngressResult[];
}

/**
 * Canonical end-to-end plugin event ingress + deterministic rule pipeline (#718, #744).
 * Persists receipts and advances checkpoints via ingestPluginEventObservation, then drives
 * every newly received (or crash-recovered 'received') envelope through processEventIngressWithRules
 * with zero idle model calls when unmatched or handled deterministically.
 */
export async function ingestAndProcessPluginEventObservation<TObservation>(
  input: IngestAndProcessPluginEventObservationInput<TObservation>,
): Promise<IngestAndProcessPluginEventObservationResult> {
  enforceRequiredScopes(input.requiredScopes, input.allowedScopes);

  const normalized: readonly EventEnvelopeV1[] = input.adapter.normalize(input.observation, {
    receivedAt: input.receivedAt,
  });

  const filterSet = input.filterEventTypes ? new Set(input.filterEventTypes) : undefined;
  const accepted: EventEnvelopeV1[] = [];
  let filteredCount = 0;
  for (const envelope of normalized) {
    if (filterSet && !filterSet.has(envelope.eventType)) {
      filteredCount += 1;
      continue;
    }
    accepted.push(envelope);
  }

  const ingested: Array<ControlPlaneRecord<EventIngressReceiptV1>> = [];
  const duplicates: Array<ControlPlaneRecord<EventIngressReceiptV1>> = [];
  const pipelineResults: ProcessEventIngressResult[] = [];

  for (const envelope of accepted) {
    const pipelineResult = await processEventIngressWithRules({
      controllerHome: input.controllerHome,
      event: envelope,
      evaluationContext: input.evaluationContext,
      repository: input.repository,
      timeoutMs: input.timeoutMs,
      dependencies: input.dependencies,
    });
    pipelineResults.push(pipelineResult);
    if (pipelineResult.receiptKind === 'duplicate') {
      duplicates.push(pipelineResult.receipt);
    } else {
      ingested.push(pipelineResult.receipt);
    }
  }

  const unchanged = ingested.length === 0;
  const lastEventId = accepted[accepted.length - 1]?.eventId;
  const checkpoint = writePluginEventCheckpoint({
    controllerHome: input.controllerHome,
    source: input.adapter.descriptor.source,
    scopeKey: input.scopeKey,
    observedAt: input.receivedAt,
    cursor: input.cursor,
    lastEventId,
    unchanged,
  });

  return {
    ingested,
    duplicates,
    filteredCount,
    skippedUnchanged: unchanged,
    requiresModelWakeup: pipelineResults.some((item) => item.requiresModelCall),
    checkpoint,
    pipelineResults,
  };
}
