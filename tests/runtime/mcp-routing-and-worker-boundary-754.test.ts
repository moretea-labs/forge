import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { callRuntimeTool, RUNTIME_TOOL_ROUTE_NAMES } from '../../adapters/mcp/runtime-gateway/runtime-tools';
import type { MultiRepositoryMcpToolContext } from '../../adapters/mcp/multi-repository';
import { getToolPolicy } from '../../src/runtime/control-plane/tool-policy';
import { callRepositoryTool } from '../../src/runtime/control-plane/facade/repository-tool-dispatch';
import {
  listRepositories,
  registerRepository,
  resolveRepositorySelection,
} from '../../src/runtime/repositories/registry';
import { RuntimeControllerServices } from '../../src/runtime/root/controller-services';

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'forge-754-boundary-'));
  const controllerHome = join(root, 'controller-home');
  const repoRoot = join(root, 'repo');
  execFileSync('git', ['init', '-b', 'main', repoRoot], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoRoot, 'config', 'user.name', 'Forge Test'], { stdio: 'ignore' });
  writeFileSync(join(repoRoot, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['-C', repoRoot, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoRoot, 'commit', '-m', 'init'], { stdio: 'ignore' });
  const repository = registerRepository({
    path: repoRoot,
    displayName: 'boundary-fixture',
    controllerHome,
  });
  return { root, controllerHome, repoRoot, repository };
}

function createMcpCtx(
  controllerHome: string,
  repository: ReturnType<typeof registerRepository>,
): MultiRepositoryMcpToolContext {
  const repoRoot = repository.canonicalRoot;
  return {
    repoRoot,
    controllerHome,
    policy: getToolPolicy('controller', { repoRoot }),
    toolset: 'full',
    enableChatgptBrowser: false,
    explicitRepository: repository,
    repositoryAccess: { list: listRepositories, resolve: resolveRepositorySelection },
    audit: () => undefined,
    sessionId: 'sess-754-routing',
    principalId: 'principal-754-routing',
    controllerType: 'chatgpt',
  } as unknown as MultiRepositoryMcpToolContext;
}

