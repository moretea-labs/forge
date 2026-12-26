import { listRequirements } from '../control-plane/persistence/requirement-store';
import {
  getBotProfile,
  getBotRepoPolicy,
  listBotSessionRuns,
  setBotRepoPolicy,
  writeBotSessionRun,
} from './store';
import { releaseScope } from './release';
import type {
  BotProjectStage,
  BotRepoPolicy,
  BotStageTransitionSuggestion,
  BotWorkflowMode,
} from './types';

export function resolveWorkflowMode(stage: BotProjectStage): BotWorkflowMode {
  if (stage === 'build' || stage === 'discovery') return 'build';
  if (stage === 'harden' || stage === 'beta_hardening') return 'harden';
  return 'release_lock';
}

export interface ProjectStagePolicyView {
  stage: BotProjectStage;
  workflowMode: BotWorkflowMode;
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
  const workflowMode = resolveWorkflowMode(effectiveStage);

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
  const scopeText = focusScopes.length > 0 ? `焦点模块（${focusScopes.join(', ')}）` : '当前核心模块';

  const parts: string[] = [];
  if (effectiveStage === 'build') {
    parts.push(
      `阶段[build]（产品建设闭环）：产品分析、深度需求挖掘与直接开发合体。聚焦${scopeText}，先深挖产品定位、商业化边界、信息架构重叠、交互死角与需求缺口并全部去重登记到 Forge Requirements（planned 池，标 P0/P1/P2），再在同一上下文内严格锁定 1 个最高优切片直接写代码并自测关单（多挖单做）。禁止纯只读空转或无需求支撑的机械拆代码。`,
    );
    if (wipCap !== undefined) {
      parts.push(
        wipCapReached
          ? `当前活跃需求 ${activeRequirementCount}/${wipCap} 已达上限，优先消化闭环，新发现登记入 planned 池。`
          : `活跃需求上限 ${activeRequirementCount}/${wipCap}。`,
      );
    }
  } else if (effectiveStage === 'harden') {
    parts.push(
      `阶段[harden]（质量打磨闭环）：深度 Bug/体验缺陷挖掘、修复、测试与验收合体。不再新增大功能，聚焦${scopeText}全端深挖 Bug、交互死点、边界态、商业化死点、i18n/性能与测试稳定性；发现即登记 Forge，P0/P1 就地修复并补测验收关单，P2 或大改留入 planned 池。`,
    );
    if (wipCap !== undefined) {
      parts.push(
        wipCapReached
          ? `当前活跃缺陷/需求 ${activeRequirementCount}/${wipCap} 已达上限，优先清零 P0/P1 闭环。`
          : `活跃缺陷/需求上限 ${activeRequirementCount}/${wipCap}。`,
      );
    }
  } else if (effectiveStage === 'discovery') {
    parts.push(
      '阶段[discovery]：聚焦深度需求与产品设计挖掘（产品定位、商业化契约与免费/Pro 边界、信息架构与入口重叠、主链路交互死角、需求与实现漂移），所有有效产品设计/需求设计/实现问题一并登记入 Forge Requirements（planned 池，去重标级）。严禁在无需求的情况下机械拆分文件或纯刷静态指标。',
    );
  } else if (effectiveStage === 'beta_hardening') {
    parts.push(
      `阶段[beta_hardening]：聚焦${scopeText}的半成品补齐与实现设计攻坚，允许受控扩项并主动立案；只读审计与复审阶段顺带深挖相邻主链路的产品设计与需求设计问题并登记入 planned 池。`,
    );
    if (wipCap !== undefined) {
      parts.push(
        wipCapReached
          ? `当前活跃需求 ${activeRequirementCount}/${wipCap} 已达上限，禁止继续扩项，优先消化闭环。`
          : `活跃需求上限 ${activeRequirementCount}/${wipCap}。`,
      );
    }
    parts.push('禁止无需求支撑的机械拆代码。');
  } else if (effectiveStage === 'release_converge') {
    parts.push(
      release?.guidance ??
        '阶段[release_converge]：冻结范围，只推进本版验收与已登记缺陷修复，禁止扩项与跨模块大重构；允许触达范围内的局部整洁化重构（不扩大回归面、须有验证兜底）。',
    );
  } else if (effectiveStage === 'maintenance') {
    parts.push(release?.guidance ?? '阶段[maintenance]：停止主动开发与拆代码，仅响应明确缺陷或用户新指令。');
  }

  if (stageDirective) {
    parts.push(`补充指令：${stageDirective}`);
  }

