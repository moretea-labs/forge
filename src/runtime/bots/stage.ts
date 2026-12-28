import { listRequirements } from '../control-plane/persistence/requirement-store';
import type { Requirement } from '../control-plane/persistence/requirement-types';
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

const REQ_ID_PATTERN = /\bREQ-[A-Z0-9-]+\b/g;

function isClosedRequirementState(state: string): boolean {
  return state === 'done' || state === 'cancelled';
}

function priorityRank(priority?: string): number {
  if (priority === 'urgent') return 4;
  if (priority === 'high') return 3;
  if (priority === 'normal') return 2;
  if (priority === 'low') return 1;
  return 2;
}

function partitionFocusScopes(
  rawFocusScopes: string[],
  reqById: Map<string, Requirement>,
): { activeFocusScopes: string[]; staleFocusScopes: string[] } {
  const activeFocusScopes: string[] = [];
  const staleFocusScopes: string[] = [];
  for (const scope of rawFocusScopes) {
    const req = reqById.get(scope);
    if (req && isClosedRequirementState(req.state)) {
      staleFocusScopes.push(scope);
    } else {
      activeFocusScopes.push(scope);
    }
  }
  return { activeFocusScopes, staleFocusScopes };
}

function directiveReferencesOnlyClosedReqs(
  stageDirective: string | undefined,
  reqById: Map<string, Requirement>,
): boolean {
  if (!stageDirective) return false;
  const matches = stageDirective.match(REQ_ID_PATTERN);
  if (!matches || matches.length === 0) return false;
  let knownCount = 0;
  let openCount = 0;
  for (const id of new Set(matches)) {
    const req = reqById.get(id);
    if (!req) continue;
    knownCount += 1;
    if (!isClosedRequirementState(req.state)) openCount += 1;
  }
  return knownCount > 0 && openCount === 0;
}

function selectNextPlannedRequirement(
  repoRequirements: Array<{ value: Requirement }>,
  reqById: Map<string, Requirement>,
  activeFocusScopes: string[],
  depReqById: Map<string, Requirement> = reqById,
): Requirement | undefined {
  const openFocusReqIds = new Set(
    activeFocusScopes.filter((scope) => {
      const req = reqById.get(scope);
      return Boolean(req && req.state === 'planned');
    }),
  );
  const candidates = repoRequirements
    .map((rec) => rec.value)
    .filter((req) => req.state === 'planned');
  if (candidates.length === 0) return undefined;

  const hasOpenDep = (req: Requirement): boolean =>
    (req.dependsOnRequirementIds ?? []).some((depId) => {
      const dep = depReqById.get(depId);
      return Boolean(dep && !isClosedRequirementState(dep.state));
    });

  candidates.sort((a, b) => {
    const focusDiff = Number(openFocusReqIds.has(b.requirementId)) - Number(openFocusReqIds.has(a.requirementId));
    if (focusDiff !== 0) return focusDiff;
    const depDiff = Number(hasOpenDep(a)) - Number(hasOpenDep(b));
    if (depDiff !== 0) return depDiff;
    const prioDiff = priorityRank(b.priority) - priorityRank(a.priority);
    if (prioDiff !== 0) return prioDiff;
    return (b.updatedAt || '').localeCompare(a.updatedAt || '');
  });
  return candidates[0];
}

export interface ProjectStagePolicyView {
  stage: BotProjectStage;
  workflowMode: BotWorkflowMode;
  configuredStage?: BotProjectStage;
  focusScopes: string[];
  staleFocusScopes?: string[];
  nextPlannedRequirementId?: string;
  wipCap?: number;
  activeRequirementCount: number;
  plannedRequirementCount?: number;
  plannedBacklogHigh?: boolean;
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

  const rawFocusScopes = policy?.focusScopes ?? [];
  const wipCap = policy?.wipCap;
  const stageDirective = policy?.stageDirective;

  const REQUIREMENTS_SCAN_LIMIT = 5000;
  const allRequirements = listRequirements({ controllerHome: home }, REQUIREMENTS_SCAN_LIMIT);
  const requirementsTruncated = allRequirements.length >= REQUIREMENTS_SCAN_LIMIT;
  const repoRequirements = allRequirements.filter(
    (rec) => rec.value.repoId === cleanRepoId && !rec.value.archivedAt,
  );
  const reqById = new Map<string, Requirement>(
    repoRequirements.map((rec) => [rec.value.requirementId, rec.value]),
  );
  const globalReqById = new Map<string, Requirement>(
    allRequirements
      .filter((rec) => !rec.value.archivedAt)
      .map((rec) => [rec.value.requirementId, rec.value]),
  );
  const { activeFocusScopes: focusScopes, staleFocusScopes } = partitionFocusScopes(rawFocusScopes, globalReqById);
  const directiveStale = directiveReferencesOnlyClosedReqs(stageDirective, globalReqById);
  const nextPlannedRequirement =
    effectiveStage === 'build' || effectiveStage === 'discovery' || effectiveStage === 'beta_hardening'
      ? selectNextPlannedRequirement(repoRequirements, reqById, focusScopes, globalReqById)
      : undefined;
  const activeRequirementCount = repoRequirements.filter((rec) => rec.value.state === 'active').length;
  const plannedRequirementCount = repoRequirements.filter((rec) => rec.value.state === 'planned').length;
  const doneRequirementCount = repoRequirements.filter((rec) => rec.value.state === 'done').length;
  const plannedBacklogHigh = plannedRequirementCount >= 10;
  const wipCapReached = wipCap !== undefined && activeRequirementCount >= wipCap;
  const scopeText = focusScopes.length > 0 ? `焦点模块（${focusScopes.join(', ')}）` : '当前核心模块';

