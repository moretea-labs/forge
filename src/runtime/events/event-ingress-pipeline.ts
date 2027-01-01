import { resolve } from 'node:path';
import type { EventEnvelopeV1, EventRuleEvaluationContext } from '../../../packages/kernel/events';
import type { RepositoryRecord } from '../../core/repository/types';
import type { ControlPlaneRecord } from '../control-plane/persistence/sqlite-store';
import { buildEventAutomationPlans, type EventAutomationActionPlanV1 } from './event-automation-plan';
import {
  acknowledgeEventIngress,
  type EventIngressReceiptV1,
  markEventIngressReconcileRequired,
  quarantineEventIngress,
  readEventIngressReceipt,
  recordEventIngress,
} from './event-ingress-receipt';
import { type EventRuleMatch, evaluatePersistedEventRules } from './event-rule-store';
import {
  type EventWorkflowExecutionResultV1,
  type EventWorkflowRuntimeDependencies,
  executeEventWorkflowAutomation,
} from './event-workflow-runtime';
import {
  findWorkflowGraphEventWaits,
  resumeWorkflowGraphEventWait,
  workflowGraphEventSignalFromEnvelope,
} from '../workflows/event-wake';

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

async function dispatchSingleAutomationPlan(
  input: ProcessEventIngressInput,
  plan: EventAutomationActionPlanV1,
  receiptKey: string,
): Promise<{
  execution?: EventWorkflowExecutionResultV1;
  dispatch: EventIngressDispatchTraceEntryV1;
  reconcileRequired: boolean;
  requiresModelCall: boolean;
}> {
  const handlerKind = plan.handler?.kind ?? 'none';
  if (plan.readiness !== 'ready') {
    return {
      dispatch: {
        ruleId: plan.ruleId,
        ruleRevision: plan.ruleRevision,
        routeId: plan.routeId,
        actionRef: plan.actionRef,
        handlerKind,
        readiness: plan.readiness,
        status: plan.blocker ? `blocked:${plan.blocker}` : 'blocked',
        inboxResultRef: `inbox:event:${input.event.eventId}:receipt:${receiptKey}`,
      },
      reconcileRequired: false,
      requiresModelCall: false,
    };
  }

  if (plan.handler?.kind === 'model') {
    // The decision request has no connected durable execution owner here yet.
    // Keep the ingress receipt reconcilable instead of acknowledging a lost decision.
    return {
      dispatch: {
        ruleId: plan.ruleId,
        ruleRevision: plan.ruleRevision,
        routeId: plan.routeId,
        actionRef: plan.actionRef,
        handlerKind: 'model',
        readiness: 'blocked',
        status: 'reconcile_required:EVENT_MODEL_DISPATCH_NOT_CONNECTED',
        inboxResultRef: `inbox:event:${input.event.eventId}:model:${plan.routeId}`,
      },
      reconcileRequired: true,
      requiresModelCall: true,
    };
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
      return {
        execution: execResult,
        dispatch: {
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
        },
        reconcileRequired: execResult.status === 'reconcile_required',
        requiresModelCall: false,
      };
    } catch (err) {
      return {
        dispatch: {
          ruleId: plan.ruleId,
          ruleRevision: plan.ruleRevision,
          routeId: plan.routeId,
          actionRef: plan.actionRef,
          handlerKind: 'workflow',
          readiness: 'ready',
          workflowId: plan.handler.workflowId,
          status: `reconcile_required:${err instanceof Error ? err.message : String(err)}`,
          inboxResultRef: `inbox:event:${input.event.eventId}:reconcile:${plan.routeId}`,
        },
        reconcileRequired: true,
        requiresModelCall: false,
      };
    }
  }

  if (plan.handler?.kind === 'workflow') {
    return {
      dispatch: {
        ruleId: plan.ruleId,
        ruleRevision: plan.ruleRevision,
        routeId: plan.routeId,
        actionRef: plan.actionRef,
        handlerKind: 'workflow',
        readiness: 'blocked',
        workflowId: plan.handler.workflowId,
        status: 'reconcile_required:EVENT_WORKFLOW_REPOSITORY_REQUIRED',
        inboxResultRef: `inbox:event:${input.event.eventId}:reconcile:${plan.routeId}`,
      },
      reconcileRequired: true,
      requiresModelCall: false,
    };
  }

  const missingOwnerCode =
    handlerKind === 'none'
      ? 'EVENT_HANDLER_NOT_CONNECTED'
      : `EVENT_${handlerKind.toUpperCase()}_DISPATCH_NOT_CONNECTED`;
  return {
    dispatch: {
      ruleId: plan.ruleId,
      ruleRevision: plan.ruleRevision,
      routeId: plan.routeId,
      actionRef: plan.actionRef,
      handlerKind,
      readiness: 'blocked',
      status: `reconcile_required:${missingOwnerCode}`,
      inboxResultRef: `inbox:event:${input.event.eventId}:reconcile:${plan.routeId}`,
    },
    reconcileRequired: true,
    requiresModelCall: false,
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
    const outcome = await dispatchSingleAutomationPlan(input, plan, receiptKey);
    if (outcome.execution) executions.push(outcome.execution);
    dispatches.push(outcome.dispatch);
    if (outcome.reconcileRequired) anyReconcileRequired = true;
    if (outcome.requiresModelCall) requiresModelCall = true;
  }

  return { executions, dispatches, anyReconcileRequired, requiresModelCall, modelCallCount };
}

