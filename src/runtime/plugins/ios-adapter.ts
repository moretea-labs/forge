import { existsSync } from 'node:fs';
import { join } from 'path';
import type { RepositoryRecord } from '../../core/repository/types';
import { repositoryControllerRoot } from '../../effects/controller-home';
import { claimsConflict, iosSimulatorResourceKey, IOS_SIMULATOR_TEST_RESOURCE } from '../resources/claims/conflicts';
import { listConflictingResourceLeases } from '../resources/leases/store';
import {
  iosAppBuild,
  iosAppInstall,
  iosAppLaunch,
  iosAppPreflightCheck,
  iosXcodeTest,
  iosDevelopmentPlatform,
  iosProjectDiscover,
  iosSchemesList,
  iosSimulatorBoot,
  iosSimulatorScreenshot,
  iosSimulatorsList,
  iosSmokeReview,
  iosXcodeStatus,
  iosXcodeStatusSnapshot,
} from '../safe-tooling/ios-development';
import type {
  AssistantPluginActionDescriptor,
  AssistantPluginActionExecutionInput,
  AssistantPluginCapability,
  AssistantPluginHealth,
  AssistantPluginManifest,
  AssistantPluginPermissionScope,
} from './types';
import { AssistantPluginError } from './errors';
import { readControllerPluginConfig } from './config-store';
import { inspectRepositoryForgeConfigGitPolicy, readIosWorkflowConfig } from '../safe-tooling/ios-workflow-config';
import { recordIosTestEvidenceOwner } from '../control-plane/generated-cache-retention';
import {
  executeIosAgentDeviceAction,
  iosAgentDeviceActions,
  iosAgentDeviceCapabilities,
  iosAgentDeviceStatus,
  isIosAgentDeviceAction,
} from './ios-agent-device';
import { iosPhysicalDeviceStatus, isIosPhysicalDeviceAction } from './ios-physical-device';

const IOS_PLUGIN_ID = 'ios';

function resolveAppStoreConnectXcodeAuthenticationReference(
  _repoRoot: string,
  controllerHome: string,
  _repoId: string,
): { privateKeyPath: string; keyId: string; issuerId: string } {
  const config =
    readControllerPluginConfig<{
      enabled?: boolean;
      provider?: string;
      privateKeyPath?: string;
      keyId?: string;
      issuerId?: string;
    }>(controllerHome, 'app_store_connect') ?? {};
  if (!config.enabled) {
    throw new AssistantPluginError('PLUGIN_DISABLED', 'App Store Connect is disabled for this controller.', {
      retryable: false,
    });
  }
  if (config.provider !== 'app-store-connect-api') {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'Xcode provisioning requires the App Store Connect API provider.',
      { retryable: false },
    );
  }
  const envValue = (name: string): string | undefined => {
    const raw = process.env[name]?.trim();
    return raw ? raw : undefined;
  };
  const privateKeyPath = envValue('FORGE_ASC_PRIVATE_KEY_PATH') ?? config.privateKeyPath;
  const keyId = envValue('FORGE_ASC_KEY_ID') ?? config.keyId;
  const issuerId = envValue('FORGE_ASC_ISSUER_ID') ?? config.issuerId;
  if (!privateKeyPath) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'Xcode provisioning requires a file-backed App Store Connect private key path; inline key material is not accepted for this path.',
      { retryable: false },
    );
  }
  if (!existsSync(privateKeyPath)) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'Configured App Store Connect private key path does not exist.',
      { retryable: false },
    );
  }
  if (!keyId || !issuerId) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'App Store Connect key id and issuer id are required for Xcode provisioning.',
      { retryable: false },
    );
  }
  return { privateKeyPath, keyId, issuerId };
}