describe('req_forge_migrated_gh_754 A27/A29/A32 convergence', () => {
  const roots: string[] = [];

  afterEach(() => {
    while (roots.length > 0) {
      const dir = roots.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('A29: untrusted public __from_durable_worker/__execution_job_id args cannot impersonate a durable worker', async () => {
    const fx = createFixture();
    roots.push(fx.root);

    // Public caller injects internal flags without trusted caller.durableWorker
    const spoofed = await callRepositoryTool(fx.controllerHome, 'execute_command', {
      repo_id: fx.repository.repoId,
      command: ['git', 'rev-parse', 'HEAD'],
      timeout_ms: 5_000,
      __from_durable_worker: true,
      __execution_job_id: 'spoofed-job-1',
    });
    expect(spoofed?.isError).not.toBe(true);
    const spoofedPayload = spoofed?.structuredContent as Record<string, unknown>;
    expect(spoofedPayload.path).not.toBe('durable_worker_inline');
    expect(spoofedPayload.route).toBe('process_direct');

    // Public caller with mode=durable + spoofed internal flags still cannot enter durable_worker_inline
    const spoofedDurable = await callRepositoryTool(fx.controllerHome, 'execute_command', {
      repo_id: fx.repository.repoId,
      command: ['git', 'rev-parse', 'HEAD'],
      timeout_ms: 5_000,
      mode: 'durable',
      __from_durable_worker: true,
      __execution_job_id: 'spoofed-job-2',
    });
    const spoofedDurablePayload = spoofedDurable?.structuredContent as Record<string, unknown>;
    expect(spoofedDurablePayload.path).toBe('external_controller_required');
    expect(spoofedDurablePayload.accepted).toBe(false);

    // Empty/whitespace durableWorker.executionJobId fails closed
    const blankWorker = await callRepositoryTool(
      fx.controllerHome,
      'execute_command',
      {
        repo_id: fx.repository.repoId,
        command: ['git', 'rev-parse', 'HEAD'],
        timeout_ms: 5_000,
        mode: 'durable',
      },
      { durableWorker: { executionJobId: '   ' } },
    );
    const blankWorkerPayload = blankWorker?.structuredContent as Record<string, unknown>;
    expect(blankWorkerPayload.path).toBe('external_controller_required');
    expect(blankWorkerPayload.accepted).toBe(false);

    // Trusted in-process worker context enters durable_worker_inline
    const trusted = await callRepositoryTool(
      fx.controllerHome,
      'execute_command',
      {
        repo_id: fx.repository.repoId,
        command: ['git', 'rev-parse', 'HEAD'],
        timeout_ms: 5_000,
        mode: 'durable',
      },
      { durableWorker: { executionJobId: 'job-trusted-1' } },
    );
    expect(trusted?.isError).not.toBe(true);
    const trustedPayload = trusted?.structuredContent as Record<string, unknown>;
    expect(trustedPayload.path).toBe('durable_worker_inline');
    expect(trustedPayload.mode).toBe('durable');
  });

  test('A27: callRuntimeTool routes explicitly in O(1) and preserves rh_access / rh_project / unknown semantics', async () => {
    const fx = createFixture();
    roots.push(fx.root);
    const ctx = createMcpCtx(fx.controllerHome, fx.repository);

    // Every registered route name is unique and non-empty
    expect(new Set(RUNTIME_TOOL_ROUTE_NAMES).size).toBe(RUNTIME_TOOL_ROUTE_NAMES.length);
    expect(RUNTIME_TOOL_ROUTE_NAMES).toContain('rh_status');
    expect(RUNTIME_TOOL_ROUTE_NAMES).toContain('rh_context');
    expect(RUNTIME_TOOL_ROUTE_NAMES).toContain('capability_execute');
    expect(RUNTIME_TOOL_ROUTE_NAMES).toContain('plugin_action_execute');
    expect(RUNTIME_TOOL_ROUTE_NAMES).toContain('rh_project');

    // Unknown tool names return undefined directly without probing domain adapters
    expect(await callRuntimeTool(ctx, 'nonexistent_runtime_tool', {})).toBeUndefined();
    expect(await callRuntimeTool(ctx, 'toString', {})).toBeUndefined();

    // Non-credential rh_access returns undefined so access-tools handles it
    expect(await callRuntimeTool(ctx, 'rh_access', { operation: 'status' })).toBeUndefined();

    // rh_context routes directly to context-adapter
    const ctxRes = await callRuntimeTool(ctx, 'rh_context', { operation: 'list', query: 'repository' });
    expect(ctxRes).toBeDefined();
    expect(ctxRes?.isError).not.toBe(true);

    // rh_project routes autopilot_* to autopilot-adapter and requirement_list to rh-project-adapter
    const reqListRes = await callRuntimeTool(ctx, 'rh_project', {
      operation: 'requirement_list',
      repo_id: fx.repository.repoId,
    });
    expect(reqListRes).toBeDefined();
    expect(reqListRes?.isError).not.toBe(true);

    const autopilotRes = await callRuntimeTool(ctx, 'rh_project', {
      operation: 'autopilot_status',
      repo_id: fx.repository.repoId,
    });
    expect(autopilotRes).toBeDefined();
    expect(JSON.stringify(autopilotRes?.structuredContent ?? {})).not.toContain('UNKNOWN_OPERATION');
  });

  test('A32: RuntimeControllerServices preserves startup DB inspection and removes dead readRuntimeSnapshot', () => {
    let calls = 0;
    const services = new RuntimeControllerServices('/tmp/fake-controller-home', () => {
      calls += 1;
      return {
        path: '/tmp/fake-controller-home/control-plane.db',
        integrity: 'ok',
        schemaVersion: 1,
        recordCount: 0,
        auditEventCount: 0,
        orphanRecordCount: 0,
      };
    });

    const inspection = services.initialize();
    expect(calls).toBe(1);
    expect(inspection.integrity).toBe('ok');
    expect('readRuntimeSnapshot' in services).toBe(false);
  });
});
