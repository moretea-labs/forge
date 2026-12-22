import {
  listAllControlPlaneRecordsWithinTransaction,
  listControlPlaneAuditEvents,
  listControlPlaneRecords,
  listControlPlaneRecordsWithinTransaction,
  readControlPlaneRecord,
  readControlPlaneRecordWithinTransaction,
  withControlPlaneReadDatabase,
  withControlPlaneTransaction,
  writeControlPlaneRecordWithinTransaction,
  type ControlPlaneRecord,
  type SqliteDatabase,
} from './sqlite-store';
import {
  applySemanticInverseChange,
  createSemanticInverseChange,
  type SemanticInverseChangeRecord,
} from './semantic-change';
import { createHash } from 'node:crypto';
import {
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_STATE_TRANSITIONS,
  type RequirementPriority,
  type RequirementState,
} from '../../../../packages/kernel/goal/api/index';
import type { ProjectIdentity, ProjectPlacement } from '../../../../packages/kernel/identity/api/index';
import {
  bindProjectRootRequirementWithinTransaction,
  PROJECT_PLACEMENT_NAMESPACE,
  PROJECT_SEMANTIC_NAMESPACE,
} from '../workspace/workspace-store';
import { publishProjectBroadcast } from '../project-broadcast';
import {
  collectDescendantRootUpdatesWithinTransaction,
  resolveActiveProjectIdentityWithinTransaction,
  resolveProjectIdForRequirementWithinTransaction,
  resolveRequirementParentHierarchyWithinTransaction,
} from './requirement-hierarchy';
import {
  findRequirementIdByAuditRefWithinTransaction,
  listDirectChildRequirementIdsWithinTransaction,
  syncRequirementIndexesWithinTransaction,
} from './requirement-indexes';
import { RequirementAlreadyExistsError } from './requirement-errors';
export { RequirementAlreadyExistsError };
export {
  listActiveRootRequirements,
  resolveRequirementAncestry,
  type RequirementAncestorNode,
  type RequirementAncestryView,
} from './requirement-hierarchy';
export {
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_STATES,
  type RequirementPriority,
  type RequirementState,
} from '../../../../packages/kernel/goal/api/index';

import type { Requirement, RequirementStoreOptions } from './requirement-types';
export type { Requirement, RequirementStoreOptions };
import {
  boundedRequirementStrings as bounded,
  classifyRequirementSpecChange,
  currentRequirementSemanticRevision,
  currentRequirementSpecRevision,
  isLegacyMachineRequirementWait,
  normalizeRequirementDependencies,
  normalizeRequirementId as id,
  normalizeRequirementLegacyAliases,
  normalizeRequirementRevisionRecord,
  requirementRevisionKey,
  requirementRevisionRecordFromView,
  requirementSemanticView,
  semanticRequirementState,
  type RequirementRevisionRecord,
  type RequirementSemanticView,
  type RequirementSpecChangeClassification,
  type CreateRequirementInput,
  type ReviseRequirementSemanticInput,
  type SemanticRequirementState,
} from './requirement-semantics';
export {
  classifyRequirementSpecChange,
  currentRequirementSemanticRevision,
  currentRequirementSpecRevision,
  isLegacyMachineRequirementWait,
  normalizeRequirementDependencies,
  requirementSemanticView,
  semanticRequirementState,
  type RequirementRevisionRecord,
  type RequirementSemanticView,
  type RequirementSpecChangeClassification,
  type CreateRequirementInput,
  type ReviseRequirementSemanticInput,
  type SemanticRequirementState,
};
import {
  deleteRequirement,
  normalizeLifecycleRequirementId,
  prepareArchivedRequirement,
  prepareUnarchivedRequirement,
  PRUNABLE_RUNTIME_HISTORY_NAMESPACES,
  pruneHistoricalRuntimeRecords,
  selectPrunableCompletedRequirements,
  type DeleteRequirementResult,
  type PruneCompletedRequirementsInput,
  type PruneCompletedRequirementsResult,
  type PruneHistoricalRuntimeResult,
} from './requirement-lifecycle';

const NAMESPACE = 'requirement';
const REVISION_NAMESPACE = 'requirement_revision';
const CHANGE_NAMESPACE = 'requirement_change';
const SCOPE = 'controller';
const SCHEMA_VERSION = 1;

/** A repository-bound task must honor the status of its existing Project placement. */
function assertRepositoryProjectAcceptsTask(database: SqliteDatabase, repoId: string): void {
  const placements = listControlPlaneRecordsWithinTransaction<ProjectPlacement>(database, {
    namespace: PROJECT_PLACEMENT_NAMESPACE,
    limit: 1_000,
  });
  if (placements.length >= 1_000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
  const projectIds = new Set(
    placements.filter(({ value }) => value.repositoryId === repoId).map(({ value }) => value.projectId),
  );
  if (!projectIds.size) return;
  const projects = listControlPlaneRecordsWithinTransaction<ProjectIdentity>(database, {
    namespace: PROJECT_SEMANTIC_NAMESPACE,
    limit: 1_000,
  });
  if (projects.length >= 1_000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
  for (const projectId of projectIds) {
    const project = projects.find(({ value }) => value.projectId === projectId)?.value;
    if (!project) throw new Error(`PROJECT_PLACEMENT_IDENTITY_UNRESOLVED:${projectId}`);
    if (project.status === 'archived') throw new Error(`REQUIREMENT_PROJECT_ARCHIVED:${projectId}`);
  }
}

/** Startup-only format conversion in the existing Requirement owner. The old
 * acceptance remains immutable provenance, never a second completion authority.
 * Recovery snapshots the complete database before activation; this transaction
 * also rolls back every row and audit entry together on any failure.
 */
export function normalizeLegacyRequirementAcceptance(options: RequirementStoreOptions): number {
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    let normalized = 0;
    for (const record of listAllControlPlaneRecordsWithinTransaction<Requirement & { semanticAcceptance?: unknown }>(
      database,
      { namespace: NAMESPACE, scope: SCOPE },
    )) {
      const value = record.value;
      if (
        value.state !== 'done' ||
        (value.acceptedEvidenceRefs?.length ?? 0) > 0 ||
        (value.remainingWork?.length ?? 0) > 0
      )
        continue;
      const acceptance = value.semanticAcceptance;
      if (!acceptance || typeof acceptance !== 'object' || Array.isArray(acceptance)) continue;
      const legacy = acceptance as Record<string, unknown>;
      if (
        typeof legacy.reviewer !== 'string' ||
        !legacy.reviewer.trim() ||
        typeof legacy.rationale !== 'string' ||
        !legacy.rationale.trim() ||
        typeof legacy.acceptedAt !== 'string' ||
        !Number.isFinite(Date.parse(legacy.acceptedAt)) ||
        !Array.isArray(legacy.planIds) ||
        !legacy.planIds.every((planId) => typeof planId === 'string' && planId.trim())
      )
        continue;
      const digest = createHash('sha256')
        .update(JSON.stringify({ requirementId: value.requirementId, acceptance }))
        .digest('hex');
      const updated = {
        ...value,
        remainingWork: [],
        acceptedEvidenceRefs: [`requirement:${value.requirementId}:legacy-acceptance:sha256:${digest}`],
      };
      // This is a representation upgrade, not a semantic revision. Keep both
      // record and authored revision/timestamps, state, and original provenance.
      const statement = database.prepare(
        'UPDATE control_plane_records SET payload = ? WHERE namespace = ? AND scope = ? AND record_key = ? AND revision = ?',
      );
      try {
        statement.run(JSON.stringify(updated), NAMESPACE, SCOPE, record.key, record.revision);
      } finally {
        statement.finalize?.();
      }
      const audit = database.prepare(
        'INSERT INTO control_plane_audit(namespace,scope,record_key,action,revision,occurred_at) VALUES (?,?,?,?,?,?)',
      );
      try {
        audit.run(
          NAMESPACE,
          SCOPE,
          record.key,
          'requirement_legacy_acceptance_normalized_v1',
          record.revision,
          nowIso(options),
        );
      } finally {
        audit.finalize?.();
      }
      normalized++;
    }
    return normalized;
  });
}

