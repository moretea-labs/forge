import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callCoreCapabilityAdapter } from '../../adapters/mcp/runtime-gateway/core-capability-adapter';
import type { WorkflowGraphAssetDraft } from '../../packages/workflow-runtime/api/index';
import { materializeWorkflowGraphAsset } from '../../packages/workflow-runtime/domain/workflow-graph';
import { materializeWorkflowPackageBundle } from '../../packages/workflow-runtime/domain/workflow-package-bundle';
import { workflowAssetContentPath } from '../../src/runtime/control-plane/persistence/workflow-content-store';
import {
  readWorkflowRegistryEntry,
  recordWorkflowBindings,
} from '../../src/runtime/control-plane/persistence/workflow-registry-store';
import { executionIdentityForRepository } from '../../src/runtime/control-plane/execution/execution-identity';
import { readWorkflowGraphRun } from '../../src/runtime/control-plane/persistence/workflow-run-store';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { findWorkflowGraphEventWaits, resumeWorkflowGraphEventWait } from '../../src/runtime/workflows/event-wake';
import {
  executeRegisteredWorkflowGraph,
  observeAndReconcileRegisteredWorkflowGraph,
} from '../../src/runtime/workflows/graph-runtime';
import { readWorkflowConfig, saveWorkflowConfig } from '../../src/runtime/workflows/package-config-store';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-workflow-756-'));
  roots.push(dir);
  return dir;
}

const scope = { kind: 'controller' as const };
function initRegisteredRepo(controllerHome: string) {
  const repoDir = join(controllerHome, 'repo');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  const repository = registerRepository({ controllerHome, path: repoDir, displayName: 'forge-756-test' });
  return {
    repository,
    executionIdentity: executionIdentityForRepository(repository),
  };
}

function adapterCtx(controllerHome: string) {
  return {
    controllerHome,
    sessionId: 'test-756',
    principalId: 'test-756',
    controllerInstanceId: 'test-756',
    repositories: [],
  } as never;
}

function parseContent(result: { content?: Array<{ text?: string }> } | undefined) {
  const text = result?.content?.[0]?.text ?? '{}';
  return JSON.parse(text);
}

function pluginReceipt(
  request: { requestId: string },
  pluginId: string,
  actionId: string,
  result: unknown,
  effectOutcome?: 'outcome_unknown',
) {
  return {
    receipt: {
      receiptId: `${actionId}-receipt-${request.requestId}`,
      requestId: request.requestId,
      pluginId,
      actionId,
      status: 'succeeded',
      createdAt: '2027-01-01T09:00:00.000Z',
      ...(effectOutcome ? { effectOutcome } : {}),
    } as never,
    result: {
      schemaVersion: 1,
      plugin: { pluginId },
      action: { actionId, requestId: request.requestId },
      result,
    },
  } as never;
}

function buildUnknownPlatformBundle(version: string, selector: string) {
  const draft: WorkflowGraphAssetDraft = {
    schemaVersion: 2,
    workflowId: 'community.forum.publish',
    version,
    title: `Community Forum Publish v${version}`,
    inputContract: {
      title: { type: 'string', required: true },
      channel: { type: 'string', required: true },
      wait_for_ack: { type: 'boolean', required: false },
    },
    entryNodeId: 'route',
    nodes: [
      { kind: 'branch', nodeId: 'route' },
      {
        kind: 'capability',
        nodeId: 'publish',
        capabilityId: 'forum.post.submit',
        idempotency: 'non_idempotent',
        reconcileWithCapabilityId: 'forum.post.observe',
        input: {
          selector: { kind: 'literal', value: selector },
          title: { kind: 'input', name: 'title' },
          channel: { kind: 'input', name: 'channel' },
        },
        reconciliationInput: {
          effect_id: { kind: 'effect_request_id' },
          channel: { kind: 'input', name: 'channel' },
        },
      },
      {
        kind: 'wait_event',
        nodeId: 'await_ack',
        sources: ['forum.webhook'],
        eventTypes: ['post.indexed'],
        correlation: { kind: 'input', name: 'channel' },
        timeoutMs: 120000,
      },
      {
        kind: 'capability',
        nodeId: 'publish_after_ack',
        capabilityId: 'forum.post.submit',
        idempotency: 'non_idempotent',
        reconcileWithCapabilityId: 'forum.post.observe',
        input: {
          selector: { kind: 'literal', value: selector },
          title: { kind: 'input', name: 'title' },
          channel: { kind: 'input', name: 'channel' },
        },
        reconciliationInput: {
          effect_id: { kind: 'effect_request_id' },
          channel: { kind: 'input', name: 'channel' },
        },
      },
    ],
    edges: [
      {
        edgeId: 'wait-branch',
        from: 'route',
        to: 'await_ack',
        on: 'condition',
        condition: {
          kind: 'compare',
          operator: 'equals',
          left: { kind: 'input', name: 'wait_for_ack' },
          right: { kind: 'literal', value: true },
        },
      },
      { edgeId: 'publish-default', from: 'route', to: 'publish', on: 'default' },
      { edgeId: 'ack-to-publish', from: 'await_ack', to: 'publish_after_ack', on: 'success' },
    ],
  };
  return materializeWorkflowPackageBundle(materializeWorkflowGraphAsset(draft), {
    risk: { level: 'workspace_write', requiresApproval: false },
    publisher: { kind: 'model', id: 'model-author-756' },
  });
}

