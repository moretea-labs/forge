import { withControllerLockAsync } from '../../effects/controller-locks';
import type { WorkflowJsonValue } from '../../../packages/workflow-runtime/api/index';
import {
  executeWorkflowGraph,
  resolveWorkflowGraphWait,
  wakeWorkflowGraphRetry,
  reconcileWorkflowGraphNodeEffect,
  reconcileWorkflowGraphCompensationEffect,
  resolveWorkflowGraphBinding,
  type WorkflowGraphCheckpoint,
  type WorkflowGraphEffectPlan,
  type WorkflowGraphCompensationPlan,
  type WorkflowGraphReconciliationBinding,
  type WorkflowGraphWaitPlan,
} from '../../../packages/workflow-runtime/api/index';
import { readAuthorizationRequest, requestExplicitAuthorization } from '../control-plane/governance/authorization';
import { readWorkflowExecutableContentFile } from '../control-plane/persistence/workflow-content-store';
import {
  readWorkflowRegistryEntry,
  type WorkflowRegistryEntry,
  type WorkflowRegistryScope,
} from '../control-plane/persistence/workflow-registry-store';
import {
  readWorkflowGraphRun,
  workflowInputDigest,
  writeWorkflowGraphRunCheckpoint,
  type WorkflowRunExecutionSnapshot,
} from '../control-plane/persistence/workflow-run-store';
import {
  executeWorkflowCapabilityEffect,
  executeWorkflowScriptEffect,
  type WorkflowEffectRuntimeDependencies,
} from './effect-runtime';
import {
  assertWorkflowExecutionScope,
  executeRegisteredWorkflow,
  type ExecuteRegisteredWorkflowInput,
} from './runtime';
import { prepareWorkflowInvocationIntent } from './catalog';
import { validateWorkflowInvocationIntent } from '../../../packages/workflow-runtime/domain/workflow-invocation';

export interface WorkflowGraphRuntimeChildResult {
  workflowId: string;
  status: string;
  [key: string]: unknown;
}

export interface WorkflowGraphRuntimeDependencies extends WorkflowEffectRuntimeDependencies {
  executeChild?: (
    input: ExecuteRegisteredWorkflowInput & { origin?: { kind: 'workflow'; id: string } },
  ) => Promise<WorkflowGraphRuntimeChildResult>;
  now?: () => Date;
}

function childRunId(
  parentRunId: string,
  nodeId: string,
  attempt: number,
  phase: 'forward' | 'compensation' = 'forward',
): string {
  return `${parentRunId}:${phase === 'forward' ? 'child' : 'compensation'}:${nodeId}:${attempt}`;
}

function childOutput(result: WorkflowGraphRuntimeChildResult): Record<string, unknown> {
  return structuredClone(result) as Record<string, unknown>;
}

function sameRegistryScope(left: WorkflowRegistryScope, right: WorkflowRegistryScope): boolean {
  return (
    left.kind === right.kind &&
    (left.kind === 'controller' || left.projectId === (right as { kind: 'project'; projectId: string }).projectId)
  );
}

function graphExecutionSnapshot(
  input: ExecuteRegisteredWorkflowInput,
  registry: WorkflowRegistryEntry,
): WorkflowRunExecutionSnapshot {
  return {
    repositoryId: input.repository.repoId,
    checkoutId: input.repository.activeCheckoutId,
    registryScope: structuredClone(input.registryScope),
    contentLocation: structuredClone(registry.contentLocation),
    bindings: structuredClone(registry.bindings),
    capabilityGrantRefs: [...registry.capabilityGrantRefs],
    ...(input.approvalContext ? { approvalContext: structuredClone(input.approvalContext) } : {}),
  };
}

