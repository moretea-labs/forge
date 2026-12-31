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
const REMOTE_WRITE_CAPABILITY_ACTION_RE =
  /(?:publish|submit|upload|deploy|release|delete|uninstall|revoke|post|reply)/i;

export function evaluateAutopilotCapabilityExecution(
  controllerHome: string,
  repoId: string,
  args: Record<string, unknown>,
): { allowed: true } | { allowed: false; capabilityId: string; action: string; effectiveMaxEffectClass: string } {
  const capId = typeof args.capability_id === 'string' ? args.capability_id.trim() : '';
  const capAction = typeof args.action === 'string' ? args.action.trim() : '';
  const capAllowed = ALLOWED_AUTOPILOT_CAPABILITY_PREFIXES.some(
    (prefix) => capId === prefix || (prefix.endsWith('.') && capId.startsWith(prefix)),
  );
  const envelope = resolveEffectiveDelegationEnvelope(getBotRepoPolicy(controllerHome, repoId));
  const requiresRemoteWrite = capId !== 'bot.control' && REMOTE_WRITE_CAPABILITY_ACTION_RE.test(capAction);
  if (!capAllowed || (requiresRemoteWrite && envelope.effectiveMaxEffectClass !== 'remote_write')) {
    return {
      allowed: false,
      capabilityId: capId,
      action: capAction,
      effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
    };
  }
  return { allowed: true };
}
