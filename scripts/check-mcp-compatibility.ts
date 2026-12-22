import { readFileSync } from 'fs';
import { FORGE_TOOL_SURFACE, FORGE_VERSION, forgeToolSurfaceFingerprint } from '../src/runtime/shared/runtime-config';
import { runtimePolicy } from '../adapters/mcp/multi-repository';
import { buildMcpToolDefinitions } from '../adapters/mcp/tool-mapping/tools';
import { controllerExposureSnapshot, projectControllerToolDefinitionForModel } from '../adapters/mcp/toolset';
import type { MultiRepositoryMcpToolContext } from '../adapters/mcp/multi-repository';
import { accessToolDefinitions } from '../adapters/mcp/tool-mapping/access-tools';
import { repositoryToolDefinitions } from '../adapters/mcp/tool-mapping/repository-tools';
import { runtimeToolDefinitions } from '../adapters/mcp/runtime-gateway/runtime-tools';
import { executionToolDefinitions } from '../adapters/mcp/runtime-gateway/execution-tools';
import { processToolDefinitions } from '../adapters/mcp/runtime-gateway/process-tools';
import { PREFERRED_CONTROLLER_TOOL_NAMES, PREFERRED_FACADE_TOOL_NAMES } from '../adapters/mcp/toolset';

// The public tools/list is intentionally bounded. The broader implementation
// registry remains an internal compatibility/capability substrate.
const MAX_PREFERRED_TOOL_COUNT = 24;
const MAX_PREFERRED_TOOL_SCHEMA_BYTES = 30_000;
// Complete-registry migrations are explicit and independent of the stable
// preferred contract. 2026-10-23: retire the nine specialized legacy Markdown,
// PRD/Sprint listing, repository-state summary and controller-packet helpers;
// ordinary repository inspection/Direct Edit and Controller Home remain owners.
// Deliberate retirement: prepare_transfer_artifacts called the already-retired
// task-ledger Writer. The 20 preferred Tool contracts remain unchanged.
// #41 adds one explicit, preview-first registered worktree cleanup operation;
// preferred ChatGPT routing and preferred schemas remain unchanged.
// Forge #313 (2026-11-03): intentional removal of the standalone
// supervisor_task public tool.
// Forge #483 (2026-11-07): Work/WorkHandle/ControllerRound retirement removes
// the remaining Work-bound compatibility tools from the complete registry.
// 2026-11-08: Requirement Autopilot adds one explicit optional rh_autopilot facade.
// It is revision-bound and Runtime-owned; it does not restore Work/Supervisor continuation
// or make Requirement a prerequisite for ordinary Forge use.
// 2026-11-08: managed generic API credentials add one metadata-only rh_credential facade.
// It owns only credential-use AuthorizationGrant lifecycle; macOS Keychain/provider stores remain secret authorities.
// Preferred facade names stay stable; any further complete-registry drift fails closed.
// 2026-11-24 #714: repository_safe_patch_plan/apply, repository_git_diff, and
// repository_git_status are no longer top-level MCP tools; repository.direct_edit and
// repository.git diff/status remain canonical capability_execute routes with the same
// protocol-neutral handlers and status-cache semantics. Refresh the complete registry
// fingerprint for that deliberate contraction; do not relax the preferred tool contract.
// 2026-11-25 #483: physically retire the final work_result_summary and
// work_status_digest compatibility tools. The complete registry contracts by exactly
// those two names; preferred controller names remain unchanged.
// 2026-11-26 #483: retire the final controller worklog tools
// get_worklog_timeline/export_worklog and the inert taskLedger status selector.
// 2026-11-27: retire duplicate top-level mutation aliases apply_patch,
// git_diff_paths/git_stage_paths/git_commit_paths, and the raw git-apply
// repository_change_verify composite. Direct Edit and repository.git capability
// actions remain canonical; validation stays separate through run_check.
// 2026-11-30 #313: restore read_repository_file and repository_get schemas
// after their routing remained live but the registry definitions were accidentally
// dropped. This restores the existing preferred contract and refreshes only the
// complete-registry name fence for the two re-exposed canonical reads.
// 2026-11-30 #300: tools/list is now the bounded preferred surface. Managed credential
// authorization is folded into rh_access credential_* and Requirement Autopilot into
// rh_project autopilot_* so the model-facing name set stays small without dropping capability.
const EXPECTED_INTERNAL_REGISTRY_NAME_FINGERPRINT = '28699eccc1af06e6';

