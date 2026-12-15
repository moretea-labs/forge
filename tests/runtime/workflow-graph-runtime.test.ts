import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkflowGraphAssetDraft } from '../../packages/workflow-runtime/api/index';
import { executionIdentityForRepository } from '../../src/runtime/control-plane/execution/execution-identity';
import { writeWorkflowGraphAssetContent } from '../../src/runtime/control-plane/persistence/workflow-content-store';
import {
  recordWorkflowBindings,
  registerWorkflowFeatureAsset,
} from '../../src/runtime/control-plane/persistence/workflow-registry-store';
import { readWorkflowGraphRun } from '../../src/runtime/control-plane/persistence/workflow-run-store';
import {
  readAuthorizationRequest,
  resolveAuthorizationRequest,
} from '../../src/runtime/control-plane/governance/authorization';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { findWorkflowGraphEventWaits, resumeWorkflowGraphEventWait } from '../../src/runtime/workflows/event-wake';
import { executeRegisteredWorkflowFeature } from '../../src/runtime/workflows/feature-runtime';
import {
  executeRegisteredWorkflowGraph,
  observeAndReconcileRegisteredWorkflowGraph,
} from '../../src/runtime/workflows/graph-runtime';
import { resumeDueWorkflowGraphWaits } from '../../src/runtime/workflows/timeout-resume';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
function home() {
  const v = mkdtempSync(join(tmpdir(), 'forge-graph-runtime-'));
  roots.push(v);
  return v;
}
const repository = { repoId: 'repo-1', activeCheckoutId: 'checkout-1' } as never;
const executionIdentity = { repositoryId: 'repo-1', checkoutId: 'checkout-1' } as never;
function install(
  h: string,
  draft: WorkflowGraphAssetDraft,
  bindings: { capabilityId: string; pluginId: string; actionId: string }[] = [],
) {
  const written = writeWorkflowGraphAssetContent({ kind: 'controller', controllerHome: h }, draft);
  const registered = registerWorkflowFeatureAsset({
    controllerHome: h,
    scope: { kind: 'controller' },
    asset: written.asset,
    contentLocation: { kind: 'controller', path: written.path },
    status: 'active',
  });
  return bindings.length
    ? recordWorkflowBindings({
        controllerHome: h,
        scope: { kind: 'controller' },
        expectedIdentity: registered.value,
        bindings,
      })
    : registered;
}
function input(h: string, workflowId: string, inputs: Record<string, never | boolean | string | number | object> = {}) {
  return {
    controllerHome: h,
    repository,
    executionIdentity,
    scopeId: `repository:repo-1:checkout:checkout-1:workflow:${workflowId}`,
    runId: 'run-1',
    registryScope: { kind: 'controller' as const },
    workflowId,
    inputs: inputs as never,
  };
}

