import { describe, expect, test } from 'bun:test';
import type { ProcessHandle } from '../../src/runtime/execution/process-runtime/types';
import type { ProviderMcpBootstrap } from '../../src/runtime/control-plane/launcher/provider-mcp-bootstrap';
import {
  startForgeReadonlyChildController,
  type ForgeReadonlyChildControllerDependencies,
} from '../../src/runtime/control-plane/launcher/child-controller';
import { buildSuperControllerInvocation } from '../../src/runtime/control-plane/launcher/thin-launcher';

function handle(commandId: string): ProcessHandle {
  return {
    processId: 'lightweight:child-test',
    commandId,
    status: 'running',
    route: 'direct',
    startedAt: '2026-12-01T00:00:00.000Z',
    completed: false,
  } as ProcessHandle;
}

function harness() {
  const calls: Record<string, any> = {};
  const bootstrap = {
    provider: 'claude',
    serverUrl: 'http://127.0.0.1:8765/mcp',
    bearerToken: 'super-secret-token',
    principalId: 'external:claude:child-abc',
    sessionId: 'external-session:claude:child-abc',
    env: {
      PATH: '/usr/bin',
      FORGE_RUNTIME_MCP_BEARER_TOKEN: 'super-secret-token',
    },
  } as unknown as ProviderMcpBootstrap;
  const dependencies = {
    getRepository(repoId: string, controllerHome?: string) {
      calls.getRepository = { repoId, controllerHome };
      return { repoId } as any;
    },
    selectRepositoryCheckout(repository: any, checkoutId: string) {
      calls.selectRepositoryCheckout = { repository, checkoutId };
      return {
        ...repository,
        activeCheckoutId: checkoutId,
        canonicalRoot: '/canonical/repo',
      } as any;
    },
    resolveProviderMcpBootstrap(
      controllerHome: string,
      provider: 'claude',
      reservationId: string,
      options?: { includeExternalMcpServers?: boolean },
    ) {
      calls.bootstrap = { controllerHome, provider, reservationId, options };
      return bootstrap;
    },
    currentPermissionSnapshotVersion(controllerHome: string, repoId: string) {
      calls.permission = { controllerHome, repoId };
      return 41;
    },
    startExecutionSession(controllerHome: string, input: any) {
      calls.startSession = { controllerHome, input };
      return {
        schemaVersion: 1,
        ...input,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        lastValidatedAt: '2026-12-01T00:00:00.000Z',
        controllerInstanceId: 'runtime:test',
      };
    },
    updateExecutionSession(controllerHome: string, identity: any, patch: any) {
      calls.updateSession = { controllerHome, identity, patch };
      return { ...patch, ...identity };
    },
    resolveLauncherExecutable(request: any) {
      calls.resolveLauncher = request;
      return '/usr/local/bin/claude';
    },
    buildSuperControllerInvocation,
    async startLightweightInternalProcess(input: any) {
      calls.process = input;
      return {
        handle: handle(input.commandId),
        metrics: {
          lane: 'lightweight_managed',
          interactiveReturnMs: 0,
          durableWrites: 0,
          leaseOperations: 0,
        },
      };
    },
  } as unknown as ForgeReadonlyChildControllerDependencies;
  return { dependencies, calls, bootstrap };
}

