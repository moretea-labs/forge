import type { EventEnvelopeV1, EventRuleEvaluationContext } from '../../../packages/kernel/events';
import type { RepositoryRecord } from '../../core/repository/types';
import type { ControlPlaneRecord } from '../control-plane/persistence/sqlite-store';
import {
  enforceRequiredScopes,
  writePluginEventCheckpoint,
  type IngestPluginEventObservationInput,
  type IngestPluginEventObservationResult,
} from '../plugins/plugin-event-contract';
import {
  processEventIngressWithRules,
  type ProcessEventIngressResult,
} from './event-ingress-pipeline';
import type { EventIngressReceiptV1 } from './event-ingress-receipt';
import type { EventWorkflowRuntimeDependencies } from './event-workflow-runtime';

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
 * Persists receipts and advances checkpoints via writePluginEventCheckpoint, then drives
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