// #197 decomposition authority: the public/frozen Tool Contract is an explicit
// baseline, independent from whichever internal adapter currently defines a
// tool. Adapter extraction may move implementation ownership without silently
// changing names, descriptions, input schemas, or annotations.
const EXPECTED_PREFERRED_CONTROLLER_TOOL_NAMES = [
  'read_repository_file',
  'execute_command',
  'repository_list',
  'repository_get',
  'repository_register',
  'run_check',
  'plugin_action_execute',
  'process_get',
  'process_wait',
  'process_logs',
  'process_cancel',
  'result_read',
  'result_search',
  'rh_access',
  'rh_status',
  'rh_inbox',
  'rh_context',
  'capability_execute',
] as const;
// The stable bounded surface now includes the generic typed capability executor
// already shipped on main. V3 Work objective relations intentionally extend only
// the existing rh_project input schema; both changes must invalidate stale Connector
// schema snapshots without adding a parallel execution or graph authority.
// 2026-11-30 #300: rh_project remains an internal ABI owner but leaves the default
// tools/list; Project semantics load on demand through controller.project_semantics.
const EXPECTED_PREFERRED_TOOL_NAME_FINGERPRINT = '0e11b50a9989bf2c';
// Every public object-schema tool carries shared transport metadata only through
// the final tools/list materialization path. Tool schema revisions
// intentionally invalidate stale Connector schema snapshots.
// 2026-10-15: rh_context gained model-authored search_terms in 5a0f8d839.
// 2026-10-20: rh_context now accepts explicit model-authored equivalent recall
// queries; this intentional input-schema revision invalidates stale Connector
// tool snapshots without adding an internal semantic model or provider.
// 2026-10-21: rh_context documents bounded flat semantic navigation locations.
// 2026-10-27: rh_context describes conversation-context reuse and compact search
// summaries; only descriptive metadata changes, with names and input types intact.
// 2026-10-29: compose the read-only rh_project get_contract operation with
// #483 A02 typed Requirement progress CAS fields. Refresh the exact combined
// schema fingerprint without relaxing the frozen public-contract assertion.
// 2026-11-05: #478 adds model-authored execute_command mutation_paths so the
// model owns semantic mutation scope while Forge enforces mechanical claims.
// 2026-11-07: #483 retires Work-specific outcome_record/experience_record input
// fields and keeps lifecycle-free learning_record/learning_feedback as the
// canonical advisory-memory write path.
// 2026-11-08: Forge Client planning adds optional parent_plan_id to rh_project
// plan_create. This is an authored Plan refinement edge only; it adds no new
// execution, approval, lifecycle, progress, or scheduling authority.
// 2026-11-08: rh_project adds bounded requirement_list discovery so the native
// Planning client reads current Requirement semantics from their canonical owner
// instead of depending on the retired rh_status requirementBoard projection.
// 2026-11-09: #592 adds rh_inbox.scope (list-only all/global) so scoped counts
// come from the inbox owner. Refresh the exact combined schema fingerprint.
// 2026-11-11: #235 documents bounded process_wait attachments (5000ms) and the
// workspace_root direct-execution cap (30000ms); names and input schemas are
// unchanged. Refresh the exact combined schema fingerprint.
// 2026-11-14 integration: #607 describes model-selected retrieval and optional
// semantic context; #650 adds the fixed supervisor_healthcheck schedule type.
// 2026-11-15 #648 extends canonical Project/Requirement membership for tasks
// without Repository placement. 2026-11-16 adds Project-scoped Requirement
// filters, stable sort keys, offset pagination, and case-insensitive Project/Requirement search.
// Schema v20 adds Project-scoped Requirement get/revise protection; v21 exposes
// Project-only creation of repository-backed tasks through canonical placement.
// Schema v22 adds canonical dependency-blocker filtering to the task list.
// Each canonical fingerprint fences stale Connector snapshots.
// 2026-11-16 #648: optional assigned/unassigned task triage filter; existing
// Requirement storage, assignment writer and revision CAS remain unchanged.
// Schema v23 documents Project-scoped Plan identity and the project_id == scope_key rule.
// 2026-11-18 #313 adds task-bound ChatGPT continuation identity and one bounded
// Prompt to the existing Launch Session action.
// 2026-11-24 #714: Direct Edit now routes through the canonical repository.direct_edit
// capability behind capability_execute; the redundant preferred Safe Patch alias is retired.
// Refresh preferred name/schema fingerprints for that deliberate contraction.
// 2026-11-20: revision-bound Autopilot authorization/checkpoint acceptance and
// atomic parent-Requirement CAS for semantic Plan creation add explicit
// expected-revision and approved-checkpoint identity fields. Project Requirement
// hierarchy additionally adds an explicit root-binding flag and parent edge,
// separate from Requirement dependency edges. Refresh the exact fingerprint so
// stale Connector schema snapshots are invalidated.
// 2026-11-22 #483: delete inert historical Work list/get/get_contract enum tokens
// and advertising from the model-facing rh_project schema; Work has no remaining
// read surface. Refresh the exact schema fingerprint.
// 2026-11-22 #483 follow-up: remove advertised work_id fields from rh_context /
// rh_project input schemas (additionalProperties remains false). Refresh fingerprint.
// 2026-11-23: origin/main drifted past the prior preferred schema fence after
// Work-retirement schema cleanup; refresh the exact fingerprint so Connector
// snapshots invalidate without relaxing the frozen public-contract assertion.
// 2026-11-24 #714: repository.git gained the exact bounded diff contract behind
// capability_execute while the preferred tool-name set itself remains unchanged.
// 2026-11-25 #714-H retires rh_context source-search fields and Context Pack; Shell/Read owns source discovery while optional Cognitive/LSP reads remain.
// 2026-11-26 #483 removes TaskLedger/worklog observation compatibility from the
// preferred schemas; refresh the exact schema fence so stale Connector snapshots invalidate.
// 2026-11-27 #718 adds the existing Schedule Engine's read-only github_issue_watch
// mode and bounded repository/issue observation arguments; no second Scheduler
// or model-continuation authority is introduced.
// 2026-11-30 #300: pure read tools no longer advertise unused durable scheduling controls;
// domain-owned tool fields override shared defaults so published constraints stay exact.
// 2026-11-30 #300: routine read tools also omit cognition settlement; terminal process_wait/result_read
// keep it so a meaningful terminal outcome can settle learning without another MCP round trip.
// 2026-11-30 #729: repository_manage gains stable source checkout-policy configuration and
// execute_command gains one explicit isolation hint. Existing preferred tool names remain unchanged;
// refresh the exact schema fence so stale Connector snapshots cannot retain pinned=current semantics.
// 2026-11-30 #730: model-facing tools/list omits advanced admission/queue/execution timeout
// controls everywhere and keeps cognition settlement only on terminal process/result reads;
// the internal call contract continues to accept all hidden advanced fields.
// 2026-12-02: unified first-party plugin/iOS workflow exposure refreshed the published
// preferred schema while preserving the frozen preferred tool-name set. Refresh the
// exact fingerprint so stale Connector snapshots invalidate rather than silently drift.
// 2026-12-10 #750: rh_context adds optional knowledge_layer ('memory' | 'knowledge')
// filter separating experiential memory from versioned knowledge (commit 6eed762e9);
// preferred tool-name set stays unchanged. Refresh the exact schema fingerprint.
// 2026-12-12 #288: rh_access/rh_credential adds credential_list, credential_refresh,
// include_inactive, and provider='forge_local_vault'; preferred tool-name set stays unchanged.
// 2026-12-22: execute_command adds optional bot_run_id for opt-in Bot phase write-policy
// enforcement (commit 2fddcc11e); preferred tool-name set stays unchanged.
const EXPECTED_PREFERRED_TOOL_SCHEMA_FINGERPRINT = '76ac87b45eb68a3a';