const inFlightIngressByReceiptKey = new Map<string, Promise<ProcessEventIngressResult>>();

function buildDuplicateIngressResult(
  startedAt: number,
  event: EventEnvelopeV1,
  record: ControlPlaneRecord<EventIngressReceiptV1>,
): ProcessEventIngressResult {
  const state = record.value.state;
  const totalLatencyMs = roundMs(performance.now() - startedAt);
  return {
    receiptKind: 'duplicate',
    receipt: record,
    matchedRuleCount: 0,
    plans: [],
    executions: [],
    requiresModelCall: false,
    reconcileRequired: state === 'reconcile_required',
    trace: buildBaseTrace(event, record, [], []),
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

async function resumeMatchingWorkflowEventWaits(
  input: ProcessEventIngressInput,
  receiptKey: string,
): Promise<{
  dispatches: EventIngressDispatchTraceEntryV1[];
  anyReconcileRequired: boolean;
  resumedCount: number;
}> {
  if (!input.event.correlationId) {
    return { dispatches: [], anyReconcileRequired: false, resumedCount: 0 };
  }
  const dispatches: EventIngressDispatchTraceEntryV1[] = [];
  let anyReconcileRequired = false;
  let resumedCount = 0;
  let signal: ReturnType<typeof workflowGraphEventSignalFromEnvelope>;
  let matches: ReturnType<typeof findWorkflowGraphEventWaits>;
  try {
    signal = workflowGraphEventSignalFromEnvelope(input.event);
    matches = findWorkflowGraphEventWaits(input.controllerHome, signal);
  } catch (err) {
    return {
      dispatches: [
        {
          ruleId: 'workflow-event-wait',
          ruleRevision: 1,
          routeId: 'event-wait-scan',
          actionRef: `wait_event:${input.event.correlationId}`,
          handlerKind: 'workflow',
          readiness: 'blocked',
          status: `reconcile_required:${err instanceof Error ? err.message : String(err)}`,
          inboxResultRef: `inbox:event:${input.event.eventId}:receipt:${receiptKey}`,
        },
      ],
      anyReconcileRequired: true,
      resumedCount: 0,
    };
  }
  for (const match of matches) {
    try {
      const resumed = await resumeWorkflowGraphEventWait(
        input.controllerHome,
        match,
        signal,
        input.dependencies?.workflowDependencies?.graphDependencies,
      );
      resumedCount += 1;
      dispatches.push({
        ruleId: 'workflow-event-wait',
        ruleRevision: 1,
        routeId: match.nodeId,
        actionRef: `wait_event:${match.nodeId}`,
        handlerKind: 'workflow',
        readiness: 'ready',
        workflowId: match.workflowId,
        runId: match.runId,
        scopeId: match.scopeId,
        status: resumed.status,
        inboxResultRef: `inbox:event:${input.event.eventId}:run:${match.runId}`,
      });
    } catch (err) {
      anyReconcileRequired = true;
      dispatches.push({
        ruleId: 'workflow-event-wait',
        ruleRevision: 1,
        routeId: match.nodeId,
        actionRef: `wait_event:${match.nodeId}`,
        handlerKind: 'workflow',
        readiness: 'ready',
        workflowId: match.workflowId,
        runId: match.runId,
        scopeId: match.scopeId,
        status: `reconcile_required:${err instanceof Error ? err.message : String(err)}`,
        inboxResultRef: `inbox:event:${input.event.eventId}:reconcile:${match.runId}`,
      });
    }
  }
  return { dispatches, anyReconcileRequired, resumedCount };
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
    return buildDuplicateIngressResult(startedAt, input.event, ingress.record);
  }

  const isReceiptTransitionConflict = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err);
    return msg === 'EVENT_INGRESS_RECEIPT_REVISION_CONFLICT' || msg === 'EVENT_INGRESS_RECEIPT_TERMINAL';
  };

  const settleReceiptOrDuplicate = (
    activeReceipt: ControlPlaneRecord<EventIngressReceiptV1>,
    reconcileRequired: boolean,
  ):
    | { settled: true; receipt: ControlPlaneRecord<EventIngressReceiptV1> }
    | { settled: false; duplicate: ProcessEventIngressResult } => {
    try {
      const receipt = reconcileRequired
        ? markEventIngressReconcileRequired(input.controllerHome, activeReceipt.key, activeReceipt.revision)
        : acknowledgeEventIngress(input.controllerHome, activeReceipt.key, activeReceipt.revision);
      return { settled: true, receipt };
    } catch (err) {
      if (!isReceiptTransitionConflict(err)) throw err;
      const latest = readEventIngressReceipt(input.controllerHome, activeReceipt.key);
      if (latest && latest.value.state !== 'received') {
        return { settled: false, duplicate: buildDuplicateIngressResult(startedAt, input.event, latest) };
      }
      throw err;
    }
  };

  const flightKey = `${resolve(input.controllerHome)}\0${ingress.record.key}`;
  // Loop so multiple concurrent waiters cannot stampede past a failed in-flight attempt;
  // only one waiter may claim the next execution slot for the receipt key.
  while (true) {
    const existingFlight = inFlightIngressByReceiptKey.get(flightKey);
    if (!existingFlight) break;
    try {
      await existingFlight;
    } catch {
      // Re-read authoritative receipt state below; do not mask or duplicate dispatch.
    }
    const latest = readEventIngressReceipt(input.controllerHome, ingress.record.key) ?? ingress.record;
    if (latest.value.state !== 'received') {
      return buildDuplicateIngressResult(startedAt, input.event, latest);
    }
  }

  const receiptKind: 'received' | 'recovered' = ingress.kind === 'duplicate' ? 'recovered' : 'received';
  const currentReceipt = readEventIngressReceipt(input.controllerHome, ingress.record.key) ?? ingress.record;

  const executionPromise = (async (): Promise<ProcessEventIngressResult> => {
    let activeReceipt = currentReceipt;
    try {
      const ruleEvalStart = performance.now();
      const matches = evaluatePersistedEventRules(
        input.controllerHome,
        input.event,
        input.evaluationContext ?? { facts: {} },
      );
      const ruleEvalLatencyMs = roundMs(performance.now() - ruleEvalStart);

      const dispatchStart = performance.now();
      const waitWake = await resumeMatchingWorkflowEventWaits(input, activeReceipt.key);
      if (matches.length === 0) {
        const dispatchLatencyMs = roundMs(performance.now() - dispatchStart);
        const settled = settleReceiptOrDuplicate(activeReceipt, waitWake.anyReconcileRequired);
        if (!settled.settled) return settled.duplicate;
        activeReceipt = settled.receipt;
        const totalLatencyMs = roundMs(performance.now() - startedAt);
        return {
          receiptKind,
          receipt: activeReceipt,
          matchedRuleCount: 0,
          plans: [],
          executions: [],
          requiresModelCall: false,
          reconcileRequired: waitWake.anyReconcileRequired,
          trace: buildBaseTrace(input.event, activeReceipt, [], waitWake.dispatches),
          metrics: {
            totalLatencyMs,
            ruleEvalLatencyMs,
            dispatchLatencyMs,
            modelCallCount: 0,
            workflowDispatchCount: waitWake.resumedCount,
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
          },
        };
      }

      const plans = buildEventAutomationPlans(input.controllerHome, matches);
      const { executions, dispatches, anyReconcileRequired, requiresModelCall, modelCallCount } =
        await dispatchAutomationPlans(input, plans, activeReceipt.key);
      const dispatchLatencyMs = roundMs(performance.now() - dispatchStart);
      const allDispatches = [...waitWake.dispatches, ...dispatches];
      const allReconcileRequired = waitWake.anyReconcileRequired || anyReconcileRequired;

      const settled = settleReceiptOrDuplicate(activeReceipt, allReconcileRequired);
      if (!settled.settled) return settled.duplicate;
      activeReceipt = settled.receipt;

      const totalLatencyMs = roundMs(performance.now() - startedAt);
      return {
        receiptKind,
        receipt: activeReceipt,
        matchedRuleCount: matches.length,
        plans,
        executions,
        requiresModelCall,
        reconcileRequired: allReconcileRequired,
        trace: buildBaseTrace(input.event, activeReceipt, buildRuleTraceEntries(matches, plans), allDispatches),
        metrics: {
          totalLatencyMs,
          ruleEvalLatencyMs,
          dispatchLatencyMs,
          modelCallCount,
          workflowDispatchCount: executions.length + waitWake.resumedCount,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
        },
      };
    } catch (error) {
      try {
        const latest = readEventIngressReceipt(input.controllerHome, activeReceipt.key);
        if (latest?.value.state === 'received') {
          quarantineEventIngress(input.controllerHome, latest.key, latest.revision);
        }
      } catch (quarantineErr) {
        if (!isReceiptTransitionConflict(quarantineErr)) {
          // Preserve original pipeline error even if quarantine fails concurrently.
        }
      }
      throw error;
    }
  })();

  inFlightIngressByReceiptKey.set(flightKey, executionPromise);
  try {
    return await executionPromise;
  } finally {
    if (inFlightIngressByReceiptKey.get(flightKey) === executionPromise) {
      inFlightIngressByReceiptKey.delete(flightKey);
    }
  }
}
