import { createHash, randomUUID } from 'crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  statSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'fs';
import { basename, join, relative, resolve, sep } from 'path';
import { spawnSync } from 'child_process';
import { performance } from 'perf_hooks';
import { repositoryControllerRoot } from '../../effects/controller-home';
import { runBoundedProcess } from '../execution/thin-harness/async-process';
import { readJsonFile, writeJsonAtomic } from '../shared/json-files';
import { AssistantPluginError, toAssistantPluginError } from './errors';
import { readIosWorkflowConfig } from '../safe-tooling/ios-workflow-config';
import { ensureIosDeviceOwnership, iosCoreDeviceOwnershipId, releaseIosDeviceOwnership } from './ios-device-ownership';
import {
  interactionAutomationEngine,
  interactionMayOwnTarget,
  isInteractionSessionActive,
  listInteractionSessions,
  patchInteractionSession,
  pruneInteractionSessions,
  readInteractionSession,
  writeInteractionSession,
  type InteractionSessionRecord,
} from './interaction-session';
import type {
  AssistantPluginActionExecutionInput,
  AssistantPluginAuthorizationContext,
  AssistantPluginAuthorizationTarget,
} from './types';
import {
  executeRemoteXpcHidInput,
  remoteXpcHidStatus,
  stopRemoteXpcHidForDevice,
  tryRemoteXpcDaemonScreenshot,
} from './ios/remote-xpc-hid';
import {
  bounded,
  type DisplayGeometry,
  hasPdfEofMarkerAtTail,
  optionalString,
  physicalInputBatchSteps,
  pngDisplayGeometry,
  redacted,
  requireAppDocumentPath,
  requireBundleId,
  requireFiniteNumber,
  requireString,
  validatePhysicalInputBatchCoordinates,
} from './ios/physical-device-validation';
import {
  iosPhysicalDeviceActions,
  iosPhysicalDeviceCapabilities,
  isIosPhysicalDeviceAction,
} from './ios/physical-device-manifest';

export { hasPdfEofMarkerAtTail, iosPhysicalDeviceActions, iosPhysicalDeviceCapabilities, isIosPhysicalDeviceAction };

const PROVIDER = 'ios-device' as const;
const SESSION_EXPIRY_MS = 2 * 60 * 60_000;
const CORE_DEVICE_READY_CACHE_MS = 5 * 60_000;
const INPUT_UNLOCK_CACHE_MS = 60_000;
const INPUT_DISPLAY_CACHE_MS = 5 * 60_000;
const INPUT_FOREGROUND_OBSERVATION_TTL_MS = 30_000;
const MAX_EVENTS = 200;
const MAX_EXPORTED_DOCUMENT_BYTES = 20 * 1024 * 1024;
const MAX_DOCUMENT_INDEX_BYTES = 512 * 1024;
const MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024;

interface CommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  command: string[];
}

interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface IosPhysicalDeviceRuntimeHooks {
  platform(): NodeJS.Platform;
  now(): Date;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  runCommand(command: string, args: string[], options?: CommandOptions): CommandResult;
  runCommandAsync(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;
}

function runCommandSync(command: string, args: string[], options: CommandOptions = {}): CommandResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? result.error?.message ?? ''),
    command: [command, ...args],
  };
}

async function runCommandAsync(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
  const result = await runBoundedProcess(command, args, {
    cwd: options.cwd ?? process.cwd(),
    env: options.env,
    timeoutMs: options.timeoutMs ?? 30_000,
    maxOutputBytes: 4 * 1024 * 1024,
    signal: options.signal,
  });
  return {
    ok: result.ok,
    status: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    command: [command, ...args],
  };
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new AssistantPluginError('PLUGIN_ACTION_CANCELLED', 'The physical iPhone action was cancelled.', {
          retryable: false,
        }),
      );
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new AssistantPluginError('PLUGIN_ACTION_CANCELLED', 'The physical iPhone action was cancelled.', {
          retryable: false,
        }),
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const defaultHooks: IosPhysicalDeviceRuntimeHooks = {
  platform: () => process.platform,
  now: () => new Date(),
  sleep: sleepWithSignal,
  runCommand: runCommandSync,
  runCommandAsync,
};

let hooks: IosPhysicalDeviceRuntimeHooks = { ...defaultHooks };
let testHooksActive = false;

export function setIosPhysicalDeviceRuntimeHooksForTest(overrides: Partial<IosPhysicalDeviceRuntimeHooks>): void {
  testHooksActive = true;
  hooks = {
    ...defaultHooks,
    ...(overrides.sleep ? {} : { sleep: async () => {} }),
    ...overrides,
  };
  if (overrides.runCommand && !overrides.runCommandAsync) {
    hooks.runCommandAsync = async (command, args, options = {}) => overrides.runCommand!(command, args, options);
  }
}

export function resetIosPhysicalDeviceRuntimeHooksForTest(): void {
  testHooksActive = false;
  hooks = { ...defaultHooks };
  coreDeviceReadyCache = undefined;
}

interface PhysicalDevice {
  identifier: string;
  udid?: string;
  name: string;
  model?: string;
  productType?: string;
  osVersion?: string;
  osBuild?: string;
  pairingState?: string;
  tunnelState?: string;
  transportType?: string;
  bootState?: string;
  developerMode?: string;
  ddiServicesAvailable: boolean;
  screenshotAvailable: boolean;
  connected: boolean;
}

interface PhysicalDeviceCapabilitySummary {
  applicationControl: boolean;
  screenshot: boolean;
  displayInfo: boolean;
  lockState: boolean;
  viewDeviceScreen: boolean;
  hidDigitizer: boolean;
  hidKeyboard: boolean;
  hidScroll: boolean;
  hidButton: boolean;
  universalHid: boolean;
}

interface InstalledApp {
  name: string;
  bundleIdentifier: string;
  bundleVersion?: string;
  version?: string;
  removable?: boolean;
}

interface PhysicalEvent {
  at: string;
  type: string;
  details?: unknown;
}

interface CachedDisplayGeometry extends DisplayGeometry {
  observedAt: string;
}

interface PhysicalScreenshotObservation {
  observationId: string;
  observedAt: string;
  label: string;
}

interface PhysicalForegroundObservation {
  observationId: string;
  screenshotObservedAt: string;
  confirmedAt: string;
  bundleId: string;
}

interface PhysicalSessionState {
  schemaVersion: 1;
  interactionId: string;
  device: PhysicalDevice;
  bundleId: string;
  display?: CachedDisplayGeometry;
  unlockVerifiedAt?: string;
  lastScreenshot?: PhysicalScreenshotObservation;
  foregroundObservation?: PhysicalForegroundObservation;
  events: PhysicalEvent[];
}

interface CoreDeviceStatus {
  available: boolean;
  platform: NodeJS.Platform;
  coreDeviceReady: boolean;
  devicectlVersion?: string;
  reason?: string;
  probed?: boolean;
}

type TimingStages = Record<string, { ms: number; cached?: boolean }>;
let coreDeviceReadyCache: { checkedAtMs: number; status: CoreDeviceStatus } | undefined;

function timestamp(): string {
  return hooks.now().toISOString();
}

function elapsedMs(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 100) / 100;
}

function recordTiming(stages: TimingStages, name: string, startedAt: number, cached?: boolean): void {
  stages[name] = { ms: elapsedMs(startedAt), ...(cached === undefined ? {} : { cached }) };
}

function finishTimedResult(
  actionStartedAt: number,
  stages: TimingStages,
  result: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...result,
    timing: {
      totalMs: elapsedMs(actionStartedAt),
      stages,
    },
  };
}

function cacheAgeMs(observedAt: string | undefined): number | undefined {
  if (!observedAt) return undefined;
  const parsed = Date.parse(observedAt);
  return Number.isFinite(parsed) ? Math.max(0, hooks.now().getTime() - parsed) : undefined;
}

function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'ios-device';
}

function controllerRoot(input: AssistantPluginActionExecutionInput): string {
  return repositoryControllerRoot(input.controllerHome, input.repoId);
}

function providerRoot(input: AssistantPluginActionExecutionInput): string {
  const path = join(controllerRoot(input), 'interactions', 'ios-physical-device');
  mkdirSync(path, { recursive: true });
  return path;
}

function statePath(input: AssistantPluginActionExecutionInput, interactionId: string): string {
  return join(providerRoot(input), 'state', `${sanitize(interactionId)}.json`);
}

function artifactDir(input: AssistantPluginActionExecutionInput, interactionId: string): string {
  const path = join(controllerRoot(input), 'artifacts', 'ios', 'physical-device', sanitize(interactionId));
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) {
    throw new AssistantPluginError(
      'IOS_DEVICE_ARTIFACT_DIR_INVALID',
      'The private iPhone artifact directory is not a regular directory.',
      { retryable: false },
    );
  }
  chmodSync(path, 0o700);
  return path;
}

function readState(
  input: AssistantPluginActionExecutionInput,
  interactionId: string,
): PhysicalSessionState | undefined {
  const value = readJsonFile<PhysicalSessionState | undefined>(statePath(input, interactionId), undefined);
  return value?.schemaVersion === 1 && value.interactionId === interactionId ? value : undefined;
}

function writeState(input: AssistantPluginActionExecutionInput, state: PhysicalSessionState): PhysicalSessionState {
  writeJsonAtomic(statePath(input, state.interactionId), state);
  return state;
}

