import { getWorkflowCatalogEntry } from '../workflows/catalog';
import { readWorkflowRegistryEntry } from '../control-plane/persistence/workflow-registry-store';

export interface BoundWorkflowSummary {
  workflowId: string;
  found: boolean;
  status: string | null;
  version: string | null;
  engine: string | null;
  title: string | null;
  revision: number | null;
}

export function resolveBoundWorkflowSummary(
  controllerHome: string,
  workflowId: string | undefined,
): BoundWorkflowSummary | null {
  if (!workflowId) return null;
  const scope = { kind: 'controller' } as const;
  const entry = getWorkflowCatalogEntry(controllerHome, scope, workflowId);
  const registry = readWorkflowRegistryEntry(controllerHome, scope, workflowId);
  if (!entry) {
    return {
      workflowId,
      found: false,
      status: registry?.value.status ?? null,
      version: null,
      engine: null,
      title: null,
      revision: registry?.revision ?? null,
    };
  }
  return {
    workflowId,
    found: true,
    status: entry.status,
    version: entry.descriptor.version,
    engine: entry.descriptor.engine,
    title: entry.descriptor.title ?? null,
    revision: registry?.revision ?? null,
  };
}
