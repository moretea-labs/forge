import { controllerSystemRoot } from '../../effects/controller-home';
import type {
  AssistantPluginActionDescriptor,
  AssistantPluginActionExecutionInput,
  AssistantPluginAdapter,
  AssistantPluginCapability,
  AssistantPluginManifest,
  AssistantPluginPermissionScope,
} from './types';
import { AssistantPluginError } from './errors';
import {
  listPluginCapabilityAuthorizations,
  pluginCapabilityAuthorizationOwnerScope,
  revokePluginCapabilityAuthorization,
} from './capability-authorization-grants';
import {
  disableExternalPluginRegistration,
  enableExternalPluginRegistration,
  getExternalPluginRegistration,
  installExternalPluginRegistration,
  listExternalPluginRegistrations,
  previewExternalPluginRegistration,
  removeExternalPluginRegistration,
  type ExternalPluginRegistrationInput,
} from './external-registration';
import { getExternalPluginAdapter } from './external-adapter';
import { FIRST_PARTY_CORE_ADAPTERS } from './first-party-core';
import {
  applyFirstPartyPluginStateOverride,
  getFirstPartyPluginOverride,
  readFirstPartyPluginState,
  setFirstPartyPluginEnabled,
} from './first-party-state';
import { iosAgentDeviceStatus } from './ios-agent-device';
import { iosPhysicalDeviceStatus } from './ios-physical-device';
import {
  deriveEffectivePluginHealthState,
  derivePluginReadiness,
  getCachedPluginReadiness,
  getPluginCircuitState,
  recordPluginProbeObservation,
} from './readiness';
import { listAllActiveExecutionLeases } from '../resources/leases/store';
import { getResourceSchedulerTelemetry } from '../resources/leases/task-scheduler';
import { inspectRepositoryForgeConfigGitPolicy, readIosWorkflowConfig } from '../safe-tooling/ios-workflow-config';

const PLUGIN_ID = 'plugin_management';

function listFirstPartyPluginAdapters(): readonly AssistantPluginAdapter[] {
  return [...FIRST_PARTY_CORE_ADAPTERS, pluginManagementAdapter];
}

function getFirstPartyPluginAdapter(pluginId: string): AssistantPluginAdapter | undefined {
  return pluginId === PLUGIN_ID
    ? pluginManagementAdapter
    : FIRST_PARTY_CORE_ADAPTERS.find((adapter) => adapter.pluginId === pluginId);
}
const CONTROLLER_PLUGIN_GRANT_SCOPE = 'controller:global';

