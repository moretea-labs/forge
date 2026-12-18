import { AssistantPluginError } from './errors';
import {
  externalPluginRegistrationSetIdentity,
  listExternalPluginRegistrations,
  type ExternalPluginRegistration,
} from './external-registration';
import {
  callExternalUnixSocket,
  probeExternalUnixSocketSync,
  type ExternalUnixSocketCallOptions,
} from './external-unix-socket';
import {
  executeManagedPluginProcess,
  executeManagedPluginProcessSync,
  type ManagedPluginProcessSpec,
} from './managed-process-adapter';
import {
  activateAndVerifyFrontmostApplication,
  restartVerifiedUserLaunchAgent,
  startVerifiedUserLaunchAgent,
  stopVerifiedUserLaunchAgent,
} from './local-system-adapter';
import { resolveExternalProviderPolicy } from './external-provider-policy';
import type { ExternalProviderPolicyContext } from './external-provider-policy-context';
import type {
  AssistantPluginActionDescriptor,
  AssistantPluginAdapter,
  AssistantPluginAuthorizationContext,
  AssistantPluginCapability,
  AssistantPluginHealth,
  AssistantPluginManifest,
  AssistantPluginPermissionScope,
} from './types';

interface ProviderManifest {
  id: string;
  name: string;
  version: string;
  protocolVersion: string;
  mode: string;
  scope: string;
  provider: string;
  capabilities: string[];
  actions: string[];
}

interface ProviderHealth {
  state: string;
  warnings?: string[];
  [key: string]: unknown;
}

