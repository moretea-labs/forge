import type { EventEnvelopeV1, EventRuleEvaluationContext } from '../../../packages/kernel/events';
import type { RepositoryRecord } from '../../core/repository/types';
import type { ControlPlaneRecord } from '../control-plane/persistence/sqlite-store';
import { buildEventAutomationPlans, type EventAutomationActionPlanV1 } from './event-automation-plan';
import {
  acknowledgeEventIngress,
  type EventIngressReceiptV1,
  markEventIngressReconcileRequired,
  quarantineEventIngress,
  recordEventIngress,
} from './event-ingress-receipt';
import { type EventRuleMatch, evaluatePersistedEventRules } from './event-rule-store';
import {
  type EventWorkflowExecutionResultV1,
  type EventWorkflowRuntimeDependencies,
  executeEventWorkflowAutomation,
} from './event-workflow-runtime';

export interface ProcessEventIngressInput {
  controllerHome: string;
  event: EventEnvelopeV1;
  evaluationContext?: EventRuleEvaluationContext;
  repository?: RepositoryRecord;
  timeoutMs?: number;
  dependencies?: EventWorkflowRuntimeDependencies;
}

export interface EventIngressRuleTraceEntryV1 {
  ruleId: string;
  ruleRevision: number;
  routeIds: string[];
  actionRefs: string[];
}

export interface EventIngressDispatchTraceEntryV1 {
  ruleId: string;
  ruleRevision: number;
  routeId: string;
  actionRef: string;
  handlerKind: 'workflow' | 'capability' | 'model' | 'emit_event' | 'none';
  readiness: 'ready' | 'blocked';
  workflowId?: string;
  runId?: string;
  scopeId?: string;
  status: string;
  inboxResultRef: string;
}

export interface EventIngressTraceV1 {
  schemaVersion: 1;
  eventId: string;
  source: string;
  provider: string;
  eventType: string;
  correlationId?: string;
  receiptKey: string;
  receiptRevision: number;
  receiptState: EventIngressReceiptV1['state'];
  matchedRules: EventIngressRuleTraceEntryV1[];
  dispatches: EventIngressDispatchTraceEntryV1[];
}

