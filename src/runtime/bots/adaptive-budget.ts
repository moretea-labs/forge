import type { BotCadencePhase, BotCycleStats, BotSessionRun } from './types';

export interface EffectivePhaseBudget {
  baseMaxTurns: number | null;
  effectiveMaxTurns: number | null;
  baseMaxMinutes: number | null;
  effectiveMaxMinutes: number | null;
  adaptiveBudgetDelta: number;
}

function finiteOr(value: number | null | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function resolveEffectivePhaseBudget(
  phase: BotCadencePhase,
  run: BotSessionRun,
): EffectivePhaseBudget {
  const baseMaxTurns = finiteOrNull(phase.maxTurns);
  const baseMaxMinutes = finiteOrNull(phase.maxMinutes);
  const adaptive = phase.adaptiveBudget;
  if (!adaptive) {
    return {
      baseMaxTurns,
      effectiveMaxTurns: baseMaxTurns,
      baseMaxMinutes,
      effectiveMaxMinutes: baseMaxMinutes,
      adaptiveBudgetDelta: 0,
    };
  }

  const bonusTurns = finiteOr(run.adaptiveBonusTurns, 0);
  const penaltyTurns = finiteOr(run.adaptivePenaltyTurns, 0);
  const rawDelta = bonusTurns - penaltyTurns;

  let effectiveMaxTurns = baseMaxTurns;
  if (baseMaxTurns !== null) {
    const hardMax = finiteOr(adaptive.hardMaxTurns, Math.max(baseMaxTurns, baseMaxTurns + 4));
    effectiveMaxTurns = Math.max(1, Math.min(hardMax, baseMaxTurns + rawDelta));
  }

  let effectiveMaxMinutes = baseMaxMinutes;
  if (baseMaxMinutes !== null) {
    const bonusMin = finiteOr(run.adaptiveBonusMinutes, 0);
    const hardMin = finiteOr(adaptive.hardMaxMinutes, Math.max(baseMaxMinutes, baseMaxMinutes + 45));
    effectiveMaxMinutes = Math.max(5, Math.min(hardMin, baseMaxMinutes + bonusMin));
  }

  return {
    baseMaxTurns,
    effectiveMaxTurns,
    baseMaxMinutes,
    effectiveMaxMinutes,
    adaptiveBudgetDelta: effectiveMaxTurns !== null && baseMaxTurns !== null ? effectiveMaxTurns - baseMaxTurns : 0,
  };
}

export function computePhaseEntryAdaptiveBonus(
  phase: BotCadencePhase,
  allowedPaths: string[] | undefined,
  cycleStats: BotCycleStats | undefined,
): { bonusTurns: number; bonusMinutes: number; reason: string | null } {
  const adaptive = phase.adaptiveBudget;
  if (!adaptive) return { bonusTurns: 0, bonusMinutes: 0, reason: null };

  let bonusTurns = 0;
  let bonusMinutes = 0;
  const reasons: string[] = [];

  if (adaptive.scopeScaleByAllowedPaths && Array.isArray(allowedPaths)) {
    if (allowedPaths.length >= 4) {
      bonusTurns += 2;
      bonusMinutes += 20;
      reasons.push(`scope_scale:+2t(${allowedPaths.length}_paths)`);
    } else if (allowedPaths.length >= 2) {
      bonusTurns += 1;
      bonusMinutes += 10;
      reasons.push(`scope_scale:+1t(${allowedPaths.length}_paths)`);
    }
  }

  const completedCycles = finiteOr(cycleStats?.completedCycles, 0);
  const spinCycles = finiteOr(cycleStats?.spinCycles, 0);
  const cleanCycles = finiteOr(cycleStats?.cleanCycles, 0);
  if (completedCycles > 0) {
    if (spinCycles > cleanCycles) {
      bonusTurns -= 1;
      reasons.push(`cycle_feedback:-1t(spin=${spinCycles}>clean=${cleanCycles})`);
    } else if (cleanCycles >= 2 && spinCycles === 0) {
      bonusTurns += 1;
      reasons.push(`cycle_feedback:+1t(clean=${cleanCycles})`);
    }
  }

  return {
    bonusTurns,
    bonusMinutes,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
  };
}

export function applyTurnAdaptiveBudget(input: {
  phase: BotCadencePhase;
  run: BotSessionRun;
  madeVerifiedProgress: boolean;
  hasStructuralProgress?: boolean;
  envBlocked?: boolean;
  hasHardViolation: boolean;
  isSpinning: boolean;
}): { deltaTurns: number; deltaMinutes: number; reason: string | null } {
  if (input.envBlocked) {
    const reason = 'env_blocked:paused';
    input.run.adaptiveReason = reason;
    return { deltaTurns: 0, deltaMinutes: 0, reason };
  }

  const adaptive = input.phase.adaptiveBudget;
  if (!adaptive) return { deltaTurns: 0, deltaMinutes: 0, reason: null };

  const currentBonusTurns = finiteOr(input.run.adaptiveBonusTurns, 0);
  const currentBonusMin = finiteOr(input.run.adaptiveBonusMinutes, 0);
  const currentPenaltyTurns = finiteOr(input.run.adaptivePenaltyTurns, 0);

  if (input.hasHardViolation || (input.isSpinning && !input.madeVerifiedProgress && !input.hasStructuralProgress)) {
    const penalty = Math.max(0, finiteOr(adaptive.penaltyTurnsOnSpin, 1));
    input.run.adaptivePenaltyTurns = currentPenaltyTurns + penalty;
    const reason = input.hasHardViolation
      ? `violation_penalty:-${penalty}t`
      : `spin_penalty:-${penalty}t`;
    input.run.adaptiveReason = reason;
    return { deltaTurns: -penalty, deltaMinutes: 0, reason };
  }

  if (input.madeVerifiedProgress || input.hasStructuralProgress) {
    const extTurns = Math.max(0, finiteOr(adaptive.extendTurnsOnProgress, 1));
    const extMin = Math.max(0, finiteOr(adaptive.extendMinutesOnProgress, 15));
    const baseMaxTurns = finiteOr(input.phase.maxTurns, 0);
    const hardMaxTurns = finiteOr(adaptive.hardMaxTurns, baseMaxTurns + 4);
    const maxAllowedBonusTurns = Math.max(0, hardMaxTurns - baseMaxTurns + currentPenaltyTurns);
    const nextBonusTurns = Math.min(maxAllowedBonusTurns, currentBonusTurns + extTurns);
    const actualDeltaTurns = nextBonusTurns - currentBonusTurns;

    const baseMaxMin = finiteOr(input.phase.maxMinutes, 0);
    const hardMaxMin = finiteOr(adaptive.hardMaxMinutes, baseMaxMin + 45);
    const maxAllowedBonusMin = Math.max(0, hardMaxMin - baseMaxMin);
    const nextBonusMin = Math.min(maxAllowedBonusMin, currentBonusMin + extMin);
    const actualDeltaMin = nextBonusMin - currentBonusMin;

    input.run.adaptiveBonusTurns = nextBonusTurns;
    input.run.adaptiveBonusMinutes = nextBonusMin;
    const label = input.madeVerifiedProgress ? 'verified_progress' : 'structural_refactor_progress';
    const reason =
      actualDeltaTurns > 0 || actualDeltaMin > 0
        ? `${label}:+${actualDeltaTurns}t/+${actualDeltaMin}m`
        : `${label}:at_hard_cap`;
    input.run.adaptiveReason = reason;
    return { deltaTurns: actualDeltaTurns, deltaMinutes: actualDeltaMin, reason };
  }

  return { deltaTurns: 0, deltaMinutes: 0, reason: null };
}