const policy = runtimePolicy(process.cwd(), {
  profile: 'controller',
  enableDevRunner: true,
  devRunnerAgents: 'claude',
});

const sourceDefinitionGroups = {
  runtime: runtimeToolDefinitions,
  execution: executionToolDefinitions,
  process: processToolDefinitions,
  access: accessToolDefinitions,
  repository: repositoryToolDefinitions,
  legacyCompatibility: buildMcpToolDefinitions(policy),
};
const sourceGroups = Object.fromEntries(
  Object.entries(sourceDefinitionGroups).map(([group, definitions]) => [group, definitions.map((tool) => tool.name)]),
) as Record<keyof typeof sourceDefinitionGroups, string[]>;
const allDefinitions = Object.values(sourceDefinitionGroups).flat();
const definitionByName = new Map(allDefinitions.map((tool) => [tool.name, tool]));
const fullNames = [...new Set(Object.values(sourceGroups).flat())];
const defaultNames: string[] = [...PREFERRED_CONTROLLER_TOOL_NAMES];
const preferredNames: string[] = [...PREFERRED_FACADE_TOOL_NAMES];
const defaultFingerprint = forgeToolSurfaceFingerprint(defaultNames);
const stableDefinitions = defaultNames
  .map((name) => definitionByName.get(name))
  .filter((tool) => tool !== undefined)
  .map(projectControllerToolDefinitionForModel);
