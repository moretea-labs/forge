import { resolveEffectiveDelegationEnvelope } from '../bots/delegation-envelope';
import { getBotRepoPolicy } from '../bots/store';
import { getCoreCapabilityExecutionSchema } from '../control-plane/facade/capability-registry';
import { lookupFirstPartyPluginActionMeta } from '../control-plane/facade/plugin-action-metadata';

export const ALLOWED_AUTOPILOT_TOOLS = new Set([
  'read_repository_file',
  'repository_git_status',
  'repository_git_diff',
  'repository_safe_patch_apply',
  'repository_git_commit',
  'execute_command',
  'rh_context',
  'rh_status',
  'capability_execute',
  'plugin_action_execute',
]);

const INSPECTION_TOOLS = new Set([
  'read_repository_file',
  'repository_git_status',
  'repository_git_diff',
  'rh_context',
  'rh_status',
]);

export function isAutopilotInspectionTool(toolName: string): boolean {
  return INSPECTION_TOOLS.has(toolName);
}

export function buildAutopilotToolManifest(
  definitions: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> | undefined,
) {
  if (!definitions) throw new Error('AUTOPILOT_TOOL_DEFINITIONS_REQUIRED');
  const tools = definitions
    .filter((definition) => ALLOWED_AUTOPILOT_TOOLS.has(definition.name))
    .map((definition) => ({
      type: 'function',
      function: {
        name: definition.name,
        description: definition.description,
        parameters: definition.inputSchema,
      },
    }));
  tools.push({
    type: 'function',
    function: {
      name: 'forge_autopilot_decision',
      description:
        'Record the current autonomous-run decision. This never changes Requirement or Plan lifecycle state.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'summary'],
        properties: {
          action: { type: 'string', enum: ['continue', 'pause', 'complete', 'blocked'] },
          summary: { type: 'string', maxLength: 2000 },
          current_plan_id: { type: 'string' },
          next_objective: { type: 'string', maxLength: 1000 },
          evidence_refs: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
        },
      },
    },
  });
  return tools;
}

const ALLOWED_AUTOPILOT_CAPABILITY_PREFIXES = [
  'bot.control',
  'repository.direct_edit',
  'workflow.',
  'browser.',
  'ios.',
];
const AUTOPILOT_EXTENSION_READ_ACTIONS = new Set([
  'catalog',
  'service_groups',
  'extension_status',
  'list_mcp_servers',
  'probe_mcp_server',
  'list_mcp_tools',
  'query_plugin',
  'query_subsystem',
  'query_bot_tool',
]);
const AUTOPILOT_BOT_CONTROL_READ_ACTIONS = new Set([
  'list',
  'get',
  'list_runs',
  'list_workflow_memories',
  'get_run',
  'project_bots',
  'get_repo_policy',
  'get_delegation_envelope',
  'orchestration_snapshot',
  'list_playbooks',
  'conductor_history',
  'growth_rank_history',
  'growth_competitor_keywords',
]);
const AUTOPILOT_BOT_CONTROL_SCOPED_ACTIONS = new Set([
  'session_open',
  'session_directive',
  'session_checkpoint',
  'session_steer',
  'session_shift',
  'session_complete',
  'session_handoff',
  'conductor_decide',
  'conductor_outcome',
  'reconcile_stage',
  'growth_keywords_upsert',
  'growth_ranks_record',
]);
const AUTOPILOT_EXTENSION_WRITE_ACTIONS = new Set([
  'call_mcp_tool',
  'invoke_plugin',
  'invoke_subsystem',
  'invoke_bot_tool',
]);

const EFFECT_CLASS_RANK = {
  readonly: 0,
  workspace_write: 1,
  remote_write: 2,
  destructive: 3,
} as const;

type ActionRiskClass = keyof typeof EFFECT_CLASS_RANK;

function resolveCoreCapabilityActionRisk(capId: string, capAction: string): ActionRiskClass | undefined {
  const schema = getCoreCapabilityExecutionSchema(capId);
  if (!schema || typeof schema !== 'object') return undefined;
  const actionsRecord =
    'actions' in schema && schema.actions && typeof schema.actions === 'object'
      ? (schema.actions as Record<string, unknown>)
      : (schema as Record<string, unknown>);
  const rawMeta = actionsRecord[capAction];
  if (!rawMeta || typeof rawMeta !== 'object') return undefined;
  const meta = rawMeta as { readOnly?: boolean; risk?: string };
  if (meta.readOnly === true || meta.risk === 'readonly') return 'readonly';
  if (meta.risk === 'workspace_write') return 'workspace_write';
  if (meta.risk === 'destructive') return 'destructive';
  if (meta.risk === 'remote_write') return 'remote_write';
  return 'remote_write';
}

