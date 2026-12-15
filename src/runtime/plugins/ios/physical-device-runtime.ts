import { chmodSync, existsSync, lstatSync, mkdirSync } from 'fs';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { performance } from 'perf_hooks';
import { repositoryControllerRoot } from '../../../effects/controller-home';
import { runBoundedProcess } from '../../execution/thin-harness/async-process';
import { readJsonFile, writeJsonAtomic } from '../../shared/json-files';
import { AssistantPluginError } from '../errors';
import type { AssistantPluginActionExecutionInput } from '../types';
import { type DisplayGeometry, redacted } from './physical-device-validation';

export const PROVIDER = 'ios-device' as const;
export const SESSION_EXPIRY_MS = 2 * 60 * 60_000;
export const CORE_DEVICE_READY_CACHE_MS = 5 * 60_000;
export const INPUT_UNLOCK_CACHE_MS = 60_000;
export const INPUT_DISPLAY_CACHE_MS = 5 * 60_000;
export const INPUT_FOREGROUND_OBSERVATION_TTL_MS = 30_000;
export const MAX_EVENTS = 200;
export const MAX_EXPORTED_DOCUMENT_BYTES = 20 * 1024 * 1024;
export const MAX_DOCUMENT_INDEX_BYTES = 512 * 1024;
export const MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024;

export interface CommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  command: string[];
}

export interface CommandOptions {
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

export function runtimeHooks(): IosPhysicalDeviceRuntimeHooks {
  return hooks;
}

export function isTestHooksActive(): boolean {
  return testHooksActive;
}

export interface PhysicalDevice {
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

export interface PhysicalDeviceCapabilitySummary {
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

export interface InstalledApp {
  name: string;
  bundleIdentifier: string;
  bundleVersion?: string;
  version?: string;
  removable?: boolean;
}

export interface PhysicalEvent {
  at: string;
  type: string;
  details?: unknown;
}

export interface CachedDisplayGeometry extends DisplayGeometry {
  observedAt: string;
}

export interface PhysicalScreenshotObservation {
  observationId: string;
  observedAt: string;
  label: string;
}

export interface PhysicalForegroundObservation {
  observationId: string;
  screenshotObservedAt: string;
  confirmedAt: string;
  bundleId: string;
}

export interface PhysicalSessionState {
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

export interface CoreDeviceStatus {
  available: boolean;
  platform: NodeJS.Platform;
  coreDeviceReady: boolean;
  devicectlVersion?: string;
  reason?: string;
  probed?: boolean;
}

export type TimingStages = Record<string, { ms: number; cached?: boolean }>;
let coreDeviceReadyCache: { checkedAtMs: number; status: CoreDeviceStatus } | undefined;

export function timestamp(): string {
  return hooks.now().toISOString();
}

export function elapsedMs(startedAt: number): number {
  return Math.round((performance.now() - startedAt) * 100) / 100;
}

export function recordTiming(stages: TimingStages, name: string, startedAt: number, cached?: boolean): void {
  stages[name] = { ms: elapsedMs(startedAt), ...(cached === undefined ? {} : { cached }) };
}

export function finishTimedResult(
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

export function cacheAgeMs(observedAt: string | undefined): number | undefined {
  if (!observedAt) return undefined;
  const parsed = Date.parse(observedAt);
  return Number.isFinite(parsed) ? Math.max(0, hooks.now().getTime() - parsed) : undefined;
}

export function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'ios-device';
}

export function controllerRoot(input: AssistantPluginActionExecutionInput): string {
  return repositoryControllerRoot(input.controllerHome, input.repoId);
}

export function providerRoot(input: AssistantPluginActionExecutionInput): string {
  const path = join(controllerRoot(input), 'interactions', 'ios-physical-device');
  mkdirSync(path, { recursive: true });
  return path;
}

export function statePath(input: AssistantPluginActionExecutionInput, interactionId: string): string {
  return join(providerRoot(input), 'state', `${sanitize(interactionId)}.json`);
}

export function artifactDir(input: AssistantPluginActionExecutionInput, interactionId: string): string {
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

export function readState(
  input: AssistantPluginActionExecutionInput,
  interactionId: string,
): PhysicalSessionState | undefined {
  const value = readJsonFile<PhysicalSessionState | undefined>(statePath(input, interactionId), undefined);
  return value?.schemaVersion === 1 && value.interactionId === interactionId ? value : undefined;
}

export function writeState(
  input: AssistantPluginActionExecutionInput,
  state: PhysicalSessionState,
): PhysicalSessionState {
  writeJsonAtomic(statePath(input, state.interactionId), state);
  return state;
}

export function appendEvent(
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

export function commandFailure(result: CommandResult, code: string, fallback: string): never {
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

export async function runCoreJson(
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

export function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function stringField(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === 'string' && String(value[key]).trim() ? String(value[key]).trim() : undefined;
}

export function physicalDeviceStatusFromResult(result: CommandResult, platform: NodeJS.Platform): CoreDeviceStatus {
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

export function persistedCoreDeviceCachePath(controllerHome: string): string {
  const dir = join(controllerHome, 'runtime', 'device-input');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, 'coredevice-ready.json');
}

export function readPersistedCoreDeviceStatus(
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

export function writePersistedCoreDeviceStatus(controllerHome: string, status: CoreDeviceStatus): void {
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

export async function iosPhysicalDeviceActionStatus(
  input: AssistantPluginActionExecutionInput,
): Promise<CoreDeviceStatus> {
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

export async function cachedIosPhysicalDeviceActionStatus(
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
