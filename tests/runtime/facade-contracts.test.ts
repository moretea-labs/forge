import { describe, expect, test } from 'bun:test';
import { normalizeCheckIds } from '../../src/runtime/control-plane/facade/check-normalization';
import {
  getCoreCapabilityExecutionSchema,
  listCapabilityDescriptors,
  searchCapabilityDescriptors,
  summarizeCapabilityGroups,
} from '../../src/runtime/control-plane/facade/capability-registry';
import { evaluatePolicyGate } from '../../src/runtime/control-plane/facade/policy-gate';
import { buildFacadeResult } from '../../src/runtime/control-plane/facade/facade-result';
import {
  allowedFacadeOperations,
  validateSuggestedNextActions,
} from '../../src/runtime/control-plane/facade/suggested-actions';
import {
  buildClaudeControllerInvocation,
  buildCodexControllerInvocation,
  buildSuperControllerInvocation,
  type ExternalControllerInvocationRequest,
} from '../../src/runtime/control-plane/launcher/thin-launcher';
import {
  RH_PROJECT_MODEL_OPERATIONS,
  isRhProjectAcceptedOperation,
} from '../../src/runtime/control-plane/facade/rh-project-operation-contract';
import { runtimeToolDefinitions } from '../../adapters/mcp/runtime-gateway/runtime-tool-definitions';
import {
  PROJECT_SEMANTICS_CAPABILITY_ID,
  PROJECT_SEMANTICS_PLAN_ALIAS,
  PROJECT_SEMANTICS_SELF_HEALING_ALIAS,
  projectSemanticsCapabilityExecutionSchema,
  projectSemanticsInvocationArgs,
} from '../../adapters/mcp/runtime-gateway/project-capability';
import { PREFERRED_CONTROLLER_TOOL_NAMES, PREFERRED_FACADE_TOOL_NAMES } from '../../adapters/mcp/toolset-names';
import { processToolDefinitions } from '../../adapters/mcp/runtime-gateway/process-tools';
import { executionToolDefinitions } from '../../adapters/mcp/runtime-gateway/execution-tools';
import { injectDurableCommandFields } from '../../adapters/mcp/runtime-gateway/router';
import { injectCognitionSettlementFields } from '../../adapters/mcp/runtime-gateway/cognition-settlement';
import { repositoryToolDefinitions } from '../../adapters/mcp/tool-mapping/repository-tools';
import { accessToolDefinitions, callAccessTool } from '../../adapters/mcp/tool-mapping/access-tools';
import { callRuntimeTool } from '../../adapters/mcp/runtime-gateway/runtime-tools';
import { callRhProjectAdapter } from '../../adapters/mcp/runtime-gateway/rh-project-adapter';
import { callContextAdapter } from '../../adapters/mcp/runtime-gateway/context-adapter';
import { executePluginManagementAction } from '../../src/runtime/plugins/plugin-management-adapter';
import { computerPluginAdapter } from '../../src/runtime/plugins/computer-registration';
import { resendPluginAdapter } from '../../src/runtime/plugins/resend-adapter';
import {
  derivePluginReadiness,
  getCachedPluginReadiness,
  getPluginCircuitState,
  onPluginReadinessTransition,
  recordPluginProbeObservation,
  resetPluginReadinessStateForTests,
} from '../../src/runtime/plugins/readiness';
import { MCP_CONTROLLER_INSTRUCTIONS_MAX_CHARS, mcpServerInstructions } from '../../adapters/mcp/instructions';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTROLLER_LEARNING_SIGNAL_ENVELOPE_MAX_ITEMS } from '../../src/runtime/context/automatic-learning';
import {
  FACADE_TOOLS,
  HANDOFF_STATUSES,
  type FacadeResult,
  type HandoffItem,
  isTerminalHandoffStatus,
} from '../../src/runtime/control-plane/facade/types';