function nowIso(options: RequirementStoreOptions): string {
  return options.now?.() ?? new Date().toISOString();
}

function repositoryId(value: unknown): string | undefined {
  const normalized = String(value ?? '').trim();
  return normalized ? normalized.slice(0, 256) : undefined;
}

function normalizePriority(value: unknown): RequirementPriority | undefined {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!normalized) return undefined;
  if (!(REQUIREMENT_PRIORITIES as readonly string[]).includes(normalized))
    throw new Error('REQUIREMENT_PRIORITY_INVALID');
  return normalized as RequirementPriority;
}

function normalizeAssignee(value: unknown): string | undefined {
  const normalized = String(value ?? '').trim();
  if (normalized.length > 160) throw new Error('REQUIREMENT_ASSIGNEE_INVALID');
  return normalized || undefined;
}

function reconstructRequirementRevisionWithinTransaction(
  database: SqliteDatabase,
  requirementId: string,
  targetRevision: number,
): RequirementRevisionRecord | undefined {
  const archived = readControlPlaneRecordWithinTransaction<RequirementRevisionRecord>(
    database,
    REVISION_NAMESPACE,
    SCOPE,
    requirementRevisionKey(requirementId, targetRevision),
  )?.value;
  if (archived) return normalizeRequirementRevisionRecord(archived);

  const current = readControlPlaneRecordWithinTransaction<Requirement>(database, NAMESPACE, SCOPE, requirementId);
  if (!current) return undefined;
  const currentRevision = currentRequirementSemanticRevision(current.value);
  if (targetRevision >= currentRevision) return undefined;

  let view = requirementSemanticView(current.value);
  for (let revision = currentRevision - 1; revision >= targetRevision; revision -= 1) {
    const change = readControlPlaneRecordWithinTransaction<SemanticInverseChangeRecord>(
      database,
      CHANGE_NAMESPACE,
      SCOPE,
      requirementRevisionKey(requirementId, revision),
    )?.value;
    if (!change || change.revision !== revision || change.nextRevision !== revision + 1) return undefined;
    view = applySemanticInverseChange(
      view as unknown as Record<string, unknown>,
      change,
    ) as unknown as RequirementSemanticView;
    if (revision === targetRevision) return requirementRevisionRecordFromView(view, change.recordedAt);
  }
  return undefined;
}

function readWithin(database: SqliteDatabase, requirementId: string): ControlPlaneRecord<Requirement> | undefined {
  return readControlPlaneRecordWithinTransaction(database, NAMESPACE, SCOPE, requirementId);
}

function assertUniqueRequirementLegacyAliasesWithinTransaction(
  database: SqliteDatabase,
  requirementId: string,
  aliases: readonly string[],
): void {
  if (aliases.length === 0) return;
  const requested = new Set(aliases);
  const existing = listAllControlPlaneRecordsWithinTransaction<Requirement>(database, {
    namespace: NAMESPACE,
    scope: SCOPE,
  });
  for (const record of existing) {
    if (record.value.requirementId === requirementId) continue;
    const conflict = (record.value.legacyAliases ?? []).find((alias) => requested.has(alias));
    if (conflict) throw new Error(`REQUIREMENT_LEGACY_ALIAS_CONFLICT:${conflict}:${record.value.requirementId}`);
  }
}

function assertRequirementDependenciesWithinTransaction(
  database: SqliteDatabase,
  requirementId: string,
  dependencies: readonly string[],
): void {
  const visited = new Set<string>();
  const pending = [...dependencies];
  while (pending.length > 0) {
    const dependencyId = pending.pop()!;
    if (dependencyId === requirementId) throw new Error(`REQUIREMENT_DEPENDENCY_CYCLE:${requirementId}`);
    if (visited.has(dependencyId)) continue;
    visited.add(dependencyId);
    const dependency = readWithin(database, dependencyId);
    if (!dependency) throw new Error(`REQUIREMENT_DEPENDENCY_NOT_FOUND:${dependencyId}`);
    if (dependency.value.state === 'cancelled') throw new Error(`REQUIREMENT_DEPENDENCY_CANCELLED:${dependencyId}`);
    pending.push(...(dependency.value.dependsOnRequirementIds ?? []));
  }
}

export function readRequirement(
  options: RequirementStoreOptions,
  requirementId: string,
): ControlPlaneRecord<Requirement> | undefined {
  return readControlPlaneRecord<Requirement>(options.controllerHome, NAMESPACE, SCOPE, id(requirementId));
}

