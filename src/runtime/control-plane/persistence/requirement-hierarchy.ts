import {
  listAllControlPlaneRecordsWithinTransaction,
  readControlPlaneRecordWithinTransaction,
  withControlPlaneReadDatabase,
  type ControlPlaneRecord,
  type SqliteDatabase,
} from './sqlite-store';
import type { ProjectIdentity, ProjectPlacement } from '../../../../packages/kernel/identity/api/index';
import {
  PROJECT_PLACEMENT_NAMESPACE,
  PROJECT_SEMANTIC_NAMESPACE,
} from '../workspace/workspace-store';

const NAMESPACE = 'requirement';
const SCOPE = 'controller';

export interface RequirementHierarchyStoreOptions {
  controllerHome: string;
}

export interface RequirementHierarchyNode {
  requirementId: string;
  repoId?: string;
  projectId?: string;
  parentRequirementId?: string;
  rootRequirementId?: string;
  title: string;
  outcomeStatement: string;
  acceptanceCriteria: string[];
  state: 'draft' | 'active' | 'blocked' | 'done' | 'cancelled' | string;
  priority?: string;
  revision: number;
  semanticRevision?: number;
  semanticUpdatedAt?: string;
  updatedAt: string;
}

function normalizeId(value: string): string {
  const normalized = String(value ?? '').trim();
  if (!normalized || normalized.includes('/') || normalized.includes('\\')) {
    throw new Error('REQUIREMENT_ID_INVALID');
  }
  return normalized.slice(0, 160);
}

function readRequirementRow(
  database: SqliteDatabase,
  requirementId: string,
): ControlPlaneRecord<RequirementHierarchyNode> | undefined {
  return readControlPlaneRecordWithinTransaction<RequirementHierarchyNode>(database, NAMESPACE, SCOPE, requirementId);
}

export function resolveProjectIdForRequirementWithinTransaction(
  database: SqliteDatabase,
  requirement: Pick<RequirementHierarchyNode, 'projectId' | 'repoId'>,
): string | undefined {
  if (requirement.projectId) return requirement.projectId;
  const repoId = String(requirement.repoId ?? '').trim().slice(0, 256);
  if (!repoId) return undefined;
  const placements = listAllControlPlaneRecordsWithinTransaction<ProjectPlacement>(database, {
    namespace: PROJECT_PLACEMENT_NAMESPACE,
  });
  const projectIds = [
    ...new Set(placements.filter(({ value }) => value.repositoryId === repoId).map(({ value }) => value.projectId)),
  ];
  if (projectIds.length > 1) throw new Error(`REQUIREMENT_PROJECT_PLACEMENT_AMBIGUOUS:${repoId}`);
  return projectIds[0];
}

export function resolveActiveProjectIdentityWithinTransaction(
  database: SqliteDatabase,
  projectId: string,
): ControlPlaneRecord<ProjectIdentity> {
  const projects = listAllControlPlaneRecordsWithinTransaction<ProjectIdentity>(database, {
    namespace: PROJECT_SEMANTIC_NAMESPACE,
  });
  const matches = projects.filter(({ value }) => value.projectId === projectId);
  if (matches.length !== 1) {
    throw new Error(
      matches.length ? `PROJECT_IDENTITY_AMBIGUOUS:${projectId}` : `REQUIREMENT_PROJECT_NOT_FOUND:${projectId}`,
    );
  }
  if ((matches[0]!.value.status ?? 'active') === 'archived') {
    throw new Error(`REQUIREMENT_PROJECT_ARCHIVED:${projectId}`);
  }
  return matches[0]!;
}

/**
 * Validate parent attachment for multi-root requirement trees (and project-less trees).
 */
export function resolveRequirementParentHierarchyWithinTransaction(
  database: SqliteDatabase,
  input: { requirementId: string; repoId?: string; projectId?: string; parentRequirementId: string },
): { parentRequirementId: string; rootRequirementId: string; projectId?: string } {
  const parentRequirementId = normalizeId(input.parentRequirementId);
  if (parentRequirementId === input.requirementId) {
    throw new Error(`REQUIREMENT_HIERARCHY_CYCLE:${input.requirementId}`);
  }
  const parent = readRequirementRow(database, parentRequirementId);
  if (!parent) throw new Error(`REQUIREMENT_PARENT_NOT_FOUND:${parentRequirementId}`);
  if (parent.value.state === 'done' || parent.value.state === 'cancelled') {
    throw new Error(`REQUIREMENT_PARENT_TERMINAL:${parentRequirementId}`);
  }

  const projectId = resolveProjectIdForRequirementWithinTransaction(database, input);
  const parentProjectId = resolveProjectIdForRequirementWithinTransaction(database, parent.value);
  if (projectId !== parentProjectId) {
    throw new Error(`REQUIREMENT_HIERARCHY_PROJECT_MISMATCH:${input.requirementId}:${parentRequirementId}`);
  }
  if (projectId) {
    resolveActiveProjectIdentityWithinTransaction(database, projectId);
  }

  const visited = new Set<string>([parentRequirementId]);
  let cursor = parent.value;
  while (cursor.parentRequirementId) {
    const ancestorId = cursor.parentRequirementId;
    if (ancestorId === input.requirementId || visited.has(ancestorId)) {
      throw new Error(`REQUIREMENT_HIERARCHY_CYCLE:${input.requirementId}`);
    }
    visited.add(ancestorId);
    const ancestor = readRequirementRow(database, ancestorId);
    if (!ancestor) throw new Error(`REQUIREMENT_PARENT_NOT_FOUND:${ancestorId}`);
    if (ancestor.value.state === 'done' || ancestor.value.state === 'cancelled') {
      throw new Error(`REQUIREMENT_PARENT_TERMINAL:${ancestorId}`);
    }
    if (resolveProjectIdForRequirementWithinTransaction(database, ancestor.value) !== projectId) {
      throw new Error(`REQUIREMENT_HIERARCHY_PROJECT_MISMATCH:${ancestorId}:${projectId ?? 'none'}`);
    }
    cursor = ancestor.value;
  }

  const rootRequirementId = cursor.requirementId;
  return { parentRequirementId, rootRequirementId, ...(projectId ? { projectId } : {}) };
}

