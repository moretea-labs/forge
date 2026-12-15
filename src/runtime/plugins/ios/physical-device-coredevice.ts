import { createHash } from 'crypto';
import { existsSync, lstatSync, realpathSync } from 'fs';
import { relative, resolve, sep } from 'path';
import { AssistantPluginError } from '../errors';
import { readIosWorkflowConfig } from '../../safe-tooling/ios-workflow-config';
import { ensureIosDeviceOwnership, iosCoreDeviceOwnershipId, releaseIosDeviceOwnership } from '../ios-device-ownership';
import {
  interactionAutomationEngine,
  interactionMayOwnTarget,
  isInteractionSessionActive,
  listInteractionSessions,
  patchInteractionSession,
  readInteractionSession,
  type InteractionSessionRecord,
} from '../interaction-session';
import type { AssistantPluginActionExecutionInput, AssistantPluginAuthorizationTarget } from '../types';
import { remoteXpcHidStatus, stopRemoteXpcHidForDevice } from './remote-xpc-hid';
import { bounded, type DisplayGeometry, requireString } from './physical-device-validation';
import {
  appendEvent,
  cacheAgeMs,
  INPUT_DISPLAY_CACHE_MS,
  INPUT_UNLOCK_CACHE_MS,
  type InstalledApp,
  objectValue,
  type PhysicalDevice,
  type PhysicalDeviceCapabilitySummary,
  type PhysicalSessionState,
  PROVIDER,
  readState,
  runCoreJson,
  runtimeHooks,
  SESSION_EXPIRY_MS,
  stringField,
  timestamp,
  writeState,
} from './physical-device-runtime';

export function requireBoundedPhysicalAppBundle(input: AssistantPluginActionExecutionInput, value: unknown): string {
  const rawPath = requireString(value, 'app_path');
  const candidate = resolve(input.repoRoot, rawPath);
  if (!candidate.endsWith('.app')) {
    throw new AssistantPluginError('IOS_DEVICE_APP_PATH_INVALID', 'app_path must point to an .app bundle.', {
      retryable: false,
    });
  }
  if (!existsSync(candidate) || !lstatSync(candidate).isDirectory()) {
    throw new AssistantPluginError('IOS_DEVICE_APP_NOT_FOUND', 'The requested .app bundle does not exist.', {
      retryable: false,
    });
  }
  const canonicalApp = realpathSync(candidate);
  const iosRootCandidate = resolve(input.repoRoot, '.forge', 'ios');
  const canonicalIosRoot = existsSync(iosRootCandidate) ? realpathSync(iosRootCandidate) : iosRootCandidate;
  const rel = relative(canonicalIosRoot, canonicalApp);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new AssistantPluginError(
      'IOS_DEVICE_APP_PATH_NOT_BOUNDED',
      'app_path must be a built .app under the repository .forge/ios directory.',
      { retryable: false },
    );
  }
  return canonicalApp;
}

export interface SignedPhysicalAppIdentity {
  bundleId: string;
  cdHash: string;
}

export function signedPhysicalAppIdentity(
  input: AssistantPluginActionExecutionInput,
  appPath: string,
): SignedPhysicalAppIdentity {
  const verified = runtimeHooks().runCommand('codesign', ['--verify', '--deep', '--strict', appPath], {
    cwd: input.repoRoot,
    timeoutMs: 30_000,
  });
  if (!verified.ok) {
    throw new AssistantPluginError(
      'IOS_DEVICE_APP_SIGNATURE_INVALID',
      'The physical-device install artifact must have a valid Apple code signature before installation.',
      { retryable: false },
    );
  }
  const described = runtimeHooks().runCommand('codesign', ['-d', '--verbose=4', appPath], {
    cwd: input.repoRoot,
    timeoutMs: 30_000,
  });
  if (!described.ok) {
    throw new AssistantPluginError(
      'IOS_DEVICE_APP_IDENTITY_INVALID',
      'Forge could not read the signed app identity before physical-device installation.',
      { retryable: false },
    );
  }
  const details = `${described.stdout}\n${described.stderr}`;
  const bundleId = details.match(/^Identifier=(.+)$/m)?.[1]?.trim();
  const cdHash = details.match(/^CDHash=([0-9A-Fa-f]+)$/m)?.[1]?.toLowerCase();
  if (
    !bundleId ||
    !/^[A-Za-z0-9][A-Za-z0-9.-]+$/.test(bundleId) ||
    !bundleId.includes('.') ||
    !cdHash ||
    cdHash.length < 20
  ) {
    throw new AssistantPluginError(
      'IOS_DEVICE_APP_IDENTITY_INVALID',
      'The signed app identity is missing a valid Bundle ID or code-directory hash; installation is denied.',
      { retryable: false },
    );
  }
  return { bundleId, cdHash };
}

