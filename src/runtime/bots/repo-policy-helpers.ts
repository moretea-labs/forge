import type { BotEnforcementMode, BotProjectStage, BotReleaseSubmitPolicy, BotRepoPolicy } from './types';

export const PROJECT_STAGES = new Set<BotProjectStage>(['build', 'harden', 'release_converge', 'discovery', 'beta_hardening', 'maintenance']);
export const RELEASE_SUBMIT_POLICIES = new Set<BotReleaseSubmitPolicy>([
  'manual_only',
  'auto_testflight',
  'auto_submit_patch',
]);

export function normalizeFocusScopes(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, 128);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 32) break;
  }
  return out.length > 0 ? out : undefined;
}

export function buildRepoPolicyView(repoId: string, policy: BotRepoPolicy, updatedAt: string): BotRepoPolicy {
  const focusScopes = normalizeFocusScopes(policy.focusScopes);
  const stageDirective = typeof policy.stageDirective === 'string' ? policy.stageDirective.trim().slice(0, 500) : '';
  const wipCap =
    typeof policy.wipCap === 'number' && Number.isInteger(policy.wipCap) && policy.wipCap >= 1 && policy.wipCap <= 50
      ? policy.wipCap
      : undefined;
  return {
    repoId,
    enforcementMode: policy.enforcementMode,
    ...(policy.stage && PROJECT_STAGES.has(policy.stage) ? { stage: policy.stage } : {}),
    ...(policy.autoTransition === true ? { autoTransition: true } : {}),
    ...(policy.releaseSubmitPolicy && RELEASE_SUBMIT_POLICIES.has(policy.releaseSubmitPolicy)
      ? { releaseSubmitPolicy: policy.releaseSubmitPolicy }
      : {}),
    ...(focusScopes ? { focusScopes } : {}),
    ...(wipCap !== undefined ? { wipCap } : {}),
    ...(stageDirective ? { stageDirective } : {}),
    ...(policy.releaseRequirementId
      ? {
          releaseRequirementId: policy.releaseRequirementId,
          releaseBugIds: policy.releaseBugIds ?? [],
          releaseTaskIds: policy.releaseTaskIds ?? [],
        }
      : {}),
    ...(policy.defaultBotId?.trim() ? { defaultBotId: policy.defaultBotId.trim() } : {}),
    updatedAt: policy.updatedAt ?? updatedAt,
  };
}

export interface MergeRepoPolicyInput {
  repoId: string;
  enforcementMode: BotEnforcementMode;
  defaultBotId?: string;
  stage?: BotProjectStage | null;
  autoTransition?: boolean | null;
  releaseSubmitPolicy?: BotReleaseSubmitPolicy | null;
  focusScopes?: string[] | null;
  wipCap?: number | null;
  stageDirective?: string | null;
  releaseRequirementId?: string;
  releaseBugIds: string[];
  releaseTaskIds: string[];
  nowIso: string;
}

export function mergeRepoPolicyFields(existing: BotRepoPolicy | undefined, input: MergeRepoPolicyInput): BotRepoPolicy {
  let nextStage: BotProjectStage | undefined =
    existing?.stage && PROJECT_STAGES.has(existing.stage) ? existing.stage : undefined;
  if (input.stage === null) nextStage = undefined;
  else if (input.stage !== undefined) {
    if (!PROJECT_STAGES.has(input.stage)) throw new Error(`BOT_REPO_POLICY_STAGE_INVALID: ${String(input.stage)}`);
    nextStage = input.stage;
  }

  let nextAutoTransition: boolean | undefined = existing?.autoTransition === true ? true : undefined;
  if (input.autoTransition === null || input.autoTransition === false) nextAutoTransition = undefined;
  else if (input.autoTransition === true) nextAutoTransition = true;

  let nextReleaseSubmitPolicy: BotReleaseSubmitPolicy | undefined =
    existing?.releaseSubmitPolicy && RELEASE_SUBMIT_POLICIES.has(existing.releaseSubmitPolicy)
      ? existing.releaseSubmitPolicy
      : undefined;
  if (input.releaseSubmitPolicy === null) nextReleaseSubmitPolicy = undefined;
  else if (input.releaseSubmitPolicy !== undefined) {
    if (!RELEASE_SUBMIT_POLICIES.has(input.releaseSubmitPolicy)) {
      throw new Error(`BOT_REPO_POLICY_RELEASE_SUBMIT_POLICY_INVALID: ${String(input.releaseSubmitPolicy)}`);
    }
    nextReleaseSubmitPolicy = input.releaseSubmitPolicy;
  }

  let nextFocusScopes: string[] | undefined = normalizeFocusScopes(existing?.focusScopes);
  if (input.focusScopes === null) nextFocusScopes = undefined;
  else if (input.focusScopes !== undefined) nextFocusScopes = normalizeFocusScopes(input.focusScopes);

  let nextWipCap: number | undefined =
    typeof existing?.wipCap === 'number' &&
    Number.isInteger(existing.wipCap) &&
    existing.wipCap >= 1 &&
    existing.wipCap <= 50
      ? existing.wipCap
      : undefined;
  if (input.wipCap === null) nextWipCap = undefined;
  else if (input.wipCap !== undefined) {
    if (!Number.isInteger(input.wipCap) || input.wipCap < 1 || input.wipCap > 50) {
      throw new Error(`BOT_REPO_POLICY_WIP_CAP_INVALID: ${String(input.wipCap)}`);
    }
    nextWipCap = input.wipCap;
  }

  let nextStageDirective: string | undefined = existing?.stageDirective?.trim() || undefined;
  if (input.stageDirective === null || input.stageDirective === '') nextStageDirective = undefined;
  else if (typeof input.stageDirective === 'string') {
    nextStageDirective = input.stageDirective.trim().slice(0, 500) || undefined;
  }

  return {
    repoId: input.repoId,
    enforcementMode: input.enforcementMode,
    ...(nextStage ? { stage: nextStage } : {}),
    ...(nextAutoTransition ? { autoTransition: true } : {}),
    ...(nextReleaseSubmitPolicy ? { releaseSubmitPolicy: nextReleaseSubmitPolicy } : {}),
    ...(nextFocusScopes ? { focusScopes: nextFocusScopes } : {}),
    ...(nextWipCap !== undefined ? { wipCap: nextWipCap } : {}),
    ...(nextStageDirective ? { stageDirective: nextStageDirective } : {}),
    ...(input.releaseRequirementId
      ? {
          releaseRequirementId: input.releaseRequirementId,
          releaseBugIds: [...new Set(input.releaseBugIds)],
          releaseTaskIds: [...new Set(input.releaseTaskIds)],
        }
      : {}),
    ...(input.defaultBotId ? { defaultBotId: input.defaultBotId } : {}),
    updatedAt: input.nowIso,
  };
}
