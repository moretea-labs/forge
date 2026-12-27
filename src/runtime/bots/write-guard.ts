import { releaseAllows } from './release';
import { projectStagePolicy } from './stage';
import { matchPathPattern } from './gate-telemetry';
import {
  getBotProfile,
  getBotRepoPolicy,
  listBotProfiles,
  listBotSessionRuns,
  readBotSessionRun,
  writeBotSessionRun,
} from './store';
import type { BotEnforcementMode, BotPhaseWritePolicy } from './types';

export interface BotWriteGuardInput {
  controllerHome: string;
  botRunId?: string;
  repoId?: string;
  targetPaths?: string[];
  isMutating?: boolean;
  operation: 'direct_edit' | 'execute_command';
}

export interface BotWriteGuardResult {
  allowed: boolean;
  phaseId?: string;
  writePolicy?: BotPhaseWritePolicy;
  hasWritePhase?: boolean;
  phaseMap?: string[];
  enforcementMode?: BotEnforcementMode;
  suggestedBotIds?: string[];
  reasons: string[];
  warnings: string[];
  violatedPaths: string[];
}

export interface RequirementExclusivityInput {
  repoId?: string;
  requirementId?: string | null;
  /** Run ID(s) exempt from conflict checks (e.g. current run or handoff source run). */
  excludeRunIds?: string[];
  /** @deprecated Prefer excludeRunIds; kept for single-ID convenience. */
  excludeRunId?: string;
  /** Incoming run's write policy. Readonly runs never conflict with active writers. */
  incomingWritePolicy?: BotPhaseWritePolicy;
  /** If set, active runs older than this idle threshold are treated as stale and skipped. */
  staleAfterMinutes?: number;
  /** If true, releases conflicting active run locks instead of throwing. */
  forceTakeover?: boolean;
  now?: Date;
}

