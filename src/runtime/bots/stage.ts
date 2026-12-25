import { listRequirements } from '../control-plane/persistence/requirement-store';
import {
  getBotProfile,
  getBotRepoPolicy,
  listBotSessionRuns,
  setBotRepoPolicy,
  writeBotSessionRun,
} from './store';
import { releaseScope } from './release';
import type { BotProjectStage, BotRepoPolicy, BotStageTransitionSuggestion } from './types';

export interface ProjectStagePolicyView {
  stage: BotProjectStage;
  configuredStage?: BotProjectStage;
  focusScopes: string[];
  wipCap?: number;
  activeRequirementCount: number;
  doneRequirementCount: number;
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

  const REQUIREMENTS_SCAN_LIMIT = 5000;
  const allRequirements = listRequirements({ controllerHome: home }, REQUIREMENTS_SCAN_LIMIT);
  const requirementsTruncated = allRequirements.length >= REQUIREMENTS_SCAN_LIMIT;
  const repoRequirements = allRequirements.filter(
    (rec) => rec.value.repoId === cleanRepoId && !rec.value.archivedAt,
  );
  const activeRequirementCount = repoRequirements.filter((rec) => rec.value.state === 'active').length;
  const doneRequirementCount = repoRequirements.filter((rec) => rec.value.state === 'done').length;
  const wipCapReached = wipCap !== undefined && activeRequirementCount >= wipCap;

  const parts: string[] = [];
  if (effectiveStage === 'discovery') {
    parts.push('阶段[discovery]：聚焦深度需求与产品设计挖掘（产品定位、商业化契约与免费/Pro 边界、信息架构与入口重叠、主链路交互死角、需求与实现漂移），所有有效产品设计/需求设计/实现问题一并登记入 Forge Requirements（planned 池，去重标级）。严禁在无需求的情况下机械拆分文件或纯刷静态指标。');
  } else if (effectiveStage === 'beta_hardening') {
    const scopeText = focusScopes.length > 0 ? `焦点模块（${focusScopes.join(', ')}）` : '当前核心模块';
    parts.push(`阶段[beta_hardening]：聚焦${scopeText}的半成品补齐与实现设计攻坚，允许受控扩项并主动立案；只读审计与复审阶段顺带深挖相邻主链路的产品设计与需求设计问题并登记入 planned 池。`);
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
  } else if (
    effectiveStage === 'beta_hardening' &&
    !requirementsTruncated &&
    activeRequirementCount === 0 &&
    doneRequirementCount > 0
  ) {
    transitionSuggestion = {
      targetStage: 'release_converge',
      reason: `本版活跃开发需求已全部清零（已完成 ${doneRequirementCount} 条），建议冻结范围并切入 release_converge 提审收口期。`,
    };
  }

  return {
    stage: effectiveStage,
    ...(configuredStage ? { configuredStage } : {}),
    focusScopes,
    ...(wipCap !== undefined ? { wipCap } : {}),
    activeRequirementCount,
    doneRequirementCount,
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
  closedRunIds?: string[];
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
        : toStage === 'release_converge'
          ? getBotProfile(home, 'release-manager')
            ? 'release-manager'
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

  // Auto-retire stale active runs from the previous stage only when a concrete target bot owns the next stage.
  const nowIso = (now ?? new Date()).toISOString();
  const closedRunIds: string[] = [];
  if (targetDefaultBotId) {
    const activeRuns = listBotSessionRuns(home, { repoId: cleanRepoId, status: 'active', unbounded: true });
    for (const run of activeRuns) {
      if (run.botId === targetDefaultBotId) continue;
      // Preserve concurrent continuous read-only auditor runs (e.g. bug-hunter) across stage shifts.
      const runBot = getBotProfile(home, run.botId);
      if (runBot?.metadata?.collaborationRole === 'readonly-auditor') continue;
      writeBotSessionRun(home, {
        ...run,
        status: 'completed',
        outcome: 'clean',
        completedAt: nowIso,
        updatedAt: nowIso,
        completionSummary: `阶段自动跃迁（${fromStage} -> ${toStage}）：自动收口旧阶段会话，避免继续在过期需求上空转。`,
      });
      closedRunIds.push(run.runId);
    }
  }

  return {
    transitioned: true,
    fromStage,
    toStage,
    reason,
    closedRunIds,
    policy: updated,
    stagePolicy: projectStagePolicy(home, cleanRepoId),
  };
}

export function stageDirectiveFields(stagePolicy: ProjectStagePolicyView | undefined) {
  if (!stagePolicy) return {};
  return {
    projectStage: stagePolicy.stage,
    ...(stagePolicy.focusScopes.length > 0 ? { focusScopes: stagePolicy.focusScopes } : {}),
    ...(stagePolicy.wipCap !== undefined ? { wipCap: stagePolicy.wipCap } : {}),
    activeRequirementCount: stagePolicy.activeRequirementCount,
    wipCapReached: stagePolicy.wipCapReached,
    ...(stagePolicy.stageDirective ? { stageDirective: stagePolicy.stageDirective } : {}),
    stageTransitionSuggestion: stagePolicy.transitionSuggestion,
  };
}