const stableSchemaFingerprint = forgeToolSurfaceFingerprint(stableDefinitions);
const stableSchemaBytes = Buffer.byteLength(JSON.stringify(stableDefinitions));
const fullFingerprint = forgeToolSurfaceFingerprint(fullNames);
const duplicateDefault = defaultNames.filter((name, index) => defaultNames.indexOf(name) !== index);
const missingDefault = defaultNames.filter((name) => !fullNames.includes(name));
const sourceCollisions = Object.entries(sourceGroups).flatMap(([group, names], groupIndex, entries) =>
  names
    .filter((name) => entries.slice(0, groupIndex).some(([, earlier]) => earlier.includes(name)))
    .map((name) => `${group}:${name}`),
);
const recoveryMcpSource = readFileSync(
  new URL('../src/runtime/standalone-recovery/mcp-server.ts', import.meta.url),
  'utf8',
);
const recoveryStatelessMarkers = ['createMcpHandler', 'toNodeHandler', "legacy: 'stateless'", "responseMode: 'auto'"];
const recoverySessionAuthorityMarkers = [
  'McpSessionRegistry',
  'NodeStreamableHTTPServerTransport',
  'Mcp-Session-Reset',
  'sessionIdGenerator',
];

const failures: string[] = [];
for (const marker of recoveryStatelessMarkers) {
  if (!recoveryMcpSource.includes(marker)) {
    failures.push(`Standalone Recovery MCP must remain stateless across protocol eras: missing ${marker}`);
  }
}
for (const marker of recoverySessionAuthorityMarkers) {
  if (recoveryMcpSource.includes(marker)) {
    failures.push(`Standalone Recovery MCP must not own transport-session state: found ${marker}`);
  }
}
if (defaultNames.join('\n') !== EXPECTED_PREFERRED_CONTROLLER_TOOL_NAMES.join('\n')) {
  failures.push(`preferred-name schema contract names changed: ${defaultNames.join(', ')}`);
}
if (defaultFingerprint !== EXPECTED_PREFERRED_TOOL_NAME_FINGERPRINT) {
  failures.push(
    `stable ChatGPT tool-name fingerprint changed: ${defaultFingerprint} != ${EXPECTED_PREFERRED_TOOL_NAME_FINGERPRINT}`,
  );
}
if (stableDefinitions.length !== defaultNames.length) {
  failures.push(
    `preferred-name schema contract definitions are incomplete: ${stableDefinitions.length}/${defaultNames.length}`,
  );
} else if (stableSchemaFingerprint !== EXPECTED_PREFERRED_TOOL_SCHEMA_FINGERPRINT) {
  failures.push(
    `preferred-name schema contract schema fingerprint changed: ${stableSchemaFingerprint} != ${EXPECTED_PREFERRED_TOOL_SCHEMA_FINGERPRINT}`,
  );
}
if (defaultNames.length > MAX_PREFERRED_TOOL_COUNT) {
  failures.push(
    `preferred controller tool list exceeds its advisory size budget: ${defaultNames.length} > ${MAX_PREFERRED_TOOL_COUNT}`,
  );
}
if (stableSchemaBytes > MAX_PREFERRED_TOOL_SCHEMA_BYTES) {
  failures.push(
    'preferred controller schema exceeds byte budget: ' + stableSchemaBytes + ' > ' + MAX_PREFERRED_TOOL_SCHEMA_BYTES,
  );
}
if (duplicateDefault.length)
  failures.push(`preferred-name duplicate names: ${[...new Set(duplicateDefault)].join(', ')}`);
