import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

// Local Agent adapter: every tool calls protocol-neutral Forge runtime owners in-process.
// Transport adapters remain above this layer; no MCP adapter or MCP HTTP hop is used here.
const tools = Object.freeze({
  read_file: { name: 'read_repository_file', effect: false },
  search_code: { name: 'execute_command', effect: false },
  git_status: { name: 'repository_git_status', effect: false },
  git_diff: { name: 'repository_git_diff', effect: false },
  forge_project: { name: 'rh_project', effect: false },
  forge_context: { name: 'rh_context', effect: false },
  forge_status: { name: 'rh_status', effect: false },
  forge_extensions: { name: 'agent_extensions', effect: false },
  forge_capability_execute: { name: 'capability_execute', effect: true },
  process_status: { name: 'process_get', effect: false },
  process_cancel: { name: 'process_cancel', effect: true },
  patch_plan: { name: 'repository_safe_patch_plan', effect: false },
  apply_patch: { name: 'repository_safe_patch_apply', effect: true },
  run_command: { name: 'execute_command', effect: true },
  git_commit: { name: 'repository_git_commit', effect: true },
  recall_knowledge: { name: 'cognition_recall', effect: false },
  record_learning: { name: 'cognition_learning_record', effect: true },
  memory_feedback: { name: 'cognition_learning_feedback', effect: true },
});

function requireId(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._:-]{1,256}$/.test(value)) {
    throw Error('LOCAL_FORGE_' + label + '_INVALID');
  }
  return value;
}