export function repositoryProductionBundleId(input: AssistantPluginActionExecutionInput): string | undefined {
  const workflow = readIosWorkflowConfig(input.repoRoot);
  if (!workflow.ready) {
    throw new AssistantPluginError(
      'IOS_DEVICE_INSTALL_POLICY_INVALID',
      `The repository iOS workflow policy is invalid: ${workflow.error.message}`,
      { retryable: false },
    );
  }
  const bundleId = workflow.config.project?.bundleId?.trim();
  if (!bundleId) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]+$/.test(bundleId) || !bundleId.includes('.')) {
    throw new AssistantPluginError(
      'IOS_DEVICE_INSTALL_POLICY_INVALID',
      'project.bundleId must be a valid application Bundle ID before physical-device installation.',
      { retryable: false },
    );
  }
  return bundleId;
}

export function capabilityNames(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .map((entry) => stringField(objectValue(entry), 'name'))
    .filter((entry): entry is string => Boolean(entry));
}

export function capabilitySummary(names: string[]): PhysicalDeviceCapabilitySummary {
  const features = new Set(names);
  return {
    applicationControl: features.has('Application Control') || features.has('Launch Application'),
    screenshot: features.has('Capture Screenshot'),
    displayInfo: features.has('Get Display Information'),
    lockState: features.has('Get Lock State'),
    viewDeviceScreen: features.has('View Device Screen'),
    hidDigitizer: features.has('HID Digitizer'),
    hidKeyboard: features.has('HID Keyboard'),
    hidScroll: features.has('HID Scroll'),
    hidButton: features.has('HID Button'),
    universalHid: features.has('Universal HID Service Pool') || features.has('UniversalHIDService'),
  };
}

export async function physicalDevices(input: AssistantPluginActionExecutionInput): Promise<PhysicalDevice[]> {
  const response = await runCoreJson(input, ['list', 'devices'], 'IOS_DEVICE_LIST_FAILED');
  const result = objectValue(response.result);
  const entries = Array.isArray(result.devices) ? result.devices : [];
  return entries
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
    )
    .map((entry) => {
      const hardware = objectValue(entry.hardwareProperties);
      const device = objectValue(entry.deviceProperties);
      const connection = objectValue(entry.connectionProperties);
      const capabilities = capabilityNames(entry.capabilities);
      const pairingState = stringField(connection, 'pairingState');
      const tunnelState = stringField(connection, 'tunnelState');
      const bootState = stringField(device, 'bootState');
      return {
        identifier: stringField(entry, 'identifier') ?? '',
        udid: stringField(hardware, 'udid'),
        name: stringField(device, 'name') ?? '',
        model: stringField(hardware, 'marketingName'),
        productType: stringField(hardware, 'productType'),
        osVersion: stringField(device, 'osVersionNumber'),
        osBuild: stringField(device, 'osBuildUpdate'),
        pairingState,
        tunnelState,
        transportType: stringField(connection, 'transportType'),
        bootState,
        developerMode: stringField(device, 'developerModeStatus'),
        ddiServicesAvailable: device.ddiServicesAvailable === true,
        screenshotAvailable: capabilities.includes('Capture Screenshot'),
        connected:
          pairingState === 'paired' &&
          bootState !== 'shutdown' &&
          (tunnelState === 'connected' ||
            device.ddiServicesAvailable === true ||
            capabilities.includes('Application Control') ||
            capabilities.includes('Launch Application') ||
            connection.transportType === 'usb' ||
            connection.transportType === 'wired'),
        reality: stringField(hardware, 'reality'),
        platform: stringField(hardware, 'platform'),
      } as PhysicalDevice & { reality?: string; platform?: string };
    })
    .filter(
      (entry) =>
        entry.identifier &&
        entry.name &&
        (entry as PhysicalDevice & { reality?: string }).reality === 'physical' &&
        (entry as PhysicalDevice & { platform?: string }).platform === 'iOS',
    )
    .map(({ reality: _reality, platform: _platform, ...entry }) => entry);
}