export interface EventIngressMetricsV1 {
  totalLatencyMs: number;
  ruleEvalLatencyMs: number;
  dispatchLatencyMs: number;
  modelCallCount: number;
  workflowDispatchCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ProcessEventIngressResult {
  receiptKind: 'received' | 'recovered' | 'duplicate';
  receipt: ControlPlaneRecord<EventIngressReceiptV1>;
  matchedRuleCount: number;
  plans: EventAutomationActionPlanV1[];
  executions: EventWorkflowExecutionResultV1[];
  requiresModelCall: boolean;
  reconcileRequired: boolean;
  trace: EventIngressTraceV1;
  metrics: EventIngressMetricsV1;
}

function roundMs(ms: number): number {
  return Number(Math.max(0, ms).toFixed(3));
}

function buildRuleTraceEntries(
  matches: EventRuleMatch[],
  plans: EventAutomationActionPlanV1[],
): EventIngressRuleTraceEntryV1[] {
  return matches.map((match) => {
    const rulePlans = plans.filter((plan) => plan.ruleId === match.ruleId);
    return {
      ruleId: match.ruleId,
      ruleRevision: match.evaluation.revision,
      routeIds: rulePlans.map((plan) => plan.routeId),
      actionRefs: rulePlans.map((plan) => plan.actionRef),
    };
  });
}

function buildBaseTrace(
  event: EventEnvelopeV1,
  receipt: ControlPlaneRecord<EventIngressReceiptV1>,
  matchedRules: EventIngressRuleTraceEntryV1[],
  dispatches: EventIngressDispatchTraceEntryV1[],
): EventIngressTraceV1 {
  return {
    schemaVersion: 1,
    eventId: event.eventId,
    source: event.source,
    provider: event.provider,
    eventType: event.eventType,
    ...(event.correlationId ? { correlationId: event.correlationId } : {}),
    receiptKey: receipt.key,
    receiptRevision: receipt.revision,
    receiptState: receipt.value.state,
    matchedRules,
    dispatches,
  };
}

async function dispatchAutomationPlans(
  input: ProcessEventIngressInput,
  plans: EventAutomationActionPlanV1[],
  receiptKey: string,
): Promise<{
  executions: EventWorkflowExecutionResultV1[];
  dispatches: EventIngressDispatchTraceEntryV1[];
  anyReconcileRequired: boolean;
  requiresModelCall: boolean;
  modelCallCount: number;
}> {
  const executions: EventWorkflowExecutionResultV1[] = [];
  const dispatches: EventIngressDispatchTraceEntryV1[] = [];
  let anyReconcileRequired = false;
  let requiresModelCall = false;
  // No model transport is invoked by this pipeline. A required decision is not an actual call.
  const modelCallCount = 0;

  for (const plan of plans) {
    const handlerKind = plan.handler?.kind ?? 'none';
    if (plan.readiness !== 'ready') {
      dispatches.push({
        ruleId: plan.ruleId,
        ruleRevision: plan.ruleRevision,
        routeId: plan.routeId,
        actionRef: plan.actionRef,
        handlerKind,
        readiness: plan.readiness,
        status: plan.blocker ? `blocked:${plan.blocker}` : 'blocked',
        inboxResultRef: `inbox:event:${input.event.eventId}:receipt:${receiptKey}`,
      });
      continue;
    }

    if (plan.handler?.kind === 'model') {
      requiresModelCall = true;
      // The decision request has no connected durable execution owner here yet.
      // Keep the ingress receipt reconcilable instead of acknowledging a lost decision.
      anyReconcileRequired = true;
      dispatches.push({
        ruleId: plan.ruleId,
        ruleRevision: plan.ruleRevision,
        routeId: plan.routeId,
        actionRef: plan.actionRef,
        handlerKind: 'model',
        readiness: 'blocked',
        status: 'reconcile_required:EVENT_MODEL_DISPATCH_NOT_CONNECTED',
        inboxResultRef: `inbox:event:${input.event.eventId}:model:${plan.routeId}`,
      });
      continue;
    }

    if (plan.handler?.kind === 'workflow' && input.repository) {
      try {
        const execResult = await executeEventWorkflowAutomation({
          controllerHome: input.controllerHome,
          event: input.event,
          plan,
          repository: input.repository,
          timeoutMs: input.timeoutMs,
          dependencies: input.dependencies,
        });
        executions.push(execResult);
        if (execResult.status === 'reconcile_required') {
          anyReconcileRequired = true;
        }
        dispatches.push({
          ruleId: plan.ruleId,
          ruleRevision: plan.ruleRevision,
          routeId: plan.routeId,
          actionRef: plan.actionRef,
          handlerKind: 'workflow',
          readiness: 'ready',
          workflowId: execResult.workflowId,
          runId: execResult.runId,
          scopeId: execResult.scopeId,
          status: execResult.status,
          inboxResultRef: `inbox:event:${input.event.eventId}:run:${execResult.runId}`,
        });
      } catch (err) {
        // Partial dispatch / lost ACK / unknown remote effect must transition the receipt to
        // reconcile_required rather than silently acknowledging or blindly replaying.
        anyReconcileRequired = true;
        dispatches.push({
          ruleId: plan.ruleId,
          ruleRevision: plan.ruleRevision,
          routeId: plan.routeId,
          actionRef: plan.actionRef,
          handlerKind: 'workflow',
          readiness: 'ready',
          workflowId: plan.handler.workflowId,
          status: `reconcile_required:${err instanceof Error ? err.message : String(err)}`,
          inboxResultRef: `inbox:event:${input.event.eventId}:reconcile:${plan.routeId}`,
        });
      }
      continue;
    }

    dispatches.push({
      ruleId: plan.ruleId,
      ruleRevision: plan.ruleRevision,
      routeId: plan.routeId,
      actionRef: plan.actionRef,
      handlerKind,
      readiness: 'ready',
      status: 'planned',
      inboxResultRef: `inbox:event:${input.event.eventId}:route:${plan.routeId}`,
    });
  }

  return { executions, dispatches, anyReconcileRequired, requiresModelCall, modelCallCount };
}

/**
 * End-to-end #718 ingress pipeline:
 * 1. Persist durable EventIngressReceipt (dedupe replays, hold reconcile_required).
 * 2. Evaluate deterministic rules (zero model calls when unmatched or duplicate).
 * 3. Compile EventAutomationActionPlans and dispatch ready Workflow handlers.
 * 4. Transition receipt state atomically and emit Event -> rule revision -> Run -> Inbox trace & metrics.
 */
export async function processEventIngressWithRules(
  input: ProcessEventIngressInput,
): Promise<ProcessEventIngressResult> {
  const startedAt = performance.now();
  const ingress = recordEventIngress(input.controllerHome, input.event);
  // Crash-recovery invariant (#718): received != completed.
  // Only terminal or reconcile-held receipts short-circuit as duplicate; an existing 'received'
  // receipt means a prior crash (or adapter pre-insert) stopped before dispatch/ack completed
  // and MUST resume rule evaluation & deterministic dispatch rather than silently dropping.
  if (ingress.kind === 'duplicate' && ingress.record.value.state !== 'received') {
    const state = ingress.record.value.state;
    const totalLatencyMs = roundMs(performance.now() - startedAt);
    return {
      receiptKind: 'duplicate',
      receipt: ingress.record,
      matchedRuleCount: 0,
      plans: [],
      executions: [],
      requiresModelCall: false,
      reconcileRequired: state === 'reconcile_required',
      trace: buildBaseTrace(input.event, ingress.record, [], []),
      metrics: {
        totalLatencyMs,
        ruleEvalLatencyMs: 0,
        dispatchLatencyMs: 0,
        modelCallCount: 0,
        workflowDispatchCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
    };
  }

  const receiptKind: 'received' | 'recovered' = ingress.kind === 'duplicate' ? 'recovered' : 'received';
  let currentReceipt = ingress.record;
  try {
    const ruleEvalStart = performance.now();
    const matches = evaluatePersistedEventRules(
      input.controllerHome,
      input.event,
      input.evaluationContext ?? { facts: {} },
    );
    const ruleEvalLatencyMs = roundMs(performance.now() - ruleEvalStart);

    if (matches.length === 0) {
      currentReceipt = acknowledgeEventIngress(input.controllerHome, currentReceipt.key, currentReceipt.revision);
      const totalLatencyMs = roundMs(performance.now() - startedAt);
      return {
        receiptKind,
        receipt: currentReceipt,
        matchedRuleCount: 0,
        plans: [],
        executions: [],
        requiresModelCall: false,
        reconcileRequired: false,
        trace: buildBaseTrace(input.event, currentReceipt, [], []),
        metrics: {
          totalLatencyMs,
          ruleEvalLatencyMs,
          dispatchLatencyMs: 0,
          modelCallCount: 0,
          workflowDispatchCount: 0,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        },
      };
    }

    const dispatchStart = performance.now();
    const plans = buildEventAutomationPlans(input.controllerHome, matches);
    const { executions, dispatches, anyReconcileRequired, requiresModelCall, modelCallCount } =
      await dispatchAutomationPlans(input, plans, currentReceipt.key);
    const dispatchLatencyMs = roundMs(performance.now() - dispatchStart);

    currentReceipt = anyReconcileRequired
      ? markEventIngressReconcileRequired(input.controllerHome, currentReceipt.key, currentReceipt.revision)
      : acknowledgeEventIngress(input.controllerHome, currentReceipt.key, currentReceipt.revision);

    const totalLatencyMs = roundMs(performance.now() - startedAt);
    return {
      receiptKind,
      receipt: currentReceipt,
      matchedRuleCount: matches.length,
      plans,
      executions,
      requiresModelCall,
      reconcileRequired: anyReconcileRequired,
      trace: buildBaseTrace(input.event, currentReceipt, buildRuleTraceEntries(matches, plans), dispatches),
      metrics: {
        totalLatencyMs,
        ruleEvalLatencyMs,
        dispatchLatencyMs,
        modelCallCount,
        workflowDispatchCount: executions.length,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      },
    };
  } catch (error) {
    if (currentReceipt.value.state === 'received') {
      quarantineEventIngress(input.controllerHome, currentReceipt.key, currentReceipt.revision);
    }
    throw error;
  }
}