  let transitionSuggestion: BotStageTransitionSuggestion | null = null;
  if (release?.mode === 'maintenance') {
    transitionSuggestion = {
      targetStage: configuredStage === 'build' || configuredStage === 'harden' ? 'build' : 'discovery',
      reason:
        configuredStage === 'build' || configuredStage === 'harden'
          ? '本版发布目标与子任务均已完成，建议解除发布锁并切回 build 产品建设闭环。'
          : '本版发布目标与子任务均已完成，建议解除发布锁并切换至下一版 discovery 设计探索期。',
    };
  } else if (
    effectiveStage === 'build' &&
    !requirementsTruncated &&
    activeRequirementCount === 0 &&
    doneRequirementCount > 0
  ) {
    transitionSuggestion = {
      targetStage: 'harden',
      reason: `本轮产品建设活跃需求已清零（已完成 ${doneRequirementCount} 条），建议切入 harden 质量打磨闭环，集中深挖 Bug/体验缺陷并完成修复与测试验收。`,
    };
  } else if (
    effectiveStage === 'harden' &&
    !requirementsTruncated &&
    activeRequirementCount === 0 &&
    doneRequirementCount > 0
  ) {
    transitionSuggestion = {
      targetStage: 'release_converge',
      reason: `质量打磨期活跃缺陷/需求已全部清零（已完成 ${doneRequirementCount} 条），建议按需开启 release_converge 发布锁或切回 build 开启下一轮产品建设。`,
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
    workflowMode,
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

export function retireStaleRunsForStagePolicy(
  home: string,
  repoId: string,
  targetDefaultBotId: string,
  completionSummary: string,
  options?: {
    now?: Date;
    previousReleaseReqId?: string | null;
    leavingRelease?: boolean;
  },
): string[] {
  const cleanRepoId = repoId.trim();
  const nowIso = (options?.now ?? new Date()).toISOString();
  const closedRunIds: string[] = [];
  const previousReleaseReqId = options?.previousReleaseReqId ?? null;
  const leavingRelease = options?.leavingRelease ?? false;
  const activeRuns = listBotSessionRuns(home, { repoId: cleanRepoId, status: 'active', unbounded: true });
  for (const run of activeRuns) {
    // Preserve concurrent continuous read-only auditor runs (e.g. bug-hunter) across stage shifts.
    const runBot = getBotProfile(home, run.botId);
    if (runBot?.metadata?.collaborationRole === 'readonly-auditor') continue;
    if (run.botId === targetDefaultBotId) {
      const boundToPreviousRelease =
        Boolean(previousReleaseReqId) && run.activeRequirementId === previousReleaseReqId;
      const unboundOnReleaseExit = leavingRelease && !run.activeRequirementId;
      if (!boundToPreviousRelease && !unboundOnReleaseExit) continue;
    }
    writeBotSessionRun(home, {
      ...run,
      status: 'completed',
      outcome: 'clean',
      completedAt: nowIso,
      updatedAt: nowIso,
      completionSummary,
    });
    closedRunIds.push(run.runId);
  }
  return closedRunIds;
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
  const pickFirstProfile = (...botIds: string[]): string | undefined =>
    botIds.find((id) => Boolean(getBotProfile(home, id))) ?? policy.defaultBotId;
  const targetDefaultBotId =
    toStage === 'build'
      ? pickFirstProfile('product-builder', 'product-dev')
      : toStage === 'harden'
        ? pickFirstProfile('qa-hardener', 'product-dev')
        : toStage === 'discovery'
          ? pickFirstProfile('product-planner', 'product-builder')
          : toStage === 'beta_hardening'
            ? pickFirstProfile('product-dev', 'product-builder')
            : toStage === 'release_converge'
              ? pickFirstProfile('release-manager')
              : policy.defaultBotId;

  const updated = setBotRepoPolicy(home, {
    repoId: cleanRepoId,
    enforcementMode: policy.enforcementMode,
    stage: toStage,
    ...(targetDefaultBotId ? { defaultBotId: targetDefaultBotId } : {}),
    ...(fromStage === 'maintenance' && (toStage === 'discovery' || toStage === 'build')
      ? { releaseRequirementId: null }
      : {}),
    now,
  });

  // Auto-retire stale active runs from the previous stage only when a concrete target bot owns the next stage.
  const closedRunIds = targetDefaultBotId
    ? retireStaleRunsForStagePolicy(
        home,
        cleanRepoId,
        targetDefaultBotId,
        `阶段自动跃迁（${fromStage} -> ${toStage}）：自动收口旧阶段会话，避免继续在过期需求上空转。`,
        {
          now,
          previousReleaseReqId: policy.releaseRequirementId ?? null,
          leavingRelease: fromStage === 'maintenance' || fromStage === 'release_converge',
        },
      )
    : [];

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