export async function selectDevice(
  input: AssistantPluginActionExecutionInput,
  selectorValue: unknown,
): Promise<PhysicalDevice> {
  const workflow = readIosWorkflowConfig(input.repoRoot);
  if (!workflow.ready) {
    throw new AssistantPluginError(
      workflow.error.code,
      'Invalid Forge iOS workflow config at ' + workflow.path + ': ' + workflow.error.message,
      { retryable: false, details: { path: workflow.path } },
    );
  }
  const configuredPhysicalDevice =
    workflow.config.preview?.target === 'physical_device' ? workflow.config.preview.physicalDevice : undefined;
  const configuredSelector = configuredPhysicalDevice?.selector ?? configuredPhysicalDevice?.udid;
  const selector = requireString(selectorValue ?? configuredSelector, 'device');
  const inventory = await physicalDevices(input);
  const matches = inventory.filter(
    (entry) => entry.identifier === selector || entry.udid === selector || entry.name === selector,
  );
  if (matches.length === 0) {
    throw new AssistantPluginError(
      'IOS_DEVICE_NOT_FOUND',
      'No paired physical iPhone matches the exact device selector.',
      {
        retryable: false,
        details: {
          selector,
          available: inventory.map((entry) => ({
            identifier: entry.identifier,
            name: entry.name,
            connected: entry.connected,
          })),
        },
      },
    );
  }
  if (matches.length !== 1) {
    throw new AssistantPluginError(
      'IOS_DEVICE_AMBIGUOUS',
      'The physical iPhone selection is ambiguous; provide the exact CoreDevice identifier or UDID.',
      {
        retryable: false,
        details: { selector, matches: matches.map((entry) => ({ identifier: entry.identifier, name: entry.name })) },
      },
    );
  }
  const selected = matches[0]!;
  const expectedUdid = configuredPhysicalDevice?.udid;
  if (expectedUdid && selected.identifier !== expectedUdid && selected.udid !== expectedUdid) {
    throw new AssistantPluginError(
      'IOS_DEVICE_CONFIG_TARGET_MISMATCH',
      'The configured physical-device selector resolved to a different iPhone than preview.physicalDevice.udid.',
      { retryable: false, details: { configuredUdid: expectedUdid, selectedIdentifier: selected.identifier } },
    );
  }
  if (selected.pairingState !== 'paired') {
    throw new AssistantPluginError('IOS_DEVICE_NOT_PAIRED', 'The selected iPhone is not paired with this Mac.', {
      retryable: false,
      details: { device: selected },
    });
  }
  return selected;
}

export function isTransientLockStateResourceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Could not allocate a resource|0xE8000003|-402653181/i.test(message);
}

export function isCoreDeviceTunnelOrLockAssertionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /CoreDeviceError error 4016|0xFB0|CurrentlyAssertableStates\s*=\s*\(\s*\)|remoteServiceDiscoveryTrustedConnectivityAvailable/i.test(
    message,
  );
}

export async function physicalDeviceLockState(
  input: AssistantPluginActionExecutionInput,
  device: PhysicalDevice,
): Promise<Record<string, unknown>> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await runCoreJson(
        input,
        ['device', 'info', 'lockState', '--device', device.identifier],
        'IOS_DEVICE_LOCK_STATE_FAILED',
        12_000,
      );
      return objectValue(response.result);
    } catch (error) {
      lastError = error;
      if (attempt === 0 && isTransientLockStateResourceError(error)) {
        await runtimeHooks().sleep(250, input.signal);
        continue;
      }
      if (isCoreDeviceTunnelOrLockAssertionError(error)) {
        throw new AssistantPluginError(
          'IOS_DEVICE_LOCKED',
          `The selected iPhone ${device.name} is locked or its trusted CoreDevice tunnel is unavailable (4016). Unlock the iPhone and keep it awake before retrying.`,
          {
            retryable: true,
            details: {
              device: { identifier: device.identifier, name: device.name },
              reason: error instanceof Error ? error.message : String(error),
            },
          },
        );
      }
      throw error;
    }
  }
  throw lastError;
}