function assertGraphExecutionSnapshot(
  input: ExecuteRegisteredWorkflowInput,
  snapshot: WorkflowRunExecutionSnapshot,
): void {
  if (
    snapshot.repositoryId !== input.repository.repoId ||
    snapshot.checkoutId !== input.executionIdentity.checkoutId ||
    !sameRegistryScope(snapshot.registryScope, input.registryScope)
  ) {
    throw new Error('WORKFLOW_RUN_EXECUTION_SNAPSHOT_IDENTITY_MISMATCH');
  }
}

function readPinnedGraphAsset(
  snapshot: WorkflowRunExecutionSnapshot,
  identity: { workflowId: string; version: string; contentDigest: string },
): Extract<ReturnType<typeof readWorkflowExecutableContentFile>, { schemaVersion: 2 }> {
  let asset: ReturnType<typeof readWorkflowExecutableContentFile>;
  try {
    asset = readWorkflowExecutableContentFile(snapshot.contentLocation.path);
  } catch {
    throw new Error('WORKFLOW_RUN_EXECUTION_SNAPSHOT_CONTENT_UNAVAILABLE');
  }
  if (asset.schemaVersion !== 2) throw new Error('WORKFLOW_GRAPH_CONTENT_REQUIRED');
  if (
    asset.workflowId !== identity.workflowId ||
    asset.version !== identity.version ||
    asset.contentDigest !== identity.contentDigest
  ) {
    throw new Error('WORKFLOW_RUN_EXECUTION_SNAPSHOT_CONTENT_IDENTITY_MISMATCH');
  }
  return asset;
}

function withDefaultChildRuntime(dependencies: WorkflowGraphRuntimeDependencies): WorkflowGraphRuntimeDependencies {
  if (dependencies.executeChild) return dependencies;
  const { executeChild: _ignored, ...graphDependencies } = dependencies;
  return {
    ...dependencies,
    executeChild: async (child) => {
      const intent = validateWorkflowInvocationIntent({
        schemaVersion: 1,
        workflowId: child.workflowId,
        registryScope: child.registryScope,
        origin: child.origin ?? { kind: 'system', id: 'workflow-graph-runtime' },
        inputs: child.inputs ?? {},
        binding: { scopeId: child.scopeId, runId: child.runId },
      });
      const plan = prepareWorkflowInvocationIntent(child.controllerHome, intent);
      if (plan.readiness !== 'ready') {
        throw new Error(`WORKFLOW_INVOCATION_BLOCKED:${plan.blockers.join('|')}`);
      }
      const runtimeInput: ExecuteRegisteredWorkflowInput = {
        controllerHome: child.controllerHome,
        repository: child.repository,
        executionIdentity: child.executionIdentity,
        scopeId: intent.binding.scopeId,
        runId: intent.binding.runId,
        registryScope: intent.registryScope,
        workflowId: intent.workflowId,
        inputs: intent.inputs,
        ...(child.requirementId ? { requirementId: child.requirementId } : {}),
        ...(child.timeoutMs === undefined ? {} : { timeoutMs: child.timeoutMs }),
        ...(child.approvalContext ? { approvalContext: child.approvalContext } : {}),
      };
      if (plan.workflow.engine === 'graph_v2') {
        return (await executeRegisteredWorkflowGraph(runtimeInput, graphDependencies)) as never;
      }
      return (await executeRegisteredWorkflow(runtimeInput)) as never;
    },
  };
}