if (missingDefault.length)
  failures.push(`preferred tools missing from registered definitions: ${missingDefault.join(', ')}`);
if (sourceCollisions.length) failures.push(`tool schema authority collisions: ${sourceCollisions.join(', ')}`);
for (const name of PREFERRED_FACADE_TOOL_NAMES) {
  if (!preferredNames.includes(name)) failures.push(`preferred facade surface missing: ${name}`);
  if (!defaultNames.includes(name)) failures.push(`preferred list missing facade tool: ${name}`);
}
if (defaultNames.includes('rh_project')) {
  failures.push('rh_project must remain internal and load through controller.project_semantics, not public tools/list');
}
if (fullNames.length < defaultNames.length) {
  failures.push('complete MCP registry is missing preferred capability names');
}
if (fullFingerprint !== EXPECTED_INTERNAL_REGISTRY_NAME_FINGERPRINT) {
  failures.push(
    `internal MCP registry tool-name fingerprint changed: ${fullFingerprint} != ${EXPECTED_INTERNAL_REGISTRY_NAME_FINGERPRINT}`,
  );
}
const projectedNames = controllerExposureSnapshot({
  policy,
  toolset: 'full',
  controllerHome: process.cwd(),
  repoRoot: process.cwd(),
} as MultiRepositoryMcpToolContext).actualToolNames.sort();
if (projectedNames.join('\n') !== [...defaultNames].sort().join('\n')) {
  failures.push('public MCP projection differs from the bounded preferred controller surface');
}

const rhProjectDefinition = runtimeToolDefinitions.find((tool) => tool.name === 'rh_project');
const rhProjectProperties = (rhProjectDefinition?.inputSchema?.properties ?? {}) as Record<string, unknown>;
for (const field of [
  'checkout_id',
  'workflow_id',
  'workflow_run_id',
  'learning_signals',
  'learning_feedback',
] as const) {
  if (!(field in rhProjectProperties)) failures.push(`stable rh_project Tool Contract missing ${field}`);
}
for (const retiredWorkLearningField of [
  'outcome_observation',
  'experience_draft',
  'quality_adjustment_fingerprint',
] as const) {
  if (retiredWorkLearningField in rhProjectProperties) {
    failures.push(
      `stable rh_project Tool Contract must not restore retired Work-specific learning field ${retiredWorkLearningField}`,
    );
  }
}
if (failures.length) {
  console.error('[mcp-compatibility] FAILED');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(
  JSON.stringify(
    {
      status: 'ok',
      toolSurface: FORGE_TOOL_SURFACE,
      version: FORGE_VERSION,
      preferredToolCount: defaultNames.length,
      preferredFingerprint: defaultFingerprint,
      preferredSchemaFingerprint: stableSchemaFingerprint,
      preferredToolBudget: MAX_PREFERRED_TOOL_COUNT,
      preferredSchemaBytes: stableSchemaBytes,
      preferredSchemaByteBudget: MAX_PREFERRED_TOOL_SCHEMA_BYTES,
      publicToolCount: defaultNames.length,
      internalRegistryToolCount: fullNames.length,
      internalRegistryNameFingerprint: fullFingerprint,
      sourceToolCounts: Object.fromEntries(Object.entries(sourceGroups).map(([name, tools]) => [name, tools.length])),
      sourceCollisions: [...new Set(sourceCollisions)].sort(),
      accessModeChangesSchema: false,
    },
    null,
    2,
  ),
);
