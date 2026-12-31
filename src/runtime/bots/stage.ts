import { listRequirements } from '../control-plane/persistence/requirement-store';
import type { Requirement } from '../control-plane/persistence/requirement-types';
import { getBotProfile, getBotRepoPolicy, listBotSessionRuns, setBotRepoPolicy, writeBotSessionRun } from './store';
import { releaseScope } from './release';
import type {
  BotJourneyCoverageEntry,
  BotProjectStage,
  BotRepoPolicy,
  BotStageTransitionSuggestion,
  BotWorkflowMode,
} from './types';

export const DEFAULT_DISCOVERY_BACKLOG_CAP = 6;
export const DEFAULT_RELEASE_CLEAN_ROUNDS = 3;
export const DEFAULT_IDLE_UNBOUND_RUN_TTL_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_STALE_BOUND_RUN_TTL_MS = 30 * 60 * 1000;

export const POST_SUBMIT_RELEASE_STATUSES = new Set([
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'PENDING_DEVELOPER_RELEASE',
  'READY_FOR_SALE',
  'READY_FOR_DISTRIBUTION',
  'RELEASED',
  'SUBMITTED',
]);

export function isPostSubmitReleaseStatus(status?: string): boolean {
  const norm = status?.trim().toUpperCase();
  return Boolean(norm && POST_SUBMIT_RELEASE_STATUSES.has(norm));
}

export interface ReleaseAuditConvergence {
  cleanAuditStreak: number;
  targetRounds: number;
  readyToPackage: boolean;
}

export function computeReleaseAuditStreak(
  runs: Array<{ turns?: Array<{ recordedAt?: string; turnNumber?: number; artifacts?: Record<string, string> }> }>,
  targetRounds = DEFAULT_RELEASE_CLEAN_ROUNDS,
): ReleaseAuditConvergence {
  const verdictEvents: Array<{ recordedAt: string; turnNumber: number; verdict: string }> = [];
  for (const run of runs) {
    for (const turn of run.turns ?? []) {
      const raw = turn.artifacts?.releaseAuditVerdict?.trim().toLowerCase();
      if (!raw) continue;
      verdictEvents.push({
        recordedAt: turn.recordedAt || '',
        turnNumber: turn.turnNumber ?? 0,
        verdict: raw,
      });
    }
  }
  verdictEvents.sort((a, b) => {
    const timeDiff = a.recordedAt.localeCompare(b.recordedAt);
    return timeDiff !== 0 ? timeDiff : a.turnNumber - b.turnNumber;
  });
  let cleanAuditStreak = 0;
  for (const event of verdictEvents) {
    if (event.verdict === 'clean' || event.verdict === 'trivial_only') {
      cleanAuditStreak += 1;
    } else {
      cleanAuditStreak = 0;
    }
  }
  const safeTarget = Math.max(1, targetRounds);
  return {
    cleanAuditStreak,
    targetRounds: safeTarget,
    readyToPackage: cleanAuditStreak >= safeTarget,
  };
}