export interface ExternalPluginAdapterDependencies {
  probe?: (options: ExternalUnixSocketCallOptions) => Record<string, unknown>;
  call?: (options: ExternalUnixSocketCallOptions) => Promise<Record<string, unknown>>;
  managedProbe?: typeof executeManagedPluginProcessSync;
  managedCall?: typeof executeManagedPluginProcess;
  startVerifiedUserLaunchAgent?: (label: unknown, expectedProgram: unknown) => Record<string, unknown>;
  stopVerifiedUserLaunchAgent?: (label: unknown, expectedProgram: unknown) => Record<string, unknown>;
  restartVerifiedUserLaunchAgent?: (label: unknown, expectedProgram: unknown) => Record<string, unknown>;
  activateAndVerifyFrontmostApplication?: typeof activateAndVerifyFrontmostApplication;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

function providerError(code: string, message: string, retryable = false): AssistantPluginError {
  return new AssistantPluginError(code, message, { retryable });
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function parseStableSemver(version: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isCompatibleProviderVersion(expected: string, actual: string): boolean {
  if (actual === expected) return true;
  const expectedParts = parseStableSemver(expected);
  const actualParts = parseStableSemver(actual);
  if (!expectedParts || !actualParts) return false;
  const [expectedMajor, expectedMinor] = expectedParts;
  const [actualMajor, actualMinor] = actualParts;
  if (expectedMajor === 0) {
    return actualMajor === 0 && actualMinor === expectedMinor;
  }
  return actualMajor === expectedMajor;
}

function parseProviderManifest(
  value: Record<string, unknown>,
  registration: ExternalPluginRegistration,
): ProviderManifest {
  const manifest: ProviderManifest = {
    id: typeof value.id === 'string' ? value.id : '',
    name: typeof value.name === 'string' ? value.name : '',
    version: typeof value.version === 'string' ? value.version : '',
    protocolVersion: typeof value.protocolVersion === 'string' ? value.protocolVersion : '',
    mode: typeof value.mode === 'string' ? value.mode : '',
    scope: typeof value.scope === 'string' ? value.scope : '',
    provider: typeof value.provider === 'string' ? value.provider : '',
    capabilities: stringArray(value.capabilities),
    actions: stringArray(value.actions),
  };
  if (manifest.id !== registration.providerPluginId)
    throw providerError(
      'EXTERNAL_PLUGIN_IDENTITY_MISMATCH',
      `Expected provider plugin ${registration.providerPluginId}, received ${manifest.id || 'unknown'}.`,
    );
  if (!isCompatibleProviderVersion(registration.pluginVersion, manifest.version))
    throw providerError(
      'EXTERNAL_PLUGIN_VERSION_MISMATCH',
      `Expected compatible provider version for ${registration.pluginVersion}, received ${manifest.version || 'unknown'}.`,
    );
  if (manifest.protocolVersion !== registration.protocolVersion)
    throw providerError(
      'EXTERNAL_PLUGIN_PROTOCOL_MISMATCH',
      `Expected provider protocol ${registration.protocolVersion}, received ${manifest.protocolVersion || 'unknown'}.`,
    );
  if (manifest.scope !== registration.scope)
    throw providerError(
      'EXTERNAL_PLUGIN_SCOPE_MISMATCH',
      `Expected provider scope ${registration.scope}, received ${manifest.scope || 'unknown'}.`,
    );
  if (manifest.provider !== registration.provider)
    throw providerError(
      'EXTERNAL_PLUGIN_PROVIDER_MISMATCH',
      `Expected provider ${registration.provider}, received ${manifest.provider || 'unknown'}.`,
    );
  const providerPolicy = resolveExternalProviderPolicy(registration);
  const missingActions = registration.actions
    .map((action) => action.actionId)
    .filter((actionId) => !(providerPolicy?.allowsMissingProviderAction?.(actionId) ?? false))
    .filter((actionId) => !manifest.actions.includes(actionId));
  if (missingActions.length > 0)
    throw providerError(
      'EXTERNAL_PLUGIN_ACTION_MISMATCH',
      `Provider is missing registered actions: ${missingActions.join(', ')}.`,
    );
  return manifest;
}

function healthFromProvider(value: Record<string, unknown>, checkedAt: string): AssistantPluginHealth {
  const health = value as ProviderHealth;
  const providerState = typeof health.state === 'string' ? health.state : 'degraded';
  const state = providerState === 'ready' ? 'ready' : providerState === 'error' ? 'error' : 'degraded';
  const details = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !['warnings'].includes(key))
      .slice(0, 30),
  );
  return {
    state,
    checkedAt,
    ready: state === 'ready',
    probed: true,
    errors: state === 'error' ? ['External provider reported an error health state.'] : [],
    warnings: stringArray(health.warnings).slice(0, 20),
    details,
  };
}

function failedHealth(error: unknown, checkedAt: string): AssistantPluginHealth {
  const message = error instanceof Error ? error.message : String(error);
  return {
    state: 'degraded',
    checkedAt,
    ready: false,
    probed: true,
    errors: [message.slice(0, 1_000)],
    warnings: [],
  };
}

const EXTERNAL_PROVIDER_LIFECYCLE_ACTIONS = new Set(['provider_start', 'provider_stop', 'provider_restart']);

function lifecyclePolicy(registration: ExternalPluginRegistration): {
  permissions: AssistantPluginPermissionScope[];
  capabilities: AssistantPluginCapability[];
  actions: AssistantPluginActionDescriptor[];
} {
  if (!registration.lifecycle) return { permissions: [], capabilities: [], actions: [] };
  const scope = 'external-provider.lifecycle';
  const actions: AssistantPluginActionDescriptor[] = [
    {
      actionId: 'provider_start',
      title: 'Start external provider',
      description: 'Start the registration-bound verified macOS user LaunchAgent for this external provider.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: [scope],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'provider_stop',
      title: 'Stop external provider',
      description: 'Stop the registration-bound verified macOS user LaunchAgent for this external provider.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: [scope],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'provider_restart',
      title: 'Restart external provider',
      description: 'Restart the registration-bound verified macOS user LaunchAgent for this external provider.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: false,
      scopes: [scope],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ];
  return {
    permissions: [
      {
        scope,
        mode: 'write',
        description: 'Control only the verified user LaunchAgent bound to this external provider registration.',
        granted: true,
        required: false,
      },
    ],
    capabilities: [
      {
        capabilityId: 'external-provider-lifecycle',
        title: 'External provider lifecycle',
        description:
          'Start, stop, or restart only the verified macOS user LaunchAgent identity stored in this registration.',
        scopes: [scope],
        actions: actions.map((action) => action.actionId),
      },
    ],
    actions,
  };
}

function socketCallOptions(
  registration: ExternalPluginRegistration,
  input: Omit<ExternalUnixSocketCallOptions, 'socketPath' | 'maxRequestBytes' | 'maxResponseBytes'>,
): ExternalUnixSocketCallOptions {
  if (registration.transport.kind !== 'unix_socket_jsonl')
    throw providerError('EXTERNAL_PLUGIN_TRANSPORT_MISMATCH', 'Expected Unix socket transport.', false);
  return {
    ...input,
    socketPath: registration.transport.socketPath,
    maxRequestBytes: registration.transport.maxRequestBytes,
    maxResponseBytes: registration.transport.maxResponseBytes,
  };
}

function managedSpec(registration: ExternalPluginRegistration): ManagedPluginProcessSpec {
  if (registration.transport.kind !== 'managed_cli_json')
    throw providerError('EXTERNAL_PLUGIN_TRANSPORT_MISMATCH', 'Expected managed CLI transport.', false);
  return {
    pluginId: registration.providerPluginId,
    runtimeExecutable: registration.transport.runtimeExecutable,
    runtimeArgs: registration.transport.runtimeArgs,
    helperPath: registration.transport.helperPath,
    cwd: registration.transport.cwd,
    requiredCapabilities: registration.transport.requiredCapabilities,
    timeoutMs: registration.transport.actionTimeoutMs,
    maxRequestBytes: registration.transport.maxRequestBytes,
    maxResponseBytes: registration.transport.maxResponseBytes,
  };
}

function providerActionTimeoutMs(
  registration: ExternalPluginRegistration,
  actionId: string,
  explicitTimeoutMs: number | undefined,
): number | undefined {
  if (explicitTimeoutMs !== undefined) return explicitTimeoutMs;
  if (actionId === 'manifest' || actionId === 'health') return registration.transport.healthTimeoutMs;
  return (
    registration.actions.find((action) => action.actionId === actionId)?.defaultTimeoutMs ??
    registration.transport.actionTimeoutMs
  );
}

function probeProvider(
  registration: ExternalPluginRegistration,
  requestId: string,
  method: 'manifest' | 'health',
  dependencies: ExternalPluginAdapterDependencies,
): Record<string, unknown> {
  if (registration.transport.kind === 'unix_socket_jsonl') {
    return (dependencies.probe ?? probeExternalUnixSocketSync)(
      socketCallOptions(registration, {
        requestId,
        method,
        timeoutMs: registration.transport.healthTimeoutMs,
      }),
    );
  }
  return (dependencies.managedProbe ?? executeManagedPluginProcessSync)(managedSpec(registration), {
    requestId,
    actionId: method,
    input: {},
    timeoutMs: registration.transport.healthTimeoutMs,
  });
}

async function callProvider(
  registration: ExternalPluginRegistration,
  requestId: string,
  actionId: string,
  args: Record<string, unknown>,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  dependencies: ExternalPluginAdapterDependencies,
): Promise<Record<string, unknown>> {
  if (registration.transport.kind === 'unix_socket_jsonl') {
    const isProviderMethod = actionId === 'manifest' || actionId === 'health';
    return await (dependencies.call ?? callExternalUnixSocket)(
      socketCallOptions(registration, {
        requestId,
        method: isProviderMethod ? actionId : 'execute',
        params: isProviderMethod ? undefined : { action: actionId, arguments: args },
        timeoutMs: providerActionTimeoutMs(registration, actionId, timeoutMs),
        signal,
      }),
    );
  }
  const descriptor = registration.actions.find((action) => action.actionId === actionId);
  return await (dependencies.managedCall ?? executeManagedPluginProcess)(managedSpec(registration), {
    requestId,
    actionId,
    input: args,
    timeoutMs: providerActionTimeoutMs(registration, actionId, timeoutMs),
    effectOutcomeOnTimeout: descriptor && !descriptor.readOnly ? 'outcome_unknown' : 'failed',
    signal,
  });
}

function externalProviderAuthorizationContext(
  registration: ExternalPluginRegistration,
): AssistantPluginAuthorizationContext {
  return {
    target: {
      kind: 'external-provider',
      id: registration.pluginId,
      identityFingerprint: registration.registrationFingerprint,
    },
    expiresInMinutes: 30 * 24 * 60,
  };
}

async function resolveExternalAuthorizationContext(
  registration: ExternalPluginRegistration,
  input: Parameters<NonNullable<AssistantPluginAdapter['resolveAuthorizationContext']>>[0],
  dependencies: ExternalPluginAdapterDependencies,
): Promise<AssistantPluginAuthorizationContext | undefined> {
  if (EXTERNAL_PROVIDER_LIFECYCLE_ACTIONS.has(input.actionId)) {
    return externalProviderAuthorizationContext(registration);
  }
  const providerPolicy = resolveExternalProviderPolicy(registration);
  if (!providerPolicy?.resolveAuthorizationContext) return undefined;
  return await providerPolicy.resolveAuthorizationContext(
    registration,
    input,
    externalProviderPolicyContext(registration, dependencies),
  );
}

function externalProviderPolicyContext(
  registration: ExternalPluginRegistration,
  dependencies: ExternalPluginAdapterDependencies,
): ExternalProviderPolicyContext {
  return {
    callProvider: (requestId, actionId, args, timeoutMs, signal) =>
      callProvider(registration, requestId, actionId, args, timeoutMs, signal, dependencies),
    verifyProviderIdentity: async (requestId, signal) => {
      const providerManifest = await callProvider(
        registration,
        requestId,
        'manifest',
        {},
        undefined,
        signal,
        dependencies,
      );
      parseProviderManifest(providerManifest, registration);
    },
    activateAndVerifyFrontmostApplication:
      dependencies.activateAndVerifyFrontmostApplication ?? activateAndVerifyFrontmostApplication,
  };
}

interface ExternalPluginAdapterSnapshot {
  registrationSetIdentity: string;
  adapters: readonly AssistantPluginAdapter[];
  byPluginId: ReadonlyMap<string, AssistantPluginAdapter>;
}

const externalPluginAdapterSnapshots = new Map<string, ExternalPluginAdapterSnapshot>();

function externalPluginAdapterSnapshot(controllerHome: string): ExternalPluginAdapterSnapshot {
  const registrationSetIdentity = externalPluginRegistrationSetIdentity(controllerHome);
  const cached = externalPluginAdapterSnapshots.get(controllerHome);
  if (cached?.registrationSetIdentity === registrationSetIdentity) return cached;

  const adapters = listExternalPluginRegistrations(controllerHome).map((registration) =>
    createExternalPluginAdapter(registration),
  );
  const snapshot: ExternalPluginAdapterSnapshot = {
    registrationSetIdentity,
    adapters,
    byPluginId: new Map(adapters.map((adapter) => [adapter.pluginId, adapter])),
  };
  externalPluginAdapterSnapshots.set(controllerHome, snapshot);
  return snapshot;
}

export function getExternalPluginAdapter(controllerHome: string, pluginId: string): AssistantPluginAdapter | undefined {
  return externalPluginAdapterSnapshot(controllerHome).byPluginId.get(pluginId);
}

export function listExternalPluginAdapters(controllerHome: string): AssistantPluginAdapter[] {
  return [...externalPluginAdapterSnapshot(controllerHome).adapters];
}

function isSocketUnavailableError(error: unknown): boolean {
  const code = error instanceof AssistantPluginError ? error.code : '';
  const message = error instanceof Error ? error.message : String(error);
  return (
    code === 'EXTERNAL_PLUGIN_SOCKET_UNAVAILABLE' ||
    /\b(EXTERNAL_PLUGIN_SOCKET_UNAVAILABLE|ENOENT|ECONNREFUSED)\b/i.test(message)
  );
}

const DEFAULT_AUTO_START_RETRY_DELAYS_MS = [200, 350, 500, 750] as const;

async function callProviderWithAutoStart(
  registration: ExternalPluginRegistration,
  requestId: string,
  actionId: string,
  args: Record<string, unknown>,
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  dependencies: ExternalPluginAdapterDependencies,
  autoStartState: { attempted: boolean },
  startProvider: (label: unknown, expectedProgram: unknown) => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  try {
    return await callProvider(registration, requestId, actionId, args, timeoutMs, signal, dependencies);
  } catch (error) {
    const bound = registration.lifecycle;
    if (
      autoStartState.attempted ||
      registration.transport.kind !== 'unix_socket_jsonl' ||
      !bound ||
      !isSocketUnavailableError(error)
    ) {
      throw error;
    }
    autoStartState.attempted = true;
    startProvider(bound.label, bound.expectedProgramContains);
    const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let lastError: unknown = error;
    for (const delayMs of DEFAULT_AUTO_START_RETRY_DELAYS_MS) {
      if (signal?.aborted) break;
      await sleep(delayMs);
      try {
        return await callProvider(registration, requestId, actionId, args, timeoutMs, signal, dependencies);
      } catch (retryError) {
        lastError = retryError;
        if (!isSocketUnavailableError(retryError)) {
          throw retryError;
        }
      }
    }
    throw lastError;
  }
}

export function createExternalPluginAdapter(
  registration: ExternalPluginRegistration,
  dependencies: ExternalPluginAdapterDependencies = {},
): AssistantPluginAdapter {
  const startProvider = dependencies.startVerifiedUserLaunchAgent ?? startVerifiedUserLaunchAgent;
  const stopProvider = dependencies.stopVerifiedUserLaunchAgent ?? stopVerifiedUserLaunchAgent;
  const restartProvider = dependencies.restartVerifiedUserLaunchAgent ?? restartVerifiedUserLaunchAgent;
  const now = dependencies.now ?? (() => new Date());
  const lifecycle = lifecyclePolicy(registration);

  return {
    pluginId: registration.pluginId,
    scope: registration.scope,
    exposure: registration.exposure === 'provider' ? 'internal' : 'product',
    resolveAuthorizationContext: (input) => resolveExternalAuthorizationContext(registration, input, dependencies),
    buildDiscoveryManifest(previousRevision = 0, previousUpdatedAt?: string): AssistantPluginManifest {
      const checkedAt = now().toISOString();
      const enabled = registration.enabled;
      return {
        schemaVersion: 1,
        manifestVersion: 1,
        revision: Math.max(previousRevision, 1),
        pluginId: registration.pluginId,
        provider: registration.provider,
        displayName: registration.displayName,
        pluginVersion: registration.pluginVersion,
        authority: {
          strategy: 'derived',
          duplicateStateAllowed: false,
          sourceOfTruth: [`controllerHome:system/plugins/external/registrations/${registration.pluginId}.json`],
        },
        enabled,
        lifecycle: {
          state: enabled ? 'enabled' : 'disabled',
          reason: enabled
            ? 'Discovery-only external provider manifest; live provider identity and health are verified before execution.'
            : 'External provider registration is disabled.',
        },
        health: {
          state: enabled ? 'degraded' : 'disabled',
          checkedAt,
          ready: false,
          probed: false,
          errors: [],
          warnings: enabled ? ['Live provider readiness is deferred until exact use.'] : [],
          details: { discoveryOnly: true, readinessDeferred: true },
        },
        permissions: structuredClone([...registration.permissions, ...lifecycle.permissions]),
        capabilities: structuredClone([...registration.capabilities, ...lifecycle.capabilities]),
        actions: structuredClone([...registration.actions, ...lifecycle.actions]),
        updatedAt: previousUpdatedAt ?? checkedAt,
      };
    },
    buildManifest(previousRevision = 0, previousUpdatedAt?: string): AssistantPluginManifest {
      const checkedAt = now().toISOString();
      if (!registration.enabled) {
        return {
          schemaVersion: 1,
          manifestVersion: 1,
          revision: Math.max(previousRevision, 1),
          pluginId: registration.pluginId,
          provider: registration.provider,
          displayName: registration.displayName,
          pluginVersion: registration.pluginVersion,
          authority: {
            strategy: 'derived',
            duplicateStateAllowed: false,
            sourceOfTruth: [`controllerHome:system/plugins/external/registrations/${registration.pluginId}.json`],
          },
          enabled: false,
          lifecycle: { state: 'disabled', reason: 'External provider registration is disabled.' },
          health: { state: 'disabled', checkedAt, ready: false, probed: false, errors: [], warnings: [] },
          permissions: structuredClone([...registration.permissions, ...lifecycle.permissions]),
          capabilities: structuredClone([...registration.capabilities, ...lifecycle.capabilities]),
          actions: structuredClone([...registration.actions, ...lifecycle.actions]),
          updatedAt: previousUpdatedAt ?? checkedAt,
        };
      }

      let providerManifest: ProviderManifest | undefined;
      let health: AssistantPluginHealth;
      try {
        providerManifest = parseProviderManifest(
          probeProvider(
            registration,
            `forge-manifest-${registration.pluginId}-${registration.revision}`,
            'manifest',
            dependencies,
          ),
          registration,
        );
        health = healthFromProvider(
          probeProvider(
            registration,
            `forge-health-${registration.pluginId}-${registration.revision}`,
            'health',
            dependencies,
          ),
          checkedAt,
        );
        if (providerManifest.version !== registration.pluginVersion) {
          health = {
            ...health,
            warnings: [
              ...health.warnings,
              `Provider version drift: registered ${registration.pluginVersion}, running ${providerManifest.version} (contract compatible).`,
            ].slice(0, 20),
            details: {
              ...(health.details ?? {}),
              registeredPluginVersion: registration.pluginVersion,
              runningPluginVersion: providerManifest.version,
            },
          };
        }
      } catch (error) {
        health = failedHealth(error, checkedAt);
      }
      const lifecycleState = health.ready ? 'enabled' : health.state === 'error' ? 'error' : 'degraded';
      return {
        schemaVersion: 1,
        manifestVersion: 1,
        revision: Math.max(previousRevision, 1),
        pluginId: registration.pluginId,
        provider: registration.provider,
        displayName: registration.displayName,
        pluginVersion: registration.pluginVersion,
        authority: {
          strategy: 'derived',
          duplicateStateAllowed: false,
          sourceOfTruth: [
            `controllerHome:system/plugins/external/registrations/${registration.pluginId}.json`,
            `external-provider:${registration.providerPluginId}@${registration.pluginVersion}`,
          ],
        },
        enabled: true,
        lifecycle: {
          state: lifecycleState,
          reason: health.ready
            ? 'External provider identity and health are ready.'
            : providerManifest
              ? 'External provider identity is valid but health is not ready.'
              : 'External provider identity/transport could not be verified.',
        },
        health,
        permissions: structuredClone([...registration.permissions, ...lifecycle.permissions]),
        capabilities: structuredClone([...registration.capabilities, ...lifecycle.capabilities]),
        actions: structuredClone([...registration.actions, ...lifecycle.actions]),
        updatedAt: previousUpdatedAt ?? checkedAt,
      };
    },
    async executeAction(input) {
      if (!registration.enabled)
        throw providerError('EXTERNAL_PLUGIN_DISABLED', `External provider ${registration.pluginId} is disabled.`);
      if (EXTERNAL_PROVIDER_LIFECYCLE_ACTIONS.has(input.actionId)) {
        const bound = registration.lifecycle;
        if (!bound)
          throw providerError(
            'EXTERNAL_PLUGIN_LIFECYCLE_NOT_CONFIGURED',
            `External provider ${registration.pluginId} has no verified lifecycle binding.`,
          );
        if (input.actionId === 'provider_start') return startProvider(bound.label, bound.expectedProgramContains);
        if (input.actionId === 'provider_stop') return stopProvider(bound.label, bound.expectedProgramContains);
        return restartProvider(bound.label, bound.expectedProgramContains);
      }
      const autoStartState = { attempted: false };
      if (input.providerIdentityPrevalidated !== true) {
        const providerManifest = await callProviderWithAutoStart(
          registration,
          `${input.requestId}:manifest`,
          'manifest',
          {},
          undefined,
          input.signal,
          dependencies,
          autoStartState,
          startProvider,
        );
        parseProviderManifest(providerManifest, registration);
      }
      const providerPolicy = resolveExternalProviderPolicy(registration);
      if (providerPolicy?.executeAction) {
        const policyResult = await providerPolicy.executeAction(
          input,
          externalProviderPolicyContext(registration, dependencies),
        );
        if (policyResult.handled) return policyResult.result ?? {};
      }

      return await callProviderWithAutoStart(
        registration,
        input.requestId,
        input.actionId,
        input.args,
        input.timeoutMs,
        input.signal,
        dependencies,
        autoStartState,
        startProvider,
      );
    },
    shouldRefreshManifestAfterAction(actionId) {
      return EXTERNAL_PROVIDER_LIFECYCLE_ACTIONS.has(actionId);
    },
  };
}