describe('registered Workflow Graph runtime', () => {
  test('executes capability through existing Plugin Action owner and persists graph run in workflow_run', async () => {
    const h = home();
    const draft: WorkflowGraphAssetDraft = {
      schemaVersion: 2,
      workflowId: 'graph.capability',
      version: '1',
      entryNodeId: 'call',
      nodes: [{ kind: 'capability', nodeId: 'call', capabilityId: 'mail.read', idempotency: 'idempotent' }],
      edges: [],
    };
    install(h, draft, [{ capabilityId: 'mail.read', pluginId: 'mail', actionId: 'read' }]);
    const result = await executeRegisteredWorkflowGraph(input(h, 'graph.capability'), {
      submitPluginAction: async (_home, _repo, request) =>
        ({
          receipt: {
            receiptId: 'receipt-1',
            requestId: request.requestId,
            pluginId: 'mail',
            actionId: 'read',
            status: 'succeeded',
            createdAt: '2026-11-26T00:00:00.000Z',
          } as never,
          result: {
            schemaVersion: 1,
            plugin: { pluginId: 'mail' },
            action: { actionId: 'read', requestId: request.requestId },
            result: { message: 'ok' },
          },
        }) as never,
      now: () => new Date('2026-11-26T00:00:00.000Z'),
    });
    expect(result.status).toBe('succeeded');
    expect(readWorkflowGraphRun(h, input(h, 'graph.capability').scopeId, 'run-1')?.value.status).toBe('succeeded');
  });
  test('executes deterministic script through Process Runtime owner', async () => {
    const h = home();
    const draft: WorkflowGraphAssetDraft = {
      schemaVersion: 2,
      workflowId: 'graph.script',
      version: '1',
      entryNodeId: 'run',
      nodes: [{ kind: 'script', nodeId: 'run', scriptRef: 'echo' }],
      edges: [],
      scripts: { echo: { runtime: 'node', deterministic: true, body: '', outputFormat: 'json' } },
    };
    install(h, draft);
    let command: string[] | undefined;
    const result = await executeRegisteredWorkflowGraph(input(h, 'graph.script'), {
      executeCommand: async (request) => {
        command = request.command as string[];
        return {
          ok: true,
          process: { processId: 'p1', status: 'succeeded', completed: true, ok: true, stdout: '{"ok":true}' },
        } as never;
      },
      now: () => new Date('2026-11-26T00:00:00.000Z'),
    });
    expect(result.status).toBe('succeeded');
    expect(command?.[0]).toBe('node');
    expect(result.nodes[0]?.output).toEqual({ ok: true });
  });
  test('uses parent workflow_run itself as durable event-wait registration', async () => {
    const h = home();
    const draft: WorkflowGraphAssetDraft = {
      schemaVersion: 2,
      workflowId: 'graph.wait',
      version: '1',
      inputContract: { case_id: { type: 'string', required: true } },
      entryNodeId: 'wait',
      nodes: [
        {
          kind: 'wait_event',
          nodeId: 'wait',
          sources: ['agentmail.watch'],
          correlation: { kind: 'input', name: 'case_id' },
          timeoutMs: 60000,
        },
      ],
      edges: [],
    };
    install(h, draft);
    const result = await executeRegisteredWorkflowGraph(input(h, 'graph.wait', { case_id: 'case-1' }), {
      now: () => new Date('2026-11-26T00:00:00.000Z'),
    });
    expect(result).toMatchObject({
      status: 'waiting',
      nodes: [
        { status: 'waiting', wait: { kind: 'event', correlationKey: 'case-1', expiresAt: '2026-11-26T00:01:00.000Z' } },
      ],
    });
    expect(readWorkflowGraphRun(h, input(h, 'graph.wait').scopeId, 'run-1')?.value.status).toBe('waiting');
  });
  test('approval uses the existing Authorization owner and resumes only after exact resolution', async () => {
    const h = home();
    const draft: WorkflowGraphAssetDraft = {
      schemaVersion: 2,
      workflowId: 'graph.approval',
      version: '1',
      entryNodeId: 'approve',
      nodes: [
        { kind: 'approval', nodeId: 'approve', approvalKey: 'send', prompt: 'Send?', timeoutMs: 60000 },
        { kind: 'capability', nodeId: 'send', capabilityId: 'mail.send', idempotency: 'idempotent' },
      ],
      edges: [{ edgeId: 'approved', from: 'approve', to: 'send', on: 'success' }],
    };
    install(h, draft, [{ capabilityId: 'mail.send', pluginId: 'mail', actionId: 'send' }]);
    const base = {
      ...input(h, 'graph.approval'),
      approvalContext: { sessionId: 'session-1', principalId: 'principal-1', permissionSnapshotVersion: 1 },
    };
    const waiting = await executeRegisteredWorkflowGraph(base, {
      now: () => new Date('2026-11-26T00:00:00.000Z'),
    });
    expect(waiting.status).toBe('waiting');
    const requestRef = waiting.nodes[0]?.wait?.kind === 'approval' ? waiting.nodes[0].wait.requestRef : undefined;
    expect(requestRef).toBeDefined();
    expect(readAuthorizationRequest(h, 'repo-1', requestRef!)).toMatchObject({
      status: 'pending',
      sessionId: 'session-1',
      principalId: 'principal-1',
      humanSummary: 'Send?',
    });
    install(h, { ...draft, version: '2' }, [{ capabilityId: 'mail.send', pluginId: 'mail', actionId: 'send-v2' }]);
    expect(readWorkflowGraphRun(h, base.scopeId, 'run-1')?.value.version).toBe('1');
    resolveAuthorizationRequest({
      controllerHome: h,
      repositoryId: 'repo-1',
      approvalRequestId: requestRef!,
      sessionId: 'session-1',
      principalId: 'principal-1',
      permissionSnapshotVersion: 1,
      confirm: true,
    });
    const actions: string[] = [];
    const result = await executeRegisteredWorkflowGraph(base, {
      submitPluginAction: async (_home, _repo, request) => {
        actions.push(request.actionId);
        return {
          receipt: {
            receiptId: 'sent-1',
            requestId: request.requestId,
            pluginId: 'mail',
            actionId: 'send',
            status: 'succeeded',
            createdAt: '2026-11-26T00:00:10.000Z',
          } as never,
          result: {
            schemaVersion: 1,
            plugin: { pluginId: 'mail' },
            action: { actionId: 'send', requestId: request.requestId },
            result: { sent: true },
          },
        } as never;
      },
      now: () => new Date('2026-11-26T00:00:10.000Z'),
    });
    expect(actions).toEqual(['send']);
    expect(result.status).toBe('succeeded');
    expect(readWorkflowGraphRun(h, base.scopeId, 'run-1')?.value.version).toBe('1');
  });

  test('approval fails closed without authenticated approval context', async () => {
    const h = home();
    const draft: WorkflowGraphAssetDraft = {
      schemaVersion: 2,
      workflowId: 'graph.approval-context',
      version: '1',
      entryNodeId: 'approve',
      nodes: [{ kind: 'approval', nodeId: 'approve', approvalKey: 'send', prompt: 'Send?', timeoutMs: 60000 }],
      edges: [],
    };
    install(h, draft);
    await expect(
      executeRegisteredWorkflowGraph(input(h, 'graph.approval-context'), {
        now: () => new Date('2026-11-26T00:00:00.000Z'),
      }),
    ).rejects.toThrow('WORKFLOW_GRAPH_APPROVAL_CONTEXT_REQUIRED');
  });
  test('production Graph Runtime routes compensation through the existing Plugin owner with a distinct request identity', async () => {
    const h = home();
    const draft: WorkflowGraphAssetDraft = {
      schemaVersion: 2,
      workflowId: 'graph.saga-runtime',
      version: '1',
      failurePolicy: { mode: 'compensate' },
      entryNodeId: 'create',
      nodes: [
        {
          kind: 'capability',
          nodeId: 'create',
          capabilityId: 'create',
          idempotency: 'idempotent',
          compensation: { kind: 'capability', capabilityId: 'delete', idempotency: 'idempotent' },
        },
        { kind: 'capability', nodeId: 'fail', capabilityId: 'fail', idempotency: 'idempotent' },
      ],
      edges: [{ edgeId: 'e', from: 'create', to: 'fail', on: 'success' }],
    };
    install(h, draft, [
      { capabilityId: 'create', pluginId: 'svc', actionId: 'create' },
      { capabilityId: 'delete', pluginId: 'svc', actionId: 'delete' },
      { capabilityId: 'fail', pluginId: 'svc', actionId: 'fail' },
    ]);
    const requests: string[] = [];
    const result = await executeRegisteredWorkflowGraph(input(h, 'graph.saga-runtime'), {
      submitPluginAction: async (_home, _repo, request) => {
        requests.push(request.requestId);
        if (request.actionId === 'fail')
          return {
            receipt: {
              receiptId: 'fail-r',
              requestId: request.requestId,
              pluginId: 'svc',
              actionId: 'fail',
              status: 'failed',
              createdAt: '2026-11-26T00:00:02.000Z',
              error: { code: 'FAIL', message: 'fail' },
            } as never,
            result: {
              schemaVersion: 1,
              plugin: { pluginId: 'svc' },
              action: { actionId: 'fail', requestId: request.requestId },
              result: { status: 'failed' },
            },
          } as never;
        return {
          receipt: {
            receiptId: request.actionId + '-r',
            requestId: request.requestId,
            pluginId: 'svc',
            actionId: request.actionId,
            status: 'succeeded',
            createdAt: '2026-11-26T00:00:01.000Z',
          } as never,
          result: {
            schemaVersion: 1,
            plugin: { pluginId: 'svc' },
            action: { actionId: request.actionId, requestId: request.requestId },
            result: { ok: true },
          },
        } as never;
      },
      now: () => new Date('2026-11-26T00:00:03.000Z'),
    });
    expect(result.status).toBe('compensated');
    expect(requests.some((id) => id.endsWith(':create:1:compensation'))).toBe(true);
  });

  test('tracks nonterminal waiting child workflow without premature failure or duplicate child runs, then reconciles after child completes', async () => {
    const h = home();
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-graph-child-repo-'));
    roots.push(repoRoot);
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Forge Test',
        '-c',
        'user.email=forge-test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      { cwd: repoRoot },
    );
    const registeredRepo = registerRepository({ controllerHome: h, path: repoRoot, displayName: 'Child Repo' });
    const execId = executionIdentityForRepository(registeredRepo);

    install(h, {
      schemaVersion: 2,
      workflowId: 'child.wait',
      version: '1',
      entryNodeId: 'wait_child',
      nodes: [
        {
          kind: 'wait_event',
          nodeId: 'wait_child',
          sources: ['test'],
          eventTypes: ['child.done'],
          correlation: { kind: 'literal', value: 'corr-1' },
          timeoutMs: 60_000,
        },
      ],
      edges: [],
    });
    install(
      h,
      {
        schemaVersion: 2,
        workflowId: 'parent.child_wait',
        version: '1',
        entryNodeId: 'pre',
        failurePolicy: { mode: 'compensate' },
        nodes: [
          {
            kind: 'capability',
            nodeId: 'pre',
            capabilityId: 'svc.create',
            idempotency: 'idempotent',
            compensation: { kind: 'capability', capabilityId: 'svc.delete', idempotency: 'idempotent' },
          },
          {
            kind: 'workflow',
            nodeId: 'child',
            workflowId: 'child.wait',
          },
          {
            kind: 'capability',
            nodeId: 'post',
            capabilityId: 'svc.finish',
            idempotency: 'idempotent',
          },
        ],
        edges: [
          { edgeId: 'e1', from: 'pre', to: 'child', on: 'success' },
          { edgeId: 'e2', from: 'child', to: 'post', on: 'success' },
        ],
      },
      [
        { capabilityId: 'svc.create', pluginId: 'svc', actionId: 'create' },
        { capabilityId: 'svc.delete', pluginId: 'svc', actionId: 'delete' },
        { capabilityId: 'svc.finish', pluginId: 'svc', actionId: 'finish' },
      ],
    );

    const actions: string[] = [];
    const submitPluginAction = async (
      _home: string,
      _repo: unknown,
      request: { actionId: string; requestId: string },
    ) => {
      actions.push(request.actionId);
      return {
        receipt: {
          receiptId: request.actionId + '-r',
          requestId: request.requestId,
          pluginId: 'svc',
          actionId: request.actionId,
          status: 'succeeded',
          createdAt: '2026-11-26T00:00:01.000Z',
        } as never,
        result: {
          schemaVersion: 1,
          plugin: { pluginId: 'svc' },
          action: { actionId: request.actionId, requestId: request.requestId },
          result: { ok: true },
        },
      } as never;
    };

    const parentScopeId = `repository:${registeredRepo.repoId}:checkout:${registeredRepo.activeCheckoutId}:workflow:parent.child_wait`;
    const childScopeId = `repository:${registeredRepo.repoId}:checkout:${registeredRepo.activeCheckoutId}:workflow:child.wait`;
    const started = await executeRegisteredWorkflowFeature(
      {
        controllerHome: h,
        repository: registeredRepo,
        executionIdentity: execId,
        scopeId: parentScopeId,
        runId: 'run-parent-1',
        registryScope: { kind: 'controller' },
        workflowId: 'parent.child_wait',
        inputs: {},
      },
      { graphDependencies: { submitPluginAction, now: () => new Date('2026-11-26T00:00:00.000Z') } },
    );
    expect(started.status).toBe('reconcile_required');
    expect(actions).toEqual(['create']);

    const childRun = readWorkflowGraphRun(h, childScopeId, 'run-parent-1:child:child:1');
    expect(childRun?.value.status).toBe('waiting');

    const stillWaiting = await observeAndReconcileRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository: registeredRepo,
        executionIdentity: execId,
        scopeId: parentScopeId,
        runId: 'run-parent-1',
        registryScope: { kind: 'controller' },
        workflowId: 'parent.child_wait',
        inputs: {},
      },
      { submitPluginAction, now: () => new Date('2026-11-26T00:00:10.000Z') },
    );
    expect(stillWaiting.status).toBe('reconcile_required');
    expect(actions).toEqual(['create']);

    const childSignal = {
      eventId: 'evt-child-1',
      source: 'test',
      eventType: 'child.done',
      correlationKey: 'corr-1',
      receivedAt: '2026-11-26T00:00:20.000Z',
    };
    const [childMatch] = findWorkflowGraphEventWaits(h, childSignal);
    expect(childMatch).toBeDefined();
    const wokenChild = await resumeWorkflowGraphEventWait(h, childMatch!, childSignal, {
      now: () => new Date('2026-11-26T00:00:20.000Z'),
    });
    expect(wokenChild?.status).toBe('succeeded');

    const reconciled = await observeAndReconcileRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository: registeredRepo,
        executionIdentity: execId,
        scopeId: parentScopeId,
        runId: 'run-parent-1',
        registryScope: { kind: 'controller' },
        workflowId: 'parent.child_wait',
        inputs: {},
      },
      { submitPluginAction, now: () => new Date('2026-11-26T00:00:25.000Z') },
    );
    expect(reconciled.status).toBe('succeeded');
    expect(actions).toEqual(['create', 'finish']);
    expect(readWorkflowGraphRun(h, childScopeId, 'run-parent-1:child:child:2')).toBeUndefined();
  });

  test('wires default child runtime on event wake and timeout resume paths without explicit executeChild', async () => {
    const h = home();
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-graph-resume-child-'));
    roots.push(repoRoot);
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Forge Test',
        '-c',
        'user.email=forge-test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      { cwd: repoRoot },
    );
    const registeredRepo = registerRepository({ controllerHome: h, path: repoRoot, displayName: 'Resume Child Repo' });
    const execId = executionIdentityForRepository(registeredRepo);

    install(h, {
      schemaVersion: 2,
      workflowId: 'child.noop',
      version: '1',
      entryNodeId: 'done',
      nodes: [{ kind: 'script', nodeId: 'done', scriptRef: 'ok' }],
      edges: [],
      scripts: { ok: { runtime: 'node', deterministic: true, body: '', outputFormat: 'json' } },
    });
    install(h, {
      schemaVersion: 2,
      workflowId: 'parent.resume_child',
      version: '1',
      inputContract: { corr: { type: 'string', required: true } },
      entryNodeId: 'wait_node',
      nodes: [
        {
          kind: 'wait_event',
          nodeId: 'wait_node',
          sources: ['test'],
          eventTypes: ['parent.go'],
          correlation: { kind: 'input', name: 'corr' },
          timeoutMs: 60_000,
        },
        {
          kind: 'workflow',
          nodeId: 'child_ok',
          workflowId: 'child.noop',
        },
        {
          kind: 'workflow',
          nodeId: 'child_to',
          workflowId: 'child.noop',
        },
      ],
      edges: [
        { edgeId: 'e_ok', from: 'wait_node', to: 'child_ok', on: 'success' },
        { edgeId: 'e_to', from: 'wait_node', to: 'child_to', on: 'timeout' },
      ],
    });

    const executeCommand = async () =>
      ({
        ok: true,
        process: { processId: 'p-child', status: 'succeeded', completed: true, ok: true, stdout: '{"child":true}' },
      }) as never;

    const scopeId = `repository:${registeredRepo.repoId}:checkout:${registeredRepo.activeCheckoutId}:workflow:parent.resume_child`;
    await executeRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository: registeredRepo,
        executionIdentity: execId,
        scopeId,
        runId: 'run-wake-1',
        registryScope: { kind: 'controller' },
        workflowId: 'parent.resume_child',
        inputs: { corr: 'wake-corr' },
      },
      { now: () => new Date('2026-11-26T00:00:00.000Z') },
    );

    const wakeSignal = {
      eventId: 'evt-wake-1',
      source: 'test',
      eventType: 'parent.go',
      correlationKey: 'wake-corr',
      receivedAt: '2026-11-26T00:00:10.000Z',
    };
    const [wakeMatch] = findWorkflowGraphEventWaits(h, wakeSignal);
    expect(wakeMatch).toBeDefined();
    const woken = await resumeWorkflowGraphEventWait(h, wakeMatch!, wakeSignal, {
      executeCommand,
      now: () => new Date('2026-11-26T00:00:10.000Z'),
    });
    expect(woken?.status).toBe('succeeded');

    await executeRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository: registeredRepo,
        executionIdentity: execId,
        scopeId,
        runId: 'run-timeout-1',
        registryScope: { kind: 'controller' },
        workflowId: 'parent.resume_child',
        inputs: { corr: 'timeout-corr' },
      },
      { now: () => new Date('2026-11-26T00:00:00.000Z') },
    );

    const resumed = await resumeDueWorkflowGraphWaits(h, new Date('2026-11-26T00:01:00.000Z'), {
      executeCommand,
      now: () => new Date('2026-11-26T00:01:00.000Z'),
    });
    expect(resumed).toEqual([
      {
        scopeId,
        runId: 'run-timeout-1',
        workflowId: 'parent.resume_child',
        status: 'resumed',
        workflowStatus: 'succeeded',
      },
    ]);
  });

  test('wires default child runtime on reconcile resume path without explicit executeChild', async () => {
    const h = home();
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-graph-reconcile-child-'));
    roots.push(repoRoot);
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Forge Test',
        '-c',
        'user.email=forge-test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      { cwd: repoRoot },
    );
    const registeredRepo = registerRepository({
      controllerHome: h,
      path: repoRoot,
      displayName: 'Reconcile Child Repo',
    });
    const execId = executionIdentityForRepository(registeredRepo);

    install(h, {
      schemaVersion: 2,
      workflowId: 'child.after_reconcile',
      version: '1',
      entryNodeId: 'done',
      nodes: [{ kind: 'script', nodeId: 'done', scriptRef: 'ok' }],
      edges: [],
      scripts: { ok: { runtime: 'node', deterministic: true, body: '', outputFormat: 'json' } },
    });
    install(
      h,
      {
        schemaVersion: 2,
        workflowId: 'parent.reconcile_child',
        version: '1',
        entryNodeId: 'write',
        nodes: [
          {
            kind: 'capability',
            nodeId: 'write',
            capabilityId: 'write',
            idempotency: 'non_idempotent',
            reconcileWithCapabilityId: 'observe',
          },
          {
            kind: 'workflow',
            nodeId: 'child_after',
            workflowId: 'child.after_reconcile',
          },
        ],
        edges: [{ edgeId: 'e1', from: 'write', to: 'child_after', on: 'success' }],
      },
      [
        { capabilityId: 'write', pluginId: 'svc', actionId: 'write' },
        { capabilityId: 'observe', pluginId: 'svc', actionId: 'observe' },
      ],
    );

    const scopeId = `repository:${registeredRepo.repoId}:checkout:${registeredRepo.activeCheckoutId}:workflow:parent.reconcile_child`;
    const input = {
      controllerHome: h,
      repository: registeredRepo,
      executionIdentity: execId,
      scopeId,
      runId: 'run-reconcile-child-1',
      registryScope: { kind: 'controller' as const },
      workflowId: 'parent.reconcile_child',
      inputs: {},
    };
    const unknown = await executeRegisteredWorkflowGraph(input, {
      submitPluginAction: async (_h, _r, request) =>
        ({
          receipt: {
            receiptId: 'r-unknown',
            requestId: request.requestId,
            pluginId: 'svc',
            actionId: request.actionId,
            status: 'outcome_unknown',
            createdAt: '2026-11-26T00:00:00.000Z',
          },
          result: {
            schemaVersion: 1,
            plugin: { pluginId: 'svc' },
            action: { actionId: request.actionId, requestId: request.requestId },
            result: { status: 'outcome_unknown' },
          },
        }) as never,
    });
    expect(unknown.status).toBe('reconcile_required');

    const reconciled = await observeAndReconcileRegisteredWorkflowGraph(input, {
      submitPluginAction: async (_h, _r, request) =>
        ({
          receipt: {
            receiptId: 'r-observe',
            requestId: request.requestId,
            pluginId: 'svc',
            actionId: request.actionId,
            status: 'succeeded',
            createdAt: '2026-11-26T00:00:01.000Z',
          },
          result: {
            schemaVersion: 1,
            plugin: { pluginId: 'svc' },
            action: { actionId: request.actionId, requestId: request.requestId },
            result: {
              effectRequestId: `workflow-graph:${scopeId}:run-reconcile-child-1:write:1:effect`,
              outcome: 'applied',
            },
          },
        }) as never,
      executeCommand: async () =>
        ({
          ok: true,
          process: {
            processId: 'p-reconcile-child',
            status: 'succeeded',
            completed: true,
            ok: true,
            stdout: '{"ok":true}',
          },
        }) as never,
    });
    expect(reconciled.status).toBe('succeeded');
  });

  test('reconciles waiting child that later fails and retries parent child node via default child runtime', async () => {
    const h = home();
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-graph-child-fail-retry-'));
    roots.push(repoRoot);
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Forge Test',
        '-c',
        'user.email=forge-test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'init',
      ],
      { cwd: repoRoot },
    );
    const registeredRepo = registerRepository({ controllerHome: h, path: repoRoot, displayName: 'Child Retry Repo' });
    const execId = executionIdentityForRepository(registeredRepo);

    install(
      h,
      {
        schemaVersion: 2,
        workflowId: 'child.wait_then_fail',
        version: '1',
        entryNodeId: 'wait_child',
        nodes: [
          {
            kind: 'wait_event',
            nodeId: 'wait_child',
            sources: ['test'],
            eventTypes: ['child.done'],
            correlation: { kind: 'literal', value: 'corr-retry' },
            timeoutMs: 60_000,
          },
          {
            kind: 'capability',
            nodeId: 'finish_child',
            capabilityId: 'finish_child',
            idempotency: 'idempotent',
          },
        ],
        edges: [{ edgeId: 'e1', from: 'wait_child', to: 'finish_child', on: 'success' }],
      },
      [{ capabilityId: 'finish_child', pluginId: 'svc', actionId: 'finish_child' }],
    );
    install(h, {
      schemaVersion: 2,
      workflowId: 'parent.child_retry',
      version: '1',
      entryNodeId: 'child',
      nodes: [
        {
          kind: 'workflow',
          nodeId: 'child',
          workflowId: 'child.wait_then_fail',
          retry: { maxAttempts: 2, strategy: 'fixed', initialDelayMs: 0, maxDelayMs: 0, retryOn: ['failed'] },
        },
      ],
      edges: [],
    });

    const parentScopeId = `repository:${registeredRepo.repoId}:checkout:${registeredRepo.activeCheckoutId}:workflow:parent.child_retry`;
    const childScopeId = `repository:${registeredRepo.repoId}:checkout:${registeredRepo.activeCheckoutId}:workflow:child.wait_then_fail`;
    const parentWaiting = await executeRegisteredWorkflowFeature(
      {
        controllerHome: h,
        repository: registeredRepo,
        executionIdentity: execId,
        scopeId: parentScopeId,
        runId: 'run-parent-retry-1',
        registryScope: { kind: 'controller' },
        workflowId: 'parent.child_retry',
        inputs: {},
      },
      { graphDependencies: { now: () => new Date('2026-11-26T00:00:00.000Z') } },
    );
    expect(parentWaiting.status).toBe('reconcile_required');
    expect(readWorkflowGraphRun(h, childScopeId, 'run-parent-retry-1:child:child:1')?.value.status).toBe('waiting');

    const childSignal = {
      eventId: 'evt-child-fail-1',
      source: 'test',
      eventType: 'child.done',
      correlationKey: 'corr-retry',
      receivedAt: '2026-11-26T00:00:10.000Z',
    };
    const [childMatch] = findWorkflowGraphEventWaits(h, childSignal);
    expect(childMatch).toBeDefined();
    const childFailed = await resumeWorkflowGraphEventWait(h, childMatch!, childSignal, {
      submitPluginAction: async (_h, _r, request) =>
        ({
          receipt: {
            receiptId: 'r-fail',
            requestId: request.requestId,
            pluginId: 'svc',
            actionId: request.actionId,
            status: 'failed',
            createdAt: '2026-11-26T00:00:10.000Z',
            error: { code: 'CHILD_FAIL', message: 'child failed' },
          },
          result: {
            schemaVersion: 1,
            plugin: { pluginId: 'svc' },
            action: { actionId: request.actionId, requestId: request.requestId },
            result: { status: 'failed' },
          },
        }) as never,
      now: () => new Date('2026-11-26T00:00:10.000Z'),
    });
    expect(childFailed?.status).toBe('failed');

    const reconciled = await observeAndReconcileRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository: registeredRepo,
        executionIdentity: execId,
        scopeId: parentScopeId,
        runId: 'run-parent-retry-1',
        registryScope: { kind: 'controller' },
        workflowId: 'parent.child_retry',
        inputs: {},
      },
      { now: () => new Date('2026-11-26T00:00:15.000Z') },
    );
    expect(reconciled.status).toBe('reconcile_required');
    expect(reconciled.nodes.find((n) => n.nodeId === 'child')?.attempts).toBe(2);
    expect(readWorkflowGraphRun(h, childScopeId, 'run-parent-retry-1:child:child:2')?.value.status).toBe('waiting');
  });
});
