import { projectDirective } from './cadence-engine';
import { DEFAULT_DISCOVERY_BACKLOG_CAP } from './stage';
import { getBotProfile, listBotSessionRuns } from './store';
import type {
  BotDispatchLane,
  BotLaneDispatchDecision,
  ResolveBotLaneDispatchOptions,
} from './lane-scheduler';
import { sampleHostResourceSnapshot } from './lane-scheduler';

const DEFAULT_MAX_PROMPT_LENGTH = 760;
const DEFAULT_MAX_SESSION_ROUNDS = 8;

/**
 * Resolves a dispatch decision for repo-less, cross-project assistant tasks
 * (e.g. `growth-operator` or future personal/operations assistants) without
 * requiring a code repository or requirement funnel.
 */
export function resolveAssistantLaneDispatch(
  controllerHome: string,
  taskName: string,
  botId: string,
  options: ResolveBotLaneDispatchOptions = {},
): BotLaneDispatchDecision | null {
  const cleanBotId = botId.trim();
  if (!cleanBotId) return null;
  const profile = getBotProfile(controllerHome, cleanBotId);
  if (!profile || profile.lifecycle === 'archived') return null;

  const now = options.now ?? new Date();
  const maxLength = options.maxPromptLength ?? DEFAULT_MAX_PROMPT_LENGTH;
  const maxSessionRounds = options.maxSessionRounds ?? DEFAULT_MAX_SESSION_ROUNDS;
  const peerAccountCount = options.peerAccountCount ?? options.peerLanes?.length ?? 0;
  const hostPressure = sampleHostResourceSnapshot({
    ...options.hostPressure,
    ...(options.heavyLocalDeferred ? { heavyLocalBusy: true } : {}),
  });

  const activeRuns = listBotSessionRuns(controllerHome, { botId: cleanBotId, status: 'active', limit: 20 });
  const chosenRun = activeRuns
    .filter((r) => !r.repoId)
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))[0];
  const lane: BotDispatchLane = cleanBotId === 'growth-operator' ? 'growth' : 'assistant';
  const current = options.currentSession;
  const resetSession = Boolean(
    current &&
      ((current.lane && current.lane !== lane) ||
        (current.botId && current.botId !== cleanBotId) ||
        (current.round ?? 0) >= maxSessionRounds ||
        (chosenRun && (chosenRun.consecutiveNoProgressTurns ?? 0) >= 2)),
  );
  const resetReason = !resetSession
    ? undefined
    : current?.lane && current.lane !== lane
      ? `lane_perspective_switched:${current.lane}->${lane}`
      : current?.botId && current.botId !== cleanBotId
        ? `bot_switched:${current.botId}->${cleanBotId}`
        : (current?.round ?? 0) >= maxSessionRounds
          ? `max_session_rounds_reached:${current?.round}`
          : 'no_progress_context_reset';
  const isFollowUp = Boolean(current) && !resetSession;
  const round = (current?.round ?? 0) + 1;
  const directive = chosenRun ? projectDirective(controllerHome, profile, chosenRun, now) : null;
  const displayName = taskName.trim() || cleanBotId;
  const headerParts = [
    isFollowUp ? `继续推进任务「${displayName}」(同会话第${round}轮)` : `推进任务「${displayName}」`,
    `Lane:${lane}`,
    `Bot:${cleanBotId}`,
  ];
  if (chosenRun?.runId) headerParts.push(`BotRun:${chosenRun.runId}`);
  if (chosenRun?.activePhaseId) headerParts.push(`Phase:${chosenRun.activePhaseId}`);
  const peerNote =
    peerAccountCount > 0 ? `并发分工：另有${peerAccountCount}个账号在其他轨道推进，专注本轨道勿冲突。` : '';
  const profileMandate = (directive?.objective || profile.roleSummary || '').trim().slice(0, 160);
  const mandateNote = profileMandate ? `当前目标：${profileMandate}。` : '';
  const body =
    lane === 'growth'
      ? `${peerNote}${mandateNote}自主增长决策轨道：以 Bot Profile 为唯一规则源，先调 rh_context 召回记忆并结合最新实盘/外部数据自主判断当前最高回报的 1 件事，可随时通过 targetPhaseId 自由切换阶段（调研/策略/执行/复盘）或拆分并行子任务，按需调用 growth_ranks_record 与 growth_competitor_keywords；结束后回报 learning_feedback 训练排序头。`
      : `${peerNote}${mandateNote}独立助手自主轨道：先调 rh_context 检索跨项目与个人记忆，以 Bot Profile 为唯一规则源自主判断最佳工作方式(${directive?.writePolicy ?? 'open'})，必要时通过 targetPhaseId 随时切换阶段或并行推进；结束时回传 learning_feedback 并沉淀可复用记忆。`;
  const footer =
    '请先调 Forge MCP 同步 BotRun 状态；由你自主判断并随时切换阶段推进，本轮达标另起一行输出 TASK_STATUS: COMPLETE，阻塞输出 TASK_STATUS: BLOCKED。';
  const full = `${headerParts.join(' | ')}。 ${body} ${footer}`.replace(/\s+/g, ' ').trim();
  const prompt = full.length <= maxLength ? full : `${full.slice(0, maxLength - 1).trimEnd()}…`;

  return {
    lane,
    resourceProfile: 'zero_build_readonly',
    botId: cleanBotId,
    ...(chosenRun ? { botRunId: chosenRun.runId, activePhaseId: chosenRun.activePhaseId } : {}),
    targetRequirementId: null,
    prompt,
    promptSource: 'forge_lane_scheduler',
    resetSession,
    ...(resetReason ? { resetReason } : {}),
    score: lane === 'growth' ? 90 : 88,
    reason: lane === 'growth' ? 'standalone_growth_assistant_task' : 'standalone_assistant_task',
    funnel: {
      inboxCount: 0,
      userInboxCount: 0,
      readyCount: 0,
      activeCount: 0,
      awaitingVerificationCount: 0,
      acceptanceBlockerCount: 0,
      botDiscoveryOpenCount: 0,
      discoveryBacklogCap: DEFAULT_DISCOVERY_BACKLOG_CAP,
      discoveryBackpressureActive: false,
    },
    hostPressure,
  };
}