/**
 * Collect descendant records whose rootRequirementId needs propagation and delegate
 * persistence to the canonical requirement-store writer callback.
 */
export function collectDescendantRootUpdatesWithinTransaction(
  database: SqliteDatabase,
  movedRequirementId: string,
  newRootRequirementId: string,
  at: string,
  applyUpdate: (record: ControlPlaneRecord<RequirementHierarchyNode>, nextRootRequirementId: string, at: string) => void,
): number {
  const all = listAllControlPlaneRecordsWithinTransaction<RequirementHierarchyNode>(database, {
    namespace: NAMESPACE,
    scope: SCOPE,
  });
  const childrenByParent = new Map<string, ControlPlaneRecord<RequirementHierarchyNode>[]>();
  for (const record of all) {
    const parentId = record.value.parentRequirementId;
    if (!parentId) continue;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(record);
    childrenByParent.set(parentId, list);
  }

  const queue: string[] = [movedRequirementId];
  const visited = new Set<string>([movedRequirementId]);
  let updatedCount = 0;

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    for (const child of childrenByParent.get(currentId) ?? []) {
      const childId = child.value.requirementId;
      if (visited.has(childId)) continue;
      visited.add(childId);
      queue.push(childId);
      if (child.value.rootRequirementId === newRootRequirementId) continue;
      applyUpdate(child, newRootRequirementId, at);
      updatedCount += 1;
    }
  }
  return updatedCount;
}

export interface RequirementAncestorNode {
  requirementId: string;
  revision: number;
  title: string;
  outcomeStatement: string;
  acceptanceCriteria: string[];
  state: RequirementHierarchyNode['state'];
  updatedAt: string;
}

export interface RequirementAncestryView {
  requirementId: string;
  isRoot: boolean;
  rootRequirement: RequirementAncestorNode;
  ancestors: RequirementAncestorNode[];
  effectiveRootRevision: number;
}

function toAncestorNode(requirement: RequirementHierarchyNode): RequirementAncestorNode {
  const semanticRev = Number(requirement.semanticRevision);
  return {
    requirementId: requirement.requirementId,
    revision: Number.isInteger(semanticRev) && semanticRev > 0 ? semanticRev : 1,
    title: requirement.title,
    outcomeStatement: requirement.outcomeStatement,
    acceptanceCriteria: [...requirement.acceptanceCriteria],
    state: requirement.state,
    updatedAt: requirement.semanticUpdatedAt ?? requirement.updatedAt,
  };
}

export function resolveRequirementAncestry(
  options: RequirementHierarchyStoreOptions,
  requirementIdInput: string,
): RequirementAncestryView | undefined {
  const requirementId = normalizeId(requirementIdInput);
  return withControlPlaneReadDatabase(options.controllerHome, (database) => {
    const start = readRequirementRow(database, requirementId);
    if (!start) return undefined;
    const chain: RequirementHierarchyNode[] = [start.value];
    const visited = new Set<string>([requirementId]);
    let cursor = start.value;
    while (cursor.parentRequirementId) {
      const parentId = cursor.parentRequirementId;
      if (visited.has(parentId)) break;
      visited.add(parentId);
      const parent = readRequirementRow(database, parentId);
      if (!parent) break;
      chain.push(parent.value);
      cursor = parent.value;
    }
    chain.reverse();
    const rootNode = toAncestorNode(chain[0]!);
    const ancestors = chain.slice(0, -1).map(toAncestorNode);
    return {
      requirementId,
      isRoot: ancestors.length === 0,
      rootRequirement: rootNode,
      ancestors,
      effectiveRootRevision: rootNode.revision,
    };
  });
}

export function listActiveRootRequirements(
  options: RequirementHierarchyStoreOptions,
  filter: { repoId?: string; projectId?: string; limit?: number },
): RequirementAncestorNode[] {
  const limit = Math.max(1, Math.min(Math.trunc(filter.limit ?? 12), 50));
  return withControlPlaneReadDatabase(options.controllerHome, (database) => {
    const all = listAllControlPlaneRecordsWithinTransaction<RequirementHierarchyNode>(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
    });
    const matches: RequirementHierarchyNode[] = [];
    for (const { value } of all) {
      if (value.state === 'done' || value.state === 'cancelled') continue;
      if (value.parentRequirementId) continue;
      if (filter.repoId && value.repoId !== filter.repoId) {
        if (!filter.projectId) continue;
        const resolvedProj = resolveProjectIdForRequirementWithinTransaction(database, value);
        if (resolvedProj !== filter.projectId) continue;
      } else if (filter.projectId) {
        const resolvedProj = resolveProjectIdForRequirementWithinTransaction(database, value);
        if (resolvedProj !== filter.projectId) continue;
      }
      matches.push(value);
    }
    matches.sort((a, b) => {
      const priorityScore = (p?: string) => (p === 'urgent' ? 4 : p === 'high' ? 3 : p === 'medium' ? 2 : p === 'low' ? 1 : 0);
      return (
        priorityScore(b.priority) - priorityScore(a.priority) ||
        (b.semanticUpdatedAt ?? b.updatedAt).localeCompare(a.semanticUpdatedAt ?? a.updatedAt) ||
        a.requirementId.localeCompare(b.requirementId)
      );
    });
    return matches.slice(0, limit).map(toAncestorNode);
  });
}
