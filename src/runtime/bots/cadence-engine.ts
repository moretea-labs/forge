import { randomUUID } from 'node:crypto';
import { getWorkflowCatalogEntry } from '../workflows/catalog';
import { readWorkflowRegistryEntry } from '../control-plane/persistence/workflow-registry-store';
import {
  assertValidBotId,
  assertValidRunId,
  getBotProfile,
  listBotSessionRuns,
  readBotSessionRun,
  writeBotSessionRun,
} from './store';
import type {
  BotCadencePhase,
  BotCadencePolicy,
  BotExecutionProfile,
  BotSessionDirective,
  BotSessionRun,
  BotShiftReason,
} from './types';

export interface BoundWorkflowSummary {
  workflowId: string;
  found: boolean;
  status: string | null;
  version: string | null;
  engine: string | null;
  title: string | null;
  revision: number | null;
}

export function resolveBoundWorkflowSummary(
  controllerHome: string,
  workflowId: string | undefined,
): BoundWorkflowSummary | null {
  if (!workflowId) return null;
  const scope = { kind: 'controller' } as const;
  const entry = getWorkflowCatalogEntry(controllerHome, scope, workflowId);
  const registry = readWorkflowRegistryEntry(controllerHome, scope, workflowId);
  if (!entry) {
    return {
      workflowId,
      found: false,
      status: registry?.value.status ?? null,
      version: null,
      engine: null,
      title: null,
      revision: registry?.revision ?? null,
    };
  }
  return {
    workflowId,
    found: true,
    status: entry.status,
    version: entry.descriptor.version,
    engine: entry.descriptor.engine,
    title: entry.descriptor.title ?? null,
    revision: registry?.revision ?? null,
  };
}

