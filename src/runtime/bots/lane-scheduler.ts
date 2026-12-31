import { execFile } from 'node:child_process';
import os from 'node:os';
import { listRequirements } from '../control-plane/persistence/requirement-store';
import type { Requirement } from '../control-plane/persistence/requirement-types';
import { projectDirective } from './cadence-engine';
import { ensureReadonlyBackfillForBlockedRuns, listBlockedRunsNeedingReadonlyBackfill } from './nonblocking-backfill';
import { RELEASE_MANAGER, releaseScope } from './release';
import {
  DEFAULT_DISCOVERY_BACKLOG_CAP,
  effectiveRequirementOrigin,
  effectiveRequirementTriageStage,
  isRequirementDeferred,
  projectStagePolicy,
} from './stage';
import { getBotProfile, getBotRepoPolicy, listBotProfiles, listBotSessionRuns } from './store';
import type { BotExecutionProfile, BotProjectStage, BotSessionRun } from './types';

export type BotDispatchLane = 'release' | 'triage' | 'discover' | 'implement' | 'verify' | 'backfill' | 'growth' | 'assistant';
export type BotResourceProfile = 'heavy_local' | 'light_write' | 'zero_build_readonly';

export interface HostResourceSnapshot {
  loadPerCore: number;
  freeMemoryRatio: number;
  heavyLocalBusy: boolean;
  writePressureHigh: boolean;
  reason?: string;
}

export interface CurrentSessionContext {
  botId?: string;
  botRunId?: string;
  lane?: BotDispatchLane;
  requirementId?: string | null;
  round?: number;
  lastSummary?: string;
}

export interface ResolveBotLaneDispatchOptions {
  peerLanes?: BotDispatchLane[];
  peerAccountCount?: number;
  hostPressure?: Partial<HostResourceSnapshot>;
  heavyLocalDeferred?: boolean;
  currentSession?: CurrentSessionContext;
  maxPromptLength?: number;
  maxSessionRounds?: number;
  now?: Date;
}

export interface BotLaneDispatchDecision {
  lane: BotDispatchLane;
  resourceProfile: BotResourceProfile;
  botId: string;
  botRunId?: string;
  activePhaseId?: string | null;
  targetRequirementId?: string | null;
  journeyTag?: string;
  prompt: string;
  promptSource: 'forge_lane_scheduler';
  resetSession: boolean;
  resetReason?: string;
  score: number;
  reason: string;
  funnel: {
    stage?: BotProjectStage;
    inboxCount: number;
    userInboxCount: number;
    readyCount: number;
    activeCount: number;
    awaitingVerificationCount: number;
    acceptanceBlockerCount: number;
    botDiscoveryOpenCount: number;
    discoveryBacklogCap: number;
    discoveryBackpressureActive: boolean;
    nextAuditJourney?: string;
    releaseCleanAuditStreak?: number;
    releaseCleanRoundsTarget?: number;
    releaseReadyToPackage?: boolean;
  };
  hostPressure: HostResourceSnapshot;
}

const DEFAULT_MAX_PROMPT_LENGTH = 760;
const DEFAULT_MAX_SESSION_ROUNDS = 8;
const MAX_PARALLEL_DISCOVER_LANES = 2;
const DEFAULT_MAX_PARALLEL_BACKFILLS = 2;

const DARWIN_MEM_CACHE_TTL_MS = 5_000;
let darwinAvailableMemCache: { value: number; sampledAt: number } | null = null;
let darwinAvailableMemRefreshInFlight = false;

/**
 * Parse macOS `vm_stat` output to compute genuinely available bytes
 * (free + inactive + speculative + purgeable), avoiding false-positive
 * memory pressure from file cache that `os.freemem()` excludes.
 */