function appendEvent(
  input: AssistantPluginActionExecutionInput,
  interactionId: string,
  type: string,
  details?: unknown,
): PhysicalSessionState | undefined {
  const state = readState(input, interactionId);
  if (!state) return undefined;
  state.events.push({ at: timestamp(), type, details: redacted(details) });
  state.events = state.events.slice(-MAX_EVENTS);
  return writeState(input, state);
}

function requireBoundedPhysicalAppBundle(input: AssistantPluginActionExecutionInput, value: unknown): string {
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

interface SignedPhysicalAppIdentity {
  bundleId: string;
  cdHash: string;
}

function signedPhysicalAppIdentity(
  input: AssistantPluginActionExecutionInput,
  appPath: string,
): SignedPhysicalAppIdentity {
  const verified = hooks.runCommand('codesign', ['--verify', '--deep', '--strict', appPath], {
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
  const described = hooks.runCommand('codesign', ['-d', '--verbose=4', appPath], {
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

function repositoryProductionBundleId(input: AssistantPluginActionExecutionInput): string | undefined {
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

function commandFailure(result: CommandResult, code: string, fallback: string): never {
  throw new AssistantPluginError(code, result.stderr.trim() || result.stdout.trim() || fallback, {
    retryable: false,
    details: {
      status: result.status,
      command: result.command,
      stdout: result.stdout.slice(0, 8_000),
      stderr: result.stderr.slice(0, 8_000),
    },
  });
}

async function runCoreJson(
  input: AssistantPluginActionExecutionInput,
  args: string[],
  code: string,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  if (hooks.platform() !== 'darwin') {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      'Physical iOS device support requires macOS and Xcode CoreDevice.',
      { retryable: false },
    );
  }
  const result = await hooks.runCommandAsync('xcrun', ['devicectl', ...args, '--json-output', '-'], {
    cwd: input.repoRoot,
    timeoutMs,
    signal: input.signal,
  });
  if (!result.ok) return commandFailure(result, code, 'CoreDevice command failed.');
  let parsed: Record<string, unknown> | undefined;
  try {
    const value = JSON.parse(result.stdout.trim());
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    // Structured error below.
  }
  const info = parsed?.info && typeof parsed.info === 'object' ? (parsed.info as Record<string, unknown>) : undefined;
  if (!parsed || info?.outcome === 'failure') return commandFailure(result, code, 'CoreDevice returned invalid JSON.');
  return parsed;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === 'string' && String(value[key]).trim() ? String(value[key]).trim() : undefined;
}

function capabilityNames(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .map((entry) => stringField(objectValue(entry), 'name'))
    .filter((entry): entry is string => Boolean(entry));
}

function capabilitySummary(names: string[]): PhysicalDeviceCapabilitySummary {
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

async function physicalDevices(input: AssistantPluginActionExecutionInput): Promise<PhysicalDevice[]> {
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

async function selectDevice(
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

function isTransientLockStateResourceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Could not allocate a resource|0xE8000003|-402653181/i.test(message);
}

function isCoreDeviceTunnelOrLockAssertionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /CoreDeviceError error 4016|0xFB0|CurrentlyAssertableStates\s*=\s*\(\s*\)|remoteServiceDiscoveryTrustedConnectivityAvailable/i.test(
    message,
  );
}

async function physicalDeviceLockState(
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
        await hooks.sleep(250, input.signal);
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

async function requirePhysicalDeviceUnlocked(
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

async function physicalDisplayGeometry(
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

async function sessionDisplayGeometry(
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

async function requireSessionUnlocked(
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

async function physicalDeviceInfo(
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

async function installedApps(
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

function expirePhysicalDeviceSessions(input: AssistantPluginActionExecutionInput): number {
  const nowMs = hooks.now().getTime();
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

function deviceOwnershipError(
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

function reusablePhysicalSession(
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

function requireRecord(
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
  if (isInteractionSessionActive(record.status) && hooks.now().getTime() >= Date.parse(record.expiresAt)) {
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
      expiresAt: new Date(hooks.now().getTime() + SESSION_EXPIRY_MS).toISOString(),
    });
    if (active) return { record: active, state };
  }
  return { record, state };
}

function physicalDeviceStatusFromResult(result: CommandResult, platform: NodeJS.Platform): CoreDeviceStatus {
  return {
    available: result.ok,
    platform,
    coreDeviceReady: result.ok,
    devicectlVersion: result.ok ? result.stdout.trim() : undefined,
    reason: result.ok ? undefined : result.stderr || result.stdout || 'xcrun devicectl is unavailable.',
    probed: true,
  };
}

export function iosPhysicalDeviceStatus(): CoreDeviceStatus {
  const platform = hooks.platform();
  if (platform !== 'darwin') {
    coreDeviceReadyCache = undefined;
    return {
      available: false,
      platform,
      coreDeviceReady: false,
      reason: 'Physical iOS device support requires macOS and Xcode.',
      probed: true,
    };
  }
  const cached = coreDeviceReadyCache;
  if (cached && hooks.now().getTime() - cached.checkedAtMs <= CORE_DEVICE_READY_CACHE_MS) return cached.status;
  return {
    available: false,
    platform,
    coreDeviceReady: false,
    reason: 'CoreDevice readiness has not been probed by an explicit asynchronous action in this runtime yet.',
    probed: false,
  };
}

function persistedCoreDeviceCachePath(controllerHome: string): string {
  const dir = join(controllerHome, 'runtime', 'device-input');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, 'coredevice-ready.json');
}

function readPersistedCoreDeviceStatus(
  controllerHome: string,
  platform: NodeJS.Platform,
): CoreDeviceStatus | undefined {
  if (testHooksActive) return undefined;
  try {
    const path = persistedCoreDeviceCachePath(controllerHome);
    if (!existsSync(path)) return undefined;
    const raw = readJsonFile<Record<string, unknown>>(path);
    const checkedAtMs = typeof raw?.checkedAtMs === 'number' ? raw.checkedAtMs : Number.NaN;
    const developerDir = process.env.DEVELOPER_DIR ?? '';
    if (
      raw?.schemaVersion !== 1 ||
      raw.platform !== platform ||
      raw.developerDir !== developerDir ||
      !Number.isFinite(checkedAtMs) ||
      hooks.now().getTime() - checkedAtMs > CORE_DEVICE_READY_CACHE_MS
    ) {
      return undefined;
    }
    const status = raw.status as CoreDeviceStatus | undefined;
    return status?.coreDeviceReady === true ? status : undefined;
  } catch {
    return undefined;
  }
}

function writePersistedCoreDeviceStatus(controllerHome: string, status: CoreDeviceStatus): void {
  if (testHooksActive || !status.coreDeviceReady) return;
  try {
    const path = persistedCoreDeviceCachePath(controllerHome);
    writeJsonAtomic(path, {
      schemaVersion: 1,
      checkedAtMs: hooks.now().getTime(),
      platform: status.platform,
      developerDir: process.env.DEVELOPER_DIR ?? '',
      status,
    });
    chmodSync(path, 0o600);
  } catch {
    // Non-fatal cache write error.
  }
}

async function iosPhysicalDeviceActionStatus(input: AssistantPluginActionExecutionInput): Promise<CoreDeviceStatus> {
  const platform = hooks.platform();
  if (platform !== 'darwin') return iosPhysicalDeviceStatus();
  const result = await hooks.runCommandAsync('xcrun', ['devicectl', '--version'], {
    cwd: input.repoRoot,
    timeoutMs: Math.min(5_000, input.timeoutMs ?? 5_000),
    signal: input.signal,
  });
  const status = physicalDeviceStatusFromResult(result, platform);
  coreDeviceReadyCache = status.coreDeviceReady ? { checkedAtMs: hooks.now().getTime(), status } : undefined;
  if (status.coreDeviceReady) writePersistedCoreDeviceStatus(input.controllerHome, status);
  return status;
}

async function cachedIosPhysicalDeviceActionStatus(
  input: AssistantPluginActionExecutionInput,
): Promise<{ status: CoreDeviceStatus; cached: boolean }> {
  const cached = coreDeviceReadyCache;
  if (cached && hooks.now().getTime() - cached.checkedAtMs <= CORE_DEVICE_READY_CACHE_MS) {
    return { status: cached.status, cached: true };
  }
  const platform = hooks.platform();
  if (platform === 'darwin') {
    const persisted = readPersistedCoreDeviceStatus(input.controllerHome, platform);
    if (persisted) {
      coreDeviceReadyCache = { checkedAtMs: hooks.now().getTime(), status: persisted };
      return { status: persisted, cached: true };
    }
  }
  return { status: await iosPhysicalDeviceActionStatus(input), cached: false };
}

function recentScreenshotObservation(
  state: PhysicalSessionState,
  observationId: string,
): { observation: PhysicalScreenshotObservation; ageMs: number } {
  const observation = state.lastScreenshot;
  const ageMs = cacheAgeMs(observation?.observedAt);
  if (
    !observation ||
    observation.observationId !== observationId ||
    ageMs === undefined ||
    ageMs > INPUT_FOREGROUND_OBSERVATION_TTL_MS
  ) {
    throw new AssistantPluginError(
      'IOS_DEVICE_SCREEN_OBSERVATION_REQUIRED',
      'A fresh matching CoreDevice screenshot observation is required before screen-relative physical input.',
      {
        retryable: true,
        details: {
          deviceIdentifier: state.device.identifier,
          expectedObservationId: observation?.observationId,
          providedObservationId: observationId,
          observationAgeMs: ageMs,
          observationTtlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
          hidMutationDispatched: false,
        },
      },
    );
  }
  return { observation, ageMs };
}

function requireObservedPhysicalTargetForeground(state: PhysicalSessionState): PhysicalForegroundObservation {
  const confirmation = state.foregroundObservation;
  const screenshot = state.lastScreenshot;
  const screenshotAgeMs = cacheAgeMs(screenshot?.observedAt);
  const confirmationAgeMs = cacheAgeMs(confirmation?.confirmedAt);
  const valid = Boolean(
    confirmation &&
      screenshot &&
      confirmation.bundleId === state.bundleId &&
      confirmation.observationId === screenshot.observationId &&
      confirmation.screenshotObservedAt === screenshot.observedAt &&
      screenshotAgeMs !== undefined &&
      screenshotAgeMs <= INPUT_FOREGROUND_OBSERVATION_TTL_MS &&
      confirmationAgeMs !== undefined &&
      confirmationAgeMs <= INPUT_FOREGROUND_OBSERVATION_TTL_MS,
  );
  if (!valid || !confirmation) {
    throw new AssistantPluginError(
      'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED',
      `A recent screenshot explicitly confirmed by the Controller as ${state.bundleId} foreground is required before HID input.`,
      {
        retryable: true,
        details: {
          bundleId: state.bundleId,
          deviceIdentifier: state.device.identifier,
          screenshotObservationId: screenshot?.observationId,
          screenshotAgeMs,
          confirmationObservationId: confirmation?.observationId,
          confirmationAgeMs,
          observationTtlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
          hidMutationDispatched: false,
        },
      },
    );
  }
  return confirmation;
}

function resolvePhysicalBatchForegroundObservation(
  state: PhysicalSessionState,
  observationId: string | undefined,
): { foregroundObservation: PhysicalForegroundObservation; source: 'explicit_confirmation'; screenshotAgeMs?: number } {
  // Observation freshness proves only that the screen was captured. It never proves
  // the target app was foreground. Require a separate, model-reviewed confirmation.
  const observed = observationId ? recentScreenshotObservation(state, observationId) : undefined;
  const confirmed = requireObservedPhysicalTargetForeground(state);
  if (observationId && confirmed.observationId !== observationId) {
    throw new AssistantPluginError(
      'IOS_DEVICE_FOREGROUND_OBSERVATION_REQUIRED',
      'The batch observation must match the separately confirmed target-app foreground.',
      { retryable: true, details: { hidMutationDispatched: false } },
    );
  }
  return {
    foregroundObservation: confirmed,
    source: 'explicit_confirmation',
    ...(observed ? { screenshotAgeMs: observed.ageMs } : {}),
  };
}

function consumePhysicalScreenObservation(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
): void {
  state.lastScreenshot = undefined;
  state.foregroundObservation = undefined;
  writeState(input, state);
}

async function waitPhysicalInputBatch(durationMs: number, signal?: AbortSignal): Promise<void> {
  if (durationMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () =>
      finish(
        new AssistantPluginError(
          'PLUGIN_ACTION_CANCELLED',
          'Physical iOS input batch was cancelled during a wait step.',
          { retryable: true },
        ),
      );
    timer = setTimeout(() => finish(), durationMs);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

/** CoreDevice screenshot is the one observation authority for the device. */
async function capturePhysicalScreen(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
  label: string,
): Promise<Record<string, unknown>> {
  const path = join(
    artifactDir(input, state.interactionId),
    `${sanitize(label)}-${hooks.now().getTime()}-${randomUUID()}.png`,
  );
  // A new capture supersedes the old screen. A failed observation cannot leave
  // an earlier foreground confirmation available to authorize subsequent HID.
  state.lastScreenshot = undefined;
  state.foregroundObservation = undefined;
  writeState(input, state);
  try {
    const daemonCapture = testHooksActive
      ? undefined
      : await tryRemoteXpcDaemonScreenshot({
          controllerHome: input.controllerHome,
          deviceIdentifier: state.device.identifier,
          destination: path,
          timeoutMs: 8_000,
        });
    const screenshotResult = daemonCapture
      ? {
          backend: daemonCapture.backend,
          reusedWorker: daemonCapture.reusedWorker,
          bytes: daemonCapture.bytes,
          requestMs: daemonCapture.requestMs,
          ...(daemonCapture.captureMs === undefined ? {} : { captureMs: daemonCapture.captureMs }),
        }
      : await runCoreJson(
          input,
          ['device', 'capture', 'screenshot', '--device', state.device.identifier, '--destination', path],
          'IOS_DEVICE_SCREENSHOT_FAILED',
          60_000,
        );
    if (!existsSync(path)) {
      throw new AssistantPluginError(
        'IOS_DEVICE_SCREENSHOT_MISSING',
        'CoreDevice succeeded without creating the requested screenshot.',
        { retryable: false },
      );
    }
    const file = lstatSync(path);
    // The enclosing directory is 0700 during CoreDevice's write; the finished
    // screenshot itself must also be private before it is read or returned.
    if (file.isFile()) chmodSync(path, 0o600);
    const image = file.isFile() && file.size <= MAX_SCREENSHOT_BYTES && file.size > 0 ? readFileSync(path) : undefined;
    const screenshotDisplay = image ? pngDisplayGeometry(image, state.display?.pointScale) : undefined;
    if (!screenshotDisplay || !image) {
      throw new AssistantPluginError(
        'IOS_DEVICE_SCREENSHOT_INVALID',
        'CoreDevice did not provide a bounded PNG screenshot with valid image dimensions and terminal marker.',
        { retryable: false },
      );
    }
    const screenshotSha256 = createHash('sha256').update(image).digest('hex');
    const observedAt = timestamp();
    const observationId = randomUUID();
    state.display = { ...screenshotDisplay, observedAt };
    state.lastScreenshot = { observationId, observedAt, label };
    state.foregroundObservation = undefined;
    state.events.push({ at: observedAt, type: 'screenshot', details: { label, observationId } });
    state.events = state.events.slice(-MAX_EVENTS);
    writeState(input, state);
    return {
      screenshotResult: bounded(screenshotResult),
      observation: {
        observationId,
        observedAt,
        label,
        ttlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
        screenshotSha256,
        screenshotBytes: image.length,
        width: screenshotDisplay.width,
        height: screenshotDisplay.height,
      },
      foregroundConfirmation: {
        actionId: 'physical_device_confirm_foreground',
        arguments: { interaction_id: state.interactionId, observation_id: observationId, bundle_id: state.bundleId },
        requires: ['independent visual confirmation of target app'],
        ttlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
      },
      artifactCandidates: [
        {
          kind: 'ios_physical_device_screenshot',
          mediaType: 'image/png',
          path,
          sha256: screenshotSha256,
          bytes: image.length,
        },
      ],
    };
  } catch (error) {
    // A partially written or invalid image is not an observation artifact.
    if (existsSync(path)) {
      try {
        unlinkSync(path);
      } catch {
        /* Preserve the original capture failure. */
      }
    }
    throw error;
  }
}

/** After a mutation, screenshot failures are observations, never a reason to retry input. */
async function optionalPostActionCapture(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
  label: string,
  timingStages: TimingStages,
  settleMs = 0,
): Promise<Record<string, unknown>> {
  if (settleMs > 0) {
    const settleStartedAt = performance.now();
    await hooks.sleep(settleMs, input.signal);
    recordTiming(timingStages, 'postActionSettle', settleStartedAt, false);
  }
  const startedAt = performance.now();
  try {
    const capture = await capturePhysicalScreen(input, state, label);
    recordTiming(timingStages, 'postActionScreenshot', startedAt, false);
    const { screenshotResult: _ignored, ...observation } = capture;
    return { ...observation, postActionCapture: { status: 'captured' } };
  } catch (error) {
    recordTiming(timingStages, 'postActionScreenshot', startedAt, false);
    const normalized = toAssistantPluginError(error, {
      code: 'IOS_DEVICE_SCREENSHOT_FAILED',
      message: 'The physical iPhone input completed, but its follow-up screenshot could not be captured.',
      retryable: false,
    });
    // A secondary diagnostic write must not turn a completed HID effect into a replayable error.
    try {
      appendEvent(input, state.interactionId, 'post_action_screenshot_failed', { code: normalized.code });
    } catch {
      /* observation failure remains explicit */
    }
    return {
      postActionCapture: {
        status: 'failed',
        code: normalized.code,
        mutationAlreadyApplied: true,
        retryOnly: 'physical_device_screenshot',
      },
    };
  }
}

function physicalDeviceAuthorizationTarget(device: PhysicalDevice): AssistantPluginAuthorizationTarget {
  const identityFingerprint = createHash('sha256')
    .update(`${device.identifier}\0${device.udid ?? ''}`)
    .digest('hex');
  return {
    kind: 'ios-physical-device',
    id: device.identifier,
    identityFingerprint,
  };
}

function productionInstallAuthorizationTarget(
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

function authorizationTargetMatches(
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

/**
 * Resolve authorization against the exact CoreDevice identity. Interaction ids are
 * intentionally never grant identities: follow-up input actions must recover and
 * verify the immutable device target stored when the session was opened.
 */
export async function resolveIosPhysicalDeviceAuthorizationContext(
  input: AssistantPluginActionExecutionInput,
): Promise<AssistantPluginAuthorizationContext | undefined> {
  const action = iosPhysicalDeviceActions().find((entry) => entry.actionId === input.actionId);
  if (action?.confirmation !== 'authorization') return undefined;

  if (input.actionId === 'physical_device_open' || input.actionId === 'physical_device_install') {
    const selected = await selectDevice(input, input.args.device);
    if (input.actionId === 'physical_device_install') {
      const appPath = requireBoundedPhysicalAppBundle(input, input.args.app_path);
      const identity = signedPhysicalAppIdentity(input, appPath);
      const productionBundleId = repositoryProductionBundleId(input);
      if (productionBundleId && identity.bundleId === productionBundleId) {
        return {
          target: productionInstallAuthorizationTarget(selected, identity),
          expiresInMinutes: 24 * 60,
        };
      }
    }
    return {
      target: physicalDeviceAuthorizationTarget(selected),
      expiresInMinutes: 30 * 24 * 60,
    };
  }

  const { record, state } = requireRecord(input, input.actionId === 'physical_device_close');
  const aliases = new Set([record.targetId, ...(record.targetAliases ?? [])]);
  if (
    record.targetId !== state.device.identifier ||
    !aliases.has(state.device.identifier) ||
    (state.device.udid && !aliases.has(state.device.udid))
  ) {
    throw new AssistantPluginError(
      'IOS_DEVICE_AUTHORIZATION_TARGET_MISMATCH',
      'The persisted physical iOS session no longer matches its exact device authorization identity.',
      {
        retryable: false,
        details: {
          interactionId: record.interactionId,
          sessionTargetId: record.targetId,
          stateDeviceIdentifier: state.device.identifier,
        },
      },
    );
  }
  return {
    target: physicalDeviceAuthorizationTarget(state.device),
    expiresInMinutes: 30 * 24 * 60,
  };
}

export async function executeIosPhysicalDeviceAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  const actionStartedAt = performance.now();
  const timingStages: TimingStages = {};
  if (input.actionId === 'physical_device_status') {
    const startedAt = performance.now();
    const status = await iosPhysicalDeviceActionStatus(input);
    recordTiming(timingStages, 'coreDeviceStatus', startedAt, false);
    return finishTimedResult(actionStartedAt, timingStages, { provider: 'coredevice', ...status });
  }
  const statusStartedAt = performance.now();
  const readiness = await cachedIosPhysicalDeviceActionStatus(input);
  recordTiming(timingStages, 'coreDeviceStatus', statusStartedAt, readiness.cached);
  const status = readiness.status;
  if (!status.coreDeviceReady) {
    throw new AssistantPluginError('PLUGIN_DEPENDENCY_MISSING', status.reason ?? 'Xcode CoreDevice is unavailable.', {
      retryable: false,
      details: { ...status },
    });
  }
  if (input.actionId === 'physical_device_list') {
    return { provider: 'coredevice', devices: await physicalDevices(input) };
  }
  if (input.actionId === 'physical_device_info') {
    const selected = await selectDevice(input, input.args.device);
    return { provider: 'coredevice', ...(await physicalDeviceInfo(input, selected)) };
  }
  if (input.actionId === 'physical_device_apps') {
    const selected = await selectDevice(input, input.args.device);
    const bundleId = requireBundleId(input.args.bundle_id);
    return { provider: 'coredevice', device: selected, apps: await installedApps(input, selected, bundleId) };
  }
  if (input.actionId === 'physical_device_install') {
    const selectStartedAt = performance.now();
    const selected = await selectDevice(input, input.args.device);
    recordTiming(timingStages, 'deviceSelection', selectStartedAt, false);
    if (!selected.connected) {
      throw new AssistantPluginError(
        'IOS_DEVICE_NOT_CONNECTED',
        'The selected paired iPhone has no usable CoreDevice connection; app installation was not attempted.',
        { retryable: true },
      );
    }
    const appPath = requireBoundedPhysicalAppBundle(input, input.args.app_path);
    const identity = signedPhysicalAppIdentity(input, appPath);
    const productionBundleId = repositoryProductionBundleId(input);
    if (productionBundleId && identity.bundleId === productionBundleId) {
      const requiredTarget = productionInstallAuthorizationTarget(selected, identity);
      if (!authorizationTargetMatches(input.authorizedTarget, requiredTarget)) {
        throw new AssistantPluginError(
          'IOS_DEVICE_PRODUCTION_INSTALL_AUTHORIZATION_REQUIRED',
          'Replacing the repository production Bundle ID requires authorization bound to this exact signed app artifact.',
          {
            retryable: false,
            details: { bundleId: identity.bundleId, cdHash: identity.cdHash },
          },
        );
      }
    }
    const installStartedAt = performance.now();
    const response = await runCoreJson(
      input,
      ['device', 'install', 'app', '--device', selected.identifier, appPath],
      'IOS_DEVICE_INSTALL_FAILED',
      3 * 60_000,
    );
    recordTiming(timingStages, 'appInstall', installStartedAt, false);
    const binaryModifiedAt = (() => {
      try {
        let newestMs = statSync(appPath).mtimeMs;
        for (const entry of readdirSync(appPath)) {
          if (entry.endsWith('.debug.dylib') || entry === basename(appPath, '.app')) {
            const entryStat = statSync(join(appPath, entry));
            if (entryStat.mtimeMs > newestMs) newestMs = entryStat.mtimeMs;
          }
        }
        return new Date(newestMs).toISOString();
      } catch {
        return undefined;
      }
    })();
    return finishTimedResult(actionStartedAt, timingStages, {
      provider: 'coredevice',
      device: selected,
      installed: true,
      appPath: relative(input.repoRoot, appPath),
      bundleId: identity.bundleId,
      cdHash: identity.cdHash,
      binaryModifiedAt,
      result: objectValue(response.result),
    });
  }
  if (input.actionId === 'physical_device_open') {
    const selectStartedAt = performance.now();
    const selected = await selectDevice(input, input.args.device);
    recordTiming(timingStages, 'deviceSelection', selectStartedAt, false);
    if (!selected.connected) {
      throw new AssistantPluginError(
        'IOS_DEVICE_NOT_CONNECTED',
        'The selected paired iPhone has no usable CoreDevice connection; app activation was not attempted.',
        { retryable: true },
      );
    }
    const bundleId = requireBundleId(input.args.bundle_id);
    const appsStartedAt = performance.now();
    const lockStartedAt = performance.now();
    const appsPromise = installedApps(input, selected, bundleId).finally(() =>
      recordTiming(timingStages, 'installedAppLookup', appsStartedAt, false),
    );
    const lockPromise = requirePhysicalDeviceUnlocked(input, selected).finally(() =>
      recordTiming(timingStages, 'lockState', lockStartedAt, false),
    );
    const [apps] = await Promise.all([appsPromise, lockPromise]);
    if (apps.length !== 1) {
      throw new AssistantPluginError(
        'IOS_DEVICE_APP_NOT_INSTALLED',
        `The app ${bundleId} is not installed on the selected iPhone.`,
        { retryable: false },
      );
    }
    const selectedAliases = [selected.identifier, selected.udid];
    const sessionLookupStartedAt = performance.now();
    const expiredSessionCount = expirePhysicalDeviceSessions(input);
    pruneInteractionSessions(input.repoRoot, PROVIDER, 100);
    const reusable = reusablePhysicalSession(input, selected, bundleId);
    const conflict = listInteractionSessions(input.repoRoot, PROVIDER).find(
      (entry) => isInteractionSessionActive(entry.status) && interactionMayOwnTarget(entry, selectedAliases),
    );
    recordTiming(timingStages, 'sessionLookup', sessionLookupStartedAt, false);
    if (expiredSessionCount > 0) timingStages.sessionReconcile = { ms: timingStages.sessionLookup.ms, cached: false };
    if (reusable) {
      const ownership = ensureIosDeviceOwnership(
        input.controllerHome,
        input.repoId,
        reusable.interactionId,
        iosCoreDeviceOwnershipId(selected),
      );
      if (!ownership.acquired) throw deviceOwnershipError(selected, ownership);
      const existingState = readState(input, reusable.interactionId);
      if (!existingState) {
        patchInteractionSession(input.repoRoot, PROVIDER, reusable.interactionId, {
          status: 'failed',
          error: {
            code: 'IOS_DEVICE_SESSION_STATE_MISSING',
            message: 'The existing physical iPhone session has no recoverable state.',
          },
        });
        appendEvent(input, reusable.interactionId, 'session_state_missing');
        releaseIosDeviceOwnership(
          input.controllerHome,
          input.repoId,
          reusable.interactionId,
          iosCoreDeviceOwnershipId(selected),
        );
        throw new AssistantPluginError(
          'IOS_DEVICE_SESSION_STATE_MISSING',
          'The existing physical iPhone session has no recoverable state.',
          { retryable: false },
        );
      }
      // Owning a session never proves the target app remains in the foreground.
      // Invalidate the old observation BEFORE activating another foreground app.
      existingState.lastScreenshot = undefined;
      existingState.foregroundObservation = undefined;
      writeState(input, existingState);
      const activationArgs = ['device', 'process', 'launch', '--device', selected.identifier, '--activate'];
      if (input.args.relaunch === true) activationArgs.push('--terminate-existing');
      activationArgs.push(bundleId);
      const activationStartedAt = performance.now();
      const activation = await runCoreJson(input, activationArgs, 'IOS_DEVICE_LAUNCH_FAILED', 60_000).finally(() =>
        recordTiming(timingStages, 'activationRequest', activationStartedAt, false),
      );
      appendEvent(input, reusable.interactionId, 'app_activated', { bundleId, relaunch: input.args.relaunch === true });
      const active =
        patchInteractionSession(input.repoRoot, PROVIDER, reusable.interactionId, {
          expiresAt: new Date(hooks.now().getTime() + SESSION_EXPIRY_MS).toISOString(),
        }) ?? reusable;
      const nextObservation =
        input.args.observe_after_open === true
          ? await optionalPostActionCapture(input, existingState, 'resume', timingStages, 700)
          : {};
      return finishTimedResult(actionStartedAt, timingStages, {
        ...nextObservation,
        provider: 'coredevice',
        interaction: active,
        device: selected,
        app: apps[0],
        launch: bounded(activation),
        foregroundVerification: { authority: 'screenshot_observation', required: true },
        reusedSession: true,
        controlPlane: {
          lifecycle: 'coredevice',
          observation: 'coredevice',
          input: 'remote-xpc-hid',
          semanticFallback: 'agent-device',
          runnerOwned: false,
        },
      });
    }
    if (conflict) {
      throw new AssistantPluginError(
        'PLUGIN_RESOURCE_BUSY',
        'The selected iPhone already has an active forge interaction.',
        {
          retryable: true,
          details: {
            interactionId: conflict.interactionId,
            targetId: conflict.targetId,
            resourceProvider: conflict.provider,
            automationEngine: interactionAutomationEngine(conflict),
          },
        },
      );
    }
    const interactionId = `ios_device_${randomUUID()}`;
    const ownership = ensureIosDeviceOwnership(
      input.controllerHome,
      input.repoId,
      interactionId,
      iosCoreDeviceOwnershipId(selected),
    );
    if (!ownership.acquired) throw deviceOwnershipError(selected, ownership);
    const createdAt = timestamp();
    const record: InteractionSessionRecord = {
      schemaVersion: 1,
      interactionId,
      provider: PROVIDER,
      engine: 'coredevice',
      sessionId: `forge-${sanitize(interactionId).slice(-40)}`,
      targetId: selected.identifier,
      targetAliases: selectedAliases.filter((value): value is string => Boolean(value)),
      status: 'starting',
      reason: 'ios_physical_device_automation',
      instructions: bundleId,
      owner: { repoId: input.repoId, requestId: input.requestId, jobId: input.jobId },
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date(hooks.now().getTime() + SESSION_EXPIRY_MS).toISOString(),
    };
    writeInteractionSession(input.repoRoot, record);
    const state: PhysicalSessionState = {
      schemaVersion: 1,
      interactionId,
      device: selected,
      bundleId,
      unlockVerifiedAt: createdAt,
      events: [
        { at: createdAt, type: 'session_created', details: { bundleId, deviceIdentifier: selected.identifier } },
      ],
    };
    const statePersistStartedAt = performance.now();
    writeState(input, state);
    recordTiming(timingStages, 'eventPersistence', statePersistStartedAt, false);
    try {
      const args = ['device', 'process', 'launch', '--device', selected.identifier, '--activate'];
      if (input.args.relaunch === true) args.push('--terminate-existing');
      args.push(bundleId);
      const prewarmStartedAt = performance.now();
      // Separate plugin actions run in isolated processes. Starting a HID worker
      // here cannot accelerate the next input; defer startup to the input action.
      const inputPrewarm: Record<string, unknown> =
        input.args.prewarm_input === true
          ? { backend: 'remote-xpc-hid', state: 'deferred_to_first_input', runnerOwned: false }
          : { backend: 'remote-xpc-hid', state: 'not_requested', runnerOwned: false };
      recordTiming(
        timingStages,
        'hidPrewarm',
        prewarmStartedAt,
        inputPrewarm.state === 'ready' || inputPrewarm.state === 'test' || input.args.prewarm_input !== true,
      );
      const displayStartedAt = performance.now();
      const display =
        input.args.prewarm_input === true && input.args.observe_after_open !== true
          ? await physicalDisplayGeometry(input, selected).then(
              (result) => {
                recordTiming(timingStages, 'displayInfo', displayStartedAt, false);
                return result;
              },
              (error) => {
                recordTiming(timingStages, 'displayInfo', displayStartedAt, false);
                throw error;
              },
            )
          : undefined;
      if (input.args.prewarm_input !== true || input.args.observe_after_open === true)
        recordTiming(timingStages, 'displayInfo', displayStartedAt, true);
      if (display) {
        state.display = { ...display, observedAt: createdAt };
        writeState(input, state);
      }
      const launchStartedAt = performance.now();
      const launchPromise = runCoreJson(input, args, 'IOS_DEVICE_LAUNCH_FAILED', 60_000).finally(() =>
        recordTiming(timingStages, 'activationRequest', launchStartedAt, false),
      );
      const launch = await launchPromise;
      const launchEventStartedAt = performance.now();
      appendEvent(input, interactionId, 'app_launched', { bundleId, relaunch: input.args.relaunch === true });
      recordTiming(timingStages, 'eventPersistence', launchEventStartedAt, false);
      if (input.args.prewarm_input === true) {
        appendEvent(input, interactionId, 'input_prewarm', {
          state: inputPrewarm.state,
          ...(typeof inputPrewarm.waitMs === 'number' ? { waitMs: inputPrewarm.waitMs } : {}),
          ...(typeof inputPrewarm.errorCode === 'string' ? { errorCode: inputPrewarm.errorCode } : {}),
          ...(typeof inputPrewarm.phase === 'string' ? { phase: inputPrewarm.phase } : {}),
        });
      }
      // CoreDevice is the default physical-device substrate. Never probe, start,
      // build, install, or attach an XCTest/WDA runner during ordinary app open.
      // Semantic automation is an explicit opt-in action so repeated computer-use
      // workflows cannot accidentally create fresh Runner lifecycles.
      const active =
        patchInteractionSession(input.repoRoot, PROVIDER, interactionId, { status: 'waiting_for_user' }) ?? record;
      const nextObservation =
        input.args.observe_after_open === true
          ? await optionalPostActionCapture(input, state, 'open', timingStages, 700)
          : {};
      return finishTimedResult(actionStartedAt, timingStages, {
        ...nextObservation,
        provider: 'coredevice',
        interaction: active,
        device: selected,
        app: apps[0],
        launch: bounded(launch),
        foregroundVerification: {
          authority: 'screenshot_observation',
          required: true,
          coreDeviceActivatedWhenStartedHint:
            objectValue(objectValue(launch.result).launchOptions).activatedWhenStarted === true,
        },
        inputPrewarm,
        controlPlane: {
          lifecycle: 'coredevice',
          observation: 'coredevice',
          input: 'remote-xpc-hid',
          semanticFallback: 'agent-device',
          runnerOwned: false,
        },
      });
    } catch (error) {
      stopRemoteXpcHidForDevice(selected.identifier);
      const normalized = toAssistantPluginError(error, {
        code: 'IOS_DEVICE_OPEN_FAILED',
        message: 'The physical iOS app could not be opened.',
        retryable: false,
      });
      patchInteractionSession(input.repoRoot, PROVIDER, interactionId, {
        status: 'failed',
        error: { code: normalized.code, message: normalized.message },
      });
      appendEvent(input, interactionId, 'open_failed', { code: normalized.code, message: normalized.message });
      releaseIosDeviceOwnership(input.controllerHome, input.repoId, interactionId, iosCoreDeviceOwnershipId(selected));
      throw normalized;
    }
  }

  const sessionLookupStartedAt = performance.now();
  const { record, state } = requireRecord(input, input.actionId === 'physical_device_close');
  recordTiming(timingStages, 'sessionLookup', sessionLookupStartedAt, false);
  switch (input.actionId) {
    case 'physical_device_documents_list': {
      if (requireBundleId(input.args.bundle_id) !== state.bundleId) {
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_TARGET_MISMATCH',
          'Document consent does not match the exact app session.',
          { retryable: false },
        );
      }
      if (!state.device.connected) {
        throw new AssistantPluginError('IOS_DEVICE_NOT_CONNECTED', 'Exact iPhone is not connected.', {
          retryable: true,
        });
      }
      let response: Record<string, unknown>;
      try {
        response = await runCoreJson(
          input,
          [
            'device',
            'info',
            'files',
            '--device',
            state.device.identifier,
            '--domain-type',
            'appDataContainer',
            '--domain-identifier',
            state.bundleId,
            '--subdirectory',
            'Documents',
            '--no-recurse',
          ],
          'IOS_DEVICE_DOCUMENT_LIST_FAILED',
          60_000,
        );
      } catch (error) {
        // CoreDevice's raw errors may contain private document names or paths.
        // Keep the stable failure code, not stderr, stdout or command arguments.
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_LIST_UNVERIFIED',
          'The selected app document listing could not be verified.',
          {
            retryable: false,
            details: {
              causeCode: error instanceof AssistantPluginError ? error.code : 'COREDEVICE_LIST_FAILURE',
            },
          },
        );
      }
      const result = objectValue(response.result);
      const entries = Array.isArray(result.files)
        ? result.files
        : Array.isArray(result.entries)
          ? result.entries
          : undefined;
      if (!entries) {
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_LIST_SCHEMA_UNKNOWN',
          'CoreDevice did not return a recognized file listing; no documents were verified.',
          { retryable: false },
        );
      }
      // A recognized top-level array with unrecognized row fields is not an
      // empty directory. Reject it rather than falsely reporting no documents.
      const listedNames = entries.map((entry) =>
        typeof entry === 'string'
          ? entry
          : (stringField(objectValue(entry), 'name') ?? stringField(objectValue(entry), 'fileName')),
      );
      if (listedNames.some((name) => typeof name !== 'string' || !name.trim())) {
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_LIST_SCHEMA_UNKNOWN',
          'CoreDevice returned file entries without recognizable names; document presence is unverified.',
          { retryable: false },
        );
      }
      const names = (listedNames as string[])
        .filter((name) => !name.includes('/') && !name.includes('\\') && /\.(?:pdf|png|jpe?g|heic)$/i.test(name))
        .slice(0, 100);
      return {
        provider: 'coredevice',
        deviceUnmodified: true,
        interactionId: record.interactionId,
        bundleId: state.bundleId,
        domain: 'appDataContainer/Documents',
        names,
        truncated: entries.length > 100,
      };
    }
    case 'physical_device_document_export': {
      if (requireBundleId(input.args.bundle_id) !== state.bundleId) {
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_TARGET_MISMATCH',
          'Document consent does not match the exact app session.',
          { retryable: false },
        );
      }
      if (!state.device.connected) {
        throw new AssistantPluginError('IOS_DEVICE_NOT_CONNECTED', 'Exact iPhone is not connected.', {
          retryable: true,
        });
      }
      const path = requireAppDocumentPath(input.args.path);
      const dir = join(artifactDir(input, record.interactionId), 'private-documents');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) {
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_ARTIFACT_INVALID',
          'The private document directory is not a regular directory.',
          { retryable: false },
        );
      }
      chmodSync(dir, 0o700);
      const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
      const destination = join(dir, randomUUID() + ext);
      try {
        // Validate the existing manifest before copying anything from the
        // phone. Corrupt, oversized or foreign records cannot be overwritten.
        const indexPath = join(dir, 'index.json');
        let entries: Array<Record<string, unknown>> = [];
        if (existsSync(indexPath)) {
          const indexFile = lstatSync(indexPath);
          if (!indexFile.isFile() || indexFile.size <= 0 || indexFile.size > MAX_DOCUMENT_INDEX_BYTES) {
            throw new AssistantPluginError(
              'IOS_DEVICE_DOCUMENT_INDEX_INVALID',
              'The private document index is not a bounded regular file.',
              { retryable: false },
            );
          }
          const prior = readJsonFile<unknown>(indexPath);
          const index = objectValue(prior);
          const stored = index.entries;
          const validEntries =
            Array.isArray(stored) &&
            stored.length <= 500 &&
            stored.every((item) => {
              const row = objectValue(item);
              return (
                typeof row.exportedAt === 'string' &&
                !Number.isNaN(Date.parse(row.exportedAt)) &&
                typeof row.sourcePath === 'string' &&
                /^Documents\/[^/\\]+\.(?:pdf|png|jpe?g|heic)$/i.test(row.sourcePath) &&
                typeof row.artifactName === 'string' &&
                /^[a-f0-9-]{36}\.(?:pdf|png|jpe?g|heic)$/i.test(row.artifactName) &&
                typeof row.sha256 === 'string' &&
                /^[a-f0-9]{64}$/.test(row.sha256) &&
                typeof row.bytes === 'number' &&
                Number.isSafeInteger(row.bytes) &&
                row.bytes > 0 &&
                row.bytes <= MAX_EXPORTED_DOCUMENT_BYTES
              );
            });
          if (
            index.schemaVersion !== 1 ||
            index.bundleId !== state.bundleId ||
            index.interactionId !== record.interactionId ||
            !validEntries
          ) {
            throw new AssistantPluginError(
              'IOS_DEVICE_DOCUMENT_INDEX_INVALID',
              'The private document index belongs to another session or is malformed.',
              { retryable: false },
            );
          }
          entries = stored as Array<Record<string, unknown>>;
        }
        if (entries.length >= 500) {
          throw new AssistantPluginError(
            'IOS_DEVICE_DOCUMENT_INDEX_FULL',
            'The private document index has reached its 500-item limit.',
            { retryable: false },
          );
        }
        await runCoreJson(
          input,
          [
            'device',
            'copy',
            'from',
            '--device',
            state.device.identifier,
            '--domain-type',
            'appDataContainer',
            '--domain-identifier',
            state.bundleId,
            '--source',
            path,
            '--destination',
            destination,
          ],
          'IOS_DEVICE_DOCUMENT_EXPORT_FAILED',
          90_000,
        );
        const file = lstatSync(destination);
        if (!file.isFile() || file.size <= 0 || file.size > MAX_EXPORTED_DOCUMENT_BYTES) {
          throw new AssistantPluginError(
            'IOS_DEVICE_DOCUMENT_EXPORT_INVALID',
            'Expected exactly one nonempty regular document of at most 20 MiB.',
            { retryable: false },
          );
        }
        chmodSync(destination, 0o600);
        const bytes = readFileSync(destination);
        // Validate more than magic bytes: a truncated CoreDevice copy must not
        // become a successful medical-document export or organized index entry.
        const isExpectedFormat =
          ext === '.pdf'
            ? bytes.subarray(0, 5).toString('ascii') === '%PDF-' && hasPdfEofMarkerAtTail(bytes)
            : ext === '.png'
              ? pngDisplayGeometry(bytes) !== undefined
              : ext === '.jpg' || ext === '.jpeg'
                ? bytes.length > 4 &&
                  bytes.subarray(0, 3).toString('hex') === 'ffd8ff' &&
                  bytes.subarray(-2).toString('hex') === 'ffd9'
                : ext === '.heic' &&
                  bytes.length >= 16 &&
                  bytes.subarray(4, 8).toString('ascii') === 'ftyp' &&
                  /^(?:heic|heix|hevc|hevx|mif1|msf1)$/.test(bytes.subarray(8, 12).toString('ascii')) &&
                  bytes.readUInt32BE(0) >= 16 &&
                  bytes.readUInt32BE(0) <= bytes.length;
        if (!isExpectedFormat) {
          throw new AssistantPluginError(
            'IOS_DEVICE_DOCUMENT_FORMAT_INVALID',
            'Exported document framing is invalid or incomplete for the selected file type.',
            { retryable: false },
          );
        }
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        // One canonical export writer also maintains a bounded private index of
        // facts; medical meaning and cross-app classification stay with the model.
        const entry = {
          exportedAt: timestamp(),
          sourcePath: path,
          artifactName: destination.slice(dir.length + 1),
          sha256,
          bytes: file.size,
        };
        // Atomic rename is the last fallible operation before acknowledging the
        // export; a failed index update cannot produce a successful receipt.
        writeJsonAtomic(
          indexPath,
          {
            schemaVersion: 1,
            bundleId: state.bundleId,
            interactionId: record.interactionId,
            entries: [...entries, entry],
          },
          { mode: 0o600 },
        );
        return {
          provider: 'coredevice',
          deviceUnmodified: true,
          externallyUploaded: false,
          interactionId: record.interactionId,
          bundleId: state.bundleId,
          document: {
            domain: 'appDataContainer',
            sourcePath: path,
            localArtifact: destination,
            sha256,
            bytes: file.size,
          },
          organizedIndex: { localArtifact: indexPath, entryCount: entries.length + 1 },
        };
      } catch (error) {
        // Raw CoreDevice error details may contain sensitive document filenames.
        // Never expose those details or retry an unknown/partial copy.
        let cleanup = 'no_partial_artifact';
        if (existsSync(destination)) {
          try {
            unlinkSync(destination);
            cleanup = 'partial_artifact_deleted';
          } catch {
            cleanup = 'partial_artifact_cleanup_failed';
          }
        }
        throw new AssistantPluginError(
          'IOS_DEVICE_DOCUMENT_EXPORT_UNVERIFIED',
          'The selected document export was not verified. Input is not replayable.',
          {
            retryable: false,
            details: {
              causeCode: error instanceof AssistantPluginError ? error.code : 'FILE_VERIFICATION_FAILED',
              cleanup,
            },
          },
        );
      }
    }
    case 'physical_device_screenshot': {
      const captured = await capturePhysicalScreen(
        input,
        state,
        sanitize(optionalString(input.args.label) ?? 'screenshot'),
      );
      const { screenshotResult, ...observation } = captured;
      return finishTimedResult(actionStartedAt, timingStages, {
        provider: 'coredevice',
        interaction: record,
        result: screenshotResult,
        ...observation,
      });
    }
    case 'physical_device_confirm_foreground': {
      const observationId = requireString(input.args.observation_id, 'observation_id');
      const bundleId = requireString(input.args.bundle_id, 'bundle_id');
      if (bundleId !== state.bundleId) {
        throw new AssistantPluginError(
          'IOS_DEVICE_FOREGROUND_OBSERVATION_MISMATCH',
          `Foreground confirmation bundle ${bundleId} does not match session target ${state.bundleId}.`,
          {
            retryable: false,
            details: { expectedBundleId: state.bundleId, providedBundleId: bundleId, hidMutationDispatched: false },
          },
        );
      }
      const { observation, ageMs } = recentScreenshotObservation(state, observationId);
      const confirmedAt = timestamp();
      state.foregroundObservation = {
        observationId: observation.observationId,
        screenshotObservedAt: observation.observedAt,
        confirmedAt,
        bundleId,
      };
      writeState(input, state);
      appendEvent(input, record.interactionId, 'foreground_confirmed', {
        observationId,
        bundleId,
        screenshotAgeMs: ageMs,
      });
      return {
        provider: 'coredevice',
        interaction: record,
        foregroundObservation: {
          observationId,
          bundleId,
          screenshotObservedAt: observation.observedAt,
          confirmedAt,
          ttlMs: INPUT_FOREGROUND_OBSERVATION_TTL_MS,
        },
        deviceUnmodified: true,
      };
    }
    case 'physical_device_observed_tap':
    case 'physical_device_observed_swipe': {
      const lockStartedAt = performance.now();
      const unlock = await requireSessionUnlocked(input, state);
      recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
      if (!state.device.udid)
        throw new AssistantPluginError(
          'IOS_HID_UDID_MISSING',
          'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
          { retryable: false },
        );
      const observationId = requireString(input.args.observation_id, 'observation_id');
      const observationStartedAt = performance.now();
      const { observation, ageMs } = recentScreenshotObservation(state, observationId);
      recordTiming(timingStages, 'screenObservation', observationStartedAt, true);
      const displayStartedAt = performance.now();
      const geometry = await sessionDisplayGeometry(input, state);
      recordTiming(timingStages, 'displayInfo', displayStartedAt, geometry.cached);
      const display = geometry.display;
      const x = requireFiniteNumber(input.args.x, 'x');
      const y = requireFiniteNumber(input.args.y, 'y');
      const swipe = input.actionId === 'physical_device_observed_swipe';
      const x2 = swipe ? requireFiniteNumber(input.args.to_x, 'to_x') : undefined;
      const y2 = swipe ? requireFiniteNumber(input.args.to_y, 'to_y') : undefined;
      const durationMs = swipe && typeof input.args.duration_ms === 'number' ? Math.trunc(input.args.duration_ms) : 250;
      consumePhysicalScreenObservation(input, state);
      const hidStartedAt = performance.now();
      const result = await executeRemoteXpcHidInput({
        controllerHome: input.controllerHome,
        deviceIdentifier: state.device.identifier,
        udid: state.device.udid,
        width: display.width,
        height: display.height,
        action: swipe ? 'swipe' : 'tap',
        x,
        y,
        ...(swipe ? { x2, y2, durationMs } : {}),
      });
      timingStages.hidWorkerReady = {
        ms: result.timings.workerStartupMs + result.timings.workerReadyMs,
        cached: result.reusedWorker,
      };
      timingStages.hidWriteAck = { ms: result.timings.hidMs ?? result.timings.requestMs, cached: false };
      timingStages.hidRequestTotal = { ms: elapsedMs(hidStartedAt), cached: result.reusedWorker };
      appendEvent(input, record.interactionId, swipe ? 'observed_swipe' : 'observed_tap', {
        requestId: input.requestId,
        observationId: observation.observationId,
        observationAgeMs: ageMs,
        x,
        y,
        ...(swipe ? { x2, y2, durationMs } : {}),
        reusedWorker: result.reusedWorker,
      });
      const nextObservation =
        input.args.capture_after === true
          ? await optionalPostActionCapture(input, state, swipe ? 'swipe' : 'tap', timingStages, 250)
          : {};
      return finishTimedResult(actionStartedAt, timingStages, {
        ...nextObservation,
        provider: 'coredevice',
        inputBackend: 'remote-xpc-hid',
        interaction: record,
        display,
        result: bounded(result),
        observationConsumed: true,
      });
    }
    case 'physical_device_batch': {
      const lockStartedAt = performance.now();
      const unlock = await requireSessionUnlocked(input, state);
      recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
      if (!state.device.udid)
        throw new AssistantPluginError(
          'IOS_HID_UDID_MISSING',
          'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
          { retryable: false },
        );
      const steps = physicalInputBatchSteps(input.args.steps);
      let display: DisplayGeometry | undefined;
      if (steps.some((step) => step.kind === 'tap' || step.kind === 'swipe')) {
        const displayStartedAt = performance.now();
        const geometry = await sessionDisplayGeometry(input, state);
        recordTiming(timingStages, 'displayInfo', displayStartedAt, geometry.cached);
        display = geometry.display;
      }
      validatePhysicalInputBatchCoordinates(steps, display);
      const foregroundStartedAt = performance.now();
      const observationId =
        input.args.observation_id === undefined
          ? undefined
          : requireString(input.args.observation_id, 'observation_id');
      const foreground = resolvePhysicalBatchForegroundObservation(state, observationId);
      const foregroundObservation = foreground.foregroundObservation;
      recordTiming(timingStages, 'foregroundObservation', foregroundStartedAt, true);
      consumePhysicalScreenObservation(input, state);
      const batchStartedAt = performance.now();
      const completed: Array<Record<string, unknown>> = [];
      let completedMutations = 0;
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index]!;
        try {
          if (step.kind === 'wait') {
            await waitPhysicalInputBatch(step.durationMs ?? 0, input.signal);
            completed.push({ index, kind: step.kind, durationMs: step.durationMs ?? 0 });
            continue;
          }
          let result: Awaited<ReturnType<typeof executeRemoteXpcHidInput>>;
          if (step.kind === 'tap') {
            result = await executeRemoteXpcHidInput({
              controllerHome: input.controllerHome,
              deviceIdentifier: state.device.identifier,
              udid: state.device.udid,
              width: display?.width,
              height: display?.height,
              action: 'tap',
              x: step.x,
              y: step.y,
            });
          } else if (step.kind === 'swipe') {
            result = await executeRemoteXpcHidInput({
              controllerHome: input.controllerHome,
              deviceIdentifier: state.device.identifier,
              udid: state.device.udid,
              width: display?.width,
              height: display?.height,
              action: 'swipe',
              x: step.x,
              y: step.y,
              x2: step.toX,
              y2: step.toY,
              durationMs: step.durationMs,
            });
          } else {
            result = await executeRemoteXpcHidInput({
              controllerHome: input.controllerHome,
              deviceIdentifier: state.device.identifier,
              udid: state.device.udid,
              action: 'type',
              text: step.text,
              textMode: step.textMode,
              replaceExisting: step.replaceExisting,
            });
          }
          completedMutations += 1;
          completed.push({
            index,
            kind: step.kind,
            reusedWorker: result.reusedWorker,
            requestMs: result.timings.requestMs,
            hidMs: result.timings.hidMs,
            ...(step.kind === 'type' ? { inputMode: objectValue(result.result).inputMode } : {}),
          });
        } catch (error) {
          const normalized = toAssistantPluginError(error, {
            code: 'IOS_HID_BATCH_FAILED',
            message: `Physical iOS input batch failed at step ${index}.`,
            retryable: false,
          });
          const eventStartedAt = performance.now();
          const causeDetails =
            normalized.details && typeof normalized.details === 'object' && !Array.isArray(normalized.details)
              ? (normalized.details as Record<string, unknown>)
              : {};
          const retryWholeBatch = completedMutations === 0 && causeDetails.mutationDispatched === false;
          const causePhase = typeof causeDetails.phase === 'string' ? causeDetails.phase : undefined;
          const causeMutationDispatched =
            typeof causeDetails.mutationDispatched === 'boolean' ? causeDetails.mutationDispatched : undefined;
          const causeMessage = normalized.message.startsWith(`${normalized.code}: `)
            ? normalized.message.slice(normalized.code.length + 2, normalized.code.length + 514)
            : normalized.message.slice(0, 512);
          appendEvent(input, record.interactionId, 'batch_failed', {
            requestId: input.requestId,
            failedStepIndex: index,
            failedStepKind: step.kind,
            completedSteps: completed.length,
            completedMutations,
            retryWholeBatch,
            causeCode: normalized.code,
            ...(causePhase ? { causePhase } : {}),
            ...(causeMutationDispatched === undefined ? {} : { mutationDispatched: causeMutationDispatched }),
            causeMessage,
          });
          recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
          throw new AssistantPluginError(
            'IOS_HID_BATCH_FAILED',
            retryWholeBatch
              ? `Physical iOS input batch stopped at step ${index} before any HID mutation was sent; retrying the whole batch is safe.`
              : `Physical iOS input batch stopped at step ${index}; do not retry the whole batch because an earlier or in-flight step may already have mutated the app.`,
            {
              retryable: retryWholeBatch,
              details: {
                failedStepIndex: index,
                failedStepKind: step.kind,
                completedSteps: completed.length,
                completedMutations,
                retryWholeBatch,
                causeCode: normalized.code,
                ...(causePhase ? { causePhase } : {}),
                ...(causeMutationDispatched === undefined ? {} : { mutationDispatched: causeMutationDispatched }),
                causeMessage,
              },
            },
          );
        }
      }
      recordTiming(timingStages, 'hidBatchTotal', batchStartedAt, false);
      const eventStartedAt = performance.now();
      appendEvent(input, record.interactionId, 'batch_input', {
        requestId: input.requestId,
        stepCount: steps.length,
        mutationCount: completedMutations,
        kinds: steps.map((step) => step.kind),
      });
      recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
      const nextObservation =
        input.args.capture_after === true
          ? await optionalPostActionCapture(input, state, 'batch', timingStages, 250)
          : {};
      return finishTimedResult(actionStartedAt, timingStages, {
        ...nextObservation,
        provider: 'coredevice',
        inputBackend: 'remote-xpc-hid',
        interaction: record,
        ...(display ? { display } : {}),
        completed,
        foregroundObservation: {
          ...foregroundObservation,
          consumed: true,
          source: foreground.source,
          ...(foreground.screenshotAgeMs === undefined ? {} : { screenshotAgeMs: foreground.screenshotAgeMs }),
        },
        executionPlan: {
          foregroundActivations: 0,
          foregroundObservationChecks: 1,
          foregroundObservationSource: foreground.source,
          unlockChecks: unlock.cached ? 0 : 1,
          displayLookups: display ? 1 : 0,
          pluginRoundTrips: 1,
          runnerOwned: false,
        },
      });
    }
    case 'physical_device_tap': {
      const lockStartedAt = performance.now();
      const unlock = await requireSessionUnlocked(input, state);
      recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
      if (!state.device.udid)
        throw new AssistantPluginError(
          'IOS_HID_UDID_MISSING',
          'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
          { retryable: false },
        );
      const displayStartedAt = performance.now();
      const geometry = await sessionDisplayGeometry(input, state);
      recordTiming(timingStages, 'displayInfo', displayStartedAt, geometry.cached);
      const display = geometry.display;
      const x = requireFiniteNumber(input.args.x, 'x');
      const y = requireFiniteNumber(input.args.y, 'y');
      const foregroundStartedAt = performance.now();
      const foregroundObservation = requireObservedPhysicalTargetForeground(state);
      recordTiming(timingStages, 'foregroundObservation', foregroundStartedAt, true);
      consumePhysicalScreenObservation(input, state);
      const hidStartedAt = performance.now();
      const result = await executeRemoteXpcHidInput({
        controllerHome: input.controllerHome,
        deviceIdentifier: state.device.identifier,
        udid: state.device.udid,
        width: display.width,
        height: display.height,
        action: 'tap',
        x,
        y,
      });
      timingStages.hidWorkerReady = {
        ms: result.timings.workerStartupMs + result.timings.workerReadyMs,
        cached: result.reusedWorker,
      };
      timingStages.hidWriteAck = { ms: result.timings.hidMs ?? result.timings.requestMs, cached: false };
      timingStages.hidRequestTotal = { ms: elapsedMs(hidStartedAt), cached: result.reusedWorker };
      const eventStartedAt = performance.now();
      appendEvent(input, record.interactionId, 'tap', {
        requestId: input.requestId,
        x,
        y,
        width: display.width,
        height: display.height,
        reusedWorker: result.reusedWorker,
      });
      recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
      return finishTimedResult(actionStartedAt, timingStages, {
        provider: 'coredevice',
        inputBackend: 'remote-xpc-hid',
        interaction: record,
        display,
        result: bounded(result),
        foregroundObservation: { ...foregroundObservation, consumed: true },
      });
    }
    case 'physical_device_swipe': {
      const lockStartedAt = performance.now();
      const unlock = await requireSessionUnlocked(input, state);
      recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
      if (!state.device.udid)
        throw new AssistantPluginError(
          'IOS_HID_UDID_MISSING',
          'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
          { retryable: false },
        );
      const displayStartedAt = performance.now();
      const geometry = await sessionDisplayGeometry(input, state);
      recordTiming(timingStages, 'displayInfo', displayStartedAt, geometry.cached);
      const display = geometry.display;
      const x = requireFiniteNumber(input.args.x, 'x');
      const y = requireFiniteNumber(input.args.y, 'y');
      const x2 = requireFiniteNumber(input.args.to_x, 'to_x');
      const y2 = requireFiniteNumber(input.args.to_y, 'to_y');
      const durationMs = typeof input.args.duration_ms === 'number' ? Math.trunc(input.args.duration_ms) : 250;
      const foregroundStartedAt = performance.now();
      const foregroundObservation = requireObservedPhysicalTargetForeground(state);
      recordTiming(timingStages, 'foregroundObservation', foregroundStartedAt, true);
      consumePhysicalScreenObservation(input, state);
      const hidStartedAt = performance.now();
      const result = await executeRemoteXpcHidInput({
        controllerHome: input.controllerHome,
        deviceIdentifier: state.device.identifier,
        udid: state.device.udid,
        width: display.width,
        height: display.height,
        action: 'swipe',
        x,
        y,
        x2,
        y2,
        durationMs,
      });
      timingStages.hidWorkerReady = {
        ms: result.timings.workerStartupMs + result.timings.workerReadyMs,
        cached: result.reusedWorker,
      };
      timingStages.hidWriteAck = { ms: result.timings.hidMs ?? result.timings.requestMs, cached: false };
      timingStages.hidRequestTotal = { ms: elapsedMs(hidStartedAt), cached: result.reusedWorker };
      const eventStartedAt = performance.now();
      appendEvent(input, record.interactionId, 'swipe', {
        requestId: input.requestId,
        from: [x, y],
        to: [x2, y2],
        durationMs,
        reusedWorker: result.reusedWorker,
      });
      recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
      return finishTimedResult(actionStartedAt, timingStages, {
        provider: 'coredevice',
        inputBackend: 'remote-xpc-hid',
        interaction: record,
        display,
        result: bounded(result),
        foregroundObservation: { ...foregroundObservation, consumed: true },
      });
    }
    case 'physical_device_type_text': {
      const lockStartedAt = performance.now();
      const unlock = await requireSessionUnlocked(input, state);
      recordTiming(timingStages, 'lockState', lockStartedAt, unlock.cached);
      if (!state.device.udid)
        throw new AssistantPluginError(
          'IOS_HID_UDID_MISSING',
          'The selected iPhone does not expose a hardware UDID for RemoteXPC HID.',
          { retryable: false },
        );
      const text = requireString(input.args.text, 'text');
      const textMode = optionalString(input.args.input_mode) ?? 'auto';
      if (!['auto', 'keys', 'pasteboard'].includes(textMode)) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `Unsupported input_mode: ${textMode}.`, {
          retryable: false,
        });
      }
      const foregroundStartedAt = performance.now();
      const foregroundObservation = requireObservedPhysicalTargetForeground(state);
      recordTiming(timingStages, 'foregroundObservation', foregroundStartedAt, true);
      consumePhysicalScreenObservation(input, state);
      const hidStartedAt = performance.now();
      const result = await executeRemoteXpcHidInput({
        controllerHome: input.controllerHome,
        deviceIdentifier: state.device.identifier,
        udid: state.device.udid,
        action: 'type',
        text,
        textMode: textMode as 'auto' | 'keys' | 'pasteboard',
        replaceExisting: input.args.replace_existing === true,
      });
      timingStages.hidWorkerReady = {
        ms: result.timings.workerStartupMs + result.timings.workerReadyMs,
        cached: result.reusedWorker,
      };
      timingStages.hidWriteAck = { ms: result.timings.hidMs ?? result.timings.requestMs, cached: false };
      timingStages.hidRequestTotal = { ms: elapsedMs(hidStartedAt), cached: result.reusedWorker };
      const eventStartedAt = performance.now();
      appendEvent(input, record.interactionId, 'type_text', {
        requestId: input.requestId,
        length: text.length,
        reusedWorker: result.reusedWorker,
      });
      recordTiming(timingStages, 'eventPersistence', eventStartedAt, false);
      return finishTimedResult(actionStartedAt, timingStages, {
        provider: 'coredevice',
        inputBackend: 'remote-xpc-hid',
        interaction: record,
        result: bounded(result),
        text: '<redacted>',
        foregroundObservation: { ...foregroundObservation, consumed: true },
      });
    }
    case 'physical_device_events': {
      const limit = Math.max(
        1,
        Math.min(MAX_EVENTS, typeof input.args.limit === 'number' ? Math.trunc(input.args.limit) : 50),
      );
      return { provider: 'coredevice', interaction: record, events: bounded(state.events.slice(-limit)) };
    }
    case 'physical_device_close': {
      const inputWorkerRelease = stopRemoteXpcHidForDevice(state.device.identifier);
      const wasActive = isInteractionSessionActive(record.status);
      if (!wasActive)
        return {
          provider: 'coredevice',
          interaction: record,
          alreadyClosed: true,
          deviceUnmodified: true,
          inputWorkerRelease,
        };
      patchInteractionSession(input.repoRoot, PROVIDER, record.interactionId, { status: 'closing' });
      appendEvent(input, record.interactionId, 'session_closed', { inputWorkerRelease });
      const finalRecord =
        patchInteractionSession(input.repoRoot, PROVIDER, record.interactionId, {
          status: 'closed',
          error: undefined,
        }) ?? record;
      const deviceOwnershipReleased = releaseIosDeviceOwnership(
        input.controllerHome,
        input.repoId,
        record.interactionId,
        iosCoreDeviceOwnershipId(state.device),
      );
      return {
        provider: 'coredevice',
        interaction: finalRecord,
        deviceUnmodified: true,
        inputWorkerRelease,
        deviceOwnershipReleased,
      };
    }
    default:
      throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `ios/${input.actionId} is not supported.`, {
        retryable: false,
      });
  }
}
