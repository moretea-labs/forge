import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import { configureRelease, releaseScope } from '../../../src/runtime/bots/release';
import { applyAutoStageTransition, projectStagePolicy } from '../../../src/runtime/bots/stage';
import { reconcileReleaseManagerHandoff } from '../../../src/runtime/bots/orchestration';
import { getBotRepoPolicy } from '../../../src/runtime/bots/store';
import type { BotEnforcementMode, BotProjectStage, BotReleaseSubmitPolicy } from '../../../src/runtime/bots/types';
import { result } from './result-adapter';

function optStr(input: Record<string, unknown>, key: string): string | undefined {
  return typeof input[key] === 'string' && input[key].trim() ? input[key].trim() : undefined;
}
function optNum(input: Record<string, unknown>, key: string): number | undefined {
  return typeof input[key] === 'number' && Number.isFinite(input[key]) ? input[key] : undefined;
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
    return result({
      repoId,
      supportsRelease: true,
      supportsStage: true,
      policy: getBotRepoPolicy(controllerHome, repoId),
      release: releaseScope(controllerHome, repoId),
      stagePolicy: projectStagePolicy(controllerHome, repoId),
    });
  }

  if (action === 'reconcile_stage') {
    const now = optDate(input.now);
    const transition = applyAutoStageTransition(controllerHome, repoId, now);
    const handoff = reconcileReleaseManagerHandoff(controllerHome, repoId, now);
    return result({
      repoId,
      transition,
      handoff,
      policy: getBotRepoPolicy(controllerHome, repoId),
      release: releaseScope(controllerHome, repoId),
      stagePolicy: projectStagePolicy(controllerHome, repoId),
    });
  }

  const enforcementMode = optStr(input, 'enforcement_mode') as BotEnforcementMode;
  const defaultBotId =
    input.default_bot_id === null ? null : typeof input.default_bot_id === 'string' ? input.default_bot_id : undefined;
  const policy = configureRelease(controllerHome, {
    releaseRequirementId:
      input.release_requirement_id === null ? null : optStr(input, 'release_requirement_id'),
    expectedReleaseRequirementId:
      input.expected_release_requirement_id === null ? null : optStr(input, 'expected_release_requirement_id'),
    releaseTaskIds: Array.isArray(input.release_task_ids) ? (input.release_task_ids as string[]) : undefined,
    releaseBugIds: Array.isArray(input.release_bug_ids) ? (input.release_bug_ids as string[]) : undefined,
    repoId,
    enforcementMode,
    defaultBotId,
    stage: input.stage === null ? null : (optStr(input, 'stage') as BotProjectStage | undefined),
    autoTransition:
      input.auto_transition === null ? null : typeof input.auto_transition === 'boolean' ? input.auto_transition : undefined,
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
    wipCap: input.wip_cap === null ? null : optNum(input, 'wip_cap'),
    stageDirective:
      input.stage_directive === null ? null : typeof input.stage_directive === 'string' ? input.stage_directive : undefined,
    now: optDate(input.now),
  });
  return result({
    supportsRelease: true,
    supportsStage: true,
    policy,
    release: releaseScope(controllerHome, repoId),
    stagePolicy: projectStagePolicy(controllerHome, repoId),
  });
}
