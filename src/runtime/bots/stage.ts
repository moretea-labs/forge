import { listRequirements } from '../control-plane/persistence/requirement-store';
import { getBotProfile, getBotRepoPolicy, setBotRepoPolicy } from './store';
import { releaseScope } from './release';
import type { BotProjectStage, BotRepoPolicy, BotStageTransitionSuggestion } from './types';

export interface ProjectStagePolicyView {
  stage: BotProjectStage;
  configuredStage?: BotProjectStage;
  focusScopes: string[];
  wipCap?: number;
  activeRequirementCount: number;
  wipCapReached: boolean;
  stageDirective?: string;
  guidance: string;
  transitionSuggestion: BotStageTransitionSuggestion | null;
}

export function projectStagePolicy(home: string, repoId?: string): ProjectStagePolicyView | undefined {
  if (!repoId?.trim()) return undefined;
  const cleanRepoId = repoId.trim();
  const policy = getBotRepoPolicy(home, cleanRepoId);
  const release = releaseScope(home, cleanRepoId);
  const configuredStage = policy?.stage;
  if (!release && !configuredStage) return undefined;

  const effectiveStage: BotProjectStage = release
    ? release.mode === 'maintenance'
      ? 'maintenance'
      : 'release_converge'
    : configuredStage!;

  const focusScopes = policy?.focusScopes ?? [];
  const wipCap = policy?.wipCap;
  const stageDirective = policy?.stageDirective;

  const activeRequirementCount = listRequirements({ controllerHome: home }, 500).filter(
    (rec) => rec.value.repoId === cleanRepoId && !rec.value.archivedAt && rec.value.state === 'active',
  ).length;
  const wipCapReached = wipCap !== undefined && activeRequirementCount >= wipCap;

  const parts: string[] = [];
  if (effectiveStage === 'discovery') {
    parts.push('阶段[discovery]：聚焦产品设计审查、交互走查与下一版需求提案（写入 planned 池）。严禁在无需求的情况下机械拆分文件或纯刷静态指标。');
  } else if (effectiveStage === 'beta_hardening') {
    const scopeText = focusScopes.length > 0 ? `焦点模块（${focusScopes.join(', ')}）` : '当前核心模块';
    parts.push(`阶段[beta_hardening]：聚焦${scopeText}的半成品补齐与实现设计攻坚，允许受控扩项并主动立案。`);
    if (wipCap !== undefined) {
      parts.push(
        wipCapReached
          ? `当前活跃需求 ${activeRequirementCount}/${wipCap} 已达上限，禁止继续扩项，优先消化闭环。`
          : `活跃需求上限 ${activeRequirementCount}/${wipCap}。`,
      );
    }
    parts.push('禁止无需求支撑的机械拆代码。');
  } else if (effectiveStage === 'release_converge') {
    parts.push(release?.guidance ?? '阶段[release_converge]：冻结范围，只推进本版验收与已登记缺陷修复，禁止扩项与跨模块大重构；允许触达范围内的局部整洁化重构（不扩大回归面、须有验证兜底）。');
  } else if (effectiveStage === 'maintenance') {
    parts.push(release?.guidance ?? '阶段[maintenance]：停止主动开发与拆代码，仅响应明确缺陷或用户新指令。');
  }

  if (stageDirective) {
    parts.push(`补充指令：${stageDirective}`);
  }

  let transitionSuggestion: BotStageTransitionSuggestion | null = null;
  if (release?.mode === 'maintenance') {
    transitionSuggestion = {
      targetStage: 'discovery',
      reason: '本版发布目标与子任务均已完成，建议解除发布锁并切换至下一版 discovery 设计探索期。',
    };
  } else if (effectiveStage === 'discovery' && activeRequirementCount >= 2) {
    transitionSuggestion = {
      targetStage: 'beta_hardening',
      reason: `当前已有 ${activeRequirementCount} 条活跃需求，建议切入 beta_hardening 受控实现与攻坚期。`,
    };
  }

  return {
    stage: effectiveStage,
    ...(configuredStage ? { configuredStage } : {}),
    focusScopes,
    ...(wipCap !== undefined ? { wipCap } : {}),
    activeRequirementCount,
    wipCapReached,
    ...(stageDirective ? { stageDirective } : {}),
    guidance: parts.join(' '),
    transitionSuggestion,
  };
}

export interface AutoStageTransitionResult {
  transitioned: boolean;
  fromStage?: BotProjectStage;
  toStage?: BotProjectStage;
  reason?: string;
  policy: BotRepoPolicy | null;
  stagePolicy: ProjectStagePolicyView | undefined;
}

export function applyAutoStageTransition(home: string, repoId: string, now?: Date): AutoStageTransitionResult {
  const cleanRepoId = repoId.trim();
  const policy = getBotRepoPolicy(home, cleanRepoId);
  const view = projectStagePolicy(home, cleanRepoId);
  if (!policy || !policy.autoTransition || !view?.transitionSuggestion) {
    return { transitioned: false, policy, stagePolicy: view };
  }
  const fromStage = view.stage;
  const toStage = view.transitionSuggestion.targetStage;
  const reason = view.transitionSuggestion.reason;
  const targetDefaultBotId =
    toStage === 'discovery'
      ? getBotProfile(home, 'product-planner')
        ? 'product-planner'
        : policy.defaultBotId
      : toStage === 'beta_hardening'
        ? getBotProfile(home, 'product-dev')
          ? 'product-dev'
          : policy.defaultBotId
        : policy.defaultBotId;

  const updated = setBotRepoPolicy(home, {
    repoId: cleanRepoId,
    enforcementMode: policy.enforcementMode,
    stage: toStage,
    ...(targetDefaultBotId ? { defaultBotId: targetDefaultBotId } : {}),
    ...(fromStage === 'maintenance' && toStage === 'discovery' ? { releaseRequirementId: null } : {}),
    now,
  });

  return {
    transitioned: true,
    fromStage,
    toStage,
    reason,
    policy: updated,
    stagePolicy: projectStagePolicy(home, cleanRepoId),
  };
}