export async function requirePhysicalDeviceUnlocked(
  input: AssistantPluginActionExecutionInput,
  device: PhysicalDevice,
): Promise<void> {
  const lockState = await physicalDeviceLockState(input, device);
  if (lockState.passcodeRequired === false) return;
  if (lockState.passcodeRequired !== true) {
    throw new AssistantPluginError(
      'IOS_DEVICE_LOCK_STATE_UNVERIFIED',
      'CoreDevice did not report a verified iPhone lock state; app activation was not attempted.',
      { retryable: false },
    );
  }
  throw new AssistantPluginError(
    'IOS_DEVICE_LOCKED',
    `The selected iPhone ${device.name} is locked. Unlock it before launching an app through CoreDevice.`,
    {
      retryable: true,
      details: {
        device: { identifier: device.identifier, name: device.name },
        lockState: bounded(lockState),
      },
    },
  );
}

export async function physicalDisplayGeometry(
  input: AssistantPluginActionExecutionInput,
  device: PhysicalDevice,
): Promise<DisplayGeometry> {
  const displayResponse = await runCoreJson(
    input,
    ['device', 'info', 'displays', '--device', device.identifier],
    'IOS_DEVICE_DISPLAY_INFO_FAILED',
    30_000,
  );
  const result = objectValue(displayResponse.result);
  const displays = Array.isArray(result.displays) ? result.displays : [];
  const rows = displays.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
  );
  const primary = rows.find((entry) => entry.primary === true) ?? rows[0];
  if (!primary) {
    throw new AssistantPluginError(
      'IOS_HID_DISPLAY_INVALID',
      'CoreDevice did not report a usable iPhone display for input coordinate mapping.',
      { retryable: true },
    );
  }
  const bounds = Array.isArray(primary.bounds) ? primary.bounds : undefined;
  const size =
    bounds && Array.isArray(bounds[1]) ? bounds[1] : Array.isArray(primary.nativeSize) ? primary.nativeSize : undefined;
  const width = Number(size?.[0]);
  const height = Number(size?.[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 1 || height <= 1) {
    throw new AssistantPluginError(
      'IOS_HID_DISPLAY_INVALID',
      'CoreDevice returned invalid display dimensions for input coordinate mapping.',
      {
        retryable: true,
        details: { display: bounded(primary) },
      },
    );
  }
  return {
    width: Math.trunc(width),
    height: Math.trunc(height),
    pointScale:
      typeof primary.pointScale === 'number' && Number.isFinite(primary.pointScale) ? primary.pointScale : undefined,
  };
}

export async function sessionDisplayGeometry(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
): Promise<{ display: DisplayGeometry; cached: boolean }> {
  const age = cacheAgeMs(state.display?.observedAt);
  if (state.display && age !== undefined && age <= INPUT_DISPLAY_CACHE_MS) {
    const { observedAt: _observedAt, ...display } = state.display;
    return { display, cached: true };
  }
  const display = await physicalDisplayGeometry(input, state.device);
  state.display = { ...display, observedAt: timestamp() };
  writeState(input, state);
  return { display, cached: false };
}

export async function requireSessionUnlocked(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
): Promise<{ cached: boolean }> {
  const age = cacheAgeMs(state.unlockVerifiedAt);
  if (age !== undefined && age <= INPUT_UNLOCK_CACHE_MS) return { cached: true };
  await requirePhysicalDeviceUnlocked(input, state.device);
  state.unlockVerifiedAt = timestamp();
  writeState(input, state);
  return { cached: false };
}

