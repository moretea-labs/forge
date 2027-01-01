import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { WorkflowJsonValue } from '../../../packages/workflow-runtime/api/index';
import { selectRepositoryCheckout } from '../../../src/runtime/repositories/registry';
import { executionIdentityForRepository } from '../../../src/runtime/control-plane/execution/execution-identity';
import {
  ensureReleaseGrowthWorkflowInstalled,
  RELEASE_GROWTH_WORKFLOW_IDS,
  X_EFFECT_WORKFLOW_IDS,
} from '../../../src/runtime/workflows/first-party/release-growth';
import {
  AGENTMAIL_EVENT_WORKFLOW_ID,
  ensureAgentMailEventWorkflowInstalled,
} from '../../../src/runtime/workflows/first-party/agentmail-event';
import {
  executeRegisteredWorkflowFeature,
  reconcileRegisteredWorkflowFeature,
} from '../../../src/runtime/workflows/feature-runtime';
import { buildFacadeResult } from '../../../src/runtime/control-plane/facade';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { result } from './result-adapter';
import { assertXReplyCommentRunIdBinding, buildWorkflowPublicationFollowupMetadata } from './workflow-followup-helpers';

type RepositorySelection = Parameters<typeof selectRepositoryCheckout>[0];

/**
 * Dedicated Workflow dispatch for repository/checkout/workflow scope plus exact effect receipts.
 */
export async function callRhProjectWorkflowOperation(
  ctx: MultiRepositoryMcpToolContext,
  repository: RepositorySelection,
  operation: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  if (operation !== 'workflow_execute' && operation !== 'workflow_reconcile') return undefined;
  try {
    const workflowId = String(args.workflow_id ?? '').trim();
    const runId = String(args.workflow_run_id ?? '').trim();
    if (!workflowId || !runId) throw new Error('WORKFLOW_FACADE_IDENTITY_REQUIRED');

    const selectedRepository = selectRepositoryCheckout(
      repository,
      typeof args.checkout_id === 'string' && args.checkout_id.trim()
        ? args.checkout_id.trim()
        : repository.activeCheckoutId,
    );
    const executionIdentity = executionIdentityForRepository(selectedRepository);
    const scopeId = `repository:${selectedRepository.repoId}:checkout:${selectedRepository.activeCheckoutId}:workflow:${workflowId}`;
    if (
      Object.values(RELEASE_GROWTH_WORKFLOW_IDS).includes(workflowId as never) ||
      Object.values(X_EFFECT_WORKFLOW_IDS).includes(workflowId as never)
    ) {
      ensureReleaseGrowthWorkflowInstalled(ctx.controllerHome, workflowId);
    }
    if (workflowId === AGENTMAIL_EVENT_WORKFLOW_ID) ensureAgentMailEventWorkflowInstalled(ctx.controllerHome);
    const projectId = typeof args.workflow_scope_project_id === 'string' ? args.workflow_scope_project_id.trim() : '';
    const registryScope = projectId ? { kind: 'project' as const, projectId } : { kind: 'controller' as const };
    const workflowInputs =
      args.workflow_inputs && typeof args.workflow_inputs === 'object' && !Array.isArray(args.workflow_inputs)
        ? (args.workflow_inputs as Record<string, WorkflowJsonValue>)
        : {};
    if (operation === 'workflow_execute') {
      assertXReplyCommentRunIdBinding(workflowId, runId, workflowInputs);
    }
    const requirementId =
      typeof args.requirement_id === 'string' && args.requirement_id.trim() ? args.requirement_id.trim() : undefined;
    const base = {
      controllerHome: ctx.controllerHome,
      repository: selectedRepository,
      executionIdentity,
      scopeId,
      requirementId,
      runId,
      registryScope,
      workflowId,
      inputs: workflowInputs,
      timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
    };
    const learningMetadata = (workflow: Awaited<ReturnType<typeof executeRegisteredWorkflowFeature>>) =>
      buildWorkflowPublicationFollowupMetadata({
        controllerHome: ctx.controllerHome,
        repoId: selectedRepository.repoId,
        scopeId,
        runId,
        workflow,
        workflowInputs,
      });

    if (operation === 'workflow_reconcile') {
      const reconciliationRequestId = String(args.workflow_reconciliation_request_id ?? '').trim();
      if (!reconciliationRequestId) throw new Error('WORKFLOW_RECONCILIATION_REQUEST_ID_REQUIRED');
      const reconciled = await reconcileRegisteredWorkflowFeature({ ...base, reconciliationRequestId });
      if (reconciled.schemaVersion === 1 && reconciled.status === 'running') {
        const resumed = await executeRegisteredWorkflowFeature({
          ...base,
          origin: { kind: 'system', id: 'rh_project' },
        });
        return result(
          buildFacadeResult({
            summary: `Workflow ${workflowId}/${runId} reconciled from canonical observation and resumed without replaying the uncertain effect.`,
            data: { workflow: resumed, ...learningMetadata(resumed) },
          }) as unknown as Record<string, unknown>,
        );
      }
      return result(
        buildFacadeResult({
          status: reconciled.status === 'failed' ? 'blocked' : 'ok',
          summary: `Workflow ${workflowId}/${runId} reconciliation settled as ${reconciled.status}.`,
          data: { workflow: reconciled },
        }) as unknown as Record<string, unknown>,
        reconciled.status === 'failed',
      );
    }

    const executed = await executeRegisteredWorkflowFeature({ ...base, origin: { kind: 'system', id: 'rh_project' } });
    return result(
      buildFacadeResult({
        status: executed.status === 'failed' || executed.status === 'reconcile_required' ? 'blocked' : 'ok',
        summary: `Workflow ${workflowId}/${runId} is ${executed.status}.`,
        data: { workflow: executed, ...learningMetadata(executed) },
      }) as unknown as Record<string, unknown>,
      executed.status === 'failed' || executed.status === 'reconcile_required',
    );
  } catch (error) {
    return result(
      buildFacadeResult({
        status: 'blocked',
        summary: error instanceof Error ? error.message : 'Workflow execution failed.',
        data: { workflowExecuted: false },
      }) as unknown as Record<string, unknown>,
      true,
    );
  }
}
