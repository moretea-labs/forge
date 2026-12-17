import type { BotCadencePhase, BotCycleStats, BotSessionRun } from './types';

export interface EffectivePhaseBudget {
  baseMaxTurns: number | null;
  effectiveMaxTurns: number | null;
  baseMaxMinutes: number | null;
  effectiveMaxMinutes: number | null;
  adaptiveBudgetDelta: number;
}

export function resolveEffectivePhaseBudget(
  phase: BotCadencePhase,
  run: BotSessionRun,
): EffectivePhaseBudget {
  const baseMaxTurns = phase.maxTurns ?? null;
  const baseMaxMinutes = phase.maxMinutes ?? null;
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

  const bonusTurns = run.adaptiveBonusTurns ?? 0;
  const penaltyTurns = run.adaptivePenaltyTurns ?? 0;
  const rawDelta = bonusTurns - penaltyTurns;

  let effectiveMaxTurns = baseMaxTurns;
  if (baseMaxTurns !== null) {
    const hardMax = adaptive.hardMaxTurns ?? Math.max(baseMaxTurns, baseMaxTurns + 4);
    effectiveMaxTurns = Math.max(1, Math.min(hardMax, baseMaxTurns + rawDelta));
  }

  let effectiveMaxMinutes = baseMaxMinutes;
  if (baseMaxMinutes !== null) {
    const bonusMin = run.adaptiveBonusMinutes ?? 0;
    const hardMin = adaptive.hardMaxMinutes ?? Math.max(baseMaxMinutes, baseMaxMinutes + 45);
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

  if (cycleStats && cycleStats.completedCycles > 0) {
    if (cycleStats.spinCycles > cycleStats.cleanCycles) {
      bonusTurns -= 1;
      reasons.push(`cycle_feedback:-1t(spin=${cycleStats.spinCycles}>clean=${cycleStats.cleanCycles})`);
    } else if (cycleStats.cleanCycles >= 2 && cycleStats.spinCycles === 0) {
      bonusTurns += 1;
      reasons.push(`cycle_feedback:+1t(clean=${cycleStats.cleanCycles})`);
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
  hasHardViolation: boolean;
  isSpinning: boolean;
}): { deltaTurns: number; deltaMinutes: number; reason: string | null } {
  const adaptive = input.phase.adaptiveBudget;
  if (!adaptive) return { deltaTurns: 0, deltaMinutes: 0, reason: null };

  const currentBonusTurns = input.run.adaptiveBonusTurns ?? 0;
  const currentBonusMin = input.run.adaptiveBonusMinutes ?? 0;
  const currentPenaltyTurns = input.run.adaptivePenaltyTurns ?? 0;

  if (input.hasHardViolation || (input.isSpinning && !input.madeVerifiedProgress)) {
    const penalty = adaptive.penaltyTurnsOnSpin ?? 1;
    input.run.adaptivePenaltyTurns = currentPenaltyTurns + penalty;
    const reason = input.hasHardViolation
      ? `violation_penalty:-${penalty}t`
      : `spin_penalty:-${penalty}t`;
    input.run.adaptiveReason = reason;
    return { deltaTurns: -penalty, deltaMinutes: 0, reason };
  }

  if (input.madeVerifiedProgress) {
    const extTurns = adaptive.extendTurnsOnProgress ?? 1;
    const extMin = adaptive.extendMinutesOnProgress ?? 15;
    const baseMaxTurns = input.phase.maxTurns ?? 0;
    const hardMaxTurns = adaptive.hardMaxTurns ?? baseMaxTurns + 4;
    const maxAllowedBonusTurns = Math.max(0, hardMaxTurns - baseMaxTurns + currentPenaltyTurns);
    const nextBonusTurns = Math.min(maxAllowedBonusTurns, currentBonusTurns + extTurns);
    const actualDeltaTurns = nextBonusTurns - currentBonusTurns;

    const baseMaxMin = input.phase.maxMinutes ?? 0;
    const hardMaxMin = adaptive.hardMaxMinutes ?? baseMaxMin + 45;
    const maxAllowedBonusMin = Math.max(0, hardMaxMin - baseMaxMin);
    const nextBonusMin = Math.min(maxAllowedBonusMin, currentBonusMin + extMin);
    const actualDeltaMin = nextBonusMin - currentBonusMin;

    input.run.adaptiveBonusTurns = nextBonusTurns;
    input.run.adaptiveBonusMinutes = nextBonusMin;
    const reason =
      actualDeltaTurns > 0 || actualDeltaMin > 0
        ? `verified_progress:+${actualDeltaTurns}t/+${actualDeltaMin}m`
        : 'verified_progress:at_hard_cap';
    input.run.adaptiveReason = reason;
    return { deltaTurns: actualDeltaTurns, deltaMinutes: actualDeltaMin, reason };
  }

  return { deltaTurns: 0, deltaMinutes: 0, reason: null };
}
