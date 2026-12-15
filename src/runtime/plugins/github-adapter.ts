import {
  getGitHubPluginStatus,
  loadGitHubPluginConfig,
  saveGitHubPluginConfig,
  type GitHubPluginConfig,
  type GitHubPluginStatus,
} from './github-config';
import {
  dispatchGitHubWorkflow,
  listGitHubWorkflowRuns,
  listGitHubWorkflows,
  readGitHubProjectItems,
  readGitHubProjectIssue,
  readGitHubProjectIssueTimeline,
  updateGitHubIssueBodyWithCas,
} from './github-client';
import { AssistantPluginError } from './errors';
import type {
  AssistantPluginActionDescriptor,
  AssistantPluginActionExecutionInput,
  AssistantPluginCapability,
  AssistantPluginManifest,
  AssistantPluginPermissionScope,
} from './types';

const GITHUB_PLUGIN_ID = 'github';

function now(): string {
  return new Date().toISOString();
}

function githubPermissions(ready: boolean, projectConfigured: boolean): AssistantPluginPermissionScope[] {
  return [
    {
      scope: 'github:issues:write',
      mode: 'write',
      description: 'Create, refresh, and close linked GitHub issues.',
      granted: ready,
      required: true,
    },
    {
      scope: 'github:issues:read',
      mode: 'read',
      description: 'Read complete current Issue content and returned comments for selected Project items.',
      granted: ready,
      required: false,
    },
    {
      scope: 'github:projects:read',
      mode: 'read',
      description: 'Read the configured GitHub Project item statuses without local copies.',
      granted: ready,
      required: false,
    },
    {
      scope: 'github:projects:write',
      mode: 'write',
      description: 'Add linked issues to a configured GitHub Project.',
      granted: ready && projectConfigured,
      required: projectConfigured,
    },
    {
      scope: 'github:actions:read',
      mode: 'read',
      description: 'List GitHub Actions workflows and recent workflow runs.',
      granted: ready,
      required: false,
    },
    {
      scope: 'github:actions:write',
      mode: 'write',
      description: 'Dispatch an explicitly named workflow_dispatch workflow.',
      granted: ready,
      required: false,
    },
    {
      scope: 'controller:issues:write',
      mode: 'write',
      description: 'Persist linked GitHub metadata back into controller issue state.',
      granted: true,
      required: true,
    },
  ];
}

function githubCapabilities(): AssistantPluginCapability[] {
  return [
    {
      capabilityId: 'issue-sync',
      title: 'Issue Sync',
      description: 'Optional external GitHub issue mirror only (Forge-native Requirements are the default authority; do not register routine requirements in GitHub Issues unless explicitly requested).',
      scopes: ['github:issues:write', 'controller:issues:write'],
      actions: ['configure', 'publish_issue', 'refresh_issue', 'close_issue'],
    },
    {
      capabilityId: 'project-sync',
      title: 'Project Sync',
      description: 'Attach published issues to a configured GitHub Project when project settings exist.',
      scopes: ['github:projects:read', 'github:projects:write', 'github:issues:read', 'github:issues:write'],
      actions: ['configure', 'publish_issue', 'list_project_items', 'read_project_issue', 'update_project_issue_body'],
    },
    {
      capabilityId: 'actions-ci',
      title: 'GitHub Actions CI',
      description: 'List workflow definitions and runs, and dispatch an explicitly named workflow_dispatch workflow.',
      scopes: ['github:actions:read', 'github:actions:write'],
      actions: ['list_workflows', 'list_workflow_runs', 'dispatch_workflow'],
    },
  ];
}