export async function physicalDeviceInfo(
  input: AssistantPluginActionExecutionInput,
  device: PhysicalDevice,
): Promise<Record<string, unknown>> {
  const detailsResponse = await runCoreJson(
    input,
    ['device', 'info', 'details', '--device', device.identifier],
    'IOS_DEVICE_DETAILS_FAILED',
    60_000,
  );
  const details = objectValue(detailsResponse.result);
  const deviceProperties = objectValue(details.deviceProperties);
  const names = capabilityNames(details.capabilities);

  const lockState = await physicalDeviceLockState(input, device);
  const displayResponse = await runCoreJson(
    input,
    ['device', 'info', 'displays', '--device', device.identifier],
    'IOS_DEVICE_DISPLAY_INFO_FAILED',
    30_000,
  );

  return {
    device,
    capabilities: capabilitySummary(names),
    capabilityCount: names.length,
    screenViewingURL: stringField(deviceProperties, 'screenViewingURL'),
    lockState: bounded(lockState),
    displays: bounded(displayResponse.result),
    inputBackend: remoteXpcHidStatus(input.controllerHome),
  };
}

export async function installedApps(
  input: AssistantPluginActionExecutionInput,
  device: PhysicalDevice,
  bundleId: string,
): Promise<InstalledApp[]> {
  let response: Record<string, unknown>;
  try {
    response = await runCoreJson(
      input,
      ['device', 'info', 'apps', '--device', device.identifier, '--include-all-apps', '--bundle-id', bundleId],
      'IOS_DEVICE_APPS_FAILED',
      60_000,
    );
  } catch (error) {
    if (!device.connected) {
      throw new AssistantPluginError(
        'IOS_DEVICE_UNAVAILABLE',
        'The selected iPhone is paired but its CoreDevice connection is currently unavailable. Unlock the phone and restore its USB or local-network connection, then retry.',
        {
          retryable: true,
          details: {
            device: {
              identifier: device.identifier,
              name: device.name,
              pairingState: device.pairingState,
              tunnelState: device.tunnelState,
              transportType: device.transportType,
            },
          },
        },
      );
    }
    throw error;
  }
  const result = objectValue(response.result);
  const entries = Array.isArray(result.apps) ? result.apps : [];
  return entries
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
    )
    .map((entry) => ({
      name: stringField(entry, 'name') ?? '',
      bundleIdentifier: stringField(entry, 'bundleIdentifier') ?? '',
      bundleVersion: stringField(entry, 'bundleVersion'),
      version: stringField(entry, 'version'),
      removable: typeof entry.removable === 'boolean' ? entry.removable : undefined,
    }))
    .filter((entry) => entry.bundleIdentifier === bundleId);
}

export function expirePhysicalDeviceSessions(input: AssistantPluginActionExecutionInput): number {
  const nowMs = runtimeHooks().now().getTime();
  let expired = 0;
  for (const record of listInteractionSessions(input.repoRoot, PROVIDER)) {
    if (!isInteractionSessionActive(record.status)) continue;
    const expiresAtMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresAtMs) || nowMs < expiresAtMs) continue;
    const state = readState(input, record.interactionId);
    patchInteractionSession(input.repoRoot, PROVIDER, record.interactionId, {
      status: 'failed',
      error: { code: 'IOS_DEVICE_SESSION_EXPIRED', message: 'The physical iOS interaction expired.' },
    });
    appendEvent(input, record.interactionId, 'session_expired');
    if (state?.device.identifier) {
      stopRemoteXpcHidForDevice(state.device.identifier);
      releaseIosDeviceOwnership(
        input.controllerHome,
        record.owner.repoId,
        record.interactionId,
        iosCoreDeviceOwnershipId(state.device),
      );
    }
    expired += 1;
  }
  return expired;
}

export function deviceOwnershipError(
  selected: PhysicalDevice,
  result: ReturnType<typeof ensureIosDeviceOwnership>,
): AssistantPluginError {
  return new AssistantPluginError(
    'PLUGIN_RESOURCE_BUSY',
    'The selected iPhone is already owned by another active Forge interaction.',
    {
      retryable: true,
      details: {
        device: { identifier: selected.identifier, name: selected.name },
        blocker: result.blocker,
      },
    },
  );
}

export function reusablePhysicalSession(
  input: AssistantPluginActionExecutionInput,
  selected: PhysicalDevice,
  bundleId: string,
): InteractionSessionRecord | undefined {
  const aliases = [selected.identifier, selected.udid].filter((value): value is string => Boolean(value));
  return listInteractionSessions(input.repoRoot, PROVIDER).find((entry) => {
    if (!isInteractionSessionActive(entry.status) || interactionAutomationEngine(entry) !== 'coredevice') return false;
    if (!interactionMayOwnTarget(entry, aliases)) return false;
    const state = readState(input, entry.interactionId);
    return state?.device.identifier === selected.identifier && state.bundleId === bundleId;
  });
}