export async function executeRegisteredWorkflowGraph(
  input: ExecuteRegisteredWorkflowInput,
  dependencies: WorkflowGraphRuntimeDependencies = {},
): Promise<WorkflowGraphCheckpoint> {
  assertWorkflowExecutionScope(input);
  const resolvedDependencies = withDefaultChildRuntime(dependencies);
  return withControllerLockAsync(
    input.controllerHome,
    { scope: 'task', repoId: input.repository.repoId, taskId: `workflow:${input.scopeId}` },
    `workflow-graph:${input.runId}`,
    async () => {
      const existing = readWorkflowGraphRun(input.controllerHome, input.scopeId, input.runId);
      let execution: WorkflowRunExecutionSnapshot;
      let asset: Extract<ReturnType<typeof readWorkflowExecutableContentFile>, { schemaVersion: 2 }>;
      if (existing) {
        execution = existing.value.execution;
        assertGraphExecutionSnapshot(input, execution);
        asset = readPinnedGraphAsset(execution, existing.value);
      } else {
        const registry = readWorkflowRegistryEntry(input.controllerHome, input.registryScope, input.workflowId);
        if (!registry) throw new Error(`WORKFLOW_REGISTRY_ENTRY_REQUIRED: ${input.workflowId}`);
        if (registry.value.status !== 'active')
          throw new Error(`WORKFLOW_REGISTRY_ENTRY_NOT_ACTIVE: ${input.workflowId}`);
        if ((registry.value.engine ?? 'sequence_v1') !== 'graph_v2') throw new Error('WORKFLOW_GRAPH_ENGINE_REQUIRED');
        const candidate = readWorkflowExecutableContentFile(registry.value.contentLocation.path);
        if (candidate.schemaVersion !== 2) throw new Error('WORKFLOW_GRAPH_CONTENT_REQUIRED');
        if (
          candidate.workflowId !== registry.value.workflowId ||
          candidate.version !== registry.value.version ||
          candidate.contentDigest !== registry.value.contentDigest
        ) {
          throw new Error('WORKFLOW_REGISTRY_CONTENT_IDENTITY_MISMATCH:' + input.workflowId);
        }
        asset = candidate;
        execution = graphExecutionSnapshot(input, registry.value);
      }
      const effectiveInput: ExecuteRegisteredWorkflowInput = existing
        ? {
            ...input,
            approvalContext: execution.approvalContext ? structuredClone(execution.approvalContext) : undefined,
          }
        : input;
      const inputDigest = workflowInputDigest(input.inputs);
      if (existing) {
        if (
          existing.value.workflowId !== asset.workflowId ||
          existing.value.version !== asset.version ||
          existing.value.contentDigest !== asset.contentDigest ||
          existing.value.inputDigest !== inputDigest
        ) {
          throw new Error('WORKFLOW_RUN_IDENTITY_CONFLICT');
        }
        if (existing.value.status === 'succeeded') throw new Error('WORKFLOW_RUN_ALREADY_SUCCEEDED');
        if (existing.value.status === 'compensated') throw new Error('WORKFLOW_RUN_ALREADY_COMPENSATED');
        if (
          (existing.value.status === 'failed' && asset.failurePolicy?.mode !== 'compensate') ||
          existing.value.status === 'cancelled'
        )
          throw new Error('WORKFLOW_RUN_FAILED_RESTART_REQUIRES_NEW_RUN_ID');
        if (existing.value.status === 'reconcile_required') throw new Error('WORKFLOW_RUN_RECONCILIATION_REQUIRED');
      }
      let revision = existing?.revision;
      let resumedCheckpoint = existing
        ? {
            schemaVersion: 2 as const,
            binding: { scopeId: existing.value.scopeId, runId: existing.value.runId },
            workflowId: existing.value.workflowId,
            version: existing.value.version,
            contentDigest: existing.value.contentDigest,
            status: existing.value.status,
            nodes: structuredClone(existing.value.nodes),
            edges: structuredClone(existing.value.edges),
          }
        : undefined;
      if (resumedCheckpoint?.status === 'waiting') {
        let resolved = resolveApprovedWorkflowWaits(effectiveInput, asset, resumedCheckpoint);
        const now = dependencies.now?.() ?? new Date();
        for (const node of resolved.nodes) {
          if (
            node.status === 'waiting' &&
            node.wait?.kind === 'retry_backoff' &&
            Date.parse(node.wait.wakeAt) <= now.getTime()
          ) {
            resolved = wakeWorkflowGraphRetry(asset, resolved, node.nodeId, now);
          }
        }
        if (resolved !== resumedCheckpoint) {
          const stored = writeWorkflowGraphRunCheckpoint({
            controllerHome: input.controllerHome,
            checkpoint: resolved,
            inputs: input.inputs,
            execution,
            expectedRevision: revision ?? null,
            ...(dependencies.now ? { now: dependencies.now() } : {}),
          });
          revision = stored.revision;
          resumedCheckpoint = resolved;
        }
      }
      const context = {
        controllerHome: input.controllerHome,
        repository: input.repository,
        executionIdentity: input.executionIdentity,
        runId: input.runId,
        timeoutMs: input.timeoutMs,
        registry: execution,
      };
      return executeWorkflowGraph(
        {
          asset,
          binding: { scopeId: input.scopeId, runId: input.runId },
          inputs: input.inputs,
          checkpoint: resumedCheckpoint,
        },
        {
          now: dependencies.now,
          checkpoint: (checkpoint) => {
            const stored = writeWorkflowGraphRunCheckpoint({
              controllerHome: input.controllerHome,
              checkpoint,
              inputs: input.inputs,
              execution,
              expectedRevision: revision ?? null,
              ...(dependencies.now ? { now: dependencies.now() } : {}),
            });
            revision = stored.revision;
          },
          executeEffect: async ({ plan, requestId }) => {
            if (plan.kind === 'capability') {
              return executeWorkflowCapabilityEffect({
                context,
                capabilityId: plan.capabilityId,
                arguments: plan.input,
                requestId,
                idempotency: plan.idempotency,
                dependencies: resolvedDependencies,
              });
            }
            if (plan.kind === 'script') {
              const script = asset.scripts?.[plan.scriptRef];
              if (!script) throw new Error('WORKFLOW_GRAPH_SCRIPT_REF_MISSING:' + plan.scriptRef);
              return executeWorkflowScriptEffect({
                context,
                script,
                arguments: plan.input,
                requestId,
                dependencies: resolvedDependencies,
              });
            }
            return executeChildWorkflow(effectiveInput, plan, resolvedDependencies);
          },
          executeCompensation: async ({ plan, requestId }) =>
            executeGraphCompensation(effectiveInput, asset, plan, requestId, context, resolvedDependencies),
          registerWait: async ({ plan, requestId }) =>
            registerGraphWait(effectiveInput, asset, plan, requestId, dependencies.now?.() ?? new Date()),
        },
      );
    },
    undefined,
    0,
  );
}

