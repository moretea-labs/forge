import { describe, expect, it } from 'bun:test';
import {
  applyTurnAdaptiveBudget,
  computePhaseEntryAdaptiveBonus,
  resolveEffectivePhaseBudget,
} from '../../src/runtime/bots/adaptive-budget';
import {
  hasNewReadonlyAuditArtifact,
  shouldPreservePhaseArtifactsOnReset,
} from '../../src/runtime/bots/readonly-progress';
import type {
  BotCadencePhase,
  BotCycleStats,
  BotSessionRun,
  BotSessionTurnRecord,
} from '../../src/runtime/bots/types';

function makePhase(overrides: Partial<BotCadencePhase> = {}): BotCadencePhase {
  return {
    id: 'core_implementation',
    title: 'Core Implementation',
    writePolicy: 'open',
    ...overrides,
  } as BotCadencePhase;
}

function makeRun(overrides: Partial<BotSessionRun> = {}): BotSessionRun {
  return {
    runId: 'run-test-1',
    botId: 'feature-builder',
    repoId: 'repo-test',
    status: 'active',
    activePhaseIndex: 0,
    activePhaseId: 'core_implementation',
    phaseStartedAt: '2026-12-24T12:00:00.000Z',
    phaseTurns: 0,
    totalTurns: 0,
    history: [],
    createdAt: '2026-12-24T12:00:00.000Z',
    updatedAt: '2026-12-24T12:00:00.000Z',
    ...overrides,
  } as BotSessionRun;
}

function makeCycleStats(overrides: Partial<BotCycleStats> = {}): BotCycleStats {
  return {
    completedCycles: 0,
    cleanCycles: 0,
    spinCycles: 0,
    ...overrides,
  } as BotCycleStats;
}

function makeTurn(artifacts: Record<string, string> = {}): BotSessionTurnRecord {
  return {
    turnNumber: 1,
    recordedAt: '2026-12-24T12:00:00.000Z',
    phaseId: 'review_stabilize',
    summary: 'previous turn',
    touchedTargets: [],
    closedRequirementIds: [],
    artifacts,
  };
}

describe('resolveEffectivePhaseBudget', () => {
  it('returns base budgets unchanged with zero delta when adaptiveBudget is absent', () => {
    const phase = makePhase({ maxTurns: 10, maxMinutes: 45 });
    const run = makeRun({ adaptiveBonusTurns: 5, adaptivePenaltyTurns: 2, adaptiveBonusMinutes: 30 });
    expect(resolveEffectivePhaseBudget(phase, run)).toEqual({
      baseMaxTurns: 10,
      effectiveMaxTurns: 10,
      baseMaxMinutes: 45,
      effectiveMaxMinutes: 45,
      adaptiveBudgetDelta: 0,
    });
  });

  it('clamps effectiveMaxTurns between 1 and default hardMax (base + 4) and minutes between 5 and base + 45', () => {
    const phase = makePhase({
      maxTurns: 6,
      maxMinutes: 20,
      adaptiveBudget: {},
    });

    const boosted = resolveEffectivePhaseBudget(
      phase,
      makeRun({ adaptiveBonusTurns: 10, adaptiveBonusMinutes: 100 }),
    );
    expect(boosted).toEqual({
      baseMaxTurns: 6,
      effectiveMaxTurns: 10,
      baseMaxMinutes: 20,
      effectiveMaxMinutes: 65,
      adaptiveBudgetDelta: 4,
    });

    const penalized = resolveEffectivePhaseBudget(
      phase,
      makeRun({ adaptivePenaltyTurns: 20, adaptiveBonusMinutes: -50 }),
    );
    expect(penalized).toEqual({
      baseMaxTurns: 6,
      effectiveMaxTurns: 1,
      baseMaxMinutes: 20,
      effectiveMaxMinutes: 5,
      adaptiveBudgetDelta: -5,
    });
  });

  it('respects explicit hardMaxTurns and hardMaxMinutes and handles null bases', () => {
    const phase = makePhase({
      maxTurns: 8,
      maxMinutes: 30,
      adaptiveBudget: { hardMaxTurns: 15, hardMaxMinutes: 90 },
    });
    expect(
      resolveEffectivePhaseBudget(
        phase,
        makeRun({ adaptiveBonusTurns: 9, adaptivePenaltyTurns: 2, adaptiveBonusMinutes: 100 }),
      ),
    ).toEqual({
      baseMaxTurns: 8,
      effectiveMaxTurns: 15,
      baseMaxMinutes: 30,
      effectiveMaxMinutes: 90,
      adaptiveBudgetDelta: 7,
    });

    const unbounded = makePhase({ adaptiveBudget: { hardMaxTurns: 12 } });
    expect(resolveEffectivePhaseBudget(unbounded, makeRun({ adaptiveBonusTurns: 3 }))).toEqual({
      baseMaxTurns: null,
      effectiveMaxTurns: null,
      baseMaxMinutes: null,
      effectiveMaxMinutes: null,
      adaptiveBudgetDelta: 0,
    });
  });
});

