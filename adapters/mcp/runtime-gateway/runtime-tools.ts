import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { result } from './result-adapter';
import { callContextAdapter } from './context-adapter';
import { callPluginAdapter } from './plugin-adapter';
import { callRecoveryAdapter } from './recovery-adapter';
import { callArtifactAdapter } from './artifact-adapter';
import { callFilesystemAdapter } from './filesystem-adapter';
import { callModelAdapter } from './model-adapter';
import { callSchedulerAdapter } from './scheduler-adapter';
import { callRuntimeObservationAdapter } from './runtime-observation-adapter';
import { callExecutionControlAdapter } from './execution-control-adapter';
import { callMaintenanceAdapter } from './maintenance-adapter';
import { callStatusInboxAdapter } from './status-inbox-adapter';
import { callCoreCapabilityAdapter } from './core-capability-adapter';
import { callAutopilotAdapter } from './autopilot-adapter';
import { callCredentialAdapter } from './credential-adapter';
export { boundedPluginArtifactImageContent } from './result-adapter';
export { classifyTerminalCheckEvidence } from '../../../src/runtime/execution/process-runtime/check-result';

export {
  connectorExposedTools,
  currentCallableTools,
  runtimeToolDefinitions,
} from './runtime-tool-definitions';
import { callRhProjectAdapter, runFacadeRepair } from './rh-project-adapter';

async function callRuntimeToolUnchecked(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  try {
    const statusInbox = await callStatusInboxAdapter(ctx, name, args, { repair: runFacadeRepair });
    if (statusInbox) return statusInbox;
    const context = await callContextAdapter(ctx, name, args);
    if (context) return context;
    const coreCapability = await callCoreCapabilityAdapter(ctx, name, args);
    if (coreCapability) return coreCapability;
    const plugin = await callPluginAdapter(ctx, name, args);
    if (plugin) return plugin;
    const recovery = await callRecoveryAdapter(ctx, name, args);
    if (recovery) return recovery;
    const artifact = callArtifactAdapter(ctx, name, args);
    if (artifact) return artifact;
    const filesystem = callFilesystemAdapter(ctx, name, args);
    if (filesystem) return filesystem;
    const model = callModelAdapter(ctx, name, args);
    if (model) return model;
    const scheduler = await callSchedulerAdapter(ctx, name, args);
    if (scheduler) return scheduler;
    const runtimeObservation = await callRuntimeObservationAdapter(ctx, name, args);
    if (runtimeObservation) return runtimeObservation;
    const executionControl = await callExecutionControlAdapter(ctx, name, args);
    if (executionControl) return executionControl;
    const maintenance = await callMaintenanceAdapter(ctx, name, args);
    if (maintenance) return maintenance;
    const credential = await callCredentialAdapter(ctx, name, args);
    if (credential) return credential;
    const autopilot = await callAutopilotAdapter(ctx, name, args);
    if (autopilot) return autopilot;
    if (name === 'rh_project') return callRhProjectAdapter(ctx, args);
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorCode =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
    const structuredCode =
      errorCode && /^[A-Z][A-Z0-9_]+$/.test(errorCode)
        ? errorCode
        : message.startsWith('repository not found:')
          ? 'REPOSITORY_NOT_FOUND'
          : /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(message)?.[1];
    return result({ error: { code: structuredCode ?? 'RUNTIME_TOOL_FAILED', message } }, true);
  }
}

export async function callRuntimeTool(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  return callRuntimeToolUnchecked(ctx, name, args);
}

export { runtimeIdentitySnapshot } from './controller-authority-adapter';
export type { RuntimeIdentitySnapshot } from './controller-authority-adapter';
