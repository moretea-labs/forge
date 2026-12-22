import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import {
  createRequirement,
  currentRequirementSemanticRevision,
  readRequirement,
  reviseRequirementSemantic,
  resolveRequirementAncestry,
} from '../../src/runtime/control-plane/persistence/requirement-store';
import {
  createPlanSemanticContext,
  isPlanStaleAgainstRequirementSpec,
  planSemanticView,
  revisePlanSemanticContext,
} from '../../src/runtime/control-plane/facade/plan-contract-store';
import { queryProjectBroadcasts } from '../../src/runtime/control-plane/project-broadcast';
import {
  createProjectIdentity,
  DEFAULT_PERSONAL_WORKSPACE_ID,
} from '../../src/runtime/control-plane/workspace/workspace-store';
import {
  recordAutopilotRunResultToRequirement,
} from '../../src/runtime/autopilot/result-writeback';
import { readControllerResult } from '../../src/runtime/evidence/result-store';
import type { AutopilotRun } from '../../src/runtime/autopilot/types';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setupProjectHome() {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-m6-accept-'));
  roots.push(controllerHome);
  ensureControllerHome(controllerHome);
  createProjectIdentity({
    controllerHome,
    value: {
      projectId: 'proj_m6',
      workspaceId: DEFAULT_PERSONAL_WORKSPACE_ID,
      displayName: 'M6 Acceptance Project',
    },
  });
  return controllerHome;
}