/** Read the canonical Requirement row using an existing Control Plane write transaction. */
export function readRequirementWithinTransaction(
  database: SqliteDatabase,
  requirementId: string,
): ControlPlaneRecord<Requirement> | undefined {
  return readWithin(database, id(requirementId));
}

export function listRequirements(options: RequirementStoreOptions, limit = 500): ControlPlaneRecord<Requirement>[] {
  return listControlPlaneRecords<Requirement>(options.controllerHome, {
    namespace: NAMESPACE,
    scope: SCOPE,
    limit,
  });
}

/** Exact historical lookup, independent of global revision-list limits. */
export function getRequirementRevisionRecord(
  options: RequirementStoreOptions,
  requirementId: string,
  revision: number,
): RequirementRevisionRecord | undefined {
  if (!Number.isInteger(revision) || revision < 1) return undefined;
  const normalizedId = id(requirementId);
  return withControlPlaneReadDatabase(options.controllerHome, (database) =>
    reconstructRequirementRevisionWithinTransaction(database, normalizedId, revision),
  );
}

export function listRequirementRevisionRecords(
  options: RequirementStoreOptions,
  requirementId?: string,
  limit = 200,
): RequirementRevisionRecord[] {
  const normalizedId = requirementId ? id(requirementId) : undefined;
  const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 1000));
  const records = normalizedId
    ? withControlPlaneReadDatabase(options.controllerHome, (database) => {
        const current = readControlPlaneRecordWithinTransaction<Requirement>(database, NAMESPACE, SCOPE, normalizedId);
        const latestArchivedRevision = (current?.value.semanticRevision ?? 1) - 1;
        const revisions: RequirementRevisionRecord[] = [];
        for (let revision = latestArchivedRevision; revision >= 1 && revisions.length < boundedLimit; revision--) {
          const archived = reconstructRequirementRevisionWithinTransaction(database, normalizedId, revision);
          if (archived) revisions.push(archived);
        }
        return revisions;
      })
    : listControlPlaneRecords<RequirementRevisionRecord>(options.controllerHome, {
        namespace: REVISION_NAMESPACE,
        scope: SCOPE,
        limit: boundedLimit,
      }).map((record) => record.value);
  return records.map(normalizeRequirementRevisionRecord).sort((left, right) => right.revision - left.revision);
}

export function listRequirementActivityEvents(options: RequirementStoreOptions, requirementId: string, limit = 20) {
  return listControlPlaneAuditEvents(options.controllerHome, {
    namespace: NAMESPACE,
    scope: SCOPE,
    key: id(requirementId),
    limit,
  });
}

/** Persist the same canonical semantic history for normal edits and structural-only migration. */
function writeRequirementSemanticRevisionWithinTransaction(
  database: SqliteDatabase,
  current: ControlPlaneRecord<Requirement>,
  updated: Requirement,
  at: string,
): ControlPlaneRecord<Requirement> {
  const semanticRevision = currentRequirementSemanticRevision(current.value);
  const revisionKey = requirementRevisionKey(updated.requirementId, semanticRevision);
  if (
    !readControlPlaneRecordWithinTransaction<SemanticInverseChangeRecord>(
      database,
      CHANGE_NAMESPACE,
      SCOPE,
      revisionKey,
    )
  ) {
    const previousView = requirementSemanticView(current.value);
    const nextView = requirementSemanticView(updated);
    const change = createSemanticInverseChange(
      previousView as unknown as Record<string, unknown>,
      nextView as unknown as Record<string, unknown>,
      { revision: semanticRevision, nextRevision: semanticRevision + 1, recordedAt: at },
    );
    writeControlPlaneRecordWithinTransaction(database, {
      namespace: CHANGE_NAMESPACE,
      scope: SCOPE,
      key: revisionKey,
      schemaVersion: 1,
      value: change,
      action: 'requirement_semantic_change_recorded',
      expectedRevision: null,
    });
  }
  const written = writeControlPlaneRecordWithinTransaction(database, {
    namespace: NAMESPACE,
    scope: SCOPE,
    key: updated.requirementId,
    schemaVersion: SCHEMA_VERSION,
    value: updated,
    action: 'requirement_semantic_revised',
    expectedRevision: current.revision,
  });
  syncRequirementIndexesWithinTransaction(database, written.value);
  return written;
}

const MAX_SPEC_RECONCILE_PROPAGATION = 200;

/**
 * Mark open direct children and direct dependents for explicit reconciliation
 * after a substantive spec change. Never rewrites downstream goals, criteria,
 * semanticRevision, or specRevision.
 */
function propagateSpecReconcileWithinTransaction(
  database: SqliteDatabase,
  source: Requirement,
  changedSpecFields: readonly string[],
  at: string,
): { impactedIds: string[]; projectId?: string } {
  if (changedSpecFields.length === 0) return { impactedIds: [] };
  const sourceId = source.requirementId;
  const sourceSpecRevision = currentRequirementSpecRevision(source);
  const directChildIdSet = new Set(listDirectChildRequirementIdsWithinTransaction(database, sourceId));
  const impactedIds = new Set<string>();
  const all = listAllControlPlaneRecordsWithinTransaction<Requirement>(database, {
    namespace: NAMESPACE,
    scope: SCOPE,
  });
  for (const record of all) {
    const req = record.value;
    if (req.requirementId === sourceId || req.state === 'done' || req.state === 'cancelled') continue;
    if (directChildIdSet.has(req.requirementId) || (req.dependsOnRequirementIds ?? []).includes(sourceId)) {
      impactedIds.add(req.requirementId);
      if (impactedIds.size >= MAX_SPEC_RECONCILE_PROPAGATION) break;
    }
  }

  const reason = `Upstream ${sourceId} spec r${sourceSpecRevision} changed: ${changedSpecFields.join(', ')}`;
  const flaggedIds: string[] = [];
  for (const targetId of impactedIds) {
    if (targetId === sourceId) continue;
    if (flaggedIds.length >= MAX_SPEC_RECONCILE_PROPAGATION) break;
    const target = readWithin(database, targetId);
    if (!target) continue;
    if (target.value.state === 'done' || target.value.state === 'cancelled') continue;
    const updated: Requirement = {
      ...target.value,
      needsAttention: true,
      reconcileRequired: true,
      reconcileReason: reason.slice(0, 500),
      reconcileSourceRequirementId: sourceId,
      reconcileSourceSpecRevision: sourceSpecRevision,
      revision: target.value.revision + 1,
      updatedAt: at,
    };
    writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: targetId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: 'requirement_spec_change_propagated',
      expectedRevision: target.revision,
    });
    syncRequirementIndexesWithinTransaction(database, updated);
    flaggedIds.push(targetId);
  }
  const projectId = resolveProjectIdForRequirementWithinTransaction(database, source);
  return { impactedIds: flaggedIds, ...(projectId ? { projectId } : {}) };
}