describe('handoff and facade contracts', () => {
  test('publishes durable controls only where the tool can use them and preserves domain constraints', () => {
    const processGet = processToolDefinitions.find((tool) => tool.name === 'process_get');
    expect(processGet).toBeDefined();
    const processGetProperties = injectDurableCommandFields(processGet!).inputSchema.properties as Record<
      string,
      unknown
    >;
    for (const field of [
      'request_id',
      'apply_mode',
      'wait',
      'wait_ms',
      'admission_timeout_ms',
      'queue_timeout_ms',
      'execution_timeout_ms',
      'interactive_wait_ms',
    ]) {
      expect(field in processGetProperties).toBe(false);
    }

    const runCheck = processToolDefinitions.find((tool) => tool.name === 'run_check');
    expect(runCheck).toBeDefined();
    const runCheckSourceProperties = runCheck!.inputSchema.properties as Record<string, unknown>;
    const runCheckPublishedProperties = injectDurableCommandFields(runCheck!).inputSchema.properties as Record<
      string,
      unknown
    >;
    expect(runCheckPublishedProperties.apply_mode).toEqual(runCheckSourceProperties.apply_mode);
    expect(runCheckPublishedProperties.request_id).toEqual(runCheckSourceProperties.request_id);

    const executeCommand = repositoryToolDefinitions.find((tool) => tool.name === 'execute_command');
    expect(executeCommand).toBeDefined();
    const executeSourceProperties = executeCommand!.inputSchema.properties as Record<string, unknown>;
    const executePublishedProperties = injectDurableCommandFields(executeCommand!).inputSchema.properties as Record<
      string,
      unknown
    >;
    expect(executePublishedProperties.interactive_wait_ms).toEqual(executeSourceProperties.interactive_wait_ms);
    expect(executePublishedProperties.request_id).toEqual(executeSourceProperties.request_id);
  });
  test('keeps cognition settlement off routine reads while preserving terminal outcome boundaries', () => {
    const processGet = processToolDefinitions.find((tool) => tool.name === 'process_get');
    const processWait = processToolDefinitions.find((tool) => tool.name === 'process_wait');
    const resultRead = executionToolDefinitions.find((tool) => tool.name === 'result_read');
    const readFile = repositoryToolDefinitions.find((tool) => tool.name === 'read_repository_file');
    expect(processGet).toBeDefined();
    expect(processWait).toBeDefined();
    expect(resultRead).toBeDefined();
    expect(readFile).toBeDefined();

    const hasSettlement = (tool: NonNullable<typeof processGet>) =>
      'cognition_settlement' in
      (injectCognitionSettlementFields(tool).inputSchema.properties as Record<string, unknown>);

    expect(hasSettlement(processGet!)).toBe(false);
    expect(hasSettlement(readFile!)).toBe(false);
    expect(hasSettlement(processWait!)).toBe(true);
    expect(hasSettlement(resultRead!)).toBe(true);
  });

  test('loads Project semantics on demand instead of publishing rh_project in every tools/list', () => {
    expect(PREFERRED_FACADE_TOOL_NAMES).not.toContain('rh_project');
    expect(PREFERRED_CONTROLLER_TOOL_NAMES).not.toContain('rh_project');
    expect(runtimeToolDefinitions.some((definition) => definition.name === 'rh_project')).toBe(true);

    const descriptors = listCapabilityDescriptors();
    const project = descriptors.find((entry) => entry.capabilityId === PROJECT_SEMANTICS_CAPABILITY_ID);
    const selfHealing = descriptors.find((entry) => entry.capabilityId === PROJECT_SEMANTICS_SELF_HEALING_ALIAS);
    const plan = descriptors.find((entry) => entry.capabilityId === PROJECT_SEMANTICS_PLAN_ALIAS);
    expect(project?.exposedVia).toBe('capability_execute');
    expect(selfHealing?.exposedVia).toBe('capability_execute');
    expect(plan).toMatchObject({
      exposedVia: 'capability_execute',
      operationClass: 'execute',
      risk: 'workspace_write',
    });

    const schema = projectSemanticsCapabilityExecutionSchema() as {
      capabilityId: string;
      executeWith: string;
      actions: Record<string, { readOnly: boolean; risk: string }>;
      argumentsSchema: { properties?: Record<string, unknown> };
    };
    expect(schema.capabilityId).toBe(PROJECT_SEMANTICS_CAPABILITY_ID);
    expect(schema.executeWith).toBe('capability_execute');
    expect(Object.keys(schema.actions)).toEqual([...RH_PROJECT_MODEL_OPERATIONS]);
    expect(schema.actions.requirement_get).toMatchObject({ readOnly: true, risk: 'readonly' });
    expect(schema.actions.requirement_revise).toMatchObject({ readOnly: false, risk: 'workspace_write' });
    expect(schema.argumentsSchema.properties).not.toHaveProperty('operation');
    expect(schema.argumentsSchema.properties).not.toHaveProperty('repo_id');
    expect(schema.argumentsSchema.properties).not.toHaveProperty('request_id');
    expect(schema.argumentsSchema.properties).toHaveProperty('requirement_id');
    expect(schema.argumentsSchema.properties).toHaveProperty('expected_revision');

    const selfHealingSchema = projectSemanticsCapabilityExecutionSchema(PROJECT_SEMANTICS_SELF_HEALING_ALIAS) as {
      redirectTo?: string;
      actions: Record<string, unknown>;
    };
    expect(selfHealingSchema.redirectTo).toBe(PROJECT_SEMANTICS_CAPABILITY_ID);
    expect(Object.keys(selfHealingSchema.actions)).toEqual(['repair']);

    const forwarded = projectSemanticsInvocationArgs(
      PROJECT_SEMANTICS_CAPABILITY_ID,
      'requirement_get',
      { repo_id: 'repo-1', checkout_id: 'checkout-1', request_id: 'request-1' },
      {
        requirement_id: 'REQ-1',
        operation: 'repair',
        repo_id: 'smuggled-repo',
        checkout_id: 'smuggled-checkout',
        request_id: 'smuggled-request',
      },
    );
    expect(forwarded).toEqual({
      requirement_id: 'REQ-1',
      operation: 'requirement_get',
      request_id: 'request-1',
      repo_id: 'repo-1',
      checkout_id: 'checkout-1',
    });
    expect(() => projectSemanticsInvocationArgs(PROJECT_SEMANTICS_PLAN_ALIAS, 'requirement_get', {}, {})).toThrow(
      'PROJECT_SEMANTICS_ALIAS_ACTION_UNSUPPORTED',
    );

    const facade = buildFacadeResult({
      summary: 'Project lookup',
      data: {},
      suggestedNextActions: [
        {
          label: 'Read requirement',
          tool: 'rh_project',
          operation: 'requirement_get',
          payload: { repo_id: 'repo-1', requirement_id: 'REQ-1' },
          risk: 'readonly',
        },
      ],
    });
    expect(facade.suggestedNextActions).toEqual([
      {
        label: 'Read requirement',
        tool: 'capability_execute',
        operation: 'execute',
        payload: {
          capability_id: PROJECT_SEMANTICS_CAPABILITY_ID,
          action: 'requirement_get',
          repo_id: 'repo-1',
          arguments: { requirement_id: 'REQ-1' },
        },
        risk: 'readonly',
      },
    ]);
  });

  test('retired Codex CLI conversation backend is not exposed as a Forge capability', () => {
    expect(listCapabilityDescriptors().some((entry) => entry.capabilityId === 'controller.local_conversation')).toBe(
      false,
    );
    expect(getCoreCapabilityExecutionSchema('controller.local_conversation')).toBeUndefined();
  });

  test('MCP instructions stay concise under client truncation limits while isolating Mac from WSL', () => {
    const macGuidance = mcpServerInstructions('controller', 'darwin');
    expect(macGuidance.length).toBeLessThanOrEqual(MCP_CONTROLLER_INSTRUCTIONS_MAX_CHARS);
    expect(macGuidance).toContain('Forge MCP Mac Primary');
    expect(macGuidance).toContain('Forge Computer (plugin_id="computer")');
    expect(macGuidance).toContain('discovery-only "unprobed" plugin readiness state');
    expect(macGuidance).toContain('never select, invoke, or silently fall back to Forge WSL');
    expect(macGuidance).toContain('Repository IDs are local to this exact Forge instance');
    expect(macGuidance).toContain('repository_list on this endpoint');
    expect(macGuidance).toContain('AGENTS.md');
    expect(macGuidance).not.toContain('moretea-labs/forge');

    const linuxGuidance = mcpServerInstructions('controller', 'linux');
    expect(linuxGuidance.length).toBeLessThanOrEqual(MCP_CONTROLLER_INSTRUCTIONS_MAX_CHARS);
    expect(linuxGuidance).toContain('not Forge MCP Mac Primary');
    expect(linuxGuidance).toContain('only when the user explicitly authorizes Forge WSL/Linux');
    expect(linuxGuidance).toContain('never reuse identifiers from Mac');
  });

  test('Controller MCP instructions keep global tool routing and bounded process discipline concise', () => {
    const guidance = mcpServerInstructions('controller');
    expect(guidance.length).toBeLessThanOrEqual(MCP_CONTROLLER_INSTRUCTIONS_MAX_CHARS);
    expect(guidance).toContain('read_repository_file');
    expect(guidance).toContain('execute_command');
    expect(guidance).toContain('capability_execute(repository.direct_edit)');
    expect(guidance).toContain('run_check');
    expect(guidance).toContain('do not mandatorily preflight rh_status, plan_list, or context lists');
    expect(guidance).toContain('Forge-native Requirements');
    expect(guidance).toContain('never use GitHub Issues/Projects as a requirement ledger');
    expect(guidance).toContain('Track durable requirements in Forge Requirements');
    expect(guidance).not.toContain('Use rh_project');
    expect(guidance).not.toContain('rh_project(plan_list)');
    expect(guidance).not.toContain('The Writer cannot self-approve final issue closure.');
    const parallelRead = listCapabilityDescriptors().find((entry) => entry.capabilityId === 'repository.parallel_read');
    expect(parallelRead).toMatchObject({
      domain: 'repository',
      group: 'repository-core',
      operationClass: 'read',
      risk: 'readonly',
      exposedVia: 'capability_execute',
      schemaExposure: 'stable_static',
    });
    const parallelReadSchema = getCoreCapabilityExecutionSchema('repository.parallel_read') as
      | {
          executeWith?: string;
          actions?: Record<
            string,
            {
              readOnly?: boolean;
              risk?: string;
              argumentsSchema?: {
                required?: string[];
                properties?: Record<
                  string,
                  { minItems?: number; maxItems?: number; minimum?: number; maximum?: number }
                >;
              };
            }
          >;
        }
      | undefined;
    expect(parallelReadSchema?.executeWith).toBe('capability_execute');
    expect(Object.keys(parallelReadSchema?.actions ?? {})).toEqual(['lanes_execute']);
    expect(parallelReadSchema?.actions?.lanes_execute).toMatchObject({ readOnly: true, risk: 'readonly' });
    expect(parallelReadSchema?.actions?.lanes_execute?.argumentsSchema?.required).toEqual(['read_lanes']);
    expect(parallelReadSchema?.actions?.lanes_execute?.argumentsSchema?.properties?.read_lanes).toMatchObject({
      minItems: 2,
      maxItems: 32,
    });
    expect(parallelReadSchema?.actions?.lanes_execute?.argumentsSchema?.properties?.max_concurrency).toMatchObject({
      minimum: 1,
      maximum: 16,
    });
    const workbench = repositoryToolDefinitions.find((tool) => tool.name === 'repository_workbench');
    expect(workbench?.description).toContain('three or more independent');
    const workbenchProperties = workbench?.inputSchema.properties as
      | Record<string, { description?: string }>
      | undefined;
    expect(workbenchProperties?.operation?.description).toContain('one MCP round trip');
    expect(workbenchProperties?.payload?.description).toContain('read_lanes');
    expect(workbenchProperties?.payload?.description).toContain('max_concurrency');
    const repositoryGuidance = readFileSync(join(import.meta.dir, '../../AGENTS.md'), 'utf8');
    expect(repositoryGuidance).toContain('then end the ChatGPT response rather than holding the turn in');
    expect(repositoryGuidance).toContain('Small-fix light path is the default');
    expect(repositoryGuidance).toContain('default to `execute_command` with ordinary Shell tools');
    expect(repositoryGuidance).toContain('`read_repository_file` for exact files/ranges');
    expect(repositoryGuidance).toContain('`rh_context` has no source-search operation or Context Pack');
    expect(guidance).toContain('never periodic polling');
    expect(guidance).toContain('never claim completion without terminal evidence');
  });

  test('flags negated issue-closing phrases before GitHub interprets them as automatic completion', () => {
    const check = (body: string) => {
      const result = Bun.spawnSync(['node', 'scripts/check-pr-closing-intent.mjs'], {
        cwd: process.cwd(),
        env: { ...process.env, GITHUB_EVENT_NAME: '', FORGE_PR_TITLE: '', FORGE_PR_BODY: body },
      });
      return { code: result.exitCode, stderr: new TextDecoder().decode(result.stderr) };
    };
    expect(check('Do not close #478 or mark Requirement DONE.').code).toBe(1);
    expect(check('Must not resolve moretea-labs/forge#483.').code).toBe(1);
    expect(check('Never fixes #313; issue remains open.').code).toBe(1);
    expect(check('Keep Issue #478 OPEN pending independent review.').code).toBe(0);
    expect(check('Refs #478; user outcome remains pending.').code).toBe(0);
    expect(check('Fixes #42').code).toBe(0);
    expect(check('This is not related to closing #123.').code).toBe(0);
    expect(check('Results are not close to fixing #456.').code).toBe(0);
    expect(check('Not close #789; do not infer intent.').code).toBe(0);
    expect(check('Do not close https://github.com/moretea-labs/forge/issues/478.').code).toBe(1);
    const duplicate = check('Do not close #478. Must not fix #478.');
    expect(duplicate.code).toBe(1);
    expect(duplicate.stderr).toContain('references: #478');
    expect(duplicate.stderr).not.toContain('#478, #478');
  });

  test('validates GitHub pull_request event body and fails closed on missing or malformed metadata', () => {
    const temp = mkdtempSync(join(tmpdir(), 'forge-pr-closing-intent-'));
    const eventPath = join(temp, 'event.json');
    const checkEvent = (body?: string, raw?: string) => {
      if (raw !== undefined) writeFileSync(eventPath, raw);
      else
        writeFileSync(
          eventPath,
          JSON.stringify(
            body === undefined
              ? {}
              : {
                  pull_request: { title: 'Refs #478', body },
                },
          ),
        );
      return Bun.spawnSync(['node', 'scripts/check-pr-closing-intent.mjs'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          FORGE_PR_BODY: '',
          FORGE_PR_TITLE: '',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: eventPath,
        },
      });
    };
    try {
      expect(checkEvent('Do not close #478').exitCode).toBe(1);
      expect(checkEvent('Issue #478 remains OPEN').exitCode).toBe(0);
      expect(checkEvent(undefined).exitCode).toBe(1);
      expect(checkEvent(undefined, '{malformed').exitCode).toBe(1);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  test('keeps the ChatGPT-facing facade small and stable', () => {
    expect(FACADE_TOOLS).toEqual([
      'rh_access',
      'rh_status',
      'rh_inbox',
      'rh_context',
      'rh_project',
      'capability_execute',
    ]);
  });

  test('keeps repository.git actions Work-free without widening the top-level facade', () => {
    const descriptor = listCapabilityDescriptors().find((entry) => entry.capabilityId === 'repository.git');
    expect(descriptor).toMatchObject({
      domain: 'repository',
      group: 'git',
      operationClass: 'write',
      risk: 'local_repo_write',
      exposedVia: 'capability_execute',
      schemaExposure: 'stable_static',
    });
    const schema = getCoreCapabilityExecutionSchema('repository.git') as
      | {
          executeWith?: string;
          actions?: Record<
            string,
            {
              readOnly?: boolean;
              risk?: string;
              argumentsSchema?: { required?: string[]; properties?: Record<string, unknown> };
            }
          >;
        }
      | undefined;
    expect(schema?.executeWith).toBe('capability_execute');
    expect(Object.keys(schema?.actions ?? {}).sort()).toEqual([
      'commit_paths',
      'create_branch',
      'delete_remote_branch',
      'diff',
      'diff_paths',
      'finish_workflow',
      'merge_branch',
      'remove_worktree',
      'restore_paths',
      'stage_paths',
      'status',
      'switch_branch', 'unstage_paths',
    ]);
    expect(schema?.actions?.status).toMatchObject({ readOnly: true, risk: 'readonly' });
    expect(schema?.actions?.status?.argumentsSchema?.required).toBeUndefined();
    expect(schema?.actions?.status?.argumentsSchema?.properties).toEqual({ refresh: expect.any(Object) });
    expect(schema?.actions?.diff).toMatchObject({ readOnly: true, risk: 'readonly' });
    expect(schema?.actions?.diff?.argumentsSchema?.required).toBeUndefined();
    expect(schema?.actions?.diff?.argumentsSchema?.properties).toEqual(
      expect.objectContaining({ paths: expect.any(Object), staged: expect.any(Object), max_bytes: expect.any(Object) }),
    );
    expect(schema?.actions?.restore_paths).toMatchObject({ readOnly: false, risk: 'destructive' });
    expect(schema?.actions?.restore_paths?.argumentsSchema?.required).toEqual([
      'paths',
      'expected_head',
      'expected_branch',
      'expected_patch',
      'confirm_authorization',
    ]);
    expect(schema?.actions?.delete_remote_branch).toMatchObject({ readOnly: false, risk: 'destructive_remote' });
    expect(schema?.actions?.delete_remote_branch?.argumentsSchema?.required).toEqual(['branch', 'expected_remote_sha']);
    expect(schema?.actions?.delete_remote_branch?.argumentsSchema?.properties).toHaveProperty('approval_request_id');
    expect(schema?.actions?.create_branch).toMatchObject({ readOnly: false, risk: 'local_repo_write' });
    expect(schema?.actions?.create_branch?.argumentsSchema?.required).toEqual(['branch']);
    expect(schema?.actions?.switch_branch).toMatchObject({ readOnly: false, risk: 'local_repo_write' });
    expect(schema?.actions?.switch_branch?.argumentsSchema?.required).toEqual(['branch']);
    expect(schema?.actions?.merge_branch).toMatchObject({ readOnly: false, risk: 'local_repo_write' });
    expect(schema?.actions?.merge_branch?.argumentsSchema?.required).toEqual(['branch']);
    expect(schema?.actions?.remove_worktree).toMatchObject({ readOnly: false, risk: 'destructive' });
    expect(schema?.actions?.remove_worktree?.argumentsSchema?.required).toEqual(['checkout_id']);
    expect(schema?.actions?.finish_workflow).toMatchObject({ readOnly: false, risk: 'local_repo_write' });
    expect(runtimeToolDefinitions.some((definition) => definition.name === 'work_deliver')).toBe(false);
    expect(FACADE_TOOLS).toHaveLength(6);
  });

  test('exposes repository.direct_edit through capability_execute without duplicating the edit engine', () => {
    const descriptor = listCapabilityDescriptors().find((entry) => entry.capabilityId === 'repository.direct_edit');
    expect(descriptor).toMatchObject({
      domain: 'repository',
      group: 'repository-core',
      operationClass: 'write',
      risk: 'local_repo_write',
      exposedVia: 'capability_execute',
      schemaExposure: 'stable_static',
    });
    const schema = getCoreCapabilityExecutionSchema('repository.direct_edit') as
      | {
          executeWith?: string;
          actions?: Record<string, { argumentsSchema?: { required?: string[]; properties?: Record<string, unknown> } }>;
        }
      | undefined;
    expect(schema?.executeWith).toBe('capability_execute');
    expect(Object.keys(schema?.actions ?? {}).sort()).toEqual(['apply', 'plan']);
    expect(schema?.actions?.plan?.argumentsSchema?.required).toEqual(['operations']);
    expect(schema?.actions?.apply?.argumentsSchema?.properties).not.toHaveProperty('work_id');
    for (const field of ['session_id', 'expected_revision', 'sessionless', 'recover_stale_session']) {
      expect(schema?.actions?.apply?.argumentsSchema?.properties).not.toHaveProperty(field);
    }
    for (const field of ['validation_only', 'continue_on_error']) {
      expect(schema?.actions?.apply?.argumentsSchema?.properties).not.toHaveProperty(field);
    }
    expect(FACADE_TOOLS).toHaveLength(6);
  });

  test('exposes official plugin management through one controller capability', () => {
    const schema = getCoreCapabilityExecutionSchema('controller.plugins') as any;
    expect(schema?.executeWith).toBe('capability_execute');
    expect(Object.keys(schema?.actions ?? {}).sort()).toEqual(['get', 'install_official']);
    expect(schema?.actions?.get).toMatchObject({ readOnly: true, risk: 'readonly' });
    expect(schema?.actions?.install_official).toMatchObject({ readOnly: false, risk: 'workspace_write' });
  });

  test('exposes controller connection setup through capability_execute without creating a new facade tool', () => {
    const descriptor = listCapabilityDescriptors().find((entry) => entry.capabilityId === 'controller.connection');
    expect(descriptor).toMatchObject({
      domain: 'controller',
      group: 'controller',
      operationClass: 'execute',
      risk: 'workspace_write',
      exposedVia: 'capability_execute',
      schemaExposure: 'stable_static',
    });
    const schema = getCoreCapabilityExecutionSchema('controller.connection') as
      | {
          executeWith?: string;
          actions?: Record<string, { readOnly?: boolean; risk?: string }>;
        }
      | undefined;
    expect(schema?.executeWith).toBe('capability_execute');
    expect(Object.keys(schema?.actions ?? {}).sort()).toEqual(['configure_initial', 'get', 'repair_connector']);
    expect(schema?.actions?.get).toMatchObject({ readOnly: true, risk: 'readonly' });
    expect(schema?.actions?.configure_initial).toMatchObject({ readOnly: false, risk: 'workspace_write' });
    expect(schema?.actions?.repair_connector).toMatchObject({ readOnly: false, risk: 'workspace_write' });
    expect(FACADE_TOOLS).toHaveLength(6);
  });

  test('does not expose retired Work validation capability', () => {
    expect(listCapabilityDescriptors().some((entry) => entry.capabilityId === 'repository.validation')).toBe(false);
    expect(getCoreCapabilityExecutionSchema('repository.validation')).toBeUndefined();
    expect(FACADE_TOOLS).toHaveLength(6);
  });

  test('does not expose retired autonomous Supervisor as an MCP tool or capability', () => {
    expect(listCapabilityDescriptors().some((entry) => entry.capabilityId === 'controller.workflow_supervisor')).toBe(
      false,
    );
    expect(getCoreCapabilityExecutionSchema('controller.workflow_supervisor')).toBeUndefined();
    expect(runtimeToolDefinitions.some((entry) => entry.name === 'supervisor_task')).toBe(false);
    expect(FACADE_TOOLS).toEqual([
      'rh_access',
      'rh_status',
      'rh_inbox',
      'rh_context',
      'rh_project',
      'capability_execute',
    ]);
  });

  test('does not expose retired ControllerRound recovery capability', () => {
    expect(listCapabilityDescriptors().some((entry) => entry.capabilityId === 'controller.round_recovery')).toBe(false);
    expect(getCoreCapabilityExecutionSchema('controller.round_recovery')).toBeUndefined();
    expect(
      searchCapabilityDescriptors('controller round authority recovery').map((entry) => entry.capabilityId),
    ).not.toContain('controller.round_recovery');
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;
    expect(properties?.operation?.enum).not.toContain('controller_authority_recover');
    expect(properties).not.toHaveProperty('controller_authority_id');
  });

  test('keeps expensive maintenance inspection explicit on rh_status', () => {
    const rhStatus = runtimeToolDefinitions.find((definition) => definition.name === 'rh_status');
    const properties = rhStatus?.inputSchema.properties as Record<string, { description?: string }> | undefined;
    expect(properties?.include_maintenance?.description).toContain('defaults to false');
  });

  test('keeps controller round ownership and disposition out of the current model-facing rh_project contract', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;
    expect(properties).toHaveProperty('checkout_id');
    expect(properties?.operation?.enum).not.toContain('controller_disposition');
    expect(properties).not.toHaveProperty('disposition');
    expect(properties).not.toHaveProperty('enroll_current_conversation');
    expect(properties).not.toHaveProperty('relay_scope_id');
    expect(properties).not.toHaveProperty('controller_authority_id');
    expect(allowedFacadeOperations('rh_project')).not.toContain('controller_disposition');
  });

  test('rejects retired wire carriers and unsafe object keys instead of translating them', async () => {
    const legacy = await callRhProjectAdapter({} as never, {
      operation: 'requirement_get',
      capability_id: 'semantic.v1:{"operation":"requirement_get"}',
    });
    expect(JSON.stringify(legacy)).toContain('CAPABILITY_ID_RETIRED');
    const polluted = JSON.parse('{"operation":"repair","nested":{"__proto__":{"polluted":true}}}');
    const blocked = await callRhProjectAdapter({} as never, polluted);
    expect(JSON.stringify(blocked)).toContain('MCP_INPUT_UNSAFE_KEY');
    expect({}).not.toHaveProperty('polluted');
  });

  test('keeps retired Work relations and writers out of the current typed rh_project schema', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as Record<string, any> | undefined;
    expect(properties).not.toHaveProperty('semantic_parent_work_id');
    expect(properties).not.toHaveProperty('depends_on_work_ids');

    expect(properties).not.toHaveProperty('capability_id');
  });

  test('keeps cognition cadence model-owned without adding another lifecycle', () => {
    const rhContext = runtimeToolDefinitions.find((definition) => definition.name === 'rh_context');
    const properties = rhContext?.inputSchema.properties as Record<string, any> | undefined;
    expect(properties?.include_learning_recall?.type).toBe('boolean');
    expect(properties?.include_learning_recall?.description).toContain('model-owned attention/cadence choice');
    expect(FACADE_TOOLS).toHaveLength(6);
  });

  test('keeps controller learning drafts bounded and provenance server-owned', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as Record<string, any> | undefined;
    const learning = properties?.learning_signals;
    // The per-call array bound is a transport envelope owned by one constant, not
    // an interaction quota and not a second schema-local policy.
    expect(learning?.maxItems).toBe(CONTROLLER_LEARNING_SIGNAL_ENVELOPE_MAX_ITEMS);
    expect(learning?.items?.additionalProperties).toBe(false);
    expect(learning?.items?.properties?.scope_kind?.enum).toEqual(['requirement', 'project', 'workspace']);
    expect(learning?.items?.properties?.admission_source?.enum).toContain('explicit_human');
    expect(learning?.items?.properties?.portability?.enum).toContain('portable');
    expect(learning?.items?.properties).not.toHaveProperty('source_work_id');
    expect(learning?.items?.properties).not.toHaveProperty('source_round_id');
    expect(learning?.items?.properties).not.toHaveProperty('observed_at');
    expect(learning?.items?.properties).not.toHaveProperty('source_kind');
    expect(learning?.items?.properties).not.toHaveProperty('id');
    expect(properties?.operation?.enum).toContain('learning_record');
  });

  test('derives the current rh_project schema and suggested-action admission from one thin operation ABI', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;
    expect(properties?.operation?.enum).toEqual([...allowedFacadeOperations('rh_project')]);
    expect(properties?.operation?.enum).not.toContain('review');
    expect(properties?.operation?.enum).not.toContain('verify');
    expect(properties?.operation?.enum).not.toContain('finalize');
    expect(properties?.operation?.enum).toContain('learning_record');
    expect(properties?.operation?.enum).not.toContain('outcome_record');
    expect(properties?.operation?.enum).not.toContain('experience_record');

    const retiredReview = validateSuggestedNextActions([
      { label: 'Review implementation', tool: 'rh_project', operation: 'review', risk: 'workspace_write' },
    ]);
    expect(retiredReview.actions).toHaveLength(0);
    expect(retiredReview.warnings[0]).toContain('unsupported rh_project.review');

    const invalid = validateSuggestedNextActions([
      {
        label: 'Impossible transition',
        tool: 'rh_project',
        operation: 'not_in_stable_schema',
        risk: 'workspace_write',
      },
    ]);
    expect(invalid.actions).toHaveLength(0);
    expect(invalid.warnings[0]).toContain('unsupported rh_project.not_in_stable_schema');
  });

  test('rejects retired lifecycle vocabulary after connector rollover', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as
      | Record<string, { description?: string; enum?: string[] }>
      | undefined;
    expect(properties).not.toHaveProperty('controller_authority_id');
    expect(properties).not.toHaveProperty('relay_scope_id');
    expect(properties).not.toHaveProperty('plan_step_id');
    expect(properties).not.toHaveProperty('capability_id');
    for (const operation of [
      'start',
      'revise',
      'complete',
      'outcome_record',
      'experience_record',
      'verify',
      'review',
      'finalize',
      'plan_approve',
      'plan_accept_step',
      'controller_claim',
      'controller_release',
      'controller_disposition',
    ]) {
      expect(isRhProjectAcceptedOperation(operation)).toBe(false);
    }
  });

  test('exposes task-bound launcher fields without restoring Work lifecycle operations', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as
      | Record<string, { type?: string; maxLength?: number }>
      | undefined;
    expect(properties?.task_id).toMatchObject({ type: 'string', maxLength: 256 });
    expect(properties?.continuation_prompt).toMatchObject({ type: 'string', maxLength: 9000 });
    expect(properties?.issue_number?.type).toBe('number');
    expect(isRhProjectAcceptedOperation('review')).toBe(false);
  });

  test('exposes explicit Requirement bootstrap through rh_project without expanding the tool surface', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;
    expect(properties?.operation?.enum).toContain('requirement_create');
    expect(properties?.operation?.enum).toContain('requirement_promote_candidate');
    expect(properties).toHaveProperty('requirement_candidate_id');
    expect(properties).toHaveProperty('requirement_title');
    expect(properties).toHaveProperty('requirement_outcome');
    expect(properties).toHaveProperty('requirement_acceptance_criteria');
    expect(allowedFacadeOperations('rh_project')).toContain('requirement_create');
    expect(FACADE_TOOLS).toHaveLength(6);
  });

  test('folds credential and Autopilot control into existing facades without adding top-level tools', () => {
    const rhAccess = accessToolDefinitions.find((definition) => definition.name === 'rh_access');
    const accessProperties = rhAccess?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;
    expect(accessProperties?.operation?.enum).toEqual(
      expect.arrayContaining([
        'credential_list',
        'credential_status',
        'credential_authorize',
        'credential_refresh',
        'credential_revoke',
      ]),
    );
    expect(accessProperties?.provider?.enum).toEqual(
      expect.arrayContaining(['api', 'browser_password_manager', 'forge_local_vault']),
    );
    expect(accessProperties).toHaveProperty('credential_ref');
    expect(accessProperties).toHaveProperty('endpoint');

    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const projectProperties = rhProject?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;
    expect(projectProperties?.operation?.enum).toEqual(
      expect.arrayContaining([
        'autopilot_status',
        'autopilot_authorize',
        'autopilot_start',
        'autopilot_pause',
        'autopilot_resume',
        'autopilot_revoke',
      ]),
    );
    expect(projectProperties).toHaveProperty('max_total_tokens');
    expect(projectProperties).toHaveProperty('checkpoint_plan_ids');
    expect(allowedFacadeOperations('rh_project')).toContain('autopilot_status');
    expect(FACADE_TOOLS).toHaveLength(6);
  });

  test('routes credential and Autopilot operations through existing facade names', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-bounded-facade-routing-'));
    const ctx = {
      controllerHome,
      principalId: 'test-principal',
      sessionId: 'test-session',
      controllerInstanceId: 'test-controller',
      repositoryAccess: {
        resolve: () => ({ repoId: 'repo-test', activeCheckoutId: 'checkout-test' }),
        list: () => [],
      },
    } as any;
    try {
      expect(callAccessTool(ctx, 'rh_access', { operation: 'credential_status' })).toBeNull();
      const credential = await callRuntimeTool(ctx, 'rh_access', { operation: 'credential_status' });
      expect((credential?.structuredContent as any)?.error?.code).toBe('CREDENTIAL_REF_REQUIRED');

      const authorized = await callRuntimeTool(ctx, 'rh_access', {
        operation: 'credential_authorize',
        credential_ref: 'cred-facade-vault',
        endpoint: 'https://appstoreconnect.apple.com',
        provider: 'forge_local_vault',
        account: 'dev@example.com',
        confirm_authorization: true,
        expires_in_minutes: 30,
      });
      expect((authorized?.structuredContent as any)?.authorized).toBe(true);
      expect((authorized?.structuredContent as any)?.provider).toBe('forge_local_vault');

      const listed = await callRuntimeTool(ctx, 'rh_access', {
        operation: 'credential_list',
        provider: 'forge_local_vault',
      });
      expect((listed?.structuredContent as any)?.grantCount).toBe(1);
      expect((listed?.structuredContent as any)?.credentialMaterialReturned).toBe(false);

      const refreshed = await callRuntimeTool(ctx, 'rh_access', {
        operation: 'credential_refresh',
        credential_ref: 'cred-facade-vault',
        endpoint: 'https://appstoreconnect.apple.com',
        provider: 'forge_local_vault',
        account: 'dev@example.com',
        expires_in_minutes: 60,
      });
      expect((refreshed?.structuredContent as any)?.refreshed).toBe(true);
      expect((refreshed?.structuredContent as any)?.grantId).not.toBe((authorized?.structuredContent as any)?.grantId);

      const autopilot = await callRuntimeTool(ctx, 'rh_project', { operation: 'autopilot_status' });
      expect((autopilot?.structuredContent as any)?.error?.code).toBe('AUTOPILOT_REQUIREMENT_ID_REQUIRED');
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('keeps Work continuation scheduling inside rh_project instead of expanding the tool surface', () => {
    expect(allowedFacadeOperations('rh_project')).toEqual(
      expect.arrayContaining([
        'schedule_create',
        'schedule_list',
        'schedule_get',
        'schedule_pause',
        'schedule_resume',
        'schedule_delete',
        'schedule_trigger',
      ]),
    );
    expect(FACADE_TOOLS).toHaveLength(6);
  });

  test('keeps execution evidence shape out of semantic Work creation', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;
    expect(properties).not.toHaveProperty('work_kind');
    expect(properties).not.toHaveProperty('review_findings');
    expect(properties).not.toHaveProperty('acceptance_evidence');
    expect(properties).not.toHaveProperty('work_state');
    expect(properties).not.toHaveProperty('work_result_refs');
    expect(properties).toHaveProperty('expected_revision');
  });

  test('keeps the public rh_project ABI thin without frozen carriers', () => {
    const rhProject = runtimeToolDefinitions.find((definition) => definition.name === 'rh_project');
    const properties = rhProject?.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;
    expect(properties?.operation?.enum).toEqual([...RH_PROJECT_MODEL_OPERATIONS]);
    expect(properties).toHaveProperty('expected_revision');
    expect(properties).not.toHaveProperty('work_state');
    expect(properties).not.toHaveProperty('work_result_refs');
    expect(properties).not.toHaveProperty('controller_authority_id');
    expect(properties).not.toHaveProperty('relay_scope_id');
    expect(properties).not.toHaveProperty('assistant_context_digest');
    expect(properties).not.toHaveProperty('obligation_dispositions');
    expect(properties).not.toHaveProperty('work_kind');
    expect(properties).not.toHaveProperty('engineering_preconditions');
  });

  test('classifies terminal handoff statuses', () => {
    expect(HANDOFF_STATUSES).toContain('pending');
    expect(isTerminalHandoffStatus('pending')).toBe(false);
    expect(isTerminalHandoffStatus('resolved')).toBe(true);
    expect(isTerminalHandoffStatus('expired')).toBe(true);
  });

  test('supports bounded facade results with evidence refs and suggested actions', () => {
    const result: FacadeResult<{ pendingHandoffs: number }> = {
      schemaVersion: 1,
      status: 'ok',
      summary: 'Controller is ready.',
      data: { pendingHandoffs: 1 },
      evidenceRefs: [{ title: 'status projection', detailLevel: 'summary' }],
      warnings: [],
      suggestedNextActions: [
        {
          label: 'List pending handoffs',
          tool: 'rh_inbox',
          operation: 'list',
          risk: 'readonly',
          confidence: 'high',
        },
      ],
      rawAvailable: false,
      detailLevel: 'summary',
    };

    expect(result.suggestedNextActions[0]?.tool).toBe('rh_inbox');
  });

  test('drops retired lifecycle suggestions instead of normalizing them back into the model workflow', () => {
    const normalized = validateSuggestedNextActions([
      { label: 'Continue', tool: 'rh_project', operation: 'continue', risk: 'readonly' },
      { label: 'Finalize', tool: 'rh_project', operation: 'finalize', risk: 'readonly' },
      { label: 'Read context', tool: 'rh_context', operation: 'get', risk: 'readonly' },
    ]);

    expect(normalized.actions.map((action) => action.label)).toEqual(['Read context']);
    expect(normalized.actions.map((action) => action.risk)).toEqual(['readonly']);
    expect(normalized.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('unsupported rh_project.continue'),
        expect.stringContaining('unsupported rh_project.finalize'),
      ]),
    );
  });

  test('facade result defaults to bounded data without raw stdout/stderr/secrets', () => {
    const facade = buildFacadeResult({
      summary: 'ok',
      data: {
        stdout: 'x'.repeat(10_000),
        secret: 'should-be-bounded-as-string',
        nested: { deep: { log: 'y'.repeat(5_000) } },
      },
    });
    expect(facade.rawAvailable).toBe(false);
    expect(facade.detailLevel).toBe('summary');
    expect(String((facade.data as { stdout: string }).stdout).length).toBeLessThan(5_000);
    expect(JSON.stringify(facade)).not.toContain('Bearer ');
  });

  test('suggested_next_actions cannot reference nonexistent tools, checks, or retired Work lifecycle operations', () => {
    const validation = validateSuggestedNextActions(
      [
        {
          label: 'Bad tool',
          tool: 'not_a_tool' as 'rh_project',
          operation: 'start',
          risk: 'readonly',
        },
        {
          label: 'Retired bad check',
          tool: 'rh_project',
          operation: 'verify',
          payload: { check_id: 'package:does-not-exist' },
          risk: 'workspace_write',
        },
        {
          label: 'Retired good check',
          tool: 'rh_project',
          operation: 'verify',
          payload: { check_id: 'package:check:type' },
          risk: 'workspace_write',
        },
        {
          label: 'Read context',
          tool: 'rh_context',
          operation: 'get',
          risk: 'readonly',
        },
      ],
      { validCheckIds: ['package:check:type'] },
    );
    expect(validation.actions.map((action) => action.label)).toEqual(['Read context']);
    expect(validation.warnings.length).toBeGreaterThanOrEqual(3);
    expect(validation.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('unsupported rh_project.verify')]),
    );
  });

  test('represents a handoff item without raw logs', () => {
    const handoff: HandoffItem = {
      schemaVersion: 1,
      id: 'hnd_test',
      repoId: 'repo_test',
      taskId: 'T1',
      title: 'Verification needs review',
      severity: 'needs_review',
      status: 'pending',
      reason: 'The failure may require a product decision.',
      summary: 'A targeted check failed after a bounded change.',
      currentState: {
        repoId: 'repo_test',
        taskId: 'T1',
        statusSummary: 'waiting for ChatGPT decision',
        checks: [{ checkId: 'package:check:type', ok: false }],
      },
      evidenceRefs: [{ evidenceId: 'ev_test', title: 'typecheck summary', detailLevel: 'summary' }],
      recommendedDecision: 'Decide whether to repair code or adjust the contract.',
      recommendedPrompt: 'Continue from handoff hnd_test and inspect evidence ev_test.',
      suggestedNextActions: [
        {
          label: 'Read task context',
          tool: 'rh_context',
          operation: 'get',
          payload: { task_id: 'T1' },
          risk: 'readonly',
        },
      ],
      createdAt: '2026-07-09T00:00:00.000Z',
      updatedAt: '2026-07-09T00:00:00.000Z',
    };

    expect(handoff.evidenceRefs[0]?.detailLevel).toBe('summary');
    expect(handoff.suggestedNextActions[0]?.tool).toBe('rh_context');
  });

  test('routes typed plugin capabilities through the real plugin executor instead of rh_project', () => {
    const capabilities = listCapabilityDescriptors([]);
    expect(capabilities.find((entry) => entry.capabilityId === 'platform.ios')?.exposedVia).toBe(
      'plugin_action_execute',
    );
    expect(capabilities.some((entry) => entry.capabilityId === 'plugin.browser')).toBe(false);
    const iosGroup = summarizeCapabilityGroups([]).find((entry) => entry.group === 'ios');
    expect(iosGroup?.executionSurfaces).toEqual(['plugin_action_execute']);
    expect(iosGroup?.facadeTools).toEqual([]);
  });

  test('registers internal capabilities behind the bounded facade tool set', () => {
    const capabilities = listCapabilityDescriptors([]);
    expect(capabilities.map((entry) => entry.capabilityId)).toContain('repository.direct_edit');
    expect(capabilities.map((entry) => entry.capabilityId)).not.toContain('controller.goal_workloop');
    expect(capabilities.map((entry) => entry.capabilityId)).toContain('controller.self_healing');
    expect(capabilities.map((entry) => entry.capabilityId)).not.toContain('controller.external_controller');
    expect(
      new Set(capabilities.map((entry) => entry.exposedVia).filter((surface) => surface.startsWith('rh_'))),
    ).toEqual(new Set(['rh_context', 'rh_inbox', 'rh_status']));
    expect(capabilities.some((entry) => entry.exposedVia === 'plugin_action_execute')).toBe(true);
    expect([...new Set(capabilities.map((entry) => entry.group))].sort()).toEqual([
      'controller',
      'event',
      'evidence',
      'git',
      'ios',
      'repository-core',
      'runtime-maintenance',
      'workflow',
    ]);
    expect(capabilities.every((entry) => entry.schemaExposure === 'stable_static')).toBe(true);
    const groups = summarizeCapabilityGroups([]);
    expect(groups.find((entry) => entry.group === 'git')).toMatchObject({
      capabilityCount: 1,
      facadeTools: ['capability_execute'],
    });
    expect(groups.find((entry) => entry.group === 'ios')).toMatchObject({
      capabilityCount: 1,
      executionSurfaces: ['plugin_action_execute'],
      facadeTools: [],
    });
    expect(groups.find((entry) => entry.group === 'workflow')).toMatchObject({
      capabilityCount: 1,
      domains: ['workflow'],
      executionSurfaces: ['capability_execute'],
      facadeTools: ['capability_execute'],
    });
    expect(groups.find((entry) => entry.group === 'event')).toMatchObject({
      capabilityCount: 1,
      domains: ['event'],
      executionSurfaces: ['capability_execute'],
      facadeTools: ['capability_execute'],
    });
  });

  test('ranks core execution and recovery intent ahead of unrelated plugin actions in English and Chinese', () => {
    const manifests = [
      {
        pluginId: 'agentmail',
        displayName: 'AgentMail',
        actions: [
          {
            actionId: 'archive_message',
            title: 'Archive agent message',
            description: 'Agent lifecycle recovery metrics',
            readOnly: false,
            risk: 'remote_write',
          },
        ],
      },
    ] as unknown as Parameters<typeof searchCapabilityDescriptors>[1];
    for (const query of [
      'execution lifecycle durable jobs recovery agent delegation repository resolution metrics observability',
      '查询任务状态和执行恢复',
    ]) {
      const matches = searchCapabilityDescriptors(query, manifests, 3);
      expect(matches.map((entry) => entry.capabilityId)).toEqual([
        'controller.status',
        'controller.self_healing',
        'controller.project_semantics',
      ]);
    }
    expect(searchCapabilityDescriptors('controller.status', manifests, 1)[0]?.capabilityId).toBe('controller.status');
    for (const query of ['resolve project from alias', '识别项目和仓库标签']) {
      expect(searchCapabilityDescriptors(query, manifests, 1)[0]?.capabilityId).toBe('controller.project_semantics');
    }
  });

  test('ranks Apple development capabilities from natural-language intent without changing execution surfaces', () => {
    const matches = searchCapabilityDescriptors('configure Xcode Apple developer account provisioning', [], 8);
    const ids = matches.map((entry) => entry.capabilityId);
    expect(ids).toContain('platform.ios');
    expect(matches.find((entry) => entry.capabilityId === 'platform.ios')?.descriptor.exposedVia).toBe(
      'plugin_action_execute',
    );
    expect(matches[0]?.matchedTerms).toContain('apple-development');
  });

  test('ranks plugin-backed Apple and browser fallback capabilities without changing executor authority', () => {
    const manifests = [
      {
        pluginId: 'app_store_connect',
        displayName: 'App Store Connect API Plugin',
        actions: [
          {
            actionId: 'auth_status',
            title: 'Check App Store Connect auth',
            description: 'Report API readiness.',
            readOnly: true,
            risk: 'readonly',
          },
          {
            actionId: 'configure',
            title: 'Configure App Store Connect',
            description: 'Configure provider defaults.',
            readOnly: false,
            risk: 'workspace_write',
          },
        ],
      },
      {
        pluginId: 'native_computer',
        displayName: 'Native Computer Provider',
        capabilities: [
          {
            capabilityId: 'computer.observe.v1',
            title: 'Computer observe',
            description: 'Observe native UI.',
            scopes: [],
            actions: ['observe_ui'],
          },
          {
            capabilityId: 'computer.input.v1',
            title: 'Computer input',
            description: 'Interact with native UI.',
            scopes: [],
            actions: ['press_ui'],
          },
        ],
        actions: [
          {
            actionId: 'observe_ui',
            title: 'Observe native UI',
            description: 'Read current visual state.',
            readOnly: true,
            risk: 'readonly',
          },
          {
            actionId: 'press_ui',
            title: 'Press native UI',
            description: 'Perform bounded native input.',
            readOnly: false,
            risk: 'workspace_write',
          },
        ],
      },
    ] as unknown as Parameters<typeof searchCapabilityDescriptors>[1];

    const apple = searchCapabilityDescriptors('configure Xcode account Apple provisioning', manifests, 12);
    const appleIds = apple.map((entry) => entry.capabilityId);
    expect(appleIds).toEqual(
      expect.arrayContaining([
        'platform.ios',
        'plugin.app_store_connect.auth_status',
        'plugin.app_store_connect.configure',
        'plugin.native_computer.observe_ui',
        'plugin.native_computer.press_ui',
      ]),
    );
    expect(
      apple.find((entry) => entry.capabilityId === 'plugin.native_computer.observe_ui')?.descriptor
        .semanticCapabilities,
    ).toContain('computer.observe.v1');
    expect(
      apple.every(
        (entry) =>
          entry.descriptor.exposedVia === 'plugin_action_execute' || entry.descriptor.exposedVia.startsWith('rh_'),
      ),
    ).toBe(true);

    const browser = searchCapabilityDescriptors('browser login authentication', manifests, 12);
    const browserIds = browser.map((entry) => entry.capabilityId);
    expect(browserIds).not.toContain('plugin.browser');
    expect(browserIds).toContain('plugin.native_computer.observe_ui');
    expect(browserIds).toContain('plugin.native_computer.press_ui');
    expect(
      browser.find((entry) => entry.capabilityId === 'plugin.native_computer.observe_ui')?.descriptor.exposedVia,
    ).toBe('plugin_action_execute');
  });

  test('policy gate allows normal local writes without a task-size boundary and blocks raw secret access', () => {
    expect(evaluatePolicyGate({ risk: 'local_repo_write' })).toMatchObject({ decision: 'allowed' });
    expect(evaluatePolicyGate({ risk: 'raw_secret_config' })).toMatchObject({ decision: 'denied' });
    expect(evaluatePolicyGate({ risk: 'remote_write' })).toMatchObject({ decision: 'allowed' });
  });

  test('normalizes check aliases without treating invalid ids as check failures', () => {
    const normalized = normalizeCheckIds(
      ['typecheck', 'docs', 'package:test'],
      [{ id: 'package:check:type' }, { id: 'package:test' }],
    );
    expect(normalized.validCheckIds).toEqual(['package:check:type', 'package:test']);
    expect(normalized.invalidCheckIds).toEqual(['docs']);
    expect(normalized.warnings[0]).toContain('invalid_check_id');
    expect(normalized.warnings[0]).toContain('not an actual check failure');
    expect(normalized.suggestedNextActions).toEqual([]);
  });
});

