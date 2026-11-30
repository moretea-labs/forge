import { resolve } from 'path';
import { listOwnedResources, readForgeInstanceIdentity } from '../../../packages/kernel/identity/api/index';
import type { RepositoryCommandClassification } from '../../core/repository-command/classification';
import type { RepositoryRecord } from '../../core/repository/types';
import {
  readControlPlaneRecord,
  writeControlPlaneRecord,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';
import { getRepository, listRepositories, selectRepositoryCheckout } from './registry';

export type RepositoryCheckoutPolicyMode = 'canonical' | 'adaptive' | 'isolated';

export interface SourcePinnedTarget {
  repoId: string;
  checkoutId: string;
}

export interface RepositorySourcePolicy {
  schemaVersion: 1;
  sourceId: string;
  checkoutPolicy: {
    mode: RepositoryCheckoutPolicyMode;
  };
  pinnedTargets: Record<string, SourcePinnedTarget>;
  developmentBranch?: string;
}

export interface EffectiveRepositorySourcePolicy {
  sourceId: string;
  mode: RepositoryCheckoutPolicyMode;
  persisted: boolean;
  revision?: number;
  forgeInstanceId?: string;
  pinnedTarget?: SourcePinnedTarget;
  developmentBranch?: string;
}

const SOURCE_POLICY_NAMESPACE = 'repository_source_policy';
const SOURCE_POLICY_SCOPE = 'controller';

function activeCheckout(record: RepositoryRecord, checkoutId: string) {
  const checkout = record.checkouts.find((candidate) => candidate.checkoutId === checkoutId);
  if (!checkout || (checkout.lifecycle ?? 'active') !== 'active') {
    throw new Error('SOURCE_POLICY_CHECKOUT_NOT_ACTIVE:' + record.repoId + '/' + checkoutId);
  }
  return checkout;
}

export function readRepositorySourcePolicy(
  controllerHome: string,
  sourceId: string,
): ControlPlaneRecord<RepositorySourcePolicy> | undefined {
  return readControlPlaneRecord<RepositorySourcePolicy>(
    controllerHome,
    SOURCE_POLICY_NAMESPACE,
    SOURCE_POLICY_SCOPE,
    sourceId.trim(),
  );
}

export function effectiveRepositorySourcePolicy(
  controllerHome: string | undefined,
  repository: Pick<RepositoryRecord, 'sourceId'>,
): EffectiveRepositorySourcePolicy {
  const sourceId = repository.sourceId?.trim();
  if (!sourceId || !controllerHome) {
    return { sourceId: sourceId || '', mode: 'adaptive', persisted: false };
  }
  const record = readRepositorySourcePolicy(controllerHome, sourceId);
  if (!record) return { sourceId, mode: 'adaptive', persisted: false };
  const instance = readForgeInstanceIdentity(controllerHome);
  if (!instance) {
    throw new Error('SOURCE_POLICY_FORGE_INSTANCE_IDENTITY_REQUIRED:' + sourceId);
  }
  return {
    sourceId,
    mode: record.value.checkoutPolicy.mode,
    persisted: true,
    revision: record.revision,
    forgeInstanceId: instance.instanceId,
    pinnedTarget: record.value.pinnedTargets[instance.instanceId],
    developmentBranch: record.value.developmentBranch,
  };
}

export function writeRepositorySourcePolicy(input: {
  controllerHome: string;
  repository: RepositoryRecord;
  checkoutId: string;
  mode: RepositoryCheckoutPolicyMode;
  developmentBranch?: string;
  expectedRevision?: number | null;
}): ControlPlaneRecord<RepositorySourcePolicy> {
  const sourceId = input.repository.sourceId?.trim();
  if (!sourceId) throw new Error('SOURCE_POLICY_SOURCE_ID_REQUIRED');
  const instance = readForgeInstanceIdentity(input.controllerHome);
  if (!instance) throw new Error('SOURCE_POLICY_FORGE_INSTANCE_IDENTITY_REQUIRED:' + sourceId);
  const checkout = activeCheckout(input.repository, input.checkoutId.trim());
  const current = readRepositorySourcePolicy(input.controllerHome, sourceId);
  const pinnedTargets = { ...(current?.value.pinnedTargets ?? {}) };
  pinnedTargets[instance.instanceId] = {
    repoId: input.repository.repoId,
    checkoutId: checkout.checkoutId,
  };
  const developmentBranch =
    input.developmentBranch?.trim() || checkout.branch?.trim() || input.repository.defaultBranch?.trim() || undefined;
  const value: RepositorySourcePolicy = {
    schemaVersion: 1,
    sourceId,
    checkoutPolicy: { mode: input.mode },
    pinnedTargets,
    ...(developmentBranch ? { developmentBranch } : {}),
  };
  return writeControlPlaneRecord(input.controllerHome, {
    namespace: SOURCE_POLICY_NAMESPACE,
    scope: SOURCE_POLICY_SCOPE,
    key: sourceId,
    schemaVersion: 1,
    value,
    action: 'repository_source_policy_write',
    expectedRevision: input.expectedRevision === undefined ? (current?.revision ?? null) : input.expectedRevision,
  });
}

export function resolveRepositorySourcePinnedTarget(
  controllerHome: string,
  repository: RepositoryRecord,
): RepositoryRecord | undefined {
  const effective = effectiveRepositorySourcePolicy(controllerHome, repository);
  if (!effective.persisted) return undefined;
  const target = effective.pinnedTarget;
  if (!target) {
    throw new Error(
      'SOURCE_POLICY_PIN_REQUIRED:' + repository.sourceId + ':' + (effective.forgeInstanceId ?? 'unknown'),
    );
  }
  const physical = getRepository(target.repoId, controllerHome, { includeRemoved: true });
  if (physical.sourceId !== repository.sourceId) {
    throw new Error('SOURCE_POLICY_PIN_SOURCE_MISMATCH:' + target.repoId);
  }
  if (physical.removedAt || physical.enabled === false) {
    throw new Error('SOURCE_POLICY_PIN_REPOSITORY_UNAVAILABLE:' + target.repoId);
  }
  return selectRepositoryCheckout(physical, target.checkoutId);
}

export function isRepositoryManagedIsolation(controllerHome: string, repository: RepositoryRecord): boolean {
  const checkout = activeCheckout(repository, repository.activeCheckoutId);
  if (!checkout.worktree) return false;
  const candidate = resolve(checkout.canonicalRoot);
  const instance = readForgeInstanceIdentity(controllerHome);
  if (!instance) return false;
  return listOwnedResources(controllerHome, { kind: 'worktree', status: 'active' }).some(
    (resource) =>
      resource.cleanupCapable === true &&
      resource.ownerForgeInstanceId === instance.instanceId &&
      resource.provenance.repoId === repository.repoId &&
      resolve(resource.targetRef) === candidate,
  );
}

export function assertRepositorySourcePolicyCommandTarget(input: {
  controllerHome?: string;
  repository: {
    repoId?: string;
    sourceId?: string;
    activeCheckoutId?: string;
  };
  classification: RepositoryCommandClassification;
}): EffectiveRepositorySourcePolicy {
  const sourceId = input.repository.sourceId?.trim() ?? '';
  const effective = effectiveRepositorySourcePolicy(input.controllerHome, { sourceId });
  if (
    !input.controllerHome ||
    !input.repository.repoId ||
    !input.repository.activeCheckoutId ||
    input.classification.risk === 'readonly' ||
    !effective.persisted
  )
    return effective;

  const physical = selectRepositoryCheckout(
    getRepository(input.repository.repoId, input.controllerHome, { includeRemoved: true }),
    input.repository.activeCheckoutId,
  );
  if (physical.sourceId !== sourceId) {
    throw new Error('SOURCE_POLICY_EXECUTION_SOURCE_MISMATCH:' + input.repository.repoId);
  }
  const pinned = resolveRepositorySourcePinnedTarget(input.controllerHome, physical);
  if (!pinned) return effective;
  const selectedId = physical.activeCheckoutId;
  const exactPinned = physical.repoId === pinned.repoId && selectedId === pinned.activeCheckoutId;

  if (effective.mode === 'canonical') {
    if (!exactPinned) {
      throw new Error(
        'SOURCE_POLICY_TARGET_DENIED:' +
          physical.repoId +
          '/' +
          selectedId +
          ':expected=' +
          pinned.repoId +
          '/' +
          pinned.activeCheckoutId,
      );
    }
  } else {
    const isolated = isRepositoryManagedIsolation(input.controllerHome, physical);
    if (effective.mode === 'isolated' && !isolated) {
      throw new Error('SOURCE_POLICY_ISOLATED_CHECKOUT_REQUIRED:' + physical.sourceId);
    }
    if (effective.mode === 'adaptive' && !exactPinned && !isolated) {
      throw new Error('SOURCE_POLICY_TARGET_DENIED:' + physical.repoId + '/' + selectedId);
    }
  }

  if (
    effective.developmentBranch &&
    physical.checkouts.find((checkout) => checkout.checkoutId === selectedId)?.branch !== effective.developmentBranch &&
    effective.mode === 'canonical'
  ) {
    throw new Error('SOURCE_POLICY_BRANCH_DENIED:' + effective.developmentBranch);
  }
  return effective;
}

export function repositorySourcePolicySummary(
  controllerHome: string,
  repository: RepositoryRecord,
): Record<string, unknown> {
  const effective = effectiveRepositorySourcePolicy(controllerHome, repository);
  return {
    sourceId: repository.sourceId,
    mode: effective.mode,
    persisted: effective.persisted,
    ...(effective.revision ? { revision: effective.revision } : {}),
    ...(effective.pinnedTarget ? { pinnedTarget: effective.pinnedTarget } : {}),
    ...(effective.developmentBranch ? { developmentBranch: effective.developmentBranch } : {}),
  };
}

export function repositorySourceGroups(controllerHome: string): Array<Record<string, unknown>> {
  const groups = new Map<string, RepositoryRecord[]>();
  for (const repository of listRepositories(controllerHome)) {
    const sourceId = repository.sourceId;
    if (!sourceId) throw new Error('SOURCE_ID_BACKFILL_FAILED:' + repository.repoId);
    const rows = groups.get(sourceId) ?? [];
    rows.push(repository);
    groups.set(sourceId, rows);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([sourceId, repositories]) => {
      const representative = repositories[0]!;
      return {
        sourceId,
        displayName: representative.displayName,
        installationCount: repositories.length,
        policy: repositorySourcePolicySummary(controllerHome, representative),
        installations: repositories.map((repository) => ({
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          ...(repository.displayName !== representative.displayName ? { displayName: repository.displayName } : {}),
          canonicalRoot: repository.canonicalRoot,
        })),
      };
    });
}
