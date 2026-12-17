import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { handleRequirementList } from './rh-project-requirement-list';
import { handleRequirementCreateOrPromote, handleRequirementRevise } from './rh-project-requirement-mutate';
import { handleRequirementGet, handleRequirementManifest } from './rh-project-requirement-read';
import type { RequirementOperationHandler, RequirementRepositoryScope } from './rh-project-requirement-shared';

const REQUIREMENT_OPERATION_HANDLERS: Record<string, RequirementOperationHandler> = {
  requirement_list: handleRequirementList,
  requirement_manifest: handleRequirementManifest,
  requirement_get: handleRequirementGet,
  requirement_revise: handleRequirementRevise,
  requirement_create: (ctx, repository, args) =>
    handleRequirementCreateOrPromote('requirement_create', ctx, repository, args),
  requirement_promote_candidate: (ctx, repository, args) =>
    handleRequirementCreateOrPromote('requirement_promote_candidate', ctx, repository, args),
};

export function isRhProjectRequirementOperation(operation: string): boolean {
  return Object.prototype.hasOwnProperty.call(REQUIREMENT_OPERATION_HANDLERS, operation);
}

export async function callRhProjectRequirementOperation(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  operation: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  const handler = REQUIREMENT_OPERATION_HANDLERS[operation];
  if (!handler) return undefined;
  return await handler(ctx, repository, args);
}
