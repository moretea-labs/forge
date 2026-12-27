import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  completeBotSessionRun,
  evaluateBotSessionDirective,
  listBotWorkflowMemories,
  openBotSession,
  recallMatchingWorkflowMemories,
  setBotRepoPolicy,
  upsertBotProfile,
} from '../../src/runtime/bots';
import { executeBotControlAction } from '../../adapters/mcp/runtime-gateway/bot-control';
import { getCoreCapabilityExecutionSchema } from '../../src/runtime/control-plane/facade/capability-registry';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-bot-workflow-mem-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('bot workflow memory reuse', () => {
  test('records structured workflow memory on clean completion and recalls replay/refine actions on next session', () => {
    const home = makeTempHome();
    upsertBotProfile(home, {
      botId: 'product-builder',
      name: 'Product Builder',
      workflowId: 'wf-build-slice',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          { id: 'excavate_and_implement', title: 'Build', objective: 'Implement slice', writePolicy: 'open', maxTurns: 5 },
          { id: 'verify_and_close', title: 'Verify', objective: 'Verify and close', writePolicy: 'open', maxTurns: 5 },
        ],
      },
    });
    setBotRepoPolicy(home, {
      repoId: 'repo_forge',
      enforcementMode: 'advisory',
      stage: 'build',
      focusScopes: ['src/runtime/bots/'],
    });

    const first = openBotSession(home, {
      botId: 'product-builder',
      repoId: 'repo_forge',
      requirementId: 'REQ-FORGE-UX-MEMORY-WORKFLOW-REUSE',
      allowedPaths: ['src/runtime/bots/workflow-memory.ts'],
      newRun: true,
    });
    expect(first.recalledWorkflowMemories).toEqual([]);

    const done = completeBotSessionRun(home, {
      runId: first.run.runId,
      outcome: 'clean',
      summary: 'Implemented workflow memory capture and recall with focused unit tests.',
    });

    expect(done.completed).toBe(true);
    expect(done.recordedWorkflowMemory).toBeDefined();
    expect(done.recordedWorkflowMemory?.successCount).toBe(1);
    expect(done.recordedWorkflowMemory?.workflowId).toBe('wf-build-slice');
    expect(done.recordedWorkflowMemory?.focusScopes).toContain('src/runtime/bots/');
    expect(done.recordedWorkflowMemory?.checkpointSummaries[0]).toContain('Implemented workflow memory capture');

    const second = openBotSession(home, {
      botId: 'product-builder',
      repoId: 'repo_forge',
      requirementId: 'REQ-FORGE-UX-MEMORY-FOLLOWUP',
      newRun: true,
    });
    expect(second.recalledWorkflowMemories.length).toBe(1);
    const match = second.recalledWorkflowMemories[0]!;
    expect(match.memory.memoryId).toBe(done.recordedWorkflowMemory!.memoryId);
    expect(match.replayAction.mode).toBe('replay');
    expect(match.replayAction.action).toBe('session_open');
    expect(match.replayAction.arguments.bot_id).toBe('product-builder');
    expect(match.replayAction.arguments.repo_id).toBe('repo_forge');
    expect(match.replayAction.arguments.requirement_id).toBeUndefined();
    expect(match.refineAction.mode).toBe('refine');
    expect(match.refineAction.arguments.new_run).toBe(true);
    expect(match.refineAction.arguments.requirement_id).toBeUndefined();

    const directive = evaluateBotSessionDirective(home, second.run.runId);
    expect(directive.recalledWorkflowMemories.length).toBe(1);
  });

  test('does not record workflow memory on failed or cancelled runs and increments successCount on repeats', () => {
    const home = makeTempHome();
    upsertBotProfile(home, {
      botId: 'product-builder',
      name: 'Product Builder',
      workflowId: 'wf-build-slice',
    });

    const failed = openBotSession(home, {
      botId: 'product-builder',
      repoId: 'repo_a',
      newRun: true,
    });
    const failedDone = completeBotSessionRun(home, {
      runId: failed.run.runId,
      outcome: 'failed',
      summary: 'Test failed before commit.',
    });
    expect(failedDone.recordedWorkflowMemory).toBeUndefined();
    expect(listBotWorkflowMemories(home)).toEqual([]);

    const run1 = openBotSession(home, {
      botId: 'product-builder',
      repoId: 'repo_a',
      requirementId: 'REQ-A-1',
      newRun: true,
    });
    completeBotSessionRun(home, {
      runId: run1.run.runId,
      outcome: 'clean',
      summary: 'First clean slice.',
    });

    const run2 = openBotSession(home, {
      botId: 'product-builder',
      repoId: 'repo_a',
      requirementId: 'REQ-A-2',
      newRun: true,
    });
    const done2 = completeBotSessionRun(home, {
      runId: run2.run.runId,
      outcome: 'clean',
      summary: 'Second clean slice.',
    });

    expect(done2.recordedWorkflowMemory?.successCount).toBe(2);
    expect(listBotWorkflowMemories(home).length).toBe(1);
    expect(done2.recordedWorkflowMemory?.checkpointSummaries).toContain('First clean slice.');
    expect(done2.recordedWorkflowMemory?.checkpointSummaries).toContain('Second clean slice.');
  });

  test('ranks matching repo and workflow above unrelated memories', () => {
    const home = makeTempHome();
    upsertBotProfile(home, {
      botId: 'product-builder',
      name: 'Product Builder',
      workflowId: 'wf-alpha',
    });
    const r1 = openBotSession(home, { botId: 'product-builder', repoId: 'repo_other', newRun: true });
    completeBotSessionRun(home, { runId: r1.run.runId, outcome: 'clean', summary: 'Other repo run.' });

    const r2 = openBotSession(home, { botId: 'product-builder', repoId: 'repo_target', newRun: true });
    completeBotSessionRun(home, { runId: r2.run.runId, outcome: 'clean', summary: 'Target repo run.' });

    const recalled = recallMatchingWorkflowMemories(home, {
      botId: 'product-builder',
      repoId: 'repo_target',
      workflowId: 'wf-alpha',
    });
    expect(recalled.length).toBe(2);
    expect(recalled[0]!.memory.repoId).toBe('repo_target');
    expect(recalled[0]!.score).toBeGreaterThan(recalled[1]!.score);
    // Cross-repo recalled actions must bind to the current query repo, not leak memory.repoId
    expect(recalled[1]!.memory.repoId).toBe('repo_other');
    expect(recalled[1]!.replayAction.arguments.repo_id).toBe('repo_target');
    expect(recalled[1]!.refineAction.arguments.repo_id).toBe('repo_target');
  });

  test('skips archived bot profiles on recall and clean completion capture, and guards non-finite limit', () => {
    const home = makeTempHome();
    upsertBotProfile(home, { botId: 'active-bot', name: 'Active Bot', workflowId: 'wf-shared' });
    upsertBotProfile(home, { botId: 'to-archive-bot', name: 'Archive Bot', workflowId: 'wf-shared' });

    const rActive = openBotSession(home, { botId: 'active-bot', repoId: 'repo_x', newRun: true });
    completeBotSessionRun(home, { runId: rActive.run.runId, outcome: 'clean', summary: 'Active run.' });

    const rArchive = openBotSession(home, { botId: 'to-archive-bot', repoId: 'repo_x', newRun: true });
    completeBotSessionRun(home, { runId: rArchive.run.runId, outcome: 'clean', summary: 'Will be archived.' });

    const rBeforeArchive = openBotSession(home, { botId: 'to-archive-bot', repoId: 'repo_y', newRun: true });
    upsertBotProfile(home, { botId: 'to-archive-bot', name: 'Archive Bot', workflowId: 'wf-shared', lifecycle: 'archived' });

    const archivedDone = completeBotSessionRun(home, {
      runId: rBeforeArchive.run.runId,
      outcome: 'clean',
      summary: 'Completed after archive.',
    });
    expect(archivedDone.recordedWorkflowMemory).toBeUndefined();

    const recalled = recallMatchingWorkflowMemories(home, {
      repoId: 'repo_x',
      workflowId: 'wf-shared',
      limit: Number.NaN,
    });
    expect(recalled.length).toBe(1);
    expect(recalled[0]!.memory.botId).toBe('active-bot');
  });

  test('handles repo-less bot sessions without throwing on recall or clean completion capture', () => {
    const home = makeTempHome();
    upsertBotProfile(home, {
      botId: 'assistant-general',
      name: 'General Assistant',
      workflowId: 'wf-general-ops',
    });

    const first = openBotSession(home, {
      botId: 'assistant-general',
      requirementId: 'REQ-GENERAL-1',
      newRun: true,
    });
    expect(first.run.repoId).toBeUndefined();
    expect(first.recalledWorkflowMemories).toEqual([]);

    const firstDirective = evaluateBotSessionDirective(home, first.run.runId);
    expect(firstDirective.recalledWorkflowMemories).toEqual([]);

    const done = completeBotSessionRun(home, {
      runId: first.run.runId,
      outcome: 'clean',
      summary: 'Completed repo-less workflow cleanly.',
    });
    expect(done.completed).toBe(true);
    expect(done.recordedWorkflowMemory).toBeDefined();
    expect(done.recordedWorkflowMemory?.repoId).toBeUndefined();
    expect(done.recordedWorkflowMemory?.workflowId).toBe('wf-general-ops');
    expect(done.recordedWorkflowMemory?.successCount).toBe(1);

    const second = openBotSession(home, {
      botId: 'assistant-general',
      requirementId: 'REQ-GENERAL-2',
      newRun: true,
    });
    expect(second.recalledWorkflowMemories.length).toBe(1);
    expect(second.recalledWorkflowMemories[0]!.memory.memoryId).toBe(done.recordedWorkflowMemory!.memoryId);
    expect(second.recalledWorkflowMemories[0]!.replayAction.arguments.repo_id).toBeUndefined();

    const secondDirective = evaluateBotSessionDirective(home, second.run.runId);
    expect(secondDirective.recalledWorkflowMemories.length).toBe(1);
  });

  test('exposes filtered list_workflow_memories in bot.control without re-attaching closed requirement_id', () => {
    const schema = getCoreCapabilityExecutionSchema('bot.control') as { actions?: Record<string, unknown> };
    expect(schema.actions).toHaveProperty('list_workflow_memories');

    const home = makeTempHome();
    upsertBotProfile(home, { botId: 'bot-a', name: 'Bot A', workflowId: 'wf-a' });
    upsertBotProfile(home, { botId: 'bot-b', name: 'Bot B', workflowId: 'wf-b' });

    const r1 = openBotSession(home, { botId: 'bot-a', repoId: 'repo_1', requirementId: 'REQ-CLOSED-1', newRun: true });
    completeBotSessionRun(home, { runId: r1.run.runId, outcome: 'clean', summary: 'Done 1.' });

    const r2 = openBotSession(home, { botId: 'bot-b', repoId: 'repo_2', requirementId: 'REQ-CLOSED-2', newRun: true });
    completeBotSessionRun(home, { runId: r2.run.runId, outcome: 'clean', summary: 'Done 2.' });

    const r3 = openBotSession(home, { botId: 'bot-a', repoId: 'repo_3', requirementId: 'REQ-CLOSED-3', newRun: true });
    completeBotSessionRun(home, { runId: r3.run.runId, outcome: 'clean', summary: 'Done 3.' });

    expect(listBotWorkflowMemories(home, { botId: 'bot-a' }).length).toBe(2);
    expect(listBotWorkflowMemories(home, { botId: 'bot-a', repoId: 'repo_1' }).length).toBe(1);
    expect(listBotWorkflowMemories(home, { workflowId: 'wf-b' }).length).toBe(1);
    expect(listBotWorkflowMemories(home, { botId: 'bot-a', limit: 1 }).length).toBe(1);

    const res = executeBotControlAction(home, 'list_workflow_memories', {
      bot_id: 'bot-a',
      repo_id: 'repo_1',
    });
    const text = (res.content?.[0] as { text?: string } | undefined)?.text ?? '{}';
    const parsed = JSON.parse(text) as {
      memories: Array<{
        botId: string;
        repoId?: string;
        lastRequirementId?: string;
        replayAction: { arguments: Record<string, unknown> };
        refineAction: { arguments: Record<string, unknown> };
      }>;
    };
    expect(parsed.memories.length).toBe(1);
    const entry = parsed.memories[0]!;
    expect(entry.botId).toBe('bot-a');
    expect(entry.repoId).toBe('repo_1');
    expect(entry.lastRequirementId).toBe('REQ-CLOSED-1');
    expect(entry.replayAction.arguments.requirement_id).toBeUndefined();
    expect(entry.refineAction.arguments.requirement_id).toBeUndefined();
    expect(entry.refineAction.arguments.new_run).toBe(true);
  });
});
