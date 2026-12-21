import { createHash } from 'crypto';
import type { CallToolResult, McpToolDefinition } from '../../../packages/protocols/mcp/tool-contract';
import { buildMultiRepositoryToolDefinitions, type MultiRepositoryMcpToolContext } from '../multi-repository';
import { repositoryToolDefinitions } from '../tool-mapping/repository-tools';
import { runtimeToolDefinitions } from './runtime-tool-definitions';
import { executionToolDefinitions } from './execution-tools';
import { processToolDefinitions } from './process-tools';
import { executeGatewayRoutedOperation } from './gateway-execution-adapter';
import { attachBotGovernanceAdvisory, guardBotExecuteCommand } from './bot-control';
import { result } from './result-adapter';
import { classifyGatewayExecutionPath } from './routing-policy';
import { attachSessionPendingInboxNotice } from './session-inbox-notice';
export {
  classifyGatewayExecutionPath,
  executionTimeoutPolicyForMcpCall,
  gatewayRouteBehaviorSnapshot,
  isDirectHotReadTool,
  isGatewayIsolatedTool,
  isSelfManagedDurableTool,
  operationExecutionTimeoutMsForMcpCall,
  runsAsInteractiveSyncWrite,
  waitTimeoutMs,
  wantsWaitForResult,
} from './routing-policy';
export type { GatewayRouteBehaviorSnapshot } from './routing-policy';

function toolNotFoundResult(name: string, routingReasons?: string[]): CallToolResult {
  return result(
    {
      accepted: false,
      mode: 'reject',
      path: 'reject',
      ...(routingReasons
        ? {
            routing: {
              path: 'reject',
              reasons: routingReasons,
            },
          }
        : {}),
      rejectCode: 'TOOL_NOT_FOUND',
      error: {
        code: 'TOOL_NOT_FOUND',
        message: `${name} is not registered by this forge build.`,
        recoverable: true,
        action: 'refresh_tools_list',
      },
      recovery: {
        action: 'refresh_tools_list',
        retrySameTool: false,
        discoverCapabilitiesWith: {
          tool: 'rh_context',
          operation: 'list',
        },
        compatibilityAliasCreated: false,
      },
    },
    true,
  );
}

export function getMcpToolDefinition(ctx: MultiRepositoryMcpToolContext, name: string): McpToolDefinition | undefined {
  // Static tools already own their published schema. Do not rebuild the large
  // legacy policy-shaped inventory on every ordinary tools/call.
  return (
    runtimeToolDefinitions.find((tool) => tool.name === name) ??
    executionToolDefinitions.find((tool) => tool.name === name) ??
    processToolDefinitions.find((tool) => tool.name === name) ??
    repositoryToolDefinitions.find((tool) => tool.name === name) ??
    buildMultiRepositoryToolDefinitions(ctx).find((tool) => tool.name === name)
  );
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== 'request_id')
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  return value;
}

export function hashMcpToolArguments(args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(args)))
    .digest('hex')
    .slice(0, 20);
}

export function validateMcpToolArguments(
  name: string,
  definition: McpToolDefinition,
  args: Record<string, unknown>,
): void {
  const schema = definition.inputSchema as {
    required?: unknown;
    properties?: Record<string, unknown>;
    additionalProperties?: unknown;
  };
  const required = Array.isArray(schema.required)
    ? schema.required.filter((value): value is string => typeof value === 'string')
    : [];
  const missing = required.filter((key) => args[key] === undefined || args[key] === null || args[key] === '');
  if (missing.length > 0) {
    throw new Error(`INVALID_ARGUMENT: ${name} is missing required argument(s): ${missing.join(', ')}`);
  }
  if (schema.additionalProperties === false && schema.properties) {
    const allowed = new Set(Object.keys(schema.properties));
    const unexpected = Object.keys(args).filter((key) => !allowed.has(key));
    if (unexpected.length > 0) {
      throw new Error(`INVALID_ARGUMENT: ${name} received unsupported argument(s): ${unexpected.join(', ')}`);
    }
  }
}

const READ_ONLY_TOOLS_WITHOUT_DURABLE_CONTROLS = new Set([
  'repository_list',
  'repository_get',
  'read_repository_file',
  'result_read',
  'result_search',
  'process_get',
  'process_wait',
  'process_logs',
  'rh_context',
]);