export function isRequirementDeferred(req: Pick<Requirement, 'deferredUntil'>, nowMs = Date.now()): boolean {
  if (!req.deferredUntil) return false;
  const untilMs = Date.parse(req.deferredUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

export function effectiveRequirementOrigin(
  req: Pick<Requirement, 'origin'>,
): 'user' | 'bot_discovery' | 'acceptance_blocker' {
  return req.origin ?? 'user';
}

export function effectiveRequirementTriageStage(req: Pick<Requirement, 'triageStage'>): 'inbox' | 'ready' {
  return req.triageStage ?? 'ready';
}

function originRank(req: Pick<Requirement, 'origin'>): number {
  const origin = effectiveRequirementOrigin(req);
  if (origin === 'acceptance_blocker') return 3;
  if (origin === 'user') return 2;
  return 1;
}

export function selectNextAuditJourney(
  coverage: BotJourneyCoverageEntry[] | undefined,
): BotJourneyCoverageEntry | undefined {
  if (!Array.isArray(coverage) || coverage.length === 0) return undefined;
  return [...coverage].sort((a, b) => {
    const aMs = a.lastAuditedAt ? Date.parse(a.lastAuditedAt) : 0;
    const bMs = b.lastAuditedAt ? Date.parse(b.lastAuditedAt) : 0;
    const normA = Number.isFinite(aMs) ? aMs : 0;
    const normB = Number.isFinite(bMs) ? bMs : 0;
    if (normA !== normB) return normA - normB;
    return a.journey.localeCompare(b.journey);
  })[0];
}

export function recordJourneyCoverageAudit(
  home: string,
  repoId: string | undefined,
  journeyRaw: string | undefined,
  now: Date = new Date(),
): boolean {
  const cleanRepoId = repoId?.trim();
  const cleanJourney = journeyRaw?.trim();
  if (!cleanRepoId || !cleanJourney) return false;
  const policy = getBotRepoPolicy(home, cleanRepoId);
  if (!policy) return false;
  const current = policy.journeyCoverage ?? [];
  const lower = cleanJourney.toLowerCase();
  const nowIso = now.toISOString();
  let matched = false;
  const next = current.map((entry) => {
    if (entry.journey.toLowerCase() === lower || entry.label?.toLowerCase() === lower) {
      matched = true;
      return { ...entry, lastAuditedAt: nowIso };
    }
    return entry;
  });
  if (!matched) {
    if (current.length === 0) return false;
    next.push({ journey: cleanJourney.slice(0, 128), lastAuditedAt: nowIso });
  }
  setBotRepoPolicy(home, {
    repoId: cleanRepoId,
    enforcementMode: policy.enforcementMode,
    journeyCoverage: next,
    now,
  });
  return true;
}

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

export function directiveReferencesOnlyClosedReqs(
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
  nowMs = Date.now(),
): Requirement | undefined {
  const openFocusReqIds = new Set(
    activeFocusScopes.filter((scope) => {
      const req = reqById.get(scope);
      return Boolean(req && req.state === 'planned' && effectiveRequirementTriageStage(req) === 'ready');
    }),
  );
  const candidates = repoRequirements
    .map((rec) => rec.value)
    .filter(
      (req) =>
        req.state === 'planned' &&
        effectiveRequirementTriageStage(req) === 'ready' &&
        !isRequirementDeferred(req, nowMs),
    );
  if (candidates.length === 0) return undefined;

  const hasOpenDep = (req: Requirement): boolean =>
    (req.dependsOnRequirementIds ?? []).some((depId) => {
      const dep = depReqById.get(depId);
      return Boolean(dep && !isClosedRequirementState(dep.state));
    });

  candidates.sort((a, b) => {
    const depDiff = Number(hasOpenDep(a)) - Number(hasOpenDep(b));
    if (depDiff !== 0) return depDiff;
    const originDiff = originRank(b) - originRank(a);
    if (originDiff !== 0) return originDiff;
    const focusDiff = Number(openFocusReqIds.has(b.requirementId)) - Number(openFocusReqIds.has(a.requirementId));
    if (focusDiff !== 0) return focusDiff;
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
  inboxCount: number;
  userInboxCount: number;
  readyCount: number;
  awaitingVerificationCount: number;
  acceptanceBlockerCount: number;
  botDiscoveryOpenCount: number;
  discoveryBacklogCap: number;
  discoveryBackpressureActive: boolean;
  nextAuditJourney?: string;
  plannedBacklogHigh?: boolean;
  doneRequirementCount: number;
  wipCapReached: boolean;
  releaseCleanAuditStreak?: number;
  releaseCleanRoundsTarget?: number;
  releaseReadyToPackage?: boolean;
  stageDirective?: string;
  guidance: string;
  transitionSuggestion: BotStageTransitionSuggestion | null;
}

export function projectStagePolicy(
  home: string,
  repoId?: string,
  now: Date = new Date(),
): ProjectStagePolicyView | undefined {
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
  const repoRequirements = allRequirements.filter((rec) => rec.value.repoId === cleanRepoId && !rec.value.archivedAt);
  const reqById = new Map<string, Requirement>(repoRequirements.map((rec) => [rec.value.requirementId, rec.value]));
  const globalReqById = new Map<string, Requirement>(
    allRequirements.filter((rec) => !rec.value.archivedAt).map((rec) => [rec.value.requirementId, rec.value]),
  );
  const { activeFocusScopes: focusScopes, staleFocusScopes } = partitionFocusScopes(rawFocusScopes, globalReqById);
  const directiveStale = directiveReferencesOnlyClosedReqs(stageDirective, globalReqById);
  const nowMs = now.getTime();
  const nextPlannedRequirement =
    effectiveStage === 'build' || effectiveStage === 'discovery' || effectiveStage === 'beta_hardening'
      ? selectNextPlannedRequirement(repoRequirements, reqById, focusScopes, globalReqById, nowMs)
      : undefined;
  const openReqs = repoRequirements.map((rec) => rec.value).filter((req) => !isClosedRequirementState(req.state));
  const activeRequirementCount = openReqs.filter(
    (req) => req.state === 'active' && req.verificationState !== 'awaiting_verification',
  ).length;
  const plannedRequirementCount = openReqs.filter((req) => req.state === 'planned').length;
  const inboxReqs = openReqs.filter(
    (req) => req.state === 'planned' && effectiveRequirementTriageStage(req) === 'inbox',
  );
  const inboxCount = inboxReqs.length;
  const userInboxCount = inboxReqs.filter((req) => effectiveRequirementOrigin(req) === 'user').length;
  const readyCount = openReqs.filter(
    (req) =>
      req.state === 'planned' && effectiveRequirementTriageStage(req) === 'ready' && !isRequirementDeferred(req, nowMs),
  ).length;
  const awaitingVerificationCount = openReqs.filter(
    (req) => req.verificationState === 'awaiting_verification' && !isRequirementDeferred(req, nowMs),
  ).length;
  const acceptanceBlockerCount = openReqs.filter(
    (req) => effectiveRequirementOrigin(req) === 'acceptance_blocker' && !isRequirementDeferred(req, nowMs),
  ).length;
  const botDiscoveryOpenCount = openReqs.filter((req) => effectiveRequirementOrigin(req) === 'bot_discovery').length;
  const discoveryBacklogCap = policy?.discoveryBacklogCap ?? DEFAULT_DISCOVERY_BACKLOG_CAP;
  const readyBacklogHighForDiscovery = readyCount >= 10;
  const discoveryBackpressureActive =
    botDiscoveryOpenCount >= discoveryBacklogCap || readyBacklogHighForDiscovery;
  const nextAuditJourneyEntry = selectNextAuditJourney(policy?.journeyCoverage);
  const nextAuditJourney = nextAuditJourneyEntry?.label
    ? `${nextAuditJourneyEntry.journey}（${nextAuditJourneyEntry.label}）`
    : nextAuditJourneyEntry?.journey;
  const doneRequirementCount = repoRequirements.filter((rec) => rec.value.state === 'done').length;
  const plannedBacklogHigh = discoveryBackpressureActive || readyCount >= 10 || plannedRequirementCount >= 10;
  const releaseAuditConvergence =
    effectiveStage === 'release_converge'
      ? computeReleaseAuditStreak(
          listBotSessionRuns(home, { repoId: cleanRepoId, unbounded: true }),
          DEFAULT_RELEASE_CLEAN_ROUNDS,
        )
      : undefined;
  const wipCapReached = wipCap !== undefined && activeRequirementCount >= wipCap;
  const scopeText = focusScopes.length > 0 ? `焦点模块（${focusScopes.join(', ')}）` : '当前核心模块';

  const parts: string[] = [];
  if (stageDirective && !directiveStale) {
    parts.push(`用户指令（最高优先级，由模型据此自主编排阶段与优先级）：${stageDirective}`);
  }
  if (effectiveStage === 'build') {
    parts.push(
      discoveryBackpressureActive
        ? `阶段[build]（产品建设闭环·存量消费优先）：${botDiscoveryOpenCount >= discoveryBacklogCap ? `AI 挖掘未消化 ${botDiscoveryOpenCount}/${discoveryBacklogCap} 条` : `ready 池已积压 ${readyCount} 条（≥10）`}（用户需求永不限流），暂停批量 AI 新挖，聚焦${scopeText}直接消费 ready 池最高优需求整块实现并自测交付（仅在发现阻塞级真缺陷时登记）。【反微切片硬规】同类根因须一次全仓打包修完，严禁按单文件/单处日志拆成碎 commit 与碎需求。`
        : plannedBacklogHigh
          ? `阶段[build]（产品建设闭环·存量消费优先）：当前 planned 池已积压 ${plannedRequirementCount} 条待办（ready=${readyCount}, inbox=${inboxCount}），优先消化已治理 ready 方案，用户新需求与阻塞缺陷仍零阻力入池。`
          : `阶段[build]（产品建设闭环）：遵循「关联旅程挖掘(inbox) → 全局治理方案冻结(ready) → 整块实现 → 独立验收」漏斗。聚焦${scopeText}${nextAuditJourney ? `（下轮覆盖旅程：${nextAuditJourney}）` : ''}，用户需求直通优先，AI 挖掘先入 inbox 聚类治理后再落码。【反微切片硬规】同类根因须一次全仓打包修完，严禁拆碎 commit。`,
    );
    if (userInboxCount > 0 || inboxCount >= 3) {
      parts.push(
        `待全局治理 inbox=${inboxCount}（其中用户需求 ${userInboxCount} 条）：优先由 product-planner 聚类治理、对齐全局架构与验收标准后再晋升 ready。`,
      );
    }
    if (awaitingVerificationCount > 0) {
      parts.push(`待独立验收切片 ${awaitingVerificationCount} 条，资源空闲时安排 qa-hardener 独立视角批量验收。`);
    }
    if (wipCap !== undefined) {
      parts.push(
        wipCapReached
          ? `参考活跃计数 ${activeRequirementCount}/${wipCap}（已达软参考值，非硬拦截；由模型结合用户意图决定是否继续并行或先收口）。`
          : `参考活跃计数 ${activeRequirementCount}/${wipCap}。`,
      );
    }
  } else if (effectiveStage === 'harden') {
    parts.push(
      `阶段[harden]（质量打磨闭环）：深度 Bug/体验缺陷挖掘、修复、测试与验收合体。不再新增大功能，聚焦${scopeText}全端清零真实交互 Bug、音频/稳定性边界态与体验死点；P0/P1 就地修复并补测验收关单。【反微切片硬规】同类根因必须在同一轮全仓扫描并一次性打包修复验证，严禁把同一个问题按单文件拆成多次 10~30 行碎 commit。`,
    );
    if (wipCap !== undefined) {
      parts.push(
        wipCapReached
          ? `参考活跃计数 ${activeRequirementCount}/${wipCap}（已达软参考值，非硬拦截；由模型结合用户意图决定是否继续并行或先收口）。`
          : `参考活跃计数 ${activeRequirementCount}/${wipCap}。`,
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
          ? `参考活跃计数 ${activeRequirementCount}/${wipCap}（已达软参考值，非硬拦截；由模型结合用户意图决定是否继续并行或先收口）。`
          : `参考活跃计数 ${activeRequirementCount}/${wipCap}。`,
      );
    }
    parts.push('禁止无需求支撑的机械拆代码。');
  } else if (effectiveStage === 'release_converge') {
    parts.push(
      release?.guidance ??
        '阶段[release_converge]：冻结范围，只推进本版验收与已登记缺陷修复，禁止扩项与跨模块大重构；允许触达范围内的局部整洁化重构（不扩大回归面、须有验证兜底）。',
    );
    const convergence = releaseAuditConvergence!;
    if (convergence.readyToPackage) {
      parts.push(
        `发版挖 Bug 收敛门禁已达标（连续无阻塞 ${convergence.cleanAuditStreak}/${convergence.targetRounds} 轮）：代码冻结，请切入打包、发布验收与新版 UI 商店宣传图批量重渲染（清理旧脚本/旧图后用最新界面重渲染）。`,
      );
    } else {
      parts.push(
        `发版挖 Bug 收敛门禁：当前连续无阻塞 ${convergence.cleanAuditStreak}/${convergence.targetRounds} 轮。仅基于现有功能挖掘并修复 P0/P1 真实缺陷（轻微问题可忽略）；每轮在 checkpoint.artifacts 记录 releaseAuditVerdict="clean" | "trivial_only" | "bug_fixed"，连续达标 ${convergence.targetRounds} 轮后才进入打包发布。`,
      );
    }
  } else if (effectiveStage === 'maintenance') {
    parts.push(release?.guidance ?? '阶段[maintenance]：停止主动开发与拆代码，仅响应明确缺陷或用户新指令。');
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

  const postSubmitRelease = isPostSubmitReleaseStatus(policy?.releaseFacts?.status);
  let transitionSuggestion: BotStageTransitionSuggestion | null = null;
  if (release?.mode === 'maintenance') {
    transitionSuggestion = {
      targetStage: configuredStage === 'build' || configuredStage === 'harden' ? 'build' : 'discovery',
      reason:
        configuredStage === 'build' || configuredStage === 'harden'
          ? '本版发布目标与子任务均已完成，建议解除发布锁并切回 build 产品建设闭环。'
          : '本版发布目标与子任务均已完成，建议解除发布锁并切换至下一版 discovery 设计探索期。',
    };
  } else if ((effectiveStage === 'release_converge' || effectiveStage === 'maintenance') && postSubmitRelease) {
    const normStatus = policy?.releaseFacts?.status?.trim().toUpperCase() ?? 'SUBMITTED';
    const ver = [policy?.releaseFacts?.version, policy?.releaseFacts?.build ? `build ${policy.releaseFacts.build}` : '']
      .filter(Boolean)
      .join(' ');
    transitionSuggestion = {
      targetStage: 'build',
      reason: `当前版本${ver ? `（${ver}）` : ''}已进入 ${normStatus}，建议解除发布锁并切回 build 推进下一阶段研发。`,
    };
  } else if (
    effectiveStage === 'build' &&
    !requirementsTruncated &&
    activeRequirementCount === 0 &&
    readyCount === 0 &&
    acceptanceBlockerCount === 0 &&
    awaitingVerificationCount === 0 &&
    doneRequirementCount > 0
  ) {
    transitionSuggestion = {
      targetStage: 'harden',
      reason: `本轮产品建设活跃与就绪需求均已清零（已完成 ${doneRequirementCount} 条），建议切入 harden 质量打磨闭环，集中深挖 Bug/体验缺陷并完成修复与测试验收。`,
    };
  } else if (effectiveStage === 'harden' && userInboxCount > 0) {
    transitionSuggestion = {
      targetStage: 'build',
      reason: `检测到新增用户需求（inbox=${userInboxCount}），建议从 harden 回切至 build 推进产品建设。`,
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
    inboxCount,
    userInboxCount,
    readyCount,
    awaitingVerificationCount,
    acceptanceBlockerCount,
    botDiscoveryOpenCount,
    discoveryBacklogCap,
    discoveryBackpressureActive,
    ...(nextAuditJourney ? { nextAuditJourney } : {}),
    plannedBacklogHigh,
    doneRequirementCount,
    wipCapReached,
    ...(releaseAuditConvergence
      ? {
          releaseCleanAuditStreak: releaseAuditConvergence.cleanAuditStreak,
          releaseCleanRoundsTarget: releaseAuditConvergence.targetRounds,
          releaseReadyToPackage: releaseAuditConvergence.readyToPackage,
        }
      : {}),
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
  targetDefaultBotId: string | undefined,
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
    const boundToPreviousRelease = Boolean(previousReleaseReqId) && run.activeRequirementId === previousReleaseReqId;
    const unboundOnReleaseExit = leavingRelease && !run.activeRequirementId;
    if (!targetDefaultBotId) {
      if (!boundToPreviousRelease && !unboundOnReleaseExit) continue;
    } else if (run.botId === targetDefaultBotId) {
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

/**
 * Retires genuinely orphaned active runs (idle unbound runs past TTL, or runs still bound
 * to missing/closed requirements past grace TTL) without touching healthy parallel workstreams
 * or continuous readonly-auditor runs.
 */
export function retireIdleUnboundRuns(
  home: string,
  repoId: string,
  options?: {
    now?: Date;
    maxIdleMs?: number;
    staleBoundIdleMs?: number;
  },
): string[] {
  const cleanRepoId = repoId.trim();
  if (!cleanRepoId) return [];
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const maxIdleMs = options?.maxIdleMs ?? DEFAULT_IDLE_UNBOUND_RUN_TTL_MS;
  const staleBoundIdleMs = options?.staleBoundIdleMs ?? DEFAULT_STALE_BOUND_RUN_TTL_MS;

  const activeRuns = listBotSessionRuns(home, { repoId: cleanRepoId, status: 'active', unbounded: true });
  if (activeRuns.length === 0) return [];

  const reqById = new Map<string, Requirement>(
    listRequirements({ controllerHome: home }, 5000)
      .map((rec) => rec.value)
      .filter((req) => !req.archivedAt)
      .map((req) => [req.requirementId, req]),
  );

  const closedRunIds: string[] = [];
  for (const run of activeRuns) {
    const runBot = getBotProfile(home, run.botId);
    if (runBot?.metadata?.collaborationRole === 'readonly-auditor') continue;
    const updatedMs = Date.parse(run.updatedAt || run.createdAt || '');
    if (!Number.isFinite(updatedMs)) continue;
    const idleMs = nowMs - updatedMs;
    if (idleMs < 0) continue;

    let completionSummary: string | null = null;
    if (!run.activeRequirementId) {
      if (idleMs >= maxIdleMs) {
        completionSummary = `游离会话超时自动收口：无绑定需求且空闲 ${Math.round(idleMs / 60_000)} 分钟，清理历史噪声以保持 World State 准确。`;
      }
    } else {
      const bound = reqById.get(run.activeRequirementId);
      if ((!bound || isClosedRequirementState(bound.state)) && idleMs >= staleBoundIdleMs) {
        completionSummary = `过期绑定会话自动收口：关联需求 ${run.activeRequirementId} 已${bound ? '关单' : '不存在或已归档'}且空闲 ${Math.round(idleMs / 60_000)} 分钟。`;
      }
    }

    if (!completionSummary) continue;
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
    staleScopes.length > 0 || exitingReleaseToDev ? (view.focusScopes.length > 0 ? view.focusScopes : null) : undefined;

  const updated = setBotRepoPolicy(home, {
    repoId: cleanRepoId,
    enforcementMode: policy.enforcementMode,
    stage: toStage,
    ...(targetDefaultBotId ? { defaultBotId: targetDefaultBotId } : {}),
    ...(exitingReleaseToDev ? { releaseRequirementId: null, stageDirective: null } : {}),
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
    inboxCount: stagePolicy.inboxCount,
    userInboxCount: stagePolicy.userInboxCount,
    readyCount: stagePolicy.readyCount,
    awaitingVerificationCount: stagePolicy.awaitingVerificationCount,
    botDiscoveryOpenCount: stagePolicy.botDiscoveryOpenCount,
    discoveryBacklogCap: stagePolicy.discoveryBacklogCap,
    discoveryBackpressureActive: stagePolicy.discoveryBackpressureActive,
    ...(stagePolicy.nextAuditJourney ? { nextAuditJourney: stagePolicy.nextAuditJourney } : {}),
    ...(stagePolicy.releaseCleanAuditStreak !== undefined
      ? { releaseCleanAuditStreak: stagePolicy.releaseCleanAuditStreak }
      : {}),
    ...(stagePolicy.releaseCleanRoundsTarget !== undefined
      ? { releaseCleanRoundsTarget: stagePolicy.releaseCleanRoundsTarget }
      : {}),
    ...(stagePolicy.releaseReadyToPackage !== undefined
      ? { releaseReadyToPackage: stagePolicy.releaseReadyToPackage }
      : {}),
    ...(stagePolicy.stageDirective ? { stageDirective: stagePolicy.stageDirective } : {}),
    ...(stagePolicy.nextPlannedRequirementId ? { nextPlannedRequirementId: stagePolicy.nextPlannedRequirementId } : {}),
    stageTransitionSuggestion: stagePolicy.transitionSuggestion,
  };
}
