import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { result } from './result-adapter';
import { callContextAdapter } from './context-adapter';
import { callPluginAdapter } from './plugin-adapter';
import { callRecoveryAdapter } from './recovery-adapter';
import { callArtifactAdapter } from './artifact-adapter';
import { callFilesystemAdapter } from './filesystem-adapter';
import { callSchedulerAdapter } from './scheduler-adapter';
import { callRuntimeObservationAdapter } from './runtime-observation-adapter';
import { callExecutionControlAdapter } from './execution-control-adapter';
import { callMaintenanceAdapter } from './maintenance-adapter';
import { callStatusInboxAdapter } from './status-inbox-adapter';
import { callCoreCapabilityAdapter } from './core-capability-adapter';
import { callAutopilotAdapter } from './autopilot-adapter';
import { callCredentialAdapter } from './credential-adapter';
import { attachSessionPendingInboxNotice } from './session-inbox-notice';
export { boundedPluginArtifactImageContent } from './result-adapter';

export {
  connectorExposedTools,
  currentCallableTools,
  runtimeToolDefinitions,
} from './runtime-tool-definitions';
import { callRhProjectAdapter, runFacadeRepair } from './rh-project-adapter';

type RuntimeToolRouteHandler = (
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
) => Promise<CallToolResult | undefined> | CallToolResult | undefined;

const statusInboxRoute: RuntimeToolRouteHandler = (ctx, name, args) =>
  callStatusInboxAdapter(ctx, name, args, { repair: runFacadeRepair });

const rhProjectRoute: RuntimeToolRouteHandler = async (ctx, name, args) => {
  const autopilot = await callAutopilotAdapter(ctx, name, args);
  if (autopilot) return autopilot;
  return callRhProjectAdapter(ctx, args);
};

// Explicit O(1) route map to existing domain adapters (no second registry and no
// sequential 14-adapter waterfall). Security/admission stays in each domain owner.
const RUNTIME_TOOL_ROUTES: Readonly<Record<string, RuntimeToolRouteHandler>> = {
  // Status & Inbox
  rh_status: statusInboxRoute,
  rh_inbox: statusInboxRoute,
  // Context & Capability Discovery
  rh_context: callContextAdapter,
  capability_execute: callCoreCapabilityAdapter,
  // Plugins & Workspace Auth
  list_plugins: callPluginAdapter,
  get_plugin: callPluginAdapter,
  plugin_action_execute: callPluginAdapter,
  workspace_auth_status: callPluginAdapter,
  workspace_auth_login_prepare: callPluginAdapter,
  toolchain_plugin_summary: callPluginAdapter,
  // Recovery & Maintenance Status
  capability_recovery_probe: callRecoveryAdapter,
  capability_recovery_plan: callRecoveryAdapter,
  runtime_maintenance_status: callRecoveryAdapter,
  runtime_maintenance_apply: callRecoveryAdapter,
  capability_recovery_apply: callRecoveryAdapter,
  runtime_storage_repair_preview: callRecoveryAdapter,
  runtime_storage_repair_apply: callRecoveryAdapter,
  // Review Artifacts
  review_artifacts_prepare: callArtifactAdapter,
  review_artifacts_index: callArtifactAdapter,
  browser_review_packet: callArtifactAdapter,
  ios_review_packet: callArtifactAdapter,
  // External Filesystem Grants
  external_filesystem_targets_list: callFilesystemAdapter,
  external_filesystem_grant_preview: callFilesystemAdapter,
  external_filesystem_grant_apply: callFilesystemAdapter,
  external_filesystem_text_snapshot: callFilesystemAdapter,
  // Scheduler Dedupe
  schedule_dedupe_report: callSchedulerAdapter,
  schedule_dedupe_apply: callSchedulerAdapter,
  // Runtime Observation & Diagnostics
  local_bridge_status: callRuntimeObservationAdapter,
  get_local_job: callRuntimeObservationAdapter,
  controller_context: callRuntimeObservationAdapter,
  get_job: callRuntimeObservationAdapter,
  get_artifact: callRuntimeObservationAdapter,
  list_jobs: callRuntimeObservationAdapter,
  controller_ready: callRuntimeObservationAdapter,
  repository_runtime_snapshot: callRuntimeObservationAdapter,
  runtime_performance_diagnostics: callRuntimeObservationAdapter,
  workflow_watchdog_report: callRuntimeObservationAdapter,
  // Execution Control
  cancel_job: callExecutionControlAdapter,
  // Runtime Cleanup Maintenance
  runtime_cleanup_preview: callMaintenanceAdapter,
  runtime_cleanup_apply: callMaintenanceAdapter,
  // Credentials (rh_access returns undefined when operation is not credential_*)
  rh_credential: callCredentialAdapter,
  rh_access: callCredentialAdapter,
  // Autopilot & Project Semantics
  rh_autopilot: callAutopilotAdapter,
  rh_project: rhProjectRoute,
};

export const RUNTIME_TOOL_ROUTE_NAMES: readonly string[] = Object.freeze(Object.keys(RUNTIME_TOOL_ROUTES));

async function callRuntimeToolUnchecked(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  const route = Object.prototype.hasOwnProperty.call(RUNTIME_TOOL_ROUTES, name) ? RUNTIME_TOOL_ROUTES[name] : undefined;
  if (!route) return undefined;
  try {
    return await route(ctx, name, args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorCode =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    const structuredCode =
      errorCode && /^[A-Z][A-Z0-9_]+$/.test(errorCode) ? errorCode : /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(message)?.[1];
    return result({ error: { code: structuredCode ?? 'RUNTIME_TOOL_FAILED', message } }, true);
  }
}

export async function callRuntimeTool(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  const response = await callRuntimeToolUnchecked(ctx, name, args);
  return response ? attachSessionPendingInboxNotice(ctx, name, response) : undefined;
}

export { runtimeIdentitySnapshot } from './controller-authority-adapter';
export type { RuntimeIdentitySnapshot } from './controller-authority-adapter';
