import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  BUILD_LOOP_CONSUME_BACKLOG_DIRECTIVE, BUILD_LOOP_EXCAVATION_DIRECTIVE, DEEP_PRODUCT_EXCAVATION_DIRECTIVE, HARDEN_LOOP_EXCAVATION_DIRECTIVE,
  evaluateBotSessionDirective,
  openBotSession,
  checkpointBotSessionTurn,
  setBotRepoPolicy,
  upsertBotProfile,
} from '../../src/runtime/bots/index.js';

const tempDirs: string[] = [];

function makeControllerHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-dispatch-hint-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('BotSessionDirective.dispatchHint', () => {
  it('detects re-verification loops in writable phases and switches prefix to 上轮已验证', () => {
    const home = makeControllerHome();
    upsertBotProfile(home, {
      botId: 'product-dev',
      name: '产品开发',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          {
            id: 'requirement_audit',
            title: '需求审计',
            objective: 'audit',
            writePolicy: 'readonly',
            maxTurns: 2,
          },
          {
            id: 'core_implementation',
            title: '核心实现',
            objective: 'implement',
            writePolicy: 'open',
            maxTurns: 10,
          },
          {
            id: 'review_optimize',
            title: '复审收口',
            objective: 'review',
            writePolicy: 'readonly',
            maxTurns: 2,
          },
        ],
      },
    });

    const opened = openBotSession(home, {
      botId: 'product-dev',
      runId: 'avela-test-run',
      repoId: 'repo_avela',
      requirementId: 'REQ-1',
    });
    expect(opened.directive?.dispatchHint?.mode).toBe('audit');
    expect(opened.directive?.dispatchHint?.prefix).toBe('当前重点');

    checkpointBotSessionTurn(home, {
      runId: 'avela-test-run',
      summary: 'Audited REQ-1 and ready to implement.',
      selectedRequirementId: 'REQ-1',
      forceShift: true,
      nextPhaseId: 'core_implementation',
    });

    checkpointBotSessionTurn(home, {
      runId: 'avela-test-run',
      summary: 'Re-verified REQ-1 on ios/integration (clean tree, ahead 1). Passed: check_perf_hygiene.py.',
      focusTag: 'req-1-gates-verified',
    });

    const dir = evaluateBotSessionDirective(home, 'avela-test-run').directive;
    expect(dir?.phaseId).toBe('core_implementation');
    expect(dir?.dispatchHint?.reverifyLoopDetected).toBe(true);
    expect(dir?.dispatchHint?.mode).toBe('close_verified');
    expect(dir?.dispatchHint?.prefix).toBe('上轮已验证');
    expect(dir?.dispatchHint?.directives.join(' ')).toContain('勿重复重跑门禁');
  });

  it('flags trailing readonly streak >= 3 so executors escape audit loops', () => {
    const home = makeControllerHome();
    upsertBotProfile(home, {
      botId: 'product-dev',
      name: '产品开发',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          {
            id: 'requirement_audit',
            title: '需求审计',
            objective: 'audit',
            writePolicy: 'readonly',
            maxTurns: 5,
          },
          {
            id: 'core_implementation',
            title: '核心实现',
            objective: 'implement',
            writePolicy: 'open',
            maxTurns: 5,
          },
        ],
      },
    });

    openBotSession(home, {
      botId: 'product-dev',
      runId: 'streak-run',
      repoId: 'repo_test',
      requirementId: 'REQ-2',
    });
    for (let i = 1; i <= 3; i += 1) {
      checkpointBotSessionTurn(home, {
        runId: 'streak-run',
        summary: `Readonly audit pass ${i}`,
        focusTag: `audit-${i}`,
      });
    }

    const dir = evaluateBotSessionDirective(home, 'streak-run').directive;
    expect(dir?.dispatchHint?.readonlyStreak).toBe(3);
    expect(dir?.dispatchHint?.directives.join(' ')).toContain('已连续3轮只读阶段');
  });

  it('injects deep product & requirement excavation directive on audit/review phases except frozen stages', () => {
    const home = makeControllerHome();
    upsertBotProfile(home, {
      botId: 'bug-hunter',
      name: '缺陷与设计巡检专员',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          {
            id: 'bug_design_audit',
            title: '只读巡检',
            objective: 'audit',
            writePolicy: 'readonly',
            maxTurns: 3,
          },
        ],
      },
    });
    upsertBotProfile(home, {
      botId: 'product-planner',
      name: '产品规划师',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          {
            id: 'requirement_audit',
            title: '需求审计',
            objective: 'audit',
            writePolicy: 'readonly',
            maxTurns: 2,
          },
          {
            id: 'plan_handoff',
            title: '切片冻结',
            objective: 'handoff',
            writePolicy: 'readonly',
            maxTurns: 2,
          },
        ],
      },
    });

    setBotRepoPolicy(home, {
      repoId: 'repo_discovery',
      enforcementMode: 'advisory',
      stage: 'discovery',
    });
    const hunterOpen = openBotSession(home, {
      botId: 'bug-hunter',
      runId: 'hunter-discovery',
      repoId: 'repo_discovery',
    });
    expect(hunterOpen.directive?.dispatchHint?.directives).toContain(DEEP_PRODUCT_EXCAVATION_DIRECTIVE);

    const plannerOpen = openBotSession(home, {
      botId: 'product-planner',
      runId: 'planner-discovery',
      repoId: 'repo_discovery',
    });
    expect(plannerOpen.directive?.dispatchHint?.directives).toContain(DEEP_PRODUCT_EXCAVATION_DIRECTIVE);

    setBotRepoPolicy(home, {
      repoId: 'repo_frozen',
      enforcementMode: 'advisory',
      stage: 'release_converge',
    });
    const frozenOpen = openBotSession(home, {
      botId: 'bug-hunter',
      runId: 'hunter-frozen',
      repoId: 'repo_frozen',
    });
    expect(frozenOpen.directive?.dispatchHint?.directives).not.toContain(DEEP_PRODUCT_EXCAVATION_DIRECTIVE);
  });

  it('injects build and harden dual-loop directives directly in open implementation phases', () => {
    const home = makeControllerHome();
    upsertBotProfile(home, {
      botId: 'product-builder',
      name: '产品建设闭环',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          {
            id: 'excavate_and_implement',
            title: '深挖与开发',
            objective: 'build',
            writePolicy: 'open',
            maxTurns: 10,
          },
        ],
      },
    });
    upsertBotProfile(home, {
      botId: 'qa-hardener',
      name: '质量打磨闭环',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          {
            id: 'hunt_and_fix',
            title: '深挖缺陷与修复',
            objective: 'harden',
            writePolicy: 'open',
            maxTurns: 8,
          },
        ],
      },
    });

    setBotRepoPolicy(home, { repoId: 'repo_build', enforcementMode: 'advisory', stage: 'build' });
    const buildOpen = openBotSession(home, { botId: 'product-builder', runId: 'run-build', repoId: 'repo_build' });
    expect(buildOpen.directive?.dispatchHint?.directives).toContain(BUILD_LOOP_EXCAVATION_DIRECTIVE);

    setBotRepoPolicy(home, { repoId: 'repo_harden', enforcementMode: 'advisory', stage: 'harden' });
    const hardenOpen = openBotSession(home, { botId: 'qa-hardener', runId: 'run-harden', repoId: 'repo_harden' });
    expect(hardenOpen.directive?.dispatchHint?.directives).toContain(HARDEN_LOOP_EXCAVATION_DIRECTIVE);
  });

  it('filters blank entries from closedRequirementIds before computing justClosedActiveReq', () => {
    const home = makeControllerHome();
    upsertBotProfile(home, {
      botId: 'product-builder',
      name: '产品建设闭环',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          {
            id: 'implement_slice',
            title: '单切片实现',
            objective: 'implement',
            writePolicy: 'open',
            maxTurns: 8,
          },
        ],
      },
    });
    openBotSession(home, {
      botId: 'product-builder',
      runId: 'blank-closed-run',
      repoId: 'repo_blank_closed',
    });
    checkpointBotSessionTurn(home, {
      runId: 'blank-closed-run',
      summary: 'Working on next slice',
      closedRequirementIds: ['', '   '],
    });
    const dir = evaluateBotSessionDirective(home, 'blank-closed-run').directive;
    expect(dir?.dispatchHint?.summary).toBe('Working on next slice');
    expect(dir?.dispatchHint?.directives.join(' ')).not.toContain('上轮已完成关单');
  });

  it('switches build directive to consume-backlog + sustained refactor when plannedBacklogHigh is true', async () => {
    const { resolveDispatchHint } = await import('../../src/runtime/bots/index.js');
    const hint = resolveDispatchHint({
      policy: {
        schemaVersion: 2,
        phases: [{ id: 'implement_slice', title: 'Implement', objective: 'build', writePolicy: 'open', maxTurns: 10 }],
      },
      phase: { id: 'implement_slice', title: 'Implement', objective: 'build', writePolicy: 'open', maxTurns: 10 },
      run: {
        schemaVersion: 2,
        runId: 'run-backlog',
        botId: 'product-builder',
        status: 'active',
        activePhaseIndex: 0,
        activePhaseId: 'implement_slice',
        phaseStartedAt: '2026-12-28T00:00:00.000Z',
        lastShiftAt: '2026-12-28T00:00:00.000Z',
        phaseTurns: 0,
        totalTurns: 0,
        consecutiveSameTargetTurns: 0,
        consecutiveSameFocusTurns: 0,
        consecutiveNoProgressTurns: 0,
        lastTargets: [],
        turns: [],
        shifts: [],
        createdAt: '2026-12-28T00:00:00.000Z',
        updatedAt: '2026-12-28T00:00:00.000Z',
      },
      phaseArtifacts: {},
      projectStage: 'build',
      plannedBacklogHigh: true,
    });
    expect(hint.directives).toContain(BUILD_LOOP_CONSUME_BACKLOG_DIRECTIVE);
    expect(hint.directives).not.toContain(BUILD_LOOP_EXCAVATION_DIRECTIVE);
  });
});
