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

export type RepositoryCheckoutPolicyMode = 'canonical' | 'adaptive' | 'isolated' | 'current';

export interface SourcePinnedTarget {
  repoId: string;
  checkoutId: string;
  branch?: string;
}

type StoredSourcePinnedTargets = SourcePinnedTarget | SourcePinnedTarget[];

export interface RepositorySourcePolicy {
  schemaVersion: 1;
  sourceId: string;
  checkoutPolicy: {
    mode: RepositoryCheckoutPolicyMode;
  };
  /**
   * Per-Forge-instance canonical target authority.
   *
   * Legacy schema-v1 records store one SourcePinnedTarget. Multi-lane sources
   * store an array. Keeping both shapes lets existing records remain readable
   * without a migration while avoiding any "current checkout" authority.
   */
  pinnedTargets: Record<string, StoredSourcePinnedTargets>;
  /** Legacy/shared branch fallback for single-target records. */
  developmentBranch?: string;
}

export interface EffectiveRepositorySourcePolicy {
  sourceId: string;
  mode: RepositoryCheckoutPolicyMode;
  persisted: boolean;
  revision?: number;
  forgeInstanceId?: string;
  /** Present only when the current Forge instance has exactly one target. */
  pinnedTarget?: SourcePinnedTarget;
  /** Exact allowed canonical target set for the current Forge instance. */
  pinnedTargets?: SourcePinnedTarget[];
  /** Legacy/shared branch fallback. Target-specific branch wins when present. */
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

function normalizePinnedTarget(value: unknown): SourcePinnedTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('SOURCE_POLICY_PIN_INVALID');
  }
  const record = value as Record<string, unknown>;
  const repoId = typeof record.repoId === 'string' ? record.repoId.trim() : '';
  const checkoutId = typeof record.checkoutId === 'string' ? record.checkoutId.trim() : '';
  const branch = typeof record.branch === 'string' ? record.branch.trim() : '';
  if (!repoId || !checkoutId) throw new Error('SOURCE_POLICY_PIN_INVALID');
  return { repoId, checkoutId, ...(branch ? { branch } : {}) };
}

function normalizePinnedTargetSet(value: unknown): SourcePinnedTarget[] {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : [value];
  const unique = new Map<string, SourcePinnedTarget>();
  for (const candidate of raw) {
    const target = normalizePinnedTarget(candidate);
    unique.set(target.repoId + '/' + target.checkoutId, target);
  }
  return [...unique.values()];
}

function resolvePinnedTargetRecord(
  controllerHome: string,
  sourceId: string,
  target: SourcePinnedTarget,
): { target: SourcePinnedTarget; repository: RepositoryRecord } {
  const physical = getRepository(target.repoId, controllerHome, { includeRemoved: true });
  if (physical.sourceId !== sourceId) {
    throw new Error('SOURCE_POLICY_PIN_SOURCE_MISMATCH:' + target.repoId);
  }
  if (physical.removedAt || physical.enabled === false) {
    throw new Error('SOURCE_POLICY_PIN_REPOSITORY_UNAVAILABLE:' + target.repoId);
  }
  const selected = selectRepositoryCheckout(physical, target.checkoutId);
  const checkout = activeCheckout(selected, selected.activeCheckoutId);
  const requestedBranch = target.branch?.trim();
  if (requestedBranch && checkout.branch?.trim() !== requestedBranch) {
    throw new Error(
      'SOURCE_POLICY_PIN_BRANCH_MISMATCH:' +
        target.repoId +
        '/' +
        target.checkoutId +
        ':expected=' +
        requestedBranch +
        ':actual=' +
        (checkout.branch?.trim() || 'detached'),
    );
  }
  const branch = requestedBranch || checkout.branch?.trim() || undefined;
  return {
    target: {
      repoId: selected.repoId,
      checkoutId: selected.activeCheckoutId,
      ...(branch ? { branch } : {}),
    },
    repository: selected,
  };
}

