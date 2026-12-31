import { resolveAssistantLaneDispatch } from '../bots/assistant-lane';
import { applyAutoStageTransition, retireIdleUnboundRuns } from '../bots/stage';
import { listBotProfiles } from '../bots/store';
import {
  resolveNextBotLaneDispatch,
  type BotDispatchLane,
  type BotLaneDispatchDecision,
  type BotResourceProfile,
  type HostResourceSnapshot,
} from '../bots/lane-scheduler';

export function buildLaneLeaseFields(decision: BotLaneDispatchDecision) {
  return {
    lane: decision.lane,
    resourceProfile: decision.resourceProfile,
    botId: decision.botId,
    ...(decision.botRunId ? { botRunId: decision.botRunId } : {}),
    targetRequirementId: decision.targetRequirementId ?? null,
    ...(decision.journeyTag ? { journeyTag: decision.journeyTag } : {}),
    ...(decision.playbookId ? { playbookId: decision.playbookId } : {}),
    ...(decision.conductorDecisionId ? { conductorDecisionId: decision.conductorDecisionId } : {}),
    ...(decision.conductorUnitId ? { conductorUnitId: decision.conductorUnitId } : {}),
  };
}

export function buildLaneAssignmentFields(decision: BotLaneDispatchDecision) {
  return {
    promptSource: decision.promptSource,
    ...buildLaneLeaseFields(decision),
    resetSession: decision.resetSession,
    ...(decision.resetReason ? { resetReason: decision.resetReason } : {}),
  };
}
export type DispatchExecutorType = 'chrome_gemini' | 'cli' | 'api' | string;

export interface DispatchProject {
  id: string;
  name: string;
  aliases?: string[];
  connectorName?: string;
  status: 'ready' | 'running' | 'queued' | 'completed';
  priority: number;
  repositoryId?: string;
  /** Optional bot id for repo-less, cross-project assistant tasks (e.g. growth-operator). */
  botId?: string;
  releaseMode?: string;
  rootPath?: string;
  lastSummary?: string;
  lastUpdatedAt?: number;
}

export interface DispatchLease {
  leaseId: string;
  projectId: string;
  projectName: string;
  executorId: string;
  executorType: DispatchExecutorType;
  workerId: string;
  accountId: string;
  authUserIndex: number;
  status: 'active';
  /** Exact work holds its existing reservation until a trusted effect authority reconciles it. */
  exactWorkPendingReceipt?: true;
  acquiredAt: number;
  renewedAt: number;
  expiresAt: number;
  conversationUrl?: string;
  requireForge: boolean;
  forgeConnectorName?: string;
  lane?: BotDispatchLane;
  resourceProfile?: BotResourceProfile;
  botId?: string;
  botRunId?: string;
  targetRequirementId?: string | null;
  journeyTag?: string;
  playbookId?: string;
  conductorDecisionId?: string;
  conductorUnitId?: string;
}

export interface DispatchFollowUpRequest {
  protocolVersion?: string;
  executorId?: string;
  leaseId?: string;
  projectId?: string;
  accountId?: string;
  botId?: string;
  botRunId?: string;
  lane?: BotDispatchLane;
  targetRequirementId?: string | null;
  round?: number;
  lastSummary?: string;
  now?: number;
}

export interface DispatchFollowUpResponse {
  ok: boolean;
  action: 'followup' | 'reset_session' | 'wait';
  reason?: string;
  resetReason?: string;
  prompt?: string;
  promptSource?: 'forge_lane_scheduler' | 'forge_conductor';
  lane?: BotDispatchLane;
  resourceProfile?: BotResourceProfile;
  botId?: string;
  botRunId?: string;
  targetRequirementId?: string | null;
  journeyTag?: string;
  playbookId?: string;
  conductorDecisionId?: string;
  conductorUnitId?: string;
}

export const HEAVY_LOCAL_DEFER_MS = 5 * 60 * 1000;

export function hasHostPressureSignal(text: string): boolean {
  return /\b(HOST_RESOURCE_PRESSURE|cpu_overloaded|heavy_local_busy|resource_pressure)\b/i.test(text);
}

