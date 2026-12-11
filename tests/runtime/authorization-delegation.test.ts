import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import {
  createGoalDelegation,
  decideAuthorization,
  invalidateAuthorizationRequest,
  readAuthorizationRequest,
  requestExplicitAuthorization,
  resolveAuthorizationRequest,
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
    expect(decideAuthorization(context('local_repo_write', { sessionId: 'other-session' }))).toMatchObject({
      decision: 'allow',
      source: 'policy',
    });
    expect(decideAuthorization(context('local_repo_write', { permissionSnapshotVersion: 8 }))).toMatchObject({
      decision: 'allow',
      source: 'policy',
    });
    const expired = createGoalDelegation({
      sessionId: 'child-session',
      repositoryId: 'repo-1',
      allowedRiskClasses: ['readonly'],
      deniedRiskClasses: ['local_repo_write'],
      permissionSnapshotVersion: 7,
      source: 'goal_delegation',
      expiresAt: '2000-01-01T00:00:00.000Z',
    });
    expect(decideAuthorization(context('local_repo_write', { delegation: expired }))).toMatchObject({
      decision: 'allow',
      source: 'policy',
    });
  });
});

describe('Authorization request concurrency and CAS', () => {
  test('serializes concurrent multi-process resolve vs invalidate without overwriting terminal state', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-auth-race-'));
    const authModulePath = resolve(import.meta.dir, '../../src/runtime/control-plane/governance/authorization.ts');
    try {
      for (let round = 0; round < 4; round += 1) {
        const req = requestExplicitAuthorization({
          controllerHome,
          repositoryId: 'repo-race',
          requestKey: `race-key-${round}`,
          sessionId: 'sess-1',
          principalId: 'principal-1',
          permissionSnapshotVersion: 3,
          humanSummary: 'Approve concurrent test action',
        });

        const resolveScript = `
          import { resolveAuthorizationRequest } from ${JSON.stringify(authModulePath)};
          try {
            const out = resolveAuthorizationRequest({
              controllerHome: ${JSON.stringify(controllerHome)},
              repositoryId: 'repo-race',
              approvalRequestId: ${JSON.stringify(req.approvalRequestId)},
              sessionId: 'sess-1',
              principalId: 'principal-1',
              permissionSnapshotVersion: 3,
              confirm: true,
            });
            console.log(JSON.stringify({ ok: true, status: out.status }));
          } catch (err) {
            console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
          }
        `;
        const invalidateScript = `
          import { invalidateAuthorizationRequest } from ${JSON.stringify(authModulePath)};
          try {
            const out = invalidateAuthorizationRequest({
              controllerHome: ${JSON.stringify(controllerHome)},
              repositoryId: 'repo-race',
              approvalRequestId: ${JSON.stringify(req.approvalRequestId)},
              reason: 'approval expired',
            });
            console.log(JSON.stringify({ ok: true, status: out.status }));
          } catch (err) {
            console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
          }
        `;

        const runWorker = async (script: string) => {
          const proc = Bun.spawn(['bun', '-e', script], { stdout: 'pipe', stderr: 'pipe' });
          const stdout = await new Response(proc.stdout).text();
          const exitCode = await proc.exited;
          expect(exitCode).toBe(0);
          return JSON.parse(stdout.trim()) as { ok: boolean; status?: string; message?: string };
        };

        const [resolveResult, invalidateResult] = await Promise.all([
          runWorker(resolveScript),
          runWorker(invalidateScript),
        ]);

        expect(resolveResult.ok !== invalidateResult.ok).toBe(true);
        const persisted = readAuthorizationRequest(controllerHome, 'repo-race', req.approvalRequestId);
        if (resolveResult.ok) {
          expect(persisted.status).toBe('resolved');
          expect(invalidateResult.message).toContain('APPROVAL_ALREADY_RESOLVED');
        } else {
          expect(persisted.status).toBe('invalidated');
          expect(resolveResult.message).toContain('APPROVAL_REQUEST_INVALIDATED');
        }
      }
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('reclaims stale dead-PID lockfiles and preserves idempotent resolve timestamps', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-auth-lock-'));
    try {
      const req = requestExplicitAuthorization({
        controllerHome,
        repositoryId: 'repo-lock',
        requestKey: 'stale-lock-key',
        sessionId: 'sess-1',
        principalId: 'principal-1',
        permissionSnapshotVersion: 2,
        humanSummary: 'Approve lock recovery test',
      });
      const lockPath = join(
        controllerHome,
        'repositories',
        'repo-lock',
        'controller',
        'approval-requests',
        `${req.approvalRequestId}.json.lock`,
      );
      writeFileSync(lockPath, '999999:0\n', 'utf8');

      const firstResolved = resolveAuthorizationRequest({
        controllerHome,
        repositoryId: 'repo-lock',
        approvalRequestId: req.approvalRequestId,
        sessionId: 'sess-1',
        principalId: 'principal-1',
        permissionSnapshotVersion: 2,
        confirm: true,
      });
      expect(firstResolved.status).toBe('resolved');
      expect(firstResolved.resolvedAt).toBeTruthy();

      const secondResolved = resolveAuthorizationRequest({
        controllerHome,
        repositoryId: 'repo-lock',
        approvalRequestId: req.approvalRequestId,
        sessionId: 'sess-1',
        principalId: 'principal-1',
        permissionSnapshotVersion: 2,
        confirm: true,
      });
      expect(secondResolved.resolvedAt).toBe(firstResolved.resolvedAt);
      expect(() =>
        invalidateAuthorizationRequest({
          controllerHome,
          repositoryId: 'repo-lock',
          approvalRequestId: req.approvalRequestId,
          reason: 'too late',
        }),
      ).toThrow('APPROVAL_ALREADY_RESOLVED');

      const raw = JSON.parse(
        readFileSync(
          join(
            controllerHome,
            'repositories',
            'repo-lock',
            'controller',
            'approval-requests',
            `${req.approvalRequestId}.json`,
          ),
          'utf8',
        ),
      ) as { status: string };
      expect(raw.status).toBe('resolved');
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });
});