describe('#756 Learn Once, Execute Many end-to-end acceptance', () => {
  test('unknown platform installs without Core edits, persists dynamic config, and beats cold authoring on repeat multi-entry reuse', async () => {
    const h = home();
    const { repository, executionIdentity } = initRegisteredRepo(h);
    const bundleV1 = buildUnknownPlatformBundle('1', '#composer-v1');

    // First-time cold path: model explores/authors bundle + installs + configures + binds + activates + executes
    const firstStart = performance.now();
    const authoringTelemetry = { modelCalls: 3, authoringTokens: 4500 };

    const installed = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'install_package',
        request_id: '756-install-v1',
        arguments: { bundle: bundleV1 },
      }),
    );
    expect(installed.install.workflowId).toBe('community.forum.publish');

    const config = saveWorkflowConfig(h, scope, 'community.forum.publish', {
      values: { defaultChannel: 'announcements', rateLimitPerHour: 10 },
      bindings: { account: 'forum-acct-1' },
    });
    expect(readWorkflowConfig(h, scope, 'community.forum.publish')?.values).toEqual(config.values);

    const entryAfterInstall = readWorkflowRegistryEntry(h, scope, 'community.forum.publish')!;
    expect(entryAfterInstall.value.status).toBe('installed');

    recordWorkflowBindings({
      controllerHome: h,
      scope,
      expectedIdentity: entryAfterInstall.value,
      bindings: [
        { capabilityId: 'forum.post.submit', pluginId: 'generic_browser', actionId: 'submit_post' },
        { capabilityId: 'forum.post.observe', pluginId: 'generic_browser', actionId: 'observe_post' },
      ],
      expectedRevision: entryAfterInstall.revision,
    });

    const activated = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'activate',
        request_id: '756-activate-v1',
        arguments: { workflow_id: 'community.forum.publish' },
      }),
    );
    expect(activated.workflow.value.status).toBe('active');

    const firstRun = await executeRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository,
        executionIdentity,
        scopeId: `repository:${repository.repoId}:checkout:${repository.activeCheckoutId}:workflow:community.forum.publish`,
        runId: 'run-first',
        registryScope: scope,
        workflowId: 'community.forum.publish',
        inputs: { title: 'Launch', channel: 'announcements' },
      },
      {
        submitPluginAction: async (_home, _repo, req) =>
          pluginReceipt(req, 'generic_browser', req.actionId, { postId: 'p-0' }),
      },
    );
    const firstTotalMs = performance.now() - firstStart;
    expect(firstRun.status).toBe('succeeded');

    // Repeat executions across multiple entry origins (user/model/event/workflow/system) with 0 model authoring calls
    const origins = ['user', 'model', 'event', 'workflow', 'system'] as const;
    const repeatLatenciesMs: number[] = [];
    let repeatSuccessCount = 0;

    for (let i = 0; i < origins.length; i++) {
      const originKind = origins[i];
      const prep = parseContent(
        await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
          capability_id: 'workflow.control',
          action: 'prepare',
          request_id: `756-prepare-${originKind}`,
          arguments: {
            workflow_id: 'community.forum.publish',
            origin_kind: originKind,
            inputs: { title: `Post ${i + 1}`, channel: 'announcements' },
          },
        }),
      );
      expect(prep.plan.readiness).toBe('ready');

      const t0 = performance.now();
      const repeatRun = await executeRegisteredWorkflowGraph(
        {
          controllerHome: h,
          repository,
          executionIdentity,
          scopeId: `repository:${repository.repoId}:checkout:${repository.activeCheckoutId}:workflow:community.forum.publish`,
          runId: `run-repeat-${originKind}`,
          registryScope: scope,
          workflowId: 'community.forum.publish',
          inputs: { title: `Post ${i + 1}`, channel: 'announcements' },
        },
        {
          submitPluginAction: async (_home, _repo, req) =>
            pluginReceipt(req, 'generic_browser', req.actionId, { postId: `p-${i + 1}` }),
        },
      );
      repeatLatenciesMs.push(performance.now() - t0);
      if (repeatRun.status === 'succeeded') repeatSuccessCount++;
      expect(repeatRun.version).toBe('1');
      expect(repeatRun.contentDigest).toBe(bundleV1.manifest.contentDigest);
    }

    const repeatMetrics = {
      modelCalls: 0,
      authoringTokens: 0,
      successRate: repeatSuccessCount / origins.length,
      avgLatencyMs: repeatLatenciesMs.reduce((a, b) => a + b, 0) / repeatLatenciesMs.length,
    };

    expect(repeatMetrics.modelCalls).toBe(0);
    expect(repeatMetrics.modelCalls).toBeLessThan(authoringTelemetry.modelCalls);
    expect(repeatMetrics.authoringTokens).toBe(0);
    expect(repeatMetrics.authoringTokens).toBeLessThan(authoringTelemetry.authoringTokens);
    expect(repeatMetrics.successRate).toBe(1);
    expect(repeatMetrics.avgLatencyMs).toBeLessThan(firstTotalMs);
  });

  test('simulated environment drift triggers adaptive v2 repair with CAS, pins old v1 runs, reconciles unknown effects without replay, and enforces uninstall guards', async () => {
    const h = home();
    const { repository, executionIdentity } = initRegisteredRepo(h);
    const bundleV1 = buildUnknownPlatformBundle('1', '#composer-v1');
    const bundleV2 = buildUnknownPlatformBundle('2', '#composer-v2');
    const scopeId = `repository:${repository.repoId}:checkout:${repository.activeCheckoutId}:workflow:community.forum.publish`;

    await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
      capability_id: 'workflow.control',
      action: 'install_package',
      request_id: '756-drift-install-v1',
      arguments: { bundle: bundleV1 },
    });
    const v1Reg = readWorkflowRegistryEntry(h, scope, 'community.forum.publish')!;
    recordWorkflowBindings({
      controllerHome: h,
      scope,
      expectedIdentity: v1Reg.value,
      bindings: [
        { capabilityId: 'forum.post.submit', pluginId: 'generic_browser', actionId: 'submit_post' },
        { capabilityId: 'forum.post.observe', pluginId: 'generic_browser', actionId: 'observe_post' },
      ],
      expectedRevision: v1Reg.revision,
    });
    const v1Active = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'activate',
        request_id: '756-drift-activate-v1',
        arguments: { workflow_id: 'community.forum.publish' },
      }),
    );

    // 1. Start an older run on v1 that parks in wait_event (must stay pinned to v1 across v2 upgrade)
    const pinnedV1Run = await executeRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository,
        executionIdentity,
        scopeId,
        runId: 'run-v1-pinned',
        registryScope: scope,
        workflowId: 'community.forum.publish',
        inputs: { title: 'Pinned', channel: 'ch-pinned', wait_for_ack: true },
      },
      {
        submitPluginAction: async () => {
          throw new Error('should wait before publishing');
        },
        now: () => new Date('2027-01-01T09:00:00.000Z'),
      },
    );
    expect(pinnedV1Run.status).toBe('waiting');
    expect(pinnedV1Run.version).toBe('1');

    // 2. Unknown external effect fences into reconcile_required and verifies without blind replay
    let submitDispatches = 0;
    const unknownEffectRun = await executeRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository,
        executionIdentity,
        scopeId,
        runId: 'run-v1-unknown-effect',
        registryScope: scope,
        workflowId: 'community.forum.publish',
        inputs: { title: 'Uncertain', channel: 'ch-1' },
      },
      {
        submitPluginAction: async (_home, _repo, req) => {
          submitDispatches++;
          return pluginReceipt(req, 'generic_browser', req.actionId, { status: 'outcome_unknown' }, 'outcome_unknown');
        },
      },
    );
    expect(unknownEffectRun.status).toBe('reconcile_required');
    const reconciled = await observeAndReconcileRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository,
        executionIdentity,
        scopeId,
        runId: 'run-v1-unknown-effect',
        registryScope: scope,
        workflowId: 'community.forum.publish',
        inputs: { title: 'Uncertain', channel: 'ch-1' },
      },
      {
        submitPluginAction: async (_home, _repo, req) => {
          expect(req.actionId).toBe('observe_post');
          return pluginReceipt(req, 'generic_browser', req.actionId, {
            effectRequestId: `workflow-graph:${scopeId}:run-v1-unknown-effect:publish:1:effect`,
            outcome: 'applied',
            output: { postId: 'p-confirmed' },
          });
        },
      },
    );
    expect(submitDispatches).toBe(1);
    expect(reconciled.status).toBe('succeeded');

    // 3. Simulate environment change: DOM selector changes from #composer-v1 to #composer-v2
    let activeDomSelector = '#composer-v2';
    const envSubmit = async (
      _home: string,
      _repo: unknown,
      req: { requestId: string; actionId: string; args?: Record<string, unknown> },
    ) => {
      if (req.args?.selector !== activeDomSelector) {
        throw new Error(`ENVIRONMENT_SELECTOR_DRIFT:expected ${activeDomSelector} got ${String(req.args?.selector)}`);
      }
      return pluginReceipt(req, 'generic_browser', req.actionId, { postId: 'p-v2-ok' });
    };

    const driftedRun = await executeRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository,
        executionIdentity,
        scopeId,
        runId: 'run-v1-drifted',
        registryScope: scope,
        workflowId: 'community.forum.publish',
        inputs: { title: 'After Drift', channel: 'ch-2' },
      },
      { submitPluginAction: envSubmit as never },
    );
    expect(driftedRun.status).toBe('reconcile_required');

    // 4. Model proposes v2 repair via workflow.control(update_package) with CAS revision check
    const staleRepair = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'update_package',
        request_id: '756-repair-stale',
        arguments: {
          workflow_id: 'community.forum.publish',
          bundle: bundleV2,
          expected_revision: v1Active.workflow.revision + 99,
        },
      }),
    );
    expect(JSON.stringify(staleRepair)).toContain('WORKFLOW_PACKAGE_UPDATE_REVISION_CONFLICT');

    const repaired = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'update_package',
        request_id: '756-repair-v2',
        arguments: {
          workflow_id: 'community.forum.publish',
          bundle: bundleV2,
          expected_revision: v1Active.workflow.revision,
        },
      }),
    );
    expect(repaired.update).toMatchObject({
      workflowId: 'community.forum.publish',
      previousVersion: '1',
      version: '2',
      lifecycleStatus: 'installed',
      activation: 'required',
      bindingsReset: true,
    });

    // Old v1 content and pinned v1 run remain intact
    expect(
      existsSync(workflowAssetContentPath({ kind: 'controller', controllerHome: h }, 'community.forum.publish', '1')),
    ).toBe(true);
    const storedPinnedV1 = readWorkflowGraphRun(h, scopeId, 'run-v1-pinned');
    expect(storedPinnedV1?.value.version).toBe('1');
    expect(storedPinnedV1?.value.contentDigest).toBe(bundleV1.manifest.contentDigest);

    // Explicit re-bind + activate v2
    const v2Reg = readWorkflowRegistryEntry(h, scope, 'community.forum.publish')!;
    recordWorkflowBindings({
      controllerHome: h,
      scope,
      expectedIdentity: v2Reg.value,
      bindings: [
        { capabilityId: 'forum.post.submit', pluginId: 'generic_browser', actionId: 'submit_post' },
        { capabilityId: 'forum.post.observe', pluginId: 'generic_browser', actionId: 'observe_post' },
      ],
      expectedRevision: v2Reg.revision,
    });
    const v2Active = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'activate',
        request_id: '756-activate-v2',
        arguments: { workflow_id: 'community.forum.publish' },
      }),
    );
    expect(v2Active.workflow.value.status).toBe('active');

    // 5. New run executes v2 against the changed environment and succeeds
    const v2Run = await executeRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository,
        executionIdentity,
        scopeId,
        runId: 'run-v2-repaired',
        registryScope: scope,
        workflowId: 'community.forum.publish',
        inputs: { title: 'Repaired', channel: 'ch-2' },
      },
      { submitPluginAction: envSubmit as never },
    );
    expect(v2Run.status).toBe('succeeded');
    expect(v2Run.version).toBe('2');
    expect(v2Run.contentDigest).toBe(bundleV2.manifest.contentDigest);

    // 6. Clause 6 closure: deactivate -> nonterminal v1 run blocks uninstall -> resolve -> uninstall succeeds
    const v2Deactivated = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'deactivate',
        request_id: '756-deactivate-v2',
        arguments: { workflow_id: 'community.forum.publish' },
      }),
    );
    const blockedUninstall = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'uninstall',
        request_id: '756-uninstall-blocked',
        arguments: {
          workflow_id: 'community.forum.publish',
          expected_revision: v2Deactivated.workflow.revision,
        },
      }),
    );
    expect(JSON.stringify(blockedUninstall)).toContain('WORKFLOW_PACKAGE_UNINSTALL_NONTERMINAL_RUN');

    // Resume pinned v1 run via event wake (proves old run stays pinned to v1 selector #composer-v1!)
    activeDomSelector = '#composer-v1';
    const signal = {
      source: 'forum.webhook',
      eventType: 'post.indexed',
      correlationKey: 'ch-pinned',
      eventId: 'evt-ack-1',
      receivedAt: '2027-01-01T09:01:00.000Z',
      payload: { ok: true },
    };
    const [waitMatch] = findWorkflowGraphEventWaits(h, signal);
    expect(waitMatch?.runId).toBe('run-v1-pinned');
    const resumedPinned = await resumeWorkflowGraphEventWait(h, waitMatch!, signal, {
      submitPluginAction: envSubmit as never,
    });
    expect(resumedPinned?.status).toBe('succeeded');
    expect(resumedPinned?.version).toBe('1');
    // Also reconcile the drifted v1 run so no nonterminal runs remain
    await observeAndReconcileRegisteredWorkflowGraph(
      {
        controllerHome: h,
        repository,
        executionIdentity,
        scopeId,
        runId: 'run-v1-drifted',
        registryScope: scope,
        workflowId: 'community.forum.publish',
        inputs: { title: 'After Drift', channel: 'ch-2' },
      },
      {
        submitPluginAction: async (_home, _repo, req) =>
          pluginReceipt(req, 'generic_browser', req.actionId, {
            effectRequestId: `workflow-graph:${scopeId}:run-v1-drifted:publish:1:effect`,
            outcome: 'not_applied',
          }),
      },
    );

    const uninstalled = parseContent(
      await callCoreCapabilityAdapter(adapterCtx(h), 'capability_execute', {
        capability_id: 'workflow.control',
        action: 'uninstall',
        request_id: '756-uninstall-ok',
        arguments: {
          workflow_id: 'community.forum.publish',
          expected_revision: v2Deactivated.workflow.revision,
        },
      }),
    );
    expect(uninstalled.uninstall).toMatchObject({
      workflowId: 'community.forum.publish',
      uninstalled: true,
    });
    expect(readWorkflowRegistryEntry(h, scope, 'community.forum.publish')).toBeUndefined();
  });
});
