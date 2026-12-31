import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import { configureRelease, releaseScope } from '../../../src/runtime/bots/release';
import {
  applyAutoStageTransition,
  projectStagePolicy,
  retireIdleUnboundRuns,
  retireStaleRunsForStagePolicy,
} from '../../../src/runtime/bots/stage';
import { buildOrchestrationSnapshot } from '../../../src/runtime/bots/orchestration-snapshot';
import { resolveEffectiveDelegationEnvelope } from '../../../src/runtime/bots/delegation-envelope';
import { reconcileReleaseManagerHandoff } from '../../../src/runtime/bots/orchestration';
import { getBotRepoPolicy } from '../../../src/runtime/bots/store';
import type {
  BotEnforcementMode,
  BotProjectStage,
  BotReleaseFacts,
  BotReleaseSubmitPolicy,
} from '../../../src/runtime/bots/types';
import { result } from './result-adapter';

function optStr(input: Record<string, unknown>, key: string): string | undefined {
  return typeof input[key] === 'string' && input[key].trim() ? input[key].trim() : undefined;
}
function optDate(raw: unknown): Date | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : undefined;
}

export function executeBotRepoPolicyAction(
  controllerHome: string,
  action: 'get_repo_policy' | 'set_repo_policy' | 'reconcile_stage',
  input: Record<string, unknown>,
  repoId: string,
): CallToolResult {
  if (action === 'get_repo_policy') {
    const policy = getBotRepoPolicy(controllerHome, repoId);
    return result({
      repoId,
      supportsRelease: true,
      supportsStage: true,
      supportsConductor: true,
      policy,
      delegationEnvelope: resolveEffectiveDelegationEnvelope(policy),
      release: releaseScope(controllerHome, repoId),
      stagePolicy: projectStagePolicy(controllerHome, repoId),
      orchestrationSnapshot: buildOrchestrationSnapshot(controllerHome, repoId),
    });
  }

  if (action === 'reconcile_stage') {
    const now = optDate(input.now);
    const transition = applyAutoStageTransition(controllerHome, repoId, now);
    const handoff = reconcileReleaseManagerHandoff(controllerHome, repoId, now);
    const currentPolicy = getBotRepoPolicy(controllerHome, repoId);
    const stageClosedRunIds = transition.transitioned
      ? (transition.closedRunIds ?? [])
      : currentPolicy?.defaultBotId
        ? retireStaleRunsForStagePolicy(
            controllerHome,
            repoId,
            currentPolicy.defaultBotId,
            `阶段对账（${currentPolicy.stage ?? 'current'} -> ${currentPolicy.defaultBotId}）：自动收口与当前默认执行 Bot 不一致的过期活跃会话，避免继续空转。`,
            { now },
          )
        : [];
    const idleClosedRunIds = retireIdleUnboundRuns(controllerHome, repoId, { now });
    const closedRunIds = Array.from(new Set([...stageClosedRunIds, ...idleClosedRunIds]));
    return result({
      repoId,
      transition,
      handoff,
      closedRunIds,
      policy: currentPolicy,
      release: releaseScope(controllerHome, repoId),
      stagePolicy: projectStagePolicy(controllerHome, repoId),
      orchestrationSnapshot: buildOrchestrationSnapshot(controllerHome, repoId, { now }),
    });
  }

  const enforcementMode = optStr(input, 'enforcement_mode') as BotEnforcementMode;
  const defaultBotId =
    input.default_bot_id === null ? null : typeof input.default_bot_id === 'string' ? input.default_bot_id : undefined;
  const now = optDate(input.now);
  const previousPolicy = getBotRepoPolicy(controllerHome, repoId);
  const policy = configureRelease(controllerHome, {
    releaseRequirementId: input.release_requirement_id === null ? null : optStr(input, 'release_requirement_id'),
    expectedReleaseRequirementId:
      input.expected_release_requirement_id === null ? null : optStr(input, 'expected_release_requirement_id'),
    releaseTaskIds: Array.isArray(input.release_task_ids) ? (input.release_task_ids as string[]) : undefined,
    releaseBugIds: Array.isArray(input.release_bug_ids) ? (input.release_bug_ids as string[]) : undefined,
    repoId,
    enforcementMode,
    defaultBotId,
    stage: input.stage === null ? null : (optStr(input, 'stage') as BotProjectStage | undefined),
    autoTransition:
      input.auto_transition === null
        ? null
        : typeof input.auto_transition === 'boolean'
          ? input.auto_transition
          : undefined,
    releaseSubmitPolicy:
      input.release_submit_policy === null
        ? null
        : (optStr(input, 'release_submit_policy') as BotReleaseSubmitPolicy | undefined),
    focusScopes:
      input.focus_scopes === null
        ? null
        : Array.isArray(input.focus_scopes)
          ? (input.focus_scopes as string[])
          : undefined,
    wipCap: input.wip_cap === null ? null : (input.wip_cap as number | undefined),
    discoveryBacklogCap:
      input.discovery_backlog_cap === null ? null : (input.discovery_backlog_cap as number | undefined),
    journeyCoverage:
      input.journey_coverage === null
        ? null
        : Array.isArray(input.journey_coverage)
          ? (input.journey_coverage as Array<
              string | { journey: string; label?: string; lastAuditedAt?: string; lastDeliveredVersion?: string }
            >)
          : undefined,
    stageDirective:
      input.stage_directive === null
        ? null
        : typeof input.stage_directive === 'string'
          ? input.stage_directive
          : undefined,
    releaseFacts:
      input.release_facts === null
        ? null
        : input.release_facts && typeof input.release_facts === 'object' && !Array.isArray(input.release_facts)
          ? (input.release_facts as BotReleaseFacts)
          : undefined,
    delegationEnvelope:
      input.delegation_envelope === null
        ? null
        : input.delegation_envelope &&
            typeof input.delegation_envelope === 'object' &&
            !Array.isArray(input.delegation_envelope)
          ? (input.delegation_envelope as Record<string, unknown>)
          : undefined,
    now,
  });
  const stageOrBotChanged =
    previousPolicy?.stage !== policy.stage || previousPolicy?.defaultBotId !== policy.defaultBotId;
  const closedRunIds = stageOrBotChanged
    ? retireStaleRunsForStagePolicy(
        controllerHome,
        repoId,
        policy.defaultBotId,
        `策略切换（${previousPolicy?.stage ?? 'unset'} -> ${policy.stage ?? 'model_owned_auto'}，默认 Bot：${policy.defaultBotId ?? 'model_owned'}）：自动收口旧阶段活跃会话，避免继续空转。`,
        {
          now,
          previousReleaseReqId: previousPolicy?.releaseRequirementId ?? null,
          leavingRelease: previousPolicy?.stage === 'maintenance' || previousPolicy?.stage === 'release_converge',
        },
      )
    : [];
  return result({
    supportsRelease: true,
    supportsStage: true,
    supportsConductor: true,
    closedRunIds,
    policy,
    delegationEnvelope: resolveEffectiveDelegationEnvelope(policy, now),
    release: releaseScope(controllerHome, repoId),
    stagePolicy: projectStagePolicy(controllerHome, repoId),
    orchestrationSnapshot: buildOrchestrationSnapshot(controllerHome, repoId, { now }),
  });
}