describe('computePhaseEntryAdaptiveBonus', () => {
  it('returns zero bonus when adaptiveBudget is missing', () => {
    expect(
      computePhaseEntryAdaptiveBonus(makePhase(), ['a.ts', 'b.ts', 'c.ts', 'd.ts'], makeCycleStats({ completedCycles: 3, cleanCycles: 3 })),
    ).toEqual({ bonusTurns: 0, bonusMinutes: 0, reason: null });
  });

  it('scales bonus by allowedPaths count and combines cycle feedback', () => {
    const phase = makePhase({ adaptiveBudget: { scopeScaleByAllowedPaths: true } });

    expect(computePhaseEntryAdaptiveBonus(phase, ['a.ts'], undefined)).toEqual({
      bonusTurns: 0,
      bonusMinutes: 0,
      reason: null,
    });

    expect(
      computePhaseEntryAdaptiveBonus(
        phase,
        ['a.ts', 'b.ts'],
        makeCycleStats({ completedCycles: 2, cleanCycles: 2, spinCycles: 0 }),
      ),
    ).toEqual({
      bonusTurns: 2,
      bonusMinutes: 10,
      reason: 'scope_scale:+1t(2_paths); cycle_feedback:+1t(clean=2)',
    });

    expect(
      computePhaseEntryAdaptiveBonus(
        phase,
        ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
        makeCycleStats({ completedCycles: 3, cleanCycles: 1, spinCycles: 2 }),
      ),
    ).toEqual({
      bonusTurns: 1,
      bonusMinutes: 20,
      reason: 'scope_scale:+2t(4_paths); cycle_feedback:-1t(spin=2>clean=1)',
    });
  });
});

