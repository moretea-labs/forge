import { executeRegisteredWorkflowGraph } from './graph-runtime';
import * as dispatch from './feature-dispatch';

export type {
  ExecuteWorkflowFeatureInput,
  ExecuteWorkflowInvocationIntentInput,
  WorkflowFeatureRunResult,
} from './feature-dispatch';
export type WorkflowFeatureRuntimeDependencies = Partial<dispatch.WorkflowFeatureRuntimeDependencies>;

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