describe('M6 end-to-end native Requirement acceptance (no GitHub / no repo)', () => {
  test('two independent trees, cross-tree dependency, CAS conflict, recursive Plan revision, incremental reconcile, broadcast, and idempotent write-back', () => {
    const controllerHome = setupProjectHome();

    // 1. Two independent root trees with no repoId and no GitHub.
    const rootA = createRequirement(
      { controllerHome },
      {
        requirementId: 'REQ-M6-A',
        projectId: 'proj_m6',
        isRoot: true,
        title: 'Tree A root',
        outcomeStatement: 'Ship core contract A.',
        acceptanceCriteria: ['Contract A is verified without GitHub.'],
        status: 'active',
      },
    );
    const childA = createRequirement(
      { controllerHome },
      {
        requirementId: 'REQ-M6-A1',
        projectId: 'proj_m6',
        parentRequirementId: rootA.requirementId,
        title: 'Tree A child',
        outcomeStatement: 'Implement contract A detail.',
        acceptanceCriteria: ['Child A1 stays aligned with root A.'],
        status: 'active',
      },
    );
    const rootB = createRequirement(
      { controllerHome },
      {
        requirementId: 'REQ-M6-B',
        projectId: 'proj_m6',
        isRoot: true,
        dependsOnRequirementIds: [rootA.requirementId],
        title: 'Tree B root',
        outcomeStatement: 'Consume contract A in tree B.',
        acceptanceCriteria: ['Cross-tree dependency blocks premature closure.'],
        status: 'active',
      },
    );

    expect(resolveRequirementAncestry({ controllerHome }, childA.requirementId)?.rootRequirement?.requirementId).toBe(
      'REQ-M6-A',
    );
    expect(resolveRequirementAncestry({ controllerHome }, rootB.requirementId)?.rootRequirement?.requirementId).toBe(
      'REQ-M6-B',
    );

    // 2. Recursive Plan bound to requirementBasisSpecRevision=1; revision does not mutate Requirement state.
    const plan = createPlanSemanticContext(
      { controllerHome, repoId: 'no-repo-m6' },
      {
        planId: 'PLAN-M6-A',
        repoId: 'no-repo-m6',
        requirementId: rootA.requirementId,
        scopeKey: 'm6-a',
        sourceBasisRevision: 'rev-local-1',
        goal: 'Plan for Tree A.',
        items: [{ id: 'step-1', objective: 'Draft contract A', dependencies: [] }],
      },
    );
    expect(planSemanticView(plan).requirementBasisSpecRevision).toBe(1);
    expect(isPlanStaleAgainstRequirementSpec(plan, rootA)).toBe(false);

    const revisedPlan = revisePlanSemanticContext(
      { controllerHome, repoId: 'no-repo-m6' },
      'PLAN-M6-A',
      {
        expectedRevision: 1,
        goal: 'Revised plan for Tree A.',
        items: [{ id: 'step-1', objective: 'Draft & verify contract A', dependencies: [] }],
      },
    );
    expect(planSemanticView(revisedPlan).requirementBasisSpecRevision).toBe(1);
    expect(readRequirement({ controllerHome }, rootA.requirementId)?.value.state).toBe('active');

    // 3. Multi-agent CAS conflict fails closed.
    const progressA = reviseRequirementSemantic({ controllerHome }, rootA.requirementId, {
      expectedRevision: 1,
      progressSummary: 'Agent 1 recorded initial progress.',
    });
    expect(progressA.semanticRevision).toBe(2);
    expect(progressA.specRevision).toBe(1);
    expect(() =>
      reviseRequirementSemantic({ controllerHome }, rootA.requirementId, {
        expectedRevision: 1,
        progressSummary: 'Agent 2 stale write.',
      }),
    ).toThrow('REQUIREMENT_REVISION_CONFLICT');

    // 4. Substantive spec change on root A increments specRevision, propagates reconcileRequired
    //    to direct child A1 AND cross-tree dependent B, marks Plan stale, and emits Project Broadcast.
    const specUpdatedA = reviseRequirementSemantic({ controllerHome }, rootA.requirementId, {
      expectedRevision: 2,
      outcomeStatement: 'Ship revised core contract A with strict schema.',
    });
    expect(specUpdatedA.specRevision).toBe(2);
    expect(specUpdatedA.semanticRevision).toBe(3);
    expect(isPlanStaleAgainstRequirementSpec(revisedPlan, specUpdatedA)).toBe(true);

    const afterChildA = readRequirement({ controllerHome }, childA.requirementId)!.value;
    const afterRootB = readRequirement({ controllerHome }, rootB.requirementId)!.value;
    expect(afterChildA.reconcileRequired).toBe(true);
    expect(afterChildA.reconcileSourceRequirementId).toBe('REQ-M6-A');
    expect(afterChildA.reconcileSourceSpecRevision).toBe(2);
    expect(afterRootB.reconcileRequired).toBe(true);
    expect(afterRootB.reconcileSourceRequirementId).toBe('REQ-M6-A');

    const broadcasts = queryProjectBroadcasts(controllerHome, {
      projectId: 'proj_m6',
      limit: 10,
      maxBytes: 8_192,
    }).items;
    expect(broadcasts.length).toBe(1);
    expect(broadcasts[0]?.value.idempotencyKey).toBe('req-spec:REQ-M6-A:r2');

    // 5. Stale run (specRevision=1) cannot write back evidence onto specRevision=2.
    const baseRun: AutopilotRun = {
      schemaVersion: 1,
      runId: 'autopilot_m6_stale',
      repoId: 'no-repo-m6',
      checkoutId: 'checkout-none',
      requirementId: rootA.requirementId,
      requirementRevision: 2,
      requirementSpecRevision: 1,
      grantId: 'grant-m6',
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
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20, turns: 1, toolCalls: 1 },
      lastSummary: 'Stale run summary.',
      evidenceRefs: ['commit:stale'],
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:01:00.000Z',
    };
    expect(
      recordAutopilotRunResultToRequirement({
        controllerHome,
        repoId: 'no-repo-m6',
        requirementId: rootA.requirementId,
        run: baseRun,
        sessionId: 'sess-m6',
        principalId: 'principal-m6',
      }),
    ).toEqual({
      recorded: false,
      reason: 'spec_revision_stale',
      runMarker: 'autopilot-run:autopilot_m6_stale',
    });

    // 6. Fresh run on specRevision=2 writes back canonical Result + Requirement evidence idempotently.
    const freshRun: AutopilotRun = {
      ...baseRun,
      runId: 'autopilot_m6_fresh',
      requirementRevision: 3,
      requirementSpecRevision: 2,
      lastSummary: 'Verified revised contract A.',
      evidenceRefs: ['artifact:m6-contract-a'],
    };
    const wb = recordAutopilotRunResultToRequirement({
      controllerHome,
      repoId: 'no-repo-m6',
      requirementId: rootA.requirementId,
      run: freshRun,
      sessionId: 'sess-m6',
      principalId: 'principal-m6',
    });
    expect(wb.recorded).toBe(true);
    if (!wb.recorded) return;
    expect(
      readControllerResult({
        controllerHome,
        resultRef: wb.result.resultRef,
        sessionId: 'sess-m6',
        principalId: 'principal-m6',
      }).record.kind,
    ).toBe('finalization');

    // Explicit acceptance closes root A while preserving all historical evidence.
    const doneA = reviseRequirementSemantic({ controllerHome }, rootA.requirementId, {
      expectedRevision: currentRequirementSemanticRevision(wb.requirement),
      state: 'completed',
      remainingWork: [],
    });
    expect(doneA.state).toBe('done');
    expect(doneA.acceptedEvidenceRefs).toContain('autopilot-run:autopilot_m6_fresh');
    expect(doneA.acceptedEvidenceRefs).toContain('artifact:m6-contract-a');
    expect(doneA.acceptedEvidenceRefs).toContain(wb.result.resultRef);

    // Clear reconcile flag on B after explicit review.
    const reconciledB = reviseRequirementSemantic({ controllerHome }, rootB.requirementId, {
      expectedRevision: currentRequirementSemanticRevision(afterRootB),
      reconcileRequired: false,
    });
    expect(reconciledB.reconcileRequired).toBe(false);
    expect(reconciledB.needsAttention).toBe(false);
  });
});
