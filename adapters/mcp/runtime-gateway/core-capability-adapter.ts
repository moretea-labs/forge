import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { callRepositoryTool } from '../../../src/runtime/control-plane/facade/repository-tool-dispatch';
import {
  commitSelectedPaths,
  restoreSelectedPaths,
  selectedPathDiff,
  stageSelectedPaths,
  unstageSelectedPaths,
} from '../../../src/runtime/repositories/selected-path-actions';
import { repositoryGitDiff } from '../../../src/runtime/repositories/structured-git';
import { result } from './result-adapter';
import {
  executeRepositorySafePatchComposite,
  requestsRepositorySafePatchValidation,
} from './gateway-execution-adapter';
import { selected } from './shared-adapter';
import {
  configureInitialControllerConnection,
  readControllerConnectionSnapshotAsync,
  repairControllerConnection,
} from './controller-connection';
import { installControllerOfficialPlugin, readControllerPluginManagement } from './controller-plugins';
import { executeControllerExtensionsActionAsync } from './controller-extensions';
import { executeControllerBackupAction } from './controller-backup';
import { executeControllerCredentialsAction } from './controller-credentials';
import { attachBotGovernanceAdvisory, executeBotControlAction, guardBotDirectEditApply } from './bot-control';
import {
  getWorkflowCatalogEntry,
  listWorkflowCatalog,
  prepareWorkflowInvocation,
  previewWorkflowGraph,
  type WorkflowInvocationOriginKind,
} from '../../../src/runtime/workflows/catalog';
import {
  readWorkflowRegistryEntry,
  type WorkflowRegistryScope,
} from '../../../src/runtime/control-plane/persistence/workflow-registry-store';
import { workflowFeatureGraphSummary, type WorkflowJsonValue } from '../../../packages/workflow-runtime/api/index';
import { readWorkflowExecutableContentFile } from '../../../src/runtime/control-plane/persistence/workflow-content-store';
import { applyEventRuleProposal, preflightEventRuleProposal } from '../../../src/runtime/events/event-rule-authoring';
import {
  evaluatePersistedEventRules,
  listEventRules,
  readEventRule,
} from '../../../src/runtime/events/event-rule-store';
import { processEventIngressWithRules } from '../../../src/runtime/events/event-ingress-pipeline';
import { getRepository } from '../../../src/runtime/repositories/registry';
import {
  listEventActionDefinitions,
  readEventActionDefinition,
} from '../../../src/runtime/events/event-action-registry-store';
import { validateEventEnvelopeV1, type EventRuleScalar } from '../../../packages/kernel/events';
import { preflightWorkflowProposal } from '../../../src/runtime/workflows/authoring';
import { applyPackagedWorkflowProposal } from '../../../src/runtime/workflows/packaged-authoring';
import { setWorkflowLifecycle } from '../../../src/runtime/workflows/lifecycle';
import { executeWorkflowPackageControl } from '../../../src/runtime/workflows/package-control';
import { uninstallWorkflow } from '../../../src/runtime/workflows/package-uninstall';
import { listWorkflowDiscoveryCatalog } from '../../../src/runtime/workflows/package-catalog';
import {
  listWorkflowConfigs,
  readWorkflowConfig,
  saveWorkflowConfig,
} from '../../../src/runtime/workflows/package-config-store';
import { FORGE_VERSION } from '../../../src/runtime/shared/runtime-config';
import {
  executeRegisteredWorkflowFeature,
  reconcileRegisteredWorkflowFeature,
} from '../../../src/runtime/workflows/feature-runtime';
import { assertXReplyCommentRunIdBinding, buildWorkflowPublicationFollowupMetadata } from './workflow-followup-helpers';
import { resumeDueWorkflowGraphWaits } from '../../../src/runtime/workflows/timeout-resume';
import { ensureAllFirstPartyWorkflowsInstalled } from '../../../src/runtime/workflows/first-party/sync';
import { executionIdentityForRepository } from '../../../src/runtime/control-plane/execution/execution-identity';
import { currentPermissionSnapshotVersion } from '../../../src/runtime/control-plane/execution/session-repository-binding';
import { principalFor } from '../../../src/runtime/control-plane/execution/session-execution-support';
import { startOrResumeSession } from './execution-tools';
import { callRhProjectAdapter } from './rh-project-adapter';
import { callAutopilotAdapter } from './autopilot-adapter';
import { isProjectSemanticsCapabilityId, projectSemanticsInvocationArgs } from './project-capability';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function workflowScope(input: Record<string, unknown>): WorkflowRegistryScope {
  const projectId = typeof input.project_id === 'string' ? input.project_id.trim() : '';
  return projectId ? { kind: 'project', projectId } : { kind: 'controller' };
}

function workflowId(input: Record<string, unknown>): string {
  const value = typeof input.workflow_id === 'string' ? input.workflow_id.trim() : '';
  if (!value) throw new Error('WORKFLOW_CAPABILITY_ID_REQUIRED');
  return value;
}

function workflowInputs(input: Record<string, unknown>): Record<string, WorkflowJsonValue> {
  const value = input.inputs;
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('WORKFLOW_CAPABILITY_INPUTS_INVALID');
  return value as Record<string, WorkflowJsonValue>;
}