export function reviseRequirementSemantic(
  options: RequirementStoreOptions,
  requirementIdInput: string,
  input: ReviseRequirementSemanticInput,
): Requirement {
  const requirementId = id(requirementIdInput);
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1)
    throw new Error('REQUIREMENT_EXPECTED_REVISION_INVALID');
  let pendingBroadcast:
    | { projectId: string; source: Requirement; changedSpecFields: string[]; impactedIds: string[]; at: string }
    | undefined;
  const result = withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readWithin(database, requirementId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${requirementId}`);
    const semanticRevision = currentRequirementSemanticRevision(current.value);
    if (semanticRevision !== input.expectedRevision) {
      throw new Error(
        `REQUIREMENT_REVISION_CONFLICT:${requirementId}:expected=${input.expectedRevision}:actual=${semanticRevision}`,
      );
    }
    const requestedRepoId = repositoryId(input.repoId);
    if (requestedRepoId && current.value.projectId)
      throw new Error(`REQUIREMENT_PROJECT_REPOSITORY_PLACEMENT_CONFLICT:${requirementId}`);
    if (requestedRepoId && current.value.repoId && current.value.repoId !== requestedRepoId) {
      throw new Error(
        `REQUIREMENT_REPOSITORY_CONFLICT:${requirementId}:existing=${current.value.repoId}:requested=${requestedRepoId}`,
      );
    }
    if (requestedRepoId && !current.value.repoId) assertRepositoryProjectAcceptsTask(database, requestedRepoId);
    const detachingToRoot = input.parentRequirementId === null;
    const requestedParentRequirementId =
      input.parentRequirementId === undefined || input.parentRequirementId === null
        ? undefined
        : id(input.parentRequirementId);
    if ((input.isProjectRoot || input.isRoot) && requestedParentRequirementId)
      throw new Error('REQUIREMENT_HIERARCHY_ROOT_PARENT_CONFLICT');
    let nextParentRequirementId = current.value.parentRequirementId;
    let nextRootRequirementId = current.value.rootRequirementId;
    let projectRootToBind: string | undefined;
    if (input.isProjectRoot) {
      if (
        !input.allowReparent &&
        (nextParentRequirementId || (nextRootRequirementId && nextRootRequirementId !== requirementId))
      ) {
        throw new Error(`REQUIREMENT_HIERARCHY_ROOT_IMMUTABLE:${requirementId}`);
      }
      const projectId = resolveProjectIdForRequirementWithinTransaction(database, {
        projectId: current.value.projectId,
        repoId: requestedRepoId ?? current.value.repoId,
      });
      if (!projectId) throw new Error(`REQUIREMENT_PROJECT_ROOT_REQUIRES_PROJECT:${requirementId}`);
      const project = resolveActiveProjectIdentityWithinTransaction(database, projectId);
      if (project.value.rootRequirementId && project.value.rootRequirementId !== requirementId) {
        throw new Error(`PROJECT_ROOT_REQUIREMENT_ALREADY_BOUND:${projectId}:${project.value.rootRequirementId}`);
      }
      nextParentRequirementId = undefined;
      nextRootRequirementId = requirementId;
      projectRootToBind = projectId;
    } else if (input.isRoot || detachingToRoot) {
      if (nextParentRequirementId && !input.allowReparent) {
        throw new Error(`REQUIREMENT_PARENT_IMMUTABLE:${requirementId}`);
      }
      nextParentRequirementId = undefined;
      nextRootRequirementId = requirementId;
    } else if (requestedParentRequirementId) {
      if (!input.allowReparent && nextParentRequirementId && nextParentRequirementId !== requestedParentRequirementId) {
        throw new Error(`REQUIREMENT_PARENT_IMMUTABLE:${requirementId}`);
      }
      if (!input.allowReparent && nextRootRequirementId && !nextParentRequirementId) {
        throw new Error(`REQUIREMENT_HIERARCHY_ROOT_IMMUTABLE:${requirementId}`);
      }
      const hierarchy = resolveRequirementParentHierarchyWithinTransaction(database, {
        requirementId,
        repoId: requestedRepoId ?? current.value.repoId,
        projectId: current.value.projectId,
        parentRequirementId: requestedParentRequirementId,
      });
      nextParentRequirementId = hierarchy.parentRequirementId;
      nextRootRequirementId = hierarchy.rootRequirementId;
    }
    const hierarchyChanged =
      nextParentRequirementId !== current.value.parentRequirementId ||
      nextRootRequirementId !== current.value.rootRequirementId;
    // Structural attachment or explicit CAS reparenting preserves IDs, history,
    // acceptance evidence, and dependencies while atomically propagating roots.
    const hierarchyOnlyAttachment =
      (requestedParentRequirementId !== undefined || detachingToRoot || Boolean(input.isRoot)) &&
      !input.isProjectRoot &&
      (!requestedRepoId || requestedRepoId === current.value.repoId) &&
      Object.entries(input).every(
        ([key, value]) =>
          value === undefined ||
          ['expectedRevision', 'repoId', 'parentRequirementId', 'isProjectRoot', 'isRoot', 'allowReparent'].includes(
            key,
          ),
      );
    if (hierarchyOnlyAttachment) {
      if (!hierarchyChanged) return current.value;
      const at = nowIso(options);
      const isTerminal = current.value.state === 'done' || current.value.state === 'cancelled';
      const updated: Requirement = {
        ...current.value,
        parentRequirementId: nextParentRequirementId,
        rootRequirementId: nextRootRequirementId,
        semanticRevision: semanticRevision + 1,
        specRevision: isTerminal
          ? currentRequirementSpecRevision(current.value)
          : currentRequirementSpecRevision(current.value) + 1,
        semanticUpdatedAt: at,
        revision: current.value.revision + 1,
        updatedAt: at,
      };
      const specDiff = isTerminal
        ? { isSubstantive: false, changedSpecFields: [] as string[] }
        : classifyRequirementSpecChange(current.value, updated);
      const written = writeRequirementSemanticRevisionWithinTransaction(database, current, updated, at).value;
      if (specDiff.isSubstantive) {
        const propagated = propagateSpecReconcileWithinTransaction(database, written, specDiff.changedSpecFields, at);
        if (propagated.projectId && propagated.impactedIds.length > 0) {
          pendingBroadcast = {
            projectId: propagated.projectId,
            source: written,
            changedSpecFields: specDiff.changedSpecFields,
            impactedIds: propagated.impactedIds,
            at,
          };
        }
      }
      if (nextRootRequirementId) {
        collectDescendantRootUpdatesWithinTransaction(
          database,
          requirementId,
          nextRootRequirementId,
          at,
          (child, nextRoot, updatedAt) => {
            const propagated = {
              ...child.value,
              rootRequirementId: nextRoot,
              revision: child.value.revision + 1,
              updatedAt,
            } as Requirement;
            writeControlPlaneRecordWithinTransaction(database, {
              namespace: NAMESPACE,
              scope: SCOPE,
              key: child.value.requirementId,
              schemaVersion: SCHEMA_VERSION,
              value: propagated,
              action: 'requirement_hierarchy_root_propagated',
              expectedRevision: child.revision,
            });
            syncRequirementIndexesWithinTransaction(database, propagated);
          },
        );
      }
      return written;
    }
    const currentDependencies = [...(current.value.dependsOnRequirementIds ?? [])];
    const dependsOnRequirementIds =
      input.dependsOnRequirementIds === undefined
        ? currentDependencies
        : normalizeRequirementDependencies(input.dependsOnRequirementIds);
    const normalizedCurrentDependencies = [...currentDependencies].sort((left, right) => left.localeCompare(right));
    const dependenciesChanged =
      input.dependsOnRequirementIds !== undefined &&
      (dependsOnRequirementIds.length !== normalizedCurrentDependencies.length ||
        dependsOnRequirementIds.some((dependencyId, index) => dependencyId !== normalizedCurrentDependencies[index]));
    if (dependenciesChanged) {
      assertRequirementDependenciesWithinTransaction(database, requirementId, dependsOnRequirementIds);
    }
    const legacyAliases =
      input.legacyAliases === undefined
        ? [...(current.value.legacyAliases ?? [])]
        : normalizeRequirementLegacyAliases(input.legacyAliases);
    if (input.legacyAliases !== undefined) {
      assertUniqueRequirementLegacyAliasesWithinTransaction(database, requirementId, legacyAliases);
    }
    const requestedState = input.state;
    const semanticStatus: RequirementState | undefined =
      requestedState === 'completed'
        ? 'done'
        : requestedState === 'cancelled'
          ? 'cancelled'
          : requestedState === 'open'
            ? 'active'
            : undefined;
    const requestedStatus = input.status;
    if (semanticStatus && requestedStatus && semanticStatus !== requestedStatus) {
      throw new Error(`REQUIREMENT_STATE_INPUT_CONFLICT:${requirementId}:${semanticStatus}!=${requestedStatus}`);
    }
    const legacyState: RequirementState = requestedStatus ?? semanticStatus ?? current.value.state;
    const currentTerminal = current.value.state === 'done' || current.value.state === 'cancelled';
    if (requestedState === 'open' && currentTerminal) {
      throw new Error(`REQUIREMENT_SEMANTIC_REOPEN_FORBIDDEN:${requirementId}:${current.value.state}`);
    }
    if (requestedState && currentTerminal && semanticStatus !== current.value.state) {
      throw new Error(
        `REQUIREMENT_SEMANTIC_TERMINAL_TRANSITION_FORBIDDEN:${requirementId}:${current.value.state}->${legacyState}`,
      );
    }
    if (requestedStatus && currentTerminal && requestedStatus !== current.value.state) {
      throw new Error(
        `REQUIREMENT_STATUS_TERMINAL_TRANSITION_FORBIDDEN:${requirementId}:${current.value.state}->${requestedStatus}`,
      );
    }
    if (currentTerminal) {
      throw new Error(`REQUIREMENT_SEMANTIC_TERMINAL_IMMUTABLE:${requirementId}:${current.value.state}`);
    }
    if (
      requestedStatus &&
      requestedStatus !== 'done' &&
      !REQUIREMENT_STATE_TRANSITIONS[current.value.state].includes(requestedStatus)
    ) {
      throw new Error(`REQUIREMENT_STATE_TRANSITION_INVALID:${current.value.state} -> ${requestedStatus}`);
    }
    const at = nowIso(options);
    const remainingWork =
      input.remainingWork === undefined ? [...(current.value.remainingWork ?? [])] : bounded(input.remainingWork, 50);
    const acceptedEvidenceRefs =
      input.acceptedEvidenceRefs === undefined
        ? [...(current.value.acceptedEvidenceRefs ?? [])]
        : bounded(input.acceptedEvidenceRefs, 100, 512);
    if (legacyState === 'done' && (remainingWork.length > 0 || acceptedEvidenceRefs.length === 0)) {
      throw new Error(`REQUIREMENT_SEMANTIC_ACCEPTANCE_EVIDENCE_REQUIRED:${requirementId}`);
    }
    // Old rows may contain the former acceptance marker. Requirement-first
    // completion is now represented only by state + accepted evidence.
    const currentValue = { ...current.value } as Requirement & { semanticAcceptance?: unknown };
    delete currentValue.semanticAcceptance;
    const title = input.title === undefined ? current.value.title : String(input.title).trim().slice(0, 500);
    const outcomeStatement =
      input.outcomeStatement === undefined
        ? current.value.outcomeStatement
        : String(input.outcomeStatement).trim().slice(0, 2_000);
    if (!title || !outcomeStatement) throw new Error('REQUIREMENT_CONTENT_REQUIRED');
    const updated: Requirement = {
      ...currentValue,
      ...(requestedRepoId && !current.value.repoId ? { repoId: requestedRepoId } : {}),
      priority: input.priority === undefined ? current.value.priority : normalizePriority(input.priority),
      assignee: input.assignee === undefined ? current.value.assignee : normalizeAssignee(input.assignee),
      title,
      outcomeStatement,
      acceptanceCriteria:
        input.acceptanceCriteria === undefined
          ? [...current.value.acceptanceCriteria]
          : bounded(input.acceptanceCriteria, 50),
      requiredDeliveryReferences:
        input.requiredDeliveryReferences === undefined
          ? [...current.value.requiredDeliveryReferences]
          : bounded(input.requiredDeliveryReferences, 50),
      progressSummary:
        input.progressSummary === undefined
          ? (current.value.progressSummary ?? '')
          : String(input.progressSummary).trim().slice(0, 2_000),
      remainingWork,
      acceptedEvidenceRefs,
      dependsOnRequirementIds,
      legacyAliases,
      ...(hierarchyChanged
        ? { parentRequirementId: nextParentRequirementId, rootRequirementId: nextRootRequirementId }
        : {}),
      state: legacyState,
      ...(requestedState && !(input.reconcileRequired ?? current.value.reconcileRequired) ? { needsAttention: false } : {}),
      semanticRevision: semanticRevision + 1,
      semanticUpdatedAt: at,
      revision: current.value.revision + 1,
      updatedAt: at,
    };
    if (requestedState && !(input.reconcileRequired ?? current.value.reconcileRequired)) delete updated.attentionSummary;
    const specDiff = classifyRequirementSpecChange(current.value, updated);
    if (specDiff.isSubstantive) {
      updated.specRevision = currentRequirementSpecRevision(current.value) + 1;
    } else if (updated.specRevision === undefined) {
      updated.specRevision = currentRequirementSpecRevision(current.value);
    }
    if (input.reconcileRequired === false) {
      updated.reconcileRequired = false;
      updated.reconcileReason = undefined;
      updated.reconcileSourceRequirementId = undefined;
      updated.reconcileSourceSpecRevision = undefined;
      if (!updated.attentionSummary?.trim()) updated.needsAttention = false;
    } else if (input.reconcileRequired === true) {
      updated.reconcileRequired = true;
    }
    const written = writeRequirementSemanticRevisionWithinTransaction(database, current, updated, at);
    if (specDiff.isSubstantive) {
      const propagated = propagateSpecReconcileWithinTransaction(database, written.value, specDiff.changedSpecFields, at);
      if (propagated.projectId && propagated.impactedIds.length > 0) {
        pendingBroadcast = {
          projectId: propagated.projectId,
          source: written.value,
          changedSpecFields: specDiff.changedSpecFields,
          impactedIds: propagated.impactedIds,
          at,
        };
      }
    }
    if (hierarchyChanged && nextRootRequirementId) {
      collectDescendantRootUpdatesWithinTransaction(
        database,
        requirementId,
        nextRootRequirementId,
        at,
        (child, nextRoot, updatedAt) => {
          const propagated = {
            ...child.value,
            rootRequirementId: nextRoot,
            revision: child.value.revision + 1,
            updatedAt,
          } as Requirement;
          writeControlPlaneRecordWithinTransaction(database, {
            namespace: NAMESPACE,
            scope: SCOPE,
            key: child.value.requirementId,
            schemaVersion: SCHEMA_VERSION,
            value: propagated,
            action: 'requirement_hierarchy_root_propagated',
            expectedRevision: child.revision,
          });
          syncRequirementIndexesWithinTransaction(database, propagated);
        },
      );
    }
    if (projectRootToBind) bindProjectRootRequirementWithinTransaction(database, projectRootToBind, requirementId, at);
    return written.value;
  });
  if (pendingBroadcast) {
    const sourceSpecRev = currentRequirementSpecRevision(pendingBroadcast.source);
    const previewIds = pendingBroadcast.impactedIds.slice(0, 8).join(', ');
    const more = pendingBroadcast.impactedIds.length > 8 ? ` (+${pendingBroadcast.impactedIds.length - 8} more)` : '';
    publishProjectBroadcast(options.controllerHome, {
      projectId: pendingBroadcast.projectId,
      idempotencyKey: `req-spec:${pendingBroadcast.source.requirementId}:r${sourceSpecRev}`,
      type: 'constraint',
      epistemicKind: 'fact',
      severity: 'important',
      title: `Requirement ${pendingBroadcast.source.requirementId} spec updated (r${sourceSpecRev})`,
      summary: `Changed: ${pendingBroadcast.changedSpecFields.join(', ')}. Flagged for reconcile: ${previewIds}${more}.`,
      author: { kind: 'controller', id: 'requirement-store' },
      provenance: { source: 'requirement_spec_change', requirementId: pendingBroadcast.source.requirementId },
      observedAt: pendingBroadcast.at,
      evidenceRefs: [
        { kind: 'requirement', ref: `${pendingBroadcast.source.requirementId}:spec:r${sourceSpecRev}` },
      ],
    });
  }
  return result;
}

export function createRequirement(options: RequirementStoreOptions, input: CreateRequirementInput): Requirement {
  const requirementId = id(input.requirementId);
  const projectId = String(input.projectId ?? '').trim() || undefined;
  const repoId = repositoryId(input.repoId);
  const parentRequirementId = input.parentRequirementId === undefined ? undefined : id(input.parentRequirementId);
  if (projectId && (projectId.length > 512 || repoId))
    throw new Error('REQUIREMENT_PROJECT_REPOSITORY_PLACEMENT_CONFLICT');
  if (input.isProjectRoot && parentRequirementId) throw new Error('REQUIREMENT_HIERARCHY_ROOT_PARENT_CONFLICT');
  const at = nowIso(options);
  const initialStatus = input.status ?? 'planned';
  const legacyAliases = normalizeRequirementLegacyAliases(input.legacyAliases);
  const dependsOnRequirementIds = normalizeRequirementDependencies(input.dependsOnRequirementIds);
  if (initialStatus === 'done' || initialStatus === 'cancelled') {
    throw new Error('REQUIREMENT_CREATE_TERMINAL_STATUS_FORBIDDEN');
  }
  const requirement: Requirement = {
    schemaVersion: 1,
    requirementId,
    ...(repoId ? { repoId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(normalizePriority(input.priority) ? { priority: normalizePriority(input.priority) } : {}),
    ...(normalizeAssignee(input.assignee) ? { assignee: normalizeAssignee(input.assignee) } : {}),
    legacyAliases,
    ...(dependsOnRequirementIds.length > 0 ? { dependsOnRequirementIds } : {}),
    title: String(input.title ?? '')
      .trim()
      .slice(0, 500),
    outcomeStatement: String(input.outcomeStatement ?? '')
      .trim()
      .slice(0, 2_000),
    acceptanceCriteria: bounded(input.acceptanceCriteria, 50),
    requiredDeliveryReferences: bounded(input.requiredDeliveryReferences, 50),
    progressSummary: '',
    remainingWork: [],
    acceptedEvidenceRefs: [],
    auditRefs: bounded(input.auditRefs, 50),
    state: initialStatus,
    needsAttention: false,
    semanticRevision: 1,
    specRevision: 1,
    semanticUpdatedAt: at,
    revision: 1,
    createdAt: at,
    updatedAt: at,
  };
  if (!requirement.title || !requirement.outcomeStatement) throw new Error('REQUIREMENT_CONTENT_REQUIRED');
  let createdRequirement = requirement;
  withControlPlaneTransaction(options.controllerHome, (database) => {
    if (readWithin(database, requirementId)) throw new RequirementAlreadyExistsError(requirementId);
    if (projectId) resolveActiveProjectIdentityWithinTransaction(database, projectId);
    if (repoId) assertRepositoryProjectAcceptsTask(database, repoId);
    const resolvedProjectId = resolveProjectIdForRequirementWithinTransaction(database, requirement);
    if (parentRequirementId) {
      const hierarchy = resolveRequirementParentHierarchyWithinTransaction(database, {
        requirementId,
        repoId,
        projectId,
        parentRequirementId,
      });
      createdRequirement = {
        ...requirement,
        parentRequirementId: hierarchy.parentRequirementId,
        rootRequirementId: hierarchy.rootRequirementId,
      };
    } else if (input.isProjectRoot) {
      if (!resolvedProjectId) throw new Error(`REQUIREMENT_PROJECT_ROOT_REQUIRES_PROJECT:${requirementId}`);
      const project = resolveActiveProjectIdentityWithinTransaction(database, resolvedProjectId);
      if (project.value.rootRequirementId && project.value.rootRequirementId !== requirementId) {
        throw new Error(
          `PROJECT_ROOT_REQUIREMENT_ALREADY_BOUND:${resolvedProjectId}:${project.value.rootRequirementId}`,
        );
      }
      createdRequirement = { ...requirement, rootRequirementId: requirementId };
    } else if (input.isRoot) {
      createdRequirement = { ...requirement, rootRequirementId: requirementId };
    }
    assertUniqueRequirementLegacyAliasesWithinTransaction(database, requirementId, legacyAliases);
    assertRequirementDependenciesWithinTransaction(database, requirementId, dependsOnRequirementIds);
    const exclusiveCandidateRefs = requirement.auditRefs.filter((ref) =>
      ref.startsWith('cognitive-requirement-candidate:'),
    );
    for (const ref of exclusiveCandidateRefs) {
      const existingOwner = findRequirementIdByAuditRefWithinTransaction(database, ref);
      if (existingOwner) throw new Error('REQUIREMENT_CANDIDATE_ALREADY_PROMOTED');
    }
    writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: requirementId,
      schemaVersion: SCHEMA_VERSION,
      value: createdRequirement,
      action: 'requirement_created',
      expectedRevision: null,
    });
    syncRequirementIndexesWithinTransaction(database, createdRequirement);
    if (input.isProjectRoot && resolvedProjectId) {
      bindProjectRootRequirementWithinTransaction(database, resolvedProjectId, requirementId, at);
    }
  });
  return createdRequirement;
}

export function bindRequirementRepositoryPlacement(
  options: RequirementStoreOptions,
  requirementIdInput: string,
  repoIdInput: string,
): Requirement {
  const requirementId = id(requirementIdInput);
  const repoId = repositoryId(repoIdInput);
  if (!repoId) throw new Error('REQUIREMENT_REPOSITORY_REQUIRED');
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readWithin(database, requirementId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${requirementId}`);
    if (current.value.projectId) throw new Error(`REQUIREMENT_PROJECT_REPOSITORY_PLACEMENT_CONFLICT:${requirementId}`);
    if (current.value.repoId === repoId) return current.value;
    if (current.value.repoId) {
      throw new Error(
        `REQUIREMENT_REPOSITORY_CONFLICT:${requirementId}:existing=${current.value.repoId}:requested=${repoId}`,
      );
    }
    assertRepositoryProjectAcceptsTask(database, repoId);
    const updated: Requirement = {
      ...current.value,
      repoId,
      revision: current.value.revision + 1,
      updatedAt: nowIso(options),
    };
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: requirementId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: 'requirement_repository_bound',
      expectedRevision: current.revision,
    }).value;
  });
}

