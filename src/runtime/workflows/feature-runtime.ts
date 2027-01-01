import type { WorkflowGraphCheckpoint } from '../../../packages/workflow-runtime/api/index';
import { readWorkflowGraphRun, type WorkflowRunRecord } from '../control-plane/persistence/workflow-run-store';
import { executeRegisteredWorkflowGraph, observeAndReconcileRegisteredWorkflowGraph } from './graph-runtime';
import {
  observeAndReconcileRegisteredWorkflow,
  reconcileRegisteredWorkflow,
  type ExecuteRegisteredWorkflowInput,
} from './runtime';
import * as dispatch from './feature-dispatch';

export type {
  ExecuteWorkflowFeatureInput,
  ExecuteWorkflowInvocationIntentInput,
  WorkflowFeatureRunResult,
} from './feature-dispatch';
export type WorkflowFeatureRuntimeDependencies = Partial<dispatch.WorkflowFeatureRuntimeDependencies>;
export type WorkflowFeatureReconcileResult = WorkflowRunRecord | WorkflowGraphCheckpoint;

function engines(dependencies: WorkflowFeatureRuntimeDependencies) {
  return { ...dependencies, executeGraph: dependencies.executeGraph ?? executeRegisteredWorkflowGraph };
}

export function executeWorkflowInvocationIntent(
  input: dispatch.ExecuteWorkflowInvocationIntentInput,
  dependencies: WorkflowFeatureRuntimeDependencies = {},
) {
  return dispatch.executeWorkflowInvocationIntent(input, engines(dependencies));
}

export function executeRegisteredWorkflowFeature(
  input: dispatch.ExecuteWorkflowFeatureInput,
  dependencies: WorkflowFeatureRuntimeDependencies = {},
) {
  return dispatch.executeRegisteredWorkflowFeature(input, engines(dependencies));
}

function isGraphV2WorkflowRun(controllerHome: string, scopeId: string, runId: string): boolean {
  try {
    return readWorkflowGraphRun(controllerHome, scopeId, runId) !== undefined;
  } catch (error) {
    if (error instanceof Error && error.message === 'WORKFLOW_GRAPH_RUN_SCHEMA_VERSION_UNSUPPORTED') {
      return false;
    }
    throw error;
  }
}

/**
 * Reconcile either a Graph v2 or Sequence v1 Workflow run from canonical provider/Process evidence.
 * When a Sequence v1 step has no external reconciliation capability (e.g. script or idempotent
 * capability interrupted in flight), fall back to direct original-request receipt reconciliation
 * without leaking the synthetic reconciliationRequestId.
 */
export async function reconcileRegisteredWorkflowFeature(
  input: ExecuteRegisteredWorkflowInput & { reconciliationRequestId: string },
  dependencies: WorkflowFeatureRuntimeDependencies = {},
): Promise<WorkflowFeatureReconcileResult> {
  if (isGraphV2WorkflowRun(input.controllerHome, input.scopeId, input.runId)) {
    return observeAndReconcileRegisteredWorkflowGraph(input, dependencies.graphDependencies);
  }
  return observeAndReconcileRegisteredWorkflow(input, dependencies.sequenceDependencies).catch((error: unknown) => {
    if (error instanceof Error && error.message === 'WORKFLOW_RECONCILIATION_CAPABILITY_REQUIRED') {
      const { reconciliationRequestId: _omitted, ...directInput } = input;
      return reconcileRegisteredWorkflow(directInput, dependencies.sequenceDependencies);
    }
    throw error;
  });
}
