import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import {
  createRequirement,
  readRequirement,
  reviseRequirementSemantic,
} from '../../src/runtime/control-plane/persistence/requirement-store';
import { readControllerResult } from '../../src/runtime/evidence/result-store';
import { recordAutopilotRunResultToRequirement } from '../../src/runtime/autopilot/result-writeback';
import type { AutopilotRun } from '../../src/runtime/autopilot/types';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRun(overrides: Partial<AutopilotRun> = {}): AutopilotRun {
  return {
    schemaVersion: 1,
    runId: 'autopilot_wb_1',
    repoId: 'repo_wb',
    checkoutId: 'checkout_wb',
    requirementId: 'REQ-WB',
    requirementRevision: 1,
    requirementSpecRevision: 1,
    grantId: 'grant_wb',
    status: 'completed',
    policy: {
      endpoint: 'https://example.invalid/v1',
      protocol: 'chat_completions',
      model: 'fixture-model',
      maxTotalTokens: 10_000,
      maxTurns: 4,
      maxToolCalls: 8,
      checkpointPlanIds: [],
    },
    usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, turns: 1, toolCalls: 2 },
    lastSummary: 'Verified slice and recorded commit evidence.',
    evidenceRefs: ['commit:abc1234'],
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:01:00.000Z',
    ...overrides,
  };
}

function setupHome() {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-wb-'));
  roots.push(controllerHome);
  ensureControllerHome(controllerHome);
  createRequirement(
    { controllerHome },
    {
      requirementId: 'REQ-WB',
      title: 'Writeback target',
      outcomeStatement: 'Collect durable execution evidence without auto-closing.',
      acceptanceCriteria: ['Evidence is persisted in Result store and Requirement.'],
      status: 'active',
    },
  );
  return controllerHome;
}

describe('AutopilotRun -> Result -> Requirement write-back', () => {
  test('persists canonical Result, appends Requirement evidence idempotently, preserves state and specRevision', () => {
    const controllerHome = setupHome();
    const run = makeRun();

    const first = recordAutopilotRunResultToRequirement({
      controllerHome,
      repoId: run.repoId,
      requirementId: run.requirementId,
      run,
      sessionId: 'sess-wb',
      principalId: 'principal-wb',
    });
    expect(first.recorded).toBe(true);
    if (!first.recorded) return;

    // Result is durably readable via canonical locator.
    const storedResult = readControllerResult({
      controllerHome,
      resultRef: first.result.resultRef,
      sessionId: 'sess-wb',
      principalId: 'principal-wb',
    });
    expect(storedResult.record.kind).toBe('finalization');

    // Requirement state remains active, specRevision stays 1, evidence refs recorded.
    expect(first.requirement.state).toBe('active');
    expect(first.requirement.specRevision).toBe(1);
    expect(first.requirement.semanticRevision).toBe(2);
    expect(first.requirement.acceptedEvidenceRefs).toContain('autopilot-run:autopilot_wb_1');
    expect(first.requirement.acceptedEvidenceRefs).toContain(first.result.resultRef);
    expect(first.requirement.acceptedEvidenceRefs).toContain('commit:abc1234');
    expect(first.requirement.progressSummary).toContain('Verified slice');

    // Re-running with same runId is a no-op (no duplicate Result or revision bump).
    const duplicate = recordAutopilotRunResultToRequirement({
      controllerHome,
      repoId: run.repoId,
      requirementId: run.requirementId,
      run,
      sessionId: 'sess-wb',
      principalId: 'principal-wb',
    });
    expect(duplicate).toEqual({
      recorded: false,
      reason: 'already_recorded',
      runMarker: 'autopilot-run:autopilot_wb_1',
    });
    expect(readRequirement({ controllerHome }, 'REQ-WB')?.value.semanticRevision).toBe(2);
  });

  test('fails closed for running runs and stale specRevision runs', () => {
    const controllerHome = setupHome();

    expect(
      recordAutopilotRunResultToRequirement({
        controllerHome,
        repoId: 'repo_wb',
        requirementId: 'REQ-WB',
        run: makeRun({ status: 'running' }),
        sessionId: 'sess-wb',
        principalId: 'principal-wb',
      }),
    ).toEqual({
      recorded: false,
      reason: 'run_still_running',
      runMarker: 'autopilot-run:autopilot_wb_1',
    });

    reviseRequirementSemantic({ controllerHome }, 'REQ-WB', {
      expectedRevision: 1,
      outcomeStatement: 'Substantively revised goal.',
    });
    expect(
      recordAutopilotRunResultToRequirement({
        controllerHome,
        repoId: 'repo_wb',
        requirementId: 'REQ-WB',
        run: makeRun({ requirementSpecRevision: 1 }),
        sessionId: 'sess-wb',
        principalId: 'principal-wb',
      }),
    ).toEqual({
      recorded: false,
      reason: 'spec_revision_stale',
      runMarker: 'autopilot-run:autopilot_wb_1',
    });
  });
});