async function execute(raw) {
  if (Buffer.byteLength(raw) > 96 * 1024) throw Error('LOCAL_FORGE_INPUT_TOO_LARGE');
  const input = JSON.parse(raw);
  if (!Object.hasOwn(tools, input.tool)) throw Error('LOCAL_FORGE_TOOL_NOT_ALLOWED');
  const tool = tools[input.tool];
  if (tool.effect && input.allowEffects !== true) throw Error('LOCAL_FORGE_TOOL_REQUIRES_USER_APPROVAL');

  const repoId = requireId(input.repoId, 'REPOSITORY');
  const checkoutId = input.checkoutId == null ? undefined : requireId(input.checkoutId, 'CHECKOUT');
  if (tool.effect && !checkoutId) throw Error('LOCAL_FORGE_EFFECT_CHECKOUT_REQUIRED');
  const conversationId = requireId(input.conversationId, 'CONVERSATION');
  const controllerHome = resolve(String(input.controllerHome ?? ''));
  const sourceRoot = resolve(String(input.sourceRoot ?? ''));
  if (!sourceRoot.startsWith('/') || !controllerHome.startsWith('/')) throw Error('LOCAL_FORGE_SOURCE_INVALID');

  const args = input.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('LOCAL_FORGE_TOOL_ARGUMENTS_INVALID');
  const keys = {
    read_file: ['path','start_line','end_line'],
    search_code: ['query','path'],
    git_status: ['refresh'],
    git_diff: ['paths','staged','max_bytes'],
    forge_project: ['operation','project_id','requirement_id','plan_id','workspace_id','limit','offset','search_query','detail_level'],
    forge_context: ['operation','query','capability_id','requested_check_ids','detail_level'],
    forge_status: ['detail_level'],
    forge_extensions: ['selected_skill_ids','invoked_command','selected_agent_profile_id'],
    forge_capability_execute: ['capability_id','action','arguments','request_id'],
    process_status: ['process_id','wait_ms'],
    process_cancel: ['process_id'],
    patch_plan: ['operations','chunk_size'],
    apply_patch: ['operations','purpose','allowed_paths','request_id'],
    run_command: ['command','timeout_ms','max_output_bytes','interactive_wait_ms','request_id'],
    git_commit: ['message','paths','request_id'],
    recall_knowledge: ['query'],
    record_learning: ['signals','request_id'],
    memory_feedback: ['feedback','request_id'],
  };
  if (Object.keys(args).some((key) => !keys[input.tool]?.includes(key))) {
    throw Error('LOCAL_FORGE_TOOL_ARGUMENTS_FORBIDDEN');
  }

  if (input.tool === 'forge_project') {
    const operations = new Set([
      'project_list', 'project_get',
      'requirement_list', 'requirement_manifest', 'requirement_get',
      'autopilot_status',
      'plan_get', 'plan_list',
    ]);
    if (typeof args.operation !== 'string' || !operations.has(args.operation)) {
      throw Error('LOCAL_FORGE_PROJECT_OPERATION_INVALID');
    }
    for (const key of ['project_id','requirement_id','plan_id','workspace_id']) {
      if (args[key] !== undefined
          && (typeof args[key] !== 'string' || !args[key].trim() || args[key].length > 512)) {
        throw Error('LOCAL_FORGE_PROJECT_ARGUMENT_INVALID');
      }
    }
    if (args.limit !== undefined
        && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 100)) {
      throw Error('LOCAL_FORGE_PROJECT_ARGUMENT_INVALID');
    }
    if (args.offset !== undefined
        && (!Number.isSafeInteger(args.offset) || args.offset < 0 || args.offset > 100000)) {
      throw Error('LOCAL_FORGE_PROJECT_ARGUMENT_INVALID');
    }
    if (args.search_query !== undefined
        && (typeof args.search_query !== 'string' || args.search_query.length > 256)) {
      throw Error('LOCAL_FORGE_PROJECT_ARGUMENT_INVALID');
    }
    if (args.detail_level !== undefined && !['summary','detail'].includes(args.detail_level)) {
      throw Error('LOCAL_FORGE_PROJECT_ARGUMENT_INVALID');
    }
  }

  if (input.tool === 'forge_extensions') {
    const extensionEntry =
      join(sourceRoot, 'src/runtime/control-plane/facade/agent-extension-discovery.ts');
    if (args.selected_agent_profile_id !== undefined) {
      if (input.internalRead !== true) {
        throw Error('LOCAL_FORGE_AGENT_PROFILE_CLIENT_ONLY');
      }
      if (typeof args.selected_agent_profile_id !== 'string'
          || !/^agent-profile:[a-f0-9]{24}$/.test(args.selected_agent_profile_id)) {
        throw Error('LOCAL_FORGE_AGENT_PROFILE_ARGUMENT_INVALID');
      }
      const { readAgentProfileConsultation } =
        await import(pathToFileURL(extensionEntry).href);
      return { ok: true, result: readAgentProfileConsultation(
        controllerHome, repoId, checkoutId, args.selected_agent_profile_id,
      ) };
    }
    if (args.invoked_command !== undefined) {
      if (input.internalRead !== true) {
        throw Error('LOCAL_FORGE_COMMAND_CLIENT_ONLY');
      }
      const invoked = args.invoked_command;
      if (!invoked || typeof invoked !== 'object' || Array.isArray(invoked)
          || Object.keys(invoked).some((key) => !['name','arguments'].includes(key))
          || typeof invoked.name !== 'string' || invoked.name.length < 2 || invoked.name.length > 160
          || !/^\/[A-Za-z0-9._/-]+$/.test(invoked.name)
          || invoked.name.slice(1).split('/').some((segment) => !segment || segment === '..')
          || typeof invoked.arguments !== 'string' || invoked.arguments.length > 16 * 1024) {
        throw Error('LOCAL_FORGE_COMMAND_ARGUMENT_INVALID');
      }
      const { readInvokedAgentCommand } = await import(pathToFileURL(extensionEntry).href);
      return { ok: true, result: readInvokedAgentCommand(
        controllerHome, repoId, checkoutId, invoked.name, invoked.arguments,
      ) };
    }
    if (args.selected_skill_ids !== undefined) {
      if (input.internalRead !== true) {
        throw Error('LOCAL_FORGE_SELECTED_SKILL_CLIENT_ONLY');
      }
      if (!Array.isArray(args.selected_skill_ids) || args.selected_skill_ids.length > 4
          || args.selected_skill_ids.some((value) => typeof value !== 'string'
            || !/^skill:[a-f0-9]{24}$/.test(value))) {
        throw Error('LOCAL_FORGE_SELECTED_SKILL_ARGUMENT_INVALID');
      }
      const { readSelectedAgentSkillContexts } = await import(pathToFileURL(extensionEntry).href);
      return { ok: true, result: readSelectedAgentSkillContexts(
        controllerHome, repoId, checkoutId, args.selected_skill_ids,
      ) };
    }
    const { readAgentExtensionInventory } = await import(pathToFileURL(extensionEntry).href);
    return { ok: true, result: readAgentExtensionInventory(
      controllerHome, repoId, checkoutId,
    ) };
  }

  if (input.tool === 'forge_context') {
    if (args.operation !== undefined && !['list','get'].includes(args.operation)) {
      throw Error('LOCAL_FORGE_CONTEXT_OPERATION_INVALID');
    }
    if (args.query !== undefined
        && (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 256)) {
      throw Error('LOCAL_FORGE_CONTEXT_ARGUMENT_INVALID');
    }
    if (args.capability_id !== undefined
        && (typeof args.capability_id !== 'string' || !args.capability_id.trim()
          || args.capability_id.length > 512)) {
      throw Error('LOCAL_FORGE_CONTEXT_ARGUMENT_INVALID');
    }
    if (args.requested_check_ids !== undefined
        && (!Array.isArray(args.requested_check_ids) || args.requested_check_ids.length > 16
          || args.requested_check_ids.some((value) =>
            typeof value !== 'string' || !value.trim() || value.length > 160))) {
      throw Error('LOCAL_FORGE_CONTEXT_ARGUMENT_INVALID');
    }
    if (args.detail_level !== undefined && !['summary','detail'].includes(args.detail_level)) {
      throw Error('LOCAL_FORGE_CONTEXT_ARGUMENT_INVALID');
    }
  }

  if (input.tool === 'forge_status') {
    if (args.detail_level !== undefined && !['summary','detail'].includes(args.detail_level)) {
      throw Error('LOCAL_FORGE_STATUS_ARGUMENT_INVALID');
    }
  }

  if (input.tool === 'forge_capability_execute') {
    if (typeof args.capability_id !== 'string' || !args.capability_id.trim()
        || args.capability_id.length > 512
        || typeof args.action !== 'string' || !args.action.trim() || args.action.length > 256
        || (args.arguments !== undefined
          && (!args.arguments || typeof args.arguments !== 'object' || Array.isArray(args.arguments)))) {
      throw Error('LOCAL_FORGE_CAPABILITY_ARGUMENT_INVALID');
    }
    if (args.capability_id.trim().startsWith('plugin.')) {
      throw Error('LOCAL_FORGE_CAPABILITY_PLUGIN_ROUTE_REQUIRED');
    }
    requireId(args.request_id, 'REQUEST');
  }

  if (input.tool === 'git_commit') {
    if (typeof args.message !== 'string' || !args.message.trim()
        || args.message.length > 500
        || !Array.isArray(args.paths) || args.paths.length === 0 || args.paths.length > 32
        || args.paths.some((part) => typeof part !== 'string' || !part.trim()
          || part.startsWith('/') || part.split('/').includes('..') || part.includes('\\0'))) {
      throw Error('LOCAL_FORGE_GIT_COMMIT_ARGUMENTS_INVALID');
    }
  }

  if (input.tool === 'search_code') {
    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 160
        || (args.path !== undefined && (
          typeof args.path !== 'string' || !args.path || args.path.startsWith('/')
          || args.path.split('/').includes('..') || args.path.includes('\\')
        ))) {
      throw Error('LOCAL_FORGE_SEARCH_INVALID');
    }
  }

  if (input.tool === 'run_command') {
    if (!Array.isArray(args.command) || args.command.length === 0 || args.command.length > 24
        || args.command.some((part) => typeof part !== 'string' || part.length > 2048)
        || (args.timeout_ms !== undefined && (!Number.isSafeInteger(args.timeout_ms) || args.timeout_ms < 1000 || args.timeout_ms > 600000))
        || (args.max_output_bytes !== undefined && (!Number.isSafeInteger(args.max_output_bytes) || args.max_output_bytes < 1000 || args.max_output_bytes > 12000))) {
      throw Error('LOCAL_FORGE_COMMAND_INVALID');
    }
  }

  if (input.tool === 'process_status' || input.tool === 'process_cancel') {
    const processId = requireId(args.process_id, 'PROCESS');
    if (!processId.startsWith('proc_') && !processId.startsWith('lightweight:')) {
      throw Error('LOCAL_FORGE_PROCESS_INVALID');
    }
    const waitMs = input.tool === 'process_status' ? args.wait_ms : undefined;
    if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 15000)) {
      throw Error('LOCAL_FORGE_PROCESS_WAIT_INVALID');
    }
    if (!checkoutId) throw Error('LOCAL_FORGE_PROCESS_CHECKOUT_REQUIRED');
    let binding;
    if (processId.startsWith('lightweight:')) {
      // The canonical Process index locates a lightweight handle; the Process
      // dispatcher below still enforces its recorded principal before attachment.
      const indexEntry = join(sourceRoot, 'src/runtime/execution/process-runtime/handle-index.ts');
      const { readProcessHandleIndexEntry } = await import(pathToFileURL(indexEntry).href);
      const record = readProcessHandleIndexEntry(controllerHome, processId);
      if (!record) {
        throw Error('LOCAL_FORGE_PROCESS_HANDLE_EXPIRED');
      }
      if (record.lane !== 'lightweight' || record.target?.scope !== 'repository'
          || record.target.repositoryId !== repoId) {
        throw Error('LOCAL_FORGE_PROCESS_NOT_MANAGED');
      }
      binding = { checkoutId: record.target.checkoutId };
    } else {
      const runtimeEntry = join(sourceRoot, 'src/runtime/execution/process-runtime/runtime.ts');
      const { getManagedProcessExecutionBinding } = await import(pathToFileURL(runtimeEntry).href);
      binding = getManagedProcessExecutionBinding(controllerHome, repoId, processId);
      if (!binding) throw Error('LOCAL_FORGE_PROCESS_NOT_MANAGED');
    }
    if (binding.checkoutId !== checkoutId) throw Error('LOCAL_FORGE_PROCESS_CHECKOUT_MISMATCH');
    const entry = join(sourceRoot, 'src/runtime/execution/process-runtime/tool-dispatch.ts');
    const { callProcessTool } = await import(pathToFileURL(entry).href);
    const processToolName = input.tool === 'process_cancel'
      ? 'process_cancel'
      : waitMs === undefined ? 'process_get' : 'process_wait';
    const processToolArgs = {
      repo_id: repoId,
      process_id: processId,
      ...(processToolName === 'process_wait' ? { timeout_ms: waitMs } : {}),
    };
    const toolResult = await callProcessTool({
      controllerHome,
      repo: sourceRoot,
      principalId: 'forge-desktop-local-harness',
      sessionId: 'desktop-agent:' + conversationId,
    }, processToolName, processToolArgs);
    if (!toolResult) throw Error('LOCAL_FORGE_PROCESS_TOOL_NOT_SUPPORTED');
    const value = toolResult.structuredContent ?? {
      content: toolResult.content?.filter((part) => part.type === 'text').map((part) => part.text).join('\\n') ?? '',
    };
    if (toolResult.isError) throw Error(value.error?.message ?? 'LOCAL_FORGE_PROCESS_FAILED');
    const handle = value.process;
    if (!handle || typeof handle !== 'object') throw Error('LOCAL_FORGE_PROCESS_NOT_FOUND');
    return { ok: true, result: {
      processId: handle.processId,
      status: handle.status,
      completed: handle.completed === true,
      observationInterrupted: handle.observationInterrupted === true,
      ok: handle.ok ?? null,
      exitCode: handle.exitCode ?? null,
      timedOut: handle.timedOut ?? false,
      cancelled: input.tool === 'process_cancel' ? value.cancelled === true : handle.cancelled ?? false,
      stdoutTail: String(handle.stdoutTail ?? '').slice(-2000),
      stderrTail: String(handle.stderrTail ?? '').slice(-2000),
    }};
  }

  if (input.tool === 'forge_context') {
    const facadeEntry = join(sourceRoot, 'src/runtime/control-plane/facade/capability-registry.ts');
    const {
      getCapabilityDescriptor,
      getCoreCapabilityExecutionSchema,
      getPluginActionCapabilitySchema,
      listCapabilityDescriptors,
      searchCapabilityDescriptors,
      summarizeCapabilityGroups,
    } = await import(pathToFileURL(facadeEntry).href);
    const pluginsEntry = join(sourceRoot, 'src/runtime/plugins/store.ts');
    const { listControllerPluginDiscoveryManifests } =
      await import(pathToFileURL(pluginsEntry).href);
    const manifests = listControllerPluginDiscoveryManifests(controllerHome);
    if (args.operation === 'get') {
      const capabilityId = String(args.capability_id ?? '').trim();
      if (!capabilityId) throw Error('LOCAL_FORGE_CONTEXT_CAPABILITY_REQUIRED');
      const descriptor = getCapabilityDescriptor(capabilityId, manifests);
      if (!descriptor) throw Error('LOCAL_FORGE_CONTEXT_CAPABILITY_NOT_FOUND');
      const schema = getCoreCapabilityExecutionSchema(capabilityId)
        ?? getPluginActionCapabilitySchema(capabilityId, manifests);
      return { ok: true, result: {
        capability: descriptor,
        ...(schema ? { executionSchema: schema } : {}),
      }};
    }
    const query = String(args.query ?? '').trim();
    const capabilities = query
      ? searchCapabilityDescriptors(query, manifests, 16).map((entry) => entry.descriptor)
      : listCapabilityDescriptors(manifests).slice(0, 64);
    return { ok: true, result: {
      capabilities,
      groups: summarizeCapabilityGroups(manifests),
    }};
  }

  if (input.tool === 'forge_status') {
    const statusEntry = join(sourceRoot, 'src/runtime/control-plane/runtime-status-client.ts');
    const { readForgeRuntimeStatus } = await import(pathToFileURL(statusEntry).href);
    return { ok: true, result: readForgeRuntimeStatus(controllerHome) };
  }

  if (input.tool === 'forge_project') {
    const operation = args.operation;
    const limit = Math.max(1, Math.min(Number(args.limit ?? 50), 100));
    const offset = Math.max(0, Number(args.offset ?? 0));
    const query = String(args.search_query ?? '').trim().toLowerCase();

    if (operation === 'project_list' || operation === 'project_get') {
      const workspaceEntry = join(sourceRoot, 'src/runtime/control-plane/workspace/workspace-store.ts');
      const { listAllProjectIdentities } = await import(pathToFileURL(workspaceEntry).href);
      const projects = listAllProjectIdentities(controllerHome).map((record) => record.value);
      if (operation === 'project_get') {
        const projectId = String(args.project_id ?? '').trim();
        const workspaceId = String(args.workspace_id ?? '').trim();
        const project = projects.find((item) => item.projectId === projectId
          && (!workspaceId || item.workspaceId === workspaceId));
        if (!project) throw Error('LOCAL_FORGE_PROJECT_NOT_FOUND');
        return { ok: true, result: { project } };
      }
      const filtered = projects.filter((item) => !query
        || JSON.stringify(item).toLowerCase().includes(query));
      return { ok: true, result: {
        projects: filtered.slice(offset, offset + limit),
        total: filtered.length,
        offset,
        limit,
      }};
    }

    if (operation === 'requirement_list' || operation === 'requirement_get'
        || operation === 'requirement_manifest') {
      const requirementEntry =
        join(sourceRoot, 'src/runtime/control-plane/persistence/requirement-store.ts');
      const { listRequirements, readRequirement, requirementSemanticView } =
        await import(pathToFileURL(requirementEntry).href);
      if (operation === 'requirement_get' || operation === 'requirement_manifest') {
        const requirementId = String(args.requirement_id ?? '').trim();
        const record = readRequirement({ controllerHome }, requirementId);
        if (!record) throw Error('LOCAL_FORGE_REQUIREMENT_NOT_FOUND');
        return { ok: true, result: { requirement: requirementSemanticView(record.value) } };
      }
      const projectId = String(args.project_id ?? '').trim();
      const requirements = listRequirements({ controllerHome }, 500)
        .map((record) => requirementSemanticView(record.value))
        .filter((item) => item.repoId === repoId || (projectId && item.projectId === projectId))
        .filter((item) => !query || JSON.stringify(item).toLowerCase().includes(query));
      return { ok: true, result: {
        requirements: requirements.slice(offset, offset + limit),
        total: requirements.length,
        offset,
        limit,
      }};
    }

    if (operation === 'plan_get' || operation === 'plan_list') {
      const planEntry = join(sourceRoot, 'src/runtime/control-plane/facade/plan-contract-store.ts');
      const { getPlanContract, listPlanContracts, planSemanticView } =
        await import(pathToFileURL(planEntry).href);
      if (operation === 'plan_get') {
        const planId = String(args.plan_id ?? '').trim();
        const plan = getPlanContract({ controllerHome, repoId }, planId);
        if (!plan) throw Error('LOCAL_FORGE_PLAN_NOT_FOUND');
        return { ok: true, result: { plan: planSemanticView(plan) } };
      }
      const requirementId = String(args.requirement_id ?? '').trim();
      const plans = listPlanContracts({ controllerHome, repoId, status: 'all', limit: 100 })
        .filter((item) => !requirementId || item.requirementId === requirementId)
        .map((item) => planSemanticView(item))
        .filter((item) => !query || JSON.stringify(item).toLowerCase().includes(query));
      return { ok: true, result: {
        plans: plans.slice(offset, offset + limit),
        total: plans.length,
        offset,
        limit,
      }};
    }

    if (operation === 'autopilot_status') {
      const requirementId = String(args.requirement_id ?? '').trim();
      if (!requirementId) throw Error('LOCAL_FORGE_AUTOPILOT_REQUIREMENT_REQUIRED');
      const autopilotEntry = join(sourceRoot, 'src/runtime/autopilot/service.ts');
      const { autopilotStatus } = await import(pathToFileURL(autopilotEntry).href);
      return { ok: true, result: {
        autopilot: autopilotStatus(controllerHome, repoId, requirementId),
      }};
    }

    throw Error('LOCAL_FORGE_PROJECT_OPERATION_UNSUPPORTED');
  }

  if (input.tool === 'forge_capability_execute') {
    if (args.capability_id !== 'controller.plugins') {
      throw Error('LOCAL_FORGE_CAPABILITY_NOT_YET_NEUTRALIZED');
    }
    const action = String(args.action ?? '').trim();
    const inputArgs = args.arguments ?? {};
    const pluginEntry = join(sourceRoot, 'src/cli/commands/plugin.ts');
    const { installOfficialPlugin, officialPluginCatalogItems } =
      await import(pathToFileURL(pluginEntry).href);
    const registrationEntry =
      join(sourceRoot, 'src/runtime/plugins/external-registration.ts');
    const { listExternalPluginRegistrations } =
      await import(pathToFileURL(registrationEntry).href);
    const grantsEntry =
      join(sourceRoot, 'src/runtime/plugins/capability-authorization-grants.ts');
    const { listCanonicalPluginCapabilityAuthorizations } =
      await import(pathToFileURL(grantsEntry).href);

    const management = () => {
      const installed = new Map(
        listExternalPluginRegistrations(controllerHome)
          .map((registration) => [registration.pluginId, registration]),
      );
      const now = Date.now();
      const grants = listCanonicalPluginCapabilityAuthorizations(controllerHome)
        .filter((grant) => !grant.revokedAt && Date.parse(grant.expiresAt) > now);
      return {
        schemaVersion: 1,
        plugins: officialPluginCatalogItems().map((entry) => {
          const registration = installed.get(entry.id);
          const active = grants.filter((grant) => grant.pluginId === entry.id);
          const expiresAt = active.map((grant) => grant.expiresAt).sort().at(-1);
          return {
            pluginId: entry.id,
            name: entry.name,
            version: entry.version,
            description: entry.description,
            compatible: entry.compatible,
            ...(entry.reason ? { compatibilityReason: entry.reason } : {}),
            ...(registration ? {
              installedVersion: registration.pluginVersion,
              enabled: registration.enabled,
            } : {}),
            authorizationCount: active.length,
            ...(expiresAt ? { authorizationExpiresAt: expiresAt } : {}),
          };
        }),
      };
    };

    if (action === 'get') return { ok: true, result: management() };
    if (action === 'install_official') {
      const pluginId = String(inputArgs.plugin_id ?? '').trim();
      if (!pluginId) throw Error('LOCAL_FORGE_PLUGIN_ID_REQUIRED');
      const installation = installOfficialPlugin(pluginId, controllerHome);
      return { ok: true, result: { installation, management: management() } };
    }
    throw Error('LOCAL_FORGE_CAPABILITY_ACTION_UNSUPPORTED');
  }

  if (input.tool === 'recall_knowledge') {
    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 160) {
      throw Error('LOCAL_FORGE_RECALL_QUERY_INVALID');
    }
    const registryEntry = join(sourceRoot, 'src/runtime/repositories/registry.ts');
    const { getRepository } = await import(pathToFileURL(registryEntry).href);
    const repository = getRepository(repoId, controllerHome);
    const scopeEntry = join(sourceRoot, 'src/runtime/context/direct-controller-learning.ts');
    const { directLearningScopes } = await import(pathToFileURL(scopeEntry).href);
    const scopes = directLearningScopes(controllerHome, {
      repoId, activeCheckoutId: checkoutId ?? repository.activeCheckoutId,
    });
    const attentionEntry = join(sourceRoot, 'src/runtime/context/cognitive-attention.ts');
    const { resolveCognitiveAttention, cognitiveUsageFeedbackForContext } =
      await import(pathToFileURL(attentionEntry).href);
    const usage = cognitiveUsageFeedbackForContext({ controllerHome, repoId, scopes });
    const pack = resolveCognitiveAttention({
      controllerHome, scopes, query: args.query, now: new Date().toISOString(),
      maxItems: 4, maxBytes: 8 * 1024, usageFeedback: usage,
    });
    const keyEntry = join(sourceRoot, 'packages/kernel/cognition/api/index.ts');
    const { memoryAddressKey } = await import(pathToFileURL(keyEntry).href);
    const feedback = new Map(usage.map(item => [memoryAddressKey(item.address), item]));
    return { ok: true, result: {
      advisoryOnly: true,
      items: pack.items.map(item => {
        const memoryId = memoryAddressKey({ scope: item.memory.scope, id: item.memory.id });
        return {
          memoryId, text: item.memory.canonicalText,
          recordedAt: item.memory.provenance.recordedAt,
          recentUsage: feedback.get(memoryId),
        };
      }),
      gaps: pack.gaps,
    }};
  }

  if (input.tool === 'record_learning' || input.tool === 'memory_feedback') {
    const registryEntry = join(sourceRoot, 'src/runtime/repositories/registry.ts');
    const { getRepository } = await import(pathToFileURL(registryEntry).href);
    const repository = getRepository(repoId, controllerHome);
    if (!repository.checkouts.some(checkout => checkout.checkoutId === checkoutId)) {
      throw Error('LOCAL_FORGE_LEARNING_CHECKOUT_MISMATCH');
    }
    const learningEntry = join(sourceRoot, 'src/runtime/context/direct-controller-learning.ts');
    if (input.tool === 'memory_feedback') {
      if (!Array.isArray(args.feedback) || args.feedback.length < 1 || args.feedback.length > 8) {
        throw Error('LOCAL_FORGE_LEARNING_FEEDBACK_INVALID');
      }
      const feedback = args.feedback.map(item => ({
        memoryAddress: item.memory_address,
        decision: item.decision,
        reason: item.reason,
        ...(item.rejection_kind ? { rejectionKind: item.rejection_kind } : {}),
      }));
      const { recordDirectControllerLearningFeedback } = await import(pathToFileURL(learningEntry).href);
      const recorded = recordDirectControllerLearningFeedback({
        controllerHome,
        repository: { repoId, activeCheckoutId: checkoutId },
        feedback,
        principalId: 'forge-desktop-local-harness',
        sessionId: 'desktop-agent:' + conversationId,
      });
      return { ok: true, result: { recorded: true, observationIds: recorded.observationIds } };
    }
    const parserEntry = join(sourceRoot, 'src/runtime/context/automatic-learning.ts');
    const { parseControllerLearningSignalDrafts } = await import(pathToFileURL(parserEntry).href);
    const drafts = parseControllerLearningSignalDrafts(args.signals);
    if (!drafts.length) throw Error('LOCAL_FORGE_LEARNING_EMPTY');
    const { persistDirectControllerLearning } = await import(pathToFileURL(learningEntry).href);
    const stored = persistDirectControllerLearning({
      controllerHome,
      repository: { repoId, activeCheckoutId: checkoutId },
      signals: drafts,
      principalId: 'forge-desktop-local-harness',
      sessionId: 'desktop-agent:' + conversationId,
      controllerType: 'desktop-native',
    });
    return { ok: true, result: {
      recorded: true, storedMemoryIds: stored.storedMemoryIds,
      associatedEdgeCount: stored.associatedEdgeCount,
    }};
  }

  const entry = join(sourceRoot, 'src/runtime/control-plane/facade/repository-tool-dispatch.ts');
  const { callRepositoryTool } = await import(pathToFileURL(entry).href);
  const toolArgs = input.tool === 'search_code'
    ? { command: ['rg', '-n', '-F', '--no-heading', '--max-count', '20', '--',
        args.query, args.path ?? '.'], timeout_ms: 12_000, max_output_bytes: 10_000 }
    : args;
  const result = await callRepositoryTool(controllerHome, tool.name, {
    ...toolArgs, repo_id: repoId, ...(checkoutId ? { checkout_id: checkoutId } : {}),
  }, {
    principalId: 'forge-desktop-local-harness',
    sessionId: 'desktop-agent:' + conversationId,
  });
  if (!result) throw Error('LOCAL_FORGE_TOOL_NOT_SUPPORTED');

  const value = result.structuredContent ?? {
    content: result.content?.filter((part) => part.type === 'text').map((part) => part.text).join('\n') ?? '',
  };
  if (input.tool === 'search_code' && value.exitCode === 1
      && value.stdout === '' && value.stderr === ''
      && value.error?.code === 'PROCESS_COMMAND_FAILED') {
    return { ok: true, result: {
      query: args.query, path: args.path ?? '.', matches: [], exitCode: 1,
    }};
  }
  return { ok: result.isError !== true, result: value };
}

async function responseFor(raw) {
  try {
    return JSON.stringify(await execute(raw));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'LOCAL_FORGE_TOOL_FAILED';
    return JSON.stringify({ ok: false, error: message.slice(0, 350) });
  }
}

if (process.argv.includes('--session')) {
  // A single Agent turn keeps this direct adapter alive and reuses the already
  // loaded canonical tool modules across tool calls.
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    process.stdout.write((await responseFor(line)) + '\n');
  }
} else {
  process.stdout.write(await responseFor(readFileSync(0, { encoding: 'utf8' })));
}
