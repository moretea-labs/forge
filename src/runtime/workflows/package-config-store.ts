import {
  listControlPlaneRecords,
  readControlPlaneRecord,
  writeControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';
import type { WorkflowRegistryScope } from '../control-plane/persistence/workflow-registry-store';
import type { WorkflowJsonValue } from '../../../packages/workflow-runtime/domain/workflow-asset';

export const WORKFLOW_CONFIG_NAMESPACE = 'workflow_config';

export interface WorkflowPackageConfigRecordV1 {
  schemaVersion: 1;
  scope: WorkflowRegistryScope;
  workflowId: string;
  values: Record<string, WorkflowJsonValue>;
  bindings: Record<string, string>;
  updatedAt: string;
}

function scopeKey(scope: WorkflowRegistryScope): string {
  return scope.kind === 'controller' ? '__controller__' : `project:${scope.projectId}`;
}

export function readWorkflowConfig(
  controllerHome: string,
  scope: WorkflowRegistryScope,
  workflowId: string,
): WorkflowPackageConfigRecordV1 | undefined {
  return readControlPlaneRecord<WorkflowPackageConfigRecordV1>(
    controllerHome,
    WORKFLOW_CONFIG_NAMESPACE,
    scopeKey(scope),
    workflowId,
  )?.value;
}

export function listWorkflowConfigs(
  controllerHome: string,
  scope: WorkflowRegistryScope,
): Record<string, WorkflowPackageConfigRecordV1> {
  const entries = listControlPlaneRecords<WorkflowPackageConfigRecordV1>(controllerHome, {
    namespace: WORKFLOW_CONFIG_NAMESPACE,
    scope: scopeKey(scope),
  });
  const out: Record<string, WorkflowPackageConfigRecordV1> = {};
  for (const entry of entries) {
    out[entry.key] = entry.value;
  }
  return out;
}

export function saveWorkflowConfig(
  controllerHome: string,
  scope: WorkflowRegistryScope,
  workflowId: string,
  input: {
    values?: Record<string, WorkflowJsonValue>;
    bindings?: Record<string, string>;
  },
): WorkflowPackageConfigRecordV1 {
  const trimmedId = workflowId.trim();
  if (!trimmedId) throw new Error('WORKFLOW_CONFIG_WORKFLOW_ID_REQUIRED');
  const existing = readWorkflowConfig(controllerHome, scope, trimmedId);
  const next: WorkflowPackageConfigRecordV1 = {
    schemaVersion: 1,
    scope: structuredClone(scope),
    workflowId: trimmedId,
    values: structuredClone(input.values ?? existing?.values ?? {}),
    bindings: structuredClone(input.bindings ?? existing?.bindings ?? {}),
    updatedAt: new Date().toISOString(),
  };
  return writeControlPlaneRecord(controllerHome, {
    namespace: WORKFLOW_CONFIG_NAMESPACE,
    scope: scopeKey(scope),
    key: trimmedId,
    schemaVersion: 1,
    value: next,
    action: 'workflow_config_saved',
  }).value;
}
