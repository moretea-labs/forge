import { randomUUID } from 'node:crypto';
import { getWorkflowCatalogEntry } from '../workflows/catalog';
import { readWorkflowRegistryEntry } from '../control-plane/persistence/workflow-registry-store';
import {
  assertValidBotId,
  assertValidRunId,
  getBotProfile,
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
    policy.antiSpin?.maxConsecutiveSameTargetTurns !== undefined &&
    run.consecutiveSameTargetTurns >= policy.antiSpin.maxConsecutiveSameTargetTurns
  ) {
    shiftReason = 'anti_spin_triggered';
  }

  return {
    phaseId: phase.id,
    phaseIndex: index,
    phaseCount: policy.phases.length,
    title: phase.title,
    objective: phase.objective,
    exitCriteria: phase.exitCriteria ?? [],
    allowedFocus: phase.allowedFocus ?? [],
    phaseTurns: run.phaseTurns,
    maxTurns: phase.maxTurns ?? null,
    elapsedMinutes,
    maxMinutes: phase.maxMinutes ?? null,
    cadenceIntervalMinutes: policy.cadenceIntervalMinutes ?? null,
    consecutiveSameTargetTurns: run.consecutiveSameTargetTurns,
    shiftRequired: shiftReason !== null,
    shiftReason,
    nextPhaseId: policy.phases.length > 1 ? next.phase.id : phase.id,
    nextPhaseTitle: policy.phases.length > 1 ? next.phase.title : phase.title,
  };
}

export function openBotSession(
  controllerHome: string,
  input: { botId: string; runId?: string; repoId?: string; now?: Date },
): {
  bot: BotExecutionProfile;
  boundWorkflow: BoundWorkflowSummary | null;
  run: BotSessionRun;
  directive: BotSessionDirective | null;
} {
  const botId = assertValidBotId(input.botId);
  const bot = getBotProfile(controllerHome, botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const runId = input.runId ? assertValidRunId(input.runId) : `botrun-${botId}-${randomUUID().slice(0, 8)}`;

  let run = readBotSessionRun(controllerHome, runId);
  if (run) {
    if (run.botId !== bot.botId) {
      throw new Error(`BOT_RUN_OWNER_MISMATCH: ${runId}`);
    }
  } else {
    const firstPhase = bot.cadencePolicy?.phases[0];
    run = writeBotSessionRun(controllerHome, {
      schemaVersion: 1,
      runId,
      botId: bot.botId,
      ...(input.repoId?.trim() || bot.defaultRepoId
        ? { repoId: input.repoId?.trim() || bot.defaultRepoId }
        : {}),
      ...(bot.workflowId ? { workflowId: bot.workflowId } : {}),
      status: 'active',
      activePhaseIndex: 0,
      activePhaseId: firstPhase?.id ?? null,
      phaseStartedAt: nowIso,
      lastShiftAt: nowIso,
      phaseTurns: 0,
      totalTurns: 0,
      consecutiveSameTargetTurns: 0,
      lastTargets: [],
      turns: [],
      shifts: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  return {
    bot,
    boundWorkflow: resolveBoundWorkflowSummary(controllerHome, bot.workflowId),
    run,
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
  run.phaseStartedAt = nowIso;
  run.lastShiftAt = nowIso;
  run.phaseTurns = 0;
  run.consecutiveSameTargetTurns = 0;
  run.lastTargets = [];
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
    touchedTargets?: string[];
    closedRequirementIds?: string[];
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
  const bot = getBotProfile(controllerHome, run.botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${run.botId}`);

  const summary = input.summary.trim();
  if (!summary) throw new Error('BOT_CHECKPOINT_SUMMARY_REQUIRED');

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const touchedTargets = normalizeTargets(input.touchedTargets);
  const closedRequirementIds = normalizeTargets(input.closedRequirementIds);
  const previousPhaseId = run.activePhaseId;

  run.totalTurns += 1;
  run.phaseTurns += 1;

  const requireProgress = bot.cadencePolicy?.antiSpin?.requireRequirementProgress ?? true;
  const madeRequirementProgress = closedRequirementIds.length > 0;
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
    touchedTargets,
    closedRequirementIds,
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
