import type {
  BotCadencePhase,
  BotCadencePolicy,
  BotProjectStage,
  BotSessionDirective,
  BotSessionRun,
} from './types';

export const DEEP_PRODUCT_EXCAVATION_DIRECTIVE =
  '继续深挖目标模块的产品设计、需求设计问题与实现缺陷（产品定位/商业化边界/信息架构重叠/交互死角/需求与实现漂移），所有有效结果一并登记到 Forge Requirements（planned 池，去重并标 P0/P1/P2）。';

export const BUILD_LOOP_EXCAVATION_DIRECTIVE =
  '【产品建设闭环】先深挖目标模块的产品定位、商业化边界、信息架构重叠与需求缺口并全部去重登记到 Forge Requirements（planned 池，标 P0/P1/P2），再在同一上下文内严格锁定 1 个最高优切片直接实现并自测关单（多挖单做）。【反微切片硬规】严禁 10~30 行碎提交或把同类改动拆成连续多个 Slice，单次切片必须交付完整用户可见能力或一次性清扫整类同类根因。';

export const BUILD_LOOP_CONSUME_BACKLOG_DIRECTIVE =
  '【产品建设闭环·存量消费与持续大重构】当前 planned 池已积压，暂停批量新挖需求；优先认领存量最高优 P0/P1 或整块架构重构，允许跨多轮连续改造同一核心模块并记录结构性里程碑（refactorMilestone/architectureDiff/beforeAfter），一次性清扫同类根因并自测关单。';

export const RELEASE_BUG_HUNT_DIRECTIVE =
  '【发版挖 Bug 收敛】冻结新功能与大重构，仅基于现有功能挖掘并修复 P0/P1 真实缺陷（轻微问题可忽略）；自行通过模拟器截图/单测/构建验收，严禁自动上传/提审商店或要求用户逐项手检；每轮在 checkpoint.artifacts 记录 releaseAuditVerdict="clean" | "trivial_only" | "bug_fixed"。';

export const HARDEN_LOOP_EXCAVATION_DIRECTIVE =
  '【质量打磨闭环】不再新增大功能；全端深挖 Bug、交互死点、边界态、商业化死点、i18n 与测试稳定性并登记 Forge，P0/P1 就地修复并补测验收关单，P2 或大改留入 planned 池。【反微切片硬规】发现同类根因必须在同一轮全仓扫描并一次性打包修复验证，严禁拆成多个 10~30 行微提交。';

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
  plannedBacklogHigh?: boolean;
}): NonNullable<BotSessionDirective['dispatchHint']> {
  const { policy, phase, run, phaseArtifacts, projectStage, plannedBacklogHigh } = input;
  const latestTurn = run.turns.length > 0 ? run.turns[run.turns.length - 1] : null;
  const latestClosedReqIds = (latestTurn?.closedRequirementIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const latestSelectedReqId = latestTurn?.selectedRequirementId?.trim() || null;
  const justClosedActiveReq =
    latestClosedReqIds.length > 0 &&
    !run.activeRequirementId?.trim() &&
    (!latestSelectedReqId || latestClosedReqIds.includes(latestSelectedReqId));
  const explicitNextSummary =
    latestTurn?.artifacts?.minimalSlice ||
    latestTurn?.artifacts?.nextPriority ||
    phaseArtifacts.minimalSlice ||
    phaseArtifacts.nextPriority ||
    '';
  const rawSummary =
    explicitNextSummary ||
    (justClosedActiveReq
      ? `上轮已关单（${latestClosedReqIds.join(', ')}）并自动解绑，当前无绑定需求，请直接领取下一最高优待办切片。`
      : latestTurn?.summary || '');
  const summary = rawSummary.replace(/\s+/g, ' ').trim() || null;

  const isPlanner = run.botId.toLowerCase() === 'product-planner';
  const readonlyStreak = countTrailingReadonlyTurns(policy, run);
  const reverifyLoopDetected =
    !isPlanner &&
    !justClosedActiveReq &&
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
  } else if (justClosedActiveReq) {
    directives.push(
      '上轮已完成关单并自动解绑旧需求，请直接切入下一最高优待办切片，勿重复复核已关单需求。',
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
  if (projectStage === 'release_converge' && !reverifyLoopDetected) {
    directives.push(RELEASE_BUG_HUNT_DIRECTIVE);
  } else if (!stageFrozen && !reverifyLoopDetected && readonlyStreak < 3) {
    if (projectStage === 'build') {
      directives.push(
        plannedBacklogHigh ? BUILD_LOOP_CONSUME_BACKLOG_DIRECTIVE : BUILD_LOOP_EXCAVATION_DIRECTIVE,
      );
    } else if (projectStage === 'harden' || projectStage === 'beta_hardening') {
      directives.push(HARDEN_LOOP_EXCAVATION_DIRECTIVE);
    } else if (mode === 'audit' || mode === 'review' || (isPlanner && phase.id.includes('audit'))) {
      directives.push(DEEP_PRODUCT_EXCAVATION_DIRECTIVE);
    }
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
