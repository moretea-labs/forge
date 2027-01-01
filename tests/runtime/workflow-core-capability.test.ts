import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkflowAssetDraft, WorkflowGraphAssetDraft } from '../../packages/workflow-runtime/api/index';
import { materializeWorkflowAsset } from '../../packages/workflow-runtime/domain/workflow-asset';
import { materializeWorkflowPackageBundle } from '../../packages/workflow-runtime/domain/workflow-package-bundle';
import {
  getCoreCapabilityExecutionSchema,
  listCapabilityDescriptors,
} from '../../src/runtime/control-plane/facade/capability-registry';
import {
  writeWorkflowAssetContent,
  writeWorkflowGraphAssetContent,
} from '../../src/runtime/control-plane/persistence/workflow-content-store';
import {
  readWorkflowRegistryEntry,
  recordWorkflowBindings,
  registerWorkflowFeatureAsset,
} from '../../src/runtime/control-plane/persistence/workflow-registry-store';
import { readWorkflowPackageBundleContent } from '../../src/runtime/workflows/package-content-store';
import { workflowPluginOutcome } from '../../src/runtime/workflows/effect-runtime';
import { reconcileRegisteredWorkflowFeature } from '../../src/runtime/workflows/feature-runtime';
import {
  readWorkflowRun,
  writeWorkflowRunCheckpoint,
} from '../../src/runtime/control-plane/persistence/workflow-run-store';
import {
  pluginActionReceiptPath,
  pluginActionRequestPath,
  publishPluginRecordOnce,
} from '../../src/runtime/plugins/action-receipt-store';
import { callCoreCapabilityAdapter } from '../../adapters/mcp/runtime-gateway/core-capability-adapter';
import { createHash } from 'node:crypto';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
function home() {
  const value = mkdtempSync(join(tmpdir(), 'forge-workflow-capability-'));
  roots.push(value);
  return value;
}
const draft: WorkflowAssetDraft = {
  schemaVersion: 1,
  workflowId: 'cap.demo',
  version: '1',
  inputContract: { message: { type: 'string', required: true } },
  steps: [{ stepId: 'notify', capabilityId: 'notify', input: { message: '{{input.message}}' } }],
};
function ctx(controllerHome: string) {
  return {
    controllerHome,
    sessionId: 'test',
    principalId: 'test',
    controllerInstanceId: 'test',
    repositories: [],
  } as never;
}
function install(h: string) {
  const written = writeWorkflowAssetContent({ kind: 'controller', controllerHome: h }, draft);
  const registered = registerWorkflowFeatureAsset({
    controllerHome: h,
    scope: { kind: 'controller' },
    asset: written.asset,
    contentLocation: { kind: 'controller', path: written.path },
    status: 'installed',
  });
  return recordWorkflowBindings({
    controllerHome: h,
    scope: { kind: 'controller' },
    expectedIdentity: registered.value,
    bindings: [{ capabilityId: 'notify', pluginId: 'test', actionId: 'send' }],
  });
}
function installGraph(h: string) {
  const graph: WorkflowGraphAssetDraft = {
    schemaVersion: 2,
    workflowId: 'graph.preview',
    version: '1',
    inputContract: { route: { type: 'string', required: true } },
    entryNodeId: 'route',
    nodes: [
      { kind: 'branch', nodeId: 'route' },
      { kind: 'approval', nodeId: 'approve', approvalKey: 'send', prompt: 'Send notification?', timeoutMs: 60000 },
      { kind: 'capability', nodeId: 'notify', capabilityId: 'notify', idempotency: 'idempotent' },
      {
        kind: 'wait_event',
        nodeId: 'wait',
        sources: ['agentmail.watch'],
        eventTypes: ['mail.reply'],
        correlation: { kind: 'input', name: 'route' },
        timeoutMs: 120000,
      },
      { kind: 'workflow', nodeId: 'child', workflowId: 'child.followup' },
    ],
    edges: [
      {
        edgeId: 'approval-route',
        from: 'route',
        to: 'approve',
        on: 'condition',
        condition: {
          kind: 'compare',
          operator: 'equals',
          left: { kind: 'input', name: 'route' },
          right: { kind: 'literal', value: 'approve' },
        },
      },
      { edgeId: 'wait-route', from: 'route', to: 'wait', on: 'default' },
      { edgeId: 'approved', from: 'approve', to: 'notify', on: 'success' },
      { edgeId: 'waited', from: 'wait', to: 'child', on: 'success' },
    ],
  };
  const written = writeWorkflowGraphAssetContent({ kind: 'controller', controllerHome: h }, graph);
  const registered = registerWorkflowFeatureAsset({
    controllerHome: h,
    scope: { kind: 'controller' },
    asset: written.asset,
    contentLocation: { kind: 'controller', path: written.path },
    status: 'active',
  });
  return recordWorkflowBindings({
    controllerHome: h,
    scope: { kind: 'controller' },
    expectedIdentity: registered.value,
    bindings: [{ capabilityId: 'notify', pluginId: 'test', actionId: 'send' }],
    expectedRevision: registered.revision,
  });
}

