import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalExactDispatchWorkAuthority,
  sealExactDispatchWork,
} from '../../src/runtime/autopilot/dispatch-exact-work';
import { createRequirement, reviseRequirementSemantic } from '../../src/runtime/control-plane/persistence/requirement-store';
import { createPlanSemanticContext } from '../../src/runtime/control-plane/facade/plan-contract-store';
import { createProjectIdentity } from '../../src/runtime/control-plane/workspace/workspace-store';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('exact dispatch work sealing', () => {
  test('seals aligned project-scoped Requirement and fails closed on reconcileRequired or stale specRevision', () => {
    const home = mkdtempSync(join('/tmp', 'forge-exact-dispatch-'));
    homes.push(home);
    const projectId = 'project-exact-dispatch';
    createProjectIdentity({
      controllerHome: home,
      value: { projectId, workspaceId: 'workspace-personal', displayName: 'Exact Dispatch' },
    });
    const reqOptions = { controllerHome: home, now: () => '2026-12-22T04:50:00.000Z' };
    const root = createRequirement(reqOptions, {
      requirementId: 'REQ-EXACT-ROOT',
      projectId,
      isProjectRoot: true,
      title: 'Root requirement',
      outcomeStatement: 'Initial outcome.',
    });
    const child = createRequirement(reqOptions, {
      requirementId: 'REQ-EXACT-CHILD',
      projectId,
      parentRequirementId: root.requirementId,
      title: 'Child requirement',
      outcomeStatement: 'Child outcome.',
    });
    const authority = canonicalExactDispatchWorkAuthority(home);
    const sealed = sealExactDispatchWork(
      {
        projectId,
        requirement: { id: child.requirementId, revision: 1 },
        action: 'Implement slice',
        deliverable: 'Passing unit test',
      },
      { id: projectId },
      authority,
    );
    expect(sealed?.prompt).toContain('Requirement: REQ-EXACT-CHILD@1');

    // Cross-project mismatch fails closed.
    expect(
      sealExactDispatchWork(
        {
          projectId: 'project-other',
          requirement: { id: child.requirementId, revision: 1 },
          action: 'Implement slice',
          deliverable: 'Passing unit test',
        },
        { id: projectId },
        authority,
      ),
    ).toBeUndefined();

    // Substantive spec change on root flags child reconcileRequired=true -> blocked from exact dispatch.
    reviseRequirementSemantic(reqOptions, root.requirementId, {
      expectedRevision: 1,
      acceptanceCriteria: ['NEW-AC'],
    });
    expect(
      sealExactDispatchWork(
        {
          projectId,
          requirement: { id: child.requirementId, revision: 1 },
          action: 'Implement slice',
          deliverable: 'Passing unit test',
        },
        { id: projectId },
        authority,
      ),
    ).toBeUndefined();

    // Explicit reconciliation restores readiness.
    reviseRequirementSemantic(reqOptions, child.requirementId, {
      expectedRevision: 1,
      reconcileRequired: false,
    });
    expect(
      sealExactDispatchWork(
        {
          projectId,
          requirement: { id: child.requirementId, revision: 2 },
          action: 'Implement slice',
          deliverable: 'Passing unit test',
        },
        { id: projectId },
        authority,
      )?.work.requirement,
    ).toEqual({ id: child.requirementId, revision: 2 });
  });

  test('fails closed when Plan requirementBasisSpecRevision lags Requirement specRevision', () => {
    const sealed = sealExactDispatchWork(
      {
        projectId: 'project-1',
        requirement: { id: 'REQ-1', revision: 2 },
        plan: { id: 'PLAN-1', revision: 1 },
        action: 'Execute plan',
        deliverable: 'Green checks',
      },
      { id: 'project-1' },
      {
        requirement: () => ({ id: 'REQ-1', revision: 2, specRevision: 2, projectId: 'project-1', ready: true }),
        plan: () => ({
          id: 'PLAN-1',
          revision: 1,
          requirementId: 'REQ-1',
          requirementRevision: 2,
          requirementBasisSpecRevision: 1,
          current: true,
        }),
      },
    );
    expect(sealed).toBeUndefined();

    const home = mkdtempSync(join('/tmp', 'forge-exact-dispatch-plan-'));
    homes.push(home);
    const planOptions = { controllerHome: home, scopeKey: 'scope-exact' };
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-PLAN-1',
        repoId: 'repo-exact',
        title: 'Plan req',
        outcomeStatement: 'Deliver exact work.',
      },
    );
    const plan = createPlanSemanticContext(planOptions, {
      planId: 'PLAN-EXACT-1',
      repoId: 'repo-exact',
      requirementId: 'REQ-PLAN-1',
      expectedRequirementRevision: 1,
      goal: 'Ship exact work',
    });
    expect(plan.semanticContext?.requirementBasisSpecRevision).toBe(1);
  });

  test('allows sealing approved Plan after progress-only semanticRevision bump when specRevision matches', () => {
    const sealed = sealExactDispatchWork(
      {
        projectId: 'project-1',
        requirement: { id: 'REQ-1', revision: 3 },
        plan: { id: 'PLAN-1', revision: 1 },
        action: 'Continue execution',
        deliverable: 'Green checks',
      },
      { id: 'project-1' },
      {
        requirement: () => ({ id: 'REQ-1', revision: 3, specRevision: 1, projectId: 'project-1', ready: true }),
        plan: () => ({
          id: 'PLAN-1',
          revision: 1,
          requirementId: 'REQ-1',
          requirementRevision: 1,
          requirementBasisSpecRevision: 1,
          current: true,
        }),
      },
    );
    expect(sealed?.work.plan).toEqual({ id: 'PLAN-1', revision: 1 });
    expect(sealed?.work.requirement).toEqual({ id: 'REQ-1', revision: 3 });
  });
});
