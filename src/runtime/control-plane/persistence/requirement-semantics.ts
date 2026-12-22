import type { RequirementState, RequirementPriority } from '../../../../packages/kernel/goal/api/index';
import type { ScopeRef } from '../../../../packages/kernel/identity/api/index';
import type { Requirement } from './requirement-types';

export type SemanticRequirementState = 'open' | 'completed' | 'cancelled';

export interface RequirementSemanticView {
  requirementId: string;
  revision: number;
  semanticScope: ScopeRef;
  repoId?: string;
  projectId?: string;
  parentRequirementId?: string;
  rootRequirementId?: string;
  title: string;
  outcomeStatement: string;
  acceptanceCriteria: string[];
  requiredDeliveryReferences: string[];
  progressSummary: string;
  remainingWork: string[];
  acceptedEvidenceRefs: string[];
  dependsOnRequirementIds: string[];
  legacyAliases: string[];
  /** Coarse semantic state retained for existing Requirement/Autopilot consumers. */
  state: SemanticRequirementState;
  /** Full user-facing task lifecycle state. */
  status: RequirementState;
  priority?: RequirementPriority;
  assignee?: string;
  specRevision?: number;
  reconcileRequired?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RequirementRevisionRecord extends RequirementSemanticView {
  schemaVersion: 1;
  recordedAt: string;
}

export function normalizeRequirementId(value: string): string {
  const normalized = String(value ?? '').trim();
  if (!normalized || normalized.includes('/') || normalized.includes('\\')) throw new Error('REQUIREMENT_ID_INVALID');
  return normalized.slice(0, 160);
}

export function boundedRequirementStrings(
  values: readonly string[] | undefined,
  limit: number,
  maxLength = 500,
): string[] {
  return (values ?? [])
    .map((value) => String(value).trim())
    .filter(Boolean)
    .slice(0, limit)
    .map((value) => value.slice(0, maxLength));
}

export function currentRequirementSemanticRevision(requirement: Requirement): number {
  const semantic = Number(requirement.semanticRevision);
  return Number.isInteger(semantic) && semantic > 0 ? semantic : 1;
}

export function currentRequirementSpecRevision(requirement: Pick<Requirement, 'specRevision'>): number {
  const spec = Number(requirement.specRevision);
  return Number.isInteger(spec) && spec > 0 ? spec : 1;
}

const SUBSTANTIVE_SPEC_FIELDS = [
  'title',
  'outcomeStatement',
  'acceptanceCriteria',
  'requiredDeliveryReferences',
  'dependsOnRequirementIds',
  'parentRequirementId',
  'rootRequirementId',
] as const;

export interface RequirementSpecChangeClassification {
  isSubstantive: boolean;
  changedSpecFields: string[];
}

export function classifyRequirementSpecChange(
  previous: Partial<Requirement>,
  next: Partial<Requirement>,
): RequirementSpecChangeClassification {
  const changedSpecFields: string[] = [];
  for (const field of SUBSTANTIVE_SPEC_FIELDS) {
    const prevValue =
      field === 'acceptanceCriteria' || field === 'requiredDeliveryReferences' || field === 'dependsOnRequirementIds'
        ? JSON.stringify(previous[field] ?? [])
        : JSON.stringify(previous[field] ?? null);
    const nextValue =
      field === 'acceptanceCriteria' || field === 'requiredDeliveryReferences' || field === 'dependsOnRequirementIds'
        ? JSON.stringify(next[field] ?? [])
        : JSON.stringify(next[field] ?? null);
    if (prevValue !== nextValue) changedSpecFields.push(field);
  }
  return { isSubstantive: changedSpecFields.length > 0, changedSpecFields };
}

export function semanticRequirementState(requirement: Pick<Requirement, 'state'>): SemanticRequirementState {
  if (requirement.state === 'done') return 'completed';
  if (requirement.state === 'cancelled') return 'cancelled';
  return 'open';
}

export function requirementSemanticView(requirement: Requirement): RequirementSemanticView {
  return {
    requirementId: requirement.requirementId,
    revision: currentRequirementSemanticRevision(requirement),
    ...(requirement.specRevision !== undefined ? { specRevision: currentRequirementSpecRevision(requirement) } : {}),
    ...(requirement.reconcileRequired ? { reconcileRequired: true } : {}),
    semanticScope: { schemaVersion: 1, kind: 'requirement', id: requirement.requirementId },
    ...(requirement.repoId ? { repoId: requirement.repoId } : {}),
    ...(requirement.projectId ? { projectId: requirement.projectId } : {}),
    ...(requirement.parentRequirementId ? { parentRequirementId: requirement.parentRequirementId } : {}),
    ...(requirement.rootRequirementId ? { rootRequirementId: requirement.rootRequirementId } : {}),
    title: requirement.title,
    outcomeStatement: requirement.outcomeStatement,
    acceptanceCriteria: [...requirement.acceptanceCriteria],
    requiredDeliveryReferences: [...requirement.requiredDeliveryReferences],
    progressSummary: requirement.progressSummary ?? '',
    remainingWork: [...(requirement.remainingWork ?? [])],
    acceptedEvidenceRefs: [...(requirement.acceptedEvidenceRefs ?? [])],
    dependsOnRequirementIds: [...(requirement.dependsOnRequirementIds ?? [])],
    legacyAliases: [...(requirement.legacyAliases ?? [])],
    state: semanticRequirementState(requirement),
    status: requirement.state,
    ...(requirement.priority ? { priority: requirement.priority } : {}),
    ...(requirement.assignee ? { assignee: requirement.assignee } : {}),
    createdAt: requirement.createdAt,
    updatedAt: requirement.semanticUpdatedAt ?? requirement.createdAt,
  };
}

export function requirementRevisionKey(requirementId: string, revision: number): string {
  return `${normalizeRequirementId(requirementId)}:r${revision}`;
}

export function normalizeRequirementRevisionRecord(record: RequirementRevisionRecord): RequirementRevisionRecord {
  return {
    ...record,
    semanticScope: record.semanticScope ?? { schemaVersion: 1, kind: 'requirement', id: record.requirementId },
    dependsOnRequirementIds: [...(record.dependsOnRequirementIds ?? [])],
    legacyAliases: [...(record.legacyAliases ?? [])],
  };
}

export function requirementRevisionRecordFromView(
  view: RequirementSemanticView,
  recordedAt: string,
): RequirementRevisionRecord {
  return { schemaVersion: 1, ...view, recordedAt };
}

export function isLegacyMachineRequirementWait(requirement: Pick<Requirement, 'state' | 'attentionSummary'>): boolean {
  return (
    requirement.state === 'waiting_for_user' &&
    /^Work .+ delivered machine-valid evidence \(.+\); ChatGPT\/user semantic acceptance is still required\.$/.test(
      requirement.attentionSummary ?? '',
    )
  );
}

export function normalizeRequirementDependencies(values: readonly string[] | undefined): string[] {
  if ((values?.length ?? 0) > 50) throw new Error('REQUIREMENT_DEPENDENCY_LIMIT_EXCEEDED');
  return [...new Set((values ?? []).map((value) => normalizeRequirementId(value)))].sort((left, right) =>
    left.localeCompare(right),
  );
}

export function normalizeRequirementLegacyAliases(values: readonly string[] | undefined): string[] {
  if ((values?.length ?? 0) > 20) throw new Error('REQUIREMENT_LEGACY_ALIAS_LIMIT_EXCEEDED');
  const aliases = boundedRequirementStrings(values, 20, 160);
  if (new Set(aliases).size !== aliases.length) throw new Error('REQUIREMENT_LEGACY_ALIAS_DUPLICATE');
  return aliases;
}

export interface CreateRequirementInput {
  requirementId: string;
  /** Optional node-local repository placement provenance. */
  repoId?: string;
  /** Existing canonical Project for a task without repository placement. */
  projectId?: string;
  priority?: RequirementPriority;
  assignee?: string;
  status?: RequirementState;
  legacyAliases?: string[];
  title: string;
  outcomeStatement: string;
  acceptanceCriteria?: string[];
  requiredDeliveryReferences?: string[];
  /** Existing canonical Requirement dependencies; validated atomically before admission. */
  dependsOnRequirementIds?: string[];
  /** Existing rooted Requirement to attach beneath; the root is inherited atomically. */
  parentRequirementId?: string;
  /** Explicitly designate this Requirement as the Project's primary root. */
  isProjectRoot?: boolean;
  /** Explicitly designate this Requirement as an independent root tree (multi-root supported). */
  isRoot?: boolean;
  /** Authority-derived provenance only; raw transports must not pass arbitrary audit refs. */
  auditRefs?: string[];
}

export interface ReviseRequirementSemanticInput {
  expectedRevision: number;
  /** Optional repository placement captured from the current repository context. */
  repoId?: string;
  priority?: RequirementPriority | null;
  assignee?: string | null;
  status?: RequirementState;
  title?: string;
  outcomeStatement?: string;
  acceptanceCriteria?: string[];
  requiredDeliveryReferences?: string[];
  progressSummary?: string;
  remainingWork?: string[];
  acceptedEvidenceRefs?: string[];
  dependsOnRequirementIds?: string[];
  legacyAliases?: string[];
  /** Attach or (with allowReparent) safely reparent beneath an active tree, or pass null with allowReparent to detach as a root. */
  parentRequirementId?: string | null;
  /** Explicitly authorize safe CAS reparenting/merging with atomic descendant root propagation. */
  allowReparent?: boolean;
  /** Promote this unparented Requirement to the Project's primary root. */
  isProjectRoot?: boolean;
  /** Promote this Requirement to an independent root tree (multi-root supported). */
  isRoot?: boolean;
  /** Explicitly clear or set a reconcile flag after reviewing an upstream spec change. */
  reconcileRequired?: boolean;
  state?: SemanticRequirementState;
}
