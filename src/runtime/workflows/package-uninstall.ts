import { withControllerLock } from '../../effects/controller-locks';
import {
  deleteControlPlaneRecord,
  readControlPlaneRecord,
  writeControlPlaneRecord,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';
import {
  readWorkflowRegistryEntry,
  WORKFLOW_REGISTRY_NAMESPACE,
  type WorkflowRegistryScope,
} from '../control-plane/persistence/workflow-registry-store';
import { readWorkflowPackageInstallation } from './package-installation-store';
import { assertNoActiveWorkflowPackageDependents } from './package-dependencies';
import { assertNoNonterminalWorkflowRuns } from './package-run-safety';

export const WORKFLOW_UNINSTALL_TOMBSTONE_NAMESPACE = 'workflow_uninstall_tombstone';

export interface WorkflowUninstallTombstoneV1 {
  schemaVersion: 1;
  scope: WorkflowRegistryScope;
  workflowId: string;
  version: string;
  contentDigest: string;
  uninstalledAt: string;
}

export interface WorkflowPackageUninstallAuthorization {
  canUninstallWorkflows: boolean;
}

export interface WorkflowPackageUninstallResultV1 {
  schemaVersion: 1;
  workflowId: string;
  version: string;
  contentDigest: string;
  packageDigest: string;
  uninstalled: true;
  retainedVersionedContent: true;
  retainedInstallationIdentity: true;
}

export interface WorkflowUninstallResultV1 {
  schemaVersion: 1;
  workflowId: string;
  version: string;
  contentDigest: string;
  packageDigest?: string;
  mode: 'packaged' | 'legacy';
  uninstalled: true;
  retainedVersionedContent: true;
  retainedInstallationIdentity: boolean;
}

function scopeKey(scope: WorkflowRegistryScope): string {
  return scope.kind === 'controller' ? '__controller__' : `project:${scope.projectId}`;
}

function lockScopeKey(scope: WorkflowRegistryScope): string {
  return scope.kind === 'controller' ? 'controller' : `project:${scope.projectId}`;
}

export function readWorkflowUninstallTombstone(
  controllerHome: string,
  scope: WorkflowRegistryScope,
  workflowId: string,
): ControlPlaneRecord<WorkflowUninstallTombstoneV1> | undefined {
  return readControlPlaneRecord<WorkflowUninstallTombstoneV1>(
    controllerHome,
    WORKFLOW_UNINSTALL_TOMBSTONE_NAMESPACE,
    scopeKey(scope),
    workflowId,
  );
}

export function recordWorkflowUninstallTombstone(input: {
  controllerHome: string;
  scope: WorkflowRegistryScope;
  workflowId: string;
  version: string;
  contentDigest: string;
  now?: Date;
}): ControlPlaneRecord<WorkflowUninstallTombstoneV1> {
  const existing = readWorkflowUninstallTombstone(input.controllerHome, input.scope, input.workflowId);
  return writeControlPlaneRecord(input.controllerHome, {
    namespace: WORKFLOW_UNINSTALL_TOMBSTONE_NAMESPACE,
    scope: scopeKey(input.scope),
    key: input.workflowId,
    schemaVersion: 1,
    value: {
      schemaVersion: 1,
      scope: structuredClone(input.scope),
      workflowId: input.workflowId,
      version: input.version,
      contentDigest: input.contentDigest,
      uninstalledAt: (input.now ?? new Date()).toISOString(),
    },
    action: 'workflow_uninstall_tombstone_recorded',
    expectedRevision: existing?.revision ?? null,
  });
}

export function clearWorkflowUninstallTombstone(
  controllerHome: string,
  scope: WorkflowRegistryScope,
  workflowId: string,
): boolean {
  const existing = readWorkflowUninstallTombstone(controllerHome, scope, workflowId);
  if (!existing) return false;
  return deleteControlPlaneRecord(controllerHome, {
    namespace: WORKFLOW_UNINSTALL_TOMBSTONE_NAMESPACE,
    scope: scopeKey(scope),
    key: workflowId,
    action: 'workflow_uninstall_tombstone_cleared',
    expectedRevision: existing.revision,
  });
}

/**
 * Removes the current Registry installation only. Versioned executable/package
 * content and immutable package-installation identity are retained for audit,
 * exact re-install, and run/history safety.
 */
export function uninstallWorkflowPackage(input: {
  controllerHome: string;
  scope: WorkflowRegistryScope;
  workflowId: string;
  expectedRegistryRevision: number;
  authorization: WorkflowPackageUninstallAuthorization;
}): WorkflowPackageUninstallResultV1 {
  if (!input.authorization.canUninstallWorkflows) throw new Error('WORKFLOW_PACKAGE_UNINSTALL_NOT_AUTHORIZED');
  return withControllerLock(
    input.controllerHome,
    {
      scope: 'global',
      resource: `workflow-package-install:${lockScopeKey(input.scope)}:${input.workflowId}`,
    },
    `workflow-package-uninstall:${input.workflowId}`,
    () => {
      const registry = readWorkflowRegistryEntry(input.controllerHome, input.scope, input.workflowId);
      if (!registry) throw new Error('WORKFLOW_PACKAGE_UNINSTALL_NOT_INSTALLED:' + input.workflowId);
      if (registry.revision !== input.expectedRegistryRevision)
        throw new Error('WORKFLOW_PACKAGE_UNINSTALL_REVISION_CONFLICT');
      if (registry.value.status === 'active') throw new Error('WORKFLOW_PACKAGE_UNINSTALL_ACTIVE');
      const installation = readWorkflowPackageInstallation(
        input.controllerHome,
        input.scope,
        registry.value.workflowId,
        registry.value.version,
      );
      if (!installation) throw new Error('WORKFLOW_PACKAGE_UNINSTALL_PACKAGE_IDENTITY_REQUIRED');
      if (
        installation.value.contentDigest !== registry.value.contentDigest ||
        installation.value.workflowId !== registry.value.workflowId ||
        installation.value.version !== registry.value.version
      )
        throw new Error('WORKFLOW_PACKAGE_UNINSTALL_INSTALLATION_IDENTITY_MISMATCH');
      assertNoActiveWorkflowPackageDependents(input.controllerHome, input.scope, registry.value, {
        ignoreInvalidWorkflowId: input.workflowId,
      });
      assertNoNonterminalWorkflowRuns(
        input.controllerHome,
        { workflowId: registry.value.workflowId },
        'WORKFLOW_PACKAGE_UNINSTALL_NONTERMINAL_RUNS',
      );
      const deleted = deleteControlPlaneRecord(input.controllerHome, {
        namespace: WORKFLOW_REGISTRY_NAMESPACE,
        scope: scopeKey(input.scope),
        key: input.workflowId,
        action: 'workflow_package_uninstall',
        expectedRevision: registry.revision,
      });
      if (!deleted) throw new Error('WORKFLOW_PACKAGE_UNINSTALL_REGISTRY_DELETE_FAILED');
      recordWorkflowUninstallTombstone({
        controllerHome: input.controllerHome,
        scope: input.scope,
        workflowId: registry.value.workflowId,
        version: registry.value.version,
        contentDigest: registry.value.contentDigest,
      });
      return {
        schemaVersion: 1,
        workflowId: registry.value.workflowId,
        version: registry.value.version,
        contentDigest: registry.value.contentDigest,
        packageDigest: installation.value.packageDigest,
        uninstalled: true,
        retainedVersionedContent: true,
        retainedInstallationIdentity: true,
      };
    },
  );
}

/**
 * Single public uninstall authority for both packaged and first-party/legacy
 * workflows. Enforces identical CAS, inactive-status, dependent, and
 * non-terminal run guards, and records a durable uninstall tombstone so
 * restarts or startup sync never resurrect an uninstalled workflow.
 */
export function uninstallWorkflow(input: {
  controllerHome: string;
  scope: WorkflowRegistryScope;
  workflowId: string;
  expectedRegistryRevision: number;
  authorization: WorkflowPackageUninstallAuthorization;
}): WorkflowUninstallResultV1 {
  if (!input.authorization.canUninstallWorkflows) throw new Error('WORKFLOW_PACKAGE_UNINSTALL_NOT_AUTHORIZED');
  return withControllerLock(
    input.controllerHome,
    {
      scope: 'global',
      resource: `workflow-package-install:${lockScopeKey(input.scope)}:${input.workflowId}`,
    },
    `workflow-uninstall:${input.workflowId}`,
    () => {
      const registry = readWorkflowRegistryEntry(input.controllerHome, input.scope, input.workflowId);
      if (!registry) throw new Error('WORKFLOW_PACKAGE_UNINSTALL_NOT_INSTALLED:' + input.workflowId);
      if (registry.revision !== input.expectedRegistryRevision)
        throw new Error('WORKFLOW_PACKAGE_UNINSTALL_REVISION_CONFLICT');
      if (registry.value.status === 'active') throw new Error('WORKFLOW_PACKAGE_UNINSTALL_ACTIVE');
      const installation = readWorkflowPackageInstallation(
        input.controllerHome,
        input.scope,
        registry.value.workflowId,
        registry.value.version,
      );
      if (
        installation &&
        (installation.value.contentDigest !== registry.value.contentDigest ||
          installation.value.workflowId !== registry.value.workflowId ||
          installation.value.version !== registry.value.version)
      ) {
        throw new Error('WORKFLOW_PACKAGE_UNINSTALL_INSTALLATION_IDENTITY_MISMATCH');
      }
      assertNoActiveWorkflowPackageDependents(input.controllerHome, input.scope, registry.value, {
        ignoreInvalidWorkflowId: input.workflowId,
      });
      assertNoNonterminalWorkflowRuns(
        input.controllerHome,
        { workflowId: registry.value.workflowId },
        'WORKFLOW_PACKAGE_UNINSTALL_NONTERMINAL_RUNS',
      );
      const deleted = deleteControlPlaneRecord(input.controllerHome, {
        namespace: WORKFLOW_REGISTRY_NAMESPACE,
        scope: scopeKey(input.scope),
        key: input.workflowId,
        action: 'workflow_package_uninstall',
        expectedRevision: registry.revision,
      });
      if (!deleted) throw new Error('WORKFLOW_PACKAGE_UNINSTALL_REGISTRY_DELETE_FAILED');
      recordWorkflowUninstallTombstone({
        controllerHome: input.controllerHome,
        scope: input.scope,
        workflowId: registry.value.workflowId,
        version: registry.value.version,
        contentDigest: registry.value.contentDigest,
      });
      return {
        schemaVersion: 1,
        workflowId: registry.value.workflowId,
        version: registry.value.version,
        contentDigest: registry.value.contentDigest,
        ...(installation ? { packageDigest: installation.value.packageDigest } : {}),
        mode: installation ? 'packaged' : 'legacy',
        uninstalled: true,
        retainedVersionedContent: true,
        retainedInstallationIdentity: Boolean(installation),
      };
    },
  );
}
