import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import { readForgeInstanceIdentity } from '../../../packages/kernel/identity/api/index';
import { buildFacadeResult } from '../../../src/runtime/control-plane/facade';
import {
  listRequirementsForProject,
  listRequirementsForRepository,
} from '../../../src/runtime/control-plane/facade/requirement-authority';
import { readRequirement } from '../../../src/runtime/control-plane/persistence/requirement-store';
import { resolveProjectForRepositoryPlacement } from '../../../src/runtime/control-plane/workspace/workspace-store';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { result } from './result-adapter';

export type RequirementRepositoryScope = { repoId: string; activeCheckoutId?: string } | undefined;

export type RequirementOperationHandler = (
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  args: Record<string, unknown>,
) => Promise<CallToolResult> | CallToolResult;

export function acceptanceCriteriaWarnings(requirement: {
  status?: string;
  acceptanceCriteria?: readonly string[];
}): string[] {
  if (
    (requirement.status === 'active' ||
      requirement.status === 'implemented' ||
      requirement.status === 'waiting_for_user') &&
    (!requirement.acceptanceCriteria || requirement.acceptanceCriteria.length === 0)
  ) {
    return [
      'REQUIREMENT_ACCEPTANCE_CRITERIA_MISSING: define at least one verifiable acceptance criterion (with verification method) before advancing work or marking done.',
    ];
  }
  return [];
}

export function projectIdForRepository(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
): string | undefined {
  if (!repository) return undefined;
  const instance = readForgeInstanceIdentity(ctx.controllerHome);
  if (!instance) return undefined;
  return resolveProjectForRepositoryPlacement({
    controllerHome: ctx.controllerHome,
    forgeInstanceId: instance.instanceId,
    repositoryId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
  })?.projectId;
}

/** Project board reads and edits must use the same task membership as Project detail. */
export function requirementInSelectedScope(
  ctx: MultiRepositoryMcpToolContext,
  repository: { repoId: string } | undefined,
  requirementId: string,
  requestedProjectId: string,
) {
  if (!requirementId) return undefined;
  const record = repository?.repoId
    ? listRequirementsForRepository({ controllerHome: ctx.controllerHome }, repository.repoId, 1000).find(
        (candidate) => candidate.value.requirementId === requirementId,
      )
    : readRequirement({ controllerHome: ctx.controllerHome }, requirementId);
  if (!record || !requestedProjectId) return record;
  return listRequirementsForProject({ controllerHome: ctx.controllerHome }, requestedProjectId, 1000).some(
    (candidate) => candidate.value.requirementId === requirementId,
  )
    ? record
    : undefined;
}

export function blockedFacadeResult(summary: string, data: Record<string, unknown>): CallToolResult {
  return result(
    buildFacadeResult({
      status: 'blocked',
      summary,
      data,
    }) as unknown as Record<string, unknown>,
    true,
  );
}

export function projectScopeConflictResult(input: {
  requestedProjectId: string;
  repositoryId: string;
  selectedProjectId: string | undefined;
  requirementId?: string;
}): CallToolResult {
  return blockedFacadeResult(`REQUIREMENT_PROJECT_SCOPE_CONFLICT:${input.requestedProjectId}`, {
    ...(input.requirementId !== undefined ? { requirementId: input.requirementId } : {}),
    requestedProjectId: input.requestedProjectId,
    repositoryId: input.repositoryId,
    selectedProjectId: input.selectedProjectId,
  });
}

export function requirementNotFoundResult(
  requirementId: string,
  repository: { repoId: string } | undefined,
  requestedProjectId: string,
): CallToolResult {
  return result(
    buildFacadeResult({
      status: 'not_found',
      summary: `Requirement ${requirementId || '(missing)'} not found in the selected ${requestedProjectId ? 'Project' : repository ? 'repository' : 'scope'}.`,
      data: {
        requirementId,
        ...(requestedProjectId ? { projectId: requestedProjectId } : {}),
        ...(repository?.repoId ? { repoId: repository.repoId } : {}),
      },
    }) as unknown as Record<string, unknown>,
    true,
  );
}