function eventId(input: Record<string, unknown>, field: 'rule_id' | 'action_ref'): string {
  const value = typeof input[field] === 'string' ? input[field].trim() : '';
  if (!value || value.length > 128) throw new Error('EVENT_AUTOMATION_ID_INVALID');
  return value;
}

function eventFacts(input: Record<string, unknown>): Record<string, EventRuleScalar> {
  const value = input.facts;
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('EVENT_CAPABILITY_FACTS_INVALID');
  const facts: Record<string, EventRuleScalar> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== null && typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
      throw new Error('EVENT_CAPABILITY_FACT_VALUE_INVALID');
    }
    facts[key] = item as EventRuleScalar;
  }
  return facts;
}

function eventLimit(input: Record<string, unknown>): number {
  return typeof input.limit === 'number' ? Math.max(1, Math.min(Math.trunc(input.limit), 256)) : 256;
}

function approvedSensitiveActionRefs(input: Record<string, unknown>): string[] {
  if (input.approved_sensitive_action_refs === undefined) return [];
  if (
    !Array.isArray(input.approved_sensitive_action_refs) ||
    input.approved_sensitive_action_refs.some((value) => typeof value !== 'string' || !value.trim())
  ) {
    throw new Error('EVENT_CAPABILITY_SENSITIVE_ACTION_REFS_INVALID');
  }
  return [...new Set(input.approved_sensitive_action_refs.map((value) => String(value).trim()))];
}