function now(): string {
  return new Date().toISOString();
}
function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${field} is required.`);
  }
  return value.trim();
}
function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
function expectedRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'expected_revision must be a non-negative integer.',
    );
  }
  return value;
}
function registrationInput(value: unknown): ExternalPluginRegistrationInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'registration must be an object.');
  }
  return value as ExternalPluginRegistrationInput;
}

function buildFirstPartyManifestView(
  input: AssistantPluginActionExecutionInput,
  pluginId: string,
  repoRoot: string,
  options: { probe?: boolean } = {},
): AssistantPluginManifest | undefined {
  const adapter = getFirstPartyPluginAdapter(pluginId);
  if (!adapter) return undefined;
  const controllerScoped = (adapter.scope ?? 'repository') === 'controller';
  const manifestRoot = controllerScoped ? controllerSystemRoot(input.controllerHome) : repoRoot;
  const builder =
    options.probe === true ? adapter.buildManifest : (adapter.buildDiscoveryManifest ?? adapter.buildManifest);
  const built = builder(0, undefined, manifestRoot, {
    controllerHome: input.controllerHome,
    repoId: controllerScoped ? CONTROLLER_PLUGIN_GRANT_SCOPE : input.repoId,
    repoRoot: manifestRoot,
    controllerScoped,
  });
  return applyFirstPartyPluginStateOverride(input.controllerHome, built);
}

function permissions(): AssistantPluginPermissionScope[] {
  return [
    {
      scope: 'external-plugins.read',
      mode: 'read',
      description: 'Read and validate external plugin registrations.',
      granted: true,
      required: true,
    },
    {
      scope: 'external-plugins.write',
      mode: 'write',
      description: 'Install, update, and disable validated external plugin registrations.',
      granted: true,
      required: true,
    },
    {
      scope: 'external-plugins.remove',
      mode: 'write',
      description: 'Remove one external plugin registration after strong confirmation.',
      granted: true,
      required: true,
    },
    {
      scope: 'first-party-plugins.read',
      mode: 'read',
      description: 'Inspect unified first-party plugin health, capabilities, and Apple development readiness.',
      granted: true,
      required: true,
    },
    {
      scope: 'first-party-plugins.write',
      mode: 'write',
      description: 'Enable or disable non-core first-party plugins through controller authority.',
      granted: true,
      required: true,
    },
    {
      scope: 'plugin-authorizations.read',
      mode: 'read',
      description: 'List reusable plugin capability authorizations owned by the current principal.',
      granted: true,
      required: true,
    },
    {
      scope: 'plugin-authorizations.revoke',
      mode: 'write',
      description: 'Revoke one reusable plugin capability authorization owned by the current principal.',
      granted: true,
      required: true,
    },
  ];
}

function capabilities(): AssistantPluginCapability[] {
  return [
    {
      capabilityId: 'unified-plugin-inventory-and-lifecycle',
      title: 'Unified Plugin Inventory & Lifecycle Management',
      description:
        'List, diagnose, enable/disable first-party plugins, and aggregate Apple/iOS development readiness across plugins and resource scheduling.',
      scopes: ['first-party-plugins.read', 'first-party-plugins.write', 'external-plugins.read'],
      actions: ['list_plugins', 'diagnose_plugin', 'set_first_party_plugin_enabled', 'apple_development_overview'],
    },
    {
      capabilityId: 'external-plugin-registration-management',
      title: 'External Plugin Registration Management',
      description:
        'Preview, install/update, inspect, enable, disable, and remove external provider registrations through the canonical validation authority.',
      scopes: ['external-plugins.read', 'external-plugins.write', 'external-plugins.remove'],
      actions: [
        'list_registrations',
        'get_registration',
        'preview_registration',
        'install_registration',
        'enable_registration',
        'disable_registration',
        'remove_registration',
      ],
    },
    {
      capabilityId: 'plugin-capability-authorization-management',
      title: 'Plugin Capability Authorization Management',
      description:
        'List and revoke persistent exact-target plugin capability authorizations for the current principal.',
      scopes: ['plugin-authorizations.read', 'plugin-authorizations.revoke'],
      actions: ['list_capability_authorizations', 'revoke_capability_authorization'],
    },
  ];
}

const registrationProperty = {
  type: 'object',
  description:
    'ExternalPluginRegistrationInput. Canonical Forge validation rejects invalid identity, transport, lifecycle, permissions, capabilities, and actions.',
};
function actions(): AssistantPluginActionDescriptor[] {
  return [
    {
      actionId: 'list_plugins',
      title: 'List unified plugins',
      description:
        'List first-party and external plugins with unified lifecycle, health, capability, and override state.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 15_000,
      cancellable: true,
      idempotent: true,
      scopes: ['first-party-plugins.read', 'external-plugins.read'],
      resourceClaims: [{ resource: 'provider-state', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['all', 'first_party', 'external'] },
          plugin_id: { type: 'string' },
          include_internal: { type: 'boolean' },
          probe: { type: 'boolean' },
          repo_root: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'diagnose_plugin',
      title: 'Diagnose plugin',
      description:
        'Return comprehensive diagnostics for any first-party or external plugin, including health, permissions, authorizations, and Apple/scheduler state when applicable.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 15_000,
      cancellable: true,
      idempotent: true,
      scopes: ['first-party-plugins.read', 'external-plugins.read', 'plugin-authorizations.read'],
      resourceClaims: [{ resource: 'provider-state', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          plugin_id: { type: 'string' },
          repo_root: { type: 'string' },
          action_id: { type: 'string' },
          target_id: { type: 'string' },
        },
        required: ['plugin_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'set_first_party_plugin_enabled',
      title: 'Enable or disable first-party plugin',
      description:
        'Enable or disable a first-party plugin (excluding plugin_management itself) via canonical controller state.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['first-party-plugins.write'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          plugin_id: { type: 'string' },
          enabled: { type: 'boolean' },
          reason: { type: 'string' },
          expected_revision: { type: 'number' },
        },
        required: ['plugin_id', 'enabled'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'apple_development_overview',
      title: 'Apple/iOS development overview',
      description:
        'Aggregate Apple/iOS capabilities across Xcode/Simulator, CoreDevice physical iPhone, agent-device, App Store Connect, active leases, resource scheduler telemetry, and .forge/ Git config policy.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 20_000,
      cancellable: true,
      idempotent: true,
      scopes: ['first-party-plugins.read'],
      resourceClaims: [{ resource: 'provider-state', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          repo_root: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_registrations',
      title: 'List external plugin registrations',
      description: 'List canonical installed external plugin registrations.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['external-plugins.read'],
      resourceClaims: [{ resource: 'provider-state', mode: 'read' }],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'get_registration',
      title: 'Get external plugin registration',
      description: 'Read one canonical external plugin registration.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['external-plugins.read'],
      resourceClaims: [{ resource: 'provider-state', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: { plugin_id: { type: 'string' } },
        required: ['plugin_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'preview_registration',
      title: 'Preview external plugin registration',
      description: 'Validate registration input and return its canonical fingerprint/revision plan without mutation.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['external-plugins.read'],
      resourceClaims: [{ resource: 'provider-state', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: { registration: registrationProperty },
        required: ['registration'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'install_registration',
      title: 'Install or update external plugin registration',
      description: 'Install/update through installExternalPluginRegistration with revision guarding.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['external-plugins.write'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: { registration: registrationProperty, expected_revision: { type: 'number' } },
        required: ['registration'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'enable_registration',
      title: 'Enable external plugin registration',
      description: 'Re-enable one installed registration while preserving its audited identity, permissions, and revision history.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['external-plugins.write'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: { plugin_id: { type: 'string' }, expected_revision: { type: 'number' } },
        required: ['plugin_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'disable_registration',
      title: 'Disable external plugin registration',
      description: 'Disable one installed registration while preserving its audited identity and revision history.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['external-plugins.write'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: { plugin_id: { type: 'string' }, expected_revision: { type: 'number' } },
        required: ['plugin_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'remove_registration',
      title: 'Remove external plugin registration',
      description: 'Explicitly remove one canonical external provider registration.',
      readOnly: false,
      risk: 'destructive',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'remove-external-plugin-registration',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['external-plugins.remove'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: { plugin_id: { type: 'string' }, expected_revision: { type: 'number' } },
        required: ['plugin_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_capability_authorizations',
      title: 'List plugin capability authorizations',
      description:
        'List persistent exact-target plugin capability authorizations owned by the current principal; grants owned by other principals are not returned. Optional filters keep native settings views bounded.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['plugin-authorizations.read'],
      resourceClaims: [{ resource: 'provider-state', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          plugin_id: { type: 'string', minLength: 1, maxLength: 64 },
          active_only: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'revoke_capability_authorization',
      title: 'Revoke plugin capability authorization',
      description: 'Revoke one persistent exact-target plugin capability authorization owned by the current principal.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['plugin-authorizations.revoke'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: { grant_id: { type: 'string' }, reason: { type: 'string' } },
        required: ['grant_id', 'reason'],
        additionalProperties: false,
      },
    },
  ];
}

export function buildPluginManagementManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
): AssistantPluginManifest {
  return {
    schemaVersion: 1,
    manifestVersion: 1,
    revision: Math.max(1, previousRevision || 1),
    pluginId: PLUGIN_ID,
    provider: 'forge-controller',
    displayName: 'Forge Plugin Management',
    pluginVersion: '1.1.0',
    authority: {
      strategy: 'derived',
      duplicateStateAllowed: false,
      sourceOfTruth: [
        'controller-home:plugins/first-party-state.json',
        'controller-home:plugins/external/registrations',
        'controller-home:system/authorization-grants/grants.json',
      ],
    },
    enabled: true,
    lifecycle: {
      state: 'enabled',
      reason: 'Unified first-party and external plugin management authority is available.',
    },
    health: { state: 'ready', checkedAt: now(), ready: true, probed: true, errors: [], warnings: [] },
    permissions: permissions(),
    capabilities: capabilities(),
    actions: actions(),
    updatedAt: previousUpdatedAt ?? now(),
  };
}

function resolveDiagnosticReadiness(input: {
  readinessScope: string;
  pluginId: string;
  manifest: AssistantPluginManifest;
  circuit: ReturnType<typeof getPluginCircuitState>;
  targetId?: string;
  actionId?: string;
}) {
  const { readinessScope, pluginId, manifest, circuit, targetId, actionId } = input;
  if (circuit.allowProbe) {
    const observed = recordPluginProbeObservation({ scopeKey: readinessScope, manifest, targetKey: targetId });
    if (!actionId) return observed;
    const actionView = derivePluginReadiness(manifest, {
      targetId,
      actionId,
      source: observed.freshness.source,
      circuitBreaker: observed.circuitBreaker ?? circuit,
    });
    return actionView.actionReadiness ? { ...observed, actionReadiness: actionView.actionReadiness } : observed;
  }

  const cached = getCachedPluginReadiness(readinessScope, pluginId, targetId);
  if (!cached) {
    return derivePluginReadiness(manifest, { targetId, actionId, circuitBreaker: circuit });
  }
  const withCircuit = { ...cached, circuitBreaker: cached.circuitBreaker ?? circuit };
  if (!actionId) return withCircuit;
  if (withCircuit.actionReadiness?.[actionId]) return withCircuit;
  const actionState: 'ready' | 'degraded' | 'unprobed' | 'blocked' =
    withCircuit.failureKind === 'none'
      ? 'ready'
      : withCircuit.failureKind === 'unprobed'
        ? 'unprobed'
        : withCircuit.failureKind === 'authorization_required' || withCircuit.failureKind === 'authorization_expired'
          ? 'blocked'
          : 'degraded';
  return {
    ...withCircuit,
    actionReadiness: {
      [actionId]: {
        state: actionState,
        ...(withCircuit.summaryReason ? { reason: withCircuit.summaryReason } : {}),
        ...(targetId ? { targetId } : {}),
      },
    },
  };
}

function appleDiagnosticsSummary(controllerHome: string, repoRoot: string) {
  const activeIosLeases = listAllActiveExecutionLeases(controllerHome).filter((lease) =>
    lease.resourceKey.startsWith('host-service:ios'),
  );
  return {
    physicalDevice: iosPhysicalDeviceStatus(),
    agentDevice: iosAgentDeviceStatus({ repoRoot }),
    activeIosLeases: activeIosLeases.map((lease) => ({
      leaseId: lease.leaseId,
      repoId: lease.repoId,
      resourceKey: lease.resourceKey,
      mode: lease.mode,
      ownerJobId: lease.ownerJobId,
      expiresAt: lease.expiresAt,
    })),
    resourceScheduler: getResourceSchedulerTelemetry(controllerHome),
    workflowConfig: readIosWorkflowConfig(repoRoot),
    gitConfigPolicy: inspectRepositoryForgeConfigGitPolicy(repoRoot),
  };
}

export async function executePluginManagementAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  switch (input.actionId) {
    case 'list_plugins': {
      const kind = optionalString(input.args.kind) ?? 'all';
      if (!['all', 'first_party', 'external'].includes(kind)) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'kind must be all, first_party, or external.');
      }
      const pluginIdFilter = optionalString(input.args.plugin_id);
      const includeInternal = input.args.include_internal === true;
      const probe = input.args.probe === true;
      const repoRoot = optionalString(input.args.repo_root) ?? input.repoRoot;
      const firstPartyState = readFirstPartyPluginState(input.controllerHome);

      const firstPartyEntries =
        kind === 'external'
          ? []
          : listFirstPartyPluginAdapters()
              .filter((adapter) => {
                if (pluginIdFilter && adapter.pluginId !== pluginIdFilter) return false;
                if (!includeInternal && !pluginIdFilter && adapter.exposure === 'internal') return false;
                return true;
              })
              .map((adapter) => {
                const manifest = buildFirstPartyManifestView(input, adapter.pluginId, repoRoot, { probe })!;
                const override = firstPartyState.plugins[adapter.pluginId];
                const readinessScope = `${input.controllerHome}:${input.repoId}`;
                const readiness = probe
                  ? recordPluginProbeObservation({ scopeKey: readinessScope, manifest })
                  : (getCachedPluginReadiness(readinessScope, manifest.pluginId) ??
                    derivePluginReadiness(manifest, { source: 'discovery' }));
                return {
                  kind: 'first_party' as const,
                  pluginId: manifest.pluginId,
                  displayName: manifest.displayName,
                  provider: manifest.provider,
                  scope: adapter.scope ?? 'repository',
                  repositorySurface: adapter.repositorySurface === true,
                  exposure: adapter.exposure ?? 'product',
                  enabled: manifest.enabled,
                  lifecycle: manifest.lifecycle,
                  health: manifest.health,
                  healthState: deriveEffectivePluginHealthState(manifest, readiness),
                  readiness,
                  capabilityIds: manifest.capabilities.map((cap) => cap.capabilityId),
                  actionCount: manifest.actions.length,
                  override: override ?? null,
                };
              });

      const externalEntries =
        kind === 'first_party'
          ? []
          : listExternalPluginRegistrations(input.controllerHome)
              .filter((reg) => {
                if (pluginIdFilter && reg.pluginId !== pluginIdFilter) return false;
                if (!includeInternal && !pluginIdFilter && reg.exposure === 'provider') return false;
                return true;
              })
              .map((reg) => {
                const externalAdapter = getExternalPluginAdapter(input.controllerHome, reg.pluginId);
                const manifest = probe
                  ? externalAdapter?.buildManifest(reg.revision, reg.updatedAt, repoRoot)
                  : (externalAdapter?.buildDiscoveryManifest?.(reg.revision, reg.updatedAt, repoRoot) ??
                    externalAdapter?.buildManifest(reg.revision, reg.updatedAt, repoRoot));
                const lifecycleState = reg.enabled ? 'enabled' : 'disabled';
                const effectiveHealth = manifest?.health ?? {
                  state: reg.enabled ? ('ready' as const) : ('disabled' as const),
                  checkedAt: now(),
                  ready: reg.enabled,
                  probed: false,
                  errors: [],
                  warnings: [],
                };
                const readinessScope = `${input.controllerHome}:${input.repoId}`;
                const readiness = manifest
                  ? probe
                    ? recordPluginProbeObservation({ scopeKey: readinessScope, manifest })
                    : (getCachedPluginReadiness(readinessScope, reg.pluginId) ??
                      derivePluginReadiness(manifest, { source: 'discovery' }))
                  : {
                      installation: reg.enabled ? ('enabled' as const) : ('disabled' as const),
                      provider: 'unprobed' as const,
                      authorization: 'unverified' as const,
                      resource: 'unprobed' as const,
                      failureKind: reg.enabled ? ('unprobed' as const) : ('disabled' as const),
                      freshness: {
                        checkedAt: effectiveHealth.checkedAt,
                        ttlMs: 300_000,
                        stale: false,
                        source: 'discovery' as const,
                      },
                    };
                return {
                  kind: 'external' as const,
                  pluginId: reg.pluginId,
                  displayName: reg.displayName,
                  provider: reg.provider,
                  scope: reg.scope ?? 'repository',
                  repositorySurface: false,
                  exposure: reg.exposure === 'provider' ? 'internal' : 'product',
                  enabled: reg.enabled,
                  lifecycle: manifest?.lifecycle ?? { state: lifecycleState },
                  health: effectiveHealth,
                  healthState: manifest
                    ? deriveEffectivePluginHealthState(manifest, readiness)
                    : reg.enabled
                      ? ('unprobed' as const)
                      : ('disabled' as const),
                  readiness,
                  capabilityIds: reg.capabilities.map((cap) => cap.capabilityId),
                  actionCount: reg.actions.length,
                  revision: reg.revision,
                };
              });

      const plugins = [...firstPartyEntries, ...externalEntries].sort((left, right) =>
        left.pluginId.localeCompare(right.pluginId),
      );
      return {
        plugins,
        firstPartyStateRevision: firstPartyState.revision,
        counts: {
          total: plugins.length,
          firstParty: firstPartyEntries.length,
          external: externalEntries.length,
          enabled: plugins.filter((item) => item.enabled).length,
          disabled: plugins.filter((item) => !item.enabled).length,
          ready: plugins.filter((item) => item.readiness.failureKind === 'none').length,
          unprobed: plugins.filter((item) => item.readiness.failureKind === 'unprobed').length,
          resourceOffline: plugins.filter((item) => item.readiness.failureKind === 'resource_offline').length,
          authorizationRequired: plugins.filter(
            (item) =>
              item.readiness.failureKind === 'authorization_required' ||
              item.readiness.failureKind === 'authorization_expired',
          ).length,
          providerFailure: plugins.filter((item) => item.readiness.failureKind === 'provider_failure').length,
          degraded: plugins.filter(
            (item) =>
              item.readiness.failureKind !== 'none' &&
              item.readiness.failureKind !== 'unprobed' &&
              item.readiness.failureKind !== 'disabled',
          ).length,
        },
      };
    }
    case 'diagnose_plugin': {
      const pluginId = requiredString(input.args.plugin_id, 'plugin_id');
      const repoRoot = optionalString(input.args.repo_root) ?? input.repoRoot;
      const actionId = optionalString(input.args.action_id);
      const targetId = optionalString(input.args.target_id);
      const readinessScope = `${input.controllerHome}:${input.repoId}`;
      const circuit = getPluginCircuitState(readinessScope, pluginId, targetId);
      const ownerScope = pluginCapabilityAuthorizationOwnerScope(input.origin);
      const authorizations = listPluginCapabilityAuthorizations(input.controllerHome, ownerScope).filter(
        (grant) => grant.pluginId === pluginId,
      );

      const firstPartyAdapter = getFirstPartyPluginAdapter(pluginId);
      if (firstPartyAdapter) {
        const manifest = buildFirstPartyManifestView(input, pluginId, repoRoot, { probe: circuit.allowProbe })!;
        const finalReadiness = resolveDiagnosticReadiness({
          readinessScope,
          pluginId,
          manifest,
          circuit,
          targetId,
          actionId,
        });
        const override = getFirstPartyPluginOverride(input.controllerHome, pluginId);
        const includeApple = pluginId === 'ios' || pluginId === 'app_store_connect' || pluginId === 'computer';
        return {
          pluginId,
          kind: 'first_party',
          found: true,
          scope: firstPartyAdapter.scope ?? 'repository',
          repositorySurface: firstPartyAdapter.repositorySurface === true,
          exposure: firstPartyAdapter.exposure ?? 'product',
          override: override ?? null,
          manifest,
          readiness: finalReadiness,
          rootCause: {
            failureKind: finalReadiness.failureKind,
            reason: finalReadiness.summaryReason ?? null,
            circuitBreaker: finalReadiness.circuitBreaker ?? circuit,
          },
          authorizations,
          ...(includeApple ? { appleDiagnostics: appleDiagnosticsSummary(input.controllerHome, repoRoot) } : {}),
        };
      }

      const registration = getExternalPluginRegistration(input.controllerHome, pluginId);
      if (!registration) {
        throw new AssistantPluginError('PLUGIN_NOT_FOUND', `Plugin "${pluginId}" was not found.`, {
          retryable: false,
        });
      }
      const externalAdapter = getExternalPluginAdapter(input.controllerHome, pluginId);
      const manifest = circuit.allowProbe
        ? externalAdapter?.buildManifest(registration.revision, registration.updatedAt, repoRoot)
        : (externalAdapter?.buildDiscoveryManifest?.(registration.revision, registration.updatedAt, repoRoot) ??
          externalAdapter?.buildManifest(registration.revision, registration.updatedAt, repoRoot));
      const finalReadiness = manifest
        ? resolveDiagnosticReadiness({
            readinessScope,
            pluginId,
            manifest,
            circuit,
            targetId,
            actionId,
          })
        : undefined;
      return {
        pluginId,
        kind: 'external',
        found: true,
        scope: registration.scope ?? 'repository',
        exposure: registration.exposure ?? 'product',
        registration,
        manifest: manifest ?? null,
        readiness: finalReadiness ?? null,
        rootCause: finalReadiness
          ? {
              failureKind: finalReadiness.failureKind,
              reason: finalReadiness.summaryReason ?? null,
              circuitBreaker: finalReadiness.circuitBreaker ?? circuit,
            }
          : null,
        authorizations,
      };
    }
    case 'set_first_party_plugin_enabled': {
      const pluginId = requiredString(input.args.plugin_id, 'plugin_id');
      if (typeof input.args.enabled !== 'boolean') {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'enabled must be a boolean.');
      }
      const updated = setFirstPartyPluginEnabled(input.controllerHome, pluginId, input.args.enabled, {
        reason: optionalString(input.args.reason),
        expectedRevision: expectedRevision(input.args.expected_revision),
        knownPluginIds: listFirstPartyPluginAdapters().map((adapter) => adapter.pluginId),
      });
      return { ...updated };
    }
    case 'apple_development_overview': {
      const repoRoot = optionalString(input.args.repo_root) ?? input.repoRoot;
      const iosManifest = buildFirstPartyManifestView(input, 'ios', repoRoot);
      const appStoreConnectManifest = buildFirstPartyManifestView(input, 'app_store_connect', repoRoot);
      const diagnostics = appleDiagnosticsSummary(input.controllerHome, repoRoot);
      return {
        ios: iosManifest
          ? {
              enabled: iosManifest.enabled,
              lifecycle: iosManifest.lifecycle,
              health: iosManifest.health,
              capabilities: iosManifest.capabilities,
              actions: iosManifest.actions.map((action) => action.actionId),
            }
          : null,
        appStoreConnect: appStoreConnectManifest
          ? {
              enabled: appStoreConnectManifest.enabled,
              lifecycle: appStoreConnectManifest.lifecycle,
              health: appStoreConnectManifest.health,
            }
          : null,
        ...diagnostics,
      };
    }
    case 'list_registrations':
      return { registrations: listExternalPluginRegistrations(input.controllerHome) };
    case 'get_registration': {
      const pluginId = requiredString(input.args.plugin_id, 'plugin_id');
      const registration = getExternalPluginRegistration(input.controllerHome, pluginId);
      if (!registration) {
        throw new AssistantPluginError(
          'PLUGIN_EXTERNAL_REGISTRATION_NOT_FOUND',
          `External plugin registration ${pluginId} was not found.`,
          { retryable: false },
        );
      }
      return { registration };
    }
    case 'preview_registration':
      return {
        preview: previewExternalPluginRegistration(input.controllerHome, registrationInput(input.args.registration)),
      };
    case 'install_registration':
      return {
        registration: installExternalPluginRegistration(
          input.controllerHome,
          registrationInput(input.args.registration),
          { expectedRevision: expectedRevision(input.args.expected_revision) },
        ),
      };
    case 'enable_registration':
      return {
        registration: enableExternalPluginRegistration(
          input.controllerHome,
          requiredString(input.args.plugin_id, 'plugin_id'),
          { expectedRevision: expectedRevision(input.args.expected_revision) },
        ),
      };
    case 'disable_registration':
      return {
        registration: disableExternalPluginRegistration(
          input.controllerHome,
          requiredString(input.args.plugin_id, 'plugin_id'),
          { expectedRevision: expectedRevision(input.args.expected_revision) },
        ),
      };
    case 'remove_registration':
      return {
        removed: removeExternalPluginRegistration(
          input.controllerHome,
          requiredString(input.args.plugin_id, 'plugin_id'),
          { expectedRevision: expectedRevision(input.args.expected_revision) },
        ),
      };
    case 'list_capability_authorizations': {
      const pluginId =
        input.args.plugin_id === undefined ? undefined : requiredString(input.args.plugin_id, 'plugin_id');
      const activeOnly = input.args.active_only === true;
      const limit = input.args.limit;
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100)) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'limit must be an integer between 1 and 100.');
      }
      const authorizations = listPluginCapabilityAuthorizations(
        input.controllerHome,
        pluginCapabilityAuthorizationOwnerScope(input.origin),
      ).filter(
        (grant) =>
          (!pluginId || grant.pluginId === pluginId) &&
          (!activeOnly || (!grant.revokedAt && Date.parse(grant.expiresAt) > Date.now())),
      );
      return {
        authorizations: limit === undefined ? authorizations : authorizations.slice(0, limit),
        totalCount: authorizations.length,
        truncated: limit !== undefined && authorizations.length > limit,
      };
    }
    case 'revoke_capability_authorization':
      return {
        authorization: revokePluginCapabilityAuthorization(input.controllerHome, {
          grantId: requiredString(input.args.grant_id, 'grant_id'),
          ownerScope: pluginCapabilityAuthorizationOwnerScope(input.origin),
          reason: requiredString(input.args.reason, 'reason'),
        }),
      };
    default:
      throw new AssistantPluginError(
        'PLUGIN_ACTION_NOT_SUPPORTED',
        `${PLUGIN_ID}/${input.actionId} is not supported.`,
        {
          retryable: false,
        },
      );
  }
}

function affectedPluginIdsAfterAction(actionId: string, result: Record<string, unknown>): string[] {
  if (actionId === 'set_first_party_plugin_enabled') {
    const id = typeof result.pluginId === 'string' && result.pluginId.trim() ? result.pluginId.trim() : undefined;
    return id ? [id] : [];
  }
  if (!['install_registration', 'enable_registration', 'disable_registration', 'remove_registration'].includes(actionId)) return [];
  const value = (result.registration ?? result.removed) as { pluginId?: unknown } | undefined;
  return typeof value?.pluginId === 'string' && value.pluginId.trim() ? [value.pluginId.trim()] : [];
}

export const pluginManagementAdapter = {
  pluginId: PLUGIN_ID,
  scope: 'controller' as const,
  buildManifest: buildPluginManagementManifest,
  executeAction: executePluginManagementAction,
  affectedPluginIdsAfterAction,
};
