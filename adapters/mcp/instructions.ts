import type { ToolProfileName } from '../../src/runtime/control-plane/tool-policy';

export const MCP_CONTROLLER_INSTRUCTIONS_MAX_CHARS = 1850;

export function mcpServerInstructions(profile: ToolProfileName, runtimePlatform: string = process.platform): string {
  const runtimeIdentity =
    runtimePlatform === 'darwin'
      ? 'Runtime identity: Forge MCP Mac Primary (macOS). Default Forge interface for dev/repo operations; never select, invoke, or silently fall back to Forge WSL/Linux. Repository IDs are local to this exact Forge instance: always pass repo_id from repository_list on this endpoint and never reuse WSL repo_id/checkout_id.'
      : runtimePlatform === 'linux'
        ? 'Runtime identity: Linux endpoint, not Forge MCP Mac Primary. Do not claim Mac filesystem access. Use only when the user explicitly authorizes Forge WSL/Linux. Repository IDs are local to this exact Forge instance; never reuse identifiers from Mac.'
        : 'Runtime identity: not Forge MCP Mac Primary. Do not claim Mac filesystem access or route Mac-primary tasks here. Repository IDs are local to this exact Forge instance and must not be reused across runtimes.';
  const common = [
    runtimeIdentity,
    'Plugins & Forge Computer: typed plugins are available via rh_context(operation="list") and plugin_action_execute—including Forge Computer (plugin_id="computer") for macOS desktop apps, Chrome/Vivaldi tabs, screenshots, and UI automation, plus ios, github, app_store_connect, gmail, google_calendar, google_tasks, and plugin_management. Proactively invoke matching plugins instead of asking the user to act manually or using shell workarounds. A discovery-only "unprobed" plugin readiness state means health is verified on demand, not that it is broken.',
    'Authority & safety: Forge-native Requirements (controller.project_semantics) are the default requirement authority; never use GitHub Issues/Projects as a requirement ledger unless explicitly requested. Follow repo AGENTS.md/DESIGN.md/branch policy; never expose secrets or denied files.',
  ];
  if (profile === 'controller') {
    return [
      ...common,
      'Core tools: read_repository_file for files, execute_command for search/shell, capability_execute(repository.direct_edit) for CAS-safe edits, run_check for checks, and rh_context for schemas/recall. Use the shortest valid path; do not mandatorily preflight rh_status, plan_list, or context lists. Track durable requirements in Forge Requirements (never per-edit gates); Plan is optional. Long commands return Process handles: continue independent work, attach via process_wait only at a real dependency boundary (transport-bounded, never periodic polling), never re-execute merely because observation is incomplete, and never claim completion without terminal evidence.',
    ].join(' ');
  }
  if (profile === 'executor') {
    return [
      ...common,
      'Act as a scoped executor/reviewer for existing workflow artifacts and checks. Do not broaden the task contract.',
    ].join(' ');
  }
  return [
    ...common,
    'Act as planner/reviewer using Forge-native Requirements and source files as authority; do not edit application source through the planner profile.',
  ].join(' ');
}

export const MCP_SERVER_INSTRUCTIONS = mcpServerInstructions('controller');