export function evaluateAutopilotCapabilityExecution(
  controllerHome: string,
  repoId: string,
  args: Record<string, unknown>,
): { allowed: true } | { allowed: false; capabilityId: string; action: string; effectiveMaxEffectClass: string } {
  const capId = typeof args.capability_id === 'string' ? args.capability_id.trim() : '';
  const capAction = typeof args.action === 'string' ? args.action.trim() : '';
  const envelope = resolveEffectiveDelegationEnvelope(getBotRepoPolicy(controllerHome, repoId));

  if (capId === 'controller.extensions') {
    if (AUTOPILOT_EXTENSION_READ_ACTIONS.has(capAction)) {
      return { allowed: true };
    }
    if (
      AUTOPILOT_EXTENSION_WRITE_ACTIONS.has(capAction) &&
      !envelope.expired &&
      envelope.effectiveMaxEffectClass === 'remote_write'
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      capabilityId: capId,
      action: capAction,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
    };
  }

  const capAllowed = ALLOWED_AUTOPILOT_CAPABILITY_PREFIXES.some(
    (prefix) => capId === prefix || (prefix.endsWith('.') && capId.startsWith(prefix)),
  );
  if (!capAllowed) {
    return {
      allowed: false,
      capabilityId: capId,
      action: capAction,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
    };
  }

  if (capId === 'bot.control') {
    if (AUTOPILOT_BOT_CONTROL_READ_ACTIONS.has(capAction)) {
      return { allowed: true };
    }
    if (
      AUTOPILOT_BOT_CONTROL_SCOPED_ACTIONS.has(capAction) &&
      !envelope.expired &&
      (EFFECT_CLASS_RANK[envelope.effectiveMaxEffectClass] ?? 0) >= EFFECT_CLASS_RANK.workspace_write
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      capabilityId: capId,
      action: capAction,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
    };
  }

  const declaredRisk = resolveCoreCapabilityActionRisk(capId, capAction);
  if (declaredRisk === 'destructive') {
    return {
      allowed: false,
      capabilityId: capId,
      action: capAction,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
    };
  }
  const requiredRisk: ActionRiskClass = declaredRisk ?? 'remote_write';
  if (requiredRisk === 'readonly') {
    return { allowed: true };
  }
  if (envelope.expired) {
    return {
      allowed: false,
      capabilityId: capId,
      action: capAction,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
    };
  }
  const ceilingRank = EFFECT_CLASS_RANK[envelope.effectiveMaxEffectClass] ?? 0;
  if (EFFECT_CLASS_RANK[requiredRisk] > ceilingRank) {
    return {
      allowed: false,
      capabilityId: capId,
      action: capAction,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
    };
  }
  return { allowed: true };
}

export function evaluateAutopilotPluginActionExecution(
  controllerHome: string,
  repoId: string,
  args: Record<string, unknown>,
):
  | { allowed: true; pluginId: string; actionId: string; readOnly: boolean }
  | { allowed: false; pluginId: string; actionId: string; effectiveMaxEffectClass: string; reason: string } {
  const pluginId =
    typeof args.plugin_id === 'string'
      ? args.plugin_id.trim()
      : typeof args.pluginId === 'string'
        ? args.pluginId.trim()
        : '';
  const actionId =
    typeof args.action === 'string'
      ? args.action.trim()
      : typeof args.action_id === 'string'
        ? args.action_id.trim()
        : '';
  const envelope = resolveEffectiveDelegationEnvelope(getBotRepoPolicy(controllerHome, repoId));

  if (!pluginId || !actionId) {
    return {
      allowed: false,
      pluginId,
      actionId,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
      reason: 'plugin_id_and_action_required',
    };
  }
  if (pluginId === 'plugin_management') {
    return {
      allowed: false,
      pluginId,
      actionId,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
      reason: 'plugin_management_disallowed_in_autopilot',
    };
  }

  const lookup = lookupFirstPartyPluginActionMeta(pluginId, actionId);
  if (lookup.foundPlugin) {
    const manifestAction = lookup.meta;
    if (!manifestAction) {
      return {
        allowed: false,
        pluginId,
        actionId,
        effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
        reason: 'undeclared_plugin_action_disallowed_in_autopilot',
      };
    }
    if (manifestAction.risk === 'destructive') {
      return {
        allowed: false,
        pluginId,
        actionId,
        effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
        reason: 'destructive_action_disallowed_in_autopilot',
      };
    }
    const readOnly = manifestAction.readOnly === true || manifestAction.risk === 'readonly';
    if (readOnly) {
      return { allowed: true, pluginId, actionId, readOnly: true };
    }
    if (envelope.expired) {
      return {
        allowed: false,
        pluginId,
        actionId,
        effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
        reason: 'delegation_envelope_expired',
      };
    }
    const requiredRisk: ActionRiskClass =
      manifestAction.risk === 'workspace_write' ? 'workspace_write' : 'remote_write';
    const ceilingRank = EFFECT_CLASS_RANK[envelope.effectiveMaxEffectClass] ?? 0;
    if (EFFECT_CLASS_RANK[requiredRisk] > ceilingRank) {
      return {
        allowed: false,
        pluginId,
        actionId,
        effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
        reason:
          requiredRisk === 'workspace_write'
            ? 'local_driver_write_exceeds_readonly_envelope'
            : 'remote_plugin_write_requires_remote_write_envelope',
      };
    }
    return { allowed: true, pluginId, actionId, readOnly: false };
  }

  // External or custom plugins outside the built-in manifest registry fail closed to remote_write.
  if (envelope.expired) {
    return {
      allowed: false,
      pluginId,
      actionId,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
      reason: 'delegation_envelope_expired',
    };
  }
  if (envelope.effectiveMaxEffectClass !== 'remote_write') {
    return {
      allowed: false,
      pluginId,
      actionId,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
      reason: 'remote_plugin_write_requires_remote_write_envelope',
    };
  }
  return { allowed: true, pluginId, actionId, readOnly: false };
}