export function bindRequirementProjectPlacement(
  options: RequirementStoreOptions,
  requirementIdInput: string,
  projectIdInput: string,
): Requirement {
  const requirementId = id(requirementIdInput);
  const projectId = String(projectIdInput ?? '')
    .trim()
    .slice(0, 512);
  if (!projectId) throw new Error('REQUIREMENT_PROJECT_REQUIRED');
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readWithin(database, requirementId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${requirementId}`);
    if (current.value.repoId) throw new Error(`REQUIREMENT_PROJECT_REPOSITORY_PLACEMENT_CONFLICT:${requirementId}`);
    if (current.value.projectId === projectId) return current.value;
    if (current.value.projectId) {
      throw new Error(
        `REQUIREMENT_PROJECT_CONFLICT:${requirementId}:existing=${current.value.projectId}:requested=${projectId}`,
      );
    }
    const projects = listControlPlaneRecordsWithinTransaction<ProjectIdentity>(database, {
      namespace: PROJECT_SEMANTIC_NAMESPACE,
      limit: 1_000,
    });
    if (projects.length >= 1_000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
    const project = projects.find((record) => record.value.projectId === projectId)?.value;
    if (!project) throw new Error(`REQUIREMENT_PROJECT_NOT_FOUND:${projectId}`);
    if (project.status === 'archived') throw new Error(`REQUIREMENT_PROJECT_ARCHIVED:${projectId}`);
    const updated: Requirement = {
      ...current.value,
      projectId,
      revision: current.value.revision + 1,
      updatedAt: nowIso(options),
    };
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: requirementId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: 'requirement_project_bound',
      expectedRevision: current.revision,
    }).value;
  });
}

export function bindRequirementCandidateAuditRef(
  options: RequirementStoreOptions,
  requirementIdInput: string,
  candidateAuditRefInput: string,
): Requirement {
  const requirementId = id(requirementIdInput);
  const candidateAuditRef = String(candidateAuditRefInput ?? '')
    .trim()
    .slice(0, 500);
  if (!candidateAuditRef.startsWith('cognitive-requirement-candidate:')) {
    throw new Error('REQUIREMENT_CANDIDATE_AUDIT_REF_INVALID');
  }
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const boundRequirementId = findRequirementIdByAuditRefWithinTransaction(database, candidateAuditRef);
    if (boundRequirementId && boundRequirementId !== requirementId) {
      throw new Error('REQUIREMENT_CANDIDATE_ALREADY_PROMOTED');
    }
    const current = readWithin(database, requirementId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${requirementId}`);
    if (current.value.auditRefs.includes(candidateAuditRef)) return current.value;
    const updated: Requirement = {
      ...current.value,
      auditRefs: [...new Set([...current.value.auditRefs, candidateAuditRef])].slice(-50),
      revision: current.value.revision + 1,
      updatedAt: nowIso(options),
    };
    const written = writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: requirementId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: 'requirement_candidate_promoted',
      expectedRevision: current.revision,
    });
    syncRequirementIndexesWithinTransaction(database, written.value);
    return written.value;
  });
}

