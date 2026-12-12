/**
 * Event Ingress -> Client/Inbox Traceable & Credential-Safe Projection (#718 items 6 & 7, #743).
 *
 * Bridges #718 ProcessEventIngressResult (Event -> rule revision -> Run/Process -> inboxResultRef)
 * into mobile-ready Detailless Inbox items:
 * - Unmatched events and duplicate replays stay silent (zero Inbox noise, zero model calls).
 * - Reconcile-required / blocked dispatches surface as Inbox 'failure'.
 * - Model-decision dispatches surface as Inbox 'decision'.
 * - Completed / notified / planned dispatches surface as Inbox 'delivery'.
 * - Scrubs credential-like tokens (#288 boundary) and validates assertMobileReadyClientPayload.
 */

import { assertMobileReadyClientPayload, type DetaillessInboxItem } from '../../../packages/protocols/client';
import {
  projectDetaillessInbox,
  type RawClientSignalEvent,
} from '../control-plane/facade/detailless-client-projection';
import type { EventIngressDispatchTraceEntryV1, ProcessEventIngressResult } from './event-ingress-pipeline';

export interface EventInboxTraceAuditEntry {
  eventId: string;
  source: string;
  provider: string;
  eventType: string;
  ruleId: string;
  ruleRevision: number;
  routeId: string;
  runId?: string;
  inboxResultRef: string;
  totalLatencyMs: number;
  ruleEvalLatencyMs: number;
  dispatchLatencyMs: number;
  modelCallCount: number;
  totalTokens: number;
}

export interface EventInboxProjectionOutput {
  schemaVersion: 1;
  inboxItems: DetaillessInboxItem[];
  traceAudit: EventInboxTraceAuditEntry[];
  suppressedNoiseCount: number;
}

const SECRET_SCRUB_PATTERNS: ReadonlyArray<RegExp> = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi,
];

function scrubCredentials(text: string): string {
  let out = text;
  for (const pattern of SECRET_SCRUB_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_CREDENTIAL]');
  }
  return out;
}

function classifyDispatchSignal(dispatch: EventIngressDispatchTraceEntryV1): {
  kind: RawClientSignalEvent['kind'];
  actionRequired?: string;
} | null {
  if (
    dispatch.readiness === 'blocked' ||
    dispatch.status.startsWith('blocked') ||
    dispatch.status.startsWith('reconcile_required') ||
    dispatch.status === 'failed' ||
    dispatch.status === 'cancelled'
  ) {
    return {
      kind: 'failure',
      actionRequired: dispatch.status.startsWith('reconcile_required')
        ? 'Reconcile event dispatch state before replay'
        : 'Resolve event rule blocker',
    };
  }
  if (dispatch.handlerKind === 'model' || dispatch.status === 'model_decision_queued') {
    return {
      kind: 'decision',
      actionRequired: 'Review model-routed event decision',
    };
  }
  if (
    dispatch.status === 'succeeded' ||
    dispatch.status === 'completed' ||
    dispatch.status === 'waiting' ||
    dispatch.status === 'notified' ||
    dispatch.status === 'delivered'
  ) {
    return { kind: 'delivery' };
  }
  return null;
}