const NONTERMINAL_CHILD_STATUSES = new Set(['waiting', 'running', 'compensating', 'reconcile_required']);

async function executeChildWorkflow(
  parent: ExecuteRegisteredWorkflowInput,
  plan: Extract<WorkflowGraphEffectPlan | WorkflowGraphCompensationPlan, { kind: 'workflow' }>,
  dependencies: WorkflowGraphRuntimeDependencies,
) {
  const executeChild = dependencies.executeChild;
  if (!executeChild) throw new Error('WORKFLOW_GRAPH_CHILD_RUNTIME_NOT_CONNECTED');
  const runId = childRunId(
    parent.runId,
    plan.nodeId,
    plan.nextAttempt,
    'phase' in plan && plan.phase === 'compensation' ? 'compensation' : 'forward',
  );
  const result = await executeChild({
    ...parent,
    scopeId: `repository:${parent.repository.repoId}:checkout:${parent.repository.activeCheckoutId}:workflow:${plan.workflowId}`,
    runId,
    workflowId: plan.workflowId,
    inputs: plan.input,
    origin: { kind: 'workflow', id: `${parent.workflowId}:${parent.runId}:${plan.nodeId}` },
  });
  if (result.status !== 'succeeded') {
    if (NONTERMINAL_CHILD_STATUSES.has(result.status)) {
      return {
        outcome: 'outcome_unknown' as const,
        receiptRef: runId,
        error: {
          code:
            result.status === 'reconcile_required'
              ? 'WORKFLOW_GRAPH_CHILD_RECONCILE_REQUIRED'
              : 'WORKFLOW_GRAPH_CHILD_NONTERMINAL',
          message: `Child Workflow ${plan.workflowId} is ${result.status}.`,
        },
      };
    }
    return {
      outcome: 'failed' as const,
      receiptRef: runId,
      error: {
        code: 'WORKFLOW_GRAPH_CHILD_NOT_SUCCEEDED',
        message: `Child Workflow ${plan.workflowId} ended with status ${result.status}.`,
      },
    };
  }
  return { outcome: 'succeeded' as const, receiptRef: runId, output: childOutput(result) };
}

