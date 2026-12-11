import { MAX_PLUGIN_ACTION_TIMEOUT_MS } from '../../../packages/plugin-runtime/external/index';
import type { RepositoryRecord } from '../../core/repository/types';
import type { ProcessHandle } from '../execution/process-runtime/types';
import {
  startManagedControllerPluginAction,
  startManagedPluginAction,
  waitManagedControllerPluginAction,
  waitManagedPluginAction,
} from './lightweight-action';
import {
  executeAssistantPluginDirectNonPersistent,
  executeAssistantPluginReadDirect,
  executeControllerPluginDirectNonPersistent,
  executeControllerPluginReadDirect,
  getAssistantPluginManifestForAction,
  getControllerPluginManifest,
  isDirectNonPersistentPluginAction,
  isDirectPluginReadAction,
  readPluginActionReceiptForRequest,
  submitAssistantPluginAction,
  submitControllerPluginAction,
} from './store';
import type { AssistantPluginActionDescriptor, AssistantPluginActionRequest, AssistantPluginManifest } from './types';

export const PLUGIN_ACTION_SIDECAR_SETTLEMENT_GRACE_MS = 30_000;

export type PluginActionExecutionRoute = 'direct_read' | 'direct_non_persistent' | 'runtime' | 'managed' | 'submitted';

export function clampPluginActionTimeoutMs(requestedTimeoutMs: number | undefined, defaultTimeoutMs: number): number {
  const effective = Number.isFinite(requestedTimeoutMs) ? requestedTimeoutMs! : defaultTimeoutMs;
  return Math.min(Math.max(1_000, Math.trunc(effective)), MAX_PLUGIN_ACTION_TIMEOUT_MS);
}

export function resolvePluginActionExecutionRoute(
  action: AssistantPluginActionDescriptor | undefined,
): PluginActionExecutionRoute {
  if (!action) return 'submitted';
  if (isDirectPluginReadAction(action)) return 'direct_read';
  if (action.executionMode === 'direct_non_persistent') {
    if (!isDirectNonPersistentPluginAction(action)) {
      throw new Error(`PLUGIN_DIRECT_NON_PERSISTENT_CONTRACT_INVALID: ${action.actionId}`);
    }
    return 'direct_non_persistent';
  }
  if (action.executionMode === 'runtime') return 'runtime';
  return 'managed';
}

export function pluginActionSidecarTimeoutMs(providerTimeoutMs: number): number {
  return providerTimeoutMs + PLUGIN_ACTION_SIDECAR_SETTLEMENT_GRACE_MS;
}

export type AssistantPluginActionApplicationResult =
  | {
      kind: 'direct_read';
      manifest: AssistantPluginManifest;
      action: AssistantPluginActionDescriptor;
      result: Record<string, unknown>;
      receipt: Awaited<ReturnType<typeof executeAssistantPluginReadDirect>>['receipt'];
    }
  | {
      kind: 'direct_non_persistent';
      manifest: AssistantPluginManifest;
      action: AssistantPluginActionDescriptor;
      result: Record<string, unknown>;
    }
  | {
      kind: 'managed_running';
      manifest: AssistantPluginManifest;
      action?: AssistantPluginActionDescriptor;
      requestId: string;
      process: ProcessHandle;
    }
  | {
      kind: 'managed_failed';
      manifest: AssistantPluginManifest;
      action?: AssistantPluginActionDescriptor;
      requestId: string;
      process: ProcessHandle;
    }
  | {
      kind: 'submitted';
      submitted: Awaited<ReturnType<typeof submitAssistantPluginAction>>;
    };

/**
 * Canonical plugin execution-path coordinator.
 *
 * MCP/CLI adapters translate transport inputs and render results. They do not
 * decide whether an action executes inline, through the lightweight Process
 * Runtime, or through the deterministic receipt path.
 */
