/**
 * MCP tool schema definitions for the Repository tool surface.
 *
 * Definitions only: execution authority lives in the protocol-neutral
 * repository-tool-dispatch module, which every transport shares.
 */
import type { McpToolDefinition } from '../../../packages/protocols/mcp/tool-contract';

function definition(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
  readOnlyHint = false,
  destructiveHint = false,
): McpToolDefinition {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
    annotations: { readOnlyHint, openWorldHint: false, destructiveHint },
  };
}

const repoId = { type: 'string', description: 'Stable Repository Registry repoId.' };

export const repositoryToolDefinitions: McpToolDefinition[] = [
  definition(
    'repository_register',
    'Register a Git repository with the Controller.',
    {
      path: { type: 'string' },
      display_name: { type: 'string' },
      remote_url: { type: 'string' },
      default_branch: { type: 'string' },
      detail_level: {
        type: 'string',
        enum: ['summary', 'detail'],
        description: 'Defaults to summary; detail returns full checkout and migration evidence.',
      },
    },
    ['path'],
  ),
  definition(
    'repository_latest_source_diagnose',
    'Read-only diagnosis that compares sibling project directories and recommends the latest usable source tree.',
    {
      path: { type: 'string', description: 'Absolute local project path.' },
      repo_id: repoId,
    },
    [],
    true,
  ),
  definition(
    'repository_bootstrap_local_project',
    'Safely initialize and optionally register a trusted non-Git local project directory.',
    {
      path: { type: 'string', description: 'Absolute local project path.' },
      display_name: { type: 'string' },
      default_branch: { type: 'string' },
      mode: { type: 'string', enum: ['init_git_only', 'init_git_and_register', 'replace_registration'] },
      replace_registered_repo_id: repoId,
      confirm_authorization: {
        type: 'boolean',
        description: 'Must be true to authorize Git initialization and registration.',
      },
    },
    ['path', 'confirm_authorization'],
    false,
    true,
  ),
  definition(
    'repository_list',
    'List registered repositories.',
    {
      include_removed: { type: 'boolean' },
    },
    [],
    true,
  ),
  definition(
    'repository_get',
    'Inspect one registered repository.',
    {
      repo_id: repoId,
      include_removed: { type: 'boolean' },
      detail_level: {
        type: 'string',
        enum: ['summary', 'detail'],
        description: 'Defaults to summary; detail returns the complete checkout history.',
      },
    },
    ['repo_id'],
    true,
  ),
  definition(
    'read_repository_file',
    'Read a line range from one policy-readable repository file.',
    {
      repo_id: repoId,
      checkout_id: { type: 'string' },
      path: { type: 'string' },
      start_line: { type: 'number' },
      end_line: { type: 'number' },
    },
    ['path'],
    true,
  ),
  definition(
    'repository_manage',
    'Inspect, validate, refresh, update metadata, disable, or soft-remove a registered repository.',
    {
      repo_id: repoId,
      operation: {
        type: 'string',
        enum: ['inspect', 'validate', 'refresh', 'update', 'disable', 'remove'],
        description:
          'Defaults to inspect. Reconciles checkout drift on inspect, validates/migrates on validate, refreshes metadata on refresh, updates mutable fields on update, disables execution on disable, or soft-removes on remove.',
      },
      include_removed: { type: 'boolean' },
      detail_level: {
        type: 'string',
        enum: ['summary', 'detail'],
        description: 'Defaults to summary; detail returns full checkout/migration evidence.',
      },
      display_name: { type: 'string' },
      default_branch: { type: 'string' },
      enabled: { type: 'boolean' },
      checkout_id: {
        type: 'string',
        description:
          'Exact checkout to persist as the single stable development target when checkout_policy is set. Mutually exclusive with canonical_targets.',
      },
      canonical_targets: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            repo_id: repoId,
            checkout_id: { type: 'string' },
            branch: {
              type: 'string',
              description: 'Optional exact branch; defaults to the registered checkout branch.',
            },
          },
          required: ['repo_id', 'checkout_id'],
          additionalProperties: false,
        },
        description:
          'Explicit allowed target set for one logical source on this Forge instance. Use instead of checkout_id when multiple physical lanes are intentionally canonical.',
      },
      checkout_policy: {
        type: 'string',
        enum: ['canonical', 'adaptive', 'isolated'],
        description:
          'Source-level checkout placement policy. Requires checkout_id or canonical_targets on update; never persists current/active as authority.',
      },
      development_branch: {
        type: 'string',
        description: 'Optional exact development branch persisted with the source policy.',
      },
      expected_policy_revision: {
        type: 'number',
        description: 'Optional SourcePolicy CAS revision.',
      },
    },
    ['repo_id'],
  ),
  definition(
    'repository_workbench',
    'Return Workbench state or invoke one bounded Thin Harness operation without adding top-level MCP tools. Prefer direct execute_command/read_repository_file for one or two model-directed reads. When three or more independent read/search/status/diff operations are already known on the same checkout, prefer lanes_execute so one MCP round trip fans them out concurrently inside Forge. Use batch_execute only for a coherent multi-step operation with known scope; neither lanes nor batch is a broad source-search router.',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description:
          'Optional exact checkout identity. For summary, includes live Git status for that checkout; for batch/lanes operations, scopes execution.',
      },
      include_removed: { type: 'boolean' },
      operation: {
        type: 'string',
        enum: ['summary', 'batch_execute', 'lanes_execute', 'lanes_integrate', 'execution_route'],
        description:
          'Defaults to summary. Use batch_execute for coherent multi-step repository capability execution. Prefer lanes_execute for three or more already-known independent reads/searches/status/diff operations on one checkout so Forge can run them concurrently behind one MCP round trip. Workflow/mode selection belongs to the model/user, not Workbench.',
      },
      payload: {
        type: 'object',
        description:
          'Operation-specific bounded arguments. Batch write operations should include request_id. For batch_execute: { steps:[{id?, kind, input}], stop_on_error?, allowed_paths?, timeout_ms?, request_id?, purpose? }. For lanes_execute: { read_lanes:[{id?, kind: search|read_file|git_status|git_diff|run_short_command, input}], fail_fast?, max_concurrency?, include_latency_breakdown? }.',
        additionalProperties: true,
      },
    },
  ),
  definition(
    'repository_git_manage',
    'Manage local/remote Git branches and linked worktrees safely (create, switch, merge, delete branch, or preview/remove worktree).',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description: 'Optional checkout identity; required for worktree removal.',
      },
      operation: {
        type: 'string',
        enum: ['create_branch', 'switch_branch', 'merge_branch', 'delete_branch', 'remove_worktree'],
      },
      branch: { type: 'string' },
      start_point: { type: 'string' },
      switch_to: { type: 'boolean' },
      no_ff: { type: 'boolean' },
      force: { type: 'boolean' },
      remote: { type: 'boolean' },
      expected_remote_sha: { type: 'string' },
      approval_request_id: { type: 'string' },
      expected_head: { type: 'string' },
      expected_identity: { type: 'string' },
      preview_token: { type: 'string' },
      confirm_cleanup: { type: 'boolean' },
    },
    ['operation'],
  ),
  definition(
    'repository_git_commit',
    'Stage optional explicit paths and commit through a structured Git action.',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description: 'Optional checkout identity for repositories with multiple local clones.',
      },
      message: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' } },
      allow_empty: { type: 'boolean' },
    },
    ['message'],
  ),
  definition(
    'repository_git_finish_workflow',
    'Finish the current feature workflow: require clean tree, switch to target, merge feature branch, and delete it by default.',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description: 'Optional checkout identity for repositories with multiple local clones.',
      },
      feature_branch: { type: 'string', description: 'Defaults to the current branch.' },
      target_branch: { type: 'string', description: 'Defaults to repository defaultBranch or main.' },
      delete_branch: { type: 'boolean', description: 'Defaults to true.' },
      no_ff: { type: 'boolean', description: 'Use --no-ff instead of the default --ff-only.' },
    },
    [],
  ),
  definition(
    'execute_command',
    'Single terminal entry. Registered repository commands use Process Runtime handles; workspace_root targets are bounded direct execution (maximum 30 seconds, no durable handle). No Work or Plan required. Ordinary commands follow host permissions; host scope uses the existing explicit Full Access setting without a second Forge Grant or per-command confirmation.',
    {
      repo_id: repoId,
      checkout_id: {
        type: 'string',
        description: 'Optional checkout identity for repositories with multiple local clones.',
      },
      scope: {
        type: 'string',
        enum: ['repository', 'host'],
        description:
          'Defaults to repository; host requires the existing explicit Full Access setting and authenticated caller, with no additional Forge Grant.',
      },
      command: {
        anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }],
        description:
          'Repository: typed argv or shell string; host: typed argv (use shell_command for an explicit host shell).',
      },
      shell_command: {
        type: 'string',
        description: 'Host shell only; mutually exclusive with command and requires scope=host.',
      },
      request_id: { type: 'string', description: 'Stable invocation id for reconnect without duplicate effects.' },
      isolate: {
        type: 'boolean',
        description:
          'Request a Forge-managed isolated checkout under adaptive source policy. Isolated policy implies this for source writes; canonical policy rejects it.',
      },
      confirm_one_time_isolation: {
        type: 'boolean',
        description:
          'Escalate isolate=true for exactly this call only, on a source whose checkout policy is "current" (the ' +
          'default) or has no persisted policy. Ask the user before setting this. Does not change the persisted ' +
          'source policy -- the next call without this flag is rejected again. For a lasting change instead, call ' +
          'repository_manage with checkout_policy="adaptive" or "isolated".',
      },
      cwd: { type: 'string', description: 'Optional root-relative working directory.' },
      mutation_paths: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        description:
          'Optional model-declared repository-relative paths/directories this command may mutate. Forge converts these to mechanical source-write claims; this narrows concurrency scope but never grants command permission.',
      },
      bot_run_id: {
        type: 'string',
        description:
          'Optional active Bot session run id for opt-in phase write-policy enforcement. Omitted for ordinary calls with zero overhead.',
      },
      workspace_root: {
        type: 'string',
        description:
          'Absolute existing directory used as an ephemeral execution root. Mutually exclusive with repo_id/checkout_id; direct commands are capped at 30 seconds with no durable Process handle. Use a registered repository checkout for longer operations.',
      },
      dry_run: {
        type: 'boolean',
        description:
          'Preview without executing: returns command classification, approval token and Git snapshots for repository/workspace target.',
      },
      approval_token: {
        type: 'string',
        description: 'Exact approval token returned by execute_command(dry_run=true).',
      },
      approval_request_id: { type: 'string', description: 'Resolved approvalRequestId returned by approval_resolve.' },
      timeout_ms: {
        type: 'number',
        description:
          'Optional execution timeout in milliseconds; workspace_root direct execution is capped at 30000ms even if a larger budget is requested.',
      },
      max_output_bytes: {
        type: 'number',
        minimum: 1024,
        maximum: 1048576,
        description: 'Captured output limit 1024–1048576 bytes.',
      },
      interactive_wait_ms: {
        type: 'number',
        description:
          'Optional short attachment window for registered repositories; long commands there return a handle. workspace_root direct execution never returns a Process handle.',
      },
    },
  ),

  // Thin Harness V1 is exposed through repository_workbench operations to keep the stable tool surface bounded.
];

export const repositoryToolNames = repositoryToolDefinitions.map((tool) => tool.name);