export function projectEventIngressToClientInbox(
  results: readonly ProcessEventIngressResult[],
  options?: { projectIdByScopeId?: Readonly<Record<string, string>> },
): EventInboxProjectionOutput {
  const rawSignals: RawClientSignalEvent[] = [];
  const traceAudit: EventInboxTraceAuditEntry[] = [];
  let suppressedNoiseCount = 0;

  for (const res of results) {
    if (res.receiptKind === 'duplicate' || res.matchedRuleCount === 0 || res.trace.dispatches.length === 0) {
      suppressedNoiseCount += 1;
      continue;
    }

    const timestamp = res.receipt.updatedAt || res.receipt.value.receivedAt;
    for (const dispatch of res.trace.dispatches) {
      const classified = classifyDispatchSignal(dispatch);
      if (!classified) {
        suppressedNoiseCount += 1;
        continue;
      }
      const { kind, actionRequired } = classified;
      const projectId = dispatch.scopeId ? options?.projectIdByScopeId?.[dispatch.scopeId] : undefined;
      const taskRef = dispatch.runId ? `run:${dispatch.runId}` : `event:${res.trace.eventId}`;

      const rawTitle = `[${res.trace.provider}] ${res.trace.eventType} -> ${dispatch.ruleId}@r${dispatch.ruleRevision}`;
      const rawSummary = `status=${dispatch.status}; action=${dispatch.actionRef}; ref=${dispatch.inboxResultRef}; latencyMs=${res.metrics.totalLatencyMs}; modelCalls=${res.metrics.modelCallCount}; tokens=${res.metrics.totalTokens}`;

      rawSignals.push({
        eventId: `${res.trace.eventId}:${dispatch.routeId}`,
        kind,
        dedupeKey: dispatch.inboxResultRef,
        taskRef,
        ...(projectId ? { projectId } : {}),
        ...(dispatch.runId ? { activeRunId: dispatch.runId } : {}),
        title: scrubCredentials(rawTitle),
        summary: scrubCredentials(rawSummary),
        ...(actionRequired ? { actionRequired } : {}),
        timestamp,
      });

      traceAudit.push({
        eventId: res.trace.eventId,
        source: res.trace.source,
        provider: res.trace.provider,
        eventType: res.trace.eventType,
        ruleId: dispatch.ruleId,
        ruleRevision: dispatch.ruleRevision,
        routeId: dispatch.routeId,
        ...(dispatch.runId ? { runId: dispatch.runId } : {}),
        inboxResultRef: dispatch.inboxResultRef,
        totalLatencyMs: res.metrics.totalLatencyMs,
        ruleEvalLatencyMs: res.metrics.ruleEvalLatencyMs,
        dispatchLatencyMs: res.metrics.dispatchLatencyMs,
        modelCallCount: res.metrics.modelCallCount,
        totalTokens: res.metrics.totalTokens,
      });
    }
  }

  const inboxItems = projectDetaillessInbox(rawSignals);
  const output: EventInboxProjectionOutput = {
    schemaVersion: 1,
    inboxItems,
    traceAudit,
    suppressedNoiseCount,
  };
  assertMobileReadyClientPayload(output);
  return output;
}

export interface MergeClientSignalsAndEventIngressInput {
  signalEvents?: readonly RawClientSignalEvent[];
  eventIngressResults?: readonly ProcessEventIngressResult[];
  projectIdByScopeId?: Readonly<Record<string, string>>;
}

/**
 * Unified Client Inbox projection (#718 + #743 + #649):
 * merges normal runtime/handoff RawClientSignalEvent signals with
 * #718 ProcessEventIngressResult records through a single dedupe,
 * noise-suppression, #288 credential-scrubbing, and mobile-ready pipeline.
 */
export function mergeClientSignalsAndEventIngressToInbox(
  input: MergeClientSignalsAndEventIngressInput,
): EventInboxProjectionOutput {
  const ingress = projectEventIngressToClientInbox(input.eventIngressResults ?? [], {
    projectIdByScopeId: input.projectIdByScopeId,
  });

  const ingressSignals: RawClientSignalEvent[] = ingress.inboxItems.map((item) => ({
    eventId: item.inboxId,
    kind: item.category,
    dedupeKey: item.dedupeKey,
    taskRef: item.navigationRef.taskRef,
    ...(item.navigationRef.projectId ? { projectId: item.navigationRef.projectId } : {}),
    ...(item.navigationRef.requirementId ? { requirementId: item.navigationRef.requirementId } : {}),
    ...(item.navigationRef.activeRunId ? { activeRunId: item.navigationRef.activeRunId } : {}),
    title: item.title,
    summary: item.summary,
    ...(item.actionRequired ? { actionRequired: item.actionRequired } : {}),
    timestamp: item.updatedAt,
  }));

  const directSignals: RawClientSignalEvent[] = (input.signalEvents ?? []).map((sig) => ({
    ...sig,
    title: scrubCredentials(sig.title),
    summary: scrubCredentials(sig.summary),
  }));

  const inboxItems = projectDetaillessInbox([...directSignals, ...ingressSignals]);
  const output: EventInboxProjectionOutput = {
    schemaVersion: 1,
    inboxItems,
    traceAudit: ingress.traceAudit,
    suppressedNoiseCount: ingress.suppressedNoiseCount,
  };
  assertMobileReadyClientPayload(output);
  return output;
}
