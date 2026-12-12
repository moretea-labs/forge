import type { McpToolDefinition } from '../../../packages/protocols/mcp/tool-contract';
import { REQUIREMENT_PRIORITIES, REQUIREMENT_STATES } from '../../../packages/kernel/goal/api/index';
import { RH_PROJECT_MODEL_OPERATIONS } from '../../../src/runtime/control-plane/facade/rh-project-operation-contract';
import { CONTROLLER_LEARNING_SIGNAL_ENVELOPE_MAX_ITEMS } from '../../../src/runtime/context/automatic-learning';

function definition(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
  readOnly = true,
): McpToolDefinition {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: { readOnlyHint: readOnly, openWorldHint: false, destructiveHint: false },
  };
}
const repoId = { type: 'string', description: 'Stable repository id.' };
export const runtimeToolDefinitions: McpToolDefinition[] = [
  definition(
    'rh_status',
    'Preferred ChatGPT facade: bounded controller status, capability readiness, and self-healing diagnose/repair.',
    {
      repo_id: repoId,
      operation: { type: 'string', enum: ['list', 'get', 'repair'], description: 'Defaults to get.' },
      detail_level: { type: 'string', enum: ['summary', 'detail'], description: 'Defaults to summary.' },
      include_maintenance: {
        type: 'boolean',
        description:
          'For detail reads only. Runs the explicit bounded maintenance inspection; defaults to false so status remains a hot read.',
      },
      repair_operation: { type: 'string', enum: ['diagnose', 'repair', 'verify', 'handoff'] },
      dry_run: { type: 'boolean', description: 'Defaults to true for repair/diagnose.' },
      approval_confirmed: { type: 'boolean' },
      chatgpt_pull_failed: { type: 'boolean' },
      destructive: { type: 'boolean' },
    },
  ),
  definition(
    'rh_inbox',
    'Preferred ChatGPT facade: instance-level UserRequest inbox for genuine human actions/decisions. Repository-scoped handoff_id remains a legacy compatibility lookup.',
    {
      repo_id: {
        ...repoId,
        description: 'Optional legacy repository context. Omit for canonical instance-level UserRequest operations.',
      },
      scope: {
        type: 'string',
        enum: ['all', 'global'],
        description:
          'List-only scope filter. global returns only unscoped instance-level UserRequests; omit/all preserves the existing canonical list.',
      },
      operation: {
        type: 'string',
        enum: ['list', 'get', 'ack', 'accept', 'resolve', 'dismiss', 'create'],
        description: 'Defaults to list (pending).',
      },
      request_id: { type: 'string', description: 'Canonical instance-level UserRequest id.' },
      handoff_id: { type: 'string', description: 'Legacy compatibility id.' },
      title: { type: 'string' },
      reason: { type: 'string' },
      summary: { type: 'string' },
      recommended_decision: { type: 'string' },
      recommended_prompt: { type: 'string' },
      action_required: {
        type: 'string',
        enum: ['login', 'grant_permission', 'confirm_destructive', 'product_decision'],
      },
      request_kind: { type: 'string', enum: ['user_action_request', 'user_decision_request'] },
      root_cause_key: { type: 'string' },
      decision: { type: 'string', description: 'Recorded on resolve/dismiss.' },
      resolver: { type: 'string', description: 'Who resolved or dismissed the handoff.' },
      detail_level: { type: 'string', enum: ['summary', 'detail'] },
      limit: { type: 'number' },
    },
  ),
  definition(
    'rh_context',
    'Read-only repository and capability advisory context. Use operation=list for capability and plugin discovery (including Forge Computer desktop/browser GUI actions under plugin_id="computer", ios, github, app_store_connect, and plugin_management) and operation=get for bounded repository status, exact plugin action schemas (capability_id="plugin.<pluginId>.<actionId>"), explicit Cognitive memory reads, or explicit compiler/LSP symbol navigation. Source-code discovery is intentionally not provided here: the model searches current source directly with execute_command (for example rg/find/git) and reads exact files with read_repository_file. This tool does not authorize execution or impose a workflow.',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description: 'Optional checkout identity for repositories with multiple worktrees.',
      },
      operation: {
        type: 'string',
        enum: ['list', 'get'],
        description:
          'Defaults to get. Source search is retired; use execute_command/read_repository_file for code discovery.',
      },
      query: {
        type: 'string',
        description:
          'For operation=list, a natural-language capability intent. For operation=get, an optional Cognitive recall query; it never searches source code.',
      },
      include_learning_recall: {
        type: 'boolean',
        description:
          'For operation=get with a query, include a bounded advisory Cognitive working set. This is a model-owned attention/cadence choice and defaults to true when a query is supplied.',
      },
      recall_query_variants: {
        type: 'array',
        maxItems: 3,
        items: { type: 'string', maxLength: 256 },
        description: 'Optional model-authored equivalent Cognitive recall queries, including translations.',
      },
      knowledge_query: {
        type: 'string',
        description:
          'Optional explicit read-only Cognitive audit query. Use "*" or omit text with filters to list learned advisory memory in scopes reachable from this repo.',
      },
      knowledge_memory_id: { type: 'string', description: 'Optional exact Cognitive memory id for inspection.' },
      knowledge_scope_kind: {
        type: 'string',
        enum: ['requirement', 'plan', 'plan_step', 'project', 'workspace'],
        description: 'Optional Cognitive scope filter; it must already be reachable from the selected repo.',
      },
      knowledge_scope_id: {
        type: 'string',
        description: 'Optional Cognitive scope id paired with knowledge_scope_kind.',
      },
      knowledge_concept: { type: 'string', description: 'Optional exact learned concept filter.' },
      knowledge_facet: { type: 'string', description: 'Optional exact learned facet filter.' },
      knowledge_source_kind: {
        type: 'string',
        enum: ['experience', 'outcome', 'knowledge', 'controller', 'system', 'external'],
        description: 'Optional provenance source-kind filter.',
      },
      knowledge_layer: {
        type: 'string',
        enum: ['memory', 'knowledge'],
        description: 'Optional logical layer filter separating experiential memory from versioned knowledge.',
      },
      knowledge_limit: {
        type: 'number',
        minimum: 1,
        maximum: 100,
        description: 'Per-call read envelope for explicit Cognitive audit/expansion; defaults to 24.',
      },
      semantic_navigation: {
        type: 'array',
        maxItems: 8,
        description:
          'Optional explicit compiler/LSP navigation. Providers start lazily only for requested definition/reference/implementation lookups; this does not perform repository search.',
        items: {
          type: 'object',
          required: ['navigation', 'path', 'line', 'column'],
          additionalProperties: false,
          properties: {
            navigation: { type: 'string', enum: ['definition', 'references', 'implementations'] },
            path: { type: 'string' },
            line: { type: 'number' },
            column: { type: 'number' },
            tsconfig_path: { type: 'string' },
            language: {
              type: 'string',
              description: 'Optional provider-routing hint. File extension remains the default routing signal.',
            },
          },
        },
      },
      requested_check_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional registered checks to include in repository execution-readiness status.',
      },
      capability_id: {
        type: 'string',
        description:
          'Optional capability identity. For plugin.<pluginId>.<actionId>, returns the exact typed action schema/policy for plugin_action_execute.',
      },
      detail_level: {
        type: 'string',
        enum: ['summary', 'detail', 'raw'],
        description:
          'Defaults to summary. Expand only when repository/capability diagnostics can change the next decision.',
      },
    },
  ),
  definition(
    'rh_credential',
    'Authorize or revoke use of one Forge-managed credential reference. This tool never creates, reads, returns, or transports secret material; macOS Keychain/browser password manager remains the secret authority. Authorization is a canonical Identity AuthorizationGrant and is reused until expiry or revocation.',
    {
      operation: {
        type: 'string',
        enum: ['list', 'status', 'authorize', 'refresh', 'revoke'],
        description: 'Defaults to status.',
      },
      credential_ref: {
        type: 'string',
        description: 'Opaque stable credential binding reference. Never secret material.',
      },
      endpoint: {
        type: 'string',
        description:
          'Exact non-secret endpoint/origin bound to this credential authorization. Required for status/authorize/refresh.',
      },
      provider: {
        type: 'string',
        enum: ['api', 'browser_password_manager', 'forge_local_vault'],
        description: 'Credential provider binding. Defaults to api.',
      },
      account: {
        type: 'string',
        maxLength: 512,
        description:
          'Exact non-secret account identifier. Required when provider=browser_password_manager or forge_local_vault; stored only in the canonical Grant constraint.',
      },
      include_inactive: {
        type: 'boolean',
        description: 'Include expired or revoked grants and brokered connections in list.',
      },
      confirm_authorization: { type: 'boolean', description: 'Must be true for authorize.' },
      expires_in_minutes: {
        type: 'number',
        minimum: 1,
        description: 'Authorization TTL; canonical Grant limits apply.',
      },
      reason: { type: 'string', description: 'Optional revoke reason.' },
    },
    [],
    false,
  ),
  definition(
    'rh_autopilot',
    'Explicit optional Requirement Autopilot. Ordinary Forge use never requires a Requirement. authorize binds the exact caller-reviewed Requirement revision to a canonical AuthorizationGrant and rejects stale revisions; start/resume run a bounded Runtime-owned local execution loop over existing Repository/Git/Process owners. This tool does not create Plan progress/lifecycle state and never grants remote-write or destructive authority.',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description: 'Exact checkout selected for the authorization/execution placement.',
      },
      requirement_id: {
        type: 'string',
        description:
          'Required Requirement root for Autopilot. This requirement applies only to Autopilot; normal Agent/Repository use remains Requirement-optional.',
      },
      operation: {
        type: 'string',
        enum: ['status', 'authorize', 'start', 'pause', 'resume', 'revoke'],
        description: 'Defaults to status.',
      },
      confirm_authorization: { type: 'boolean', description: 'Must be true for authorize.' },
      expected_requirement_revision: {
        type: 'number',
        minimum: 1,
        description:
          'Required when operation=authorize. Exact Requirement revision reviewed by the user; stale approvals are rejected.',
      },
      model: {
        type: 'string',
        description:
          'Optional model override for the configured protocol profile; Forge does not select a vendor-specific default.',
      },
      max_total_tokens: {
        type: 'number',
        minimum: 1000,
        maximum: 500000,
        description:
          'Provider-reported token budget across the autonomous run. Forge stops starting new model turns when exhausted.',
      },
      max_turns: { type: 'number', minimum: 1, maximum: 48 },
      max_tool_calls: { type: 'number', minimum: 1, maximum: 128 },
      checkpoint_plan_ids: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string' },
        description:
          'Optional Plan nodes that pause the run for human acceptance when the model reports that current plan. Plans remain semantic structure, not progress state.',
      },
      approved_checkpoint_run_id: {
        type: 'string',
        description: 'For human-checkpoint resume: exact Run ID explicitly reviewed and accepted by a person.',
      },
      approved_checkpoint_plan_id: {
        type: 'string',
        description: 'For human-checkpoint resume: exact paused Plan ID explicitly reviewed and accepted by a person.',
      },
      expires_in_minutes: {
        type: 'number',
        minimum: 1,
        description: 'Authorization TTL. Canonical Grant limits still apply.',
      },
      reason: { type: 'string', description: 'Optional revoke reason.' },
    },
    ['requirement_id'],
    false,
  ),
  definition(
    'rh_project',
    'Preferred ChatGPT facade for optional durable Requirement/Plan semantic context, Requirement Autopilot, Workflow execution, browser schedules, and ChatGPT Launch Session. Ordinary execution and validation use direct domain capabilities.',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description:
          'Optional exact checkout identity for repository-bound Plan, Workflow, Schedule, or Autopilot operations.',
      },
      operation: {
        type: 'string',
        enum: [...RH_PROJECT_MODEL_OPERATIONS],
        description:
          'Project and Requirement operations manage canonical semantic records; autopilot_* operations own explicit Requirement Autopilot authorization/run controls without adding another top-level tool. Plan operations manage delivery structure. Workflow execution and browser schedules are Work-free; launcher_start opens a ChatGPT session or sends one explicit Prompt through its task-bound active conversation.',
      },
      confirm_authorization: {
        type: 'boolean',
        description:
          'Must be true for autopilot_authorize; other rh_project operations retain their existing authorization semantics.',
      },
      model: {
        type: 'string',
        description: 'Optional Autopilot provider model override for autopilot_authorize.',
      },
      max_total_tokens: { type: 'number', minimum: 1000, maximum: 500000 },
      max_turns: { type: 'number', minimum: 1, maximum: 48 },
      max_tool_calls: { type: 'number', minimum: 1, maximum: 128 },
      checkpoint_plan_ids: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string' },
        description: 'Optional Plan nodes that pause an Autopilot run for human acceptance.',
      },
      approved_checkpoint_run_id: {
        type: 'string',
        description: 'Exact paused Autopilot Run ID explicitly accepted before autopilot_resume.',
      },
      approved_checkpoint_plan_id: {
        type: 'string',
        description: 'Exact paused Plan ID explicitly accepted before autopilot_resume.',
      },
      expires_in_minutes: { type: 'number', minimum: 1, description: 'Autopilot authorization TTL.' },
      limit: {
        type: 'number',
        minimum: 1,
        maximum: 100,
        description:
          'Bounded result limit for lists and project_get(detail) task rows (default 100 for project detail).',
      },
      offset: {
        type: 'number',
        minimum: 0,
        maximum: 100000,
        description: 'Zero-based result offset for project_list, project_get(detail) task rows, or requirement_list.',
      },
      search_query: {
        type: 'string',
        maxLength: 256,
        description:
          'Case-insensitive text filter: Project ID/name for project_list; Requirement ID/title/outcome/Project ID/legacy aliases for requirement_list.',
      },
      dependency_filter: {
        type: 'string',
        enum: ['blocked', 'unblocked'],
        description:
          'Filter requirement_list by unresolved dependencies. A dependency is unresolved until its canonical Requirement status is done; includes missing/cancelled dependencies. Unblocked does not imply an executable task status.',
      },
      sort_by: {
        type: 'string',
        enum: ['updated_at', 'created_at', 'priority', 'status', 'title', 'assignee'],
        description: 'Requirement list sort key; defaults to updated_at.',
      },
      sort_order: {
        type: 'string',
        enum: ['asc', 'desc'],
        description: 'Requirement list sort direction; defaults to desc.',
      },
      objective: {
        type: 'string',
        description:
          'Model-authored Plan goal for plan_create/plan_revise. On plan_revise this replaces the canonical Plan goal under expected_revision CAS.',
      },
      workflow_id: {
        type: 'string',
        description:
          'Versioned Workflow asset identity for workflow_execute/workflow_reconcile. Workflow execution is Work-free.',
      },
      workflow_run_id: {
        type: 'string',
        description:
          'Stable WorkflowRun identity within the selected repository/checkout/workflow scope. Reusing it resumes only the exact same workflow/content/input identity.',
      },
      workflow_inputs: {
        type: 'object',
        description: 'Typed Workflow inputs validated against the installed asset contract.',
      },
      workflow_scope_project_id: {
        type: 'string',
        description:
          'Optional project-scoped Workflow registry identity. ProjectPlacement validates the selected repository; Work is not consulted.',
      },
      workflow_reconciliation_request_id: {
        type: 'string',
        description:
          'Fresh idempotency identity for one reconciliation observation. Retry the same observation with the same id; use a new id only for a later observation.',
      },
      project_id: {
        type: 'string',
        maxLength: 512,
        description:
          'Stable semantic Project identity for project_create/get/revise/project_attach_requirement, requirement_list/get/revise/create, and project-scoped plan_create/list/get/revise. The referenced Requirement must belong to this Project. For repository-backed Plans, include the matching repo_id; standalone Project Plans omit repo_id. Conflicting Repository/Project selection is rejected.',
      },
      workspace_id: {
        type: 'string',
        maxLength: 512,
        description:
          'Workspace scope for project_create/get/revise/list. Defaults to the existing Personal workspace on create.',
      },
      project_display_name: {
        type: 'string',
        maxLength: 512,
        description: 'Project display name for project_create or project_revise.',
      },
      project_query: {
        type: 'string',
        maxLength: 2000,
        description:
          'Natural-language intent for project_resolve. Resolution is deterministic over Project id/name/aliases/repository hints/knowledge namespaces/tags and never grants repository access.',
      },
      project_aliases: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string', minLength: 1, maxLength: 256 },
        description:
          'Complete Project alias set for project_create/project_revise. Aliases are identity-routing hints and never a second execution authority.',
      },
      project_tags: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string', minLength: 1, maxLength: 256 },
        description:
          'Complete Project discovery tag set for project_create/project_revise. Tags rank candidates but are intentionally insufficient for high-confidence auto-binding by themselves.',
      },
      project_knowledge_links: {
        type: 'array',
        maxItems: 32,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['provider', 'namespace'],
          properties: {
            provider: { type: 'string', minLength: 1, maxLength: 64 },
            namespace: { type: 'string', minLength: 1, maxLength: 512 },
          },
        },
        description:
          'Optional external knowledge namespaces for project_create/project_revise (for example provider=pks). Forge project routing remains functional when the provider is unavailable.',
      },
      project_status: {
        type: 'string',
        enum: ['active', 'archived'],
        description:
          'Project lifecycle state for project_revise or status filter for project_list. Archiving preserves project identity and repository placement; it does not delete data.',
      },
      project_sort_by: {
        type: 'string',
        enum: ['updated_at', 'display_name', 'status'],
        description: 'Sort key for project_list; defaults to updated_at.',
      },
      broadcast_key: {
        type: 'string',
        description:
          'Storage key of a Project Broadcast record for project_broadcast_consume or project_broadcast_supersede.',
      },
      broadcast_id: {
        type: 'string',
        description: 'Optional caller-supplied broadcast identifier for project_broadcast_publish.',
      },
      broadcast_type: {
        type: 'string',
        enum: ['fact', 'recommendation', 'decision', 'priority', 'constraint', 'blocker', 'delivery', 'invalidation'],
        description: 'Broadcast semantic category for project_broadcast_publish.',
      },
      epistemic_kind: {
        type: 'string',
        enum: ['fact', 'recommendation', 'user_authorized_decision'],
        description:
          'Distinguishes facts, recommendations, and user-authorized decisions; broadcasts never grant execution permission.',
      },
      severity: {
        type: 'string',
        enum: ['info', 'important', 'urgent', 'critical'],
        description: 'Broadcast severity for project_broadcast_publish.',
      },
      title: {
        type: 'string',
        description: 'Short bounded title for project_broadcast_publish.',
      },
      summary: {
        type: 'string',
        description: 'Bounded summary for project_broadcast_publish.',
      },
      idempotency_key: {
        type: 'string',
        description: 'Idempotency key for project_broadcast_publish.',
      },
      consumer_id: {
        type: 'string',
        description: 'Agent or consumer identifier for project_broadcast_query / project_broadcast_consume.',
      },
      consumption_action: {
        type: 'string',
        enum: ['deliver', 'ack', 'apply', 'defer'],
        description: 'Consumption lifecycle transition for project_broadcast_consume.',
      },
      supersedes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional prior broadcast keys superseded by project_broadcast_publish.',
      },
      expires_at: {
        type: 'string',
        description: 'Optional ISO-8601 expiry timestamp for project_broadcast_publish.',
      },
      audience_kind: {
        type: 'string',
        enum: ['all_project_agents', 'agent', 'role', 'autopilot'],
        description: 'Optional audience scope for project_broadcast_publish or project_broadcast_query.',
      },
      since_cursor_observed_at: {
        type: 'string',
        description: 'Optional reconnect cursor timestamp for project_broadcast_query.',
      },
      include_expired: {
        type: 'boolean',
        description: 'Include expired broadcasts in project_broadcast_query (defaults to false).',
      },
      include_superseded: {
        type: 'boolean',
        description: 'Include superseded broadcasts in project_broadcast_query (defaults to false).',
      },
      max_bytes: {
        type: 'number',
        description: 'Bounded payload byte budget for project_broadcast_query.',
      },
      note: {
        type: 'string',
        description: 'Optional consumption note for project_broadcast_consume.',
      },
      target_app: {
        type: 'string',
        description:
          'Target application display name for delivery_identity_status (defaults to repository displayName).',
      },
      delivery_platform: {
        type: 'string',
        enum: ['macos', 'ios'],
        description: 'Target delivery platform (macos or ios) for delivery_identity_status.',
      },
      expected_bundle_id: {
        type: 'string',
        description: 'Expected macOS/iOS CFBundleIdentifier for delivery_identity_status.',
      },
      expected_device_id: {
        type: 'string',
        description: 'Expected target Mac or iOS device identifier for delivery_identity_status.',
      },
      artifact_app_path: {
        type: 'string',
        description:
          'Optional local .app bundle path whose Info.plist is inspected read-only by delivery_identity_status.',
      },
      accepted_by_user: {
        type: 'boolean',
        description: 'Optional explicit user acceptance status for delivery_identity_status.',
      },
      accepted_version: {
        type: 'string',
        description: 'Optional user-accepted marketing version string for delivery_identity_status.',
      },
      accepted_build_number: {
        type: 'string',
        description: 'Optional user-accepted build number string for delivery_identity_status.',
      },
      requirement_id: {
        type: 'string',
        description:
          'Stable Requirement identity for Requirement operations, project_attach_requirement, Autopilot operations, Plan provenance, or optional Workflow semantic guard.',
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
          'Complete canonical acceptance criteria for requirement_create/requirement_revise; on revise replaces the existing set under expected_revision CAS, not progress-only metadata.',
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
          'Full task lifecycle status for requirement_create/requirement_revise or exact requirement_list filter. Completing a task requires empty remaining work and accepted evidence; terminal states cannot be reopened.',
      },
      requirement_priority: {
        type: 'string',
        enum: [...REQUIREMENT_PRIORITIES],
        description: 'Task priority for requirement_create/requirement_revise or exact requirement_list filter.',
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
      handoff_id: {
        type: 'string',
        description: 'Optional existing HandoffItem to include as bounded context for launcher_start.',
      },
      learning_signals: {
        type: 'array',
        maxItems: CONTROLLER_LEARNING_SIGNAL_ENVELOPE_MAX_ITEMS,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            scope_kind: { type: 'string', enum: ['requirement', 'project', 'workspace'] },
            kind: {
              type: 'string',
              maxLength: 64,
              description:
                'Compact model-authored descriptive kind (for example principle, procedure, product-model, architecture-pattern). This vocabulary is open and never an admission gate.',
            },
            valence: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
            summary: { type: 'string', maxLength: 2000 },
            concepts: {
              type: 'array',
              minItems: 1,
              maxItems: 32,
              uniqueItems: true,
              items: { type: 'string', maxLength: 256 },
            },
            facets: { type: 'array', maxItems: 12, uniqueItems: true, items: { type: 'string', maxLength: 128 } },
            admission_source: {
              type: 'string',
              enum: ['explicit_human', 'controller_observation', 'system_inference'],
            },
            portability: { type: 'string', enum: ['local', 'portable'] },
            salience: { type: 'number', minimum: 0, maximum: 1 },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            utility: { type: 'number', minimum: 0, maximum: 1 },
            evidence_refs: {
              type: 'array',
              maxItems: 16,
              uniqueItems: true,
              items: { type: 'string', maxLength: 512 },
            },
            counter_evidence_refs: {
              type: 'array',
              maxItems: 16,
              uniqueItems: true,
              items: { type: 'string', maxLength: 512 },
            },
            expires_at: { type: 'string' },
          },
          required: [
            'scope_kind',
            'kind',
            'valence',
            'summary',
            'concepts',
            'admission_source',
            'portability',
            'salience',
            'confidence',
            'utility',
          ],
        },
        description:
          'Model-authored semantic deltas, never keyword/phrase-derived lessons. Learning writes are lifecycle-free and scoped to Requirement/Project/Workspace; Work is fully retired and never a write authority.',
      },
      learning_feedback: {
        type: 'array',
        maxItems: 32,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            memory_address: {
              type: 'string',
              maxLength: 1024,
              description: 'Exact stable memoryId/address returned by learningRecall or Cognitive audit.',
            },
            decision: { type: 'string', enum: ['used', 'rejected'] },
            reason: { type: 'string', maxLength: 1000 },
            rejection_kind: {
              type: 'string',
              enum: ['irrelevant', 'stale', 'contradicted'],
              description:
                'Required only for rejected feedback. Semantic classification is model-authored, never inferred from keywords.',
            },
          },
          required: ['memory_address', 'decision', 'reason'],
        },
        description:
          'Lifecycle-free advisory retrieval feedback for operation=learning_feedback. The current principal/session and repository-reachable Cognitive scope are server-derived; feedback influences retrieval utility only and never factual confidence or execution authority.',
      },
      controller_type: {
        type: 'string',
        enum: ['chatgpt'],
        description: 'launcher_start opens or continues one task-bound ChatGPT session.',
      },
      task_id: {
        type: 'string',
        maxLength: 256,
        description:
          'Stable existing task identity for task-bound ChatGPT continuation. This binds a session; it does not create a second task ledger.',
      },
      issue_number: {
        type: 'number',
        minimum: 1,
        description: 'Existing GitHub Issue number included in replacement-conversation recovery context.',
      },
      continuation_prompt: {
        type: 'string',
        maxLength: 9000,
        description:
          'Next bounded Prompt. Requires task_id. Reuses the active conversation/tab; a replacement is allowed only after pre-send evidence that the active conversation is unusable.',
      },
      browser_session_id: {
        type: 'string',
        description: 'Stable ChatGPT browser session identity for initial launcher binding.',
      },
      conversation_url: {
        type: 'string',
        description: 'Explicit https://chatgpt.com conversation URL used when no saved Forge browser session exists.',
      },
      transport_conversation: {
        type: 'string',
        enum: ['bound', 'fresh'],
        description:
          'Initial ChatGPT transport only. Later continuation resolves the task active binding and must not create a second tab unless takeover recovery is proven necessary.',
      },
      schedule_id: { type: 'string', description: 'Schedule identity for schedule_get/pause/resume/delete/trigger.' },
      schedule_name: { type: 'string', description: 'Human-readable schedule name.' },
      schedule_request_id: { type: 'string', description: 'Stable idempotency key for schedule_create.' },
      schedule_mode: {
        type: 'string',
        enum: ['browser_watch', 'browser_keepalive', 'supervisor_healthcheck', 'github_issue_watch'],
        description:
          'Observe-only browser, GitHub issue, or fixed external Supervisor patrol. These modes never dispatch a model continuation.',
      },
      probe_url: {
        type: 'string',
        description: 'Allowed URL to navigate or refresh for browser_watch/browser_keepalive.',
      },
      probe_browser_session_id: {
        type: 'string',
        description: 'Existing Forge browser session used as the external observation target.',
      },
      probe_selector: { type: 'string', description: 'Optional selector limiting text extraction for browser_watch.' },
      probe_max_chars: { type: 'number', description: 'Bounded extracted text size for browser_watch.' },
      probe_timeout_ms: { type: 'number', description: 'Bounded browser probe timeout.' },
      github_repository: {
        type: 'string',
        description: 'owner/repository watched by github_issue_watch through the trusted local gh CLI.',
      },
      issue_limit: {
        type: 'number',
        description: 'Maximum open GitHub issues observed per poll; bounded to 1..100.',
      },
      issue_watch_timeout_ms: {
        type: 'number',
        description: 'GitHub issue observation timeout; bounded to 1000..60000 ms.',
      },
      issue_watch_since: {
        type: 'string',
        description: 'Optional RFC3339 lower bound used only for the first GitHub issue observation.',
      },
      include_terms: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional case-insensitive terms; only matching normalized lines contribute to the observation fingerprint.',
      },
      ignore_patterns: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional regex patterns stripped before fingerprinting volatile text such as relative timestamps.',
      },
      login_url_terms: {
        type: 'array',
        items: { type: 'string' },
        description: 'Configured URL markers that classify the browser observation as authentication-required.',
      },
      login_text_terms: {
        type: 'array',
        items: { type: 'string' },
        description: 'Configured page-text markers that classify the browser observation as authentication-required.',
      },
      wake_on_first_observation: {
        type: 'boolean',
        description:
          'Defaults false so browser_watch records a silent baseline. For github_issue_watch, true emits currently-open issues on the first live observation.',
      },
      trigger_type: {
        type: 'string',
        enum: ['interval', 'cron', 'calendar', 'condition', 'repository-event', 'dependency-checkpoint', 'manual'],
      },
      every_minutes: { type: 'number', description: 'Interval trigger cadence in minutes.' },
      cron_expression: { type: 'string' },
      schedule_timezone: { type: 'string' },
      catch_up_minutes: { type: 'number' },
      calendar_at: { type: 'string' },
      condition: { type: 'object' },
      event_name: { type: 'string' },
      event_id: { type: 'string' },
      event_data: { type: 'object' },
      dependency_job_ids: { type: 'array', items: { type: 'string' } },
      max_failures: { type: 'number' },
      cooldown_minutes: { type: 'number' },
      daily_budget_minutes: { type: 'number' },
      shadow_mode: {
        type: 'boolean',
        description:
          'Browser/Supervisor observation defaults to true. github_issue_watch defaults false because it performs only bounded read-only observation and evidence recording.',
      },
      backoff_base_minutes: { type: 'number' },
      backoff_max_minutes: { type: 'number' },
      include_occurrences: { type: 'boolean' },
      plan_id: { type: 'string' },
      parent_plan_id: {
        type: 'string',
        description:
          'For plan_create only: optional immutable parent Plan used to refine authored planning into a tree. Parent and child must share the same optional Requirement owner. This relation never grants execution, progress, approval, or scheduling authority.',
      },
      superseded_by: {
        type: 'string',
        description:
          'For plan_revise only: record the one-way successor Plan lineage. Once set it cannot be cleared or redirected; current Plan listings exclude the predecessor without restoring legacy Plan lifecycle semantics.',
      },
      scope_key: {
        type: 'string',
        description:
          'For project-scoped plan_create, must equal project_id. It records the Project-owned Plan lineage; it is not a repo_id, execution owner, or repository mutex.',
      },
      source_revision: {
        type: 'string',
        description: 'Repository revision observed during read-only planning preflight.',
      },
      plan_items: {
        type: 'array',
        maxItems: 100,
        items: {
          type: 'object',
          required: ['id', 'objective'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', maxLength: 200 },
            objective: { type: 'string', maxLength: 2000 },
            dependencies: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 200 } },
          },
        },
        description:
          'Thin model-authored Plan items for plan_create/plan_revise. Items are descriptive working memory only and never own paths, checks, Work, scheduling, or acceptance.',
      },
      non_goals: { type: 'array', items: { type: 'string' } },
      assumptions: { type: 'array', items: { type: 'string' } },
      resolved_decisions: { type: 'array', items: { type: 'string' } },
      stop_conditions: { type: 'array', items: { type: 'string' } },
      replan_conditions: { type: 'array', items: { type: 'string' } },
      integration_strategy: { type: 'string' },
      approval_confirmed: { type: 'boolean' },
      dry_run: { type: 'boolean', description: 'Defaults to true for repair.' },
      repair_operation: { type: 'string', enum: ['diagnose', 'repair', 'verify', 'handoff'] },
      authorize_destructive_cleanup: { type: 'boolean' },
      detail_level: { type: 'string', enum: ['summary', 'detail'] },
      reason: { type: 'string', description: 'Bounded reason for Autopilot revoke, a work stop, or repair record.' },
    },
    [],
    false,
  ),
  definition(
    'get_job',
    'Read one durable Execution Job. Summary is the default; opt in to full state only when needed.',
    {
      job_id: { type: 'string' },
      repo_id: repoId,
      include_events: { type: 'boolean' },
      detail_level: { type: 'string', enum: ['summary', 'full'] },
      wait: { type: 'boolean', description: 'When true, wait for terminal status before returning digest.' },
      wait_ms: { type: 'number' },
    },
    ['job_id'],
  ),
  definition(
    'get_artifact',
    'Read one bounded Evidence Plane artifact/evidence handle by opaque id. repo_id is optional and used only to adopt a historical repository-partitioned handle once.',
    {
      artifact_id: { type: 'string' },
      repo_id: {
        ...repoId,
        description: 'Legacy repository hint only. Omit for canonical ForgeInstance output handles.',
      },
      max_bytes: { type: 'number' },
    },
    ['artifact_id'],
  ),
  definition('list_jobs', 'List durable Execution Jobs for one repository. Summary is the default.', {
    repo_id: repoId,
    limit: { type: 'number' },
    detail_level: { type: 'string', enum: ['summary', 'full'] },
  }),
  definition(
    'cancel_job',
    'Cancel one queued or running durable Execution Job.',
    { job_id: { type: 'string' }, repo_id: repoId, reason: { type: 'string' } },
    ['job_id'],
    false,
  ),
  definition('controller_ready', 'Return one binary Runtime readiness decision with bounded diagnostic evidence.', {
    repo_id: repoId,
  }),
  definition(
    'repository_runtime_snapshot',
    'Read the materialized runtime projection without scanning historical state.',
    { repo_id: repoId },
  ),
  definition(
    'schedule_dedupe_report',
    'Read-only report that groups duplicate schedules by semantic trigger/action identity.',
    {
      repo_id: repoId,
    },
    ['repo_id'],
  ),
  definition(
    'schedule_dedupe_apply',
    'Pause duplicate schedules after explicit authorization, keeping one canonical enabled schedule per semantic identity.',
    {
      repo_id: repoId,
      dry_run: { type: 'boolean', description: 'When true, only returns the proposed changes.' },
      confirm_authorization: { type: 'boolean', description: 'Must be true unless dry_run is true.' },
    },
    ['repo_id'],
  ),
  definition(
    'runtime_performance_diagnostics',
    'Diagnose forge host performance, orphan workers, Local Controller presence, and cleanup candidates.',
    {
      repo_id: repoId,
      include_processes: {
        type: 'boolean',
        description: 'Include bounded forge related process samples. Defaults to true.',
      },
      include_temp_dirs: {
        type: 'boolean',
        description: 'Include bounded forge temporary directory scan. Defaults to true.',
      },
      cleanup_preview: {
        type: 'boolean',
        description: 'Return a no-side-effect cleanup plan for orphan workers and stale temp entries.',
      },
    },
  ),
  definition(
    'capability_recovery_probe',
    'Read-only Runtime diagnostic evidence. This tool never starts, stops, restarts, repairs, or replaces Runtime modules.',
    {
      repo_id: repoId,
      recent_errors: { type: 'array', items: { type: 'string' } },
      command_preview_available: { type: 'boolean' },
      command_execute_available: { type: 'boolean' },
      issue_tools_available: { type: 'boolean' },
      job_tools_available: { type: 'boolean' },
    },
  ),
  definition(
    'capability_recovery_plan',
    'Return a diagnostic handoff plan without Runtime lifecycle actions or automatic source repair.',
    {
      repo_id: repoId,
      recent_errors: { type: 'array', items: { type: 'string' } },
    },
  ),
  definition(
    'capability_recovery_apply',
    'Apply one currently supported bounded recovery action after explicit authorization. Runtime lifecycle actions are outside this surface.',
    {
      repo_id: repoId,
      action_id: { type: 'string' },
      confirm_authorization: { type: 'boolean' },
      authorization: { type: 'string', description: 'Must equal action_id for actions that require authorization.' },
      reason: { type: 'string' },
      min_age_minutes: { type: 'number' },
      max_candidates: { type: 'number' },
    },
    ['action_id'],
    false,
  ),
  definition(
    'runtime_maintenance_status',
    'Read the self-contained runtime maintenance plan without invoking execute_command or creating Local Job tickets.',
    {
      repo_id: repoId,
      min_age_minutes: { type: 'number' },
      max_candidates: { type: 'number' },
      cancel_pending_approvals: { type: 'boolean' },
    },
  ),
  definition(
    'runtime_maintenance_apply',
    'Apply one bounded runtime maintenance action without invoking execute_command or creating Local Job tickets.',
    {
      repo_id: repoId,
      action_id: {
        type: 'string',
        enum: [
          'local_jobs_reconcile',
          'quarantine_unreadable_local_jobs',
          'runtime_storage_finalize_relocation',
          'rebuild_projection',
          'full_maintenance_pass',
        ],
      },
      confirm_maintenance: { type: 'boolean' },
      authorization: { type: 'string', description: 'Must equal action_id.' },
      min_age_minutes: { type: 'number' },
      max_candidates: { type: 'number' },
      cancel_pending_approvals: { type: 'boolean' },
    },
    ['action_id', 'confirm_maintenance', 'authorization'],
    false,
  ),
  definition(
    'workspace_auth_status',
    'Summarize Workspace/Gmail auth readiness without returning or persisting secrets.',
    {
      repo_id: repoId,
    },
  ),
  definition(
    'workspace_auth_login_prepare',
    'Prepare a state-protected local Google Workspace/Gmail OAuth login with PKCE and Keychain persistence.',
    {
      repo_id: repoId,
      service: { type: 'string', enum: ['gmail', 'calendar', 'tasks', 'google-workspace'] },
      scopes: { type: 'array', items: { type: 'string' } },
      redirect_uri: { type: 'string' },
    },
  ),
  definition(
    'external_filesystem_targets_list',
    'List pre-authorized external filesystem targets. Does not expose arbitrary absolute-path access.',
    {
      repo_id: repoId,
    },
  ),
  definition(
    'external_filesystem_grant_preview',
    'Preview a read-only external filesystem grant for a narrow absolute directory without writing config.',
    {
      repo_id: repoId,
      grant_key: { type: 'string' },
      root_path: { type: 'string' },
      mode: { type: 'string', enum: ['read', 'copy_into_repo'] },
      expires_in_minutes: { type: 'number', description: 'Optional expiry in minutes, capped at 24h. Defaults to 8h.' },
      reason: { type: 'string' },
    },
    ['grant_key', 'root_path', 'reason'],
  ),
  definition(
    'external_filesystem_grant_apply',
    'Apply a previously previewed read-only external filesystem grant with explicit authorization.',
    {
      repo_id: repoId,
      grant_key: { type: 'string' },
      root_path: { type: 'string' },
      mode: { type: 'string', enum: ['read', 'copy_into_repo'] },
      expires_in_minutes: { type: 'number', description: 'Optional expiry in minutes, capped at 24h. Defaults to 8h.' },
      reason: { type: 'string' },
      preview_ticket_id: { type: 'string' },
      confirm_authorization: { type: 'boolean' },
    },
    ['grant_key', 'root_path', 'reason', 'preview_ticket_id', 'confirm_authorization'],
    false,
  ),
  definition(
    'external_filesystem_text_snapshot',
    'Read a bounded text/directory snapshot from a pre-authorized external filesystem target key.',
    {
      repo_id: repoId,
      target_key: { type: 'string' },
      path: { type: 'string' },
      max_chars: { type: 'number' },
    },
    ['target_key'],
  ),
  definition(
    'runtime_storage_repair_preview',
    'Preview repo-scoped local-jobs runtime storage repair candidates without mutation.',
    {
      repo_id: repoId,
      min_age_minutes: { type: 'number' },
      max_candidates: { type: 'number' },
    },
  ),
  definition(
    'runtime_storage_repair_apply',
    'Apply safe repo-scoped local-jobs runtime storage repairs after explicit confirmation.',
    {
      repo_id: repoId,
      candidate_ids: { type: 'array', items: { type: 'string' } },
      min_age_minutes: { type: 'number' },
      max_candidates: { type: 'number' },
      confirm_repair: { type: 'boolean' },
    },
    ['confirm_repair'],
    false,
  ),
  definition(
    'list_plugins',
    'List controller plugins and the selected repository plugins. When repo_id is omitted, the current repository context is included automatically; with multiple repositories, provide repo_id. Uses registered manifest snapshots with last-observed capability health; action execution independently validates provider identity and readiness.',
    {
      repo_id: repoId,
    },
  ),
  definition(
    'get_plugin',
    'Read one repository or controller-scoped plugin manifest including action schemas and policy requirements.',
    {
      repo_id: repoId,
      plugin_id: { type: 'string' },
    },
    ['plugin_id'],
  ),
  definition(
    'capability_execute',
    'Execute one typed Forge core capability through its canonical substrate owner. Discover the exact action schema with rh_context capability_id first. This stable facade prevents one top-level MCP tool per atomic repository operation; plugin capabilities continue to use plugin_action_execute.',
    {
      repo_id: repoId,
      checkout_id: { type: 'string', description: 'Optional exact checkout identity.' },
      capability_id: { type: 'string', description: 'Exact core capability identity returned by rh_context.' },
      action: { type: 'string', description: 'Exact capability action returned by rh_context.' },
      request_id: { type: 'string', description: 'Stable idempotency identity for this invocation.' },
      arguments: { type: 'object', description: 'Action-specific arguments validated by the capability owner.' },
    },
    ['capability_id', 'action', 'request_id'],
    false,
  ),
  definition(
    'plugin_action_execute',
    'Execute one typed repository or controller-scoped plugin action through the plugin provider authority—including Forge Computer (plugin_id="computer") for operating macOS desktop apps, Chrome/Vivaldi browser tabs, screenshots, and UI automation, as well as ios, github, app_store_connect, plugin_management, and external providers. Use rh_context(operation="list") or rh_context(capability_id="plugin.<pluginId>.<actionId>") to discover exact action schemas/policy; an "unprobed" discovery state verifies live readiness on demand and does not mean the plugin is unavailable. For confirmation=authorization, normal host permission is authoritative and an exact-target Forge capability grant may be reused; do not set confirm_authorization merely because an ordinary authorization-class action was previously allowed. Strong-confirmation actions still require their explicit confirmation contract.',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description: 'Optional exact checkout identity for repository-scoped plugin actions.',
      },
      plugin_id: { type: 'string' },
      action_id: { type: 'string' },
      request_id: { type: 'string' },
      arguments: { type: 'object' },
      timeout_ms: { type: 'number' },
      confirm_authorization: {
        type: 'boolean',
        description:
          'Explicit confirmation flag for strong_confirmation actions. Ordinary confirmation=authorization actions follow the host permission model and do not require this field.',
      },
      confirmation_text: {
        type: 'string',
        description: 'Exact confirmation text for strong_confirmation actions only.',
      },
    },
    ['plugin_id', 'action_id', 'request_id'],
    false,
  ),
  definition(
    'toolchain_plugin_summary',
    'Return a redacted, low-interception plugin summary without raw config files or full action schemas.',
    {
      repo_id: repoId,
      plugin_id: { type: 'string' },
    },
    ['plugin_id'],
  ),
  definition(
    'review_artifacts_prepare',
    'Create bounded repo-local review artifact roots for browser/iOS screenshot review workflows.',
    { repo_id: repoId },
    [],
    false,
  ),
  definition(
    'review_artifacts_index',
    'Index bounded repo-local browser/iOS screenshots, logs, and build reports for visual review.',
    { repo_id: repoId, limit: { type: 'number' } },
  ),
  definition('browser_review_packet', 'Build a browser visual review packet from indexed browser screenshots.', {
    repo_id: repoId,
    limit: { type: 'number' },
  }),
  definition(
    'ios_review_packet',
    'Build or capture an iOS visual review packet from simulator screenshots and logs.',
    {
      repo_id: repoId,
      udid: { type: 'string' },
      label: { type: 'string' },
      capture: { type: 'boolean' },
      limit: { type: 'number' },
    },
    [],
    false,
  ),
  definition(
    'workflow_watchdog_report',
    'Diagnose stuck repository workflows across execution jobs, local bridge jobs, schedules, and runtime processes.',
    {
      repo_id: repoId,
      stale_minutes: { type: 'number' },
      include_processes: { type: 'boolean' },
    },
  ),
  definition(
    'runtime_cleanup_preview',
    'Preview stale forge temp directories, terminal local jobs, and historical attention cleanup candidates.',
    {
      repo_id: repoId,
      min_age_minutes: { type: 'number' },
      include_temp_dirs: { type: 'boolean' },
      include_terminal_local_jobs: { type: 'boolean' },
      include_legacy_runs: { type: 'boolean' },
      include_historical_attention: { type: 'boolean' },
      max_candidates: { type: 'number' },
      request_id: { type: 'string', minLength: 1, maxLength: 160 },
      apply_mode: { type: 'string', enum: ['sync', 'async'] },
      interactive_wait_ms: { type: 'number', minimum: 0, maximum: 5_000 },
    },
  ),
  definition(
    'runtime_cleanup_apply',
    'Apply safe cleanup candidates. Requires confirm_cleanup=true and remains limited to explicit forge candidates.',
    {
      repo_id: repoId,
      min_age_minutes: { type: 'number' },
      include_temp_dirs: { type: 'boolean' },
      include_terminal_local_jobs: { type: 'boolean' },
      include_legacy_runs: { type: 'boolean' },
      include_historical_attention: { type: 'boolean' },
      max_candidates: { type: 'number' },
      confirm_cleanup: { type: 'boolean' },
      request_id: { type: 'string', minLength: 1, maxLength: 160 },
      apply_mode: { type: 'string', enum: ['sync', 'async'] },
      interactive_wait_ms: { type: 'number', minimum: 0, maximum: 5_000 },
    },
    [],
    false,
  ),
  definition(
    'request_release_gate',
    'Return an explicit external-Controller handoff for release evidence. Push, tag, and publish remain separately authorized.',
    { repo_id: repoId, request_id: { type: 'string' } },
    [],
    false,
  ),
];

export const connectorExposedTools = runtimeToolDefinitions.map((tool) => tool.name);
export const currentCallableTools = new Set(connectorExposedTools);