function now(): string {
  return new Date().toISOString();
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function repositoryFromInput(input: AssistantPluginActionExecutionInput): RepositoryRecord {
  return {
    repoId: input.repoId,
    canonicalRoot: input.repoRoot,
    activeCheckoutId: 'active',
  } as RepositoryRecord;
}

function controllerArtifactRoot(input: AssistantPluginActionExecutionInput): string {
  return join(repositoryControllerRoot(input.controllerHome, input.repoId), 'artifacts', 'ios');
}

function iosWorkflowConfigFor(input: AssistantPluginActionExecutionInput) {
  const result = readIosWorkflowConfig(input.repoRoot);
  if (!result.ready) {
    throw new AssistantPluginError(
      result.error.code,
      'Invalid Forge iOS workflow config at ' + result.path + ': ' + result.error.message,
      { retryable: false, details: { path: result.path } },
    );
  }
  return result.config;
}

function userFacingIosStatus(repoRoot: string): Record<string, unknown> {
  const xcode = iosXcodeStatusSnapshot().status;
  const discovery = iosProjectDiscover({
    repoId: 'probe',
    canonicalRoot: repoRoot,
    activeCheckoutId: 'active',
  } as RepositoryRecord);
  if (xcode && 'ready' in xcode && !xcode.ready && 'error' in xcode) {
    return { status: 'not_configured', label: 'not configured', xcodeReady: false };
  }
  const ready = Boolean(xcode && 'ready' in xcode && xcode.ready);
  const discoverable = Boolean(discovery.ready);
  let status = 'not_configured';
  if (ready && discoverable) status = 'buildable';
  else if (ready) status = 'simulator_ready';
  else if (discoverable) status = 'discoverable';
  return {
    status,
    label: status.replace(/_/g, ' '),
    xcodeReady: ready,
    discoverable,
    simctlAvailable: Boolean(xcode && 'simctlAvailable' in xcode && xcode.simctlAvailable),
  };
}

function health(repoRoot: string): AssistantPluginHealth {
  const xcodeSnapshot = iosXcodeStatusSnapshot();
  const xcode = xcodeSnapshot.status;
  const discovery = iosProjectDiscover({
    repoId: 'probe',
    canonicalRoot: repoRoot,
    activeCheckoutId: 'active',
  } as RepositoryRecord);
  const currentPlatform = iosDevelopmentPlatform();
  const platformOk = currentPlatform === 'darwin';
  const developmentReady = platformOk && Boolean(xcode && 'ready' in xcode && xcode.ready);
  const physicalDevice = iosPhysicalDeviceStatus();
  const physicalReady = platformOk && physicalDevice.coreDeviceReady;
  const agentDevice = iosAgentDeviceStatus({ repoRoot });
  const semanticReady = agentDevice.available === true;
  const pluginReady = platformOk && (developmentReady || physicalReady || semanticReady);
  const agentDeviceProbed = agentDevice.probed === true;
  const warnings: string[] = [];
  if (!platformOk) warnings.push('iOS capabilities require a macOS host.');
  if (platformOk && !developmentReady) {
    warnings.push(
      xcodeSnapshot.probed
        ? 'Xcode/Simulator development capability is not fully ready on this host.'
        : 'Xcode/Simulator readiness is unprobed in this process; live probe runs on demand.',
    );
  }
  if (platformOk && !physicalReady) {
    warnings.push(
      physicalDevice.probed
        ? 'CoreDevice physical-iPhone capability is not ready on this host.'
        : 'CoreDevice physical-iPhone readiness is unprobed in this process; live probe runs on demand.',
    );
  }
  if (!discovery.ready) warnings.push('No .xcworkspace/.xcodeproj/Package.swift discovered in this repository yet.');
  const status = userFacingStatusFrom(
    developmentReady,
    discovery.ready,
    Boolean(xcode && 'simctlAvailable' in xcode && xcode.simctlAvailable),
    physicalReady,
  );
  return {
    state: !platformOk ? 'disabled' : pluginReady ? 'ready' : 'degraded',
    checkedAt: now(),
    ready: pluginReady,
    probed: xcodeSnapshot.probed || physicalDevice.probed || agentDeviceProbed,
    errors: [],
    warnings,
    details: {
      provider: 'local-ios',
      platform: currentPlatform,
      userFacingStatus: status,
      discoverable: discovery.ready,
      defaultContainer: discovery.defaultContainer,
      capabilities: {
        development: developmentReady,
        physicalDevice: physicalReady,
        semanticAgentDevice: semanticReady,
      },
      capabilityReadiness: {
        development: {
          supported: platformOk,
          ready: developmentReady,
          probed: xcodeSnapshot.probed,
          state: !platformOk
            ? 'unsupported'
            : !xcodeSnapshot.probed
              ? 'unprobed'
              : developmentReady
                ? 'ready'
                : 'degraded',
          transport: platformOk ? 'xcodebuild-simctl' : 'none',
        },
        physicalDevice: {
          supported: platformOk,
          ready: physicalReady,
          probed: physicalDevice.probed,
          state: !platformOk
            ? 'unsupported'
            : !physicalDevice.probed
              ? 'unprobed'
              : physicalReady
                ? 'ready'
                : 'unavailable',
          transport: platformOk ? 'coredevice' : 'none',
        },
        agentDevice: {
          supported: platformOk,
          ready: semanticReady,
          probed: agentDeviceProbed,
          state: !platformOk
            ? 'unsupported'
            : !agentDeviceProbed
              ? 'unprobed'
              : semanticReady
                ? 'ready'
                : 'unavailable',
          transport: platformOk ? 'agent-device-cli' : 'none',
        },
      },
      xcode:
        xcode && 'ready' in xcode
          ? {
              ready: xcode.ready,
              xcodeSelectPath: 'xcodeSelectPath' in xcode ? xcode.xcodeSelectPath : undefined,
              xcodebuildVersion: 'xcodebuildVersion' in xcode ? xcode.xcodebuildVersion : undefined,
              simctlAvailable: 'simctlAvailable' in xcode ? xcode.simctlAvailable : undefined,
              probed: xcodeSnapshot.probed,
              cached: xcodeSnapshot.cached,
            }
          : xcode,
      agentDevice,
      physicalDevice,
      artifactRoots: {
        repoLocal: '.forge/ios/',
        controller: 'controller-home/repositories/<repoId>/artifacts/ios/',
      },
    },
  };
}

function userFacingStatusFrom(
  toolingReady: boolean,
  discoverable: boolean,
  simReady: boolean,
  physicalReady: boolean,
): string {
  if (!toolingReady && !physicalReady && !discoverable) return 'not_configured';
  if (toolingReady && discoverable && simReady) return 'buildable';
  if (physicalReady && !toolingReady) return 'physical_device_ready';
  if (toolingReady && simReady) return 'simulator_ready';
  if (discoverable) return 'discoverable';
  if (physicalReady) return 'physical_device_ready';
  return 'not_configured';
}

function permissions(input: { developmentReady: boolean; physicalReady: boolean }): AssistantPluginPermissionScope[] {
  return [
    {
      scope: 'ios.discover',
      mode: 'read',
      description: 'Discover iOS projects and paired physical devices.',
      granted: input.developmentReady || input.physicalReady,
      required: true,
    },
    {
      scope: 'ios.build',
      mode: 'write',
      description: 'Build iOS app targets into bounded DerivedData.',
      granted: input.developmentReady,
      required: true,
    },
    {
      scope: 'ios.simulator',
      mode: 'write',
      description: 'Boot simulators, install, launch, screenshot, and collect logs.',
      granted: input.developmentReady,
      required: true,
    },
    {
      scope: 'ios.device',
      mode: 'write',
      description:
        'Explicit paired-iPhone development/XCTest actions; everyday CoreDevice app interaction belongs to Computer.',
      granted: input.physicalReady,
      required: false,
    },
  ];
}

function capabilities(): AssistantPluginCapability[] {
  return [
    {
      capabilityId: 'ios-discovery',
      title: 'iOS Project Discovery',
      description:
        'Discover workspaces, projects, schemes, workflow config, preflight checks, and simulator readiness.',
      scopes: ['ios.discover'],
      actions: [
        'discover_project',
        'list_schemes',
        'xcode_status',
        'list_simulators',
        'workflow_config',
        'preflight_app',
      ],
    },
    {
      capabilityId: 'ios-smoke-review',
      title: 'iOS App Preview',
      description: 'Build, install, launch, capture a screenshot, and collect logs. Preview never runs XCTest.',
      scopes: ['ios.build', 'ios.simulator'],
      actions: ['smoke_review', 'build', 'launch_simulator', 'capture_screenshot'],
    },
    {
      capabilityId: 'ios-testing',
      title: 'Explicit iOS Testing',
      description: 'Run XCTest only when a test action is explicitly requested; never as a side effect of preview.',
      scopes: ['ios.build', 'ios.simulator'],
      actions: ['xcode_test'],
    },
    ...iosAgentDeviceCapabilities(),
  ];
}

function actions(): AssistantPluginActionDescriptor[] {
  const readClaims: Array<{ resource: 'repo-state'; mode: 'read' }> = [];
  const writeClaims = [{ resource: 'repo-state' as const, mode: 'write' as const }];
  const providerMutationClaims = [{ resource: 'provider-state' as const, mode: 'write' as const }];
  const providerReadClaims = [{ resource: 'provider-state' as const, mode: 'read' as const }];
  return [
    {
      actionId: 'xcode_status',
      title: 'Xcode status',
      description: 'Report local Xcode and simctl readiness.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 15_000,
      cancellable: false,
      idempotent: true,
      scopes: ['ios.discover'],
      resourceClaims: [],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'list_simulators',
      title: 'List simulators',
      description: 'List available iOS Simulator devices.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: false,
      idempotent: true,
      scopes: ['ios.discover'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        properties: {
          runtime: { type: 'string' },
          name: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'discover_project',
      title: 'Discover iOS project',
      description: 'Discover .xcworkspace, .xcodeproj, Package.swift, and Info.plist paths.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 15_000,
      cancellable: false,
      idempotent: true,
      scopes: ['ios.discover'],
      resourceClaims: readClaims,
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'workflow_config',
      title: 'Inspect iOS workflow & Git config policy',
      description:
        'Read declarative .forge/ios-workflow.json defaults, project discovery, and Git tracking vs. ignore policy for .forge/ configuration files.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 15_000,
      cancellable: false,
      idempotent: true,
      scopes: ['ios.discover'],
      resourceClaims: readClaims,
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'preflight_app',
      title: 'Preflight signed iOS app bundle',
      description:
        'Verify code signature, CFBundleIdentifier, TeamIdentifier, and required Entitlements consistency for a built .app bundle.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: false,
      idempotent: true,
      scopes: ['ios.discover'],
      resourceClaims: readClaims,
      argumentsSchema: {
        type: 'object',
        properties: {
          app_path: { type: 'string' },
          expected_bundle_id: { type: 'string' },
          expected_team_id: { type: 'string' },
          required_entitlements: { type: 'object' },
          require_signed: { type: 'boolean' },
        },
        required: ['app_path'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_schemes',
      title: 'List schemes',
      description: 'List Xcode schemes for the discovered workspace or project.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 60_000,
      cancellable: false,
      idempotent: true,
      scopes: ['ios.discover'],
      resourceClaims: readClaims,
      argumentsSchema: {
        type: 'object',
        properties: {
          workspace: { type: 'string' },
          project: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'build',
      title: 'Build iOS app',
      description: 'Build an iOS scheme into bounded DerivedData with structured command evidence.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10 * 60_000,
      cancellable: true,
      idempotent: false,
      executionMode: 'lightweight_process',
      scopes: ['ios.build'],
      resourceClaims: writeClaims,
      argumentsSchema: {
        type: 'object',
        properties: {
          scheme: { type: 'string' },
          udid: { type: 'string' },
          simulator_name: { type: 'string' },
          workspace: { type: 'string' },
          project: { type: 'string' },
          configuration: { type: 'string' },
          destination_platform: { type: 'string', enum: ['ios_simulator', 'ios'] },
          allow_provisioning_updates: { type: 'boolean' },
          authentication_provider: { type: 'string', enum: ['app_store_connect'] },
          timeout_ms: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'xcode_test',
      title: 'Explicit XCTest run',
      description:
        'Run XCTest only when the user explicitly requests tests. Never use for visual preview, build/install/launch, or screenshot-only acceptance. Supports exact -only-testing selectors and bounded xcresult evidence.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 15 * 60_000,
      cancellable: true,
      idempotent: false,
      executionMode: 'lightweight_process',
      scopes: ['ios.build', 'ios.simulator'],
      resourceClaims: writeClaims,
      argumentsSchema: {
        type: 'object',
        properties: {
          scheme: { type: 'string' },
          udid: { type: 'string' },
          simulator_name: { type: 'string' },
          workspace: { type: 'string' },
          project: { type: 'string' },
          configuration: { type: 'string' },
          only_testing: { type: 'array', items: { type: 'string' }, maxItems: 50 },
          parallel_testing: { type: 'boolean' },
          max_parallel_testing_workers: { type: 'number', minimum: 1, maximum: 2 },
          timeout_ms: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'launch_simulator',
      title: 'Boot simulator',
      description: 'Boot an iOS Simulator device.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: true,
      executionMode: 'lightweight_process',
      scopes: ['ios.simulator'],
      resourceClaims: providerMutationClaims,
      argumentsSchema: {
        type: 'object',
        properties: {
          udid: { type: 'string' },
          open_simulator: { type: 'boolean' },
          timeout_ms: { type: 'number' },
        },
        required: ['udid'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'capture_screenshot',
      title: 'Capture simulator screenshot',
      description: 'Capture a simulator screenshot into controller artifact storage.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 60_000,
      cancellable: true,
      idempotent: false,
      executionMode: 'lightweight_process',
      scopes: ['ios.simulator'],
      resourceClaims: providerReadClaims,
      argumentsSchema: {
        type: 'object',
        properties: {
          udid: { type: 'string' },
          label: { type: 'string' },
          display: { type: 'number', minimum: 0, maximum: 16 },
        },
        required: ['udid'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'smoke_review',
      title: 'Preview iOS app',
      description:
        'Preview the app through build → boot → install → launch → screenshot → logs. Does not run XCTest; use xcode_test only when tests are explicitly requested.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 15 * 60_000,
      cancellable: true,
      idempotent: false,
      executionMode: 'lightweight_process',
      scopes: ['ios.build', 'ios.simulator'],
      resourceClaims: writeClaims,
      argumentsSchema: {
        type: 'object',
        properties: {
          scheme: { type: 'string' },
          bundle_id: { type: 'string' },
          udid: { type: 'string' },
          simulator_name: { type: 'string' },
          workspace: { type: 'string' },
          project: { type: 'string' },
          configuration: { type: 'string' },
          app_path: { type: 'string' },
          screenshot_label: { type: 'string' },
          skip_build: { type: 'boolean' },
          launch_wait_ms: { type: 'number' },
          cleanup_policy: { type: 'string', enum: ['keep', 'shutdown_on_success', 'shutdown_always'] },
        },
        additionalProperties: false,
      },
    },
    ...iosAgentDeviceActions(),
  ];
}

export function buildIosPluginManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
): AssistantPluginManifest {
  const state = health(repoRoot ?? process.cwd());
  const enabled = iosDevelopmentPlatform() === 'darwin';
  return {
    schemaVersion: 1,
    manifestVersion: 1,
    revision: Math.max(1, previousRevision || 1),
    pluginId: IOS_PLUGIN_ID,
    provider: 'apple-local',
    displayName: 'iOS Development / App Preview / Explicit XCTest',
    pluginVersion: '1.0.0',
    authority: {
      strategy: 'derived',
      duplicateStateAllowed: false,
      sourceOfTruth: [
        'local:xcodebuild',
        'local:simctl',
        'local:devicectl',
        'local:agent-device-capability-contract',
        'process-env:DEVELOPER_DIR',
        'process-env:AGENT_DEVICE_IOS_TEAM_ID',
        'process-env:AGENT_DEVICE_IOS_BUNDLE_ID',
      ],
    },
    enabled,
    lifecycle: {
      state: !enabled ? 'disabled' : state.ready || !state.probed ? 'enabled' : 'degraded',
      reason: !enabled
        ? 'iOS capabilities are only available on macOS hosts.'
        : state.ready
          ? 'At least one iOS development or physical-device capability is ready.'
          : (state.warnings[0] ?? 'iOS capabilities are partially available.'),
    },
    health: state,
    permissions: permissions({
      developmentReady: Boolean(
        state.details?.capabilities &&
          typeof state.details.capabilities === 'object' &&
          (state.details.capabilities as Record<string, unknown>).development === true,
      ),
      physicalReady: Boolean(
        state.details?.capabilities &&
          typeof state.details.capabilities === 'object' &&
          (state.details.capabilities as Record<string, unknown>).physicalDevice === true,
      ),
    }),
    capabilities: capabilities(),
    actions: actions(),
    updatedAt: previousUpdatedAt ?? now(),
  };
}

export async function executeIosPluginAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  if (isIosAgentDeviceAction(input.actionId)) return executeIosAgentDeviceAction(input);
  if (isIosPhysicalDeviceAction(input.actionId)) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_NOT_SUPPORTED',
      `Physical iPhone app actions are available only through computer/${input.actionId}.`,
      { retryable: false },
    );
  }
  const currentPlatform = iosDevelopmentPlatform();
  if (
    currentPlatform !== 'darwin' &&
    input.actionId !== 'discover_project' &&
    input.actionId !== 'xcode_status' &&
    input.actionId !== 'workflow_config'
  ) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'iOS plugin actions require macOS with Xcode/Simulator.',
      {
        retryable: false,
        details: { platform: currentPlatform },
      },
    );
  }

  const repository = repositoryFromInput(input);
  const artifactRoot = controllerArtifactRoot(input);

  switch (input.actionId) {
    case 'xcode_status':
      return { ...iosXcodeStatus(), userFacingStatus: userFacingIosStatus(input.repoRoot) };
    case 'list_simulators': {
      const inventory = iosSimulatorsList({
        runtime: stringValue(input.args.runtime),
        name: stringValue(input.args.name),
      });
      if (!inventory.ready || !('devices' in inventory) || !Array.isArray(inventory.devices)) return inventory;
      // A waiting project is not a device owner. Read the canonical global
      // Lease authority once, including legacy host-wide compatibility claims.
      const leases = listConflictingResourceLeases(input.controllerHome, IOS_SIMULATOR_TEST_RESOURCE);
      return {
        ...inventory,
        devices: inventory.devices.map((device) => {
          const resourceKey = iosSimulatorResourceKey(device.udid);
          return {
            ...device,
            forgeLease: {
              resourceKey,
              owners: leases
                .filter((lease) => claimsConflict({ resourceKey, mode: 'write' }, lease))
                .map((lease) => ({
                  repoId: lease.repoId,
                  ownerJobId: lease.ownerJobId,
                  resourceKey: lease.resourceKey,
                  expiresAt: lease.expiresAt,
                })),
            },
          };
        }),
      };
    }
    case 'discover_project':
      return { ...iosProjectDiscover(repository) };
    case 'workflow_config': {
      const workflow = readIosWorkflowConfig(input.repoRoot);
      return {
        workflowConfig: workflow,
        discovery: iosProjectDiscover(repository),
        gitPolicy: inspectRepositoryForgeConfigGitPolicy(input.repoRoot),
      };
    }
    case 'preflight_app': {
      const appPath = stringValue(input.args.app_path);
      if (!appPath) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'app_path is required.', { retryable: false });
      }
      const workflow = readIosWorkflowConfig(input.repoRoot);
      if (!workflow.ready) {
        throw new AssistantPluginError(
          workflow.error.code,
          'Invalid Forge iOS workflow config at ' + workflow.path + ': ' + workflow.error.message,
          { retryable: false, details: { path: workflow.path } },
        );
      }
      const requiredEntitlements =
        input.args.required_entitlements &&
        typeof input.args.required_entitlements === 'object' &&
        !Array.isArray(input.args.required_entitlements)
          ? (input.args.required_entitlements as Record<string, string | boolean | string[]>)
          : workflow.config.signing?.requiredEntitlements;
      return {
        ...iosAppPreflightCheck(repository, {
          appPath,
          expectedBundleId:
            stringValue(input.args.expected_bundle_id) ??
            workflow.config.signing?.expectedBundleId ??
            workflow.config.project?.bundleId,
          expectedTeamId: stringValue(input.args.expected_team_id) ?? workflow.config.signing?.expectedTeamId,
          requiredEntitlements,
          requireSigned: typeof input.args.require_signed === 'boolean' ? input.args.require_signed : true,
          artifactRoot,
        }),
      };
    }
    case 'list_schemes':
      return {
        ...iosSchemesList(repository, {
          workspace: stringValue(input.args.workspace),
          project: stringValue(input.args.project),
        }),
      };
    case 'build': {
      const workflow = iosWorkflowConfigFor(input);
      const projectDefaults = workflow.project;
      const previewDefaults = workflow.preview;
      const destinationPlatform =
        stringValue(input.args.destination_platform) ??
        (previewDefaults?.target === 'physical_device' ? 'ios' : 'ios_simulator');
      if (destinationPlatform && destinationPlatform !== 'ios' && destinationPlatform !== 'ios_simulator') {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'destination_platform must be ios or ios_simulator.',
          { retryable: false },
        );
      }
      const allowProvisioningUpdates = input.args.allow_provisioning_updates === true;
      const authenticationProvider = stringValue(input.args.authentication_provider);
      if (authenticationProvider && authenticationProvider !== 'app_store_connect') {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'authentication_provider must be app_store_connect.',
          { retryable: false },
        );
      }
      if (authenticationProvider && !allowProvisioningUpdates) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'authentication_provider requires allow_provisioning_updates=true.',
          { retryable: false },
        );
      }
      const authentication =
        authenticationProvider === 'app_store_connect'
          ? resolveAppStoreConnectXcodeAuthenticationReference(input.repoRoot, input.controllerHome, input.repoId)
          : undefined;
      const buildResult = await iosAppBuild(repository, {
        scheme: stringValue(input.args.scheme) ?? projectDefaults?.scheme,
        udid:
          stringValue(input.args.udid) ??
          (destinationPlatform === 'ios' ? previewDefaults?.physicalDevice?.udid : previewDefaults?.simulator?.udid),
        simulatorName:
          stringValue(input.args.simulator_name) ??
          (destinationPlatform === 'ios_simulator' ? previewDefaults?.simulator?.name : undefined),
        workspace: stringValue(input.args.workspace) ?? projectDefaults?.workspace,
        project: stringValue(input.args.project) ?? projectDefaults?.project,
        configuration: stringValue(input.args.configuration) ?? projectDefaults?.configuration,
        destinationPlatform: destinationPlatform as 'ios' | 'ios_simulator' | undefined,
        provisioning: allowProvisioningUpdates ? { allowUpdates: true, authentication } : undefined,
        timeoutMs: typeof input.args.timeout_ms === 'number' ? input.args.timeout_ms : undefined,
      });
      const buildSucceeded = 'ok' in buildResult ? Boolean(buildResult.ok) : Boolean(buildResult.ready);
      if (!buildSucceeded) {
        const errCode =
          'error' in buildResult && buildResult.error && typeof buildResult.error === 'object' && 'code' in buildResult.error
            ? String(buildResult.error.code)
            : 'IOS_BUILD_FAILED';
        const errMsg =
          'error' in buildResult && buildResult.error && typeof buildResult.error === 'object' && 'message' in buildResult.error
            ? String(buildResult.error.message)
            : 'Xcode build failed.';
        throw new AssistantPluginError(errCode, errMsg, {
          retryable: false,
          details: {
            scheme: 'scheme' in buildResult ? buildResult.scheme : undefined,
            configuration: 'configuration' in buildResult ? buildResult.configuration : undefined,
            destination: 'destination' in buildResult ? buildResult.destination : undefined,
            derivedDataPath: 'derivedDataPath' in buildResult ? buildResult.derivedDataPath : undefined,
          },
        });
      }
      return { ...buildResult };
    }
    case 'xcode_test': {
      const workflow = iosWorkflowConfigFor(input);
      const projectDefaults = workflow.project;
      const testDefaults = workflow.tests;
      const onlyTesting = Array.isArray(input.args.only_testing)
        ? input.args.only_testing
            .map((entry) => String(entry).trim())
            .filter(Boolean)
            .slice(0, 50)
        : testDefaults?.onlyTesting;
      const parallelTesting =
        typeof input.args.parallel_testing === 'boolean'
          ? input.args.parallel_testing
          : (testDefaults?.parallelTesting ?? false);
      const testResult = await iosXcodeTest(repository, {
        scheme: stringValue(input.args.scheme) ?? testDefaults?.scheme ?? projectDefaults?.scheme,
        udid: stringValue(input.args.udid) ?? testDefaults?.simulator?.udid,
        simulatorName: stringValue(input.args.simulator_name) ?? testDefaults?.simulator?.name,
        workspace: stringValue(input.args.workspace) ?? projectDefaults?.workspace,
        project: stringValue(input.args.project) ?? projectDefaults?.project,
        configuration:
          stringValue(input.args.configuration) ?? testDefaults?.configuration ?? projectDefaults?.configuration,
        onlyTesting,
        parallelTesting,
        maxParallelTestingWorkers:
          typeof input.args.max_parallel_testing_workers === 'number'
            ? input.args.max_parallel_testing_workers
            : testDefaults?.maxParallelTestingWorkers,
        timeoutMs: typeof input.args.timeout_ms === 'number' ? input.args.timeout_ms : undefined,
      });
      let resultBundleOwnership: { recorded: boolean; resourceId?: string; reason?: string } | undefined;
      if ('resultBundlePath' in testResult && typeof testResult.resultBundlePath === 'string') {
        try {
          resultBundleOwnership = recordIosTestEvidenceOwner({
            controllerHome: input.controllerHome,
            repoId: input.repoId,
            repoRoot: input.repoRoot,
            resultBundlePath: testResult.resultBundlePath,
            producerRequestId: input.jobId ?? input.requestId,
          });
        } catch {
          // Test result remains inspectable, but its evidence is never cleanup-
          // eligible when the canonical ownership write cannot be verified.
          resultBundleOwnership = { recorded: false, reason: 'ownership_record_failed' };
        }
      }
      return { ...testResult, ...(resultBundleOwnership ? { resultBundleOwnership } : {}) };
    }
    case 'launch_simulator': {
      const udid = stringValue(input.args.udid);
      if (!udid)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'udid is required.', { retryable: false });
      return {
        ...iosSimulatorBoot({
          udid,
          openSimulator: input.args.open_simulator !== false,
          timeoutMs: typeof input.args.timeout_ms === 'number' ? input.args.timeout_ms : undefined,
        }),
      };
    }
    case 'capture_screenshot': {
      const udid = stringValue(input.args.udid);
      if (!udid)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'udid is required.', { retryable: false });
      const screenshot = iosSimulatorScreenshot(repository, {
        udid,
        label: stringValue(input.args.label),
        display: typeof input.args.display === 'number' ? input.args.display : undefined,
        artifactRoot,
      });
      return {
        ...screenshot,
        artifactCandidates:
          screenshot && 'absolutePath' in screenshot && typeof screenshot.absolutePath === 'string'
            ? [{ kind: 'ios_simulator_screenshot', mediaType: 'image/png', path: screenshot.absolutePath }]
            : [],
      };
    }
    case 'smoke_review': {
      const workflow = iosWorkflowConfigFor(input);
      const projectDefaults = workflow.project;
      const previewDefaults = workflow.preview;
      if (previewDefaults?.target === 'physical_device') {
        throw new AssistantPluginError(
          'IOS_PREVIEW_TARGET_MISMATCH',
          'smoke_review is the Simulator preview path. For a configured physical iPhone, build for destination_platform=ios, install through physical_device_install, then open with observe_after_open=true. XCTest is never part of preview.',
          {
            retryable: false,
            details: {
              configuredDevice: previewDefaults.physicalDevice?.selector ?? previewDefaults.physicalDevice?.udid,
            },
          },
        );
      }
      const review = await iosSmokeReview(repository, {
        scheme: stringValue(input.args.scheme) ?? projectDefaults?.scheme,
        bundleId: stringValue(input.args.bundle_id) ?? projectDefaults?.bundleId,
        udid: stringValue(input.args.udid) ?? previewDefaults?.simulator?.udid,
        simulatorName: stringValue(input.args.simulator_name) ?? previewDefaults?.simulator?.name,
        workspace: stringValue(input.args.workspace) ?? projectDefaults?.workspace,
        project: stringValue(input.args.project) ?? projectDefaults?.project,
        configuration: stringValue(input.args.configuration) ?? projectDefaults?.configuration,
        appPath: stringValue(input.args.app_path),
        screenshotLabel: stringValue(input.args.screenshot_label) ?? previewDefaults?.screenshotLabel,
        skipBuild: input.args.skip_build === true,
        launchWaitMs:
          typeof input.args.launch_wait_ms === 'number' ? input.args.launch_wait_ms : previewDefaults?.launchWaitMs,
        cleanupPolicy: ['keep', 'shutdown_on_success', 'shutdown_always'].includes(String(input.args.cleanup_policy))
          ? (input.args.cleanup_policy as 'keep' | 'shutdown_on_success' | 'shutdown_always')
          : previewDefaults?.cleanupPolicy,
        artifactRoot,
      });
      // A structured failure (e.g. IOS_SIMULATOR_CAPACITY_REACHED) must surface as
      // a real error so the Process/effect layer records status=failed instead of
      // treating a silent return as success. Evidence blobs (stage.evidence) are
      // intentionally excluded from details to stay well under the 8 KiB details cap
      // in store.ts; each stage's summary and repairHint are retained for diagnosis.
      if (!review.ready) {
        const stageSummaries = Array.isArray(review.stages)
          ? (review.stages as Array<{ stage: string; status: string; summary?: string; repairHint?: string }>).map(
              ({ stage, status, summary, repairHint }) => ({
                stage,
                status,
                ...(summary ? { summary } : {}),
                ...(repairHint ? { repairHint } : {}),
              }),
            )
          : [];
        const blockedCode = review.blockedStage ?? 'unknown';
        throw new AssistantPluginError(
          'IOS_SMOKE_REVIEW_FAILED',
          `smoke_review failed at stage ${blockedCode}: ${review.overallStatus}`,
          {
            retryable: false,
            details: {
              overallStatus: review.overallStatus,
              blockedStage: review.blockedStage ?? null,
              stages: stageSummaries,
            },
          },
        );
      }
      const screenshotPath =
        review.screenshot && typeof review.screenshot === 'object' && 'absolutePath' in review.screenshot
          ? String((review.screenshot as { absolutePath?: string }).absolutePath ?? '')
          : '';
      const logPath =
        review.logs && typeof review.logs === 'object' && 'absolutePath' in review.logs
          ? String((review.logs as { absolutePath?: string }).absolutePath ?? '')
          : '';
      return {
        ...review,
        artifactCandidates: [
          ...(screenshotPath
            ? [{ kind: 'ios_simulator_screenshot', mediaType: 'image/png', path: screenshotPath }]
            : []),
          ...(logPath ? [{ kind: 'ios_simulator_log', mediaType: 'text/plain', path: logPath }] : []),
        ],
      };
    }
    // Internal helpers kept for completeness / direct use
    case 'install': {
      const udid = stringValue(input.args.udid);
      const appPath = stringValue(input.args.app_path);
      if (!udid || !appPath)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'udid and app_path are required.', {
          retryable: false,
        });
      return { ...iosAppInstall(repository, { udid, appPath, artifactRoot }) };
    }
    case 'launch_app': {
      const udid = stringValue(input.args.udid);
      const bundleId = stringValue(input.args.bundle_id);
      if (!udid || !bundleId)
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'udid and bundle_id are required.', {
          retryable: false,
        });
      return { ...iosAppLaunch({ udid, bundleId }) };
    }
    default:
      throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `ios/${input.actionId} is not supported.`, {
        retryable: false,
      });
  }
}

export function buildIosPluginDiscoveryManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
): AssistantPluginManifest {
  const enabled = iosDevelopmentPlatform() === 'darwin';
  const checkedAt = now();
  const state: AssistantPluginHealth = {
    state: enabled ? 'degraded' : 'disabled',
    checkedAt,
    ready: false,
    probed: false,
    errors: [],
    warnings: enabled
      ? ['Discovery-only iOS manifest; live Xcode/Simulator/device readiness is verified on demand.']
      : ['iOS capabilities require a macOS host.'],
    details: {
      discoveryOnly: true,
      readinessDeferred: true,
      capabilityReadiness: {
        development: {
          supported: enabled,
          ready: false,
          probed: false,
          state: enabled ? 'unprobed' : 'unsupported',
          transport: enabled ? 'xcodebuild-simctl' : 'none',
        },
        physicalDevice: {
          supported: enabled,
          ready: false,
          probed: false,
          state: enabled ? 'unprobed' : 'unsupported',
          transport: enabled ? 'coredevice' : 'none',
        },
        agentDevice: {
          supported: enabled,
          ready: false,
          probed: false,
          state: enabled ? 'unprobed' : 'unsupported',
          transport: enabled ? 'agent-device-cli' : 'none',
        },
      },
    },
  };
  return {
    schemaVersion: 1,
    manifestVersion: 1,
    revision: Math.max(1, previousRevision || 1),
    pluginId: IOS_PLUGIN_ID,
    provider: 'apple-local',
    displayName: 'iOS Development / App Preview / Explicit XCTest',
    pluginVersion: '1.0.0',
    authority: {
      strategy: 'derived',
      duplicateStateAllowed: false,
      sourceOfTruth: [
        'local:xcodebuild',
        'local:simctl',
        'local:devicectl',
        'local:agent-device-capability-contract',
        'process-env:DEVELOPER_DIR',
        'process-env:AGENT_DEVICE_IOS_TEAM_ID',
        'process-env:AGENT_DEVICE_IOS_BUNDLE_ID',
      ],
    },
    enabled,
    lifecycle: {
      state: enabled ? 'enabled' : 'disabled',
      reason: enabled
        ? 'Discovery-only iOS manifest; live Xcode/Simulator/device readiness is verified on demand.'
        : 'iOS capabilities are only available on macOS hosts.',
    },
    health: state,
    permissions: permissions({ developmentReady: false, physicalReady: false }),
    capabilities: capabilities(),
    actions: actions(),
    updatedAt: previousUpdatedAt ?? checkedAt,
  };
}

export const iosPluginAdapter = {
  pluginId: IOS_PLUGIN_ID,
  buildManifest: buildIosPluginManifest,
  buildDiscoveryManifest: buildIosPluginDiscoveryManifest,
  // CoreDevice actions are public only through the Computer manifest; Xcode and XCTest stay here.
  resolveAuthorizationContext: async () => undefined,
  executeAction: executeIosPluginAction,
};
