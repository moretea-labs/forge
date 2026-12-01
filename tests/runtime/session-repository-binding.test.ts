import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpExecutionContext } from '../../packages/protocols/mcp/execution-context';
import {
  currentPermissionSnapshotVersion,
  bindSessionRepository,
} from '../../src/runtime/control-plane/execution/session-repository-binding';
import {
  startExecutionSession,
  updateExecutionSession,
} from '../../src/runtime/control-plane/execution/session-store';
import { createGoalDelegation } from '../../src/runtime/control-plane/governance/authorization';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function home(): string {
  const root = mkdtempSync(join(tmpdir(), 'forge-session-binding-'));
  roots.push(root);
  return root;
}

function context(controllerHome: string): McpExecutionContext {
  return {
    controllerHome,
    sessionId: 'child-session',
    principalId: 'external:claude:child-session',
  } as McpExecutionContext;
}

describe('execution session repository binding', () => {
  test('preserves a valid delegation when rebinding the same repo and checkout', () => {
    const controllerHome = home();
    const permissionSnapshotVersion = currentPermissionSnapshotVersion(controllerHome, 'repo-1');
    const started = startExecutionSession(controllerHome, {
      sessionId: 'child-session',
      principalId: 'external:claude:child-session',
      permissionSnapshotVersion,
    });
    const delegation = createGoalDelegation({
      sessionId: started.sessionId,
      repositoryId: 'repo-1',
      allowedRiskClasses: ['readonly'],
      deniedRiskClasses: ['local_repo_write'],
      permissionSnapshotVersion,
      source: 'goal_delegation',
    });
    updateExecutionSession(
      controllerHome,
      { sessionId: started.sessionId, principalId: started.principalId },
      {
        activeRepositoryId: 'repo-1',
        activeCheckoutId: 'checkout-1',
        goalDelegation: delegation,
      },
    );

    const result = bindSessionRepository(context(controllerHome), {}, {
      repoId: 'repo-1',
      checkoutId: 'checkout-1',
      canonicalRoot: '/tmp/repo-1',
      branch: 'main',
    }) as { session: { goalDelegation?: typeof delegation }; switched: boolean };

    expect(result.switched).toBe(false);
    expect(result.session.goalDelegation).toEqual(delegation);
  });

  test('clears delegation when the child switches checkout', () => {
    const controllerHome = home();
    const permissionSnapshotVersion = currentPermissionSnapshotVersion(controllerHome, 'repo-1');
    const started = startExecutionSession(controllerHome, {
      sessionId: 'child-session',
      principalId: 'external:claude:child-session',
      permissionSnapshotVersion,
    });
    const delegation = createGoalDelegation({
      sessionId: started.sessionId,
      repositoryId: 'repo-1',
      allowedRiskClasses: ['readonly'],
      deniedRiskClasses: ['local_repo_write'],
      permissionSnapshotVersion,
      source: 'goal_delegation',
    });
    updateExecutionSession(
      controllerHome,
      { sessionId: started.sessionId, principalId: started.principalId },
      {
        activeRepositoryId: 'repo-1',
        activeCheckoutId: 'checkout-1',
        goalDelegation: delegation,
      },
    );

    const result = bindSessionRepository(context(controllerHome), {}, {
      repoId: 'repo-1',
      checkoutId: 'checkout-2',
      canonicalRoot: '/tmp/repo-1',
      branch: 'feature',
    }) as { session: { goalDelegation?: typeof delegation }; switched: boolean };

    expect(result.switched).toBe(true);
    expect(result.session.goalDelegation).toBeUndefined();
  });
});
