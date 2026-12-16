import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import {
  authorizeAutopilot,
  autopilotStatus,
  autopilotStatusBatch,
  pauseAutopilot,
  resumeAutopilot,
  revokeAutopilot,
  startAutopilot,
  autopilotProviderReadiness,
  autopilotProviderReadinessAsync,
} from '../../../src/runtime/autopilot';
import { callRepositoryTool } from '../../../src/runtime/control-plane/facade/repository-tool-dispatch';
import { repositoryToolDefinitions } from '../tool-mapping/repository-tools';
import { defaultAutopilotPolicy } from '../../../src/runtime/autopilot/store';
import { result } from './result-adapter';
import { selected } from './shared-adapter';

function requirementId(args: Record<string, unknown>): string {
  const value = typeof args.requirement_id === 'string' ? args.requirement_id.trim() : '';
  if (!value) throw new Error('AUTOPILOT_REQUIREMENT_ID_REQUIRED');
  return value;
}

function requirementIds(args: Record<string, unknown>): string[] {
  if (!Array.isArray(args.requirement_ids)) throw new Error('AUTOPILOT_REQUIREMENT_IDS_REQUIRED');
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of args.requirement_ids) {
    if (typeof item !== 'string') throw new Error('AUTOPILOT_REQUIREMENT_IDS_INVALID');
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 256) throw new Error('AUTOPILOT_REQUIREMENT_IDS_INVALID');
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  if (unique.length === 0 || unique.length > 100) throw new Error('AUTOPILOT_REQUIREMENT_IDS_INVALID');
  return unique;
}

function buildAutopilotStatusPayload(
  current: ReturnType<typeof autopilotStatus>,
  provider: Awaited<ReturnType<typeof autopilotProviderReadinessAsync>>,
  activeCheckoutId: string,
) {
  const policy =
    current.grant?.constraints ??
    current.run?.policy ??
    (provider.profile
      ? defaultAutopilotPolicy({
          endpoint: provider.profile.endpoint,
          protocol: provider.profile.protocol,
          model: provider.profile.model,
        })
      : undefined);
  const requiresReapproval =
    current.requiresReapproval ||
    Boolean(current.run && current.run.requirementRevision !== current.requirementRevision) ||
    Boolean(current.run && current.run.checkoutId !== activeCheckoutId) ||
    Boolean(current.run && (!current.grant || current.run.grantId !== current.grant.grantId)) ||
    Boolean(current.grant && String(current.grant.constraints?.checkoutId ?? '') !== activeCheckoutId);
  return {
    ...current,
    policy,
    requiresReapproval,
    providerReady: provider.ready,
    providerBlocker: provider.blocker,
    providerEndpoint: provider.profile?.endpoint,
    providerProtocol: provider.profile?.protocol,
    providerModel: provider.profile?.model,
    providerProfileSource: provider.profile?.source,
    authority: {
      approval: 'canonical-authorization-grant',
      execution: 'runtime-autopilot',
      semantic: 'requirement-plan',
      sourceProgress: 'github-project-issue',
    },
  };
}

