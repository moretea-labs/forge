import type { AssistantPluginActionDescriptor, AssistantPluginCapability } from '../types';

export const MAX_BATCH_STEPS = 20;
export const BATCH_KINDS = ['snapshot', 'press', 'fill', 'scroll', 'keyboard', 'wait', 'back'] as const;
export type AgentDeviceBatchKind = (typeof BATCH_KINDS)[number];

export function isIosAgentDeviceAction(actionId: string): boolean {
  return actionId.startsWith('agent_device_');
}

export function iosAgentDeviceCapabilities(): AssistantPluginCapability[] {
  const actions = iosAgentDeviceActions().map((action) => action.actionId);
  return [
    {
      capabilityId: 'ios-agent-device-simulator',
      title: 'agent-device iOS Simulator',
      description:
        'Optional capability-negotiated agent-device sessions for bounded iOS Simulator inspection and interaction.',
      scopes: ['ios.discover', 'ios.simulator'],
      actions,
    },
    {
      capabilityId: 'ios-agent-device-physical',
      title: 'agent-device physical iPhone',
      description:
        'Opt-in XCTest accessibility fallback for one exact physical iPhone. CoreDevice/RemoteXPC is the default physical-device path. Do not use agent-device for ordinary profile/form editing, Unicode text entry, screenshots, or known-coordinate interaction; use the physical-device provider and its batch fast path instead. Prepare XCTest only when semantic AX inspection is genuinely required.',
      scopes: ['ios.discover', 'ios.device'],
      actions,
    },
  ];
}