describe('Forge read-only Child Controller', () => {
  test('launches Claude through canonical checkout with Forge-only tools and a readonly delegation', async () => {
    const { dependencies, calls, bootstrap } = harness();
    const result = await startForgeReadonlyChildController(
      {
        controllerHome: '/controller',
        repoId: 'repo-1',
        checkoutId: 'checkout-1',
        requestId: 'child-request-001',
        prompt: 'Inspect the current implementation and identify the root cause.',
      },
      dependencies,
    );

    expect(calls.getRepository).toEqual({ repoId: 'repo-1', controllerHome: '/controller' });
    expect(calls.selectRepositoryCheckout.checkoutId).toBe('checkout-1');
    expect(calls.bootstrap.options).toEqual({ includeExternalMcpServers: false });
    expect(calls.resolveLauncher).toEqual({
      controllerType: 'claude',
      cwd: '/canonical/repo',
    });
    expect(calls.process.cwd).toBe('/canonical/repo');
    expect(calls.process.principalId).toBe(bootstrap.principalId);
    expect(calls.process.env.FORGE_RUNTIME_MCP_BEARER_TOKEN).toBe('super-secret-token');
    expect(calls.process.args).toContain('--restricted');
    expect(calls.process.args).toContain('--tools');
    expect(calls.process.args[calls.process.args.indexOf('--tools') + 1]).toBe('');
    expect(calls.process.args).toContain('--strict-mcp-config');
    expect(calls.process.args).toContain('--permission-prompts');
    expect(calls.process.args[calls.process.args.indexOf('--permission-prompts') + 1]).toBe('none');
    expect(calls.process.args.at(-1)).toContain('Repository identity: repo-1');
    expect(calls.process.args.at(-1)).toContain('Checkout identity: checkout-1');
    expect(calls.process.args.at(-1)).toContain('read-only Goal delegation');

    expect(calls.startSession.input).toEqual({
      sessionId: bootstrap.sessionId,
      principalId: bootstrap.principalId,
      permissionSnapshotVersion: 41,
    });
    expect(calls.updateSession.patch.activeRepositoryId).toBe('repo-1');
    expect(calls.updateSession.patch.activeCheckoutId).toBe('checkout-1');
    expect(calls.updateSession.patch.goalDelegation.allowedRiskClasses).toEqual(['readonly']);
    expect(calls.updateSession.patch.goalDelegation.deniedRiskClasses).toContain('local_repo_write');
    expect(calls.updateSession.patch.goalDelegation.deniedRiskClasses).toContain('local_command');
    expect(calls.updateSession.patch.goalDelegation.deniedRiskClasses).toContain('destructive');

    expect(result).toMatchObject({
      schemaVersion: 1,
      controllerType: 'claude',
      toolAuthority: 'forge-mcp-only',
      access: 'readonly',
      repoId: 'repo-1',
      checkoutId: 'checkout-1',
      principalId: bootstrap.principalId,
      sessionId: bootstrap.sessionId,
    });
    expect(JSON.stringify(result)).not.toContain('super-secret-token');
    expect(JSON.stringify(result)).not.toContain('FORGE_RUNTIME_MCP_BEARER_TOKEN');
  });

  test('uses request identity for stable child principal and Process retry identity', async () => {
    const a = harness();
    const b = harness();
    await startForgeReadonlyChildController(
      {
        controllerHome: '/controller',
        repoId: 'repo-1',
        checkoutId: 'checkout-1',
        requestId: 'stable-request-123',
        prompt: 'One task',
      },
      a.dependencies,
    );
    await startForgeReadonlyChildController(
      {
        controllerHome: '/controller',
        repoId: 'repo-1',
        checkoutId: 'checkout-1',
        requestId: 'stable-request-123',
        prompt: 'One task',
      },
      b.dependencies,
    );
    expect(a.calls.bootstrap.reservationId).toBe(b.calls.bootstrap.reservationId);
    expect(a.calls.process.commandId).toBe(b.calls.process.commandId);
    expect(a.calls.process.commandId).toMatch(/^child-controller:[a-f0-9]{24}$/);
  });

  test('rejects invalid request identity, oversized prompt, and checkout mismatch before spawn', async () => {
    const invalid = harness();
    await expect(
      startForgeReadonlyChildController(
        {
          controllerHome: '/controller',
          repoId: 'repo-1',
          checkoutId: 'checkout-1',
          requestId: 'short',
          prompt: 'task',
        },
        invalid.dependencies,
      ),
    ).rejects.toThrow('CHILD_CONTROLLER_REQUEST_ID_INVALID');

    const oversized = harness();
    await expect(
      startForgeReadonlyChildController(
        {
          controllerHome: '/controller',
          repoId: 'repo-1',
          checkoutId: 'checkout-1',
          requestId: 'valid-request-001',
          prompt: 'x'.repeat(65 * 1024),
        },
        oversized.dependencies,
      ),
    ).rejects.toThrow('CHILD_CONTROLLER_PROMPT_INVALID');

    const mismatch = harness();
    mismatch.dependencies.selectRepositoryCheckout = ((repository: any) => ({
      ...repository,
      activeCheckoutId: 'other-checkout',
      canonicalRoot: '/canonical/repo',
    })) as any;
    await expect(
      startForgeReadonlyChildController(
        {
          controllerHome: '/controller',
          repoId: 'repo-1',
          checkoutId: 'checkout-1',
          requestId: 'valid-request-002',
          prompt: 'task',
        },
        mismatch.dependencies,
      ),
    ).rejects.toThrow('CHILD_CONTROLLER_CHECKOUT_IDENTITY_MISMATCH');
    expect(mismatch.calls.process).toBeUndefined();
  });
});
