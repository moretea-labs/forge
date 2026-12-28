import type {
  RequirementOrigin,
  RequirementPriority,
  RequirementState,
  RequirementTriageStage,
  RequirementVerificationState,
} from '../../../../packages/kernel/goal/api/index';

export interface Requirement {
  schemaVersion: 1;
  requirementId: string;
  /** Optional node-local repository placement; absent for ForgeInstance-scoped legacy/global Requirements. */
  repoId?: string;
  /** Direct Project membership only for tasks without repository placement. */
  projectId?: string;
  /** Explicit parent in the Project Requirement tree; independent from task dependencies. */
  parentRequirementId?: string;
  /** Denormalized pointer to the Project's one canonical root Requirement. */
  rootRequirementId?: string;
  priority?: RequirementPriority;
  /** Source of this Requirement. Absent defaults to 'user' so user requests are never throttled. */
  origin?: RequirementOrigin;
  /** Governance funnel stage. 'inbox' awaits global synthesis/triage; absent defaults to 'ready'. */
  triageStage?: RequirementTriageStage;
  /** Product journey / domain cluster tag used for anti-local-bias coverage and clustering. */
  journeyTag?: string;
  /** Decoupled verification status for independent post-implementation acceptance. */
  verificationState?: RequirementVerificationState;
  /** Task-level ISO timestamp until which dispatch defers this item (e.g. host pressure/external wait). */
  deferredUntil?: string;
  /** Human/machine reason for current task-level deferral. */
  deferReason?: string;
  /** Display/identity label only; this metadata never grants access. */
  assignee?: string;
  legacyAliases: string[];
  title: string;
  outcomeStatement: string;
  acceptanceCriteria: string[];
  requiredDeliveryReferences: string[];
  /** Model-authored progress and accepted delivery evidence; never projected from Work. */
  progressSummary?: string;
  remainingWork?: string[];
  acceptedEvidenceRefs?: string[];
  /** Canonical task dependencies; each id points to another Requirement. */
  dependsOnRequirementIds?: string[];
  /** @deprecated Migration compatibility pointer only. Current Plan.requirementId is the relationship authority. */
  activePlanId?: string;
  state: RequirementState;
  needsAttention: boolean;
  attentionSummary?: string;
  /** Semantic authored-context revision. Legacy rows normalize to semantic revision 1 until first thin semantic write. */
  semanticRevision?: number;
  /** Substantive specification revision. Increments only when goal/constraints/acceptance/dependencies/hierarchy change; never on progress or metadata updates. */
  specRevision?: number;
  /** Timestamp of the authored semantic content; mechanical Requirement updates must not change it. */
  semanticUpdatedAt?: string;
  /** Set when a parent or dependency underwent a substantive spec change and this item awaits explicit model/user reconciliation. */
  reconcileRequired?: boolean;
  reconcileReason?: string;
  reconcileSourceRequirementId?: string;
  reconcileSourceSpecRevision?: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
  /** Optional ISO timestamp when a completed/cancelled requirement was archived. */
  archivedAt?: string;
  archivedReason?: string;
  auditRefs: string[];
}

export interface RequirementStoreOptions {
  controllerHome: string;
  now?: () => string;
}