export function requireRecord(
  input: AssistantPluginActionExecutionInput,
  allowTerminal = false,
): { record: InteractionSessionRecord; state: PhysicalSessionState } {
  const interactionId = requireString(input.args.interaction_id, 'interaction_id');
  const record = readInteractionSession(input.repoRoot, PROVIDER, interactionId);
  if (!record) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `Unknown physical iOS interaction: ${interactionId}`,
      { retryable: false },
    );
  }
  const engine = interactionAutomationEngine(record);
  if (engine !== 'coredevice') {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `Physical iOS interaction ${interactionId} belongs to ${engine ?? 'an unknown engine'}, not the CoreDevice engine.`,
      { retryable: false, details: { interactionId, expectedEngine: 'coredevice', actualEngine: engine } },
    );
  }
  const state = readState(input, interactionId);
  if (!state) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      `Unknown physical iOS interaction state: ${interactionId}`,
      { retryable: false },
    );
  }
  if (!isInteractionSessionActive(record.status) && !allowTerminal) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Physical iOS interaction is ${record.status}.`, {
      retryable: false,
      details: { interactionId, status: record.status },
    });
  }
  if (isInteractionSessionActive(record.status) && runtimeHooks().now().getTime() >= Date.parse(record.expiresAt)) {
    patchInteractionSession(input.repoRoot, PROVIDER, interactionId, {
      status: 'failed',
      error: { code: 'IOS_DEVICE_SESSION_EXPIRED', message: 'The physical iOS interaction expired.' },
    });
    appendEvent(input, interactionId, 'session_expired');
    stopRemoteXpcHidForDevice(state.device.identifier);
    releaseIosDeviceOwnership(
      input.controllerHome,
      record.owner.repoId,
      interactionId,
      iosCoreDeviceOwnershipId(state.device),
    );
    throw new AssistantPluginError(
      'IOS_DEVICE_SESSION_EXPIRED',
      'The physical iOS interaction expired; open a new session.',
      { retryable: false },
    );
  }
  if (isInteractionSessionActive(record.status)) {
    const ownership = ensureIosDeviceOwnership(
      input.controllerHome,
      input.repoId,
      interactionId,
      iosCoreDeviceOwnershipId(state.device),
    );
    if (!ownership.acquired) throw deviceOwnershipError(state.device, ownership);
    const active = patchInteractionSession(input.repoRoot, PROVIDER, interactionId, {
      expiresAt: new Date(runtimeHooks().now().getTime() + SESSION_EXPIRY_MS).toISOString(),
    });
    if (active) return { record: active, state };
  }
  return { record, state };
}

export function physicalDeviceAuthorizationTarget(device: PhysicalDevice): AssistantPluginAuthorizationTarget {
  const identityFingerprint = createHash('sha256')
    .update(`${device.identifier}\0${device.udid ?? ''}`)
    .digest('hex');
  return {
    kind: 'ios-physical-device',
    id: device.identifier,
    identityFingerprint,
  };
}

export function productionInstallAuthorizationTarget(
  device: PhysicalDevice,
  identity: SignedPhysicalAppIdentity,
): AssistantPluginAuthorizationTarget {
  return {
    kind: 'ios-physical-device-production-install',
    id: `${device.identifier}:${identity.bundleId}:${identity.cdHash}`,
    identityFingerprint: createHash('sha256')
      .update(`${device.identifier}\0${device.udid ?? ''}\0${identity.bundleId}\0${identity.cdHash}`)
      .digest('hex'),
  };
}

export function authorizationTargetMatches(
  left: AssistantPluginAuthorizationTarget | undefined,
  right: AssistantPluginAuthorizationTarget,
): boolean {
  return Boolean(
    left &&
      left.kind === right.kind &&
      left.id === right.id &&
      (left.identityFingerprint ?? '') === (right.identityFingerprint ?? ''),
  );
}