async function executeGraphCompensation(
  parent: ExecuteRegisteredWorkflowInput,
  asset: Extract<ReturnType<typeof readWorkflowExecutableContentFile>, { schemaVersion: 2 }>,
  plan: WorkflowGraphCompensationPlan,
  requestId: string,
  context: Parameters<typeof executeWorkflowCapabilityEffect>[0]['context'],
  dependencies: WorkflowGraphRuntimeDependencies,
) {
  if (plan.kind === 'capability') {
    return executeWorkflowCapabilityEffect({
      context,
      capabilityId: plan.capabilityId,
      arguments: plan.input,
      requestId,
      idempotency: plan.idempotency,
      dependencies,
    });
  }
  if (plan.kind === 'script') {
    const script = asset.scripts?.[plan.scriptRef];
    if (!script) throw new Error('WORKFLOW_GRAPH_COMPENSATION_SCRIPT_REF_MISSING:' + plan.scriptRef);
    return executeWorkflowScriptEffect({ context, script, arguments: plan.input, requestId, dependencies });
  }
  return executeChildWorkflow(parent, plan, dependencies);
}

function approvalCommand(
  input: ExecuteRegisteredWorkflowInput,
  plan: Extract<WorkflowGraphWaitPlan, { kind: 'approval' }>,
): string[] {
  return ['workflow-approval', input.scopeId, input.runId, plan.nodeId, plan.approvalKey];
}

function resolveApprovedWorkflowWaits(
  input: ExecuteRegisteredWorkflowInput,
  asset: Extract<ReturnType<typeof readWorkflowExecutableContentFile>, { schemaVersion: 2 }>,
  checkpointInput: WorkflowGraphCheckpoint,
): WorkflowGraphCheckpoint {
  let checkpoint = checkpointInput;
  for (const state of checkpoint.nodes) {
    if (state.status !== 'waiting' || state.wait?.kind !== 'approval' || !state.wait.requestRef) continue;
    const definition = asset.nodes.find((node) => node.nodeId === state.nodeId);
    if (!definition || definition.kind !== 'approval') throw new Error('WORKFLOW_GRAPH_APPROVAL_NODE_MISMATCH');
    const request = readAuthorizationRequest(input.controllerHome, input.repository.repoId, state.wait.requestRef);
    if (request.status !== 'resolved') continue;
    const expectedCommand = ['workflow-approval', input.scopeId, input.runId, state.nodeId, definition.approvalKey];
    if (JSON.stringify(request.command) !== JSON.stringify(expectedCommand))
      throw new Error('WORKFLOW_GRAPH_APPROVAL_REQUEST_IDENTITY_MISMATCH');
    checkpoint = resolveWorkflowGraphWait(
      asset,
      checkpoint,
      state.nodeId,
      {
        approved: true,
        receiptRef: request.approvalRequestId,
        recordedAt: request.resolvedAt ?? request.createdAt,
      },
      input.inputs ?? {},
    );
  }
  return checkpoint;
}

