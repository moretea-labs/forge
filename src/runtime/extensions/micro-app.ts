import {
  isSubsystemCapabilityGranted,
  type ComponentManifest,
  type ExtensionRegistryEntry,
  type SubsystemActionSpec,
  type SubsystemManifest,
} from '../../../packages/protocols/client/extensions-contract';
import { executeGovernedEffect } from '../plugins/effect-broker';
import { assertDelegationEnvelopeAllowsMutation } from '../shared/delegation-guard';
import {
  getComponent,
  getSubsystem,
  invokeSubsystemAction,
  saveSubsystem,
  validateSubsystemActionOutput,
} from './store';

export interface SubsystemExternalExecutionDeps {
  /** Executes a capability granted by `manifest.permissions.allowedCapabilities`. */
  executeCapability?: (input: {
    subsystemId: string;
    actionName: string;
    capabilityId: string;
    action: string;
    arguments: Record<string, unknown>;
    readOnly: boolean;
  }) => Promise<unknown> | unknown;
  /** Executes a governed Workflow granted by `workflow.run` or `workflow.<id>`. */
  executeWorkflow?: (input: {
    subsystemId: string;
    actionName: string;
    workflowId: string;
    arguments: Record<string, unknown>;
    readOnly: boolean;
  }) => Promise<unknown> | unknown;
}

function asNamedParams(params: unknown[] | Record<string, unknown>): Record<string, unknown> {
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    return params as Record<string, unknown>;
  }
  return {};
}

function resolveCapabilityInvocation(
  manifest: SubsystemManifest,
  action: SubsystemActionSpec,
  params: unknown[] | Record<string, unknown>,
): { capabilityId: string; capAction: string; mergedArgs: Record<string, unknown> } {
  const spec = action.capability!;
  const capabilityId = spec.capabilityId.trim();
  const capAction = spec.action.trim();
  if (!capabilityId || !capAction) {
    throw new Error(`SUBSYSTEM_CAPABILITY_ACTION_INVALID: ${manifest.id}.${action.name}`);
  }
  if (capabilityId === 'controller.extensions') {
    throw new Error(`SUBSYSTEM_SELF_CAPABILITY_FORBIDDEN: ${manifest.id}.${action.name}`);
  }
  if (!isSubsystemCapabilityGranted(manifest.permissions.allowedCapabilities, capabilityId)) {
    throw new Error(`SUBSYSTEM_CAPABILITY_DENIED: ${manifest.id} is not granted "${capabilityId}"`);
  }
  const mergedArgs: Record<string, unknown> = {
    ...(spec.staticArguments ?? {}),
    ...asNamedParams(params),
  };
  return { capabilityId, capAction, mergedArgs };
}

/**
 * Executes any Micro-App Subsystem action (`sqlTemplate`, `capability`, or `workflowId`)
 * under the manifest's strict `allowedCapabilities` and `readOnly` boundaries.
 */
export async function invokeSubsystemActionAsync(
  id: string,
  actionName: string,
  params: unknown[] | Record<string, unknown> = [],
  controllerHome?: string,
  options?: {
    requireReadOnly?: boolean;
    repoId?: string;
    requestId?: string;
    deps?: SubsystemExternalExecutionDeps;
  },
): Promise<unknown> {
  const manifest = getSubsystem(id, controllerHome);
  if (!manifest?.enabled) {
    throw new Error(`SUBSYSTEM_UNAVAILABLE: ${id}`);
  }
  const action = manifest.actions.find((item) => item.name === actionName);
  if (!action) {
    throw new Error(`SUBSYSTEM_ACTION_NOT_FOUND: ${id}.${actionName}`);
  }
  if (options?.requireReadOnly && !action.readOnly) {
    throw new Error(`SUBSYSTEM_ACTION_NOT_READONLY: ${id}.${actionName}`);
  }
  if (!action.readOnly && controllerHome && options?.repoId?.trim()) {
    assertDelegationEnvelopeAllowsMutation(
      controllerHome,
      options.repoId.trim(),
      `Subsystem action ${id}.${actionName}`,
    );
  }

  if (action.capability) {
    const { capabilityId, capAction, mergedArgs } = resolveCapabilityInvocation(manifest, action, params);
    const executor = options?.deps?.executeCapability;
    if (!executor) {
      throw new Error(`SUBSYSTEM_CAPABILITY_EXECUTOR_UNAVAILABLE: ${id}.${actionName}`);
    }
    const governed = await executeGovernedEffect({
      controllerHome,
      repoId: options?.repoId,
      providerKind: 'micro_app',
      providerId: manifest.id,
      actionId: action.name,
      requestId: options?.requestId,
      readOnly: action.readOnly,
      effectClass: action.readOnly ? 'readonly' : 'workspace_write',
      argumentsSummary: { capabilityId, capAction, mergedArgs },
      origin: { surface: 'micro_app', actor: manifest.id, correlationId: options?.requestId },
      execute: async () =>
        await executor({
          subsystemId: manifest.id,
          actionName: action.name,
          capabilityId,
          action: capAction,
          arguments: mergedArgs,
          readOnly: action.readOnly,
        }),
    });
    validateSubsystemActionOutput(id, actionName, action.outputSchema, governed.data);
    return governed.data;
  }

  if (action.workflowId) {
    const workflowId = action.workflowId.trim();
    if (
      !isSubsystemCapabilityGranted(manifest.permissions.allowedCapabilities, 'workflow.run') &&
      !isSubsystemCapabilityGranted(manifest.permissions.allowedCapabilities, `workflow.${workflowId}`)
    ) {
      throw new Error(`SUBSYSTEM_CAPABILITY_DENIED: ${manifest.id} is not granted "workflow.run"`);
    }
    const executor = options?.deps?.executeWorkflow;
    if (!executor) {
      throw new Error(`SUBSYSTEM_WORKFLOW_EXECUTOR_UNAVAILABLE: ${id}.${actionName}`);
    }
    const workflowArgs = asNamedParams(params);
    const governed = await executeGovernedEffect({
      controllerHome,
      repoId: options?.repoId,
      providerKind: 'micro_app',
      providerId: manifest.id,
      actionId: action.name,
      requestId: options?.requestId,
      readOnly: action.readOnly,
      effectClass: action.readOnly ? 'readonly' : 'workspace_write',
      argumentsSummary: { workflowId, workflowArgs },
      origin: { surface: 'micro_app', actor: manifest.id, correlationId: options?.requestId },
      execute: async () =>
        await executor({
          subsystemId: manifest.id,
          actionName: action.name,
          workflowId,
          arguments: workflowArgs,
          readOnly: action.readOnly,
        }),
    });
    validateSubsystemActionOutput(id, actionName, action.outputSchema, governed.data);
    return governed.data;
  }

  return invokeSubsystemAction(id, actionName, params, controllerHome, {
    requireReadOnly: options?.requireReadOnly,
  });
}

