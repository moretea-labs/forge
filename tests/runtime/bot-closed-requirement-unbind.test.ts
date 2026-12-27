import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  checkpointBotSessionTurn,
  evaluateBotSessionDirective,
  openBotSession,
  readBotSessionRun,
  upsertBotProfile,
} from '../../src/runtime/bots/index.js';
import {
  createRequirement,
  reviseRequirementSemantic,
} from '../../src/runtime/control-plane/persistence/requirement-store.js';

const tempDirs: string[] = [];

function makeControllerHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-bot-unbind-'));
  tempDirs.push(dir);
  return dir;
}

function registerBuilderBot(home: string) {
  upsertBotProfile(home, {
    botId: 'product-builder',
    name: '产品建设闭环',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'excavate_and_implement',
          title: '产品分析挖掘 + 直接开发',
          objective: 'excavate and implement',
          writePolicy: 'open',
          maxTurns: 10,
        },
        {
          id: 'verify_and_close',
          title: '验证验收 + 关单',
          objective: 'verify and close',
          writePolicy: 'open',
          maxTurns: 4,
        },
      ],
    },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('BotRun closed requirement auto-unbind', () => {
  it('unbinds activeRequirementId and resets per-requirement state on checkpoint close without false reverify loop', () => {
    const home = makeControllerHome();
    registerBuilderBot(home);

    const opened = openBotSession(home, {
      botId: 'product-builder',
      runId: 'run-close-unbind',
      repoId: 'repo_test',
      requirementId: 'REQ-A',
      allowedPaths: ['src/runtime/bots/'],
    });
    expect(opened.run.activeRequirementId).toBe('REQ-A');

    // Simulate a prior turn on REQ-A that accumulated focus/target state
    checkpointBotSessionTurn(home, {
      runId: 'run-close-unbind',
      summary: 'Implemented REQ-A slice.',
      focusTag: 'req-a-focus',
      touchedTargets: ['src/runtime/bots/cadence-engine.ts'],
      artifacts: { oldArtifact: 'stale-value' },
    });

    // Close REQ-A (even when selectedRequirementId is echoed and summary mentions "already verified, clean tree")
    const closed = checkpointBotSessionTurn(home, {
      runId: 'run-close-unbind',
      summary: 'Closed REQ-A (already verified, clean tree).',
      focusTag: 'req-a-focus',
      selectedRequirementId: 'REQ-A',
      closedRequirementIds: ['REQ-A'],
    });

    expect(closed.run.activeRequirementId).toBeNull();
    expect(closed.run.allowedPaths).toEqual([]);
    expect(closed.run.lastFocusTag).toBeNull();
    expect(closed.run.lastTargets).toEqual([]);
    expect(closed.run.consecutiveSameFocusTurns).toBe(0);
    expect(closed.run.consecutiveSameTargetTurns).toBe(0);
    expect(closed.run.consecutiveNoProgressTurns).toBe(0);
    expect(closed.run.phaseArtifacts?.excavate_and_implement).toBeUndefined();

    // Audit trail on the recorded turn still preserves REQ-A
    const lastTurn = closed.run.turns[closed.run.turns.length - 1]!;
    expect(lastTurn.selectedRequirementId).toBe('REQ-A');
    expect(lastTurn.closedRequirementIds).toEqual(['REQ-A']);

    // Directive & dispatchHint reflect unbound state without false reverifyLoopDetected
    expect(closed.directive?.activeRequirementId).toBeNull();
    expect(closed.directive?.dispatchHint?.reverifyLoopDetected).toBe(false);
    expect(closed.directive?.dispatchHint?.mode).toBe('implement');
    expect(closed.directive?.dispatchHint?.summary).toContain('REQ-A');
    expect(closed.directive?.dispatchHint?.directives.join(' ')).toContain('自动解绑旧需求');
  });

  it('switches to new requirement when closing previous and selecting next in the same checkpoint', () => {
    const home = makeControllerHome();
    registerBuilderBot(home);

    openBotSession(home, {
      botId: 'product-builder',
      runId: 'run-close-switch',
      repoId: 'repo_test',
      requirementId: 'REQ-OLD',
      allowedPaths: ['src/old/'],
    });

    const switched = checkpointBotSessionTurn(home, {
      runId: 'run-close-switch',
      summary: 'Closed REQ-OLD and pivoted to REQ-NEW.',
      selectedRequirementId: 'REQ-NEW',
      closedRequirementIds: ['REQ-OLD'],
    });

    expect(switched.run.activeRequirementId).toBe('REQ-NEW');
    expect(switched.run.allowedPaths).toEqual([]);
    expect(switched.directive?.activeRequirementId).toBe('REQ-NEW');
  });

  it('keeps activeRequirementId intact when closing an unrelated tracker requirement', () => {
    const home = makeControllerHome();
    registerBuilderBot(home);

    openBotSession(home, {
      botId: 'product-builder',
      runId: 'run-close-unrelated',
      repoId: 'repo_test',
      requirementId: 'REQ-ACTIVE',
      allowedPaths: ['src/active/'],
    });

    const ckpt = checkpointBotSessionTurn(home, {
      runId: 'run-close-unrelated',
      summary: 'Retired completed tracker REQ-TRACKER while continuing REQ-ACTIVE.',
      closedRequirementIds: ['REQ-TRACKER'],
    });

    expect(ckpt.run.activeRequirementId).toBe('REQ-ACTIVE');
    expect(ckpt.run.allowedPaths).toEqual(['src/active/']);
  });

  it('auto-unbinds externally closed canonical requirement on evaluateBotSessionDirective and openBotSession resume', () => {
    const home = makeControllerHome();
    registerBuilderBot(home);

    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-EXT-DONE',
        repoId: 'repo_test',
        title: 'External done requirement',
        outcomeStatement: 'Verify auto-unbind on directive',
        status: 'active',
      },
    );
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-EXT-CANCELLED',
        repoId: 'repo_test',
        title: 'External cancelled requirement',
        outcomeStatement: 'Verify auto-unbind on open resume',
        status: 'active',
      },
    );

    openBotSession(home, {
      botId: 'product-builder',
      runId: 'run-ext-directive',
      repoId: 'repo_test',
      requirementId: 'REQ-EXT-DONE',
      allowedPaths: ['src/a/'],
    });
    openBotSession(home, {
      botId: 'product-builder',
      runId: 'run-ext-resume',
      repoId: 'repo_test',
      requirementId: 'REQ-EXT-CANCELLED',
      allowedPaths: ['src/b/'],
    });

    // Close both externally in canonical Requirement store
    reviseRequirementSemantic({ controllerHome: home }, 'REQ-EXT-DONE', {
      expectedRevision: 1,
      status: 'done',
      remainingWork: [],
      acceptedEvidenceRefs: ['check:ok'],
    });
    reviseRequirementSemantic({ controllerHome: home }, 'REQ-EXT-CANCELLED', {
      expectedRevision: 1,
      status: 'cancelled',
      remainingWork: [],
    });

    // 1) evaluateBotSessionDirective heals and persists
    const evaluated = evaluateBotSessionDirective(home, 'run-ext-directive');
    expect(evaluated.run.activeRequirementId).toBeNull();
    expect(evaluated.run.allowedPaths).toEqual([]);
    expect(evaluated.directive?.activeRequirementId).toBeNull();
    expect(readBotSessionRun(home, 'run-ext-directive')?.activeRequirementId).toBeNull();

    // 2) openBotSession resume heals and persists
    const resumed = openBotSession(home, {
      botId: 'product-builder',
      runId: 'run-ext-resume',
      repoId: 'repo_test',
    });
    expect(resumed.resumed).toBe(true);
    expect(resumed.run.activeRequirementId).toBeNull();
    expect(resumed.run.allowedPaths).toEqual([]);
    expect(resumed.directive?.activeRequirementId).toBeNull();
    expect(readBotSessionRun(home, 'run-ext-resume')?.activeRequirementId).toBeNull();
  });
});