function content(result: Awaited<ReturnType<typeof callCoreCapabilityAdapter>>) {
  const item = result?.content?.[0];
  if (item?.type !== 'text') throw new Error('WORKFLOW_CORE_CAPABILITY_TEXT_RESULT_REQUIRED');
  return JSON.parse(item.text);
}

describe('workflow.control core capability', () => {
  test('is discoverable as an independent workflow domain/group through capability_execute', () => {
    const descriptor = listCapabilityDescriptors().find((item) => item.capabilityId === 'workflow.control');
    expect(descriptor).toMatchObject({ domain: 'workflow', group: 'workflow', exposedVia: 'capability_execute' });
    expect(getCoreCapabilityExecutionSchema('workflow.control')).toMatchObject({
      executeWith: 'capability_execute',
      actions: {
        list: { readOnly: true },
        get: { readOnly: true },
        prepare: { readOnly: true },
        preview: { readOnly: true },
        authoring_preflight: { readOnly: true },
        install: { readOnly: false },
        execute: { readOnly: false },
        activate: { readOnly: false },
        deactivate: { readOnly: false },
      },
    });
  });
  test('lists and inspects installed workflows without project/event coupling', async () => {
    const h = home();
    install(h);
    const listed = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'list',
        request_id: 'r1',
        arguments: {},
      }),
    );
    expect(listed.workflows).toHaveLength(1);
    expect(listed.workflows[0].descriptor.workflowId).toBe('cap.demo');
    const got = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'get',
        request_id: 'r2',
        arguments: { workflow_id: 'cap.demo' },
      }),
    );
    expect(got.workflow.descriptor.engine).toBe('sequence_v1');
  });
  test('previews Graph v2 structure, branches, approvals, waits and external effects without execution', async () => {
    const h = home();
    installGraph(h);
    const value = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'preview',
        request_id: 'preview-1',
        arguments: { workflow_id: 'graph.preview', inputs: { route: 'approve' } },
      }),
    );
    expect(value.preview).toMatchObject({
      workflow: { workflowId: 'graph.preview', version: '1', engine: 'graph_v2' },
      status: 'active',
      readiness: 'blocked',
      execution: 'not_executed',
      permissions: {
        authorization: 'not_authorized',
        bindings: [{ capabilityId: 'notify', pluginId: 'test', actionId: 'send' }],
      },
      branches: [{ nodeId: 'route' }],
      waits: [{ nodeId: 'wait', sources: ['agentmail.watch'], eventTypes: ['mail.reply'], timeoutMs: 120000 }],
      approvals: [{ nodeId: 'approve', approvalKey: 'send', prompt: 'Send notification?', timeoutMs: 60000 }],
    });
    expect(value.preview.blockers).toContain('WORKFLOW_CHILD_NOT_ACTIVE:child.followup');
    expect(value.preview.branches[0].routes).toHaveLength(2);
    expect(value.preview.potentialExternalEffects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nodeId: 'notify',
          phase: 'forward',
          kind: 'capability',
          capabilityId: 'notify',
          binding: { capabilityId: 'notify', pluginId: 'test', actionId: 'send' },
        }),
        expect.objectContaining({
          nodeId: 'child',
          phase: 'forward',
          kind: 'workflow',
          workflowId: 'child.followup',
        }),
      ]),
    );
    expect(JSON.stringify(value.preview)).not.toContain('process.stdout');
  });

  test('prepare validates inputs but never authorizes or executes', async () => {
    const h = home();
    install(h);
    const prepared = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'prepare',
        request_id: 'r3',
        arguments: {
          workflow_id: 'cap.demo',
          origin_kind: 'model',
          origin_id: 'model-1',
          inputs: { message: 'hello' },
        },
      }),
    );
    expect(prepared.plan).toMatchObject({
      readiness: 'blocked',
      blockers: ['WORKFLOW_NOT_ACTIVE'],
      authorization: 'not_authorized',
      execution: 'not_executed',
      origin: { kind: 'model' },
    });
  });
  test('activation is an explicit workflow lifecycle operation and makes prepare ready', async () => {
    const h = home();
    const installed = install(h);
    const activated = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'activate',
        request_id: 'r4',
        arguments: { workflow_id: 'cap.demo', expected_revision: installed.revision },
      }),
    );
    expect(activated.workflow.value.status).toBe('active');
    const prepared = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'prepare',
        request_id: 'r5',
        arguments: { workflow_id: 'cap.demo', origin_kind: 'user', inputs: { message: 'hello' } },
      }),
    );
    expect(prepared.plan).toMatchObject({
      readiness: 'ready',
      authorization: 'not_authorized',
      execution: 'not_executed',
    });
    const deactivated = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'deactivate',
        request_id: 'r6',
        arguments: { workflow_id: 'cap.demo' },
      }),
    );
    expect(deactivated.workflow.value.status).toBe('inactive');
  });
  test('model-authored Workflow can be preflighted and installed but not implicitly activated', async () => {
    const h = home();
    const proposal = {
      schemaVersion: 1,
      proposalId: 'model-proposal',
      author: { kind: 'model', id: 'model-1' },
      scope: { kind: 'controller' },
      operation: { kind: 'create' },
      draft: {
        schemaVersion: 1,
        workflowId: 'model.workflow',
        version: '1',
        inputContract: { message: { type: 'string', required: true } },
        steps: [{ stepId: 'run', kind: 'script', scriptRef: 'echo', input: { message: '{{input.message}}' } }],
        scripts: {
          echo: { runtime: 'node', deterministic: true, body: 'process.stdout.write(process.argv[1]||"")' },
        },
      },
    };
    const checked = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'authoring_preflight',
        request_id: 'r7',
        arguments: { proposal },
      }),
    );
    expect(checked.preflight).toMatchObject({
      valid: true,
      author: { kind: 'model' },
      descriptor: { workflowId: 'model.workflow', engine: 'sequence_v1' },
    });
    const installed = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'install',
        request_id: 'r8',
        arguments: { proposal },
      }),
    );
    expect(installed.workflow.value).toMatchObject({
      workflowId: 'model.workflow',
      status: 'installed',
      engine: 'sequence_v1',
    });
    const bundle = readWorkflowPackageBundleContent(
      { kind: 'controller', controllerHome: h },
      'model.workflow',
      '1',
    ).bundle;
    expect(bundle.manifest.publisher).toEqual({ kind: 'model', id: 'model-1' });
    expect(bundle.manifest.risk).toEqual({ level: 'external_write', requiresApproval: true });
    const deniedActivation = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'activate',
        request_id: 'r8-activate',
        arguments: { workflow_id: 'model.workflow' },
      }),
    );
    expect(JSON.stringify(deniedActivation)).toContain('WORKFLOW_PACKAGE_ACTIVATE_APPROVAL_REQUIRED');
    expect(readWorkflowRegistryEntry(h, { kind: 'controller' }, 'model.workflow')?.value.status).toBe('installed');
    const prepared = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'prepare',
        request_id: 'r9',
        arguments: { workflow_id: 'model.workflow', origin_kind: 'model', inputs: { message: 'hello' } },
      }),
    );
    expect(prepared.plan).toMatchObject({
      readiness: 'blocked',
      blockers: ['WORKFLOW_NOT_ACTIVE'],
      execution: 'not_executed',
    });
  });

  test('project-scope install fails closed until Project Authority owns a Workflow content contract', async () => {
    const h = home();
    const proposal = {
      schemaVersion: 1,
      proposalId: 'project-proposal',
      author: { kind: 'model', id: 'model-1' },
      scope: { kind: 'project', projectId: 'project-1' },
      operation: { kind: 'create' },
      draft: {
        schemaVersion: 1,
        workflowId: 'project.workflow',
        version: '1',
        steps: [{ stepId: 'run', kind: 'script', scriptRef: 'echo' }],
        scripts: { echo: { runtime: 'node', deterministic: true, body: 'process.stdout.write("ok")' } },
      },
    };
    const output = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'install',
        request_id: 'r10',
        arguments: { proposal },
      }),
    );
    expect(JSON.stringify(output)).toContain('WORKFLOW_CAPABILITY_PROJECT_INSTALL_REQUIRES_PROJECT_CONTENT_AUTHORITY');
  });
  test('execute is a first-class Workflow capability and fails before engine dispatch when inactive', async () => {
    const h = home();
    install(h);
    const repository = { repoId: 'repo-1', activeCheckoutId: 'checkout-1' };
    const runtimeCtx = {
      controllerHome: h,
      sessionId: 'test',
      principalId: 'test',
      controllerInstanceId: 'test',
      repositories: [],
      repositoryAccess: {
        resolve: () => repository,
        list: () => [repository],
      },
    } as never;
    const output = content(
      await callCoreCapabilityAdapter(runtimeCtx, 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'execute',
        request_id: 'r11',
        repo_id: 'repo-1',
        checkout_id: 'checkout-1',
        arguments: {
          workflow_id: 'cap.demo',
          run_id: 'run-1',
          origin_kind: 'model',
          inputs: { message: 'hello' },
        },
      }),
    );
    expect(JSON.stringify(output)).toContain('WORKFLOW_INVOCATION_BLOCKED:WORKFLOW_NOT_ACTIVE');
  });

  test('reconcile is exposed on workflow.control and requires a valid run_id without replaying', async () => {
    const schema = getCoreCapabilityExecutionSchema('workflow.control');
    const actions = schema?.actions as Record<string, { argumentsSchema?: { required?: string[] } }> | undefined;
    expect(actions?.reconcile?.argumentsSchema?.required).toEqual(['workflow_id', 'run_id']);

    const h = home();
    install(h);
    const repository = { repoId: 'repo-1', activeCheckoutId: 'checkout-1' };
    const runtimeCtx = {
      controllerHome: h,
      sessionId: 'test',
      principalId: 'test',
      controllerInstanceId: 'test',
      repositories: [],
      repositoryAccess: {
        resolve: () => repository,
        list: () => [repository],
      },
    } as never;
    const missingRunId = content(
      await callCoreCapabilityAdapter(runtimeCtx, 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'reconcile',
        request_id: 'r12',
        repo_id: 'repo-1',
        checkout_id: 'checkout-1',
        arguments: {
          workflow_id: 'cap.demo',
          run_id: '   ',
        },
      }),
    );
    expect(JSON.stringify(missingRunId)).toContain('WORKFLOW_CAPABILITY_RUN_ID_REQUIRED');
  });

  test('sync_first_party is exposed on workflow.control and installs all 5 first-party workflows idempotently', async () => {
    const schema = getCoreCapabilityExecutionSchema('workflow.control');
    const actions = schema?.actions as Record<string, { readOnly?: boolean }> | undefined;
    expect(actions?.sync_first_party).toMatchObject({ readOnly: false });

    const h = home();
    const first = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'sync_first_party',
        request_id: 'sync-1',
        arguments: {},
      }),
    );
    expect(first.installed).toHaveLength(5);
    const ids = first.installed.map((entry: { workflowId: string }) => entry.workflowId);
    expect(ids).toEqual([
      'agentmail.mail-watch-event',
      'appstore.observe-release',
      'x.observe-post-metrics',
      'x.publish-post',
      'x.reply-to-comment',
    ]);

    const second = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'sync_first_party',
        request_id: 'sync-2',
        arguments: {},
      }),
    );
    expect(second.installed.map((entry: { revision: number }) => entry.revision)).toEqual(
      first.installed.map((entry: { revision: number }) => entry.revision),
    );
  });

  test('uninstall removes deactivated first-party workflows and sync_first_party skips them until reinstall_uninstalled is true (#756)', async () => {
    const h = home();
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'workflow.control',
      action: 'sync_first_party',
      request_id: 'fp-sync-init',
      arguments: {},
    });

    const deactivated = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'deactivate',
        request_id: 'fp-deactivate',
        arguments: { workflow_id: 'x.publish-post' },
      }),
    );
    expect(deactivated.workflow.value.status).toBe('inactive');

    const resyncWhileInactive = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'sync_first_party',
        request_id: 'fp-sync-inactive',
        arguments: {},
      }),
    );
    expect(
      resyncWhileInactive.installed.find((entry: { workflowId: string }) => entry.workflowId === 'x.publish-post')
        ?.status,
    ).toBe('inactive');

    const uninstalled = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'uninstall',
        request_id: 'fp-uninstall',
        arguments: {
          workflow_id: 'x.publish-post',
          expected_revision: deactivated.workflow.revision,
        },
      }),
    );
    expect(uninstalled.uninstall).toMatchObject({
      workflowId: 'x.publish-post',
      mode: 'legacy',
      uninstalled: true,
    });

    const resyncAfterUninstall = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'sync_first_party',
        request_id: 'fp-sync-after-uninstall',
        arguments: {},
      }),
    );
    expect(resyncAfterUninstall.skippedUninstalled).toEqual(['x.publish-post']);
    expect(resyncAfterUninstall.installed).toHaveLength(4);
    expect(readWorkflowRegistryEntry(h, { kind: 'controller' }, 'x.publish-post')).toBeUndefined();

    const reinstalled = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'sync_first_party',
        request_id: 'fp-sync-reinstall',
        arguments: { reinstall_uninstalled: true },
      }),
    );
    expect(reinstalled.skippedUninstalled).toEqual([]);
    expect(reinstalled.installed).toHaveLength(5);
    expect(readWorkflowRegistryEntry(h, { kind: 'controller' }, 'x.publish-post')?.value.status).toBe('active');
  });

  test('update_package is exposed on workflow.control, enforces CAS revision, and requires explicit reactivation (#756)', async () => {
    const schema = getCoreCapabilityExecutionSchema('workflow.control');
    const actions = schema?.actions as
      | Record<string, { readOnly?: boolean; argumentsSchema?: { required?: string[] } }>
      | undefined;
    expect(actions?.update_package).toMatchObject({
      readOnly: false,
      argumentsSchema: { required: ['workflow_id', 'bundle'] },
    });

    const h = home();
    const makeBundle = (version: string) =>
      materializeWorkflowPackageBundle(
        materializeWorkflowAsset({
          schemaVersion: 1,
          workflowId: 'pkg.updatable',
          version,
          steps: [{ stepId: 'noop', kind: 'script', scriptRef: 'noop' }],
          scripts: { noop: { runtime: 'node', deterministic: true, body: `process.stdout.write("${version}")` } },
        }),
        {
          risk: { level: 'read', requiresApproval: false },
          publisher: { kind: 'user', id: 'owner' },
        },
      );

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'workflow.control',
      action: 'install_package',
      request_id: 'pkg-install-1',
      arguments: { bundle: makeBundle('1') },
    });
    const activated = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'activate',
        request_id: 'pkg-activate-1',
        arguments: { workflow_id: 'pkg.updatable' },
      }),
    );
    expect(activated.workflow.value.status).toBe('active');

    const stale = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'update_package',
        request_id: 'pkg-update-stale',
        arguments: {
          workflow_id: 'pkg.updatable',
          bundle: makeBundle('2'),
          expected_revision: activated.workflow.revision + 5,
        },
      }),
    );
    expect(JSON.stringify(stale)).toContain('WORKFLOW_PACKAGE_UPDATE_REVISION_CONFLICT');

    const updated = content(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'update_package',
        request_id: 'pkg-update-ok',
        arguments: {
          workflow_id: 'pkg.updatable',
          bundle: makeBundle('2'),
          expected_revision: activated.workflow.revision,
        },
      }),
    );
    expect(updated.update).toMatchObject({
      workflowId: 'pkg.updatable',
      previousVersion: '1',
      version: '2',
      lifecycleStatus: 'installed',
      activation: 'required',
    });
    const entry = readWorkflowRegistryEntry(h, { kind: 'controller' }, 'pkg.updatable');
    expect(entry?.value.version).toBe('2');
    expect(entry?.value.status).toBe('installed');
  });

  test('workflowPluginOutcome synthesizes structured error details when business verification fails without receipt.error', () => {
    const baseReceipt = {
      schemaVersion: 1 as const,
      receiptId: 'PLG-BIZ-1',
      requestId: 'req-1',
      pluginId: 'computer',
      actionId: 'verify_state',
      semanticKey: 'sem-1',
      scopeKey: 'repo:test',
      status: 'succeeded' as const,
      createdAt: new Date().toISOString(),
    };
    const loginFail = workflowPluginOutcome(baseReceipt, {
      outcome: 'login_required',
      observedUrl: 'https://x.com/i/flow/login',
    });
    expect(loginFail).toMatchObject({
      outcome: 'failed',
      receiptRef: 'PLG-BIZ-1',
      error: { code: 'WORKFLOW_PLUGIN_LOGIN_REQUIRED' },
    });
    expect(loginFail.error?.message).toContain('https://x.com/i/flow/login');

    const matchFail = workflowPluginOutcome(baseReceipt, {
      matched: false,
      observedUrl: 'https://x.com/other',
    });
    expect(matchFail).toMatchObject({
      outcome: 'failed',
      receiptRef: 'PLG-BIZ-1',
      error: { code: 'WORKFLOW_PLUGIN_STATE_NOT_MATCHED' },
    });
  });

  test('workflow.control execute enforces x.reply-to-comment run_id binding before dispatch', async () => {
    const h = home();
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'workflow.control',
      action: 'sync_first_party',
      request_id: 'sync-x-reply-guard',
      arguments: {},
    });
    const repo = {
      repoId: 'repo_x_guard',
      displayName: 'demo',
      localRoot: h,
      canonicalRoot: h,
      activeCheckoutId: 'chk_x_guard',
      defaultBranch: 'main',
      repositoryType: 'git',
    };
    const context = {
      controllerHome: h,
      sessionId: 'test',
      principalId: 'test',
      controllerInstanceId: 'test',
      repositories: [repo],
      repositoryAccess: {
        resolve: () => repo,
        list: () => [repo],
      },
    } as never;
    const wrongRunId = content(
      await callCoreCapabilityAdapter(context, 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'execute',
        repo_id: repo.repoId,
        request_id: 'exec-x-reply-wrong-run-id',
        arguments: {
          workflow_id: 'x.reply-to-comment',
          run_id: 'arbitrary-run-id',
          origin_kind: 'user',
          inputs: {
            account: 'demo_user',
            comment_url: 'https://x.com/other_user/status/2097000000000000001',
          },
        },
      }),
    );
    expect(JSON.stringify(wrongRunId)).toContain('X_REPLY_WORKFLOW_RUN_ID_MUST_BIND_COMMENT');
  });

  test('reconcileRegisteredWorkflowFeature reconciles in-flight capability step without reconcileWithCapabilityId using originalRequestId', async () => {
    const h = home();
    const installed = install(h);
    const repo = {
      repoId: 'repo_rec_1',
      sourceId: 'source_rec_1',
      displayName: 'demo',
      enabled: true,
      localRoot: h,
      canonicalRoot: h,
      checkoutId: 'chk_rec_1',
      activeCheckoutId: 'chk_rec_1',
      defaultBranch: 'main',
      repositoryType: 'git' as const,
      lastSeenAt: new Date().toISOString(),
    };
    const scopeId = `repository:${repo.repoId}:checkout:${repo.activeCheckoutId}:workflow:cap.demo`;
    const runId = 'run-inflight-idempotent';
    const inputs = { message: 'hello' };
    const originalRequestId = `workflow-${createHash('sha256')
      .update(`${scopeId}\0${runId}\0notify\0${installed.value.contentDigest}`)
      .digest('hex')
      .slice(0, 32)}`;

    writeWorkflowRunCheckpoint({
      controllerHome: h,
      inputs,
      execution: {
        repositoryId: repo.repoId,
        checkoutId: repo.activeCheckoutId,
        registryScope: { kind: 'controller' },
        contentLocation: installed.value.contentLocation,
        bindings: installed.value.bindings,
        capabilityGrantRefs: [],
      },
      checkpoint: {
        schemaVersion: 1,
        binding: { scopeId, runId },
        workflowId: installed.value.workflowId,
        version: installed.value.version,
        contentDigest: installed.value.contentDigest,
        status: 'running',
        nextStepIndex: 0,
        inFlightStepId: 'notify',
        outputs: {},
        receipts: [],
      },
    });

    const pluginResultEnvelope = {
      schemaVersion: 1,
      plugin: {
        pluginId: 'test',
        provider: 'test',
        revision: 1,
        lifecycle: { state: 'enabled' },
        health: { state: 'ready' },
      },
      action: { actionId: 'send', confirmation: 'none', risk: 'readonly', requestId: originalRequestId },
      result: { delivered: true },
    };
    const createdAt = new Date().toISOString();
    publishPluginRecordOnce(pluginActionRequestPath(h, originalRequestId), {
      schemaVersion: 1,
      requestId: originalRequestId,
      receiptId: 'PLG-ORIG-1',
      scopeKey: repo.repoId,
      repoId: repo.repoId,
      pluginId: 'test',
      actionId: 'send',
      semanticKey: 'sem-orig-1',
      createdAt,
    });
    publishPluginRecordOnce(pluginActionReceiptPath(h, repo.repoId, 'PLG-ORIG-1'), {
      schemaVersion: 1,
      receiptId: 'PLG-ORIG-1',
      requestId: originalRequestId,
      scopeKey: repo.repoId,
      repoId: repo.repoId,
      pluginId: 'test',
      actionId: 'send',
      semanticKey: 'sem-orig-1',
      status: 'succeeded',
      origin: { surface: 'system', actor: 'workflow-runtime', correlationId: runId },
      createdAt,
      result: pluginResultEnvelope,
    });

    const settled = await reconcileRegisteredWorkflowFeature({
      controllerHome: h,
      repository: repo as never,
      executionIdentity: {
        repositoryId: repo.repoId,
        checkoutId: repo.activeCheckoutId,
        canonicalRoot: h,
        worktreePath: h,
      } as never,
      scopeId,
      runId,
      registryScope: { kind: 'controller' },
      workflowId: installed.value.workflowId,
      inputs,
      reconciliationRequestId: 'reconcile-synthetic-should-not-leak',
    });
    expect(settled.schemaVersion).toBe(1);
    expect(settled.status).toBe('running');
    if (settled.schemaVersion === 1) {
      expect(settled.nextStepIndex).toBe(1);
      expect(settled.execution?.repositoryId).toBe(repo.repoId);
      expect(settled.receipts[0]).toMatchObject({ stepId: 'notify', outcome: 'succeeded', receiptRef: 'PLG-ORIG-1' });
    }
    const persisted = readWorkflowRun(h, scopeId, runId);
    expect(persisted?.value.execution?.repositoryId).toBe(repo.repoId);
  });
});