export function injectDurableCommandFields(tool: McpToolDefinition): McpToolDefinition {
  const schema = tool.inputSchema as { type?: unknown; properties?: Record<string, unknown>; [key: string]: unknown };
  if (schema.type !== 'object' || READ_ONLY_TOOLS_WITHOUT_DURABLE_CONTROLS.has(tool.name)) return tool;
  const properties = schema.properties ?? {};
  const sharedProperties = {
    request_id: {
      type: 'string',
      description:
        'Idempotency key. Process Runtime retries return the original Process; durable-operation retries resolve the original durable execution instead of creating a duplicate.',
    },
    apply_mode: {
      type: 'string',
      enum: ['sync', 'async'],
      description: 'Interactive development tools default to sync. Set async to queue a durable Job instead.',
    },
    wait: {
      type: 'boolean',
      description: 'When true for durable operations, wait up to wait_ms for a terminal result digest.',
    },
    wait_ms: {
      type: 'number',
      description:
        'Max wait for terminal job result. Only used when wait=true; never enables waiting by itself. Default 15000, max 120000.',
    },
    admission_timeout_ms: {
      type: 'number',
      description: 'Durable admission budget before the Scheduler first observes the Job.',
    },
    queue_timeout_ms: {
      type: 'number',
      description: 'Durable queue budget after Scheduler admission and before Worker start.',
    },
    execution_timeout_ms: {
      type: 'number',
      description:
        'Operation execution budget. For Agent delegation this is the Child Run budget and is never silently reduced by the Parent Job.',
    },
    interactive_wait_ms: {
      type: 'number',
      description: 'Caller-side wait budget only. It never cancels or shortens the durable operation.',
    },
  };
  return {
    ...tool,
    inputSchema: {
      ...schema,
      properties: {
        ...sharedProperties,
        ...properties,
      },
    },
  };
}

export async function routeDurableMcpCall(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
  opts: { allowReadOnly?: boolean; forceDurable?: boolean } = {},
): Promise<CallToolResult | undefined> {
  const definition = getMcpToolDefinition(ctx, name);
  if (!definition) return toolNotFoundResult(name);

  // Classify BEFORE creating any ExecutionJob / LocalJob / Worker.
  const classification = classifyGatewayExecutionPath(name, args, { ...opts, definition });
  if (classification.path === 'reject' && classification.reasons.includes('tool_not_found')) {
    return toolNotFoundResult(name, classification.reasons);
  }
  if (classification.path === 'reject' && classification.decision) {
    return result(
      {
        accepted: false,
        mode: 'reject',
        path: 'reject',
        routing: {
          path: 'reject',
          reasons: classification.reasons,
          decision: classification.decision,
        },
        rejectCode: classification.decision.rejectCode,
        message: classification.reasons.join('; ') || 'operation rejected by Thin Harness routing',
        suggestedOperation: classification.decision.suggestedOperation,
      },
      true,
    );
  }

  // execute_command has its own durable boundary: non-destructive
  // remote writes run through the durable Process Runtime, while destructive or
  // explicitly delegated commands are refused by the repository facade itself.
  // Do not intercept that tool with the retired ExecutionJob gate here.
  if (classification.path === 'durable' && name !== 'execute_command') {
    return result({
      accepted: false,
      mode: 'external_controller_required',
      path: 'external_controller_required',
      routing: {
        path: 'external_controller_required',
        reasons: [...classification.reasons, 'external_controller_required'],
        ...(classification.decision ? { decision: classification.decision } : {}),
      },
      rejectCode: 'EXTERNAL_CONTROLLER_REQUIRED',
      message:
        'This operation needs external Controller or authorized domain capability; Forge does not create Work/Plans or prescribe a workflow to fulfill it.',
    });
  }

  const botGuard = name === 'execute_command' ? guardBotExecuteCommand(ctx, args) : undefined;
  if (botGuard?.blocked) return botGuard.blocked;

  const execution = await executeGatewayRoutedOperation(ctx, name, args, classification);
  if (execution) {
    return attachSessionPendingInboxNotice(
      ctx,
      name,
      attachBotGovernanceAdvisory(execution, botGuard?.advisoryWarnings),
    );
  }

  // Durable classifications have already returned the explicit external-controller
  // handoff above. All remaining tools are direct, fast, or self-managed and must
  // not retain a dormant ExecutionJob creation branch.
  return undefined;
}