  const parts: string[] = [];
  if (effectiveStage === 'build') {
    parts.push(
      plannedBacklogHigh
        ? `阶段[build]（产品建设闭环·存量消费优先）：当前 planned 池已积压 ${plannedRequirementCount} 条待办，暂停批量新挖需求，聚焦${scopeText}直接领取存量最高优 P0/P1 整块实现并自测关单（仅在发现阻塞级真缺陷时登记）。【反微切片硬规】同类根因须一次全仓打包修完，严禁按单文件/单处日志拆成碎 commit 与碎需求。`
        : `阶段[build]（产品建设闭环）：产品分析、深度需求挖掘与直接开发合体。聚焦${scopeText}，先深挖产品定位、商业化边界、信息架构重叠、交互死角与需求缺口并全部去重登记到 Forge Requirements（planned 池，标 P0/P1/P2），再在同一上下文内锁定 1 个完整功能切片直接写代码并自测关单。【反微切片硬规】同类根因须一次全仓打包修完，严禁按单文件/单处日志拆成碎 commit 与碎需求。`,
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
      `阶段[harden]（质量打磨闭环）：深度 Bug/体验缺陷挖掘、修复、测试与验收合体。不再新增大功能，聚焦${scopeText}全端清零真实交互 Bug、音频/稳定性边界态与体验死点；P0/P1 就地修复并补测验收关单。【反微切片硬规】同类根因必须在同一轮全仓扫描并一次性打包修复验证，严禁把同一个问题按单文件拆成多次 10~30 行碎 commit。`,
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

  if (stageDirective && !directiveStale) {
    parts.push(`补充指令：${stageDirective}`);
  }
  if (staleFocusScopes.length > 0) {
    parts.push(`（已自动忽略已关单焦点：${staleFocusScopes.join(', ')}）`);
  }
  if (directiveStale) {
    parts.push('（原补充指令引用的需求均已关单，已自动切换至下一待办主干。）');
  }
  if (
    nextPlannedRequirement &&
    (effectiveStage === 'build' || effectiveStage === 'beta_hardening') &&
    (!stageDirective || directiveStale || staleFocusScopes.length > 0)
  ) {
    parts.push(
      `自动主干锚点：${nextPlannedRequirement.requirementId}「${nextPlannedRequirement.title}」— 禁止在无主干目标的情况下退化为零散补日志或边界微提交，优先推进该主干的用户可感知功能闭环。`,
    );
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
    ...(staleFocusScopes.length > 0 ? { staleFocusScopes } : {}),
    ...(nextPlannedRequirement ? { nextPlannedRequirementId: nextPlannedRequirement.requirementId } : {}),
    ...(wipCap !== undefined ? { wipCap } : {}),
    activeRequirementCount,
    plannedRequirementCount,
    plannedBacklogHigh,
    doneRequirementCount,
    wipCapReached,
    ...(stageDirective && !directiveStale ? { stageDirective } : {}),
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
  const isActiveProfile = (id?: string): boolean => {
    if (!id) return false;
    const profile = getBotProfile(home, id);
    return Boolean(profile && profile.lifecycle !== 'archived');
  };
  const pickFirstProfile = (...botIds: string[]): string | undefined =>
    botIds.find((id) => isActiveProfile(id)) ??
    (isActiveProfile(policy.defaultBotId) ? policy.defaultBotId : undefined);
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
              : isActiveProfile(policy.defaultBotId)
                ? policy.defaultBotId
                : undefined;

  const exitingReleaseToDev =
    (fromStage === 'maintenance' || fromStage === 'release_converge') &&
    (toStage === 'discovery' || toStage === 'build');
  const staleScopes = view.staleFocusScopes ?? [];
  const prunedFocusScopes =
    staleScopes.length > 0 || exitingReleaseToDev
      ? view.focusScopes.length > 0
        ? view.focusScopes
        : null
      : undefined;

  const updated = setBotRepoPolicy(home, {
    repoId: cleanRepoId,
    enforcementMode: policy.enforcementMode,
    stage: toStage,
    ...(targetDefaultBotId ? { defaultBotId: targetDefaultBotId } : {}),
    ...(fromStage === 'maintenance' && (toStage === 'discovery' || toStage === 'build')
      ? { releaseRequirementId: null }
      : {}),
    ...(exitingReleaseToDev ? { stageDirective: null } : {}),
    ...(prunedFocusScopes !== undefined ? { focusScopes: prunedFocusScopes } : {}),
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
    ...(stagePolicy.nextPlannedRequirementId
      ? { nextPlannedRequirementId: stagePolicy.nextPlannedRequirementId }
      : {}),
    stageTransitionSuggestion: stagePolicy.transitionSuggestion,
  };
}