export function normalizeProjectKeyHelper(value: string): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeStringListHelper(values?: string[]): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeRootPathKey(value?: string): string {
  return String(value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

function isOpaqueGeneratedProjectId(id: string): boolean {
  return /^(?:project|repo)_[a-f0-9]{12,}$/i.test(id);
}

function hasRepoMetadata(proj: DispatchProject): boolean {
  return Boolean(String(proj.repositoryId || '').trim() || normalizeRootPathKey(proj.rootPath));
}

function hasConflictingRepoMetadata(a: DispatchProject, b: DispatchProject): boolean {
  const repoA = String(a.repositoryId || '').trim();
  const repoB = String(b.repositoryId || '').trim();
  if (repoA && repoB && repoA !== repoB) return true;
  const pathA = normalizeRootPathKey(a.rootPath);
  const pathB = normalizeRootPathKey(b.rootPath);
  return Boolean(pathA && pathB && pathA !== pathB);
}

export function collectProjectLookupKeys(proj: DispatchProject): string[] {
  const keys = new Set<string>();
  const add = (raw?: string) => {
    const norm = normalizeProjectKeyHelper(raw || '');
    if (norm) keys.add(norm);
  };
  add(proj.id);
  add(proj.name);
  for (const alias of proj.aliases ?? []) add(alias);
  return [...keys];
}

function projectsRepresentSameTarget(a: DispatchProject, b: DispatchProject): boolean {
  if (hasConflictingRepoMetadata(a, b)) return false;
  if (a.id === b.id) return true;
  const repoA = String(a.repositoryId || '').trim();
  const repoB = String(b.repositoryId || '').trim();
  if (repoA && repoB && repoA === repoB) return true;
  const pathA = normalizeRootPathKey(a.rootPath);
  const pathB = normalizeRootPathKey(b.rootPath);
  if (pathA && pathB && pathA === pathB) return true;
  const keysA = new Set(collectProjectLookupKeys(a));
  return collectProjectLookupKeys(b).some((keyB) => keysA.has(keyB));
}

function pickCanonicalProject(a: DispatchProject, b: DispatchProject): [DispatchProject, DispatchProject] {
  const aHasRepo = hasRepoMetadata(a);
  const bHasRepo = hasRepoMetadata(b);
  if (aHasRepo !== bHasRepo) return aHasRepo ? [a, b] : [b, a];
  const aOpaque = isOpaqueGeneratedProjectId(a.id);
  const bOpaque = isOpaqueGeneratedProjectId(b.id);
  if (aOpaque !== bOpaque) return aOpaque ? [b, a] : [a, b];
  return [a, b];
}

function mergeDispatchProjects(a: DispatchProject, b: DispatchProject): DispatchProject {
  const [primary, secondary] = pickCanonicalProject(a, b);
  const mergedAliases = normalizeStringListHelper([
    ...(primary.aliases ?? []),
    ...(secondary.aliases ?? []),
    secondary.id,
    secondary.name,
    primary.name,
  ]).filter((alias) => normalizeProjectKeyHelper(alias) !== primary.id);
  const aUpdated = Number(a.lastUpdatedAt) || 0;
  const bUpdated = Number(b.lastUpdatedAt) || 0;
  const latestSummary =
    bUpdated > aUpdated
      ? (b.lastSummary ?? a.lastSummary)
      : aUpdated > bUpdated
        ? (a.lastSummary ?? b.lastSummary)
        : (primary.lastSummary ?? secondary.lastSummary);
  const latestUpdatedAt = Math.max(aUpdated, bUpdated) || undefined;
  return {
    ...secondary,
    ...primary,
    id: primary.id,
    name: primary.name || secondary.name || primary.id,
    ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
    connectorName: primary.connectorName || secondary.connectorName || 'Forge MCP',
    priority: Math.max(
      Number.isFinite(primary.priority) ? primary.priority : 10,
      Number.isFinite(secondary.priority) ? secondary.priority : 10,
    ),
    ...(primary.repositoryId || secondary.repositoryId
      ? { repositoryId: primary.repositoryId || secondary.repositoryId }
      : {}),
    ...(primary.botId || secondary.botId ? { botId: primary.botId || secondary.botId } : {}),
    ...(primary.rootPath || secondary.rootPath ? { rootPath: primary.rootPath || secondary.rootPath } : {}),
    ...(latestSummary !== undefined ? { lastSummary: latestSummary } : {}),
    ...(latestUpdatedAt !== undefined ? { lastUpdatedAt: latestUpdatedAt } : {}),
  };
}

export function canonicalizeProjectCatalog(discovered: DispatchProject[]): DispatchProject[] {
  const merged: DispatchProject[] = [];
  for (const proj of discovered) {
    const id = normalizeProjectKeyHelper(proj.id || proj.name);
    if (!id) continue;
    const aliases = normalizeStringListHelper(proj.aliases);
    let current: DispatchProject = {
      ...proj,
      id,
      name: String(proj.name || id),
      ...(aliases.length > 0 ? { aliases } : {}),
      priority: Number.isFinite(proj.priority) ? proj.priority : 10,
    };
    const nextMerged: DispatchProject[] = [];
    for (const existing of merged) {
      if (projectsRepresentSameTarget(existing, current)) current = mergeDispatchProjects(existing, current);
      else nextMerged.push(existing);
    }
    nextMerged.push(current);
    merged.length = 0;
    merged.push(...nextMerged);
  }
  return merged;
}

const REPO_SCOPED_BUILTIN_BOT_IDS = new Set([
  'mocha',
  'product-builder',
  'qa-hardener',
  'product-planner',
  'product-discoverer',
  'release-manager',
  'feature-builder',
  'product-dev',
  'bug-hunter',
  'forge-core-dev',
]);

/**
 * Discovers repo-less standalone assistant tasks (such as `growth-operator` and
 * future personal/operations assistants) so ForgeExecutorDispatcher can schedule
 * them alongside repository projects without binding them to a Git repository.
 */
export function discoverStandaloneAssistantProjects(controllerHome?: string): DispatchProject[] {
  if (!controllerHome) return [];
  try {
    const out: DispatchProject[] = [];
    for (const profile of listBotProfiles(controllerHome)) {
      if (!profile || profile.lifecycle === 'archived') continue;
      if (profile.tier !== 'assistant') continue;
      if (REPO_SCOPED_BUILTIN_BOT_IDS.has(profile.botId)) continue;
      if (profile.defaultRepoId) continue;
      if ((profile.boundWorkspaceIds ?? []).length > 0) continue;
      const id = normalizeProjectKeyHelper(profile.botId);
      if (!id) continue;
      const aliases = normalizeStringListHelper([profile.botId, `assistant-${profile.botId}`, profile.name]);
      out.push({
        id,
        name: profile.name || profile.botId,
        ...(aliases.length > 0 ? { aliases } : {}),
        connectorName: 'Forge MCP',
        status: 'ready',
        priority: profile.botId === 'growth-operator' ? 15 : 10,
        botId: profile.botId,
      });
    }
    return out;
  } catch {
    return [];
  }
}

const AUTONOMOUS_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const lastAutonomousReconcileAt = new Map<string, number>();

export function resetAutonomousReconcileThrottleForTests(): void {
  lastAutonomousReconcileAt.clear();
}

/**
 * Lightweight, throttled repo state hygiene executed on top-level autopilot ticks
 * so post-submit release exits and idle/orphaned run cleanup stay fresh even
 * without an active bot checkpoint.
 */
function reconcileRepoAutonomousState(controllerHome: string, repoId: string, nowMs: number): void {
  const key = `${controllerHome}::${repoId}`;
  const last = lastAutonomousReconcileAt.get(key);
  if (last !== undefined && nowMs >= last && nowMs - last < AUTONOMOUS_RECONCILE_INTERVAL_MS) {
    return;
  }
  lastAutonomousReconcileAt.set(key, nowMs);
  const nowDate = new Date(nowMs);
  try {
    applyAutoStageTransition(controllerHome, repoId, nowDate);
  } catch {
    // Non-blocking: dispatch must proceed even if optional stage transition fails.
  }
  try {
    retireIdleUnboundRuns(controllerHome, repoId, { now: nowDate });
  } catch {
    // Non-blocking: stale run cleanup must not interrupt scheduling.
  }
}

export function collectPeerProjectContext(
  leases: readonly DispatchLease[],
  matchesProject: (lease: DispatchLease) => boolean,
  excludeLeaseId?: string,
): { peerLanes: BotDispatchLane[]; activeConductorUnitIds: string[] } {
  const peerLanes: BotDispatchLane[] = [];
  const activeConductorUnitIds: string[] = [];
  for (const l of leases) {
    if (excludeLeaseId && l.leaseId === excludeLeaseId) continue;
    if (!matchesProject(l)) continue;
    if (l.lane) peerLanes.push(l.lane);
    if (l.conductorUnitId) activeConductorUnitIds.push(l.conductorUnitId);
  }
  return { peerLanes, activeConductorUnitIds };
}

export function resolveLaneForAssignment(input: {
  controllerHome?: string;
  project: DispatchProject;
  peerLanes: BotDispatchLane[];
  activeConductorUnitIds?: string[];
  peerAccountCount: number;
  hostPressure?: Partial<HostResourceSnapshot>;
  heavyLocalDeferred: boolean;
  now: number;
}) {
  if (!input.controllerHome) return null;
  if (!input.project.repositoryId) {
    if (!input.project.botId) return null;
    return resolveAssistantLaneDispatch(
      input.controllerHome,
      input.project.name || input.project.id,
      input.project.botId,
      {
        peerLanes: input.peerLanes,
        peerAccountCount: input.peerAccountCount,
        hostPressure: input.hostPressure,
        heavyLocalDeferred: input.heavyLocalDeferred,
        now: new Date(input.now),
      },
    );
  }
  reconcileRepoAutonomousState(input.controllerHome, input.project.repositoryId, input.now);
  return resolveNextBotLaneDispatch(
    input.controllerHome,
    input.project.repositoryId,
    input.project.name || input.project.id,
    {
      peerLanes: input.peerLanes,
      activeConductorUnitIds: input.activeConductorUnitIds,
      peerAccountCount: input.peerAccountCount,
      hostPressure: input.hostPressure,
      heavyLocalDeferred: input.heavyLocalDeferred,
      now: new Date(input.now),
    },
  );
}

export function evaluateLeaseFollowUp(input: {
  controllerHome?: string;
  lease: DispatchLease;
  project: DispatchProject;
  peerLanes: BotDispatchLane[];
  activeConductorUnitIds?: string[];
  hostPressure?: Partial<HostResourceSnapshot>;
  heavyLocalDeferred: boolean;
  leaseTtlMs: number;
  request: DispatchFollowUpRequest;
  now: number;
}): { response: DispatchFollowUpResponse; mutatedLease: boolean } {
  const {
    controllerHome,
    lease,
    project,
    peerLanes,
    activeConductorUnitIds,
    hostPressure,
    heavyLocalDeferred,
    leaseTtlMs,
    request,
    now,
  } = input;
  const summarySignal = String(request.lastSummary || '');
  if (!controllerHome || !project.repositoryId) {
    const assistantBotId = request.botId ?? lease.botId ?? project.botId;
    if (controllerHome && assistantBotId) {
      const assistantDecision = resolveAssistantLaneDispatch(
        controllerHome,
        project.name || project.id,
        assistantBotId,
        {
          peerLanes,
          peerAccountCount: peerLanes.length,
          hostPressure,
          heavyLocalDeferred,
          currentSession: {
            botId: assistantBotId,
            botRunId: request.botRunId ?? lease.botRunId,
            lane: request.lane ?? lease.lane,
            round: Number.isInteger(request.round) ? request.round : 1,
            lastSummary: summarySignal,
          },
          now: new Date(now),
        },
      );
      if (assistantDecision) {
        if (assistantDecision.resetSession) {
          return {
            response: {
              ok: true,
              action: 'reset_session',
              resetReason: assistantDecision.resetReason ?? 'perspective_changed',
              lane: assistantDecision.lane,
              resourceProfile: assistantDecision.resourceProfile,
              botId: assistantDecision.botId,
              ...(assistantDecision.botRunId ? { botRunId: assistantDecision.botRunId } : {}),
              targetRequirementId: null,
            },
            mutatedLease: false,
          };
        }
        lease.renewedAt = now;
        lease.expiresAt = now + leaseTtlMs;
        lease.lane = assistantDecision.lane;
        lease.resourceProfile = assistantDecision.resourceProfile;
        lease.botId = assistantDecision.botId;
        if (assistantDecision.botRunId) lease.botRunId = assistantDecision.botRunId;
        lease.targetRequirementId = null;
        return {
          response: {
            ok: true,
            action: 'followup',
            prompt: assistantDecision.prompt,
            promptSource: assistantDecision.promptSource,
            lane: assistantDecision.lane,
            resourceProfile: assistantDecision.resourceProfile,
            botId: assistantDecision.botId,
            ...(assistantDecision.botRunId ? { botRunId: assistantDecision.botRunId } : {}),
            targetRequirementId: null,
          },
          mutatedLease: true,
        };
      }
    }
    const round = Number.isInteger(request.round) && (request.round ?? 0) > 0 ? request.round! : 1;
    if (round >= 6) {
      return {
        response: { ok: true, action: 'reset_session', resetReason: 'max_session_rounds_reached' },
        mutatedLease: false,
      };
    }
    return {
      response: {
        ok: true,
        action: 'followup',
        prompt: `继续推进「${project.name || project.id}」当前阶段目标（同会话第 ${round + 1} 轮）：基于最新仓库状态完成下一步核心改动并验证；完成请输出 TASK_STATUS: COMPLETE。`,
      },
      mutatedLease: false,
    };
  }

  reconcileRepoAutonomousState(controllerHome, project.repositoryId, now);
  const decision = resolveNextBotLaneDispatch(controllerHome, project.repositoryId, project.name || project.id, {
    peerLanes,
    activeConductorUnitIds,
    peerAccountCount: peerLanes.length,
    hostPressure,
    heavyLocalDeferred,
    currentSession: {
      botId: request.botId ?? lease.botId,
      botRunId: request.botRunId ?? lease.botRunId,
      lane: request.lane ?? lease.lane,
      requirementId:
        request.targetRequirementId !== undefined ? request.targetRequirementId : lease.targetRequirementId,
      round: Number.isInteger(request.round) ? request.round : 1,
      lastSummary: summarySignal,
    },
    now: new Date(now),
  });

  if (!decision) {
    return { response: { ok: true, action: 'reset_session', resetReason: 'no_lane_decision' }, mutatedLease: false };
  }
  if (decision.resetSession) {
    return {
      response: {
        ok: true,
        action: 'reset_session',
        resetReason: decision.resetReason ?? 'perspective_changed',
        lane: decision.lane,
        resourceProfile: decision.resourceProfile,
        botId: decision.botId,
        ...(decision.botRunId ? { botRunId: decision.botRunId } : {}),
        targetRequirementId: decision.targetRequirementId ?? null,
        ...(decision.journeyTag ? { journeyTag: decision.journeyTag } : {}),
      },
      mutatedLease: false,
    };
  }

  lease.renewedAt = now;
  lease.expiresAt = now + leaseTtlMs;
  lease.lane = decision.lane;
  lease.resourceProfile = decision.resourceProfile;
  lease.botId = decision.botId;
  if (decision.botRunId) lease.botRunId = decision.botRunId;
  lease.targetRequirementId = decision.targetRequirementId ?? null;
  if (decision.journeyTag) lease.journeyTag = decision.journeyTag;
  if (decision.playbookId) lease.playbookId = decision.playbookId;
  if (decision.conductorDecisionId) lease.conductorDecisionId = decision.conductorDecisionId;
  if (decision.conductorUnitId) lease.conductorUnitId = decision.conductorUnitId;

  return {
    response: {
      ok: true,
      action: 'followup',
      prompt: decision.prompt,
      promptSource: decision.promptSource,
      lane: decision.lane,
      resourceProfile: decision.resourceProfile,
      botId: decision.botId,
      ...(decision.botRunId ? { botRunId: decision.botRunId } : {}),
      targetRequirementId: decision.targetRequirementId ?? null,
      ...(decision.journeyTag ? { journeyTag: decision.journeyTag } : {}),
      ...(decision.playbookId ? { playbookId: decision.playbookId } : {}),
      ...(decision.conductorDecisionId ? { conductorDecisionId: decision.conductorDecisionId } : {}),
      ...(decision.conductorUnitId ? { conductorUnitId: decision.conductorUnitId } : {}),
    },
    mutatedLease: true,
  };
}
