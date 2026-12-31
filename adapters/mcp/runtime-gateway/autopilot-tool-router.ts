import type { AutopilotToolDefinition } from '../../../src/runtime/autopilot/runner';
import { callRepositoryTool } from '../../../src/runtime/control-plane/facade/repository-tool-dispatch';
import { createMcpToolContext, type MultiRepositoryMcpToolContext } from '../multi-repository';
import { repositoryToolDefinitions } from '../tool-mapping/repository-tools';
import { callContextAdapter } from './context-adapter';
import { callCoreCapabilityAdapter } from './core-capability-adapter';
import { callPluginAdapter } from './plugin-adapter';
import { runFacadeRepair } from './rh-project-adapter';
import { runtimeToolDefinitions } from './runtime-tool-definitions';
import { callStatusInboxAdapter } from './status-inbox-adapter';
import {
  registerDefaultAutopilotDependenciesFactory,
  type AutopilotCallerContext,
} from '../../../src/runtime/autopilot/service';

const RUNTIME_AUTOPILOT_TOOL_NAMES = new Set(['rh_context', 'rh_status', 'capability_execute', 'plugin_action_execute']);

/**
 * Reuse canonical repository and runtime tool definitions so Autopilot never
 * drifts from the live MCP tool schema.
 */
export function buildAutopilotToolDefinitions(): AutopilotToolDefinition[] {
  const seen = new Set<string>();
  const definitions: AutopilotToolDefinition[] = [];
  for (const def of repositoryToolDefinitions) {
    if (seen.has(def.name)) continue;
    seen.add(def.name);
    definitions.push({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema as unknown as Record<string, unknown>,
    });
  }
  for (const def of runtimeToolDefinitions) {
    if (!RUNTIME_AUTOPILOT_TOOL_NAMES.has(def.name) || seen.has(def.name)) continue;
    seen.add(def.name);
    definitions.push({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema as unknown as Record<string, unknown>,
    });
  }
  return definitions;
}

export function createAutopilotToolExecutor(
  ctx: MultiRepositoryMcpToolContext,
): (name: string, args: Record<string, unknown>) => Promise<unknown> {
  return async (name, args) => {
    if (name === 'rh_context') {
      const response = await callContextAdapter(ctx, name, args);
      if (!response) throw new Error('AUTOPILOT_CONTEXT_ADAPTER_UNAVAILABLE');
      return response;
    }
    if (name === 'rh_status') {
      const response = await callStatusInboxAdapter(ctx, name, args, { repair: runFacadeRepair });
      if (!response) throw new Error('AUTOPILOT_STATUS_ADAPTER_UNAVAILABLE');
      return response;
    }
    if (name === 'capability_execute') {
      const response = await callCoreCapabilityAdapter(ctx, name, args);
      if (!response) throw new Error('AUTOPILOT_CAPABILITY_ADAPTER_UNAVAILABLE');
      return response;
    }
    if (name === 'plugin_action_execute') {
      const response = await callPluginAdapter(ctx, name, args);
      if (!response) throw new Error('AUTOPILOT_PLUGIN_ADAPTER_UNAVAILABLE');
      return response;
    }
    return callRepositoryTool(ctx.controllerHome, name, args, {
      sessionId: ctx.sessionId,
      principalId: ctx.principalId,
      controllerInstanceId: ctx.controllerInstanceId,
    });
  };
}

export function buildDefaultAutopilotDependencies(input: {
  controllerHome: string;
  repoId: string;
  requirementId: string;
  callerContext?: AutopilotCallerContext;
}): {
  toolDefinitions: AutopilotToolDefinition[];
  executeTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
} {
  const ctx = createMcpToolContext({
    controllerHome: input.controllerHome,
    profile: 'controller',
    principalId: input.callerContext?.principalId ?? 'forge-autopilot-scheduler',
    sessionId: input.callerContext?.sessionId ?? `autopilot:${input.repoId}:${input.requirementId}`,
    controllerInstanceId: input.callerContext?.controllerInstanceId,
  });
  return {
    toolDefinitions: buildAutopilotToolDefinitions(),
    executeTool: createAutopilotToolExecutor(ctx),
  };
}

export function registerDefaultAutopilotToolRouter(): void {
  registerDefaultAutopilotDependenciesFactory(buildDefaultAutopilotDependencies);
}
