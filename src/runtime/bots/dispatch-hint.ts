import type {
  BotCadencePhase,
  BotCadencePolicy,
  BotProjectStage,
  BotSessionDirective,
  BotSessionRun,
} from './types';

export const DEEP_PRODUCT_EXCAVATION_DIRECTIVE =
  '继续深挖目标模块的产品设计、需求设计问题与实现缺陷（产品定位/商业化边界/信息架构重叠/交互死角/需求与实现漂移），所有有效结果一并登记到 Forge Requirements（planned 池，去重并标 P0/P1/P2）。';

const REVERIFY_SUMMARY_RE = /\b(re-?verified|already verified|clean tree)\b/i;

function countTrailingReadonlyTurns(policy: BotCadencePolicy, run: BotSessionRun): number {
  const readonlyPhaseIds = new Set(
    policy.phases.filter((p) => p.writePolicy === 'readonly').map((p) => p.id),
  );
  let streak = 0;
  for (let i = run.turns.length - 1; i >= 0; i -= 1) {
    const turn = run.turns[i];
    if (!turn || !readonlyPhaseIds.has(turn.phaseId)) break;
    streak += 1;
  }
  return streak;
}

export function resolveDispatchHint(input: {
  policy: BotCadencePolicy;
  phase: BotCadencePhase;
  run: BotSessionRun;
  phaseArtifacts: Record<string, string>;
  projectStage?: BotProjectStage;
}): NonNullable<BotSessionDirective['dispatchHint']> {
  const { policy, phase, run, phaseArtifacts, projectStage } = input;
  const latestTurn = run.turns.length > 0 ? run.turns[run.turns.length - 1] : null;
  const rawSummary =
    latestTurn?.artifacts?.minimalSlice ||
    latestTurn?.artifacts?.nextPriority ||
    phaseArtifacts.minimalSlice ||
    phaseArtifacts.nextPriority ||
    latestTurn?.summary ||
    '';
  const summary = rawSummary.replace(/\s+/g, ' ').trim() || null;

  const isPlanner = run.botId.toLowerCase() === 'product-planner';
  const readonlyStreak = countTrailingReadonlyTurns(policy, run);
  const reverifyLoopDetected =
    !isPlanner &&
    phase.writePolicy !== 'readonly' &&
    Boolean(
      (summary && REVERIFY_SUMMARY_RE.test(summary)) ||
        (run.consecutiveSameFocusTurns ?? 0) >= 2 ||
        (run.consecutiveNoProgressTurns ?? 0) >= 2,
    );

  const directives: string[] = [];
  if (readonlyStreak >= 3) {
    directives.push(
      `已连续${readonlyStreak}轮只读阶段，请直接切入可写实现或领取下一个可写需求，避免空转。`,
    );
  } else if (reverifyLoopDetected) {
    directives.push(
      '当前提交已验证，勿重复重跑门禁，请关单(closed_requirement_ids)并切下一活跃需求或 review_optimize。',
    );
  }

  let mode: NonNullable<BotSessionDirective['dispatchHint']>['mode'] = 'implement';
  if (isPlanner) {
    mode = 'handoff';
  } else if (reverifyLoopDetected) {
    mode = 'close_verified';
  } else if (phase.id.includes('review')) {
    mode = 'review';
  } else if (phase.id.includes('audit')) {
    mode = 'audit';
  } else if (phase.id.includes('design')) {
    mode = 'design';
  } else if (phase.writePolicy === 'readonly') {
    mode = 'audit';
  }

  const stageFrozen = projectStage === 'release_converge' || projectStage === 'maintenance';
  const shouldInjectDeepExcavation =
    !stageFrozen &&
    !reverifyLoopDetected &&
    readonlyStreak < 3 &&
    (mode === 'audit' || mode === 'review' || (isPlanner && phase.id.includes('audit')));
  if (shouldInjectDeepExcavation) {
    directives.push(DEEP_PRODUCT_EXCAVATION_DIRECTIVE);
  }

  return {
    mode,
    prefix: reverifyLoopDetected ? '上轮已验证' : '当前重点',
    summary,
    directives,
    reverifyLoopDetected,
    readonlyStreak,
  };
}