function githubActions(_projectConfigured: boolean): AssistantPluginActionDescriptor[] {
  return [
    {
      actionId: 'configure',
      title: 'Configure GitHub plugin',
      description: 'Enable or update the authoritative GitHub plugin configuration.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['controller:issues:write'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          repository: { type: 'string' },
          clear_repository: { type: 'boolean' },
          sync_mode: { type: 'string', enum: ['manual', 'checkpoint'] },
          include_tasks: { type: 'boolean' },
          project_owner: { type: 'string' },
          project_number: { type: 'number' },
          clear_project: { type: 'boolean' },
          status_field: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'publish_issue',
      title: 'Publish controller issue',
      description: 'Optional external mirror only: create or update the linked GitHub issue when explicitly requested (do not use for routine Forge requirement tracking).',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['github:issues:write', 'github:projects:write', 'controller:issues:write'],
      resourceClaims: [
        { resource: 'remote', mode: 'exclusive' },
        { resource: 'repo-state', mode: 'write' },
      ],
      argumentsSchema: {
        type: 'object',
        properties: {
          issue_id: { type: 'string' },
        },
        required: ['issue_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'refresh_issue',
      title: 'Refresh linked GitHub issue',
      description: 'Refresh linked GitHub issue metadata back into controller issue state.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['github:issues:write', 'controller:issues:write'],
      resourceClaims: [
        { resource: 'remote', mode: 'exclusive' },
        { resource: 'repo-state', mode: 'write' },
      ],
      argumentsSchema: {
        type: 'object',
        properties: {
          issue_id: { type: 'string' },
        },
        required: ['issue_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_project_items',
      title: 'Read GitHub Project items',
      description: 'Read-only GitHub Project inventory across all repositories; optional repository filter.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['github:projects:read'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', minimum: 1, maximum: 100 },
          repository: {
            type: 'string',
            maxLength: 160,
            description: 'Optional repository filter; omitted returns items from every repository in the Project.',
          },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'read_project_issue',
      title: 'Read GitHub Project Issue detail',
      description:
        'Read the exact linked Issue body, metadata and returned comments without changing the GitHub or Forge progress authorities.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['github:issues:read'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          issue_url: { type: 'string', maxLength: 512 },
          include_comments: { type: 'boolean' },
          comment_limit: { type: 'number', minimum: 1, maximum: 50 },
          include_timeline: { type: 'boolean' },
        },
        required: ['issue_url'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'update_project_issue_body',
      title: 'Update GitHub Project Issue body with CAS',
      description:
        'Optional external mirror only: replace a linked GitHub Issue body in place with CAS when explicitly requested (Forge-native Requirements remain the default authority).',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['github:issues:read', 'github:issues:write'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          issue_url: { type: 'string', maxLength: 512 },
          next_body: { type: 'string', maxLength: 262_144 },
          expected_body_sha256: { type: 'string', maxLength: 64 },
          expected_updated_at: { type: 'string', maxLength: 64 },
        },
        required: ['issue_url', 'next_body'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_workflows',
      title: 'List GitHub Actions workflows',
      description: 'List workflow definitions for the configured GitHub repository.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['github:actions:read'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', minimum: 1, maximum: 100 },
          include_disabled: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_workflow_runs',
      title: 'List GitHub Actions runs',
      description: 'List recent GitHub Actions workflow runs with optional workflow, branch, and status filters.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['github:actions:read'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          workflow: { type: 'string' },
          branch: { type: 'string' },
          status: { type: 'string' },
          limit: { type: 'number', minimum: 1, maximum: 100 },
          include_disabled: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'dispatch_workflow',
      title: 'Dispatch GitHub Actions workflow',
      description: 'Create a workflow_dispatch event for one explicitly named workflow.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['github:actions:write'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          workflow: { type: 'string' },
          ref: { type: 'string' },
          inputs: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } },
        },
        required: ['workflow'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'close_issue',
      title: 'Close linked GitHub issue',
      description: 'Close the linked GitHub issue after controller acceptance.',
      readOnly: false,
      risk: 'destructive',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'close-github-issue',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['github:issues:write', 'controller:issues:write'],
      resourceClaims: [
        { resource: 'remote', mode: 'exclusive' },
        { resource: 'repo-state', mode: 'write' },
      ],
      argumentsSchema: {
        type: 'object',
        properties: {
          issue_id: { type: 'string' },
        },
        required: ['issue_id'],
        additionalProperties: false,
      },
    },
  ];
}

function buildGitHubManifestProjection(
  config: GitHubPluginConfig,
  status: GitHubPluginStatus,
  previousRevision = 0,
  previousUpdatedAt?: string,
  discoveryOnly = false,
): AssistantPluginManifest {
  const projectConfigured = Boolean(config.projectOwner && config.projectNumber);
  const lifecycleState = !config.enabled
    ? 'disabled'
    : status.ready || !status.probed
      ? 'enabled'
      : status.errors.length > 0
        ? 'error'
        : 'degraded';
  const healthState = !config.enabled
    ? 'disabled'
    : status.ready
      ? 'ready'
      : status.errors.length > 0
        ? 'error'
        : 'degraded';
  return {
    schemaVersion: 1,
    manifestVersion: 1,
    revision: Math.max(1, previousRevision || 1),
    pluginId: GITHUB_PLUGIN_ID,
    provider: 'github',
    displayName: 'GitHub Issue and Project Plugin',
    pluginVersion: '1.0.0',
    authority: {
      strategy: 'derived',
      duplicateStateAllowed: false,
      sourceOfTruth: ['repository-registry:github', 'legacy-import-only:.forge/plugins/github.json'],
    },
    enabled: config.enabled,
    lifecycle: {
      state: lifecycleState,
      reason: !config.enabled
        ? 'GitHub plugin is disabled.'
        : status.ready
          ? 'GitHub CLI authentication and repository mapping are ready.'
          : (status.errors[0] ?? status.warnings[0]),
    },
    health: {
      state: healthState,
      checkedAt: now(),
      ready: status.ready,
      probed: status.probed,
      errors: [...status.errors],
      warnings: [...status.warnings],
      details: {
        repository: status.repository ?? config.repository,
        authenticated: status.authenticated,
        available: status.available,
        capabilities: status.capabilities,
        ...(discoveryOnly ? { discoveryOnly: true, readinessDeferred: true } : {}),
      },
    },
    permissions: githubPermissions(status.ready, projectConfigured),
    capabilities: githubCapabilities(),
    actions: githubActions(projectConfigured),
    updatedAt: previousUpdatedAt ?? now(),
  };
}

export function buildGitHubPluginManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
): AssistantPluginManifest {
  const root = repoRoot ?? process.cwd();
  return buildGitHubManifestProjection(
    loadGitHubPluginConfig(root),
    getGitHubPluginStatus(root),
    previousRevision,
    previousUpdatedAt,
  );
}

export function buildGitHubPluginDiscoveryManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
): AssistantPluginManifest {
  const root = repoRoot ?? process.cwd();
  const config = loadGitHubPluginConfig(root);
  const status: GitHubPluginStatus = {
    config,
    probed: false,
    available: false,
    authenticated: false,
    ready: false,
    repository: config.repository,
    errors: [],
    warnings: config.enabled
      ? ['Discovery-only GitHub manifest; live provider readiness is verified before execution.']
      : ['GitHub plugin is disabled.'],
    capabilities: { issues: false, projects: false, copilotAgentSessions: false },
  };
  return buildGitHubManifestProjection(config, status, previousRevision, previousUpdatedAt, true);
}

function requiredIssueId(value: unknown): string {
  const issueId = typeof value === 'string' ? value.trim() : '';
  if (!issueId)
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'GITHUB_PLUGIN_ISSUE_ID_REQUIRED', {
      retryable: false,
    });
  return issueId;
}

function requireGitHubIssueSyncPort(input: AssistantPluginActionExecutionInput) {
  const port = input.executionPorts?.githubIssueSync;
  if (!port)
    throw new AssistantPluginError('PLUGIN_DEPENDENCY_MISSING', 'GITHUB_ISSUE_SYNC_PORT_REQUIRED', {
      retryable: false,
    });
  return port;
}