describe('applyTurnAdaptiveBudget', () => {
  it('is a no-op when adaptiveBudget is absent or no trigger applies', () => {
    const run = makeRun();
    expect(
      applyTurnAdaptiveBudget({
        phase: makePhase({ maxTurns: 10 }),
        run,
        madeVerifiedProgress: true,
        hasHardViolation: false,
        isSpinning: false,
      }),
    ).toEqual({ deltaTurns: 0, deltaMinutes: 0, reason: null });

    expect(
      applyTurnAdaptiveBudget({
        phase: makePhase({ maxTurns: 10, adaptiveBudget: {} }),
        run,
        madeVerifiedProgress: false,
        hasHardViolation: false,
        isSpinning: false,
      }),
    ).toEqual({ deltaTurns: 0, deltaMinutes: 0, reason: null });
  });

  it('prioritizes hard violations over progress and extends when spinning coincides with verified progress', () => {
    const phase = makePhase({
      maxTurns: 10,
      maxMinutes: 30,
      adaptiveBudget: {
        penaltyTurnsOnSpin: 2,
        extendTurnsOnProgress: 2,
        extendMinutesOnProgress: 20,
        hardMaxTurns: 12,
        hardMaxMinutes: 60,
      },
    });
    const run = makeRun();

    const violation = applyTurnAdaptiveBudget({
      phase,
      run,
      madeVerifiedProgress: true,
      hasHardViolation: true,
      isSpinning: false,
    });
    expect(violation).toEqual({ deltaTurns: -2, deltaMinutes: 0, reason: 'violation_penalty:-2t' });
    expect(run.adaptivePenaltyTurns).toBe(2);
    expect(run.adaptiveReason).toBe('violation_penalty:-2t');

    const recovered = applyTurnAdaptiveBudget({
      phase,
      run,
      madeVerifiedProgress: true,
      hasHardViolation: false,
      isSpinning: true,
    });
    // maxAllowedBonusTurns = hardMax(12) - base(10) + penalty(2) = 4
    expect(recovered).toEqual({ deltaTurns: 2, deltaMinutes: 20, reason: 'verified_progress:+2t/+20m' });
    expect(run.adaptiveBonusTurns).toBe(2);
    expect(run.adaptiveBonusMinutes).toBe(20);

    const spin = applyTurnAdaptiveBudget({
      phase,
      run,
      madeVerifiedProgress: false,
      hasHardViolation: false,
      isSpinning: true,
    });
    expect(spin).toEqual({ deltaTurns: -2, deltaMinutes: 0, reason: 'spin_penalty:-2t' });
    expect(run.adaptivePenaltyTurns).toBe(4);
  });

  it('reports verified_progress:at_hard_cap once turn and minute caps are reached', () => {
    const phase = makePhase({
      maxTurns: 10,
      maxMinutes: 30,
      adaptiveBudget: { hardMaxTurns: 11, hardMaxMinutes: 40, extendTurnsOnProgress: 2, extendMinutesOnProgress: 15 },
    });
    const run = makeRun({ adaptiveBonusTurns: 1, adaptiveBonusMinutes: 10 });
    expect(
      applyTurnAdaptiveBudget({
        phase,
        run,
        madeVerifiedProgress: true,
        hasHardViolation: false,
        isSpinning: false,
      }),
    ).toEqual({ deltaTurns: 0, deltaMinutes: 0, reason: 'verified_progress:at_hard_cap' });
    expect(run.adaptiveReason).toBe('verified_progress:at_hard_cap');
  });
});

describe('readonly-progress helpers', () => {
  it('preserves artifacts only when staying in the same readonly phase', () => {
    expect(shouldPreservePhaseArtifactsOnReset('review_stabilize', 'review_stabilize', 'readonly')).toBe(true);
    expect(shouldPreservePhaseArtifactsOnReset('review_stabilize', 'review_stabilize', 'open')).toBe(false);
    expect(shouldPreservePhaseArtifactsOnReset('review_stabilize', 'core_implementation', 'readonly')).toBe(false);
    expect(shouldPreservePhaseArtifactsOnReset(undefined, 'review_stabilize', 'readonly')).toBe(false);
  });

  it('detects genuinely new non-blank artifacts only in readonly phases', () => {
    const prev = makeTurn({ auditReport: 'v1' });
    expect(hasNewReadonlyAuditArtifact('open', { auditReport: 'v2' }, prev)).toBe(false);
    expect(hasNewReadonlyAuditArtifact('readonly', { auditReport: '   ' }, prev)).toBe(false);
    expect(hasNewReadonlyAuditArtifact('readonly', { auditReport: ' v1 ' }, prev)).toBe(false);
    expect(hasNewReadonlyAuditArtifact('readonly', { auditReport: 'v2' }, prev)).toBe(true);
    expect(hasNewReadonlyAuditArtifact('readonly', { newFinding: 'checked' }, prev)).toBe(true);
    expect(hasNewReadonlyAuditArtifact('readonly', { newFinding: 'checked' }, undefined)).toBe(true);
  });
});