function sanitizeTemplatePlaceholders(template: string, component: ComponentManifest): string {
  const defaults: Record<string, string> = {
    title: component.title,
    description: component.description || component.title,
    subtitle: component.description || component.title,
    id: component.id,
    componentid: component.id,
    payload: '{}',
  };
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, rawKey: string) => {
    const key = rawKey.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(defaults, key)) {
      return defaults[key];
    }
    return '';
  });
}

function buildDefaultSubsystemTemplate(component: ComponentManifest): string {
  if (component.renderer === 'sandboxed_web') {
    return sanitizeTemplatePlaceholders(component.template, component);
  }
  if (component.renderer === 'mermaid') {
    return JSON.stringify(
      {
        title: component.title,
        subtitle: component.description || undefined,
        blocks: [
          {
            type: 'callout',
            tone: 'accent',
            text: component.description || component.title,
          },
          {
            type: 'text',
            text: sanitizeTemplatePlaceholders(component.template, component),
          },
        ],
      },
      null,
      2,
    );
  }
  const trimmed = sanitizeTemplatePlaceholders(component.template.trim(), component);
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      // Fall through to safe default SDUI layout if template was non-JSON after placeholder cleanup.
    }
  }
  return JSON.stringify(
    {
      title: component.title,
      subtitle: component.description || undefined,
      blocks: [
        {
          type: 'text',
          text: component.description || component.title,
        },
      ],
    },
    null,
    2,
  );
}

/**
 * Promotes a saved Generative UI component into a standalone pinnable Micro-App Subsystem
 * so users can move from ephemeral chat cards to persistent sidebar workspaces in one click.
 */
export function pinComponentAsSubsystem(
  input: {
    componentId: string;
    subsystemId?: string;
    title?: string;
    allowedCapabilities?: string[];
  },
  controllerHome?: string,
): { entry: ExtensionRegistryEntry; manifest: SubsystemManifest; uiEntry: string } {
  const componentId = input.componentId.trim();
  const component = getComponent(componentId, controllerHome);
  if (!component) {
    throw new Error(`COMPONENT_NOT_FOUND: ${componentId}`);
  }
  const subsystemId = (input.subsystemId?.trim() || `${componentId}-app`).toLowerCase().slice(0, 64);
  const existing = getSubsystem(subsystemId, controllerHome);
  const nextVersion = existing ? existing.version + 1 : 1;
  const uiMode = component.renderer === 'sandboxed_web' ? 'sandboxed_web' : 'sdui';
  const uiEntry = uiMode === 'sandboxed_web' ? 'index.html' : 'view.json';
  const uiContent = buildDefaultSubsystemTemplate(component);
  const manifest: SubsystemManifest = {
    schemaVersion: 1,
    kind: 'subsystem',
    id: subsystemId,
    version: nextVersion,
    enabled: true,
    tier: 'tier1_hot',
    title: input.title?.trim() || component.title,
    description: component.description || component.title,
    permissions: {
      storageScope: existing?.permissions.storageScope ?? 'isolated_sqlite',
      allowedCapabilities: input.allowedCapabilities ?? existing?.permissions.allowedCapabilities ?? [],
      allowNetwork: existing?.permissions.allowNetwork ?? false,
    },
    migrations: existing?.migrations ?? [],
    actions: existing?.actions ?? [],
    ui: {
      mode: uiMode,
      entry: uiEntry,
    },
    linkedComponentIds: [...new Set([component.id, ...(existing?.linkedComponentIds ?? [])])],
    updatedAt: new Date().toISOString(),
  };
  const saved = saveSubsystem(
    manifest,
    { [uiEntry]: uiContent },
    controllerHome,
    existing ? { expectedActiveVersion: existing.version } : undefined,
  );
  return { entry: saved.entry, manifest, uiEntry };
}
