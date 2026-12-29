import { RELEASE_MANAGER, releaseAllows, releaseEvidence, releaseScope } from './release';
import { readRequirement } from '../control-plane/persistence/requirement-store';
import {
  applyAutoStageTransition,
  projectStagePolicy,
  stageDirectiveFields,
  type AutoStageTransitionResult,
} from './stage';
import { randomUUID } from 'node:crypto';
import { resolveBoundWorkflowSummary, type BoundWorkflowSummary } from './bound-workflow';
export { resolveBoundWorkflowSummary, type BoundWorkflowSummary };
import {
  assertValidBotId,
  assertValidRunId,
  BOT_SCHEMA_VERSION,
  getBotProfile,
  getBotRepoPolicy,
  listBotSessionRuns,
  readBotSessionRun,
  writeBotSessionRun,
} from './store';
import { recordBotOutcomeTelemetry } from './evolution';
import {
  collectPhaseEvidence,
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
import { assertRequirementExclusive } from './write-guard';
import { hasNewReadonlyAuditArtifact, shouldPreservePhaseArtifactsOnReset } from './readonly-progress';
import { resolveDispatchHint } from './dispatch-hint';
import {
  captureWorkflowMemoryOnCleanCompletion,
  recallWorkflowMemoriesForRun,
  type BotWorkflowMemoryMatch,
  type BotWorkflowMemoryRecord,
} from './workflow-memory';
import type {
  BotCadencePhase,
  BotCadencePolicy,
  BotExecutionProfile,
  BotProjectStage,
  BotSessionDirective,
  BotSessionRun,
  BotShiftReason,
  BotSteeringNote,
} from './types';

const phaseRecordedPaths = (r: BotSessionRun): string[] =>
  Array.from(new Set((r.recordedMutations ?? []).filter((m) => m.recordedAt >= r.phaseStartedAt).map((m) => m.path)));

function normalizeTargets(targets: string[] | undefined): string[] {
  if (!Array.isArray(targets)) return [];
  const seen = new Set<string>();
  return targets
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((clean) => Boolean(clean) && !seen.has(clean) && Boolean(seen.add(clean)))
    .slice(0, 64);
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

function resetPhaseState(run: BotSessionRun, phase: BotCadencePhase | undefined, nowIso: string): void {
  const a = phase
    ? computePhaseEntryAdaptiveBonus(phase, run.allowedPaths, run.cycleStats)
    : { bonusTurns: 0, bonusMinutes: 0, reason: null };
  run.adaptiveBonusTurns = a.bonusTurns;
  run.adaptiveBonusMinutes = a.bonusMinutes;
  run.adaptivePenaltyTurns = 0;
  run.adaptiveReason = a.reason;
  run.phaseStartedAt = run.lastShiftAt = run.updatedAt = nowIso;
  delete run.phaseEvidenceSince;
  run.phaseTurns = run.consecutiveSameTargetTurns = run.consecutiveSameFocusTurns = run.consecutiveNoProgressTurns = 0;
  run.lastTargets = [];
  run.lastFocusTag = null;
  run.blockedReason = null;
}

function isCanonicalRequirementClosed(controllerHome: string, requirementId: string | null | undefined): boolean {
  const cleanId = requirementId?.trim();
  if (!cleanId) return false;
  try {
    const rec = readRequirement({ controllerHome }, cleanId);
    return rec?.value.state === 'done' || rec?.value.state === 'cancelled';
  } catch {
    return false;
  }
}

function unbindClosedActiveRequirement(controllerHome: string, run: BotSessionRun, nowIso: string): boolean {
  if (run.status !== 'active' || !run.activeRequirementId) return false;
  if (run.botId === RELEASE_MANAGER && releaseAllows(controllerHome, run.repoId, run.activeRequirementId)) {
    return false;
  }
  if (!isCanonicalRequirementClosed(controllerHome, run.activeRequirementId)) return false;
  run.activeRequirementId = null;
  run.allowedPaths = [];
  run.lastTargets = [];
  run.lastFocusTag = null;
  run.consecutiveSameTargetTurns = 0;
  run.consecutiveSameFocusTurns = 0;
  run.consecutiveNoProgressTurns = 0;
  if (run.lastReview?.requirementId && isCanonicalRequirementClosed(controllerHome, run.lastReview.requirementId)) {
    run.lastReview = null;
  }
  run.updatedAt = nowIso;
  return true;
}

function resolvePhase(policy: BotCadencePolicy, index: number): { phase: BotCadencePhase; index: number } {
  const safeIndex = ((index % policy.phases.length) + policy.phases.length) % policy.phases.length;
  return { phase: policy.phases[safeIndex]!, index: safeIndex };
}

export function projectDirective(home: string, bot: BotExecutionProfile, run: BotSessionRun, now: Date) {
  const scope = releaseScope(home, run.repoId);
  const stagePolicy = projectStagePolicy(home, run.repoId);
  const effectiveStage: BotProjectStage | undefined = scope
    ? scope.mode === 'maintenance'
      ? 'maintenance'
      : 'release_converge'
    : stagePolicy?.stage;
  const directive = computeDirectiveForRun(bot, run, now, effectiveStage, stagePolicy?.plannedBacklogHigh);
  if (!directive) return directive;
  if (!scope && !stagePolicy) return directive;
  const stageFields = stageDirectiveFields(stagePolicy);
  if (scope) {
    const objective =
      bot.botId === RELEASE_MANAGER && scope.mode === 'release'
        ? scope.guidance + directive.objective
        : (stagePolicy?.guidance ?? scope.guidance);
    return { ...directive, objective, release: scope, ...stageFields };
  }
  const objective =
    stagePolicy!.stage === 'maintenance' ? stagePolicy!.guidance : `${stagePolicy!.guidance} ${directive.objective}`;
  return { ...directive, objective, ...stageFields };
}

export function computeDirectiveForRun(
  bot: BotExecutionProfile,
  run: BotSessionRun,
  now: Date = new Date(),
  projectStage?: BotProjectStage,
  plannedBacklogHigh?: boolean,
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
  } else if (effectiveCadenceMinutes !== undefined && sinceLastShiftMinutes >= effectiveCadenceMinutes) {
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
    effectiveCadenceMinutes !== undefined ? Math.max(0, effectiveCadenceMinutes - sinceLastShiftMinutes) : null;
  const remainingMinutes =
    remainingPhaseMinutes !== null && remainingCadenceMinutes !== null
      ? Math.min(remainingPhaseMinutes, remainingCadenceMinutes)
      : (remainingPhaseMinutes ?? remainingCadenceMinutes);
  const lastShiftReason = run.shifts.length > 0 ? run.shifts[run.shifts.length - 1]!.reason : null;
  const phaseArtifacts = run.phaseArtifacts?.[phase.id] ?? {};
  const recordedArtifactKeys = Object.keys(phaseArtifacts).filter((k) => Boolean(phaseArtifacts[k]?.trim()));
  const requiredArtifactKeys = phase.exitGate?.requiredArtifactKeys ?? [];
  const missingArtifactKeys = requiredArtifactKeys.filter((k) => !phaseArtifacts[k]?.trim());
  const deliveryLocked = phase.writePolicy === 'scoped' && Boolean(run.activeRequirementId);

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
    blockedReason: run.blockedReason ?? null,
    deliveryLocked,
    shiftRequired: shiftReason !== null,
    shiftReason,
    nextPhaseId: policy.phases.length > 1 ? next.phase.id : phase.id,
    nextPhaseTitle: policy.phases.length > 1 ? next.phase.title : phase.title,
    ...(run.lastReview ? { lastReview: run.lastReview } : {}),
    dispatchHint: resolveDispatchHint({ policy, phase, run, phaseArtifacts, projectStage, plannedBacklogHigh }),
    ...(run.steeringNotes?.some((n) => !n.acknowledgedAt)
      ? { pendingSteeringNotes: run.steeringNotes.filter((n) => !n.acknowledgedAt) }
      : {}),
  };
}

export function openBotSession(
  controllerHome: string,
  input: {
    botId: string;
    runId?: string;
    parentRunId?: string;
    repoId?: string;
    requirementId?: string;
    allowedPaths?: string[];
    newRun?: boolean;
    excludeRunIds?: string[];
    forceTakeover?: boolean;
    staleAfterMinutes?: number;
    now?: Date;
  },
): {
  bot: BotExecutionProfile;
  boundWorkflow: BoundWorkflowSummary | null;
  run: BotSessionRun;
  resumed: boolean;
  autoShifted: boolean;
  shiftReason: BotShiftReason | null;
  previousPhaseId: string | null;
  directive: BotSessionDirective | null;
  recalledWorkflowMemories: BotWorkflowMemoryMatch[];
} {
  let botId = assertValidBotId(input.botId);
  let bot = getBotProfile(controllerHome, botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const effectiveRepoId = input.repoId?.trim() || bot.defaultRepoId;

  const explicitRunId = input.runId ? assertValidRunId(input.runId) : null;
  const existingExplicitRun = explicitRunId ? readBotSessionRun(controllerHome, explicitRunId) : null;
  if (bot.lifecycle === 'archived' && !existingExplicitRun) {
    const repoPolicy = effectiveRepoId ? getBotRepoPolicy(controllerHome, effectiveRepoId) : null;
    const redirectBotId = repoPolicy?.defaultBotId?.trim();
    const redirectTarget =
      redirectBotId && redirectBotId !== botId ? getBotProfile(controllerHome, redirectBotId) : null;
    if (redirectTarget && redirectTarget.lifecycle !== 'archived') {
      botId = redirectTarget.botId;
      bot = redirectTarget;
    } else {
      throw new Error(`BOT_PROFILE_ARCHIVED: ${botId}`);
    }
  }
  const scope = releaseScope(controllerHome, effectiveRepoId);
  const requestedReqId = input.requirementId?.trim() || (scope?.mode === 'release' ? scope.id : undefined);
  if (botId === RELEASE_MANAGER && (!scope || requestedReqId !== scope.id || scope.mode !== 'release'))
    throw new Error('BOT_RELEASE_NOT_ACTIVE');
  if (requestedReqId && !releaseAllows(controllerHome, effectiveRepoId, requestedReqId))
    throw new Error('BOT_RELEASE_OUT_OF_SCOPE');
  const requestedPaths = normalizeTargets(input.allowedPaths);

  let run: BotSessionRun | null = null;
  let resumed = false;

  if (input.runId) {
    const explicitRunId = assertValidRunId(input.runId);
    run = readBotSessionRun(controllerHome, explicitRunId);
    if (run) {
      if (effectiveRepoId && run.repoId !== effectiveRepoId) throw new Error('BOT_RUN_REPO_MISMATCH');
      if (run.botId !== bot.botId) throw new Error(`BOT_RUN_OWNER_MISMATCH: ${explicitRunId}`);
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
    if (bot.botId === 'product-discoverer' && effectiveRepoId) {
      const stagePolicy = projectStagePolicy(controllerHome, effectiveRepoId, now);
      if (stagePolicy?.stage === 'release_converge' || stagePolicy?.stage === 'maintenance') {
        throw new Error(`BOT_DISCOVERY_BLOCKED_BY_STAGE: ${stagePolicy.stage}`);
      }
      if (stagePolicy?.discoveryBackpressureActive) {
        throw new Error(
          `BOT_DISCOVERY_BACKPRESSURE_ACTIVE: botDiscoveryOpen=${stagePolicy.botDiscoveryOpenCount}/${stagePolicy.discoveryBacklogCap}, ready=${stagePolicy.readyCount}`,
        );
      }
    }
    const firstPhase = bot.cadencePolicy?.phases[0];
    if (requestedReqId) {
      assertRequirementExclusive(controllerHome, {
        repoId: effectiveRepoId,
        requirementId: requestedReqId,
        excludeRunIds: input.excludeRunIds,
        incomingWritePolicy: firstPhase?.writePolicy ?? 'open',
        forceTakeover: input.forceTakeover,
        staleAfterMinutes: input.staleAfterMinutes,
        now,
      });
    }
    const runId = input.runId ? assertValidRunId(input.runId) : `botrun-${botId}-${randomUUID().slice(0, 8)}`;
    const repoRoot = resolveRepoRootForBotRun(controllerHome, effectiveRepoId);
    const scopePaths = firstPhase?.writePolicy === 'scoped' && requestedPaths.length > 0 ? requestedPaths : undefined;
    const baselineMtimes =
      bot.cadencePolicy?.antiSpin?.sampleRepoGitTargets !== false ? sampleGitDirtyMtimes(repoRoot, scopePaths) : null;
    run = writeBotSessionRun(controllerHome, {
      schemaVersion: BOT_SCHEMA_VERSION,
      runId,
      botId: bot.botId,
      parentRunId: input.parentRunId?.trim() || null,
      ...(effectiveRepoId ? { repoId: effectiveRepoId } : {}),
      ...(bot.workflowId ? { workflowId: bot.workflowId } : {}),
      status: 'active',
      activePhaseIndex: 0,
      activePhaseId: firstPhase?.id ?? null,
      activeRequirementId: requestedReqId ?? null,
      allowedPaths: requestedPaths,
      phaseArtifacts: {},
      blockedReason: null,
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

  if (resumed && run.status === 'active' && unbindClosedActiveRequirement(controllerHome, run, nowIso)) {
    writeBotSessionRun(controllerHome, run);
  }
  if (
    resumed &&
    run.status === 'active' &&
    scope &&
    requestedReqId &&
    !releaseAllows(controllerHome, run.repoId, run.activeRequirementId)
  ) {
    assertRequirementExclusive(controllerHome, {
      repoId: run.repoId,
      requirementId: requestedReqId,
      excludeRunIds: [run.runId, ...(input.excludeRunIds ?? [])],
      incomingWritePolicy: bot.cadencePolicy?.phases[0]?.writePolicy ?? 'open',
      forceTakeover: input.forceTakeover,
      staleAfterMinutes: input.staleAfterMinutes,
      now,
    });
    run.activeRequirementId = requestedReqId;
    run.allowedPaths = [];
    run.phaseArtifacts = {};
    run.activePhaseIndex = 0;
    run.activePhaseId = bot.cadencePolicy?.phases[0]?.id ?? null;
    resetPhaseState(run, bot.cadencePolicy?.phases[0], nowIso);
    writeBotSessionRun(controllerHome, run);
  }
  let autoShifted = false;
  let shiftReason: BotShiftReason | null = null;
  let previousPhaseId: string | null = null;

  if (resumed && run.status === 'active' && bot.cadencePolicy && bot.cadencePolicy.phases.length > 0) {
    const preDirective = computeDirectiveForRun(bot, run, now);
    if (preDirective?.shiftRequired && preDirective.shiftReason) {
      const currentPhase = resolvePhase(bot.cadencePolicy, run.activePhaseIndex).phase;
      const isTimeOnlyShift =
        preDirective.shiftReason === 'time_budget_exhausted' || preDirective.shiftReason === 'cadence_interval_elapsed';
      const recordedMutationPaths = phaseRecordedPaths(run);
      const gateFailed =
        Boolean(currentPhase.exitGate || recordedMutationPaths.length > 0) &&
        !evaluatePhaseExitGate({
          phase: currentPhase,
          run,
          mergedArtifacts: run.phaseArtifacts?.[currentPhase.id] ?? {},
          effectiveTargets: recordedMutationPaths,
          newlyModifiedGitTargets: [],
          recordedMutationPaths,
          ...collectPhaseEvidence(
            run.turns,
            currentPhase.id,
            run.phaseEvidenceSince ?? run.phaseStartedAt,
            run.activeRequirementId,
          ),
        }).passed;
      if (
        isTimeOnlyShift &&
        currentPhase.writePolicy === 'readonly' &&
        gateFailed &&
        recordedMutationPaths.length === 0
      ) {
        run.phaseEvidenceSince ??= run.phaseStartedAt;
        run.phaseStartedAt = run.lastShiftAt = run.updatedAt = nowIso;
        run.blockedReason = null;
        writeBotSessionRun(controllerHome, run);
      } else if (
        (currentPhase.writePolicy === 'scoped' || recordedMutationPaths.length > 0 || bot.botId === RELEASE_MANAGER) &&
        gateFailed
      ) {
        run.blockedReason = preDirective.shiftReason;
        run.updatedAt = nowIso;
        writeBotSessionRun(controllerHome, run);
      } else {
        const transition = applyPhaseTransition(
          controllerHome,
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
    directive: projectDirective(controllerHome, bot, run, now),
    recalledWorkflowMemories: recallWorkflowMemoriesForRun(controllerHome, bot, run),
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
  recalledWorkflowMemories: BotWorkflowMemoryMatch[];
} {
  const run = readBotSessionRun(controllerHome, runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${runId}`);
  const bot = getBotProfile(controllerHome, run.botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${run.botId}`);
  if (unbindClosedActiveRequirement(controllerHome, run, now.toISOString())) {
    writeBotSessionRun(controllerHome, run);
  }
  return {
    bot,
    boundWorkflow: resolveBoundWorkflowSummary(controllerHome, bot.workflowId),
    run,
    directive: projectDirective(controllerHome, bot, run, now),
    recalledWorkflowMemories: recallWorkflowMemoriesForRun(controllerHome, bot, run),
  };
}

function applyPhaseTransition(
  controllerHome: string,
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

  const prevIndex = run.activePhaseIndex;
  const prevPhase = resolvePhase(policy, prevIndex).phase;
  const previousPhaseId = run.activePhaseId ?? prevPhase.id;
  let nextIndex = (prevIndex + 1) % policy.phases.length;
  if (targetPhaseId) {
    const foundIndex = policy.phases.findIndex((p) => p.id === targetPhaseId);
    if (foundIndex < 0) throw new Error(`BOT_CADENCE_PHASE_NOT_FOUND: ${targetPhaseId}`);
    nextIndex = foundIndex;
  }
  if (bot.botId === RELEASE_MANAGER && nextIndex !== prevIndex + 1 && !(nextIndex === 2 && prevIndex >= 3))
    throw new Error('BOT_RELEASE_PHASE_ORDER');
  if (bot.botId === RELEASE_MANAGER && !releaseAllows(controllerHome, run.repoId, run.activeRequirementId))
    throw new Error('BOT_RELEASE_NOT_ACTIVE');
  const nextPhase = policy.phases[nextIndex]!;
  const nextWritePolicy = nextPhase.writePolicy ?? 'open';
  const prevWritePolicy = prevPhase.writePolicy ?? 'open';
  const prevPhaseArtifacts = run.phaseArtifacts?.[previousPhaseId] ?? {};
  const carriedDiscoveredIssues = prevPhaseArtifacts.discoveredIssues?.trim() || '';
  const carriedVerdict = prevPhaseArtifacts.reviewVerdict?.trim() || '';
  const scopeReqId = releaseScope(controllerHome, run.repoId)?.id ?? null;
  const nextReqId =
    nextIndex === 0
      ? (scopeReqId ?? (carriedDiscoveredIssues ? (run.activeRequirementId ?? null) : null))
      : run.activeRequirementId;
  if (nextWritePolicy !== 'readonly' && nextReqId && (nextIndex === 0 || prevWritePolicy === 'readonly')) {
    assertRequirementExclusive(controllerHome, {
      repoId: run.repoId,
      requirementId: nextReqId,
      excludeRunIds: [run.runId],
      incomingWritePolicy: nextWritePolicy,
      now,
    });
  }
  const nowIso = now.toISOString();

  run.activePhaseIndex = nextIndex;
  if (prevPhase.writePolicy === 'scoped' || nextIndex === 0) {
    const stats = run.cycleStats ?? { completedCycles: 0, cleanCycles: 0, spinCycles: 0 };
    if (nextIndex === 0) stats.completedCycles += 1;
    if (reason === 'anti_spin_triggered') stats.spinCycles += 1;
    else if (reason === 'manual' && prevPhase.writePolicy === 'scoped') stats.cleanCycles += 1;
    run.cycleStats = stats;
  }
  run.activePhaseId = nextPhase.id;
  run.blockedReason = null;
  if (bot.botId === RELEASE_MANAGER && run.phaseArtifacts) delete run.phaseArtifacts[nextPhase.id];
  if (nextIndex === 0) {
    if (carriedDiscoveredIssues) {
      run.lastReview = {
        sourcePhaseId: previousPhaseId,
        ...(carriedVerdict ? { verdict: carriedVerdict.slice(0, 400) } : {}),
        discoveredIssues: carriedDiscoveredIssues.slice(0, 1200),
        requirementId: run.activeRequirementId ?? null,
        recordedAt: nowIso,
      };
    }
    run.activeRequirementId = nextReqId;
    run.allowedPaths = [];
    if (!shouldPreservePhaseArtifactsOnReset(previousPhaseId, nextPhase.id, prevWritePolicy)) run.phaseArtifacts = {};
  }
  resetPhaseState(run, nextPhase, nowIso);
  run.shifts.push({
    shiftedAt: nowIso,
    fromPhaseId: previousPhaseId,
    toPhaseId: nextPhase.id,
    reason,
    ...(note?.trim() ? { note: note.trim() } : {}),
  });
  if (run.shifts.length > 100) run.shifts = run.shifts.slice(-100);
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

function tryAutoStageTransition(
  controllerHome: string,
  repoId: string | undefined,
  now: Date,
): { stageTransition?: AutoStageTransitionResult; stageTransitionError?: string } {
  if (!repoId) return {};
  try {
    const autoRes = applyAutoStageTransition(controllerHome, repoId, now);
    return autoRes.transitioned ? { stageTransition: autoRes } : {};
  } catch (err) {
    return { stageTransitionError: err instanceof Error ? err.message : String(err) };
  }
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
  blocked: boolean;
  shiftReason: BotShiftReason | null;
  previousPhaseId: string | null;
  observedGitTargets: string[];
  inferredFocusTag: string | null;
  verifiedEvidenceRefs: string[];
  gateViolations: string[];
  scopeWarnings: string[];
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
  if (
    selectedRequirementId &&
    (!releaseAllows(controllerHome, run.repoId, selectedRequirementId) ||
      (bot.botId === RELEASE_MANAGER && selectedRequirementId !== releaseScope(controllerHome, run.repoId)?.id))
  ) {
    throw new Error('BOT_RELEASE_OUT_OF_SCOPE');
  }
  const previousPhaseId = run.activePhaseId;

  const currentPhase =
    bot.cadencePolicy && bot.cadencePolicy.phases.length > 0
      ? resolvePhase(bot.cadencePolicy, run.activePhaseIndex).phase
      : undefined;

  if (selectedRequirementId && selectedRequirementId !== run.activeRequirementId) {
    assertRequirementExclusive(controllerHome, {
      repoId: run.repoId,
      requirementId: selectedRequirementId,
      excludeRunIds: [run.runId],
      incomingWritePolicy: currentPhase?.writePolicy ?? 'open',
      now,
    });
  }

  const effectiveAllowedPaths = allowedPathsInput.length > 0 ? allowedPathsInput : (run.allowedPaths ?? []);
  const sampleScope =
    currentPhase?.writePolicy === 'scoped' && effectiveAllowedPaths.length > 0 ? effectiveAllowedPaths : undefined;

  const repoRoot = input.repoRootOverride ?? resolveRepoRootForBotRun(controllerHome, run.repoId);
  const shouldSampleGit = bot.cadencePolicy?.antiSpin?.sampleRepoGitTargets !== false;
  const currentGitMtimes = shouldSampleGit ? sampleGitDirtyMtimes(repoRoot, sampleScope) : null;
  const observedGitTargets =
    run.lastGitMtimes !== undefined ? computeGitTurnDelta(run.lastGitMtimes, currentGitMtimes) : [];
  const recordedMutationPaths = phaseRecordedPaths(run);
  const effectiveTargets = Array.from(
    new Set([...callerTargets, ...recordedMutationPaths, ...observedGitTargets]),
  ).slice(0, 64);
  const hasPeerActiveRuns = listBotSessionRuns(controllerHome, {
    repoId: run.repoId,
    status: 'active',
    limit: 20,
  }).some((r) => r.runId !== run.runId);

  const inferredFocusTag = inferFocusTagFromPaths(
    recordedMutationPaths.length > 0
      ? recordedMutationPaths
      : observedGitTargets.length > 0
        ? observedGitTargets
        : effectiveTargets,
    bot.cadencePolicy?.antiSpin?.autoFocusRules,
  );
  const explicitFocusTag = normalizeFocusTag(input.focusTag);
  const effectiveFocusTag = inferredFocusTag ?? explicitFocusTag;
  const effectiveRequirementId = selectedRequirementId ?? run.activeRequirementId;
  const verifiedEvidenceRefs =
    bot.botId === RELEASE_MANAGER
      ? releaseEvidence(controllerHome, run.repoId, effectiveRequirementId, run.activePhaseId, evidenceRefs)
      : verifyEvidenceRefs(evidenceRefs, repoRoot).verifiedRefs;

  const phaseKey = currentPhase?.id ?? previousPhaseId ?? 'unphased';
  const previousRequirementId = run.activeRequirementId?.trim() || null;
  const incomingRequirementId = selectedRequirementId?.trim() || null;
  const requirementSwitched = Boolean(
    previousRequirementId && incomingRequirementId && incomingRequirementId !== previousRequirementId,
  );
  const mergedArtifacts = requirementSwitched
    ? { ...newArtifacts }
    : { ...(run.phaseArtifacts?.[phaseKey] ?? {}), ...newArtifacts };
  const priorEvidence = collectPhaseEvidence(
    run.turns,
    phaseKey,
    run.phaseEvidenceSince ?? run.phaseStartedAt,
    effectiveRequirementId,
  );
  const phaseEvidenceRefs = Array.from(new Set([...priorEvidence.phaseEvidenceRefs, ...evidenceRefs]));
  const phaseVerifiedEvidenceRefs = Array.from(
    new Set([...priorEvidence.verifiedEvidenceRefs, ...verifiedEvidenceRefs]),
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
        recordedMutationPaths,
        hasPeerActiveRuns,
        phaseEvidenceRefs,
        verifiedEvidenceRefs: phaseVerifiedEvidenceRefs,
      })
    : { passed: true, reasons: [], warnings: [], missingArtifactKeys: [], violatedPaths: [] };

  const wantsManualExit = input.forceShift === true || Boolean(input.nextPhaseId);
  if (wantsManualExit && !gateEval.passed) {
    throw new Error(`BOT_PHASE_EXIT_GATE_BLOCKED: ${gateEval.reasons.join(' | ')}`);
  }

  if (selectedRequirementId) run.activeRequirementId = selectedRequirementId;
  const activeRequirementClosed = Boolean(
    run.activeRequirementId && closedRequirementIds.includes(run.activeRequirementId),
  );
  const previousRequirementClosed = Boolean(
    previousRequirementId && closedRequirementIds.includes(previousRequirementId),
  );
  if (activeRequirementClosed) {
    run.activeRequirementId = null;
  }
  if (
    closedRequirementIds.length > 0 &&
    run.lastReview?.requirementId &&
    closedRequirementIds.includes(run.lastReview.requirementId)
  ) {
    run.lastReview = null;
  }
  if (activeRequirementClosed) {
    run.allowedPaths = [];
  } else if (allowedPathsInput.length > 0) {
    run.allowedPaths = allowedPathsInput;
  } else if (requirementSwitched && previousRequirementClosed) {
    run.allowedPaths = [];
  }
  if (requirementSwitched || activeRequirementClosed) {
    const nextPhaseArtifacts = { ...(run.phaseArtifacts ?? {}) };
    const artifactsForNext = activeRequirementClosed ? newArtifacts : mergedArtifacts;
    if (Object.keys(artifactsForNext).length > 0) nextPhaseArtifacts[phaseKey] = artifactsForNext;
    else delete nextPhaseArtifacts[phaseKey];
    run.phaseArtifacts = nextPhaseArtifacts;
  } else if (Object.keys(mergedArtifacts).length > 0) {
    run.phaseArtifacts = { ...(run.phaseArtifacts ?? {}), [phaseKey]: mergedArtifacts };
  }
  if (currentGitMtimes) run.lastGitMtimes = currentGitMtimes;

  run.totalTurns += 1;
  run.phaseTurns += 1;

  const requireProgress = bot.cadencePolicy?.antiSpin?.requireRequirementProgress ?? true;
  const envBlocked =
    Boolean(newArtifacts.envBlocked?.trim() || newArtifacts.env_blocked?.trim()) ||
    /\b(HOST_RESOURCE_PRESSURE|cpu_overloaded)\b/i.test(summary);
  const STRUCTURAL_REFACTOR_KEYS = ['refactorMilestone', 'architectureDiff', 'beforeAfter', 'excavationNotes'];
  const hasStructuralMilestoneArtifact = STRUCTURAL_REFACTOR_KEYS.some((k) => Boolean(newArtifacts[k]?.trim()));
  const hasStructuralRefactorProgress =
    currentPhase?.writePolicy !== 'readonly' &&
    !envBlocked &&
    (hasStructuralMilestoneArtifact || effectiveTargets.length >= 2);
  const madeRequirementProgress =
    verifiedEvidenceRefs.length > 0 ||
    hasNewReadonlyAuditArtifact(currentPhase?.writePolicy, newArtifacts, run.turns[run.turns.length - 1]);
  const effectiveProgress = madeRequirementProgress || hasStructuralRefactorProgress;

  if (!envBlocked) {
    run.consecutiveNoProgressTurns = effectiveProgress ? 0 : (run.consecutiveNoProgressTurns ?? 0) + 1;

    if (effectiveTargets.length > 0 && hasTargetOverlap(run.lastTargets, effectiveTargets)) {
      run.consecutiveSameTargetTurns = !requireProgress || !effectiveProgress ? run.consecutiveSameTargetTurns + 1 : 0;
    } else {
      run.consecutiveSameTargetTurns = effectiveTargets.length > 0 ? 1 : 0;
    }
    if (effectiveTargets.length > 0) run.lastTargets = effectiveTargets;

    if (effectiveFocusTag) {
      if (run.lastFocusTag && run.lastFocusTag === effectiveFocusTag) {
        run.consecutiveSameFocusTurns =
          !requireProgress || !effectiveProgress ? (run.consecutiveSameFocusTurns ?? 0) + 1 : 0;
      } else {
        run.consecutiveSameFocusTurns = 1;
      }
      run.lastFocusTag = effectiveFocusTag;
    } else if (effectiveProgress) {
      run.consecutiveSameFocusTurns = 0;
    }
  }
  if (activeRequirementClosed) {
    run.lastTargets = [];
    run.lastFocusTag = null;
    run.consecutiveSameTargetTurns = 0;
    run.consecutiveSameFocusTurns = 0;
    run.consecutiveNoProgressTurns = 0;
  }

  if (currentPhase && !wantsManualExit) {
    const hasHardViolation = gateEval.reasons.some(
      (r) => r.startsWith('READONLY_PHASE_MUTATION') || r.startsWith('DENIED_PATH_MUTATION'),
    );
    const isSpinning =
      !envBlocked &&
      ((bot.cadencePolicy?.antiSpin?.maxConsecutiveSameTargetTurns !== undefined &&
        run.consecutiveSameTargetTurns >= bot.cadencePolicy.antiSpin.maxConsecutiveSameTargetTurns) ||
        (bot.cadencePolicy?.antiSpin?.maxConsecutiveSameFocusTurns !== undefined &&
          (run.consecutiveSameFocusTurns ?? 0) >= bot.cadencePolicy.antiSpin.maxConsecutiveSameFocusTurns));
    applyTurnAdaptiveBudget({
      phase: currentPhase,
      run,
      madeVerifiedProgress: madeRequirementProgress,
      hasStructuralProgress: hasStructuralRefactorProgress,
      envBlocked,
      hasHardViolation,
      isSpinning,
    });
  }

  const preShiftDirective = computeDirectiveForRun(bot, run, now);
  let shifted = false;
  let blocked = false;
  let shiftReason: BotShiftReason | null = null;
  let shiftedToPhaseId: string | undefined;

  if (bot.cadencePolicy && bot.cadencePolicy.phases.length > 0) {
    if (wantsManualExit) shiftReason = 'manual';
    else if (preShiftDirective?.shiftRequired && preShiftDirective.shiftReason)
      shiftReason = preShiftDirective.shiftReason;

    if (shiftReason) {
      const isTimeOnlyShift = shiftReason === 'time_budget_exhausted' || shiftReason === 'cadence_interval_elapsed';
      if (
        !wantsManualExit &&
        isTimeOnlyShift &&
        currentPhase?.writePolicy === 'readonly' &&
        !gateEval.passed &&
        recordedMutationPaths.length === 0
      ) {
        run.phaseEvidenceSince ??= run.phaseStartedAt;
        run.phaseStartedAt = run.lastShiftAt = run.updatedAt = nowIso;
        run.blockedReason = null;
      } else if (
        !wantsManualExit &&
        !gateEval.passed &&
        (currentPhase?.writePolicy === 'scoped' || recordedMutationPaths.length > 0 || bot.botId === RELEASE_MANAGER)
      ) {
        blocked = true;
        run.blockedReason = shiftReason;
      } else {
        const transition = applyPhaseTransition(controllerHome, bot, run, shiftReason, now, input.nextPhaseId);
        shifted = true;
        shiftedToPhaseId = transition.nextPhaseId ?? undefined;
      }
    } else {
      run.blockedReason = null;
    }
  }

  run.turns.push({
    turnNumber: run.totalTurns,
    recordedAt: nowIso,
    phaseId: previousPhaseId ?? 'unphased',
    summary,
    ...(effectiveFocusTag ? { focusTag: effectiveFocusTag } : {}),
    ...(inferredFocusTag ? { inferredFocusTag } : {}),
    ...(effectiveRequirementId ? { selectedRequirementId: effectiveRequirementId } : {}),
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
  if (run.turns.length > 200) run.turns = run.turns.slice(-200);
  run.updatedAt = nowIso;
  writeBotSessionRun(controllerHome, run);

  const { stageTransition, stageTransitionError } = tryAutoStageTransition(controllerHome, run.repoId, now);
  const finalRun = stageTransition?.closedRunIds?.includes(run.runId)
    ? (readBotSessionRun(controllerHome, run.runId) ?? run)
    : run;

  return {
    run: finalRun,
    shifted,
    blocked,
    shiftReason,
    previousPhaseId,
    observedGitTargets,
    inferredFocusTag,
    verifiedEvidenceRefs,
    gateViolations: gateEval.reasons,
    scopeWarnings: gateEval.warnings,
    ...(stageTransition ? { stageTransition } : {}),
    ...(stageTransitionError ? { stageTransitionError } : {}),
    directive: projectDirective(controllerHome, bot, finalRun, now),
  };
}

export function shiftBotSessionPhase(
  controllerHome: string,
  input: { runId: string; reason?: BotShiftReason; targetPhaseId?: string; note?: string; now?: Date },
): {
  run: BotSessionRun;
  shifted: boolean;
  shiftReason: BotShiftReason;
  previousPhaseId: string | null;
  directive: BotSessionDirective | null;
} {
  const run = readBotSessionRun(controllerHome, input.runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${input.runId}`);
  if (run.status === 'completed') throw new Error(`BOT_RUN_ALREADY_COMPLETED: ${input.runId}`);
  const bot = getBotProfile(controllerHome, run.botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${run.botId}`);
  if (!bot.cadencePolicy?.phases.length) throw new Error(`BOT_CADENCE_POLICY_NOT_CONFIGURED: ${bot.botId}`);

  const now = input.now ?? new Date();
  const reason: BotShiftReason = input.reason ?? 'manual';
  const currentPhase = resolvePhase(bot.cadencePolicy, run.activePhaseIndex).phase;
  const recordedMutationPaths = phaseRecordedPaths(run);
  if (
    reason === 'manual' ||
    bot.botId === RELEASE_MANAGER ||
    currentPhase.writePolicy === 'scoped' ||
    recordedMutationPaths.length > 0
  ) {
    const phaseKey = currentPhase.id;
    const priorEvidence = collectPhaseEvidence(
      run.turns,
      phaseKey,
      run.phaseEvidenceSince ?? run.phaseStartedAt,
      run.activeRequirementId,
    );
    const gateEval = evaluatePhaseExitGate({
      phase: currentPhase,
      run,
      mergedArtifacts: run.phaseArtifacts?.[phaseKey] ?? {},
      effectiveTargets: recordedMutationPaths,
      newlyModifiedGitTargets: [],
      recordedMutationPaths,
      ...priorEvidence,
    });
    if (!gateEval.passed) throw new Error(`BOT_PHASE_EXIT_GATE_BLOCKED: ${gateEval.reasons.join(' | ')}`);
  }
  const transition = applyPhaseTransition(controllerHome, bot, run, reason, now, input.targetPhaseId, input.note);
  writeBotSessionRun(controllerHome, run);
  return {
    run,
    shifted: true,
    shiftReason: reason,
    previousPhaseId: transition.previousPhaseId,
    directive: projectDirective(controllerHome, bot, run, now),
  };
}

export function completeBotSessionRun(
  controllerHome: string,
  input: { runId: string; summary?: string; outcome?: 'clean' | 'failed' | 'cancelled'; now?: Date },
): {
  run: BotSessionRun;
  completed: boolean;
  autoRolledBackFromRevision: number | null;
  stageTransition?: AutoStageTransitionResult;
  stageTransitionError?: string;
  recordedWorkflowMemory?: BotWorkflowMemoryRecord;
} {
  const run = readBotSessionRun(controllerHome, input.runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${input.runId}`);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const alreadyCompleted = run.status === 'completed';
  if (!alreadyCompleted && run.botId === RELEASE_MANAGER && (input.outcome ?? 'clean') === 'clean') {
    const scope = releaseScope(controllerHome, run.repoId);
    if (scope?.mode !== 'maintenance' || !scope.targets.includes(run.activeRequirementId ?? ''))
      throw new Error('BOT_RELEASE_NOT_ACCEPTED');
  }
  const outcome = input.outcome ?? 'clean';
  run.status = 'completed';
  run.outcome = outcome;
  run.blockedReason = null;
  run.completedAt = run.completedAt ?? nowIso;
  if (input.summary?.trim()) run.completionSummary = input.summary.trim().slice(0, 4000);
  run.updatedAt = nowIso;
  writeBotSessionRun(controllerHome, run);

  let autoRolledBackFromRevision: number | null = null;
  if (!alreadyCompleted && (outcome === 'clean' || outcome === 'failed')) {
    autoRolledBackFromRevision = recordBotOutcomeTelemetry(controllerHome, {
      botId: run.botId,
      outcome,
      now,
    }).autoRolledBackFromRevision;
  }
  const recordedWorkflowMemory: BotWorkflowMemoryRecord | undefined =
    !alreadyCompleted && outcome === 'clean'
      ? captureWorkflowMemoryOnCleanCompletion(
          controllerHome,
          getBotProfile(controllerHome, run.botId) ?? undefined,
          run,
          input.summary,
          now,
        )
      : undefined;
  const { stageTransition, stageTransitionError } =
    !alreadyCompleted && outcome === 'clean' ? tryAutoStageTransition(controllerHome, run.repoId, now) : {};
  return {
    run,
    completed: !alreadyCompleted,
    autoRolledBackFromRevision,
    ...(stageTransition ? { stageTransition } : {}),
    ...(stageTransitionError ? { stageTransitionError } : {}),
    ...(recordedWorkflowMemory ? { recordedWorkflowMemory } : {}),
  };
}

const MAX_BOT_STEERING_NOTES = 50;
const MAX_BOT_STEERING_TEXT_CHARS = 2000;

export function recordBotSessionSteeringNote(
  controllerHome: string,
  input: {
    runId: string;
    text: string;
    source?: 'user' | 'operator' | 'system';
    now?: Date;
  },
): {
  run: BotSessionRun;
  steeringNote: BotSteeringNote;
  directive: BotSessionDirective | null;
} {
  const run = readBotSessionRun(controllerHome, input.runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${input.runId}`);
  if (run.status !== 'active') throw new Error(`BOT_RUN_NOT_ACTIVE: ${input.runId}`);
  const bot = getBotProfile(controllerHome, run.botId);
  if (!bot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${run.botId}`);
  const trimmed = input.text.trim();
  if (!trimmed) throw new Error('BOT_STEERING_NOTE_EMPTY');
  if (trimmed.length > MAX_BOT_STEERING_TEXT_CHARS) {
    throw new Error(`BOT_STEERING_NOTE_TOO_LONG: max ${MAX_BOT_STEERING_TEXT_CHARS} chars`);
  }
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const steeringNote: BotSteeringNote = {
    noteId: `steer_${randomUUID().slice(0, 12)}`,
    text: trimmed,
    source: input.source ?? 'user',
    createdAt: nowIso,
    acknowledgedAt: null,
  };
  const nextNotes = [...(run.steeringNotes ?? []), steeringNote];
  run.steeringNotes =
    nextNotes.length > MAX_BOT_STEERING_NOTES ? nextNotes.slice(nextNotes.length - MAX_BOT_STEERING_NOTES) : nextNotes;
  run.updatedAt = nowIso;
  writeBotSessionRun(controllerHome, run);
  return {
    run,
    steeringNote,
    directive: projectDirective(controllerHome, bot, run, now),
  };
}

export function acknowledgeBotSessionSteeringNotes(
  controllerHome: string,
  input: {
    runId: string;
    noteIds?: string[];
    now?: Date;
  },
): { run: BotSessionRun; acknowledgedCount: number } {
  const run = readBotSessionRun(controllerHome, input.runId);
  if (!run) throw new Error(`BOT_RUN_NOT_FOUND: ${input.runId}`);
  const existing = run.steeringNotes ?? [];
  if (existing.length === 0) return { run, acknowledgedCount: 0 };
  const targetSet =
    input.noteIds && input.noteIds.length > 0 ? new Set(input.noteIds.map((id) => id.trim()).filter(Boolean)) : null;
  const nowIso = (input.now ?? new Date()).toISOString();
  let acknowledgedCount = 0;
  run.steeringNotes = existing.map((note) => {
    if (note.acknowledgedAt) return note;
    if (targetSet && !targetSet.has(note.noteId)) return note;
    acknowledgedCount += 1;
    return { ...note, acknowledgedAt: nowIso };
  });
  if (acknowledgedCount > 0) {
    run.updatedAt = nowIso;
    writeBotSessionRun(controllerHome, run);
  }
  return { run, acknowledgedCount };
}
