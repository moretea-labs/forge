import type { EventEnvelopeV1, EventRuleEvaluationContext } from '../../../packages/kernel/events';
import type { RepositoryRecord } from '../../core/repository/types';
import {
  acknowledgeEventIngress,
  markEventIngressReconcileRequired,
  quarantineEventIngress,
  recordEventIngress,
  type EventIngressReceiptV1,
} from './event-ingress-receipt';
import { evaluatePersistedEventRules } from './event-rule-store';
import { buildEventAutomationPlans, type EventAutomationActionPlanV1 } from './event-automation-plan';
import {
  executeEventWorkflowAutomation,
  type EventWorkflowExecutionResultV1,
  type EventWorkflowRuntimeDependencies,
} from './event-workflow-runtime';
import type { ControlPlaneRecord } from '../control-plane/persistence/sqlite-store';

export interface ProcessEventIngressInput {
  controllerHome: string;
  event: EventEnvelopeV1;
  evaluationContext?: EventRuleEvaluationContext;
  repository?: RepositoryRecord;
  timeoutMs?: number;
  dependencies?: EventWorkflowRuntimeDependencies;
}

export interface ProcessEventIngressResult {
  receiptKind: 'received' | 'duplicate';
  receipt: ControlPlaneRecord<EventIngressReceiptV1>;
  matchedRuleCount: number;
  plans: EventAutomationActionPlanV1[];
  executions: EventWorkflowExecutionResultV1[];
  requiresModelCall: boolean;
  reconcileRequired: boolean;
}

/**
 * End-to-end #718 ingress pipeline:
 * 1. Persist durable EventIngressReceipt (dedupe replays, hold reconcile_required).
 * 2. Evaluate deterministic rules (zero model calls when unmatched or duplicate).
 * 3. Compile EventAutomationActionPlans and dispatch ready Workflow handlers.
 * 4. Transition receipt state atomically (acknowledge / reconcile_required / quarantine).
 */
export async function processEventIngressWithRules(
  input: ProcessEventIngressInput,
): Promise<ProcessEventIngressResult> {
  const ingress = recordEventIngress(input.controllerHome, input.event);
  if (ingress.kind === 'duplicate') {
    const state = ingress.record.value.state;
    return {
      receiptKind: 'duplicate',
      receipt: ingress.record,
      matchedRuleCount: 0,
      plans: [],
      executions: [],
      requiresModelCall: false,
      reconcileRequired: state === 'reconcile_required',
    };
  }

  let currentReceipt = ingress.record;
  try {
    const matches = evaluatePersistedEventRules(
      input.controllerHome,
      input.event,
      input.evaluationContext ?? { facts: {} },
    );
    if (matches.length === 0) {
      currentReceipt = acknowledgeEventIngress(input.controllerHome, currentReceipt.key, currentReceipt.revision);
      return {
        receiptKind: 'received',
        receipt: currentReceipt,
        matchedRuleCount: 0,
        plans: [],
        executions: [],
        requiresModelCall: false,
        reconcileRequired: false,
      };
    }

    const plans = buildEventAutomationPlans(input.controllerHome, matches);
    const executions: EventWorkflowExecutionResultV1[] = [];
    let anyReconcileRequired = false;
    let requiresModelCall = false;

    for (const plan of plans) {
      if (plan.readiness !== 'ready') continue;
      if (plan.handler?.kind === 'model') {
        requiresModelCall = true;
        continue;
      }
      if (plan.handler?.kind === 'workflow' && input.repository) {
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
      }
    }

    currentReceipt = anyReconcileRequired
      ? markEventIngressReconcileRequired(input.controllerHome, currentReceipt.key, currentReceipt.revision)
      : acknowledgeEventIngress(input.controllerHome, currentReceipt.key, currentReceipt.revision);

    return {
      receiptKind: 'received',
      receipt: currentReceipt,
      matchedRuleCount: matches.length,
      plans,
      executions,
      requiresModelCall,
      reconcileRequired: anyReconcileRequired,
    };
  } catch (error) {
    if (currentReceipt.value.state === 'received') {
      quarantineEventIngress(input.controllerHome, currentReceipt.key, currentReceipt.revision);
    }
    throw error;
  }
}