export async function callAutopilotAdapter(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  const requestedOperation = typeof args.operation === 'string' ? args.operation : '';
  const routedThroughProject = name === 'rh_project' && requestedOperation.startsWith('autopilot_');
  if (name !== 'rh_autopilot' && !routedThroughProject) return undefined;
  try {
    const operation = routedThroughProject
      ? requestedOperation.slice('autopilot_'.length)
      : requestedOperation || 'status';
    const repository = selected(ctx, args);
    if (operation === 'statuses') {
      const ids = requirementIds(args);
      const batch = autopilotStatusBatch(ctx.controllerHome, repository.repoId, ids);
      const providerCache = new Map<string, Awaited<ReturnType<typeof autopilotProviderReadinessAsync>>>();
      const getProvider = async (pinnedProfile: Parameters<typeof autopilotProviderReadiness>[0]) => {
        const key = pinnedProfile
          ? `${pinnedProfile.endpoint}\0${pinnedProfile.protocol}\0${pinnedProfile.model}`
          : '';
        let cached = providerCache.get(key);
        if (!cached) {
          cached = await autopilotProviderReadinessAsync(pinnedProfile);
          providerCache.set(key, cached);
        }
        return cached;
      };
      const statuses: Record<string, ReturnType<typeof buildAutopilotStatusPayload>> = {};
      for (const id of ids) {
        const current = batch.get(id)!;
        const pinned = current.grant?.constraints ?? current.run?.policy;
        const pinnedProfile: Parameters<typeof autopilotProviderReadiness>[0] =
          pinned &&
          typeof pinned.endpoint === 'string' &&
          typeof pinned.model === 'string' &&
          (pinned.protocol === 'responses' || pinned.protocol === 'chat_completions')
            ? { endpoint: pinned.endpoint, model: pinned.model, protocol: pinned.protocol }
            : undefined;
        const provider = await getProvider(pinnedProfile);
        statuses[id] = buildAutopilotStatusPayload(current, provider, repository.activeCheckoutId);
      }
      return result({ statuses });
    }
    const reqId = requirementId(args);
    switch (operation) {
      case 'status': {
        const current = autopilotStatus(ctx.controllerHome, repository.repoId, reqId);
        const pinned = current.grant?.constraints ?? current.run?.policy;
        const pinnedProfile: Parameters<typeof autopilotProviderReadiness>[0] =
          pinned &&
          typeof pinned.endpoint === 'string' &&
          typeof pinned.model === 'string' &&
          (pinned.protocol === 'responses' || pinned.protocol === 'chat_completions')
            ? { endpoint: pinned.endpoint, model: pinned.model, protocol: pinned.protocol }
            : undefined;
        const provider = await autopilotProviderReadinessAsync(pinnedProfile);
        return result(buildAutopilotStatusPayload(current, provider, repository.activeCheckoutId));
      }
      case 'authorize': {
        const provider = autopilotProviderReadiness();
        if (!provider.profile) {
          throw new Error(
            provider.blocker === 'codex_transport_unsupported'
              ? 'AUTOPILOT_CODEX_TRANSPORT_UNSUPPORTED'
              : 'AUTOPILOT_API_PROFILE_REQUIRED',
          );
        }
        if (provider.blocker === 'managed_credential_transport_unsupported') {
          throw new Error('AUTOPILOT_MANAGED_CREDENTIAL_TRANSPORT_UNSUPPORTED');
        }
        const expectedRequirementRevision = args.expected_requirement_revision;
        if (
          typeof expectedRequirementRevision !== 'number' ||
          !Number.isSafeInteger(expectedRequirementRevision) ||
          expectedRequirementRevision < 1
        ) {
          throw new Error('AUTOPILOT_EXPECTED_REQUIREMENT_REVISION_REQUIRED');
        }
        const enrolled = authorizeAutopilot({
          controllerHome: ctx.controllerHome,
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          requirementId: reqId,
          principalId: ctx.principalId,
          confirmAuthorization: args.confirm_authorization === true,
          expectedRequirementRevision,
          expiresInMinutes: typeof args.expires_in_minutes === 'number' ? args.expires_in_minutes : undefined,
          policy: {
            endpoint: provider.profile.endpoint,
            protocol: provider.profile.protocol,
            model: typeof args.model === 'string' ? args.model : provider.profile.model,
            maxTotalTokens: typeof args.max_total_tokens === 'number' ? args.max_total_tokens : undefined,
            maxTurns: typeof args.max_turns === 'number' ? args.max_turns : undefined,
            maxToolCalls: typeof args.max_tool_calls === 'number' ? args.max_tool_calls : undefined,
            checkpointPlanIds: Array.isArray(args.checkpoint_plan_ids)
              ? args.checkpoint_plan_ids.map(String)
              : undefined,
          },
        });
        return result({
          authorization: enrolled.grant,
          policy: enrolled.policy,
          requirement: enrolled.requirement,
          checkoutId: enrolled.checkoutId,
          note: 'Authorization is bound to this exact Requirement revision. Creating or revising a Requirement does not authorize Autopilot.',
        });
      }
      case 'start':
        return result({
          run: startAutopilot({
            controllerHome: ctx.controllerHome,
            repoId: repository.repoId,
            requirementId: reqId,
            dependencies: {
              toolDefinitions: repositoryToolDefinitions,
              executeTool: (tool, args) =>
                callRepositoryTool(ctx.controllerHome, tool, args, {
                  sessionId: ctx.sessionId,
                  principalId: ctx.principalId,
                  controllerInstanceId: ctx.controllerInstanceId,
                }),
            },
          }).value,
        });
      case 'pause':
        return result({ run: pauseAutopilot(ctx.controllerHome, repository.repoId, reqId).value });
      case 'resume':
        return result({
          run: resumeAutopilot({
            controllerHome: ctx.controllerHome,
            repoId: repository.repoId,
            requirementId: reqId,
            approvedCheckpointRunId:
              typeof args.approved_checkpoint_run_id === 'string' ? args.approved_checkpoint_run_id : undefined,
            approvedCheckpointPlanId:
              typeof args.approved_checkpoint_plan_id === 'string' ? args.approved_checkpoint_plan_id : undefined,
            dependencies: {
              toolDefinitions: repositoryToolDefinitions,
              executeTool: (tool, args) =>
                callRepositoryTool(ctx.controllerHome, tool, args, {
                  sessionId: ctx.sessionId,
                  principalId: ctx.principalId,
                  controllerInstanceId: ctx.controllerInstanceId,
                }),
            },
          }).value,
        });
      case 'revoke':
        return result({
          authorization: revokeAutopilot({
            controllerHome: ctx.controllerHome,
            repoId: repository.repoId,
            requirementId: reqId,
            reason: typeof args.reason === 'string' ? args.reason : undefined,
          }),
        });
      default:
        throw new Error(`AUTOPILOT_OPERATION_UNSUPPORTED: ${operation}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(message)?.[1] ?? 'AUTOPILOT_FAILED';
    return result({ error: { code, message } }, true);
  }
}