function targetIdentity(target: SourcePinnedTarget): string {
  return target.repoId + '/' + target.checkoutId;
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
    return { sourceId: sourceId || '', mode: 'current', persisted: false };
  }
  const record = readRepositorySourcePolicy(controllerHome, sourceId);
  if (!record) return { sourceId, mode: 'current', persisted: false };
  const instance = readForgeInstanceIdentity(controllerHome);
  if (!instance) {
    throw new Error('SOURCE_POLICY_FORGE_INSTANCE_IDENTITY_REQUIRED:' + sourceId);
  }
  const pinnedTargets = normalizePinnedTargetSet(record.value.pinnedTargets[instance.instanceId]);
  return {
    sourceId,
    mode: record.value.checkoutPolicy.mode,
    persisted: true,
    revision: record.revision,
    forgeInstanceId: instance.instanceId,
    ...(pinnedTargets.length === 1 ? { pinnedTarget: pinnedTargets[0] } : {}),
    ...(pinnedTargets.length > 0 ? { pinnedTargets } : {}),
    developmentBranch: record.value.developmentBranch,
  };
}

export function writeRepositorySourcePolicy(input: {
  controllerHome: string;
  repository: RepositoryRecord;
  checkoutId?: string;
  targets?: SourcePinnedTarget[];
  mode: RepositoryCheckoutPolicyMode;
  developmentBranch?: string;
  expectedRevision?: number | null;
}): ControlPlaneRecord<RepositorySourcePolicy> {
  const sourceId = input.repository.sourceId?.trim();
  if (!sourceId) throw new Error('SOURCE_POLICY_SOURCE_ID_REQUIRED');
  const instance = readForgeInstanceIdentity(input.controllerHome);
  if (!instance) throw new Error('SOURCE_POLICY_FORGE_INSTANCE_IDENTITY_REQUIRED:' + sourceId);

  const explicitTargets = input.targets?.length ? input.targets : undefined;
  const checkoutId = input.checkoutId?.trim() ?? '';
  if (explicitTargets && checkoutId) throw new Error('SOURCE_POLICY_TARGET_INPUT_CONFLICT');
  if (!explicitTargets && !checkoutId) throw new Error('SOURCE_POLICY_TARGET_REQUIRED');

  const requestedTargets: SourcePinnedTarget[] = explicitTargets
    ? explicitTargets
    : [
        {
          repoId: input.repository.repoId,
          checkoutId,
          ...(input.developmentBranch?.trim() ? { branch: input.developmentBranch.trim() } : {}),
        },
      ];
  const validatedTargets = requestedTargets.map(
    (target) => resolvePinnedTargetRecord(input.controllerHome, sourceId, target).target,
  );
  const uniqueTargets = new Map<string, SourcePinnedTarget>();
  for (const target of validatedTargets) uniqueTargets.set(targetIdentity(target), target);
  const targetSet = [...uniqueTargets.values()];
  if (targetSet.length === 0) throw new Error('SOURCE_POLICY_TARGET_REQUIRED');

  const current = readRepositorySourcePolicy(input.controllerHome, sourceId);
  const pinnedTargets = { ...(current?.value.pinnedTargets ?? {}) };
  pinnedTargets[instance.instanceId] = targetSet.length === 1 ? targetSet[0]! : targetSet;
  const developmentBranch =
    input.developmentBranch?.trim() ||
    (targetSet.length === 1 ? targetSet[0]?.branch || input.repository.defaultBranch?.trim() || undefined : undefined);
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

export function resolveRepositorySourcePinnedTargets(
  controllerHome: string,
  repository: RepositoryRecord,
): RepositoryRecord[] {
  const effective = effectiveRepositorySourcePolicy(controllerHome, repository);
  if (!effective.persisted) return [];
  const targets = effective.pinnedTargets ?? [];
  if (targets.length === 0) {
    throw new Error(
      'SOURCE_POLICY_PIN_REQUIRED:' + repository.sourceId + ':' + (effective.forgeInstanceId ?? 'unknown'),
    );
  }
  return targets.map(
    (target) => resolvePinnedTargetRecord(controllerHome, repository.sourceId ?? '', target).repository,
  );
}

export function resolveRepositorySourcePinnedTarget(
  controllerHome: string,
  repository: RepositoryRecord,
): RepositoryRecord | undefined {
  const effective = effectiveRepositorySourcePolicy(controllerHome, repository);
  if (!effective.persisted) return undefined;
  const targets = effective.pinnedTargets ?? [];
  if (targets.length === 0) {
    throw new Error(
      'SOURCE_POLICY_PIN_REQUIRED:' + repository.sourceId + ':' + (effective.forgeInstanceId ?? 'unknown'),
    );
  }
  const exactIndex = targets.findIndex(
    (target) => target.repoId === repository.repoId && target.checkoutId === repository.activeCheckoutId,
  );
  if (exactIndex >= 0) {
    return resolvePinnedTargetRecord(controllerHome, repository.sourceId ?? '', targets[exactIndex]!).repository;
  }
  if (targets.length === 1) {
    return resolvePinnedTargetRecord(controllerHome, repository.sourceId ?? '', targets[0]!).repository;
  }
  throw new Error('SOURCE_POLICY_PIN_AMBIGUOUS:' + repository.sourceId + ':' + targets.length);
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
  const selectedId = physical.activeCheckoutId;
  const targets = effective.pinnedTargets ?? [];
  if (targets.length === 0) {
    throw new Error('SOURCE_POLICY_PIN_REQUIRED:' + physical.sourceId + ':' + (effective.forgeInstanceId ?? 'unknown'));
  }
  const exactPinned = targets.find((target) => target.repoId === physical.repoId && target.checkoutId === selectedId);

  if (effective.mode === 'canonical') {
    if (!exactPinned) {
      throw new Error(
        'SOURCE_POLICY_TARGET_DENIED:' +
          physical.repoId +
          '/' +
          selectedId +
          ':expected=' +
          targets.map(targetIdentity).join(','),
      );
    }
  } else if (effective.mode !== 'current') {
    // 'current' intentionally has no fixed pinned target: the active checkout
    // IS authoritative by definition, so there is nothing to compare it against
    // here. The isolation gate in repository-tool-dispatch.ts is what keeps
    // 'current' from silently escaping to a new worktree.
    const isolated = isRepositoryManagedIsolation(input.controllerHome, physical);
    if (effective.mode === 'isolated' && !isolated) {
      throw new Error('SOURCE_POLICY_ISOLATED_CHECKOUT_REQUIRED:' + physical.sourceId);
    }
    if (effective.mode === 'adaptive' && !exactPinned && !isolated) {
      throw new Error('SOURCE_POLICY_TARGET_DENIED:' + physical.repoId + '/' + selectedId);
    }
  }

  const selectedCheckout = physical.checkouts.find((checkout) => checkout.checkoutId === selectedId);
  const expectedBranch = exactPinned?.branch ?? effective.developmentBranch;
  if (expectedBranch && selectedCheckout?.branch !== expectedBranch && effective.mode === 'canonical') {
    throw new Error('SOURCE_POLICY_BRANCH_DENIED:' + expectedBranch);
  }
  return effective;
}

export function repositorySourcePolicySummary(
  controllerHome: string,
  repository: RepositoryRecord,
): Record<string, unknown> {
  const effective = effectiveRepositorySourcePolicy(controllerHome, repository);
  const targets = effective.pinnedTargets ?? [];
  return {
    sourceId: repository.sourceId,
    mode: effective.mode,
    persisted: effective.persisted,
    ...(effective.revision ? { revision: effective.revision } : {}),
    ...(targets.length === 1 ? { pinnedTarget: targets[0] } : {}),
    ...(targets.length > 1 ? { pinnedTargets: targets } : {}),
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