export function iosAgentDeviceActions(): AssistantPluginActionDescriptor[] {
  const read = [{ resource: 'repo-state' as const, mode: 'read' as const }];
  const write = [{ resource: 'repo-state' as const, mode: 'write' as const }];
  const interactionProperty = { interaction_id: { type: 'string' } };
  const actions: AssistantPluginActionDescriptor[] = [
    {
      actionId: 'agent_device_status',
      title: 'agent-device status',
      description: 'Resolve the exact executable and verify a reviewed agent-device command contract.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['ios.discover'],
      resourceClaims: [],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'agent_device_doctor',
      title: 'agent-device doctor',
      description: 'Run the typed local iOS doctor command. This may warm the local XCTest runner cache.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 4 * 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.discover', 'ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          app: { type: 'string' },
          device: { type: 'string' },
          team_id: { type: 'string' },
          runner_bundle_id: { type: 'string' },
          developer_dir: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_prepare',
      title: 'Prepare semantic XCTest fallback',
      description:
        'Explicitly build, sign, install and health-check the agent-device XCTest Runner. This is a heavy semantic fallback, not the normal physical-iPhone form-edit path. Physical-device preparation uses one stable per-device runtime so repeated semantic interactions can reuse it.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10 * 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.discover', 'ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          device: { type: 'string' },
          team_id: { type: 'string' },
          runner_bundle_id: { type: 'string' },
          developer_dir: { type: 'string' },
        },
        required: ['device'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_open',
      title: 'Open agent-device iOS session',
      description:
        'Open an agent-device semantic session on one exact physical iPhone or booted Simulator. On physical iPhone this may start/reconnect an XCTest Runner; prefer physical_device_open plus physical_device_batch for ordinary app navigation and profile/form edits.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 4 * 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          app: { type: 'string' },
          device: { type: 'string' },
          relaunch: { type: 'boolean' },
          team_id: { type: 'string' },
          runner_bundle_id: { type: 'string' },
          developer_dir: { type: 'string' },
        },
        required: ['app'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_batch',
      title: 'Run fast typed iOS action batch',
      description: `Run up to ${MAX_BATCH_STEPS} semantic AX steps in one agent-device process and one daemon request. Mutating steps settle before the next step. On a physical iPhone, use this only when accessibility semantics are required; known-coordinate/form workflows should use physical_device_batch to avoid XCTest lifecycle cost.`,
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 2 * 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          ...interactionProperty,
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BATCH_STEPS,
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: [...BATCH_KINDS] },
                input: { type: 'object', additionalProperties: true },
              },
              required: ['kind', 'input'],
              additionalProperties: false,
            },
          },
          timeout_ms: { type: 'number' },
        },
        required: ['interaction_id', 'steps'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_snapshot',
      title: 'Snapshot agent-device session',
      description: 'Capture bounded accessibility state from an active agent-device iOS session.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: read,
      argumentsSchema: {
        type: 'object',
        properties: {
          ...interactionProperty,
          interactive: { type: 'boolean' },
          raw: { type: 'boolean' },
          depth: { type: 'number' },
          scope: { type: 'string' },
          force_full: { type: 'boolean' },
        },
        required: ['interaction_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_press',
      title: 'Press agent-device target',
      description:
        'Press one ref, selector, or explicit coordinate pair. Set double_tap for VoiceOver activation. Semantic targets return a settled bounded diff; explicit coordinates bypass accessibility settle for heavy-screen recovery.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          ...interactionProperty,
          target: { type: 'string' },
          x: { type: 'number' },
          y: { type: 'number' },
          double_tap: { type: 'boolean' },
        },
        required: ['interaction_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_fill',
      title: 'Fill agent-device target',
      description:
        'Replace non-sensitive text in one ref or selector and return a redacted settled diff. Use manual UI entry for passwords or verification codes.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          ...interactionProperty,
          target: { type: 'string' },
          text: { type: 'string' },
          delay_ms: { type: 'number' },
        },
        required: ['interaction_id', 'target', 'text'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_scroll',
      title: 'Scroll agent-device session',
      description: 'Scroll one active agent-device iOS session serially.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          ...interactionProperty,
          direction: { type: 'string', enum: ['up', 'down', 'left', 'right', 'top', 'bottom'] },
          amount: { type: 'number' },
        },
        required: ['interaction_id', 'direction'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_swipe',
      title: 'Swipe agent-device session',
      description:
        'Perform a coordinate-based pan in the active agent-device screenshot space; start inside the content viewport to avoid navigation docks or overlays.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          ...interactionProperty,
          x1: { type: 'number', minimum: 0, maximum: 16384 },
          y1: { type: 'number', minimum: 0, maximum: 16384 },
          x2: { type: 'number', minimum: 0, maximum: 16384 },
          y2: { type: 'number', minimum: 0, maximum: 16384 },
          duration_ms: { type: 'number', minimum: 1, maximum: 5000 },
        },
        required: ['interaction_id', 'x1', 'y1', 'x2', 'y2'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_screenshot',
      title: 'Capture agent-device screenshot',
      description:
        'Capture a bounded PNG into Controller-owned iOS artifact storage. On multi-display Simulators, specify the exact display ID.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'none',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: {
          ...interactionProperty,
          label: { type: 'string' },
          overlay_refs: { type: 'boolean' },
          max_size: { type: 'number' },
          display: { type: 'number', minimum: 0, maximum: 16 },
        },
        required: ['interaction_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_events',
      title: 'Read agent-device events',
      description: 'Read a bounded page of daemon-owned session events.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: read,
      argumentsSchema: {
        type: 'object',
        properties: { ...interactionProperty, limit: { type: 'number' }, cursor: { type: 'string' } },
        required: ['interaction_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'agent_device_close',
      title: 'Close agent-device session',
      description:
        'Close the provider session. Shutdown applies only to simulators; physical iPhones are never shut down.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      scopes: ['ios.simulator', 'ios.device'],
      resourceClaims: write,
      argumentsSchema: {
        type: 'object',
        properties: { ...interactionProperty, shutdown_simulator: { type: 'boolean' } },
        required: ['interaction_id'],
        additionalProperties: false,
      },
    },
  ];
  return actions.map((action) => (action.readOnly ? action : { ...action, executionMode: 'lightweight_process' }));
}
