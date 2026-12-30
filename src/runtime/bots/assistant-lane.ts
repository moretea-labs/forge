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
  const body =
    lane === 'growth'
      ? `${peerNote}无仓库独立推广与ASO助手轨道：先读 ledger/growth-assistant-tasks.json 与 growth-ledger.json 并调 rh_context 关联记忆，结束时提交 learning_feedback 持续训练排序头；用 growth_mode 决定 learn/evaluate/act，定期用 growth_ranks_record 与 growth_competitor_keywords 做ASO分析，主动逐项尝试已记录推广方式与积压草稿，自主安排夜间录制TempoVela节拍器洞箫视频发布（内置曲库录完后探索导入更多曲谱继续录）；微信需逐篇审批、抖音不发、V2EX禁用、ASC关键词仅提提案。`
      : `${peerNote}独立助手任务轨道（不依赖单一代码仓库）：先调 rh_context 检索跨项目与个人记忆上下文，按当前助手指令(${directive?.writePolicy ?? 'readonly'})推进任务；结束时回传 learning_feedback 持续训练认知排序头，并将可复用经验沉淀为记忆。`;
  const footer =
    '请先调 Forge MCP 同步 BotRun 状态；本轮达标另起一行输出 TASK_STATUS: COMPLETE，阻塞输出 TASK_STATUS: BLOCKED。';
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