export async function executeGitHubPluginAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  switch (input.actionId) {
    case 'configure': {
      const args = input.args;
      const config = saveGitHubPluginConfig(input.repoRoot, {
        enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
        repository:
          args.clear_repository === true ? '' : typeof args.repository === 'string' ? args.repository : undefined,
        syncMode: args.sync_mode === 'checkpoint' ? 'checkpoint' : args.sync_mode === 'manual' ? 'manual' : undefined,
        includeTasks: typeof args.include_tasks === 'boolean' ? args.include_tasks : undefined,
        projectOwner:
          args.clear_project === true ? '' : typeof args.project_owner === 'string' ? args.project_owner : undefined,
        projectNumber:
          args.clear_project === true
            ? null
            : typeof args.project_number === 'number'
              ? args.project_number
              : undefined,
        statusField: typeof args.status_field === 'string' ? args.status_field : undefined,
      });
      return { config, status: getGitHubPluginStatus(input.repoRoot) };
    }
    case 'publish_issue': {
      const issueId = requiredIssueId(input.args.issue_id);
      return { issue: await requireGitHubIssueSyncPort(input).publishIssue(input.repoRoot, issueId) };
    }
    case 'refresh_issue': {
      const issueId = requiredIssueId(input.args.issue_id);
      return (await requireGitHubIssueSyncPort(input).refreshIssue(input.repoRoot, issueId)) as Record<string, unknown>;
    }
    case 'list_project_items': {
      const config = loadGitHubPluginConfig(input.repoRoot);
      if (!config.projectOwner || !config.projectNumber) {
        return { configured: false, items: [], truncated: false };
      }
      const limit = typeof input.args.limit === 'number' ? input.args.limit : 100;
      const repositoryFilter = typeof input.args.repository === 'string' ? input.args.repository : undefined;
      return {
        configured: true,
        owner: config.projectOwner,
        projectNumber: config.projectNumber,
        ...readGitHubProjectItems(input.repoRoot, config.projectOwner, config.projectNumber, limit, repositoryFilter),
      };
    }
    case 'read_project_issue': {
      const issueUrl = typeof input.args.issue_url === 'string' ? input.args.issue_url : '';
      const issue = readGitHubProjectIssue(input.repoRoot, issueUrl, {
        includeComments: input.args.include_comments === true,
        commentLimit: typeof input.args.comment_limit === 'number' ? input.args.comment_limit : undefined,
      });
      return {
        issue,
        ...(input.args.include_timeline === true
          ? { timeline: readGitHubProjectIssueTimeline(input.repoRoot, issueUrl) }
          : {}),
      };
    }
    case 'update_project_issue_body': {
      const issueUrl = typeof input.args.issue_url === 'string' ? input.args.issue_url : '';
      const nextBody = typeof input.args.next_body === 'string' ? input.args.next_body : '';
      const updated = updateGitHubIssueBodyWithCas(input.repoRoot, issueUrl, {
        nextBody,
        expectedBodySha256:
          typeof input.args.expected_body_sha256 === 'string' ? input.args.expected_body_sha256 : undefined,
        expectedUpdatedAt:
          typeof input.args.expected_updated_at === 'string' ? input.args.expected_updated_at : undefined,
      });
      return { issue: updated };
    }
    case 'list_workflows': {
      const config = loadGitHubPluginConfig(input.repoRoot);
      return {
        workflows: listGitHubWorkflows(input.repoRoot, config.repository, {
          limit: typeof input.args.limit === 'number' ? input.args.limit : undefined,
          includeDisabled: input.args.include_disabled === true,
        }),
      };
    }
    case 'list_workflow_runs': {
      const config = loadGitHubPluginConfig(input.repoRoot);
      return {
        runs: listGitHubWorkflowRuns(input.repoRoot, config.repository, {
          workflow: typeof input.args.workflow === 'string' ? input.args.workflow : undefined,
          branch: typeof input.args.branch === 'string' ? input.args.branch : undefined,
          status: typeof input.args.status === 'string' ? input.args.status : undefined,
          limit: typeof input.args.limit === 'number' ? input.args.limit : undefined,
          includeDisabled: input.args.include_disabled === true,
        }),
      };
    }
    case 'dispatch_workflow': {
      const config = loadGitHubPluginConfig(input.repoRoot);
      return dispatchGitHubWorkflow(input.repoRoot, config.repository, {
        workflow: String(input.args.workflow ?? ''),
        ref: typeof input.args.ref === 'string' ? input.args.ref : undefined,
        inputs:
          input.args.inputs && typeof input.args.inputs === 'object' && !Array.isArray(input.args.inputs)
            ? (input.args.inputs as Record<string, string | number | boolean>)
            : undefined,
      });
    }
    case 'close_issue': {
      const issueId = requiredIssueId(input.args.issue_id);
      return { issue: await requireGitHubIssueSyncPort(input).closeIssue(input.repoRoot, issueId) };
    }
    default:
      throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `github/${input.actionId} is not supported.`, {
        retryable: false,
      });
  }
}

export const githubPluginAdapter = {
  pluginId: GITHUB_PLUGIN_ID,
  buildManifest: buildGitHubPluginManifest,
  buildDiscoveryManifest: buildGitHubPluginDiscoveryManifest,
  executeAction: executeGitHubPluginAction,
};