export function parseDarwinAvailableMemoryBytes(vmStatOutput: string): number | null {
  const pageSizeMatch = vmStatOutput.match(/page size of\s+(\d+)\s+bytes/i);
  if (!pageSizeMatch) return null;
  const pageSize = Number(pageSizeMatch[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const readPages = (label: string): number => {
    const match = vmStatOutput.match(new RegExp(`^Pages ${label}:\\s+(\\d+)\\.?`, 'mi'));
    return match ? Number(match[1]) : 0;
  };
  const freePages = readPages('free');
  const inactivePages = readPages('inactive');
  const speculativePages = readPages('speculative');
  const purgeablePages = readPages('purgeable');
  const totalPages = freePages + inactivePages + speculativePages + purgeablePages;
  if (!Number.isFinite(totalPages) || totalPages <= 0) return null;
  return totalPages * pageSize;
}

function sampleAvailableMemoryBytes(totalMem: number): number {
  const osFree = os.freemem?.() || totalMem;
  if (process.platform !== 'darwin') return osFree;
  if (!darwinAvailableMemRefreshInFlight && (!darwinAvailableMemCache || Date.now() - darwinAvailableMemCache.sampledAt >= DARWIN_MEM_CACHE_TTL_MS)) {
    darwinAvailableMemRefreshInFlight = true;
    try {
      execFile('vm_stat', [], { encoding: 'utf8', timeout: 500 }, (err, stdout) => {
        darwinAvailableMemRefreshInFlight = false;
        const parsed = !err && typeof stdout === 'string' ? parseDarwinAvailableMemoryBytes(stdout) : null;
        if (parsed !== null) darwinAvailableMemCache = { value: Math.min(totalMem, Math.max(osFree, parsed)), sampledAt: Date.now() };
      });
    } catch { darwinAvailableMemRefreshInFlight = false; }
  }
  return darwinAvailableMemCache?.value ?? osFree;
}

export function sampleHostResourceSnapshot(overrides?: Partial<HostResourceSnapshot>): HostResourceSnapshot {
  const cpus = Math.max(1, os.cpus()?.length || 1);
  const load1m = os.loadavg?.()[0] ?? 0;
  const loadPerCore = Number((load1m / cpus).toFixed(2));
  const totalMem = os.totalmem?.() || 1;
  const availableMem = sampleAvailableMemoryBytes(totalMem);
  const freeMemoryRatio = Number((availableMem / totalMem).toFixed(3));
  const autoHeavyBusy = loadPerCore >= 1.05 || freeMemoryRatio < 0.08;
  const autoWriteHigh = loadPerCore >= 1.5 || freeMemoryRatio < 0.04;
  const heavyLocalBusy = overrides?.heavyLocalBusy ?? autoHeavyBusy;
  const writePressureHigh = overrides?.writePressureHigh ?? autoWriteHigh;
  const reasons: string[] = [];
  if (overrides?.reason) reasons.push(overrides.reason);
  if (autoHeavyBusy) reasons.push(`load=${loadPerCore}/core,freeMem=${Math.round(freeMemoryRatio * 100)}%`);
  return {
    loadPerCore: overrides?.loadPerCore ?? loadPerCore,
    freeMemoryRatio: overrides?.freeMemoryRatio ?? freeMemoryRatio,
    heavyLocalBusy,
    writePressureHigh,
    ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
  };
}

function isClosedState(state: string): boolean {
  return state === 'done' || state === 'cancelled';
}

function priorityScore(priority?: string): number {
  if (priority === 'urgent') return 4;
  if (priority === 'high') return 3;
  if (priority === 'normal') return 2;
  if (priority === 'low') return 1;
  return 2;
}

function hasOpenDependency(req: Requirement, reqById: Map<string, Requirement>): boolean {
  return (req.dependsOnRequirementIds ?? []).some((depId) => {
    const dep = reqById.get(depId);
    return Boolean(dep && !isClosedState(dep.state));
  });
}

export function compareRequirementsByUrgency(a: Requirement, b: Requirement, reqById: Map<string, Requirement>): number {
  const depDiff = Number(hasOpenDependency(a, reqById)) - Number(hasOpenDependency(b, reqById));
  if (depDiff !== 0) return depDiff;
  const prioDiff = priorityScore(b.priority) - priorityScore(a.priority);
  if (prioDiff !== 0) return prioDiff;
  const origA = effectiveRequirementOrigin(a);
  const origB = effectiveRequirementOrigin(b);
  const origRank = (o: string) => (o === 'user' ? 3 : o === 'acceptance_blocker' ? 2 : 1);
  const origDiff = origRank(origB) - origRank(origA);
  if (origDiff !== 0) return origDiff;
  return (b.updatedAt || '').localeCompare(a.updatedAt || '');
}

function sortRequirementsByUrgency(list: Requirement[], reqById: Map<string, Requirement>): Requirement[] {
  return [...list].sort((a, b) => compareRequirementsByUrgency(a, b, reqById));
}

function pickActiveProfileId(
  profiles: Map<string, BotExecutionProfile>,
  candidates: Array<string | undefined>,
): string | undefined {
  for (const id of candidates) {
    if (!id) continue;
    const prof = profiles.get(id);
    if (prof && prof.lifecycle !== 'archived') return prof.botId;
  }
  return undefined;
}

function findBestRunForBot(
  activeRuns: BotSessionRun[],
  botId: string,
  reqById?: Map<string, Requirement>,
): BotSessionRun | undefined {
  const matches = activeRuns
    .filter((r) => {
      if (r.botId !== botId) return false;
      if (reqById && r.activeRequirementId) {
        const bound = reqById.get(r.activeRequirementId);
        if (bound && (isClosedState(bound.state) || bound.verificationState === 'awaiting_verification')) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return matches[0];
}

function compactPrompt(header: string, body: string, footer: string, maxLength: number): string {
  const cap = Number.isFinite(maxLength) && maxLength >= 160 ? Math.floor(maxLength) : DEFAULT_MAX_PROMPT_LENGTH;
  const full = `${header} ${body} ${footer}`.replace(/\s+/g, ' ').trim();
  if (full.length <= cap) return full;
  const availBody = cap - header.length - footer.length - 3;
  if (availBody >= 24) {
    return `${header} ${body.slice(0, availBody - 1).trimEnd()}… ${footer}`;
  }
  const availHeader = cap - footer.length - 2;
  if (availHeader >= 24) {
    return `${header.slice(0, availHeader - 1).trimEnd()}… ${footer}`;
  }
  return full.slice(0, cap);
}

interface LaneCandidate {
  lane: BotDispatchLane;
  resourceProfile: BotResourceProfile;
  botId: string;
  targetRequirementId?: string | null;
  journeyTag?: string;
  score: number;
  reason: string;
}

function buildLanePrompt(input: {
  projectName: string;
  candidate: LaneCandidate;
  run?: BotSessionRun;
  stage?: BotProjectStage;
  funnel: BotLaneDispatchDecision['funnel'];
  hostPressure: HostResourceSnapshot;
  peerAccountCount: number;
  isFollowUp: boolean;
  round: number;
  maxLength: number;
}): string {
  const { projectName, candidate, run, stage, funnel, hostPressure, peerAccountCount, isFollowUp, round, maxLength } =
    input;
  const headerParts = [
    isFollowUp ? `继续推进项目「${projectName}」(同会话第${round}轮)` : `推进项目「${projectName}」`,
    `Lane:${candidate.lane}`,
    `Bot:${candidate.botId}`,
  ];
  if (run?.runId) headerParts.push(`BotRun:${run.runId}`);
  if (run?.activePhaseId) headerParts.push(`Phase:${run.activePhaseId}`);
  if (candidate.targetRequirementId) headerParts.push(`Req:${candidate.targetRequirementId}`);
  if (candidate.journeyTag) headerParts.push(`Journey:${candidate.journeyTag}`);
  const header = `${headerParts.join(' | ')}。`;

  const peerNote =
    peerAccountCount > 0 ? `并发分工：另有${peerAccountCount}个账号在其他轨道推进，专注本轨道勿冲突。` : '';

  const isPolishOnlyStage =
    stage === 'harden' || stage === 'beta_hardening' || stage === 'release_converge' || stage === 'maintenance';
  let body = '';
  if (candidate.lane === 'release') {
    const streak = funnel.releaseCleanAuditStreak ?? 0;
    const target = funnel.releaseCleanRoundsTarget ?? 3;
    if (funnel.releaseReadyToPackage) {
      body = `发布打包模式（挖 Bug 已达标 ${streak}/${target}）：代码冻结，执行打包与发布验收；若本版界面已改版，清理旧宣传图脚本与历史图后按最新 UI 批量重渲染商店宣传图，严禁继续扩项。`;
    } else {
      body = `发版挖 Bug 收敛模式（第 ${streak + 1}/${target} 轮，当前连续无阻塞 ${streak}/${target}）：严禁新功能扩展与大重构，仅基于现有功能深挖真实 Bug（P0/P1 就地修复并验证记 releaseAuditVerdict="bug_fixed" 归零重计；无缺陷或仅轻微问题记 "clean" / "trivial_only"），连续 ${target} 轮达标后再打包发布。`;
    }
  } else if (candidate.lane === 'triage') {
    const scopeRule = isPolishOnlyStage
      ? '当前处于收口/打磨阶段，仅将现有功能优化、缺陷修复与体验打磨切片晋升 ready，大型新功能延后至下一版；'
      : '把关联线索聚类合并成完整产品切片、淘汰碎微修、补齐验收标准与依赖后晋升 triageStage=ready；';
    body = `${peerNote}全程只读全局治理（inbox=${funnel.inboxCount}，用户需求=${funnel.userInboxCount}，ready=${funnel.readyCount}）：通盘审视当前版本全貌与现有需求，优先处理用户新需求，${scopeRule}`;
  } else if (candidate.lane === 'discover') {
    const journeyHint = candidate.journeyTag
      ? `本轮强制覆盖未充分审计旅程「${candidate.journeyTag}」`
      : '围绕核心端到端用户旅程做关联簇挖掘';
    const discoveryScope = isPolishOnlyStage
      ? '当前处于打磨期，仅审计现有功能的视觉溢出、排版冲突、计算错误、多模式边界与交互摩擦，严禁提出大型新功能；'
      : '从用户旅程/竞品心智/信息架构一次挖透上下游关联缺口，';
    body = `${peerNote}全程只读全局需求挖掘（AI未消化=${funnel.botDiscoveryOpenCount}/${funnel.discoveryBacklogCap}）：${journeyHint}，${discoveryScope}带 journeyTag 登记到 inbox 等全局治理；严禁挑局部单文件微修或补日志凑数，checkpoint 时记录 auditedJourney。`;
  } else if (candidate.lane === 'verify') {
    body = `${peerNote}独立视角验收（待验=${funnel.awaitingVerificationCount}）：对已交付切片按验收标准做端到端/UI/真实流程批量验收；全部通过则关单(verificationState=verified)，发现真缺陷记为 acceptance_blocker 高优回流，严禁扩项。`;
  } else if (candidate.lane === 'growth') {
    body = `${peerNote}推广与ASO持续学习轨道（默认只读learn，不强制每轮发帖）：先调 rh_context 关联已有推广/ASO记忆并在结束时提交 learning_feedback 持续训练排序头；用 growth_mode 确认本轮模式，优先研究目标端用户社区高互动帖特征、用 growth_ranks_record 记录关键词搜索排名、用 growth_competitor_keywords 反查竞品高排名词，按 hypothesis/validated/refuted 沉淀记忆；仅到期回采切 evaluate，冷却期满足且过敏感词/去AI味检查时低频直发非微信渠道（微信需人工审批、抖音不发、V2EX禁用、ASC关键词仅提提案）。`;
  } else if (candidate.lane === 'backfill') {
    const releaseLocked = stage === 'release_converge' || stage === 'maintenance';
    const pressureConstrained = hostPressure.heavyLocalBusy || hostPressure.writePressureHigh;
    const backfillReason = pressureConstrained
      ? `当前本机重构建/写轨受限(${hostPressure.reason || 'host_pressure'})`
      : `当前主写轨已由其他账号占用或暂不可写`;
    body = releaseLocked
      ? `${peerNote}${backfillReason}，发版冻结期自动切入零构建只读补位：仅做本版验收核对、已登记阻塞根因分析与回归证据整理，严禁扩项或启动新需求挖掘，避免空转。`
      : `${peerNote}${backfillReason}，自动切入零构建只读补位：先做 inbox 全局治理、未覆盖旅程走查或阻塞根因分析并沉淀结构化发现，避免空转。`;
  } else {
    const stageTag = stage ? `[${stage}]` : '';
    const polishRule = isPolishOnlyStage
      ? '当前处于打磨/发版前冻结期：只优化现有功能与修复阻塞，严禁扩项或自动提交商店审核；自行通过模拟器截图/单测/构建完成验证后及时提交，勿要求用户逐项手检。'
      : '整块交付用户可见闭环，同类根因一次全仓打包修完，严禁 10~30 行微切片；跑过快检后合入 main，需独立验收集齐证据设 verificationPending=true 或完成关单。';
    body = `${peerNote}${stageTag}仅消费 ready 池与阻塞缺陷(ready=${funnel.readyCount},active=${funnel.activeCount})：${polishRule}`;
  }

  const footer =
    '请先调 Forge MCP 同步 BotRun 与最新需求状态；本轮达标另起一行输出 TASK_STATUS: COMPLETE，阻塞输出 TASK_STATUS: BLOCKED。';
  return compactPrompt(header, body, footer, maxLength);
}

export function resolveNextBotLaneDispatch(
  controllerHome: string,
  repoId: string,
  projectName: string,
  options: ResolveBotLaneDispatchOptions = {},
): BotLaneDispatchDecision | null {
  const cleanRepoId = repoId.trim();
  if (!cleanRepoId) return null;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const maxLength = options.maxPromptLength ?? DEFAULT_MAX_PROMPT_LENGTH;
  const maxSessionRounds = options.maxSessionRounds ?? DEFAULT_MAX_SESSION_ROUNDS;
  const peerLaneCounts = new Map<BotDispatchLane, number>();
  for (const lane of options.peerLanes ?? []) {
    peerLaneCounts.set(lane, (peerLaneCounts.get(lane) ?? 0) + 1);
  }
  const peerLanes = new Set<BotDispatchLane>(peerLaneCounts.keys());
  const peerAccountCount = options.peerAccountCount ?? options.peerLanes?.length ?? 0;

  const hostPressure = sampleHostResourceSnapshot({
    ...options.hostPressure,
    ...(options.heavyLocalDeferred
      ? {
          heavyLocalBusy: true,
          reason: options.hostPressure?.reason
            ? `${options.hostPressure.reason}; heavy_local_deferred`
            : 'heavy_local_deferred',
        }
      : {}),
  });

  const policy = getBotRepoPolicy(controllerHome, cleanRepoId);
  const stageView = projectStagePolicy(controllerHome, cleanRepoId, now);
  const release = releaseScope(controllerHome, cleanRepoId);

  const allProfiles = listBotProfiles(controllerHome, { includeArchived: false });
  const profileMap = new Map(allProfiles.map((p) => [p.botId, p]));
  const activeRuns = listBotSessionRuns(controllerHome, { repoId: cleanRepoId, status: 'active', limit: 50 });

  const allReqs = listRequirements({ controllerHome }, 5000)
    .map((r) => r.value)
    .filter((r) => !r.archivedAt);
  const repoReqs = allReqs.filter((r) => r.repoId === cleanRepoId);
  const globalReqById = new Map(allReqs.map((r) => [r.requirementId, r]));

  const openReqs = repoReqs.filter((r) => !isClosedState(r.state));
  const inboxReqs = sortRequirementsByUrgency(
    openReqs.filter((r) => r.state === 'planned' && effectiveRequirementTriageStage(r) === 'inbox'),
    globalReqById,
  );
  const userInboxReqs = inboxReqs.filter((r) => effectiveRequirementOrigin(r) === 'user');
  const readyReqs = sortRequirementsByUrgency(
    openReqs.filter(
      (r) =>
        r.state === 'planned' &&
        effectiveRequirementTriageStage(r) === 'ready' &&
        !isRequirementDeferred(r, nowMs) &&
        !hasOpenDependency(r, globalReqById),
    ),
    globalReqById,
  );
  const activeWritableReqs = sortRequirementsByUrgency(
    openReqs.filter(
      (r) =>
        r.state === 'active' && r.verificationState !== 'awaiting_verification' && !isRequirementDeferred(r, nowMs),
    ),
    globalReqById,
  );
  const awaitingVerificationReqs = sortRequirementsByUrgency(
    openReqs.filter((r) => r.verificationState === 'awaiting_verification' && !isRequirementDeferred(r, nowMs)),
    globalReqById,
  );
  const acceptanceBlockerReqs = sortRequirementsByUrgency(
    openReqs.filter(
      (r) =>
        effectiveRequirementOrigin(r) === 'acceptance_blocker' &&
        r.verificationState !== 'awaiting_verification' &&
        !isRequirementDeferred(r, nowMs) &&
        !hasOpenDependency(r, globalReqById),
    ),
    globalReqById,
  );
  const botDiscoveryOpenCount = openReqs.filter((r) => effectiveRequirementOrigin(r) === 'bot_discovery').length;
  const discoveryBacklogCap = policy?.discoveryBacklogCap ?? DEFAULT_DISCOVERY_BACKLOG_CAP;
  const discoveryBackpressureActive = botDiscoveryOpenCount >= discoveryBacklogCap || readyReqs.length >= 10;

  const PLANNER_TRIAGE_COOLDOWN_MS = 10 * 60 * 1000;
  const completedRuns = listBotSessionRuns(controllerHome, { repoId: cleanRepoId, status: 'completed', limit: 30 });
  const recentlyTriagedReqIds = new Set<string>();
  for (const r of completedRuns) {
    if (r.botId !== 'product-planner' || r.outcome !== 'clean' || !r.activeRequirementId) continue;
    const finishedMs = Date.parse(r.completedAt || r.updatedAt || '');
    if (Number.isFinite(finishedMs) && nowMs - finishedMs >= 0 && nowMs - finishedMs < PLANNER_TRIAGE_COOLDOWN_MS) {
      recentlyTriagedReqIds.add(r.activeRequirementId);
    }
  }
  const eligibleInboxReqs = inboxReqs.filter(
    (r) => effectiveRequirementOrigin(r) === 'user' || !recentlyTriagedReqIds.has(r.requirementId),
  );

  const funnel: BotLaneDispatchDecision['funnel'] = {
    ...(stageView?.stage ? { stage: stageView.stage } : {}),
    inboxCount: inboxReqs.length,
    userInboxCount: userInboxReqs.length,
    readyCount: readyReqs.length,
    activeCount: activeWritableReqs.length,
    awaitingVerificationCount: awaitingVerificationReqs.length,
    acceptanceBlockerCount: acceptanceBlockerReqs.length,
    botDiscoveryOpenCount,
    discoveryBacklogCap,
    discoveryBackpressureActive,
    ...(stageView?.nextAuditJourney ? { nextAuditJourney: stageView.nextAuditJourney } : {}),
    ...(stageView?.releaseCleanAuditStreak !== undefined
      ? { releaseCleanAuditStreak: stageView.releaseCleanAuditStreak }
      : {}),
    ...(stageView?.releaseCleanRoundsTarget !== undefined
      ? { releaseCleanRoundsTarget: stageView.releaseCleanRoundsTarget }
      : {}),
    ...(stageView?.releaseReadyToPackage !== undefined
      ? { releaseReadyToPackage: stageView.releaseReadyToPackage }
      : {}),
  };

  // Release lock takes precedence over ordinary lane work-stealing.
  if (release?.mode === 'release') {
    const releaseRun = findBestRunForBot(activeRuns, RELEASE_MANAGER);
    const candidate: LaneCandidate = {
      lane: 'release',
      resourceProfile: 'heavy_local',
      botId: RELEASE_MANAGER,
      targetRequirementId: release.id,
      score: 1000,
      reason: 'release_lock_active',
    };
    const isFollowUp = Boolean(options.currentSession);
    const round = (options.currentSession?.round ?? 0) + 1;
    const resetCheck = evaluateSessionReset(options.currentSession, candidate, releaseRun, undefined, maxSessionRounds);
    return {
      lane: candidate.lane,
      resourceProfile: candidate.resourceProfile,
      botId: candidate.botId,
      ...(releaseRun ? { botRunId: releaseRun.runId, activePhaseId: releaseRun.activePhaseId } : {}),
      targetRequirementId: candidate.targetRequirementId,
      prompt: buildLanePrompt({
        projectName,
        candidate,
        run: releaseRun,
        stage: stageView?.stage,
        funnel,
        hostPressure,
        peerAccountCount,
        isFollowUp: isFollowUp && !resetCheck.resetSession,
        round,
        maxLength,
      }),
      promptSource: 'forge_lane_scheduler',
      ...resetCheck,
      score: candidate.score,
      reason: candidate.reason,
      funnel,
      hostPressure,
    };
  }

  const plannerBotId = pickActiveProfileId(profileMap, ['product-planner']);
  const discovererBotId = pickActiveProfileId(profileMap, ['product-discoverer']);
  const defaultBot = policy?.defaultBotId;
  const growthProfile = profileMap.get('growth-operator');
  const growthBotId =
    growthProfile &&
    growthProfile.lifecycle !== 'archived' &&
    (defaultBot === 'growth-operator' || (growthProfile.boundWorkspaceIds ?? []).includes(cleanRepoId))
      ? growthProfile.botId
      : undefined;
  const builderBotId = pickActiveProfileId(profileMap, [
    defaultBot && !['product-planner', 'product-discoverer', 'growth-operator', RELEASE_MANAGER].includes(defaultBot)
      ? defaultBot
      : undefined,
    'product-builder',
    'feature-builder',
    'product-dev',
    defaultBot && defaultBot !== 'growth-operator' ? defaultBot : undefined,
  ]);
  const verifierBotId = pickActiveProfileId(profileMap, ['qa-hardener', builderBotId]);

  if (!plannerBotId && !discovererBotId && !builderBotId && !verifierBotId && !growthBotId) {
    return null;
  }

  const builderRun = builderBotId ? findBestRunForBot(activeRuns, builderBotId, globalReqById) : undefined;
  const builderRunBlocked = Boolean(builderRun?.blockedReason);
  const blockedPlan = listBlockedRunsNeedingReadonlyBackfill(controllerHome, cleanRepoId, now);
  const candidates: LaneCandidate[] = [];

  // 1. P0: User inbox or batched inbox triage (zero_build_readonly)
  if (
    plannerBotId &&
    !peerLanes.has('triage') &&
    (userInboxReqs.length > 0 ||
      eligibleInboxReqs.length >= 2 ||
      (eligibleInboxReqs.length > 0 && readyReqs.length === 0))
  ) {
    const score = userInboxReqs.length > 0 ? 100 : eligibleInboxReqs.length >= 2 ? 86 : 79;
    candidates.push({
      lane: 'triage',
      resourceProfile: 'zero_build_readonly',
      botId: plannerBotId,
      targetRequirementId: (userInboxReqs[0] ?? eligibleInboxReqs[0])?.requirementId ?? null,
      score,
      reason: userInboxReqs.length > 0 ? 'user_inbox_priority_triage' : 'inbox_batch_global_triage',
    });
  }

  // 2. P0/P1: Acceptance blocker regression fix (light_write) — only outranks ready user work when itself urgent
  const topBlocker = acceptanceBlockerReqs[0];
  if (
    topBlocker &&
    !hostPressure.writePressureHigh &&
    !peerLanes.has('implement') &&
    (builderBotId || verifierBotId)
  ) {
    const blockerScore = topBlocker.priority === 'urgent' ? 96 : 87;
    candidates.push({
      lane: 'implement',
      resourceProfile: 'light_write',
      botId: (stageView?.stage === 'harden' ? verifierBotId : builderBotId) ?? builderBotId ?? verifierBotId!,
      targetRequirementId: topBlocker.requirementId,
      score: blockerScore,
      reason: 'acceptance_blocker_fix',
    });
  }

  // 3. P1: Independent Tier-2 verification (heavy_local)
  if (
    verifierBotId &&
    awaitingVerificationReqs.length > 0 &&
    !hostPressure.heavyLocalBusy &&
    !peerLanes.has('verify')
  ) {
    const score =
      stageView?.stage === 'harden'
        ? 94
        : awaitingVerificationReqs.length >= 2
          ? 89
          : readyReqs.length === 0 && activeWritableReqs.length === 0
            ? 88
            : 75;
    candidates.push({
      lane: 'verify',
      resourceProfile: 'heavy_local',
      botId: verifierBotId,
      targetRequirementId: awaitingVerificationReqs[0]!.requirementId,
      score,
      reason: 'independent_batch_verification',
    });
  }

  // 4. P1: Ready implementation (light_write)
  const nextImplReq = activeWritableReqs[0] ?? readyReqs[0];
  const hasReadyUserReq = Boolean(nextImplReq && effectiveRequirementOrigin(nextImplReq) === 'user');
  if (
    builderBotId &&
    !hostPressure.writePressureHigh &&
    !builderRunBlocked &&
    !peerLanes.has('implement') &&
    (nextImplReq || (!discovererBotId && !plannerBotId))
  ) {
    const score = hasReadyUserReq ? 92 : stageView?.stage === 'harden' ? 83 : 85;
    candidates.push({
      lane: 'implement',
      resourceProfile: 'light_write',
      botId: builderBotId,
      targetRequirementId: nextImplReq?.requirementId ?? builderRun?.activeRequirementId ?? null,
      score,
      reason: hasReadyUserReq ? 'user_ready_implementation' : 'ready_slice_implementation',
    });
  }

  // 5. P2: Coverage-guided clustered global discovery (zero_build_readonly)
  const stageBlocksDiscovery = stageView?.stage === 'release_converge' || stageView?.stage === 'maintenance';
  const peerDiscoverCount = peerLaneCounts.get('discover') ?? 0;
  if (
    discovererBotId &&
    !discoveryBackpressureActive &&
    !stageBlocksDiscovery &&
    peerDiscoverCount < MAX_PARALLEL_DISCOVER_LANES
  ) {
    const emptyPipeline =
      readyReqs.length === 0 &&
      activeWritableReqs.length === 0 &&
      inboxReqs.length === 0 &&
      awaitingVerificationReqs.length === 0;
    const isHardeningStage = stageView?.stage === 'harden' || stageView?.stage === 'beta_hardening';
    const score =
      stageView?.stage === 'discovery'
        ? 90
        : emptyPipeline
          ? 91
          : isHardeningStage
            ? 60
            : peerLanes.has('implement')
              ? 82
              : readyReqs.length <= 2
                ? 78
                : 68;
    candidates.push({
      lane: 'discover',
      resourceProfile: 'zero_build_readonly',
      botId: discovererBotId,
      targetRequirementId: null,
      journeyTag: stageView?.nextAuditJourney,
      score,
      reason: emptyPipeline ? 'empty_pipeline_clustered_discovery' : 'coverage_guided_global_discovery',
    });
  }

  // 5b. Growth + ASO continuous learning & low-frequency publishing lane (zero_build_readonly)
  if (growthBotId && !peerLanes.has('growth')) {
    const isPrimaryGrowthRepo = defaultBot === 'growth-operator';
    const devOccupiedOrBusy =
      peerLanes.has('implement') ||
      peerLanes.has('verify') ||
      hostPressure.heavyLocalBusy ||
      hostPressure.writePressureHigh;
    const idleOrMaintenance =
      stageView?.stage === 'maintenance' || (readyReqs.length === 0 && activeWritableReqs.length === 0);
    const score = isPrimaryGrowthRepo ? 95 : devOccupiedOrBusy ? 87 : idleOrMaintenance ? 86 : 74;
    candidates.push({
      lane: 'growth',
      resourceProfile: 'zero_build_readonly',
      botId: growthBotId,
      targetRequirementId: null,
      score,
      reason: isPrimaryGrowthRepo
        ? 'primary_growth_lane'
        : devOccupiedOrBusy
          ? 'concurrent_growth_learning_alongside_dev'
          : 'published_app_growth_aso_learning',
    });
  }

  // 6. Work-stealing readonly backfill when heavy/write lanes are blocked or unavailable
  if (
    candidates.length === 0 ||
    hostPressure.heavyLocalBusy ||
    hostPressure.writePressureHigh ||
    blockedPlan.candidates.length > 0
  ) {
    const safeDiscovererId = !discoveryBackpressureActive && !stageBlocksDiscovery ? discovererBotId : undefined;
    const plannerHasFreshWork = Boolean(plannerBotId && eligibleInboxReqs.length > 0);
    let backfillBotId = plannerHasFreshWork
      ? plannerBotId!
      : (safeDiscovererId ?? (plannerBotId && inboxReqs.length === 0 ? plannerBotId : undefined) ?? builderBotId!);
    if (blockedPlan.candidates.length > 0) {
      try {
        const spawned = ensureReadonlyBackfillForBlockedRuns(controllerHome, {
          repoId: cleanRepoId,
          maxParallelBackfills: DEFAULT_MAX_PARALLEL_BACKFILLS,
          now,
        });
        if (spawned.spawned[0]?.specialistId) {
          backfillBotId = spawned.spawned[0].specialistId;
        }
      } catch {
        // Fall back to existing readonly specialist
      }
    }
    const backfillTargetReqId = plannerHasFreshWork ? (eligibleInboxReqs[0]?.requirementId ?? null) : null;
    if (candidates.length === 0 || backfillTargetReqId !== null || backfillBotId !== plannerBotId) {
      candidates.push({
        lane: 'backfill',
        resourceProfile: 'zero_build_readonly',
        botId: backfillBotId,
        targetRequirementId: backfillTargetReqId,
        journeyTag: !stageBlocksDiscovery && !discoveryBackpressureActive ? stageView?.nextAuditJourney : undefined,
        score: candidates.length === 0 ? 64 : 60,
        reason:
          hostPressure.heavyLocalBusy || hostPressure.writePressureHigh
            ? 'host_pressure_readonly_steal'
            : 'blocked_writer_readonly_backfill',
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const chosen = candidates[0]!;
  const chosenRun = findBestRunForBot(activeRuns, chosen.botId, globalReqById);
  const chosenProfile = getBotProfile(controllerHome, chosen.botId);
  const directive = chosenProfile && chosenRun ? projectDirective(controllerHome, chosenProfile, chosenRun, now) : null;
  const resetCheck = evaluateSessionReset(
    options.currentSession,
    chosen,
    chosenRun,
    directive?.writePolicy,
    maxSessionRounds,
  );
  const isFollowUp = Boolean(options.currentSession) && !resetCheck.resetSession;
  const round = (options.currentSession?.round ?? 0) + 1;

  return {
    lane: chosen.lane,
    resourceProfile: chosen.resourceProfile,
    botId: chosen.botId,
    ...(chosenRun ? { botRunId: chosenRun.runId, activePhaseId: chosenRun.activePhaseId } : {}),
    targetRequirementId: chosen.targetRequirementId ?? chosenRun?.activeRequirementId ?? null,
    ...(chosen.journeyTag ? { journeyTag: chosen.journeyTag } : {}),
    prompt: buildLanePrompt({
      projectName,
      candidate: chosen,
      run: chosenRun,
      stage: stageView?.stage,
      funnel,
      hostPressure,
      peerAccountCount,
      isFollowUp,
      round,
      maxLength,
    }),
    promptSource: 'forge_lane_scheduler',
    ...resetCheck,
    score: chosen.score,
    reason: chosen.reason,
    funnel,
    hostPressure,
  };
}

function evaluateSessionReset(
  current: CurrentSessionContext | undefined,
  next: LaneCandidate,
  nextRun: BotSessionRun | undefined,
  nextWritePolicy: string | undefined,
  maxSessionRounds: number,
): { resetSession: boolean; resetReason?: string } {
  if (!current) return { resetSession: false };
  if (current.lane && current.lane !== next.lane) {
    return { resetSession: true, resetReason: `lane_perspective_switched:${current.lane}->${next.lane}` };
  }
  if (current.botId && current.botId !== next.botId) {
    return { resetSession: true, resetReason: `bot_switched:${current.botId}->${next.botId}` };
  }
  if (current.lane === 'implement' && nextWritePolicy === 'readonly') {
    return { resetSession: true, resetReason: 'write_to_readonly_perspective_reset' };
  }
  if (current.requirementId && next.targetRequirementId && current.requirementId !== next.targetRequirementId) {
    return {
      resetSession: true,
      resetReason: `requirement_switched:${current.requirementId}->${next.targetRequirementId}`,
    };
  }
  if (
    current.requirementId &&
    !next.targetRequirementId &&
    next.lane !== 'discover' &&
    next.lane !== 'triage' &&
    next.lane !== 'growth' &&
    next.lane !== 'assistant'
  ) {
    return { resetSession: true, resetReason: 'requirement_closed_reset' };
  }
  if ((current.round ?? 0) >= maxSessionRounds) {
    return { resetSession: true, resetReason: `max_session_rounds_reached:${current.round}` };
  }
  if (nextRun && (nextRun.consecutiveNoProgressTurns ?? 0) >= 2) {
    return { resetSession: true, resetReason: 'no_progress_context_reset' };
  }
  return { resetSession: false };
}