export function updateRequirement(
  options: RequirementStoreOptions,
  input: {
    requirementId: string;
    action: string;
    mutate: (current: Requirement) => Requirement;
  },
): Requirement {
  const requirementId = id(input.requirementId);
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readWithin(database, requirementId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${requirementId}`);
    const next = input.mutate(current.value);
    if (next === current.value) return current.value;
    const nextLegacyAliases = normalizeRequirementLegacyAliases(next.legacyAliases);
    const currentLegacyAliases = current.value.legacyAliases ?? [];
    if (
      nextLegacyAliases.length !== currentLegacyAliases.length ||
      nextLegacyAliases.some((alias, index) => alias !== currentLegacyAliases[index])
    ) {
      assertUniqueRequirementLegacyAliasesWithinTransaction(database, requirementId, nextLegacyAliases);
    }
    if (current.value.state === 'done' || current.value.state === 'cancelled') {
      throw new Error(`REQUIREMENT_TERMINAL_IMMUTABLE:${requirementId}:${current.value.state}`);
    }
    if (!REQUIREMENT_STATE_TRANSITIONS[current.value.state].includes(next.state)) {
      throw new Error(`REQUIREMENT_STATE_TRANSITION_INVALID: ${current.value.state} -> ${next.state}`);
    }
    if (next.requirementId !== requirementId) throw new Error('REQUIREMENT_ID_IMMUTABLE');
    if (next.projectId !== current.value.projectId) throw new Error('REQUIREMENT_PROJECT_IMMUTABLE');
    const updated: Requirement = {
      ...next,
      legacyAliases: nextLegacyAliases,
      schemaVersion: 1,
      revision: current.value.revision + 1,
      updatedAt: nowIso(options),
    };
    const written = writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: requirementId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: input.action,
      expectedRevision: current.revision,
    });
    syncRequirementIndexesWithinTransaction(database, written.value);
    return written.value;
  });
}

export function writeMigratedRequirementWithinTransaction(
  database: SqliteDatabase,
  input: {
    requirement: Requirement;
    action: string;
    expectedRevision: number | null;
  },
) {
  const written = writeControlPlaneRecordWithinTransaction(database, {
    namespace: NAMESPACE,
    scope: SCOPE,
    key: input.requirement.requirementId,
    schemaVersion: SCHEMA_VERSION,
    value: input.requirement,
    action: input.action,
    expectedRevision: input.expectedRevision,
  });
  syncRequirementIndexesWithinTransaction(database, written.value);
  return written;
}

export function archiveRequirement(
  options: RequirementStoreOptions,
  requirementId: string,
  reason?: string,
): Requirement {
  const reqId = normalizeLifecycleRequirementId(requirementId);
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readWithin(database, reqId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${reqId}`);
    const updated = prepareArchivedRequirement(current.value, nowIso(options), reason);
    if (!updated) return current.value;
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: reqId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: 'requirement_archived',
      expectedRevision: current.revision,
    }).value;
  });
}

