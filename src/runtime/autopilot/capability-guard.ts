import { resolveEffectiveDelegationEnvelope } from '../bots/delegation-envelope';
import { getBotRepoPolicy } from '../bots/store';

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
const AUTOPILOT_EXTENSION_WRITE_ACTIONS = new Set([
  'call_mcp_tool',
  'invoke_plugin',
  'invoke_subsystem',
  'invoke_bot_tool',
]);
const REMOTE_WRITE_CAPABILITY_ACTION_RE =
  /(?:publish|submit|upload|deploy|release|delete|uninstall|revoke|post|reply)/i;
const LOCAL_DRIVER_PLUGINS = new Set(['computer', 'browser', 'ios', 'local_system']);
const READONLY_PLUGIN_ACTION_RE =
  /^(?:list|get|read|search|inspect|status|check|probe|describe|find|query|view|fetch|snapshot|screenshot|diff|overview|catalog|summary|health)/i;
const DESTRUCTIVE_PLUGIN_ACTION_RE =
  /(?:delete|remove|uninstall|revoke|destroy|drop|purge|wipe|reset|cancel_subscription)/i;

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
  const requiresRemoteWrite = capId !== 'bot.control' && REMOTE_WRITE_CAPABILITY_ACTION_RE.test(capAction);
  if (!capAllowed || (requiresRemoteWrite && (envelope.expired || envelope.effectiveMaxEffectClass !== 'remote_write'))) {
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
  if (DESTRUCTIVE_PLUGIN_ACTION_RE.test(actionId)) {
    return {
      allowed: false,
      pluginId,
      actionId,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
      reason: 'destructive_action_disallowed_in_autopilot',
    };
  }

  const readOnly = READONLY_PLUGIN_ACTION_RE.test(actionId);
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
  if (LOCAL_DRIVER_PLUGINS.has(pluginId)) {
    if (envelope.effectiveMaxEffectClass === 'readonly') {
      return {
        allowed: false,
        pluginId,
        actionId,
        effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
        reason: 'local_driver_write_exceeds_readonly_envelope',
      };
    }
    return { allowed: true, pluginId, actionId, readOnly: false };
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