export async function executeAssistantPluginActionApplication(input: {
  controllerHome: string;
  scope: { kind: 'controller' } | { kind: 'repository'; repository: RepositoryRecord };
  request: AssistantPluginActionRequest;
  interactiveWaitMs?: number;
  wait?: boolean;
  waitMs?: number;
}): Promise<AssistantPluginActionApplicationResult> {
  const manifest =
    input.scope.kind === 'controller'
      ? getControllerPluginManifest(input.controllerHome, input.request.pluginId)
      : getAssistantPluginManifestForAction(input.controllerHome, input.scope.repository, input.request);
  const action = manifest.actions.find((entry) => entry.actionId === input.request.actionId);
  const repositoryAction =
    input.scope.kind === 'repository'
      ? { repoId: input.scope.repository.repoId, pluginId: input.request.pluginId, actionId: input.request.actionId }
      : undefined;

  const route = resolvePluginActionExecutionRoute(action);
  const effectiveRequest: AssistantPluginActionRequest = action
    ? {
        ...input.request,
        timeoutMs: clampPluginActionTimeoutMs(input.request.timeoutMs, action.defaultTimeoutMs),
      }
    : input.request;

  if (route === 'direct_read') {
    const direct =
      input.scope.kind === 'controller'
        ? await executeControllerPluginReadDirect(input.controllerHome, effectiveRequest)
        : await executeAssistantPluginReadDirect(input.controllerHome, input.scope.repository, effectiveRequest);
    return {
      kind: 'direct_read',
      manifest: direct.manifest,
      action: direct.action,
      result: direct.result,
      receipt: direct.receipt,
    };
  }

  if (route === 'direct_non_persistent') {
    const direct =
      input.scope.kind === 'controller'
        ? await executeControllerPluginDirectNonPersistent(input.controllerHome, effectiveRequest)
        : await executeAssistantPluginDirectNonPersistent(
            input.controllerHome,
            input.scope.repository,
            effectiveRequest,
          );
    return {
      kind: 'direct_non_persistent',
      manifest: direct.manifest,
      action: direct.action,
      result: direct.result,
    };
  }

  if (route === 'runtime') {
    // Stateful providers may own in-memory resources whose identity is valid only
    // inside the canonical Runtime process. Keep the normal durable request/effect
    // receipt path, but do not relocate execution into a short-lived sidecar.
    return {
      kind: 'submitted',
      submitted:
        input.scope.kind === 'controller'
          ? await submitControllerPluginAction(input.controllerHome, effectiveRequest)
          : await submitAssistantPluginAction(input.controllerHome, input.scope.repository, effectiveRequest),
    };
  }

  if (action) {
    const timeoutMs = effectiveRequest.timeoutMs ?? clampPluginActionTimeoutMs(undefined, action.defaultTimeoutMs);
    const sidecarTimeoutMs = pluginActionSidecarTimeoutMs(timeoutMs);
    let { handle } =
      input.scope.kind === 'controller'
        ? await startManagedControllerPluginAction({
            controllerHome: input.controllerHome,
            request: input.request,
            interactiveWaitMs: input.interactiveWaitMs,
            timeoutMs: sidecarTimeoutMs,
          })
        : await startManagedPluginAction({
            controllerHome: input.controllerHome,
            repository: input.scope.repository,
            request: input.request,
            interactiveWaitMs: input.interactiveWaitMs,
            timeoutMs: sidecarTimeoutMs,
          });
    if (!handle.completed && input.wait === true) {
      handle =
        input.scope.kind === 'controller'
          ? await waitManagedControllerPluginAction(
              input.controllerHome,
              handle.processId,
              Math.max(1, input.waitMs ?? 15_000),
              input.request.signal,
            )
          : await waitManagedPluginAction(
              input.controllerHome,
              input.scope.repository.repoId,
              handle.processId,
              Math.max(1, input.waitMs ?? 15_000),
              input.request.signal,
            );
    }
    if (!handle.completed) {
      return {
        kind: 'managed_running',
        manifest,
        action,
        requestId: input.request.requestId,
        process: handle,
      };
    }
    // Provider settlement remains authoritative across a sidecar failure.
    // Re-enter the store below to validate exact args/scope/Work before reading
    // any recorded outcome; process failure alone never authorizes redispatch.
    if (
      !handle.ok &&
      !readPluginActionReceiptForRequest(input.controllerHome, input.request.requestId, repositoryAction)
    ) {
      return {
        kind: 'managed_failed',
        manifest,
        action,
        requestId: input.request.requestId,
        process: handle,
      };
    }
    // The durable sidecar writes the authoritative receipt. Re-enter the
    // deterministic store with the same request id to bind/read it without
    // replaying the provider effect.
  }

  return {
    kind: 'submitted',
    submitted:
      input.scope.kind === 'controller'
        ? await submitControllerPluginAction(input.controllerHome, input.request)
        : await submitAssistantPluginAction(input.controllerHome, input.scope.repository, input.request),
  };
}