export function assertRequirementExclusive(
  controllerHome: string,
  input: RequirementExclusivityInput,
): { releasedRunIds: string[] } {
  const repoId = input.repoId?.trim();
  const requirementId = input.requirementId?.trim();
  if (!repoId || !requirementId) return { releasedRunIds: [] };
  if (input.incomingWritePolicy === 'readonly') return { releasedRunIds: [] };

  const excluded = new Set<string>(
    [...(input.excludeRunIds ?? []), ...(input.excludeRunId ? [input.excludeRunId] : [])]
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const nowMs = (input.now ?? new Date()).getTime();
  const staleMs =
    typeof input.staleAfterMinutes === 'number' &&
    Number.isFinite(input.staleAfterMinutes) &&
    input.staleAfterMinutes > 0
      ? input.staleAfterMinutes * 60_000
      : null;

  const activeRuns = listBotSessionRuns(controllerHome, {
    repoId,
    status: 'active',
    unbounded: true,
  });
  const releasedRunIds: string[] = [];

  for (const run of activeRuns) {
    if (excluded.has(run.runId)) continue;
    if (run.activeRequirementId !== requirementId) continue;
    const bot = getBotProfile(controllerHome, run.botId);
    const phases = bot?.cadencePolicy?.phases ?? [];
    const phase = phases[run.activePhaseIndex] ?? phases[0];
    if (phase?.writePolicy === 'readonly') continue;

    if (staleMs !== null) {
      const updatedMs = Date.parse(run.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs >= staleMs) {
        continue;
      }
    }

    if (input.forceTakeover === true) {
      run.activeRequirementId = null;
      run.blockedReason = 'manual';
      run.updatedAt = (input.now ?? new Date()).toISOString();
      writeBotSessionRun(controllerHome, run);
      releasedRunIds.push(run.runId);
      continue;
    }

    throw new Error(
      `BOT_REQUIREMENT_ALREADY_ACTIVE: ${requirementId} is already owned by ${run.runId} (bot=${run.botId})`,
    );
  }
  return { releasedRunIds };
}

/**
 * Thin-kernel write guard:
 * - Hard blocks ONLY `readonly` phase mutations and explicit `denyPathPatterns`.
 * - `allowedPaths` is a soft scope warning (never breaks Agent Loop).
 * - Mechanical file concurrency is delegated entirely to Forge's atomic CAS + write leases.
 */
export function evaluateBotWriteGuard(input: BotWriteGuardInput): BotWriteGuardResult {
  const runId = typeof input.botRunId === 'string' ? input.botRunId.trim() : '';
  const targetPaths = Array.isArray(input.targetPaths)
    ? Array.from(new Set(input.targetPaths.map((p) => p.trim()).filter(Boolean)))
    : [];

  if (!runId) {
    if (input.isMutating === false) {
      return { allowed: true, reasons: [], warnings: [], violatedPaths: [] };
    }
    const cleanRepoId = typeof input.repoId === 'string' ? input.repoId.trim() : '';
    if (!cleanRepoId) {
      return { allowed: true, reasons: [], warnings: [], violatedPaths: [] };
    }
    const repoPolicy = getBotRepoPolicy(input.controllerHome, cleanRepoId);
    if (!repoPolicy || repoPolicy.enforcementMode === 'off') {
      return {
        allowed: true,
        enforcementMode: 'off',
        reasons: [],
        warnings: [],
        violatedPaths: [],
      };
    }

    const defaultProfile = repoPolicy.defaultBotId
      ? getBotProfile(input.controllerHome, repoPolicy.defaultBotId)
      : null;
    const activeDefaultBotId =
      repoPolicy.defaultBotId && defaultProfile?.lifecycle !== 'archived'
        ? repoPolicy.defaultBotId
        : undefined;
    const boundBots = listBotProfiles(input.controllerHome, { includeArchived: false })
      .filter((bot) => bot.defaultRepoId === cleanRepoId || Boolean(bot.boundWorkspaceIds?.includes(cleanRepoId)))
      .map((bot) => bot.botId);
    const suggestedBotIds = Array.from(
      new Set([...(activeDefaultBotId ? [activeDefaultBotId] : []), ...boundBots]),
    );
    const botHint = suggestedBotIds.length > 0 ? ` Suggested bot_id(s): ${suggestedBotIds.join(', ')}.` : '';

    if (repoPolicy.enforcementMode === 'strict') {
      return {
        allowed: false,
        enforcementMode: 'strict',
        suggestedBotIds,
        reasons: [
          `BOT_SESSION_REQUIRED: repo ${cleanRepoId} enforces specialist workflow governance (strict). Call bot.control(action="session_open", bot_id=..., repo_id="${cleanRepoId}") first to bind this MCP session (or pass bot_run_id explicitly).${botHint}`,
        ],
        warnings: [],
        violatedPaths: targetPaths,
      };
    }

    return {
      allowed: true,
      enforcementMode: 'advisory',
      suggestedBotIds,
      reasons: [],
      warnings: [
        `BOT_SESSION_ADVISORY: repo ${cleanRepoId} recommends specialist workflow governance (advisory). Call bot.control(action="session_open", bot_id=..., repo_id="${cleanRepoId}") to bind this MCP session.${botHint}`,
      ],
      violatedPaths: [],
    };
  }

  const run = readBotSessionRun(input.controllerHome, runId);
  if (!run) {
    return {
      allowed: false,
      reasons: [`BOT_WRITE_GUARD_RUN_NOT_FOUND: ${runId}`],
      warnings: [],
      violatedPaths: [],
    };
  }
  if (run.status !== 'active') {
    return {
      allowed: false,
      reasons: [`BOT_WRITE_GUARD_RUN_INACTIVE: ${runId} (${run.status})`],
      warnings: [],
      violatedPaths: [],
    };
  }
  if (input.repoId && run.repoId && input.repoId !== run.repoId) {
    return {
      allowed: false,
      reasons: [`BOT_WRITE_GUARD_REPO_MISMATCH: run ${runId} is bound to ${run.repoId}, not ${input.repoId}`],
      warnings: [],
      violatedPaths: [],
    };
  }

  if (
    input.isMutating !== false &&
    !releaseAllows(input.controllerHome, run.repoId ?? input.repoId, run.activeRequirementId)
  ) {
    return { allowed: false, reasons: ['BOT_RELEASE_OUT_OF_SCOPE'], warnings: [], violatedPaths: targetPaths };
  }
  const bot = getBotProfile(input.controllerHome, run.botId);
  if (!bot) {
    return {
      allowed: false,
      reasons: [`BOT_WRITE_GUARD_BOT_NOT_FOUND: ${run.botId}`],
      warnings: [],
      violatedPaths: [],
    };
  }

  const phases = bot.cadencePolicy?.phases ?? [];
  const phase = phases[run.activePhaseIndex] ?? phases[0];
  if (!phase) {
    return { allowed: true, reasons: [], warnings: [], violatedPaths: [] };
  }

  if (input.isMutating === false) {
    return {
      allowed: true,
      phaseId: phase.id,
      writePolicy: phase.writePolicy,
      reasons: [],
      warnings: [],
      violatedPaths: [],
    };
  }

  const reasons: string[] = [];
  const warnings: string[] = [];
  const violatedPaths: string[] = [];

  const phaseMap = phases.map((p) => `${p.id}(${p.writePolicy ?? 'scoped'})`);
  const hasWritePhase = phases.some((p) => p.writePolicy !== 'readonly');

  if (phase.writePolicy === 'readonly') {
    const phaseHint = hasWritePhase
      ? `workflow phases: ${phaseMap.join(' -> ')}`
      : `workflow has NO write phase: ${phaseMap.join(' -> ')}; handoff to a writable specialist or run outside readonly bot_run_id`;
    reasons.push(`READONLY_PHASE (${phase.id}): ${input.operation} mutation blocked [${phaseHint}]`);
    for (const p of targetPaths) violatedPaths.push(p);
  }

  const denyPatterns = phase.exitGate?.denyPathPatterns;
  if (Array.isArray(denyPatterns) && denyPatterns.length > 0 && targetPaths.length > 0) {
    const denied = targetPaths.filter((target) => denyPatterns.some((pattern) => matchPathPattern(target, pattern)));
    if (denied.length > 0) {
      for (const p of denied) violatedPaths.push(p);
      reasons.push(`DENIED_PATH_MUTATION (${phase.id}): ${denied.slice(0, 5).join(', ')}`);
    }
  }

  // Soft scope advisory: warn when mutating outside hinted allowedPaths, never block Agent Loop.
  if (
    phase.writePolicy === 'scoped' &&
    Array.isArray(run.allowedPaths) &&
    run.allowedPaths.length > 0 &&
    targetPaths.length > 0
  ) {
    const outOfBounds = targetPaths.filter(
      (target) => !run.allowedPaths!.some((allowed) => matchPathPattern(target, allowed)),
    );
    if (outOfBounds.length > 0) {
      warnings.push(
        `SCOPED_SCOPE_ADVISORY (${phase.id}): ${outOfBounds.slice(0, 5).join(', ')} (hinted: ${run.allowedPaths.join(', ')})`,
      );
    }
  }

  const stagePolicy = projectStagePolicy(input.controllerHome, run.repoId ?? input.repoId);
  if (stagePolicy?.wipCapReached && stagePolicy.wipCap !== undefined) {
    warnings.push(
      `WIP_CAP_REACHED (${stagePolicy.stage}): ${stagePolicy.activeRequirementCount}/${stagePolicy.wipCap} active requirements; prioritize closure over new scope.`,
    );
  }

  return {
    allowed: reasons.length === 0,
    phaseId: phase.id,
    writePolicy: phase.writePolicy,
    hasWritePhase,
    phaseMap,
    reasons,
    warnings,
    violatedPaths: Array.from(new Set(violatedPaths)),
  };
}

export function enforceBotWriteGuard(input: BotWriteGuardInput): void {
  const verdict = evaluateBotWriteGuard(input);
  if (!verdict.allowed) {
    throw new Error(`BOT_WRITE_GUARD_BLOCKED: ${verdict.reasons.join(' | ')}`);
  }
}

export function recordBotMutationReceipt(
  controllerHome: string,
  input: {
    botRunId?: string;
    targetPaths: string[];
    operation: 'direct_edit' | 'execute_command';
    now?: Date;
  },
): void {
  const runId = typeof input.botRunId === 'string' ? input.botRunId.trim() : '';
  if (!runId || input.targetPaths.length === 0) return;
  try {
    const run = readBotSessionRun(controllerHome, runId);
    if (!run || run.status !== 'active') return;
    const nowIso = (input.now ?? new Date()).toISOString();
    const existing = Array.isArray(run.recordedMutations) ? run.recordedMutations : [];
    const appended = input.targetPaths
      .map((p) => p.trim())
      .filter(Boolean)
      .map((path) => ({ path, operation: input.operation, recordedAt: nowIso }));
    run.recordedMutations = [...existing, ...appended].slice(-200);
    run.updatedAt = nowIso;
    writeBotSessionRun(controllerHome, run);
  } catch {
    // Non-fatal telemetry recording
  }
}
