import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { registerRepository } from '../../src/runtime/repositories/registry';
import {
  createRequirement,
  readRequirement,
  reviseRequirementSemantic,
} from '../../src/runtime/control-plane/persistence/requirement-store';
import {
  authorizeAutopilot,
  autopilotStatus,
  startAutopilot,
} from '../../src/runtime/autopilot/service';
import { readAutopilotRun } from '../../src/runtime/autopilot/store';
import { summarizeAutopilotRun } from '../../src/runtime/autopilot/read-model';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(name: string) {
  const controllerHome = mkdtempSync(join(tmpdir(), `forge-autopilot-spec-${name}-home-`));
  const repoRoot = mkdtempSync(join(tmpdir(), `forge-autopilot-spec-${name}-repo-`));
  roots.push(controllerHome, repoRoot);
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  writeFileSync(join(repoRoot, 'src', 'index.ts'), 'export const ok = true;\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: repoRoot });
  execFileSync('git', ['add', '.'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot });
  ensureControllerHome(controllerHome);
  const repository = registerRepository({ path: repoRoot, controllerHome, displayName: name });
  createRequirement(
    { controllerHome },
    {
      requirementId: 'REQ-SPEC-AUTO',
      title: 'Spec revision grant test',
      outcomeStatement: 'Keep grant valid across progress-only updates.',
      acceptanceCriteria: ['Progress updates do not trigger reapproval.'],
    },
  );
  return { controllerHome, repoRoot, repository };
}

describe('Autopilot Grant specRevision convergence', () => {
  test('progress-only update bumps semantic revision without invalidating Grant or Run', async () => {
    const fx = fixture('progress-only');
    const enrolled = authorizeAutopilot({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      requirementId: 'REQ-SPEC-AUTO',
      confirmAuthorization: true,
      expectedRequirementRevision: 1,
      policy: {
        endpoint: 'https://example.invalid/v1',
        protocol: 'chat_completions',
        model: 'fixture-model',
        maxTurns: 2,
        maxToolCalls: 2,
        maxTotalTokens: 4_000,
      },
    });
    expect(enrolled.grant.constraints?.requirementSpecRevision).toBe(1);

    // Progress-only update bumps semanticRevision 1 -> 2, keeps specRevision = 1.
    reviseRequirementSemantic({ controllerHome: fx.controllerHome }, 'REQ-SPEC-AUTO', {
      expectedRevision: 1,
      progressSummary: 'Finished initial scaffolding.',
      remainingWork: ['Wire final check.'],
    });
    const afterProgress = readRequirement({ controllerHome: fx.controllerHome }, 'REQ-SPEC-AUTO')!.value;
    expect(afterProgress.semanticRevision).toBe(2);
    expect(afterProgress.specRevision).toBe(1);

    const status = autopilotStatus(fx.controllerHome, fx.repository.repoId, 'REQ-SPEC-AUTO');
    expect(status.requiresReapproval).toBe(false);
    expect(status.requirementRevision).toBe(2);
    expect(status.requirementSpecRevision).toBe(1);
    expect(status.approvedSpecRevision).toBe(1);

    // startAutopilot succeeds despite semanticRevision mismatch.
    startAutopilot({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      requirementId: 'REQ-SPEC-AUTO',
      dependencies: {
        toolDefinitions: [],
        executeTool: async () => ({ ok: true }),
        modelRound: async () => ({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'done-1',
                    type: 'function',
                    function: {
                      name: 'forge_autopilot_decision',
                      arguments: JSON.stringify({
                        action: 'complete',
                        summary: 'Completed under unchanged specRevision.',
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      },
    });
    for (let i = 0; i < 50; i += 1) {
      if (readAutopilotRun(fx.controllerHome, fx.repository.repoId, 'REQ-SPEC-AUTO')?.value.status === 'completed') {
        break;
      }
      await Bun.sleep(10);
    }
    const run = readAutopilotRun(fx.controllerHome, fx.repository.repoId, 'REQ-SPEC-AUTO')!.value;
    expect(run.status).toBe('completed');
    expect(run.requirementSpecRevision).toBe(1);
    expect(summarizeAutopilotRun(run, 2, 1).requiresReapproval).toBe(false);
    expect(summarizeAutopilotRun(run, 2, 2).requiresReapproval).toBe(true);
  });

  test('substantive spec change bumps specRevision and triggers reapproval', () => {
    const fx = fixture('spec-change');
    authorizeAutopilot({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      requirementId: 'REQ-SPEC-AUTO',
      confirmAuthorization: true,
      expectedRequirementRevision: 1,
    });
    reviseRequirementSemantic({ controllerHome: fx.controllerHome }, 'REQ-SPEC-AUTO', {
      expectedRevision: 1,
      outcomeStatement: 'Substantially revised outcome statement.',
    });
    const status = autopilotStatus(fx.controllerHome, fx.repository.repoId, 'REQ-SPEC-AUTO');
    expect(status.requiresReapproval).toBe(true);
    expect(status.requirementSpecRevision).toBe(2);
    expect(() =>
      startAutopilot({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        requirementId: 'REQ-SPEC-AUTO',
        dependencies: { apiKey: 'test', toolDefinitions: [], executeTool: async () => ({}) },
      }),
    ).toThrow('AUTOPILOT_REQUIREMENT_REVISION_REAPPROVAL_REQUIRED');
  });
});
