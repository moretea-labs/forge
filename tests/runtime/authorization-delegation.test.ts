import { describe, expect, test } from 'bun:test';
import {
  createGoalDelegation,
  decideAuthorization,
  type AuthorizationContext,
} from '../../src/runtime/control-plane/governance/authorization';

function context(
  risk: AuthorizationContext['risk'],
  overrides: Partial<AuthorizationContext> = {},
): AuthorizationContext {
  const delegation = createGoalDelegation({
    sessionId: 'child-session',
    repositoryId: 'repo-1',
    allowedRiskClasses: ['readonly'],
    deniedRiskClasses: [
      'local_repo_write',
      'workspace_write',
      'local_command',
      'dependency_change',
      'local_git',
      'remote_write',
      'destructive',
      'secret_access',
      'outside_repository',
    ],
    permissionSnapshotVersion: 7,
    source: 'goal_delegation',
  });
  return {
    accessMode: 'full_access',
    risk,
    repositoryId: 'repo-1',
    currentRepositoryId: 'repo-1',
    sessionId: 'child-session',
    principalId: 'external:claude:child-1',
    permissionSnapshotVersion: 7,
    delegation,
    ...overrides,
  };
}

describe('Goal delegation authorization ceiling', () => {
  test('allows an explicitly delegated readonly operation', () => {
    expect(decideAuthorization(context('readonly'))).toMatchObject({
      decision: 'allow',
      source: 'goal_delegation',
    });
  });

  test('denies write and command risks even when repository policy is Full Access', () => {
    expect(decideAuthorization(context('local_repo_write'))).toEqual({
      decision: 'deny',
      reason: 'The active Goal delegation does not authorize risk class local_repo_write.',
    });
    expect(decideAuthorization(context('local_command'))).toEqual({
      decision: 'deny',
      reason: 'The active Goal delegation does not authorize risk class local_command.',
    });
  });

  test('denies catastrophic risks before creating a user-confirmation escape hatch', () => {
    expect(decideAuthorization(context('destructive'))).toEqual({
      decision: 'deny',
      reason: 'The active Goal delegation does not authorize risk class destructive.',
    });
  });

  test('does not treat stale or foreign delegation as a permanent ceiling', () => {
    expect(
      decideAuthorization(context('local_repo_write', { sessionId: 'other-session' })),
    ).toMatchObject({ decision: 'allow', source: 'policy' });
    expect(
      decideAuthorization(context('local_repo_write', { permissionSnapshotVersion: 8 })),
    ).toMatchObject({ decision: 'allow', source: 'policy' });
    const expired = createGoalDelegation({
      sessionId: 'child-session',
      repositoryId: 'repo-1',
      allowedRiskClasses: ['readonly'],
      deniedRiskClasses: ['local_repo_write'],
      permissionSnapshotVersion: 7,
      source: 'goal_delegation',
      expiresAt: '2000-01-01T00:00:00.000Z',
    });
    expect(
      decideAuthorization(context('local_repo_write', { delegation: expired })),
    ).toMatchObject({ decision: 'allow', source: 'policy' });
  });
});
