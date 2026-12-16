import {
  RH_PROJECT_MODEL_OPERATIONS,
  type RhProjectOperation,
} from '../../../src/runtime/control-plane/facade/rh-project-operation-contract';
import { runtimeToolDefinitions } from './runtime-tool-definitions';

export const PROJECT_SEMANTICS_CAPABILITY_ID = 'controller.project_semantics' as const;
export const PROJECT_SEMANTICS_SELF_HEALING_ALIAS = 'controller.self_healing' as const;
export const PROJECT_SEMANTICS_PLAN_ALIAS = 'controller.plan_contract' as const;

const PROJECT_SEMANTICS_ALIAS_OPERATIONS = {
  [PROJECT_SEMANTICS_SELF_HEALING_ALIAS]: ['repair'],
  [PROJECT_SEMANTICS_PLAN_ALIAS]: ['plan_create', 'plan_get', 'plan_revise', 'plan_list'],
} as const satisfies Record<string, readonly RhProjectOperation[]>;

export function isProjectSemanticsCapabilityId(capabilityId: string): boolean {
  return (
    capabilityId === PROJECT_SEMANTICS_CAPABILITY_ID ||
    capabilityId === PROJECT_SEMANTICS_SELF_HEALING_ALIAS ||
    capabilityId === PROJECT_SEMANTICS_PLAN_ALIAS
  );
}

const READ_ONLY_PROJECT_OPERATIONS = new Set<RhProjectOperation>([
  'project_list',
  'project_get',
  'project_resolve',
  'project_broadcast_query',
  'delivery_identity_status',
  'requirement_list',
  'requirement_manifest',
  'requirement_get',
  'autopilot_status',
  'autopilot_statuses',
  'plan_get',
  'plan_list',
  'schedule_list',
  'schedule_get',
]);

const CAPABILITY_OWNED_ARGUMENTS = new Set(['operation', 'repo_id', 'checkout_id', 'request_id']);

type ObjectSchema = {
  type?: unknown;
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
};

function rhProjectInputSchema(): ObjectSchema {
  const definition = runtimeToolDefinitions.find((tool) => tool.name === 'rh_project');
  if (!definition) throw new Error('PROJECT_SEMANTICS_SCHEMA_UNAVAILABLE');
  return definition.inputSchema as ObjectSchema;
}

/**
 * Project semantics keep one canonical rh_project schema owner. The public
 * capability lookup projects that schema only when requested instead of
 * publishing it in every tools/list response.
 */
export function projectSemanticsCapabilityExecutionSchema(
  capabilityId: string = PROJECT_SEMANTICS_CAPABILITY_ID,
): Record<string, unknown> {
  const source = rhProjectInputSchema();
  const properties = Object.fromEntries(
    Object.entries(source.properties ?? {}).filter(([name]) => !CAPABILITY_OWNED_ARGUMENTS.has(name)),
  );
  const required = (source.required ?? []).filter((name) => !CAPABILITY_OWNED_ARGUMENTS.has(name));
  const argumentsSchema = {
    ...source,
    properties,
    ...(required.length > 0 ? { required } : { required: undefined }),
  };
  if (argumentsSchema.required === undefined) delete argumentsSchema.required;

  const operations =
    capabilityId === PROJECT_SEMANTICS_CAPABILITY_ID
      ? RH_PROJECT_MODEL_OPERATIONS
      : PROJECT_SEMANTICS_ALIAS_OPERATIONS[capabilityId as keyof typeof PROJECT_SEMANTICS_ALIAS_OPERATIONS];
  if (!operations) throw new Error(`PROJECT_SEMANTICS_CAPABILITY_UNSUPPORTED: ${capabilityId}`);
  return {
    capabilityId,
    executeWith: 'capability_execute',
    ...(capabilityId === PROJECT_SEMANTICS_CAPABILITY_ID ? {} : { redirectTo: PROJECT_SEMANTICS_CAPABILITY_ID }),
    argumentsSchema,
    actions: Object.fromEntries(
      operations.map((operation) => [
        operation,
        {
          readOnly: READ_ONLY_PROJECT_OPERATIONS.has(operation),
          risk: READ_ONLY_PROJECT_OPERATIONS.has(operation) ? 'readonly' : 'workspace_write',
        },
      ]),
    ),
  };
}

export function projectSemanticsInvocationArgs(
  capabilityId: string,
  action: string,
  outer: Record<string, unknown>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (!isProjectSemanticsCapabilityId(capabilityId)) {
    throw new Error(`PROJECT_SEMANTICS_CAPABILITY_UNSUPPORTED: ${capabilityId}`);
  }
  const operation = action.trim() as RhProjectOperation;
  if (!(RH_PROJECT_MODEL_OPERATIONS as readonly string[]).includes(operation)) {
    throw new Error(`PROJECT_SEMANTICS_ACTION_UNSUPPORTED: ${action || '<empty>'}`);
  }
  if (capabilityId !== PROJECT_SEMANTICS_CAPABILITY_ID) {
    const allowed = PROJECT_SEMANTICS_ALIAS_OPERATIONS[capabilityId as keyof typeof PROJECT_SEMANTICS_ALIAS_OPERATIONS];
    if (!(allowed as readonly string[] | undefined)?.includes(operation)) {
      throw new Error(`PROJECT_SEMANTICS_ALIAS_ACTION_UNSUPPORTED: ${capabilityId}.${operation}`);
    }
  }
  const semanticInput = Object.fromEntries(
    Object.entries(input).filter(([name]) => !CAPABILITY_OWNED_ARGUMENTS.has(name)),
  );
  return {
    ...semanticInput,
    operation,
    ...(typeof outer.request_id === 'string' && outer.request_id.trim() ? { request_id: outer.request_id.trim() } : {}),
    ...(typeof outer.repo_id === 'string' && outer.repo_id.trim() ? { repo_id: outer.repo_id.trim() } : {}),
    ...(typeof outer.checkout_id === 'string' && outer.checkout_id.trim()
      ? { checkout_id: outer.checkout_id.trim() }
      : {}),
  };
}