function registerGraphWait(
  input: ExecuteRegisteredWorkflowInput,
  asset: Extract<ReturnType<typeof readWorkflowExecutableContentFile>, { schemaVersion: 2 }>,
  plan: WorkflowGraphWaitPlan,
  requestId: string,
  now: Date,
) {
  const node = asset.nodes.find((entry) => entry.nodeId === plan.nodeId);
  if (!node || node.timeoutMs === undefined) throw new Error('WORKFLOW_GRAPH_WAIT_TIMEOUT_REQUIRED:' + plan.nodeId);
  if (plan.kind === 'approval') {
    if (!input.approvalContext) throw new Error('WORKFLOW_GRAPH_APPROVAL_CONTEXT_REQUIRED');
    const request = requestExplicitAuthorization({
      controllerHome: input.controllerHome,
      repositoryId: input.repository.repoId,
      requestKey: requestId,
      sessionId: input.approvalContext.sessionId,
      principalId: input.approvalContext.principalId,
      permissionSnapshotVersion: input.approvalContext.permissionSnapshotVersion,
      risk: 'workspace_write',
      humanSummary: plan.prompt,
      consequences: [
        `Workflow approval gate: ${plan.approvalKey}`,
        `Workflow: ${input.workflowId}`,
        `Run: ${input.runId}`,
      ],
      command: approvalCommand(input, plan),
    });
    return {
      registeredAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + node.timeoutMs).toISOString(),
      requestRef: request.approvalRequestId,
    };
  }
  return {
    registeredAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + node.timeoutMs).toISOString(),
    correlationKey: plan.correlationKey,
  };
}

function graphEffectRequestId(
  scopeId: string,
  runId: string,
  nodeId: string,
  attempt: number,
  phase: 'effect' | 'compensation',
): string {
  return `workflow-graph:${scopeId}:${runId}:${nodeId}:${attempt}:${phase}`;
}

function graphReconciliationRequestId(
  scopeId: string,
  runId: string,
  nodeId: string,
  attempt: number,
  phase: 'effect' | 'compensation',
): string {
  return `workflow-graph-reconcile:${scopeId}:${runId}:${nodeId}:${attempt}:${phase}`;
}

function resolveGraphReconciliationArguments(
  mapping: Record<string, WorkflowGraphReconciliationBinding> | undefined,
  inputs: Record<string, WorkflowJsonValue>,
  checkpoint: WorkflowGraphCheckpoint,
  effectRequestId: string,
): Record<string, WorkflowJsonValue> {
  const effective = mapping ?? { effectRequestId: { kind: 'effect_request_id' as const } };
  return Object.fromEntries(
    Object.entries(effective).map(([key, binding]) => {
      if (binding.kind === 'effect_request_id') return [key, effectRequestId];
      const value = resolveWorkflowGraphBinding(binding, inputs, checkpoint);
      if (value === undefined) throw new Error(`WORKFLOW_GRAPH_RECONCILIATION_INPUT_UNRESOLVED:${key}`);
      return [key, structuredClone(value)];
    }),
  );
}

function parseGraphReconciliationObservation(
  expectedEffectRequestId: string,
  result: Awaited<ReturnType<typeof executeWorkflowCapabilityEffect>>,
): { outcome: 'applied' | 'not_applied'; receiptRef: string; output?: Record<string, unknown> } {
  if (result.outcome !== 'succeeded' || !result.receiptRef || !result.output)
    throw new Error('WORKFLOW_GRAPH_RECONCILIATION_OBSERVATION_FAILED');
  if (result.output.effectRequestId !== expectedEffectRequestId)
    throw new Error('WORKFLOW_GRAPH_RECONCILIATION_EFFECT_ID_MISMATCH');
  const outcome = result.output.outcome;
  if (outcome !== 'applied' && outcome !== 'not_applied')
    throw new Error('WORKFLOW_GRAPH_RECONCILIATION_OUTCOME_INVALID');
  const observedOutput = result.output.output;
  if (
    observedOutput !== undefined &&
    (!observedOutput || typeof observedOutput !== 'object' || Array.isArray(observedOutput))
  )
    throw new Error('WORKFLOW_GRAPH_RECONCILIATION_OUTPUT_INVALID');
  return {
    outcome,
    receiptRef: result.receiptRef,
    ...(observedOutput ? { output: observedOutput as Record<string, unknown> } : {}),
  };
}