describe('Thin Launcher external Controller invocation', () => {
  const request = (
    overrides: Partial<ExternalControllerInvocationRequest> = {},
  ): ExternalControllerInvocationRequest => ({ controllerType: 'chatgpt', cwd: '/tmp/repo', ...overrides });
  test('uses non-interactive provider modes and requires Forge MCP bootstrap for detached CLI controllers', () => {
    const bootstrap = {
      url: 'http://127.0.0.1:8765/mcp',
      bearerTokenEnvVar: 'FORGE_RUNTIME_MCP_TOKEN' as const,
      principalId: 'external:codex:reservation-1',
      sessionId: 'external-session:codex:reservation-1',
      env: { FORGE_RUNTIME_MCP_TOKEN: 'secret-not-for-argv' },
    };
    const codex = buildSuperControllerInvocation(
      request({ controllerType: 'codex', args: ['--color', 'never'] }),
      'codex',
      'continue bounded work',
      bootstrap,
    );
    expect(codex.executable).toBe('codex');
    expect(codex.args.slice(0, 2)).toEqual(['--ask-for-approval', 'never']);
    expect(codex.args).toContain('exec');
    expect(codex.args).toContain('workspace-write');
    expect(codex.args.join(' ')).toContain('mcp_servers.forge.url=');
    expect(codex.args.join(' ')).toContain('X-Forge-Forwarded-Principal-Id');
    expect(codex.args.join(' ')).toContain('X-Forge-Forwarded-Controller-Type');
    expect(codex.args.join(' ')).toContain('external:codex:reservation-1');
    expect(codex.args.join(' ')).not.toContain('secret-not-for-argv');

    const local = buildCodexControllerInvocation({
      executable: 'codex',
      prompt: 'local question',
      mcpBootstrap: bootstrap,
      sandbox: 'read-only',
      args: ['--skip-git-repo-check'],
      json: true,
    });
    expect(local.args).toContain('--skip-git-repo-check');
    expect(local.args).toContain('read-only');
    expect(local.args).toContain('--json');
    expect(local.args).not.toContain('workspace-write');
    const resumed = buildCodexControllerInvocation({
      executable: 'codex',
      prompt: 'follow up',
      mcpBootstrap: bootstrap,
      sandbox: 'read-only',
      resumeSessionId: '01a1102c-2c50-76d3-ae32-478a4b24788b',
      args: ['--skip-git-repo-check'],
      json: true,
    });
    expect(resumed.args).toContain('--skip-git-repo-check');
    expect(resumed.args).toContain('resume');
    expect(resumed.args).toContain('01a1102c-2c50-76d3-ae32-478a4b24788b');
    expect(resumed.args).not.toContain('workspace-write');

    expect(() =>
      buildSuperControllerInvocation(
        request({ controllerType: 'claude', args: ['--max-budget-usd', '1'] }),
        'claude',
        'continue bounded work',
      ),
    ).toThrow('LAUNCHER_CLAUDE_FORGE_MCP_REQUIRED');

    const claudeBootstrap = {
      url: 'http://127.0.0.1:8765/mcp',
      bearerTokenEnvVar: 'FORGE_RUNTIME_MCP_TOKEN' as const,
      principalId: 'external:claude:reservation-2',
      sessionId: 'external-session:claude:reservation-2',
      env: { FORGE_RUNTIME_MCP_TOKEN: 'secret-not-for-argv' },
    };
    const claude = buildSuperControllerInvocation(
      request({ controllerType: 'claude', args: ['--max-budget-usd', '1'] }),
      'claude',
      'continue bounded work',
      claudeBootstrap,
    );
    expect(claude.executable).toBe('claude');
    expect(claude.args).toContain('--print');
    expect(claude.args).toContain('--permission-mode');
    expect(claude.args).toContain('auto');
    expect(claude.args).toContain('--strict-mcp-config');
    expect(claude.args).toContain('--mcp-config');
    const claudeMcpConfigIndex = claude.args.indexOf('--mcp-config');
    const claudeMcpConfig = JSON.parse(claude.args[claudeMcpConfigIndex + 1]!);
    expect(claudeMcpConfig.mcpServers.forge.url).toBe('http://127.0.0.1:8765/mcp');
    expect(claudeMcpConfig.mcpServers.forge.headers.Authorization).toBe('Bearer ${FORGE_RUNTIME_MCP_TOKEN}');
    expect(claudeMcpConfig.mcpServers.forge.headers['X-Forge-Forwarded-Principal-Id']).toBe(
      'external:claude:reservation-2',
    );
    expect(claudeMcpConfig.mcpServers.forge.headers['X-Forge-Forwarded-Controller-Type']).toBe('claude');
    expect(claude.args.join(' ')).not.toContain('secret-not-for-argv');
    expect(claude.args).toContain('--max-budget-usd');
    expect(claude.args).toContain('1');

    expect(() =>
      buildClaudeControllerInvocation({
        executable: 'claude',
        prompt: 'test',
        mcpBootstrap: claudeBootstrap,
        args: ['--mcp-config', '{}'],
      }),
    ).toThrow('LAUNCHER_CLAUDE_MCP_CONFIG_CONFLICT');
  });

  test('preserves complete nested action JSON Schema on exact rh_context capability lookup (#732)', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-exact-schema-'));
    const ctx = {
      controllerHome,
      principalId: 'test-principal',
      sessionId: 'test-session',
      controllerInstanceId: 'test-controller',
      repositoryAccess: {
        resolve: () => ({ repoId: 'repo-test', activeCheckoutId: 'checkout-test' }),
        list: () => [],
      },
    } as any;
    try {
      for (const detailLevel of ['summary', 'detail', 'raw'] as const) {
        const res = await callContextAdapter(ctx, 'rh_context', {
          operation: 'get',
          capability_id: 'plugin.computer.desktop_element_action',
          detail_level: detailLevel,
        });
        expect(res).toBeDefined();
        const payload = res?.structuredContent as any;
        expect(payload?.status).toBe('ok');
        expect(payload?.rawAvailable).toBe(true);
        const schema = payload?.data?.capabilityLookup?.pluginAction?.argumentsSchema;
        expect(schema?.type).toBe('object');
        expect(schema?.properties?.target_id).toMatchObject({ type: 'string' });
        expect(schema?.properties?.action?.enum).toContain('click');
        expect(JSON.stringify(schema)).not.toContain('[bounded-depth]');
      }
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('supports Chinese/English/alias capability intent search and discovery-only list_plugins (#744)', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-discovery-v2-'));
    try {
      const computerDiscovery = computerPluginAdapter.buildDiscoveryManifest!(0, undefined, controllerHome, {
        controllerHome,
        repoId: '__controller__',
        repoRoot: controllerHome,
        controllerScoped: true,
      });
      const resendDiscovery = resendPluginAdapter.buildDiscoveryManifest!(0, undefined, controllerHome, {
        controllerHome,
        repoId: '__controller__',
        repoRoot: controllerHome,
        controllerScoped: true,
      });
      expect(computerDiscovery.health.state).toBe('degraded');
      expect(computerDiscovery.health.ready).toBe(false);
      expect(computerDiscovery.health.probed).toBe(false);
      expect(resendDiscovery.health.probed).toBe(false);

      const desktopMatches = searchCapabilityDescriptors('桌面截图', [computerDiscovery, resendDiscovery], 5);
      expect(desktopMatches[0]?.capabilityId).toMatch(/^plugin\.computer\.desktop_/);

      const emailMatches = searchCapabilityDescriptors('发送邮件', [computerDiscovery, resendDiscovery], 5);
      expect(emailMatches[0]?.capabilityId).toMatch(/^plugin\.resend\./);

      const listRes = await executePluginManagementAction({
        pluginId: 'plugin_management',
        actionId: 'list_plugins',
        args: { kind: 'first_party' },
        controllerHome,
        repoId: '__controller__',
        repoRoot: controllerHome,
        origin: 'local_cli',
      } as any);
      const plugins = (listRes as any).plugins as Array<{ pluginId: string; health: { probed: boolean } }>;
      expect(plugins.find((entry) => entry.pluginId === 'computer')?.health.probed).toBe(false);
      expect(plugins.find((entry) => entry.pluginId === 'resend')?.health.probed).toBe(false);
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('separates plugin readiness dimensions, circuit breaker backoff, and recovery events (#744)', async () => {
    resetPluginReadinessStateForTests();
    const baseManifest = {
      schemaVersion: 1 as const,
      manifestVersion: 1 as const,
      revision: 1,
      pluginId: 'sample_plugin',
      provider: 'sample',
      displayName: 'Sample Plugin',
      pluginVersion: '1.0.0',
      authority: { strategy: 'derived' as const, duplicateStateAllowed: false as const, sourceOfTruth: ['test'] },
      enabled: true,
      lifecycle: { state: 'enabled' as const },
      health: {
        state: 'degraded' as const,
        checkedAt: '2026-12-07T06:00:00.000Z',
        ready: false,
        probed: false,
        errors: [],
        warnings: ['Discovery-only manifest'],
      },
      permissions: [],
      capabilities: [],
      actions: [],
      updatedAt: '2026-12-07T06:00:00.000Z',
    };

    const unprobed = derivePluginReadiness(baseManifest);
    expect(unprobed.installation).toBe('enabled');
    expect(unprobed.provider).toBe('unprobed');
    expect(unprobed.failureKind).toBe('unprobed');

    const offline = derivePluginReadiness({
      ...baseManifest,
      health: {
        ...baseManifest.health,
        probed: true,
        errors: ['UU Remote Windows offline'],
      },
    });
    expect(offline.resource).toBe('offline');
    expect(offline.failureKind).toBe('resource_offline');

    const authExpired = derivePluginReadiness({
      ...baseManifest,
      health: {
        ...baseManifest.health,
        probed: true,
        errors: ['Gmail refresh token expired (invalid_grant)'],
      },
    });
    expect(authExpired.authorization).toBe('expired');
    expect(authExpired.failureKind).toBe('authorization_expired');

    const transitions: string[] = [];
    const unsubscribe = onPluginReadinessTransition((ev) => transitions.push(ev.transition));
    try {
      const failingManifest = {
        ...baseManifest,
        health: {
          ...baseManifest.health,
          state: 'error' as const,
          probed: true,
          errors: ['Provider HTTP 500 internal error'],
          warnings: [],
        },
      };
      const t0 = 1_700_000_000_000;
      recordPluginProbeObservation({ scopeKey: 's1', manifest: failingManifest, nowMs: t0 });
      recordPluginProbeObservation({ scopeKey: 's1', manifest: failingManifest, nowMs: t0 + 1_500 });
      recordPluginProbeObservation({ scopeKey: 's1', manifest: failingManifest, nowMs: t0 + 4_000 });
      expect(transitions).toContain('circuit_opened');

      const blocked = getPluginCircuitState('s1', 'sample_plugin', undefined, t0 + 4_100);
      expect(blocked.state).toBe('open');
      expect(blocked.allowProbe).toBe(false);

      const halfOpen = getPluginCircuitState('s1', 'sample_plugin', undefined, t0 + 10_000);
      expect(halfOpen.state).toBe('half_open');
      expect(halfOpen.allowProbe).toBe(true);

      const healthyManifest = {
        ...baseManifest,
        health: {
          state: 'ready' as const,
          checkedAt: new Date(t0 + 10_000).toISOString(),
          ready: true,
          probed: true,
          errors: [],
          warnings: [],
        },
      };
      const recovered = recordPluginProbeObservation({
        scopeKey: 's1',
        manifest: healthyManifest,
        nowMs: t0 + 10_000,
      });
      expect(recovered.failureKind).toBe('none');
      expect(recovered.circuitBreaker?.state).toBe('closed');
      expect(transitions).toContain('circuit_closed');
      expect(getCachedPluginReadiness('s1', 'sample_plugin', undefined, t0 + 11_000)?.freshness.source).toBe('cache');
    } finally {
      unsubscribe();
      resetPluginReadinessStateForTests();
    }

    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-diagnose-readiness-'));
    try {
      const diag = (await executePluginManagementAction({
        pluginId: 'plugin_management',
        actionId: 'diagnose_plugin',
        args: { plugin_id: 'resend', action_id: 'send_email', target_id: 'acct_1' },
        controllerHome,
        repoId: '__controller__',
        repoRoot: controllerHome,
        origin: 'local_cli',
      } as any)) as any;
      expect(diag.readiness.installation).toBe('disabled');
      expect(diag.rootCause.failureKind).toBe('disabled');
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });
});