export async function callCoreCapabilityAdapter(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  if (name !== 'capability_execute') return undefined;
  const capabilityId = typeof args.capability_id === 'string' ? args.capability_id.trim() : '';
  const action = typeof args.action === 'string' ? args.action.trim() : '';
  const input = object(args.arguments);

  try {
    if (isProjectSemanticsCapabilityId(capabilityId)) {
      const invocationArgs = projectSemanticsInvocationArgs(capabilityId, action, args, input);
      const autopilot = await callAutopilotAdapter(ctx, 'rh_project', invocationArgs);
      if (autopilot) return autopilot;
      return await callRhProjectAdapter(ctx, invocationArgs);
    }
    if (capabilityId === 'controller.connection') {
      if (action === 'get') return result({ ...(await readControllerConnectionSnapshotAsync(ctx.controllerHome)) });
      if (action === 'configure_initial') {
        return result(
          configureInitialControllerConnection(ctx.controllerHome, {
            controller: String(input.controller ?? ''),
            tunnel: input.tunnel == null ? undefined : String(input.tunnel),
          }),
        );
      }
      if (action === 'repair_connector') return result(repairControllerConnection(ctx.controllerHome));
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
            message: `Unsupported controller.connection action: ${action || '<empty>'}`,
          },
        },
        true,
      );
    }
    if (capabilityId === 'controller.plugins') {
      if (action === 'get') return result({ ...readControllerPluginManagement(ctx.controllerHome) });
      if (action === 'install_official') {
        return result(installControllerOfficialPlugin(ctx.controllerHome, String(input.plugin_id ?? '')));
      }
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
            message: 'Unsupported controller.plugins action: ' + (action || '<empty>'),
          },
        },
        true,
      );
    }
    if (capabilityId === 'controller.extensions') {
      return await executeControllerExtensionsActionAsync(ctx.controllerHome, action, input, {
        subsystemDeps: {
          executeCapability: async (req) => {
            if (req.capabilityId === 'controller.extensions') {
              throw new Error(`SUBSYSTEM_SELF_CAPABILITY_FORBIDDEN: ${req.subsystemId}.${req.actionName}`);
            }
            const res = await callCoreCapabilityAdapter(ctx, 'capability_execute', {
              capability_id: req.capabilityId,
              action: req.action,
              arguments: req.arguments,
            });
            if (!res) {
              throw new Error(`SUBSYSTEM_CAPABILITY_UNAVAILABLE: ${req.capabilityId}.${req.action}`);
            }
            if (res.isError) {
              const errMsg =
                (res.structuredContent as { error?: { message?: string } } | undefined)?.error?.message ??
                `SUBSYSTEM_CAPABILITY_FAILED: ${req.capabilityId}.${req.action}`;
              throw new Error(errMsg);
            }
            return res.structuredContent ?? null;
          },
          executeWorkflow: async (req) => {
            const repoId =
              typeof input.repoId === 'string' && input.repoId.trim()
                ? input.repoId.trim()
                : typeof args.repo_id === 'string' && args.repo_id.trim()
                  ? args.repo_id.trim()
                  : undefined;
            const runId = `microapp-${req.subsystemId}-${req.actionName}-${Date.now()}`;
            const res = await callCoreCapabilityAdapter(ctx, 'capability_execute', {
              capability_id: 'workflow.control',
              action: 'execute',
              ...(repoId ? { repo_id: repoId } : {}),
              arguments: {
                workflow_id: req.workflowId,
                run_id: runId,
                origin_kind: 'plugin',
                origin_id: `subsystem:${req.subsystemId}`,
                inputs: req.arguments,
              },
            });
            if (!res) {
              throw new Error(`SUBSYSTEM_WORKFLOW_UNAVAILABLE: ${req.workflowId}`);
            }
            if (res.isError) {
              const errMsg =
                (res.structuredContent as { error?: { message?: string } } | undefined)?.error?.message ??
                `SUBSYSTEM_WORKFLOW_FAILED: ${req.workflowId}`;
              throw new Error(errMsg);
            }
            return res.structuredContent ?? null;
          },
        },
      });
    }
    if (capabilityId === 'controller.backup') {
      return executeControllerBackupAction(ctx.controllerHome, action, input);
    }
    if (capabilityId === 'controller.credentials') {
      return executeControllerCredentialsAction(ctx, action, input);
    }
    if (capabilityId === 'bot.control') {
      return executeBotControlAction(ctx.controllerHome, action, input, ctx.sessionId);
    }
    if (capabilityId === 'event.automation') {
      if (action === 'list_rules') return result({ rules: listEventRules(ctx.controllerHome, eventLimit(input)) });
      if (action === 'get_rule') {
        const ruleId = typeof input.rule_id === 'string' ? input.rule_id.trim() : '';
        if (!ruleId) throw new Error('EVENT_CAPABILITY_RULE_ID_REQUIRED');
        return result({ rule: readEventRule(ctx.controllerHome, ruleId) ?? null });
      }
      if (action === 'list_actions')
        return result({ actions: listEventActionDefinitions(ctx.controllerHome, eventLimit(input)) });
      if (action === 'get_action') {
        const definition = readEventActionDefinition(ctx.controllerHome, eventId(input, 'action_ref'));
        return result({ action: definition ?? null });
      }
      if (action === 'authoring_preflight')
        return result({ preflight: preflightEventRuleProposal(ctx.controllerHome, input.proposal) });
      if (action === 'authoring_apply') {
        return result({
          rule: applyEventRuleProposal(ctx.controllerHome, input.proposal, {
            canWriteRules: true,
            canEnableRules: false,
            approvedSensitiveActionRefs: [],
          }),
        });
      }
      if (action === 'evaluate') {
        const event = validateEventEnvelopeV1(input.event ?? input.envelope);
        return result({
          event,
          matches: evaluatePersistedEventRules(ctx.controllerHome, event, { facts: eventFacts(input) }),
          execution: 'not_executed',
        });
      }
      if (action === 'ingest') {
        const event = validateEventEnvelopeV1(input.event ?? input.envelope);
        const repoId = typeof input.repo_id === 'string' && input.repo_id.trim() ? input.repo_id.trim() : undefined;
        const repository = repoId ? getRepository(repoId, ctx.controllerHome) : undefined;
        const timeoutMs =
          typeof input.timeout_ms === 'number' && Number.isFinite(input.timeout_ms) && input.timeout_ms > 0
            ? Math.trunc(input.timeout_ms)
            : undefined;
        const outcome = await processEventIngressWithRules({
          controllerHome: ctx.controllerHome,
          event,
          evaluationContext: { facts: eventFacts(input) },
          ...(repository ? { repository } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return result({
          ...outcome,
          execution: 'executed',
        });
      }
      if (action === 'apply') {
        return result({
          rule: applyEventRuleProposal(ctx.controllerHome, input.proposal, {
            canWriteRules: true,
            canEnableRules: input.allow_enable === true,
            approvedSensitiveActionRefs: approvedSensitiveActionRefs(input),
          }),
        });
      }
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
            message: `Unsupported event.automation action: ${action || '<empty>'}`,
          },
        },
        true,
      );
    }
    if (capabilityId === 'workflow.control') {
      const scope = workflowScope(input);
      if (action === 'list') {
        const discoveryByWorkflow = new Map(
          listWorkflowDiscoveryCatalog(ctx.controllerHome, scope).map((d) => [d.workflow.descriptor.workflowId, d]),
        );
        const configs = listWorkflowConfigs(ctx.controllerHome, scope);
        const workflows = listWorkflowCatalog(ctx.controllerHome, scope).map((entry) => {
          const registry = readWorkflowRegistryEntry(ctx.controllerHome, scope, entry.descriptor.workflowId);
          const discovery = discoveryByWorkflow.get(entry.descriptor.workflowId);
          const savedConfig = configs[entry.descriptor.workflowId];
          return {
            ...entry,
            ...(registry ? { revision: registry.revision } : {}),
            ...(discovery ? { packageStatus: discovery.packageStatus } : {}),
            ...(discovery?.package ? { package: discovery.package } : {}),
            ...(savedConfig ? { config: savedConfig } : {}),
            graph: workflowFeatureGraphSummary(readWorkflowExecutableContentFile(entry.contentLocation.path)),
          };
        });
        return result({ workflows });
      }
      if (action === 'get') {
        const id = workflowId(input);
        const entry = getWorkflowCatalogEntry(ctx.controllerHome, scope, id);
        if (!entry) return result({ workflow: null });
        const registry = readWorkflowRegistryEntry(ctx.controllerHome, scope, id);
        const savedConfig = readWorkflowConfig(ctx.controllerHome, scope, id);
        return result({
          workflow: {
            ...entry,
            ...(registry ? { revision: registry.revision } : {}),
            ...(savedConfig ? { config: savedConfig } : {}),
            graph: workflowFeatureGraphSummary(readWorkflowExecutableContentFile(entry.contentLocation.path)),
          },
        });
      }
      if (action === 'install_package') {
        if (scope.kind !== 'controller')
          throw new Error('WORKFLOW_CAPABILITY_PROJECT_INSTALL_REQUIRES_PROJECT_CONTENT_AUTHORITY');
        const installed = executeWorkflowPackageControl(ctx.controllerHome, {
          action: 'install',
          scope,
          location: { kind: 'controller', controllerHome: ctx.controllerHome },
          bundle: input.bundle,
          runtimeVersion: FORGE_VERSION,
          authorization: { canInstallWorkflows: true },
        });
        if (installed.action !== 'install') throw new Error('WORKFLOW_PACKAGE_INSTALL_FAILED');
        return result({
          ...installed,
          workflow: readWorkflowRegistryEntry(ctx.controllerHome, scope, installed.install.workflowId),
        });
      }
      if (action === 'update_package') {
        if (scope.kind !== 'controller')
          throw new Error('WORKFLOW_CAPABILITY_PROJECT_INSTALL_REQUIRES_PROJECT_CONTENT_AUTHORITY');
        const id = workflowId(input);
        const existing = readWorkflowRegistryEntry(ctx.controllerHome, scope, id);
        const expectedRevision =
          typeof input.expected_revision === 'number' ? Math.trunc(input.expected_revision) : existing?.revision;
        if (expectedRevision === undefined) throw new Error('WORKFLOW_PACKAGE_UPDATE_NOT_INSTALLED:' + id);
        const updated = executeWorkflowPackageControl(ctx.controllerHome, {
          action: 'update',
          scope,
          location: { kind: 'controller', controllerHome: ctx.controllerHome },
          workflowId: id,
          bundle: input.bundle,
          runtimeVersion: FORGE_VERSION,
          expectedRegistryRevision: expectedRevision,
          authorization: { canUpdateWorkflows: true },
        });
        if (updated.action !== 'update') throw new Error('WORKFLOW_PACKAGE_UPDATE_FAILED');
        return result({
          ...updated,
          workflow: readWorkflowRegistryEntry(ctx.controllerHome, scope, updated.update.workflowId),
        });
      }
      if (action === 'uninstall') {
        const id = workflowId(input);
        const existing = readWorkflowRegistryEntry(ctx.controllerHome, scope, id);
        const expectedRevision =
          typeof input.expected_revision === 'number' ? Math.trunc(input.expected_revision) : existing?.revision;
        if (expectedRevision === undefined) throw new Error('WORKFLOW_PACKAGE_UNINSTALL_NOT_INSTALLED:' + id);
        const uninstalled = uninstallWorkflow({
          controllerHome: ctx.controllerHome,
          scope,
          workflowId: id,
          expectedRegistryRevision: expectedRevision,
          authorization: { canUninstallWorkflows: true },
        });
        return result({ action: 'uninstall', uninstall: uninstalled });
      }
      if (action === 'export_package') {
        const id = workflowId(input);
        const metaInput =
          input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
            ? (input.metadata as Record<string, unknown>)
            : {};
        const exported = executeWorkflowPackageControl(ctx.controllerHome, {
          action: 'export',
          scope,
          workflowId: id,
          metadata: {
            tags: Array.isArray(metaInput.tags) ? metaInput.tags.map(String) : [],
            runtimeCompatibility:
              metaInput.runtimeCompatibility && typeof metaInput.runtimeCompatibility === 'object'
                ? (metaInput.runtimeCompatibility as {
                    minRuntimeVersion?: string;
                    maxRuntimeVersionExclusive?: string;
                  })
                : {},
            risk:
              metaInput.risk && typeof metaInput.risk === 'object'
                ? (metaInput.risk as {
                    level: 'read' | 'workspace_write' | 'external_write' | 'destructive';
                    requiresApproval: boolean;
                  })
                : { level: 'external_write', requiresApproval: true },
            publisher:
              metaInput.publisher && typeof metaInput.publisher === 'object'
                ? (metaInput.publisher as { kind: 'first_party' | 'user' | 'model' | 'plugin' | 'import'; id: string })
                : { kind: 'user', id: principalFor(ctx) },
          },
        });
        return result(exported);
      }
      if (action === 'get_config') {
        const id = workflowId(input);
        const entry = getWorkflowCatalogEntry(ctx.controllerHome, scope, id);
        const saved = readWorkflowConfig(ctx.controllerHome, scope, id);
        return result({
          workflowId: id,
          configSchema: entry?.descriptor.configSchema ?? {},
          configUi: entry?.descriptor.configUi ?? null,
          bindingsContract: entry?.descriptor.bindings ?? {},
          permissions: entry?.descriptor.permissions ?? [],
          config: saved ?? { schemaVersion: 1, scope, workflowId: id, values: {}, bindings: {}, updatedAt: null },
        });
      }
      if (action === 'save_config') {
        const id = workflowId(input);
        const entry = getWorkflowCatalogEntry(ctx.controllerHome, scope, id);
        if (!entry) throw new Error('WORKFLOW_CATALOG_ENTRY_NOT_FOUND:' + id);
        const values =
          input.values && typeof input.values === 'object' && !Array.isArray(input.values)
            ? (input.values as Record<string, WorkflowJsonValue>)
            : undefined;
        const bindingsRaw =
          input.bindings && typeof input.bindings === 'object' && !Array.isArray(input.bindings)
            ? (input.bindings as Record<string, unknown>)
            : undefined;
        const bindings = bindingsRaw
          ? Object.fromEntries(Object.entries(bindingsRaw).map(([k, v]) => [k, String(v ?? '')]))
          : undefined;
        if (values && entry.descriptor.configSchema && Object.keys(entry.descriptor.configSchema).length > 0) {
          for (const [k, v] of Object.entries(values)) {
            const spec = entry.descriptor.configSchema[k];
            if (!spec) throw new Error(`WORKFLOW_CONFIG_KEY_UNKNOWN:${k}`);
            const ok =
              spec.type === 'json' ||
              (spec.type === 'string' && typeof v === 'string') ||
              (spec.type === 'number' && typeof v === 'number' && Number.isFinite(v)) ||
              (spec.type === 'boolean' && typeof v === 'boolean');
            if (!ok) throw new Error(`WORKFLOW_CONFIG_TYPE_MISMATCH:${k}:${spec.type}`);
          }
        }
        const saved = saveWorkflowConfig(ctx.controllerHome, scope, id, { values, bindings });
        return result({ workflowId: id, config: saved });
      }
      if (action === 'prepare') {
        const originKind = typeof input.origin_kind === 'string' ? input.origin_kind.trim() : '';
        if (!['user', 'event', 'model', 'plugin', 'workflow', 'system'].includes(originKind))
          throw new Error('WORKFLOW_CAPABILITY_ORIGIN_KIND_INVALID');
        return result({
          plan: prepareWorkflowInvocation({
            controllerHome: ctx.controllerHome,
            scope,
            workflowId: workflowId(input),
            origin: {
              kind: originKind as WorkflowInvocationOriginKind,
              ...(typeof input.origin_id === 'string' && input.origin_id.trim() ? { id: input.origin_id.trim() } : {}),
            },
            inputs: workflowInputs(input),
          }),
        });
      }
      if (action === 'preview') {
        return result({
          preview: previewWorkflowGraph({
            controllerHome: ctx.controllerHome,
            scope,
            workflowId: workflowId(input),
            inputs: workflowInputs(input),
          }),
        });
      }
      if (action === 'authoring_preflight') {
        return result({ preflight: preflightWorkflowProposal(ctx.controllerHome, input.proposal) });
      }
      if (action === 'install') {
        const preflight = preflightWorkflowProposal(ctx.controllerHome, input.proposal);
        if (preflight.scope.kind !== 'controller')
          throw new Error('WORKFLOW_CAPABILITY_PROJECT_INSTALL_REQUIRES_PROJECT_CONTENT_AUTHORITY');
        // Public authoring must not create a bare legacy Workflow. Unknown
        // effects default to approval-required until explicitly reviewed.
        applyPackagedWorkflowProposal({
          controllerHome: ctx.controllerHome,
          proposal: input.proposal,
          destination: { kind: 'controller', controllerHome: ctx.controllerHome },
          runtimeVersion: FORGE_VERSION,
          package: { risk: { level: 'external_write', requiresApproval: true } },
          authorization: { canInstallWorkflows: true, canUpdateWorkflows: true },
        });
        return result({
          workflow: readWorkflowRegistryEntry(ctx.controllerHome, scope, preflight.descriptor.workflowId),
        });
      }
      if (action === 'resume_due') {
        const now = typeof input.now === 'string' && input.now.trim() ? new Date(input.now.trim()) : new Date();
        if (!Number.isFinite(now.getTime())) throw new Error('WORKFLOW_CAPABILITY_RESUME_DUE_TIME_INVALID');
        const limit = typeof input.limit === 'number' ? Math.trunc(input.limit) : undefined;
        return result({
          results: await resumeDueWorkflowGraphWaits(ctx.controllerHome, now, {}, limit),
        });
      }
      if (action === 'execute') {
        const repository = selected(ctx, args);
        const executionIdentity = executionIdentityForRepository(repository);
        const session = startOrResumeSession(ctx);
        const id = workflowId(input);
        const runId = typeof input.run_id === 'string' ? input.run_id.trim() : '';
        if (!runId) throw new Error('WORKFLOW_CAPABILITY_RUN_ID_REQUIRED');
        const originKind = typeof input.origin_kind === 'string' ? input.origin_kind.trim() : '';
        if (!['user', 'event', 'model', 'plugin', 'workflow', 'system'].includes(originKind))
          throw new Error('WORKFLOW_CAPABILITY_ORIGIN_KIND_INVALID');
        const inputs = workflowInputs(input);
        assertXReplyCommentRunIdBinding(id, runId, inputs);
        const scopeId = `repository:${repository.repoId}:checkout:${repository.activeCheckoutId}:workflow:${id}`;
        const executed = await executeRegisteredWorkflowFeature({
          controllerHome: ctx.controllerHome,
          repository,
          executionIdentity,
          scopeId,
          ...(typeof input.requirement_id === 'string' && input.requirement_id.trim()
            ? { requirementId: input.requirement_id.trim() }
            : {}),
          runId,
          registryScope: scope,
          workflowId: id,
          inputs,
          ...(typeof input.timeout_ms === 'number' ? { timeoutMs: input.timeout_ms } : {}),
          origin: {
            kind: originKind as WorkflowInvocationOriginKind,
            ...(typeof input.origin_id === 'string' && input.origin_id.trim() ? { id: input.origin_id.trim() } : {}),
          },
          approvalContext: {
            sessionId: session.sessionId,
            principalId: principalFor(ctx),
            permissionSnapshotVersion: currentPermissionSnapshotVersion(ctx.controllerHome, repository.repoId),
          },
        });
        return result({
          workflow: executed,
          ...buildWorkflowPublicationFollowupMetadata({
            controllerHome: ctx.controllerHome,
            repoId: repository.repoId,
            scopeId,
            runId,
            workflow: executed,
            workflowInputs: inputs,
          }),
        });
      }
      if (action === 'sync_first_party') {
        const synced = ensureAllFirstPartyWorkflowsInstalled(ctx.controllerHome, {
          reinstallUninstalled: input.reinstall_uninstalled === true,
        });
        return result({ ...synced });
      }
      if (action === 'reconcile') {
        const repository = selected(ctx, args);
        const executionIdentity = executionIdentityForRepository(repository);
        const session = startOrResumeSession(ctx);
        const id = workflowId(input);
        const runId = typeof input.run_id === 'string' ? input.run_id.trim() : '';
        if (!runId) throw new Error('WORKFLOW_CAPABILITY_RUN_ID_REQUIRED');
        const reconciliationRequestId =
          typeof input.reconciliation_request_id === 'string' && input.reconciliation_request_id.trim()
            ? input.reconciliation_request_id.trim()
            : `reconcile-${runId}-${Date.now()}`;
        const inputs = workflowInputs(input);
        const scopeId = `repository:${repository.repoId}:checkout:${repository.activeCheckoutId}:workflow:${id}`;
        const reconcileInput = {
          controllerHome: ctx.controllerHome,
          repository,
          executionIdentity,
          scopeId,
          ...(typeof input.requirement_id === 'string' && input.requirement_id.trim()
            ? { requirementId: input.requirement_id.trim() }
            : {}),
          runId,
          registryScope: scope,
          workflowId: id,
          inputs,
          ...(typeof input.timeout_ms === 'number' ? { timeoutMs: input.timeout_ms } : {}),
          reconciliationRequestId,
        };
        const reconciled = await reconcileRegisteredWorkflowFeature(reconcileInput);
        if (reconciled.schemaVersion === 1 && reconciled.status === 'running') {
          const resumed = await executeRegisteredWorkflowFeature({
            ...reconcileInput,
            origin: { kind: 'user', id: 'workflow.control.reconcile' },
            approvalContext: {
              sessionId: session.sessionId,
              principalId: principalFor(ctx),
              permissionSnapshotVersion: currentPermissionSnapshotVersion(ctx.controllerHome, repository.repoId),
            },
          });
          return result({
            workflow: resumed,
            reconciled: true,
            ...buildWorkflowPublicationFollowupMetadata({
              controllerHome: ctx.controllerHome,
              repoId: repository.repoId,
              scopeId,
              runId,
              workflow: resumed,
              workflowInputs: inputs,
            }),
          });
        }
        return result({ workflow: reconciled, reconciled: true });
      }
      if (action === 'activate' || action === 'deactivate') {
        const expectedRevision =
          typeof input.expected_revision === 'number' ? Math.trunc(input.expected_revision) : undefined;
        const id = workflowId(input);
        setWorkflowLifecycle({
          controllerHome: ctx.controllerHome,
          scope,
          workflowId: id,
          status: action === 'activate' ? 'active' : 'inactive',
          runtimeVersion: FORGE_VERSION,
          ...(expectedRevision === undefined ? {} : { expectedRegistryRevision: expectedRevision }),
          authorization: { canActivateWorkflows: true },
        });
        return result({ workflow: readWorkflowRegistryEntry(ctx.controllerHome, scope, id) });
      }
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
            message: `Unsupported workflow.control action: ${action || '<empty>'}`,
          },
        },
        true,
      );
    }
    if (capabilityId === 'repository.parallel_read') {
      if (action !== 'lanes_execute') {
        return result(
          {
            error: {
              code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
              message: 'Unsupported repository.parallel_read action: ' + (action || '<empty>'),
            },
          },
          true,
        );
      }
      const forwarded = await callRepositoryTool(
        ctx.controllerHome,
        'repository_workbench',
        {
          operation: 'lanes_execute',
          payload: input,
          ...(typeof args.repo_id === 'string' && args.repo_id.trim() ? { repo_id: args.repo_id.trim() } : {}),
          ...(typeof args.checkout_id === 'string' && args.checkout_id.trim()
            ? { checkout_id: args.checkout_id.trim() }
            : {}),
        },
        {
          sessionId: ctx.sessionId,
          principalId: ctx.principalId,
          controllerInstanceId: ctx.controllerInstanceId,
        },
      );
      return (
        forwarded ??
        result(
          {
            error: {
              code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
              message: 'Repository parallel-read capability route is unavailable.',
            },
          },
          true,
        )
      );
    }
    if (capabilityId === 'repository.source_policy') {
      const repoId = typeof args.repo_id === 'string' && args.repo_id.trim() ? args.repo_id.trim() : undefined;
      const checkoutId =
        typeof input.checkout_id === 'string' && input.checkout_id.trim()
          ? input.checkout_id.trim()
          : typeof args.checkout_id === 'string' && args.checkout_id.trim()
            ? args.checkout_id.trim()
            : undefined;
      if (action === 'get') {
        const forwarded = await callRepositoryTool(
          ctx.controllerHome,
          'repository_get',
          {
            ...(repoId ? { repo_id: repoId } : {}),
            detail_level: 'summary',
          },
          {
            sessionId: ctx.sessionId,
            principalId: ctx.principalId,
            controllerInstanceId: ctx.controllerInstanceId,
          },
        );
        return (
          forwarded ??
          result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository source-policy read route is unavailable.',
              },
            },
            true,
          )
        );
      }
      if (action === 'set') {
        const forwarded = await callRepositoryTool(
          ctx.controllerHome,
          'repository_manage',
          {
            operation: 'update',
            ...(repoId ? { repo_id: repoId } : {}),
            ...(checkoutId ? { checkout_id: checkoutId } : {}),
            ...(typeof input.checkout_policy === 'string' ? { checkout_policy: input.checkout_policy } : {}),
            ...(input.canonical_targets !== undefined ? { canonical_targets: input.canonical_targets } : {}),
            ...(typeof input.development_branch === 'string' ? { development_branch: input.development_branch } : {}),
            ...(typeof input.expected_policy_revision === 'number'
              ? { expected_policy_revision: input.expected_policy_revision }
              : {}),
          },
          {
            sessionId: ctx.sessionId,
            principalId: ctx.principalId,
            controllerInstanceId: ctx.controllerInstanceId,
          },
        );
        return (
          forwarded ??
          result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository source-policy write route is unavailable.',
              },
            },
            true,
          )
        );
      }
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
            message: `Unsupported repository.source_policy action: ${action || '<empty>'}`,
          },
        },
        true,
      );
    }
    if (capabilityId === 'repository.direct_edit') {
      const toolName =
        action === 'plan'
          ? 'repository_safe_patch_plan'
          : action === 'apply'
            ? 'repository_safe_patch_apply'
            : undefined;
      if (!toolName) {
        return result(
          {
            error: {
              code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
              message: `Unsupported repository.direct_edit action: ${action || '<empty>'}`,
            },
          },
          true,
        );
      }
      const botGuard = action === 'apply' ? guardBotDirectEditApply(ctx, args, input) : undefined;
      if (botGuard?.blocked) return botGuard.blocked;
      const forwardedArgs = {
        ...input,
        ...(typeof args.repo_id === 'string' && args.repo_id.trim() ? { repo_id: args.repo_id.trim() } : {}),
        ...(typeof args.checkout_id === 'string' && args.checkout_id.trim()
          ? { checkout_id: args.checkout_id.trim() }
          : {}),
        ...(typeof args.request_id === 'string' && args.request_id.trim()
          ? { request_id: args.request_id.trim() }
          : {}),
      };
      if (action === 'apply' && requestsRepositorySafePatchValidation(forwardedArgs)) {
        const composite = await executeRepositorySafePatchComposite(ctx, forwardedArgs);
        return attachBotGovernanceAdvisory(composite, botGuard?.advisoryWarnings);
      }
      const forwarded = await callRepositoryTool(ctx.controllerHome, toolName, forwardedArgs, {
        sessionId: ctx.sessionId,
        principalId: ctx.principalId,
        controllerInstanceId: ctx.controllerInstanceId,
      });
      return forwarded
        ? attachBotGovernanceAdvisory(forwarded, botGuard?.advisoryWarnings)
        : result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository direct-edit capability route is unavailable.',
              },
            },
            true,
          );
    }
    if (capabilityId === 'repository.validation') {
      return result(
        {
          error: {
            code: 'WORK_LIFECYCLE_RETIRED',
            message:
              'repository.validation.validate_work is retired; run registered checks directly against repo_id/checkout_id.',
          },
        },
        true,
      );
    }
    if (capabilityId !== 'repository.git') {
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_UNSUPPORTED',
            message: `Unsupported core capability: ${capabilityId || '<empty>'}`,
          },
        },
        true,
      );
    }
    if (action === 'status') {
      const forwarded = await callRepositoryTool(
        ctx.controllerHome,
        'repository_git_status',
        {
          ...(typeof args.repo_id === 'string' && args.repo_id.trim() ? { repo_id: args.repo_id.trim() } : {}),
          ...(typeof args.checkout_id === 'string' && args.checkout_id.trim()
            ? { checkout_id: args.checkout_id.trim() }
            : {}),
          ...(typeof input.refresh === 'boolean' ? { refresh: input.refresh } : {}),
        },
        {
          sessionId: ctx.sessionId,
          principalId: ctx.principalId,
          controllerInstanceId: ctx.controllerInstanceId,
        },
      );
      return (
        forwarded ??
        result(
          {
            error: {
              code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
              message: 'Repository Git status capability route is unavailable.',
            },
          },
          true,
        )
      );
    }
    const repository = selected(ctx, args);
    switch (action) {
      case 'diff':
        return result({
          diff: repositoryGitDiff(repository, {
            paths: input.paths,
            staged: input.staged === true,
            maxBytes: typeof input.max_bytes === 'number' ? input.max_bytes : undefined,
          }),
        });
      case 'diff_paths':
        return result({
          ...selectedPathDiff(repository, {
            paths: input.paths,
            staged: input.staged === true,
            maxBytes: typeof input.max_bytes === 'number' ? input.max_bytes : undefined,
          }),
        });
      case 'stage_paths': {
        const staged = stageSelectedPaths(ctx.controllerHome, repository, { paths: input.paths });
        return result(
          {
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            ...staged,
          },
          staged.execution.ok !== true,
        );
      }
      case 'unstage_paths': {
        const unstaged = unstageSelectedPaths(ctx.controllerHome, repository, { paths: input.paths });
        return result(
          {
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            ...unstaged,
          },
          unstaged.execution.ok !== true,
        );
      }
      case 'commit_paths': {
        const committed = commitSelectedPaths(ctx.controllerHome, repository, {
          paths: input.paths,
          message: input.message,
          stagedOnly: input.staged_only === true,
        });
        return result(
          {
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            ...committed,
          },
          Boolean(committed.error && !committed.committedHead),
        );
      }
      case 'restore_paths': {
        const restored = restoreSelectedPaths(ctx.controllerHome, repository, {
          paths: input.paths,
          expectedHead: input.expected_head,
          expectedBranch: input.expected_branch,
          expectedPatch: input.expected_patch,
          confirmAuthorization: input.confirm_authorization,
        });
        return result(
          {
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            ...restored,
          },
          Boolean(restored.error),
        );
      }
      case 'delete_remote_branch': {
        const forwarded = await callRepositoryTool(ctx.controllerHome, 'repository_git_delete_branch', {
          repo_id: repository.repoId,
          checkout_id: repository.activeCheckoutId,
          branch: input.branch,
          remote: true,
          expected_remote_sha: input.expected_remote_sha,
          ...(typeof input.approval_request_id === 'string' && input.approval_request_id.trim()
            ? { approval_request_id: input.approval_request_id.trim() }
            : {}),
        });
        return (
          forwarded ??
          result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository remote-branch delete route is unavailable.',
              },
            },
            true,
          )
        );
      }
      case 'create_branch': {
        const forwarded = await callRepositoryTool(ctx.controllerHome, 'repository_git_create_branch', {
          repo_id: repository.repoId,
          checkout_id: repository.activeCheckoutId,
          branch: input.branch,
          start_point: input.start_point,
          switch_to: input.switch_to,
        });
        return (
          forwarded ??
          result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository Git create-branch route is unavailable.',
              },
            },
            true,
          )
        );
      }
      case 'switch_branch': {
        const forwarded = await callRepositoryTool(ctx.controllerHome, 'repository_git_switch_branch', {
          repo_id: repository.repoId,
          checkout_id: repository.activeCheckoutId,
          branch: input.branch,
        });
        return (
          forwarded ??
          result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository Git switch-branch route is unavailable.',
              },
            },
            true,
          )
        );
      }
      case 'merge_branch': {
        const forwarded = await callRepositoryTool(ctx.controllerHome, 'repository_git_merge_branch', {
          repo_id: repository.repoId,
          checkout_id: repository.activeCheckoutId,
          branch: input.branch,
          no_ff: input.no_ff,
        });
        return (
          forwarded ??
          result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository Git merge-branch route is unavailable.',
              },
            },
            true,
          )
        );
      }
      case 'remove_worktree': {
        const forwarded = await callRepositoryTool(ctx.controllerHome, 'repository_git_remove_worktree', {
          repo_id: repository.repoId,
          checkout_id: input.checkout_id,
          expected_head: input.expected_head,
          expected_identity: input.expected_identity,
          preview_token: input.preview_token,
          confirm_cleanup: input.confirm_cleanup,
        });
        return (
          forwarded ??
          result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository Git remove-worktree route is unavailable.',
              },
            },
            true,
          )
        );
      }
      case 'finish_workflow': {
        const forwarded = await callRepositoryTool(ctx.controllerHome, 'repository_git_finish_workflow', {
          repo_id: repository.repoId,
          checkout_id: repository.activeCheckoutId,
          feature_branch: input.feature_branch,
          target_branch: input.target_branch,
          delete_branch: input.delete_branch,
          no_ff: input.no_ff,
        });
        return (
          forwarded ??
          result(
            {
              error: {
                code: 'CORE_CAPABILITY_ROUTE_UNAVAILABLE',
                message: 'Repository Git finish-workflow route is unavailable.',
              },
            },
            true,
          )
        );
      }
      case 'deliver_work':
      case 'discard_work':
        return result(
          {
            error: {
              code: 'WORK_LIFECYCLE_RETIRED',
              message: `repository.git.${action} is retired; use ordinary Git/checkout capabilities. Historical Work cleanup is maintenance-owned.`,
            },
          },
          true,
        );
      default:
        return result(
          {
            error: {
              code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
              message: `Unsupported repository.git action: ${action || '<empty>'}`,
            },
          },
          true,
        );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const structuredCode = /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(message)?.[1];
    return result({ error: { code: structuredCode ?? 'CORE_CAPABILITY_FAILED', message } }, true);
  }
}
