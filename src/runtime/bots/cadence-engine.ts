import { randomUUID } from 'node:crypto';
import { getWorkflowCatalogEntry } from '../workflows/catalog';
import { readWorkflowRegistryEntry } from '../control-plane/persistence/workflow-registry-store';
import {
  assertValidBotId,
  assertValidRunId,
  getBotProfile,
  listBotProfiles,
  listBotSessionRuns,
  readBotSessionRun,
  writeBotSessionRun,
} from './store';
import {
  computeGitTurnDelta,
  evaluatePhaseExitGate,
  inferFocusTagFromPaths,
  resolveRepoRootForBotRun,
  sampleGitDirtyMtimes,
  verifyEvidenceRefs,
} from './gate-telemetry';
import {
  applyTurnAdaptiveBudget,
  computePhaseEntryAdaptiveBonus,
  resolveEffectivePhaseBudget,
} from './adaptive-budget';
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

  const budget = resolveEffectivePhaseBudget(phase, run);
  const effectiveCadenceMinutes =
    policy.cadenceIntervalMinutes !== undefined
      ? Math.max(policy.cadenceIntervalMinutes, budget.effectiveMaxMinutes ?? policy.cadenceIntervalMinutes)
      : undefined;

  let shiftReason: BotShiftReason | null = null;
  if (budget.effectiveMaxTurns !== null && run.phaseTurns >= budget.effectiveMaxTurns) {
    shiftReason = 'turn_budget_exhausted';
  } else if (budget.effectiveMaxMinutes !== null && elapsedMinutes >= budget.effectiveMaxMinutes) {
    shiftReason = 'time_budget_exhausted';
  } else if (
    effectiveCadenceMinutes !== undefined &&
    sinceLastShiftMinutes >= effectiveCadenceMinutes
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

  const remainingTurns =
    budget.effectiveMaxTurns !== null ? Math.max(0, budget.effectiveMaxTurns - run.phaseTurns) : null;
  const remainingPhaseMinutes =
    budget.effectiveMaxMinutes !== null ? Math.max(0, budget.effectiveMaxMinutes - elapsedMinutes) : null;
  const remainingCadenceMinutes =
    effectiveCadenceMinutes !== undefined
      ? Math.max(0, effectiveCadenceMinutes - sinceLastShiftMinutes)
      : null;
  const remainingMinutes =
    remainingPhaseMinutes !== null && remainingCadenceMinutes !== null
      ? Math.min(remainingPhaseMinutes, remainingCadenceMinutes)
      : remainingPhaseMinutes ?? remainingCadenceMinutes;
  const lastShiftReason = run.shifts.length > 0 ? run.shifts[run.shifts.length - 1]!.reason : null;
  const phaseArtifacts = run.phaseArtifacts?.[phase.id] ?? {};
  const recordedArtifactKeys = Object.keys(phaseArtifacts).filter((k) => Boolean(phaseArtifacts[k]?.trim()));
  const requiredArtifactKeys = phase.exitGate?.requiredArtifactKeys ?? [];
  const missingArtifactKeys = requiredArtifactKeys.filter((k) => !phaseArtifacts[k]?.trim());

  return {
    phaseId: phase.id,
    phaseIndex: index,
    phaseCount: policy.phases.length,
    activeRequirementId: run.activeRequirementId ?? null,
    title: phase.title,
    objective: phase.objective,
    exitCriteria: phase.exitCriteria ?? [],
    allowedFocus: phase.allowedFocus ?? [],
    writePolicy: phase.writePolicy ?? 'open',
    exitGate: phase.exitGate ?? null,
    allowedPaths: run.allowedPaths ?? [],
    recordedArtifactKeys,
    missingArtifactKeys,
    phaseTurns: run.phaseTurns,
    maxTurns: phase.maxTurns ?? null,
    effectiveMaxTurns: budget.effectiveMaxTurns,
    remainingTurns,
    elapsedMinutes,
    maxMinutes: phase.maxMinutes ?? null,
    effectiveMaxMinutes: budget.effectiveMaxMinutes,
    cadenceIntervalMinutes: policy.cadenceIntervalMinutes ?? null,
    remainingMinutes,
    adaptiveBudgetDelta: budget.adaptiveBudgetDelta,
    adaptiveReason: run.adaptiveReason ?? null,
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
    const repoRoot = resolveRepoRootForBotRun(controllerHome, effectiveRepoId);
    const baselineMtimes =
      bot.cadencePolicy?.antiSpin?.sampleRepoGitTargets !== false ? sampleGitDirtyMtimes(repoRoot) : null;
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
      allowedPaths: [],
      phaseArtifacts: {},
      ...(baselineMtimes ? { lastGitMtimes: baselineMtimes } : {}),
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
      const currentPhase = resolvePhase(bot.cadencePolicy, run.activePhaseIndex).phase;
      const isTimeOnlyShift =
        preDirective.shiftReason === 'time_budget_exhausted' ||
        preDirective.shiftReason === 'cadence_interval_elapsed';
      const readonlyGateBlocked =
        isTimeOnlyShift &&
        currentPhase.writePolicy === 'readonly' &&
        Boolean(currentPhase.exitGate) &&
        !evaluatePhaseExitGate({
          phase: currentPhase,
          run,
          mergedArtifacts: run.phaseArtifacts?.[currentPhase.id] ?? {},
          effectiveTargets: [],
          newlyModifiedGitTargets: [],
          phaseEvidenceRefs: [],
          verifiedEvidenceRefs: [],
        }).passed;
      if (readonlyGateBlocked) {
        // Never skip past an unfinished readonly planning/audit gate due to idle time; refresh clock instead.
        run.phaseStartedAt = nowIso;
        run.lastShiftAt = nowIso;
        run.updatedAt = nowIso;
        writeBotSessionRun(controllerHome, run);
      } else {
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
  const prevPhase = policy.phases[run.activePhaseIndex];
  if (prevPhase?.writePolicy === 'scoped' || nextIndex === 0) {
    const stats = run.cycleStats ?? { completedCycles: 0, cleanCycles: 0, spinCycles: 0 };
    if (nextIndex === 0) stats.completedCycles += 1;
    if (reason === 'anti_spin_triggered') {
      stats.spinCycles += 1;
    } else if (reason === 'manual' && prevPhase?.writePolicy === 'scoped') {
      stats.cleanCycles += 1;
    }
    run.cycleStats = stats;
  }
  run.activePhaseId = nextPhase.id;
  if (nextIndex === 0) {
    run.activeRequirementId = null;
    run.allowedPaths = [];
    run.phaseArtifacts = {};
  }
  const entryAdaptive = computePhaseEntryAdaptiveBonus(nextPhase, run.allowedPaths, run.cycleStats);
  run.adaptiveBonusTurns = entryAdaptive.bonusTurns;
  run.adaptiveBonusMinutes = entryAdaptive.bonusMinutes;
  run.adaptivePenaltyTurns = 0;
  run.adaptiveReason = entryAdaptive.reason;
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

function normalizeArtifacts(raw: Record<string, string> | undefined): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (!key || !val) continue;
    out[key.slice(0, 64)] = val.slice(0, 2000);
    count += 1;
    if (count >= 32) break;
  }
  return out;
}

export function checkpointBotSessionTurn(
  controllerHome: string,
  input: {
    runId: string;
    summary: string;
    focusTag?: string;
    selectedRequirementId?: string;
    touchedTargets?: string[];
    allowedPaths?: string[];
    closedRequirementIds?: string[];
    evidenceRefs?: string[];
    artifacts?: Record<string, string>;
    forceShift?: boolean;
    nextPhaseId?: string;
    repoRootOverride?: string;
    now?: Date;
  },
): {
  run: BotSessionRun;
  shifted: boolean;
  shiftReason: BotShiftReason | null;
  previousPhaseId: string | null;
  observedGitTargets: string[];
  inferredFocusTag: string | null;
  verifiedEvidenceRefs: string[];
  gateViolations: string[];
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
  const callerTargets = normalizeTargets(input.touchedTargets);
  const closedRequirementIds = normalizeTargets(input.closedRequirementIds);
  const evidenceRefs = normalizeTargets(input.evidenceRefs);
  const newArtifacts = normalizeArtifacts(input.artifacts);
  const allowedPathsInput = normalizeTargets(input.allowedPaths);
  const selectedRequirementId = input.selectedRequirementId?.trim() || undefined;
  const previousPhaseId = run.activePhaseId;

  const repoRoot = input.repoRootOverride ?? resolveRepoRootForBotRun(controllerHome, run.repoId);
  const shouldSampleGit = bot.cadencePolicy?.antiSpin?.sampleRepoGitTargets !== false;
  const currentGitMtimes = shouldSampleGit ? sampleGitDirtyMtimes(repoRoot) : null;
  const observedGitTargets =
    run.lastGitMtimes !== undefined ? computeGitTurnDelta(run.lastGitMtimes, currentGitMtimes) : [];
  const effectiveTargets = Array.from(new Set([...callerTargets, ...observedGitTargets])).slice(0, 64);

  const inferredFocusTag = inferFocusTagFromPaths(
    observedGitTargets.length > 0 ? observedGitTargets : effectiveTargets,
    bot.cadencePolicy?.antiSpin?.autoFocusRules,
  );
  const explicitFocusTag = normalizeFocusTag(input.focusTag);
  const effectiveFocusTag = inferredFocusTag ?? explicitFocusTag;

  const { verifiedRefs: verifiedEvidenceRefs } = verifyEvidenceRefs(evidenceRefs, repoRoot);

  const currentPhase =
    bot.cadencePolicy && bot.cadencePolicy.phases.length > 0
      ? resolvePhase(bot.cadencePolicy, run.activePhaseIndex).phase
      : undefined;

  const phaseKey = currentPhase?.id ?? previousPhaseId ?? 'unphased';
  const existingPhaseArtifacts = run.phaseArtifacts?.[phaseKey] ?? {};
  const mergedArtifacts = { ...existingPhaseArtifacts, ...newArtifacts };

  const phaseEvidenceRefs = Array.from(
    new Set([
      ...run.turns
        .filter((t) => t.phaseId === phaseKey && t.recordedAt >= run.phaseStartedAt)
        .flatMap((t) => t.evidenceRefs ?? []),
      ...evidenceRefs,
    ]),
  );
  const phaseVerifiedEvidenceRefs = Array.from(
    new Set([
      ...run.turns
        .filter((t) => t.phaseId === phaseKey && t.recordedAt >= run.phaseStartedAt)
        .flatMap((t) => t.verifiedEvidenceRefs ?? []),
      ...verifiedEvidenceRefs,
    ]),
  );

  const tentativeRun: BotSessionRun = {
    ...run,
    ...(selectedRequirementId ? { activeRequirementId: selectedRequirementId } : {}),
    ...(allowedPathsInput.length > 0 ? { allowedPaths: allowedPathsInput } : {}),
  };

  const gateEval = currentPhase
    ? evaluatePhaseExitGate({
        phase: currentPhase,
        run: tentativeRun,
        mergedArtifacts,
        effectiveTargets,
        newlyModifiedGitTargets: observedGitTargets,
        phaseEvidenceRefs,
        verifiedEvidenceRefs: phaseVerifiedEvidenceRefs,
      })
    : { passed: true, reasons: [], missingArtifactKeys: [], violatedPaths: [] };

  const wantsManualExit = input.forceShift === true || Boolean(input.nextPhaseId);
  if (wantsManualExit && !gateEval.passed) {
    throw new Error(`BOT_PHASE_EXIT_GATE_BLOCKED: ${gateEval.reasons.join(' | ')}`);
  }

  if (selectedRequirementId) {
    run.activeRequirementId = selectedRequirementId;
  }
  if (allowedPathsInput.length > 0) {
    run.allowedPaths = allowedPathsInput;
  }
  if (Object.keys(mergedArtifacts).length > 0) {
    run.phaseArtifacts = { ...(run.phaseArtifacts ?? {}), [phaseKey]: mergedArtifacts };
  }
  if (currentGitMtimes) {
    run.lastGitMtimes = currentGitMtimes;
  }

  run.totalTurns += 1;
  run.phaseTurns += 1;

  const requireProgress = bot.cadencePolicy?.antiSpin?.requireRequirementProgress ?? true;
  const madeRequirementProgress = closedRequirementIds.length > 0 || verifiedEvidenceRefs.length > 0;
  run.consecutiveNoProgressTurns = madeRequirementProgress ? 0 : (run.consecutiveNoProgressTurns ?? 0) + 1;

  if (effectiveTargets.length > 0 && hasTargetOverlap(run.lastTargets, effectiveTargets)) {
    if (!requireProgress || !madeRequirementProgress) {
      run.consecutiveSameTargetTurns += 1;
    } else {
      run.consecutiveSameTargetTurns = 0;
    }
  } else {
    run.consecutiveSameTargetTurns = effectiveTargets.length > 0 ? 1 : 0;
  }
  if (effectiveTargets.length > 0) {
    run.lastTargets = effectiveTargets;
  }

  if (effectiveFocusTag) {
    if (run.lastFocusTag && run.lastFocusTag === effectiveFocusTag) {
      if (!requireProgress || !madeRequirementProgress) {
        run.consecutiveSameFocusTurns = (run.consecutiveSameFocusTurns ?? 0) + 1;
      } else {
        run.consecutiveSameFocusTurns = 0;
      }
    } else {
      run.consecutiveSameFocusTurns = 1;
    }
    run.lastFocusTag = effectiveFocusTag;
  } else if (madeRequirementProgress) {
    run.consecutiveSameFocusTurns = 0;
  }

  if (currentPhase && !wantsManualExit) {
    const hasHardViolation = gateEval.reasons.some(
      (r) =>
        r.startsWith('READONLY_PHASE_MUTATION') ||
        r.startsWith('SCOPED_PHASE_OUT_OF_BOUNDS') ||
        r.startsWith('DENIED_PATH_MUTATION'),
    );
    const isSpinning =
      (bot.cadencePolicy?.antiSpin?.maxConsecutiveSameTargetTurns !== undefined &&
        run.consecutiveSameTargetTurns >= bot.cadencePolicy.antiSpin.maxConsecutiveSameTargetTurns) ||
      (bot.cadencePolicy?.antiSpin?.maxConsecutiveSameFocusTurns !== undefined &&
        (run.consecutiveSameFocusTurns ?? 0) >= bot.cadencePolicy.antiSpin.maxConsecutiveSameFocusTurns);
    applyTurnAdaptiveBudget({
      phase: currentPhase,
      run,
      madeVerifiedProgress: madeRequirementProgress,
      hasHardViolation,
      isSpinning,
    });
  }

  const preShiftDirective = computeDirectiveForRun(bot, run, now);
  let shifted = false;
  let shiftReason: BotShiftReason | null = null;
  let shiftedToPhaseId: string | undefined;

  if (bot.cadencePolicy && bot.cadencePolicy.phases.length > 0) {
    if (wantsManualExit) {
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
    ...(effectiveFocusTag ? { focusTag: effectiveFocusTag } : {}),
    ...(inferredFocusTag ? { inferredFocusTag } : {}),
    ...(selectedRequirementId ? { selectedRequirementId } : {}),
    touchedTargets: effectiveTargets,
    ...(observedGitTargets.length > 0 ? { observedGitTargets } : {}),
    closedRequirementIds,
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(verifiedEvidenceRefs.length > 0 ? { verifiedEvidenceRefs } : {}),
    ...(Object.keys(newArtifacts).length > 0 ? { artifacts: newArtifacts } : {}),
    ...(gateEval.reasons.length > 0 ? { gateViolations: gateEval.reasons } : {}),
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
    observedGitTargets,
    inferredFocusTag,
    verifiedEvidenceRefs,
    gateViolations: gateEval.reasons,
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
  if (reason === 'manual') {
    const currentPhase = resolvePhase(bot.cadencePolicy, run.activePhaseIndex).phase;
    const phaseKey = currentPhase.id;
    const phaseEvidenceRefs = run.turns
      .filter((t) => t.phaseId === phaseKey && t.recordedAt >= run.phaseStartedAt)
      .flatMap((t) => t.evidenceRefs ?? []);
    const phaseVerifiedRefs = run.turns
      .filter((t) => t.phaseId === phaseKey && t.recordedAt >= run.phaseStartedAt)
      .flatMap((t) => t.verifiedEvidenceRefs ?? []);
    const gateEval = evaluatePhaseExitGate({
      phase: currentPhase,
      run,
      mergedArtifacts: run.phaseArtifacts?.[phaseKey] ?? {},
      effectiveTargets: [],
      newlyModifiedGitTargets: [],
      phaseEvidenceRefs,
      verifiedEvidenceRefs: phaseVerifiedRefs,
    });
    if (!gateEval.passed) {
      throw new Error(`BOT_PHASE_EXIT_GATE_BLOCKED: ${gateEval.reasons.join(' | ')}`);
    }
  }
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

export function handoffBotSession(
  controllerHome: string,
  input: {
    fromRunId: string;
    targetBotId: string;
    targetRunId?: string;
    requirementId?: string;
    allowedPaths?: string[];
    artifacts?: Record<string, string>;
    note?: string;
    now?: Date;
  },
): {
  sourceRun: BotSessionRun;
  targetBot: BotExecutionProfile;
  targetRun: BotSessionRun;
  directive: BotSessionDirective | null;
  handedOffKeys: string[];
} {
  const sourceRun = readBotSessionRun(controllerHome, input.fromRunId);
  if (!sourceRun) throw new Error(`BOT_RUN_NOT_FOUND: ${input.fromRunId}`);
  const targetBotId = assertValidBotId(input.targetBotId);
  const targetBot = getBotProfile(controllerHome, targetBotId);
  if (!targetBot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${targetBotId}`);

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const requirementId = input.requirementId?.trim() || sourceRun.activeRequirementId || undefined;
  if (!requirementId) {
    throw new Error('BOT_HANDOFF_REQUIREMENT_REQUIRED');
  }

  const mergedSourceArtifacts: Record<string, string> = {};
  for (const phaseMap of Object.values(sourceRun.phaseArtifacts ?? {})) {
    if (!phaseMap || typeof phaseMap !== 'object') continue;
    for (const [k, v] of Object.entries(phaseMap)) {
      if (typeof v === 'string' && v.trim()) mergedSourceArtifacts[k] = v.trim();
    }
  }
  const mergedArtifacts = { ...mergedSourceArtifacts, ...normalizeArtifacts(input.artifacts) };
  const allowedPaths = normalizeTargets(
    input.allowedPaths && input.allowedPaths.length > 0 ? input.allowedPaths : sourceRun.allowedPaths,
  );

  const opened = openBotSession(controllerHome, {
    botId: targetBotId,
    runId: input.targetRunId,
    repoId: sourceRun.repoId,
    newRun: !input.targetRunId,
    now,
  });

  const targetRun = opened.run;
  const targetPhaseKey = targetRun.activePhaseId ?? 'handoff';
  targetRun.activeRequirementId = requirementId;
  if (allowedPaths.length > 0) {
    targetRun.allowedPaths = allowedPaths;
  }
  if (Object.keys(mergedArtifacts).length > 0) {
    targetRun.phaseArtifacts = {
      ...(targetRun.phaseArtifacts ?? {}),
      [targetPhaseKey]: {
        ...(targetRun.phaseArtifacts?.[targetPhaseKey] ?? {}),
        ...mergedArtifacts,
      },
    };
  }
  targetRun.handoffFromRunId = sourceRun.runId;
  targetRun.handoffNote = input.note?.trim() ? input.note.trim().slice(0, 1000) : null;
  targetRun.updatedAt = nowIso;
  writeBotSessionRun(controllerHome, targetRun);

  return {
    sourceRun,
    targetBot,
    targetRun,
    directive: computeDirectiveForRun(targetBot, targetRun, now),
    handedOffKeys: Object.keys(mergedArtifacts).sort(),
  };
}

export interface ProjectBotOverviewEntry {
  botId: string;
  name: string;
  roleSummary: string | null;
  collaborationRole: string | null;
  boundToRepo: boolean;
  activeRunIds: string[];
}

export interface ProjectActiveRunSummary {
  runId: string;
  botId: string;
  activePhaseId: string | null;
  writePolicy: string;
  activeRequirementId: string | null;
  allowedPaths: string[];
  handoffFromRunId: string | null;
  updatedAt: string;
}

export function inspectProjectBots(
  controllerHome: string,
  repoId: string,
  now: Date = new Date(),
): {
  repoId: string;
  bots: ProjectBotOverviewEntry[];
  activeRuns: ProjectActiveRunSummary[];
} {
  const cleanRepoId = repoId.trim();
  if (!cleanRepoId) throw new Error('BOT_PROJECT_REPO_ID_REQUIRED');
  const profiles = listBotProfiles(controllerHome);
  const activeRunsRaw = listBotSessionRuns(controllerHome, {
    repoId: cleanRepoId,
    status: 'active',
    limit: 50,
  });

  const profileMap = new Map(profiles.map((p) => [p.botId, p]));
  const runsByBot = new Map<string, string[]>();
  const activeRuns: ProjectActiveRunSummary[] = activeRunsRaw.map((run) => {
    const list = runsByBot.get(run.botId) ?? [];
    list.push(run.runId);
    runsByBot.set(run.botId, list);
    const bot = profileMap.get(run.botId);
    const directive = bot ? computeDirectiveForRun(bot, run, now) : null;
    return {
      runId: run.runId,
      botId: run.botId,
      activePhaseId: run.activePhaseId,
      writePolicy: directive?.writePolicy ?? 'open',
      activeRequirementId: run.activeRequirementId ?? null,
      allowedPaths: run.allowedPaths ?? [],
      handoffFromRunId: run.handoffFromRunId ?? null,
      updatedAt: run.updatedAt,
    };
  });

  const bots: ProjectBotOverviewEntry[] = profiles.map((bot) => ({
    botId: bot.botId,
    name: bot.name,
    roleSummary: bot.roleSummary ?? null,
    collaborationRole:
      typeof bot.metadata?.collaborationRole === 'string' ? bot.metadata.collaborationRole : null,
    boundToRepo:
      bot.defaultRepoId === cleanRepoId ||
      Boolean(bot.boundWorkspaceIds?.includes(cleanRepoId)),
    activeRunIds: runsByBot.get(bot.botId) ?? [],
  }));

  return { repoId: cleanRepoId, bots, activeRuns };
}