export async function observeAndReconcileRegisteredWorkflowGraph(
  input: ExecuteRegisteredWorkflowInput & { reconciliationRequestId?: string },
  dependencies: WorkflowGraphRuntimeDependencies = {},
): Promise<WorkflowGraphCheckpoint> {
  assertWorkflowExecutionScope(input);
  const stored = readWorkflowGraphRun(input.controllerHome, input.scopeId, input.runId);
  if (!stored || stored.value.status !== 'reconcile_required') throw new Error('WORKFLOW_RUN_RECONCILIATION_REQUIRED');
  const execution = stored.value.execution;
  assertGraphExecutionSnapshot(input, execution);
  const asset = readPinnedGraphAsset(execution, stored.value);
  if (
    stored.value.workflowId !== asset.workflowId ||
    stored.value.version !== asset.version ||
    stored.value.contentDigest !== asset.contentDigest ||
    stored.value.inputDigest !== workflowInputDigest(input.inputs)
  )
    throw new Error('WORKFLOW_RUN_IDENTITY_CONFLICT');
  const storedValue = stored.value;
  const storedRevision = stored.revision;
  const checkpoint: WorkflowGraphCheckpoint = {
    schemaVersion: 2,
    binding: { scopeId: stored.value.scopeId, runId: stored.value.runId },
    workflowId: stored.value.workflowId,
    version: stored.value.version,
    contentDigest: stored.value.contentDigest,
    status: stored.value.status,
    nodes: structuredClone(stored.value.nodes),
    edges: structuredClone(stored.value.edges),
  };
  const targets: Array<{
    phase: 'effect' | 'compensation';
    state: WorkflowGraphCheckpoint['nodes'][number];
  }> = [];
  for (const state of checkpoint.nodes) {
    if (state.status === 'reconcile_required') targets.push({ phase: 'effect', state });
    if (state.compensation?.status === 'reconcile_required') targets.push({ phase: 'compensation', state });
  }
  if (targets.length !== 1) throw new Error('WORKFLOW_GRAPH_RECONCILIATION_TARGET_AMBIGUOUS');
  const target = targets[0]!;
  const definition = asset.nodes.find((node) => node.nodeId === target.state.nodeId);
  if (!definition) throw new Error('WORKFLOW_GRAPH_RECONCILIATION_NODE_NOT_FOUND');
  let capabilityId: string | undefined;
  let mapping: Record<string, WorkflowGraphReconciliationBinding> | undefined;
  let childWorkflowId: string | undefined;
  let attempt = target.state.attempts;
  if (target.phase === 'effect') {
    if (definition.kind === 'workflow') {
      childWorkflowId = definition.workflowId;
    } else {
      if (definition.kind !== 'capability' || !definition.reconcileWithCapabilityId)
        throw new Error('WORKFLOW_GRAPH_RECONCILIATION_CAPABILITY_REQUIRED');
      capabilityId = definition.reconcileWithCapabilityId;
      mapping = definition.reconciliationInput;
    }
  } else {
    const compensation =
      definition.kind === 'capability' || definition.kind === 'script' || definition.kind === 'workflow'
        ? definition.compensation
        : undefined;
    if (compensation?.kind === 'workflow' && target.state.compensation) {
      childWorkflowId = compensation.workflowId;
      attempt = target.state.compensation.attempts;
    } else {
      if (compensation?.kind !== 'capability' || !compensation.reconcileWithCapabilityId || !target.state.compensation)
        throw new Error('WORKFLOW_GRAPH_COMPENSATION_RECONCILIATION_CAPABILITY_REQUIRED');
      capabilityId = compensation.reconcileWithCapabilityId;
      mapping = compensation.reconciliationInput;
      attempt = target.state.compensation.attempts;
    }
  }
  const recordedAt = (dependencies.now?.() ?? new Date()).toISOString();
  let observation: ReturnType<typeof parseGraphReconciliationObservation>;
  if (childWorkflowId) {
    const childScopeId = `repository:${input.repository.repoId}:checkout:${input.repository.activeCheckoutId}:workflow:${childWorkflowId}`;
    const trackedChildRunId = childRunId(
      input.runId,
      target.state.nodeId,
      attempt,
      target.phase === 'compensation' ? 'compensation' : 'forward',
    );
    const childStored = readWorkflowGraphRun(input.controllerHome, childScopeId, trackedChildRunId);
    if (childStored && NONTERMINAL_CHILD_STATUSES.has(childStored.value.status)) {
      return checkpoint;
    }
    if (childStored?.value.status === 'succeeded') {
      observation = {
        outcome: 'applied',
        receiptRef: trackedChildRunId,
        output: {
          schemaVersion: 2,
          binding: { scopeId: childStored.value.scopeId, runId: childStored.value.runId },
          workflowId: childStored.value.workflowId,
          version: childStored.value.version,
          contentDigest: childStored.value.contentDigest,
          status: childStored.value.status,
          nodes: structuredClone(childStored.value.nodes),
          edges: structuredClone(childStored.value.edges),
        },
      };
    } else {
      observation = {
        outcome: 'not_applied',
        receiptRef: trackedChildRunId,
      };
    }
  } else {
    const effectRequestId = graphEffectRequestId(
      input.scopeId,
      input.runId,
      target.state.nodeId,
      attempt,
      target.phase,
    );
    const reconciliationRequestId =
      input.reconciliationRequestId ??
      graphReconciliationRequestId(input.scopeId, input.runId, target.state.nodeId, attempt, target.phase);
    const context = {
      controllerHome: input.controllerHome,
      repository: input.repository,
      executionIdentity: input.executionIdentity,
      runId: input.runId,
      timeoutMs: input.timeoutMs,
      registry: execution,
    };
    const observed = await executeWorkflowCapabilityEffect({
      context,
      capabilityId: capabilityId!,
      arguments: resolveGraphReconciliationArguments(mapping, storedValue.inputs, checkpoint, effectRequestId),
      requestId: reconciliationRequestId,
      idempotency: 'idempotent',
      dependencies,
    });
    observation = parseGraphReconciliationObservation(effectRequestId, observed);
  }
  const resolved =
    target.phase === 'effect'
      ? reconcileWorkflowGraphNodeEffect(
          asset,
          checkpoint,
          target.state.nodeId,
          { ...observation, recordedAt },
          storedValue.inputs,
        )
      : reconcileWorkflowGraphCompensationEffect(asset, checkpoint, target.state.nodeId, {
          ...observation,
          recordedAt,
        });
  writeWorkflowGraphRunCheckpoint({
    controllerHome: input.controllerHome,
    checkpoint: resolved,
    inputs: storedValue.inputs,
    execution: storedValue.execution,
    expectedRevision: storedRevision,
    now: dependencies.now?.() ?? new Date(recordedAt),
  });
  const resumeNowMs = (dependencies.now?.() ?? new Date(recordedAt)).getTime();
  const hasDueRetry =
    resolved.status === 'waiting' &&
    resolved.nodes.some(
      (node) =>
        node.status === 'waiting' && node.wait?.kind === 'retry_backoff' && Date.parse(node.wait.wakeAt) <= resumeNowMs,
    );
  if (
    resolved.status === 'running' ||
    hasDueRetry ||
    resolved.status === 'compensating' ||
    (resolved.status === 'failed' && asset.failurePolicy?.mode === 'compensate')
  ) {
    return executeRegisteredWorkflowGraph(
      { ...input, inputs: storedValue.inputs },
      withDefaultChildRuntime(dependencies),
    );
  }
  return resolved;
}