export function unarchiveRequirement(options: RequirementStoreOptions, requirementId: string): Requirement {
  const reqId = normalizeLifecycleRequirementId(requirementId);
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readWithin(database, reqId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${reqId}`);
    const updated = prepareUnarchivedRequirement(current.value, nowIso(options));
    if (!updated) return current.value;
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: reqId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: 'requirement_unarchived',
      expectedRevision: current.revision,
    }).value;
  });
}

export function pruneCompletedRequirements(
  options: RequirementStoreOptions,
  input: PruneCompletedRequirementsInput,
): PruneCompletedRequirementsResult {
  const { days, cutoffIso, requirementIds } = selectPrunableCompletedRequirements(options, input);
  if (input.dryRun) {
    return {
      olderThanDays: days,
      cutoffIso,
      mode: input.mode,
      dryRun: true,
      matchedCount: requirementIds.length,
      affectedCount: 0,
      requirementIds,
    };
  }
  let affectedCount = 0;
  for (const reqId of requirementIds) {
    if (input.mode === 'archive') {
      archiveRequirement(options, reqId, `Auto-archived completed requirement older than ${days} days`);
      affectedCount += 1;
    } else if (deleteRequirement(options, reqId).deleted) {
      affectedCount += 1;
    }
  }
  return {
    olderThanDays: days,
    cutoffIso,
    mode: input.mode,
    dryRun: false,
    matchedCount: requirementIds.length,
    affectedCount,
    requirementIds,
  };
}

export {
  deleteRequirement,
  pruneHistoricalRuntimeRecords,
  PRUNABLE_RUNTIME_HISTORY_NAMESPACES,
  type DeleteRequirementResult,
  type PruneCompletedRequirementsInput,
  type PruneCompletedRequirementsResult,
  type PruneHistoricalRuntimeResult,
};