function normalizeTargets(targets: string[] | undefined): string[] {
  if (!Array.isArray(targets)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of targets) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

function normalizeFocusTag(raw: string | undefined): string | null {
  const clean = raw?.trim().toLowerCase() ?? '';
  return clean ? clean.slice(0, 128) : null;
}

function hasTargetOverlap(prev: string[], next: string[]): boolean {
  if (prev.length === 0 || next.length === 0) return false;
  const prevSet = new Set(prev);
  return next.some((target) => prevSet.has(target));
}

function minutesBetween(startIso: string, now: Date): number {
  const startMs = Date.parse(startIso);
  if (!Number.isFinite(startMs)) return 0;
  return Math.max(0, Math.floor((now.getTime() - startMs) / 60_000));
}

function resolvePhase(policy: BotCadencePolicy, index: number): { phase: BotCadencePhase; index: number } {
  const safeIndex = ((index % policy.phases.length) + policy.phases.length) % policy.phases.length;
  return { phase: policy.phases[safeIndex]!, index: safeIndex };
}

export function computeDirectiveForRun(
  bot: BotExecutionProfile,
  run: BotSessionRun,
  now: Date = new Date(),
): BotSessionDirective | null {
  const policy = bot.cadencePolicy;
  if (!policy || policy.phases.length === 0) return null;

  const { phase, index } = resolvePhase(policy, run.activePhaseIndex);
  const next = resolvePhase(policy, index + 1);
  const elapsedMinutes = minutesBetween(run.phaseStartedAt, now);
  const sinceLastShiftMinutes = minutesBetween(run.lastShiftAt, now);

  let shiftReason: BotShiftReason | null = null;
  if (phase.maxTurns !== undefined && run.phaseTurns >= phase.maxTurns) {
    shiftReason = 'turn_budget_exhausted';
  } else if (phase.maxMinutes !== undefined && elapsedMinutes >= phase.maxMinutes) {
    shiftReason = 'time_budget_exhausted';
  } else if (
    policy.cadenceIntervalMinutes !== undefined &&
    sinceLastShiftMinutes >= policy.cadenceIntervalMinutes
  ) {
    shiftReason = 'cadence_interval_elapsed';
  } else if (
    (policy.antiSpin?.maxConsecutiveSameTargetTurns !== undefined &&
      run.consecutiveSameTargetTurns >= policy.antiSpin.maxConsecutiveSameTargetTurns) ||
    (policy.antiSpin?.maxConsecutiveSameFocusTurns !== undefined &&
      (run.consecutiveSameFocusTurns ?? 0) >= policy.antiSpin.maxConsecutiveSameFocusTurns) ||
    (policy.antiSpin?.maxConsecutiveNoProgressTurns !== undefined &&
      (run.consecutiveNoProgressTurns ?? 0) >= policy.antiSpin.maxConsecutiveNoProgressTurns)
  ) {
    shiftReason = 'anti_spin_triggered';
  }

  const remainingTurns = phase.maxTurns !== undefined ? Math.max(0, phase.maxTurns - run.phaseTurns) : null;
  const remainingPhaseMinutes =
    phase.maxMinutes !== undefined ? Math.max(0, phase.maxMinutes - elapsedMinutes) : null;
  const remainingCadenceMinutes =
    policy.cadenceIntervalMinutes !== undefined
      ? Math.max(0, policy.cadenceIntervalMinutes - sinceLastShiftMinutes)
      : null;
  const remainingMinutes =
    remainingPhaseMinutes !== null && remainingCadenceMinutes !== null
      ? Math.min(remainingPhaseMinutes, remainingCadenceMinutes)
      : remainingPhaseMinutes ?? remainingCadenceMinutes;
  const lastShiftReason = run.shifts.length > 0 ? run.shifts[run.shifts.length - 1]!.reason : null;

  return {
    phaseId: phase.id,
    phaseIndex: index,
    phaseCount: policy.phases.length,
    activeRequirementId: run.activeRequirementId ?? null,
    title: phase.title,
    objective: phase.objective,
    exitCriteria: phase.exitCriteria ?? [],
    allowedFocus: phase.allowedFocus ?? [],
    phaseTurns: run.phaseTurns,
    maxTurns: phase.maxTurns ?? null,
    remainingTurns,
    elapsedMinutes,
    maxMinutes: phase.maxMinutes ?? null,
    cadenceIntervalMinutes: policy.cadenceIntervalMinutes ?? null,
    remainingMinutes,
    consecutiveSameTargetTurns: run.consecutiveSameTargetTurns,
    consecutiveSameFocusTurns: run.consecutiveSameFocusTurns ?? 0,
    consecutiveNoProgressTurns: run.consecutiveNoProgressTurns ?? 0,
    lastFocusTag: run.lastFocusTag ?? null,
    lastShiftReason,
    shiftRequired: shiftReason !== null,
    shiftReason,
    nextPhaseId: policy.phases.length > 1 ? next.phase.id : phase.id,
    nextPhaseTitle: policy.phases.length > 1 ? next.phase.title : phase.title,
  };
}

export function openBotSession(
  controllerHome: string,
  input: { botId: string; runId?: string; repoId?: string; newRun?: boolean; now?: Date },
): {
  bot: BotExecutionProfile;
  boundWorkflow: BoundWorkflowSummary | null;
  run: BotSessionRun;
  resumed: boolean;
  autoShifted: boolean;
  shiftReason: BotShiftReason | null;
  previousPhaseId: string | null;
  directive: BotSessionDirective | null;
} {
  const botId = assertValidBotId(input.botId);
  const bot = getBotProfile(controllerHome, botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const effectiveRepoId = input.repoId?.trim() || bot.defaultRepoId;

  let run: BotSessionRun | null = null;
  let resumed = false;

  if (input.runId) {
    const explicitRunId = assertValidRunId(input.runId);
    run = readBotSessionRun(controllerHome, explicitRunId);
    if (run) {
      if (run.botId !== bot.botId) {
        throw new Error(`BOT_RUN_OWNER_MISMATCH: ${explicitRunId}`);
      }
      resumed = true;
    }
  } else if (input.newRun !== true) {
    const existing = listBotSessionRuns(controllerHome, {
      botId: bot.botId,
      repoId: effectiveRepoId ?? '',
      status: 'active',
      limit: 1,
    });
    if (existing[0]) {
      run = existing[0];
      resumed = true;
    }
  }

  if (!run) {
    const runId = input.runId ? assertValidRunId(input.runId) : `botrun-${botId}-${randomUUID().slice(0, 8)}`;
    const firstPhase = bot.cadencePolicy?.phases[0];
    run = writeBotSessionRun(controllerHome, {
      schemaVersion: 1,
      runId,
      botId: bot.botId,
      ...(effectiveRepoId ? { repoId: effectiveRepoId } : {}),
      ...(bot.workflowId ? { workflowId: bot.workflowId } : {}),
      status: 'active',
      activePhaseIndex: 0,
      activePhaseId: firstPhase?.id ?? null,
      activeRequirementId: null,
      phaseStartedAt: nowIso,
      lastShiftAt: nowIso,
      phaseTurns: 0,
      totalTurns: 0,
      consecutiveSameTargetTurns: 0,
      consecutiveSameFocusTurns: 0,
      consecutiveNoProgressTurns: 0,
      lastTargets: [],
      lastFocusTag: null,
      turns: [],
      shifts: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  let autoShifted = false;
  let shiftReason: BotShiftReason | null = null;
  let previousPhaseId: string | null = null;

  if (resumed && run.status === 'active' && bot.cadencePolicy && bot.cadencePolicy.phases.length > 0) {
    const preDirective = computeDirectiveForRun(bot, run, now);
    if (preDirective?.shiftRequired && preDirective.shiftReason) {
      const transition = applyPhaseTransition(
        bot,
        run,
        preDirective.shiftReason,
        now,
        undefined,
        `Auto-shifted on session_open (${preDirective.shiftReason})`,
      );
      writeBotSessionRun(controllerHome, run);
      autoShifted = true;
      shiftReason = preDirective.shiftReason;
      previousPhaseId = transition.previousPhaseId;
    }
  }

  return {
    bot,
    boundWorkflow: resolveBoundWorkflowSummary(controllerHome, bot.workflowId),
    run,
    resumed,
    autoShifted,
    shiftReason,
    previousPhaseId,
    directive: computeDirectiveForRun(bot, run, now),
  };
}

export function evaluateBotSessionDirective(
  controllerHome: string,
  runId: string,
  now: Date = new Date(),
): {
  bot: BotExecutionProfile;
  boundWorkflow: BoundWorkflowSummary | null;
  run: BotSessionRun;
  directive: BotSessionDirective | null;
} {
  const run = readBotSessionRun(controllerHome, runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${runId}`);
  const bot = getBotProfile(controllerHome, run.botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${run.botId}`);
  return {
    bot,
    boundWorkflow: resolveBoundWorkflowSummary(controllerHome, bot.workflowId),
    run,
    directive: computeDirectiveForRun(bot, run, now),
  };
}

function applyPhaseTransition(
  bot: BotExecutionProfile,
  run: BotSessionRun,
  reason: BotShiftReason,
  now: Date,
  targetPhaseId?: string,
  note?: string,
): { previousPhaseId: string | null; nextPhaseId: string | null } {
  const policy = bot.cadencePolicy;
  if (!policy || policy.phases.length === 0) {
    return { previousPhaseId: run.activePhaseId, nextPhaseId: run.activePhaseId };
  }

  const previousPhaseId = run.activePhaseId ?? resolvePhase(policy, run.activePhaseIndex).phase.id;
  let nextIndex = (run.activePhaseIndex + 1) % policy.phases.length;
  if (targetPhaseId) {
    const foundIndex = policy.phases.findIndex((p) => p.id === targetPhaseId);
    if (foundIndex < 0) throw new Error(`BOT_CADENCE_PHASE_NOT_FOUND: ${targetPhaseId}`);
    nextIndex = foundIndex;
  }
  const nextPhase = policy.phases[nextIndex]!;
  const nowIso = now.toISOString();

  run.activePhaseIndex = nextIndex;
  run.activePhaseId = nextPhase.id;
  if (nextIndex === 0) {
    run.activeRequirementId = null;
  }
  run.phaseStartedAt = nowIso;
  run.lastShiftAt = nowIso;
  run.phaseTurns = 0;
  run.consecutiveSameTargetTurns = 0;
  run.consecutiveSameFocusTurns = 0;
  run.consecutiveNoProgressTurns = 0;
  run.lastTargets = [];
  run.lastFocusTag = null;
  run.shifts.push({
    shiftedAt: nowIso,
    fromPhaseId: previousPhaseId,
    toPhaseId: nextPhase.id,
    reason,
    ...(note?.trim() ? { note: note.trim() } : {}),
  });
  if (run.shifts.length > 100) {
    run.shifts = run.shifts.slice(-100);
  }
  run.updatedAt = nowIso;
  return { previousPhaseId, nextPhaseId: nextPhase.id };
}

export function checkpointBotSessionTurn(
  controllerHome: string,
  input: {
    runId: string;
    summary: string;
    focusTag?: string;
    selectedRequirementId?: string;
    touchedTargets?: string[];
    closedRequirementIds?: string[];
    evidenceRefs?: string[];
    forceShift?: boolean;
    nextPhaseId?: string;
    now?: Date;
  },
): {
  run: BotSessionRun;
  shifted: boolean;
  shiftReason: BotShiftReason | null;
  previousPhaseId: string | null;
  directive: BotSessionDirective | null;
} {
  const run = readBotSessionRun(controllerHome, input.runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${input.runId}`);
  if (run.status === 'completed') throw new Error(`BOT_RUN_ALREADY_COMPLETED: ${input.runId}`);
  const bot = getBotProfile(controllerHome, run.botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${run.botId}`);

  const summary = input.summary.trim();
  if (!summary) throw new Error('BOT_CHECKPOINT_SUMMARY_REQUIRED');

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const touchedTargets = normalizeTargets(input.touchedTargets);
  const closedRequirementIds = normalizeTargets(input.closedRequirementIds);
  const evidenceRefs = normalizeTargets(input.evidenceRefs);
  const focusTag = normalizeFocusTag(input.focusTag);
  const selectedRequirementId = input.selectedRequirementId?.trim() || undefined;
  const previousPhaseId = run.activePhaseId;

  if (selectedRequirementId) {
    run.activeRequirementId = selectedRequirementId;
  }

  run.totalTurns += 1;
  run.phaseTurns += 1;

  const requireProgress = bot.cadencePolicy?.antiSpin?.requireRequirementProgress ?? true;
  const madeRequirementProgress = closedRequirementIds.length > 0;
  run.consecutiveNoProgressTurns = madeRequirementProgress ? 0 : (run.consecutiveNoProgressTurns ?? 0) + 1;

  if (touchedTargets.length > 0 && hasTargetOverlap(run.lastTargets, touchedTargets)) {
    if (!requireProgress || !madeRequirementProgress) {
      run.consecutiveSameTargetTurns += 1;
    } else {
      run.consecutiveSameTargetTurns = 0;
    }
  } else {
    run.consecutiveSameTargetTurns = touchedTargets.length > 0 ? 1 : 0;
  }
  if (touchedTargets.length > 0) {
    run.lastTargets = touchedTargets;
  }

  if (focusTag) {
    if (run.lastFocusTag && run.lastFocusTag === focusTag) {
      if (!requireProgress || !madeRequirementProgress) {
        run.consecutiveSameFocusTurns = (run.consecutiveSameFocusTurns ?? 0) + 1;
      } else {
        run.consecutiveSameFocusTurns = 0;
      }
    } else {
      run.consecutiveSameFocusTurns = 1;
    }
    run.lastFocusTag = focusTag;
  } else if (madeRequirementProgress) {
    run.consecutiveSameFocusTurns = 0;
  }

  const preShiftDirective = computeDirectiveForRun(bot, run, now);
  let shifted = false;
  let shiftReason: BotShiftReason | null = null;
  let shiftedToPhaseId: string | undefined;

  if (bot.cadencePolicy && bot.cadencePolicy.phases.length > 0) {
    if (input.forceShift || input.nextPhaseId) {
      shiftReason = 'manual';
    } else if (preShiftDirective?.shiftRequired && preShiftDirective.shiftReason) {
      shiftReason = preShiftDirective.shiftReason;
    }

    if (shiftReason) {
      const transition = applyPhaseTransition(bot, run, shiftReason, now, input.nextPhaseId);
      shifted = true;
      shiftedToPhaseId = transition.nextPhaseId ?? undefined;
    }
  }

  run.turns.push({
    turnNumber: run.totalTurns,
    recordedAt: nowIso,
    phaseId: previousPhaseId ?? 'unphased',
    summary,
    ...(focusTag ? { focusTag } : {}),
    ...(selectedRequirementId ? { selectedRequirementId } : {}),
    touchedTargets,
    closedRequirementIds,
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(shiftedToPhaseId ? { shiftedToPhaseId } : {}),
    ...(shiftReason ? { shiftReason } : {}),
  });
  if (run.turns.length > 200) {
    run.turns = run.turns.slice(-200);
  }
  run.updatedAt = nowIso;
  writeBotSessionRun(controllerHome, run);

  return {
    run,
    shifted,
    shiftReason,
    previousPhaseId,
    directive: computeDirectiveForRun(bot, run, now),
  };
}

export function shiftBotSessionPhase(
  controllerHome: string,
  input: {
    runId: string;
    reason?: BotShiftReason;
    targetPhaseId?: string;
    note?: string;
    now?: Date;
  },
): {
  run: BotSessionRun;
  shifted: boolean;
  shiftReason: BotShiftReason;
  previousPhaseId: string | null;
  directive: BotSessionDirective | null;
} {
  const run = readBotSessionRun(controllerHome, input.runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${input.runId}`);
  const bot = getBotProfile(controllerHome, run.botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${run.botId}`);
  if (!bot.cadencePolicy || bot.cadencePolicy.phases.length === 0) {
    throw new Error(`BOT_CADENCE_POLICY_NOT_CONFIGURED: ${bot.botId}`);
  }

  const now = input.now ?? new Date();
  const reason: BotShiftReason = input.reason ?? 'manual';
  const transition = applyPhaseTransition(bot, run, reason, now, input.targetPhaseId, input.note);
  writeBotSessionRun(controllerHome, run);

  return {
    run,
    shifted: true,
    shiftReason: reason,
    previousPhaseId: transition.previousPhaseId,
    directive: computeDirectiveForRun(bot, run, now),
  };
}

export function completeBotSessionRun(
  controllerHome: string,
  input: { runId: string; summary?: string; now?: Date },
): { run: BotSessionRun; completed: boolean } {
  const run = readBotSessionRun(controllerHome, input.runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${input.runId}`);
  const nowIso = (input.now ?? new Date()).toISOString();
  const alreadyCompleted = run.status === 'completed';
  run.status = 'completed';
  run.completedAt = run.completedAt ?? nowIso;
  if (input.summary?.trim()) {
    run.completionSummary = input.summary.trim().slice(0, 4000);
  }
  run.updatedAt = nowIso;
  writeBotSessionRun(controllerHome, run);
  return { run, completed: !alreadyCompleted };
}
