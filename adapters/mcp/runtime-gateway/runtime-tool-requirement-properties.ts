import {
  REQUIREMENT_ORIGINS,
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_STATES,
  REQUIREMENT_TRIAGE_STAGES,
  REQUIREMENT_VERIFICATION_STATES,
} from '../../../packages/kernel/goal/api/index';

export const rhProjectRequirementProperties: Record<string, unknown> = {
  requirement_id: {
    type: 'string',
    description:
      'Stable Requirement identity for Requirement operations, project_attach_requirement, Autopilot operations, Plan provenance, or optional Workflow semantic guard.',
  },
  requirement_ids: {
    type: 'array',
    maxItems: 100,
    items: { type: 'string', minLength: 1, maxLength: 256 },
    description: 'Batch Requirement identities for autopilot_statuses.',
  },
  requirement_parent_id: {
    type: 'string',
    maxLength: 160,
    description:
      'Explicit parent Requirement in the same Project root tree for requirement_create/revise. This structural edge is separate from requirement_dependencies.',
  },
  requirement_is_project_root: {
    type: 'boolean',
    description:
      "For requirement_create/revise, explicitly bind this unparented Requirement as the Project's single canonical root. A Project cannot bind a second root.",
  },
  expected_revision: {
    type: 'number',
    minimum: 1,
    description:
      'Expected current record revision for project_revise, or semantic revision for requirement_revise/plan_revise. Stale writers fail; Forge never performs an implicit merge.',
  },
  requirement_revision: {
    type: 'number',
    minimum: 1,
    description: 'Optional Requirement basis revision recorded by Plan create/revise.',
  },
  expected_requirement_revision: {
    type: 'number',
    minimum: 1,
    description:
      'For semantic plan_create, compare the current parent Requirement revision before writing the Plan; for autopilot_authorize, bind authorization to the exact reviewed Requirement revision. Stale revisions are rejected.',
  },
  requirement_title: {
    type: 'string',
    description:
      'Human-readable Requirement title for requirement_create/requirement_revise; revise replaces the canonical title under expected_revision CAS.',
  },
  requirement_outcome: {
    type: 'string',
    description:
      'Canonical outcome statement for requirement_create/requirement_revise; revise replaces the current Requirement objective under expected_revision CAS (previous revision remains in history).',
  },
  requirement_acceptance_criteria: {
    type: 'array',
    maxItems: 50,
    items: { type: 'string' },
    description:
      'Complete canonical acceptance criteria for requirement_create/requirement_revise; on revise replaces the existing set under expected_revision CAS, not progress-only metadata. Prefer atomic pass/fail criteria with an explicit verification method (test/command/UI/manual) and regression impact before moving to active.',
  },
  requirement_delivery_references: {
    type: 'array',
    maxItems: 50,
    items: { type: 'string' },
    description: 'Optional durable delivery/reference identifiers for requirement_create/requirement_revise.',
  },
  requirement_legacy_aliases: {
    type: 'array',
    maxItems: 20,
    items: { type: 'string', maxLength: 160 },
    description:
      'Complete migration alias set for requirement_create/requirement_revise. Aliases are unique across Requirements and never become a second identity authority.',
  },
  requirement_progress_summary: {
    type: 'string',
    maxLength: 2_000,
    description:
      'Model-authored Requirement progress summary for requirement_revise; persisted with expected_revision CAS.',
  },
  requirement_remaining_work: {
    type: 'array',
    maxItems: 50,
    items: { type: 'string', maxLength: 500 },
    description:
      'Remaining Requirement acceptance work for requirement_revise; a semantic description, not scheduler state.',
  },
  requirement_reconcile_required: {
    type: 'boolean',
    description:
      'Explicitly set or clear the reconcile-required attention flag for requirement_revise under expected_revision CAS. Setting false clears upstream spec-change reconciliation state and its attention flag.',
  },
  requirement_accepted_evidence_refs: {
    type: 'array',
    maxItems: 100,
    items: { type: 'string', maxLength: 512 },
    description:
      'Verified evidence references accepted by the model for requirement_revise; not auto-inferred from Git/Work.',
  },
  requirement_state: {
    type: 'string',
    enum: ['open', 'completed', 'cancelled'],
    description: 'Coarse semantic Requirement state retained for existing consumers.',
  },
  requirement_status: {
    type: 'string',
    enum: [...REQUIREMENT_STATES],
    description:
      'Full task lifecycle status for requirement_create/requirement_revise or exact requirement_list filter. Define verifiable acceptance criteria before advancing to active; completing a task requires empty remaining work, verified accepted evidence, and a diff/caller regression check. Terminal states cannot be reopened.',
  },
  requirement_priority: {
    type: 'string',
    enum: [...REQUIREMENT_PRIORITIES],
    description: 'Task priority for requirement_create/requirement_revise or exact requirement_list filter.',
  },
  requirement_origin: {
    type: 'string',
    enum: [...REQUIREMENT_ORIGINS],
    description:
      'Requirement source (user | bot_discovery | acceptance_blocker) for requirement_create/requirement_revise or exact requirement_list filter.',
  },
  requirement_triage_stage: {
    type: 'string',
    enum: [...REQUIREMENT_TRIAGE_STAGES],
    description:
      'Governance funnel stage (inbox | ready) for requirement_create/requirement_revise or exact requirement_list filter.',
  },
  requirement_journey_tag: {
    type: ['string', 'null'],
    maxLength: 128,
    description:
      'Product journey or domain cluster tag for requirement_create/requirement_revise or exact requirement_list filter.',
  },
  requirement_verification_state: {
    type: 'string',
    enum: [...REQUIREMENT_VERIFICATION_STATES],
    description:
      'Independent verification state (none | awaiting_verification | verified) for requirement_create/requirement_revise or exact requirement_list filter.',
  },
  requirement_deferred: {
    type: 'string',
    enum: ['deferred', 'active'],
    description: 'Filter requirement_list by active task-level deferral (deferred | active).',
  },
  requirement_deferred_until: {
    type: ['string', 'null'],
    maxLength: 64,
    description:
      'Task-level ISO timestamp until which automatic dispatch defers this requirement without cooling down the whole project.',
  },
  requirement_defer_reason: {
    type: ['string', 'null'],
    maxLength: 240,
    description: 'Reason for task-level deferral (e.g. host_resource_pressure, waiting_for_device).',
  },
  requirement_assignee: {
    type: 'string',
    maxLength: 160,
    description:
      'Task owner label or identity for requirement_create/requirement_revise or exact requirement_list filter. Metadata only; it does not grant access.',
  },
  assignment_filter: {
    type: 'string',
    enum: ['assigned', 'unassigned'],
    description:
      'For requirement_list, show tasks with or without an assignee. The unassigned filter cannot be combined with a specific requirement_assignee.',
  },
  requirement_dependencies: {
    type: 'array',
    maxItems: 50,
    items: { type: 'string', maxLength: 160 },
    description:
      'Complete set of Requirement IDs this task depends on. Dependencies may cross repositories/projects; missing, cancelled, self and cyclic references are rejected.',
  },
  requirement_candidate_id: {
    type: 'string',
    description: 'Exact Cognitive memory id for operation=requirement_promote_candidate.',
  },
};
