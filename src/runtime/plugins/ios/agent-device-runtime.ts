import { createHash } from 'crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'fs';
import { delimiter, dirname, isAbsolute, join } from 'path';
import { spawnSync } from 'child_process';
import { repositoryControllerRoot } from '../../../effects/controller-home';
import { runBoundedProcess } from '../../execution/thin-harness/async-process';
import { readJsonFile, writeJsonAtomic } from '../../shared/json-files';
import { resolveTrustedNodeExecutable } from '../../shared/trusted-node-executable';
import { AssistantPluginError } from '../errors';
import { withIosDeviceTransientOwnership } from '../ios-device-ownership';
import type { InteractionProvider, InteractionSessionRecord } from '../interaction-session';
import type { AssistantPluginActionExecutionInput } from '../types';
import {
  detectAgentDeviceCapabilities,
  isSupportedAgentDeviceVersion,
  PREFERRED_AGENT_DEVICE_VERSION,
  type AgentDeviceCapabilityProfile,
  type AgentDeviceHelpContract,
} from './agent-device-capabilities';
import { agentDeviceProviderVersionsMatch, configuredAgentDeviceBackendMode } from './agent-device-provider';
import { typedAgentDeviceIdentity } from './agent-device-typed-provider';
import { DEVICE_PROVIDER, optionalString, SIMULATOR_PROVIDER } from './agent-device-batch';

export const IOS_AGENT_DEVICE_VERSION = PREFERRED_AGENT_DEVICE_VERSION;
export const PROVIDERS: InteractionProvider[] = [SIMULATOR_PROVIDER, DEVICE_PROVIDER];
export const STATUS_TTL_MS = 60_000;
export const MAX_JSON_BYTES = 64 * 1024;
export const SESSION_EXPIRY_MS = 2 * 60 * 60_000;
export const DEFAULT_AGENT_DEVICE_IDLE_MS = '300000';

export interface AgentDeviceSigningConfig {
  schemaVersion: 1;
  teamId?: string;
  bundleId?: string;
  developerDir?: string;
}

export interface CommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  command: string[];
  timedOut?: boolean;
  cancelled?: boolean;
}

export interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface IosAgentDeviceRuntimeHooks {
  platform(): NodeJS.Platform;
  now(): Date;
  runCommand(command: string, args: string[], options?: CommandOptions): CommandResult;
  runCommandAsync(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;
}

const defaultHooks: IosAgentDeviceRuntimeHooks = {
  platform: () => process.platform,
  now: () => new Date(),
  runCommand: (command, args, options = {}) => {
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    return {
      ok: result.status === 0 && !timedOut,
      status: result.status,
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? result.error?.message ?? ''),
      command: [command, ...args],
      timedOut,
      cancelled: options.signal?.aborted === true,
    };
  },
  runCommandAsync: async (command, args, options = {}) => {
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
      timedOut: result.timedOut,
      cancelled: result.cancelled,
    };
  },
};

let hooks: IosAgentDeviceRuntimeHooks = { ...defaultHooks };
let testHooksActive = false;
let statusCache: { cacheKey: string; expiresAt: number; value: ReturnType<typeof probeStatus> } | undefined;
export const interactionCommandTails = new Map<string, Promise<void>>();
const PERSISTED_STATUS_TTL_MS = 5 * 60_000;

export function setIosAgentDeviceRuntimeHooksForTest(overrides: Partial<IosAgentDeviceRuntimeHooks>): void {
  testHooksActive = true;
  hooks = { ...defaultHooks, ...overrides };
  if (overrides.runCommand && !overrides.runCommandAsync) {
    hooks.runCommandAsync = async (command, args, options) => overrides.runCommand!(command, args, options);
  }
  statusCache = undefined;
  interactionCommandTails.clear();
}

export function resetIosAgentDeviceRuntimeHooksForTest(): void {
  testHooksActive = false;
  hooks = { ...defaultHooks };
  statusCache = undefined;
  interactionCommandTails.clear();
}

function configuredExecutable(): string | undefined {
  return process.env.FORGE_AGENT_DEVICE_EXECUTABLE?.trim() || undefined;
}

function repoLocalExecutable(repoRoot?: string): string | undefined {
  if (!repoRoot) return undefined;
  const candidates = [
    join(repoRoot, 'node_modules', '.bin', 'agent-device'),
    join(repoRoot, 'node_modules', 'agent-device', 'bin', 'agent-device.mjs'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      return realpathSync(candidate);
    } catch {
      return candidate;
    }
  }
  return undefined;
}

export function executable(repoRoot?: string): string {
  const configured = configuredExecutable();
  if (configured) return configured;
  return repoLocalExecutable(repoRoot) ?? 'agent-device';
}

function resolvedExecutable(repoRoot?: string): string {
  const configured = executable(repoRoot);
  if (isAbsolute(configured)) {
    try {
      return realpathSync(configured);
    } catch {
      return configured;
    }
  }
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(directory, configured);
    if (!existsSync(candidate)) continue;
    try {
      return realpathSync(candidate);
    } catch {
      return candidate;
    }
  }
  return configured;
}

function withTrustedNodePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const node = resolveTrustedNodeExecutable(env).executable;
  if (!node) return env;
  const path = [dirname(node), env.PATH].filter((value): value is string => Boolean(value)).join(delimiter);
  return { ...env, PATH: path };
}

export function timestamp(): string {
  return hooks.now().toISOString();
}

export function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'ios-agent-device';
}

function statusProbeCacheKey(repoRoot?: string): string {
  return [
    hooks.platform(),
    repoRoot ?? '',
    executable(repoRoot),
    resolvedExecutable(repoRoot),
    configuredAgentDeviceBackendMode(),
    process.versions.node,
    process.env.PATH ?? '',
  ].join('|');
}

function shouldInspectAgentDeviceHelp(version: string, profile: AgentDeviceCapabilityProfile): boolean {
  return isSupportedAgentDeviceVersion(version) && profile.source !== 'known-version';
}

function probeStatus(repoRoot?: string) {
  const backendMode = configuredAgentDeviceBackendMode();
  const typedClient = typedAgentDeviceIdentity({ repoRoot });
  if (hooks.platform() !== 'darwin') {
    return {
      available: false,
      probed: true,
      expectedVersion: IOS_AGENT_DEVICE_VERSION,
      supportedVersionPolicy: '>=0.19.3 <0.21.0 with reviewed command contract',
      detectedVersion: undefined,
      executable: executable(repoRoot),
      resolvedExecutable: resolvedExecutable(repoRoot),
      platform: hooks.platform(),
      capabilityProfile: detectAgentDeviceCapabilities('', {}),
      backendMode,
      typedClient,
      reason: 'agent-device iOS support requires macOS.',
    };
  }
  const runtimeEnv = withTrustedNodePath({ ...process.env });
  const result = hooks.runCommand(executable(repoRoot), ['--version'], {
    cwd: repoRoot,
    env: runtimeEnv,
    timeoutMs: 8_000,
  });
  const detectedVersion = result.ok ? result.stdout.trim() : undefined;
  const versionProfile = detectAgentDeviceCapabilities(detectedVersion ?? '', {});
  const shouldProbeHelp = Boolean(
    result.ok && detectedVersion && shouldInspectAgentDeviceHelp(detectedVersion, versionProfile),
  );
  const help: AgentDeviceHelpContract = {};
  if (shouldProbeHelp) {
    const rootHelp = hooks.runCommand(executable(repoRoot), ['help'], {
      cwd: repoRoot,
      env: runtimeEnv,
      timeoutMs: 3_000,
    });
    if (rootHelp.ok) help.root = rootHelp.stdout || rootHelp.stderr;
    for (const topic of ['snapshot', 'press', 'fill', 'batch', 'keyboard'] as const) {
      const topicResult = hooks.runCommand(executable(repoRoot), ['help', topic], {
        cwd: repoRoot,
        env: runtimeEnv,
        timeoutMs: 3_000,
      });
      if (topicResult.ok) help[topic] = topicResult.stdout || topicResult.stderr;
    }
    const pressCommandHelp = hooks.runCommand(executable(repoRoot), ['press', '--help'], {
      cwd: repoRoot,
      env: runtimeEnv,
      timeoutMs: 3_000,
    });
    if (pressCommandHelp.stdout || pressCommandHelp.stderr) {
      help.pressCommand = pressCommandHelp.stdout || pressCommandHelp.stderr;
    }
  }
  const capabilityProfile = shouldProbeHelp
    ? detectAgentDeviceCapabilities(detectedVersion ?? '', help)
    : versionProfile;
  const typedClientWithCompatibility = {
    ...typedClient,
    cliVersion: detectedVersion,
    cliVersionCompatible: agentDeviceProviderVersionsMatch(typedClient.version, detectedVersion),
  };
  const available =
    result.ok &&
    capabilityProfile.versionSupported &&
    Boolean(capabilityProfile.snapshot.interactiveFlag) &&
    capabilityProfile.press.supported &&
    capabilityProfile.fill.supported &&
    capabilityProfile.batch.supported;
  return {
    available,
    probed: true,
    expectedVersion: IOS_AGENT_DEVICE_VERSION,
    supportedVersionPolicy: '>=0.19.3 <0.21.0 with reviewed command contract',
    detectedVersion,
    executable: executable(repoRoot),
    resolvedExecutable: resolvedExecutable(repoRoot),
    platform: hooks.platform(),
    capabilityProfile,
    backendMode,
    typedClient: typedClientWithCompatibility,
    reason: !result.ok
      ? result.stderr || result.stdout || 'agent-device is not installed.'
      : !capabilityProfile.versionSupported
        ? `Unsupported agent-device version ${detectedVersion || 'unknown'}; expected the reviewed >=0.19.3 <0.21.0 contract.`
        : !available
          ? 'The installed agent-device command contract is missing required snapshot, press, fill, or batch capabilities.'
          : undefined,
  };
}

function unprobedAgentDeviceStatus(repoRoot?: string): ReturnType<typeof probeStatus> {
  const backendMode = configuredAgentDeviceBackendMode();
  const typedClient = typedAgentDeviceIdentity({ repoRoot });
  return {
    available: false,
    probed: false,
    expectedVersion: IOS_AGENT_DEVICE_VERSION,
    supportedVersionPolicy: '>=0.19.3 <0.21.0 with reviewed command contract',
    detectedVersion: undefined,
    executable: executable(repoRoot),
    resolvedExecutable: resolvedExecutable(repoRoot),
    platform: hooks.platform(),
    capabilityProfile: detectAgentDeviceCapabilities('', {}),
    backendMode,
    typedClient: { ...typedClient, cliVersion: undefined, cliVersionCompatible: false },
    reason: 'agent-device readiness has not been probed by an explicit asynchronous action in this runtime yet.',
  };
}

export function iosAgentDeviceStatus(options: { forceRefresh?: boolean; repoRoot?: string } = {}) {
  const nowMs = hooks.now().getTime();
  const cacheKey = statusProbeCacheKey(options.repoRoot);
  if (!options.forceRefresh && statusCache && statusCache.cacheKey === cacheKey && statusCache.expiresAt > nowMs)
    return statusCache.value;
  if (hooks.platform() !== 'darwin') return probeStatus(options.repoRoot);
  return unprobedAgentDeviceStatus(options.repoRoot);
}

async function probeStatusAsync(
  input: Pick<AssistantPluginActionExecutionInput, 'repoRoot' | 'signal'>,
): Promise<ReturnType<typeof probeStatus>> {
  const repoRoot = input.repoRoot;
  const backendMode = configuredAgentDeviceBackendMode();
  const typedClient = typedAgentDeviceIdentity({ repoRoot });
  if (hooks.platform() !== 'darwin') return probeStatus(repoRoot);
  const runtimeEnv = withTrustedNodePath({ ...process.env });
  const result = await hooks.runCommandAsync(executable(repoRoot), ['--version'], {
    cwd: repoRoot,
    env: runtimeEnv,
    timeoutMs: 8_000,
    signal: input.signal,
  });
  const detectedVersion = result.ok ? result.stdout.trim() : undefined;
  const versionProfile = detectAgentDeviceCapabilities(detectedVersion ?? '', {});
  const shouldProbeHelp = Boolean(
    result.ok && detectedVersion && shouldInspectAgentDeviceHelp(detectedVersion, versionProfile),
  );
  const help: AgentDeviceHelpContract = {};
  if (shouldProbeHelp) {
    const bin = executable(repoRoot);
    const helpOpts = { cwd: repoRoot, env: runtimeEnv, timeoutMs: 3_000, signal: input.signal };
    const topics = ['snapshot', 'press', 'fill', 'batch', 'keyboard'] as const;
    const allHelpResults = await Promise.all([
      hooks.runCommandAsync(bin, ['help'], helpOpts),
      ...topics.map((topic) => hooks.runCommandAsync(bin, ['help', topic], helpOpts)),
      hooks.runCommandAsync(bin, ['press', '--help'], helpOpts),
    ]);
    const rootHelp = allHelpResults[0]!;
    const topicResults = allHelpResults.slice(1, 1 + topics.length);
    const pressCommandHelp = allHelpResults[1 + topics.length]!;
    if (rootHelp.ok) help.root = rootHelp.stdout || rootHelp.stderr;
    topics.forEach((topic, idx) => {
      const topicResult = topicResults[idx];
      if (topicResult?.ok) help[topic] = topicResult.stdout || topicResult.stderr;
    });
    if (pressCommandHelp.stdout || pressCommandHelp.stderr) {
      help.pressCommand = pressCommandHelp.stdout || pressCommandHelp.stderr;
    }
  }
  const capabilityProfile = shouldProbeHelp
    ? detectAgentDeviceCapabilities(detectedVersion ?? '', help)
    : versionProfile;
  const typedClientWithCompatibility = {
    ...typedClient,
    cliVersion: detectedVersion,
    cliVersionCompatible: agentDeviceProviderVersionsMatch(typedClient.version, detectedVersion),
  };
  const available =
    result.ok &&
    capabilityProfile.versionSupported &&
    Boolean(capabilityProfile.snapshot.interactiveFlag) &&
    capabilityProfile.press.supported &&
    capabilityProfile.fill.supported &&
    capabilityProfile.batch.supported;
  return {
    available,
    probed: true,
    expectedVersion: IOS_AGENT_DEVICE_VERSION,
    supportedVersionPolicy: '>=0.19.3 <0.21.0 with reviewed command contract',
    detectedVersion,
    executable: executable(repoRoot),
    resolvedExecutable: resolvedExecutable(repoRoot),
    platform: hooks.platform(),
    capabilityProfile,
    backendMode,
    typedClient: typedClientWithCompatibility,
    reason: !result.ok
      ? result.stderr || result.stdout || 'agent-device is not installed.'
      : !capabilityProfile.versionSupported
        ? `Unsupported agent-device version ${detectedVersion || 'unknown'}; expected the reviewed >=0.19.3 <0.21.0 contract.`
        : !available
          ? 'The installed agent-device command contract is missing required snapshot, press, fill, or batch capabilities.'
          : undefined,
  };
}

function executableStamp(path?: string): string {
  if (!path) return 'none';
  try {
    const info = statSync(path);
    return `${info.size}:${Math.trunc(info.mtimeMs)}`;
  } catch {
    return 'missing';
  }
}

function persistedStatusCachePath(input: AssistantPluginActionExecutionInput, cacheKey: string): string {
  const dir = join(input.controllerHome, 'runtime', 'ios-agent-device');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = createHash('sha256').update(cacheKey).digest('hex').slice(0, 16);
  return join(dir, `status-cache-${hash}.json`);
}

function readPersistedAgentDeviceStatus(
  input: AssistantPluginActionExecutionInput,
  cacheKey: string,
  nowMs: number,
): ReturnType<typeof probeStatus> | undefined {
  if (testHooksActive) return undefined;
  try {
    const path = persistedStatusCachePath(input, cacheKey);
    if (!existsSync(path)) return undefined;
    const raw = readJsonFile<Record<string, unknown>>(path);
    const expiresAt = typeof raw?.expiresAt === 'number' ? raw.expiresAt : Number.NaN;
    const stamp = executableStamp(resolvedExecutable(input.repoRoot));
    if (
      raw?.schemaVersion !== 1 ||
      raw.cacheKey !== cacheKey ||
      raw.executableStamp !== stamp ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= nowMs
    ) {
      return undefined;
    }
    const value = raw.value as ReturnType<typeof probeStatus> | undefined;
    return value?.available === true ? value : undefined;
  } catch {
    return undefined;
  }
}

function writePersistedAgentDeviceStatus(
  input: AssistantPluginActionExecutionInput,
  cacheKey: string,
  nowMs: number,
  value: ReturnType<typeof probeStatus>,
): void {
  if (testHooksActive || !value.available) return;
  try {
    const path = persistedStatusCachePath(input, cacheKey);
    writeJsonAtomic(path, {
      schemaVersion: 1,
      cacheKey,
      executableStamp: executableStamp(value.resolvedExecutable),
      expiresAt: nowMs + PERSISTED_STATUS_TTL_MS,
      value,
    });
    chmodSync(path, 0o600);
  } catch {
    // Non-fatal cache write error.
  }
}

export async function iosAgentDeviceActionStatus(
  input: AssistantPluginActionExecutionInput,
): Promise<ReturnType<typeof probeStatus>> {
  const nowMs = hooks.now().getTime();
  const cacheKey = statusProbeCacheKey(input.repoRoot);
  if (statusCache && statusCache.cacheKey === cacheKey && statusCache.expiresAt > nowMs) return statusCache.value;
  const persisted = readPersistedAgentDeviceStatus(input, cacheKey, nowMs);
  if (persisted) {
    statusCache = { cacheKey, expiresAt: nowMs + STATUS_TTL_MS, value: persisted };
    return persisted;
  }
  const value = await probeStatusAsync(input);
  statusCache = { cacheKey, expiresAt: nowMs + STATUS_TTL_MS, value };
  if (value.available) writePersistedAgentDeviceStatus(input, cacheKey, nowMs, value);
  return value;
}

export function requireDependency(repoRoot?: string): ReturnType<typeof probeStatus> {
  const status = iosAgentDeviceStatus({ repoRoot });
  if (!status.available) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      status.reason ?? 'A compatible agent-device provider is unavailable.',
      {
        retryable: false,
        details: status,
      },
    );
  }
  return status;
}

export async function requireDependencyAsync(
  input: AssistantPluginActionExecutionInput,
): Promise<ReturnType<typeof probeStatus>> {
  const status = await iosAgentDeviceActionStatus(input);
  if (!status.available) {
    throw new AssistantPluginError(
      'PLUGIN_DEPENDENCY_MISSING',
      status.reason ?? 'A compatible agent-device provider is unavailable.',
      {
        retryable: false,
        details: status,
      },
    );
  }
  return status;
}

export function capabilityProfile(repoRoot?: string): AgentDeviceCapabilityProfile {
  return requireDependency(repoRoot).capabilityProfile;
}

function controllerRoot(input: AssistantPluginActionExecutionInput): string {
  return repositoryControllerRoot(input.controllerHome, input.repoId);
}

function interactionRoot(input: AssistantPluginActionExecutionInput, interactionId: string): string {
  return join(controllerRoot(input), 'interactions', 'ios-agent-device', sanitize(interactionId));
}

function stateDir(input: AssistantPluginActionExecutionInput, interactionId: string): string {
  const path = join(interactionRoot(input, interactionId), 'state');
  mkdirSync(path, { recursive: true });
  return path;
}

function physicalDeviceRuntimeRoot(input: AssistantPluginActionExecutionInput, targetId: string): string {
  const path = join(controllerRoot(input), 'interactions', 'ios-agent-device', 'device-runtime', sanitize(targetId));
  mkdirSync(path, { recursive: true });
  return path;
}

function physicalDeviceRuntimeStateDir(input: AssistantPluginActionExecutionInput, targetId: string): string {
  const path = join(physicalDeviceRuntimeRoot(input, targetId), 'state');
  mkdirSync(path, { recursive: true });
  return path;
}

export function runtimeStateDir(input: AssistantPluginActionExecutionInput, record: InteractionSessionRecord): string {
  // A real iPhone must not get a fresh daemon/Runner cache for every logical
  // interaction. One stable per-device runtime owns provider metadata and any
  // explicitly prepared semantic Runner. Simulator sessions remain isolated.
  return record.provider === DEVICE_PROVIDER
    ? physicalDeviceRuntimeStateDir(input, record.targetId)
    : stateDir(input, record.interactionId);
}

export function targetRuntimeStateDir(
  input: AssistantPluginActionExecutionInput,
  target: AgentDeviceEntry,
): string | undefined {
  return target.kind === 'device' ? physicalDeviceRuntimeStateDir(input, target.id) : undefined;
}

function signingConfigPath(input: AssistantPluginActionExecutionInput, interactionId: string): string {
  return join(interactionRoot(input, interactionId), 'signing.json');
}

function readSigningConfig(
  input: AssistantPluginActionExecutionInput,
  interactionId: string,
): AgentDeviceSigningConfig | undefined {
  const value = readJsonFile<AgentDeviceSigningConfig | undefined>(signingConfigPath(input, interactionId), undefined);
  return value?.schemaVersion === 1 ? value : undefined;
}

export function writeSigningConfig(
  input: AssistantPluginActionExecutionInput,
  interactionId: string,
  config: AgentDeviceSigningConfig,
): void {
  writeJsonAtomic(signingConfigPath(input, interactionId), config);
}

function signingEnv(config?: AgentDeviceSigningConfig): NodeJS.ProcessEnv {
  return {
    ...(config?.teamId ? { AGENT_DEVICE_IOS_TEAM_ID: config.teamId } : {}),
    ...(config?.bundleId ? { AGENT_DEVICE_IOS_BUNDLE_ID: config.bundleId } : {}),
    ...(config?.developerDir ? { DEVELOPER_DIR: config.developerDir } : {}),
  };
}

export function artifactDir(input: AssistantPluginActionExecutionInput, interactionId: string): string {
  const path = join(controllerRoot(input), 'artifacts', 'ios', 'agent-device', sanitize(interactionId));
  mkdirSync(path, { recursive: true });
  return path;
}

export function reclaimClosedSimulatorInteractionState(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
): void {
  if (record.provider !== SIMULATOR_PROVIDER) return;
  // The provider session must already be proven absent before calling this.
  // Remove only Forge's per-interaction Simulator state; screenshots live in
  // the separate artifacts namespace and retain their existing evidence policy.
  try {
    rmSync(join(interactionRoot(input, record.interactionId), 'state'), {
      recursive: true,
      force: true,
    });
  } catch {
    // Provider/lease cleanup is authoritative. A filesystem cleanup failure must
    // not resurrect the closed session; later maintenance may reclaim leftovers.
  }
}

export function sessionEnv(
  input: AssistantPluginActionExecutionInput,
  record: InteractionSessionRecord,
): NodeJS.ProcessEnv {
  const config = readSigningConfig(input, record.interactionId);
  return withTrustedNodePath({
    ...process.env,
    ...signingEnv(config),
    AGENT_DEVICE_STATE_DIR: runtimeStateDir(input, record),
    AGENT_DEVICE_SESSION: record.sessionId,
    AGENT_DEVICE_PLATFORM: 'ios',
    AGENT_DEVICE_SESSION_LOCK: 'reject',
    // Keep the daemon and an explicitly prepared Runner warm. Physical devices
    // share one stable runtime state directory across logical interactions;
    // Simulator interactions remain isolated.
    AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS:
      process.env.FORGE_AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS?.trim() || DEFAULT_AGENT_DEVICE_IDLE_MS,
    AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS:
      process.env.FORGE_AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS?.trim() || DEFAULT_AGENT_DEVICE_IDLE_MS,
  });
}

function probeEnv(
  input: AssistantPluginActionExecutionInput,
  config?: AgentDeviceSigningConfig,
  requestedStateDir?: string,
): NodeJS.ProcessEnv {
  const path = requestedStateDir ?? join(controllerRoot(input), 'interactions', 'ios-agent-device', 'probe-state');
  mkdirSync(path, { recursive: true });
  return withTrustedNodePath({
    ...process.env,
    ...signingEnv(config),
    AGENT_DEVICE_STATE_DIR: path,
    AGENT_DEVICE_PLATFORM: 'ios',
    AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS:
      process.env.FORGE_AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS?.trim() || DEFAULT_AGENT_DEVICE_IDLE_MS,
    AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS:
      process.env.FORGE_AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS?.trim() || DEFAULT_AGENT_DEVICE_IDLE_MS,
  });
}

export function bounded(value: unknown): unknown {
  const text = JSON.stringify(value);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= MAX_JSON_BYTES) return value;
  return {
    truncated: true,
    byteLength: bytes,
    preview: Buffer.from(text, 'utf8').subarray(0, MAX_JSON_BYTES).toString('utf8'),
  };
}

export function redactExactText(value: unknown, text: string): unknown {
  if (!text) return value;
  if (typeof value === 'string') return value.split(text).join('<redacted>');
  if (Array.isArray(value)) return value.map((entry) => redactExactText(entry, text));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, redactExactText(entry, text)]),
    );
  }
  return value;
}

export function redactEventEvidence(value: unknown, key = ''): unknown {
  if (/^(args|arguments|input|payload|text|value)$/i.test(key)) return '<redacted>';
  if (Array.isArray(value)) return value.map((entry) => redactEventEvidence(entry));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entry]) => [
        entryKey,
        redactEventEvidence(entry, entryKey),
      ]),
    );
  }
  return value;
}

function redactedCommand(command: string[]): string[] {
  if (command[1] !== 'fill') return command;
  const copy = [...command];
  if (copy.length > 3) copy[3] = '<redacted>';
  return copy;
}

export function parseJsonResult(result: CommandResult, failureCode: string): Record<string, unknown> {
  let parsed: Record<string, unknown> | undefined;
  try {
    const value = JSON.parse(result.stdout.trim());
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    // The structured failure below includes bounded raw diagnostics.
  }
  const success = result.ok && parsed?.success !== false;
  if (!success) {
    const sensitive = result.command[1] === 'fill';
    const secret = sensitive && result.command.length > 3 ? result.command[3]! : '';
    const providerError =
      parsed?.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : undefined;
    const providerCode = typeof providerError?.code === 'string' ? providerError.code : undefined;
    const providerHint = typeof providerError?.hint === 'string' ? providerError.hint : undefined;
    const rawMessage = String(
      (typeof providerError?.message === 'string' ? providerError.message : undefined) ||
        result.stderr ||
        result.stdout ||
        'agent-device command failed.',
    );
    const message = String(redactExactText(rawMessage, secret));
    const terminalCode = result.cancelled
      ? 'AGENT_DEVICE_COMMAND_CANCELLED'
      : result.timedOut
        ? 'AGENT_DEVICE_COMMAND_TIMEOUT'
        : failureCode;
    throw new AssistantPluginError(terminalCode, message, {
      retryable: result.cancelled === true || result.timedOut === true,
      details: {
        status: result.status,
        command: redactedCommand(result.command),
        providerCode,
        providerHint: providerHint ? redactExactText(providerHint, secret) : undefined,
        stdout: String(redactExactText(result.stdout, secret)).slice(0, 8_000),
        stderr: String(redactExactText(result.stderr, secret)).slice(0, 8_000),
        sensitiveInputRedacted: sensitive,
        timedOut: result.timedOut === true,
        cancelled: result.cancelled === true,
      },
    });
  }
  return parsed ?? { success: true, data: { stdout: result.stdout.trim() } };
}

export function actionTimeoutError(
  message = 'The agent-device action exceeded its request deadline.',
): AssistantPluginError {
  return new AssistantPluginError('AGENT_DEVICE_COMMAND_TIMEOUT', message, { retryable: true });
}

export function remainingActionTimeout(input: AssistantPluginActionExecutionInput): number | undefined {
  if (typeof input.deadlineAtMs !== 'number' || !Number.isFinite(input.deadlineAtMs)) return undefined;
  return Math.trunc(input.deadlineAtMs - Date.now());
}

export function effectiveCommandTimeout(input: AssistantPluginActionExecutionInput, timeoutMs = 30_000): number {
  const remaining = remainingActionTimeout(input);
  if (remaining !== undefined && remaining <= 0) throw actionTimeoutError();
  const requestLimit =
    remaining !== undefined
      ? remaining
      : typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.max(1, Math.trunc(input.timeoutMs))
        : undefined;
  return requestLimit ? Math.max(1, Math.min(timeoutMs, requestLimit)) : timeoutMs;
}

export function runJson(
  input: AssistantPluginActionExecutionInput,
  args: string[],
  options: {
    record?: InteractionSessionRecord;
    signing?: AgentDeviceSigningConfig;
    stateDir?: string;
    timeoutMs?: number;
    failureCode: string;
  },
): Record<string, unknown> {
  const result = hooks.runCommand(executable(input.repoRoot), args, {
    cwd: input.repoRoot,
    timeoutMs: effectiveCommandTimeout(input, options.timeoutMs),
    env: options.record ? sessionEnv(input, options.record) : probeEnv(input, options.signing, options.stateDir),
    signal: input.signal,
  });
  return parseJsonResult(result, options.failureCode);
}

export async function runJsonAsync(
  input: AssistantPluginActionExecutionInput,
  args: string[],
  options: {
    record?: InteractionSessionRecord;
    signing?: AgentDeviceSigningConfig;
    stateDir?: string;
    timeoutMs?: number;
    failureCode: string;
  },
): Promise<Record<string, unknown>> {
  const result = await hooks.runCommandAsync(executable(input.repoRoot), args, {
    cwd: input.repoRoot,
    timeoutMs: effectiveCommandTimeout(input, options.timeoutMs),
    env: options.record ? sessionEnv(input, options.record) : probeEnv(input, options.signing, options.stateDir),
    signal: input.signal,
  });
  return parseJsonResult(result, options.failureCode);
}

export interface AgentDeviceEntry {
  platform: string;
  appleOs?: string;
  id: string;
  name: string;
  kind: string;
  target?: string;
  booted: boolean;
  /** Stable provider and hardware identifiers that may name the same target. */
  aliases: string[];
}

export function devices(input: AssistantPluginActionExecutionInput): AgentDeviceEntry[] {
  const response = runJson(input, ['devices', '--platform', 'ios', '--json'], {
    failureCode: 'AGENT_DEVICE_DEVICES_FAILED',
    timeoutMs: 30_000,
  });
  const data = response.data && typeof response.data === 'object' ? (response.data as Record<string, unknown>) : {};
  return (Array.isArray(data.devices) ? data.devices : [])
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
    )
    .map((entry) => {
      const identifiers =
        entry.identifiers && typeof entry.identifiers === 'object' && !Array.isArray(entry.identifiers)
          ? (entry.identifiers as Record<string, unknown>)
          : {};
      const ios =
        entry.ios && typeof entry.ios === 'object' && !Array.isArray(entry.ios)
          ? (entry.ios as Record<string, unknown>)
          : {};
      const id = String(entry.id ?? '');
      const aliases = Array.from(
        new Set(
          [
            id,
            typeof ios.udid === 'string' ? ios.udid : undefined,
            typeof identifiers.udid === 'string' ? identifiers.udid : undefined,
            typeof identifiers.deviceId === 'string' ? identifiers.deviceId : undefined,
          ]
            .filter((value): value is string => Boolean(value?.trim()))
            .map((value) => value.trim()),
        ),
      );
      return {
        platform: String(entry.platform ?? ''),
        appleOs: typeof entry.appleOs === 'string' ? entry.appleOs : undefined,
        id,
        name: String(entry.name ?? ''),
        kind: String(entry.kind ?? ''),
        target: typeof entry.target === 'string' ? entry.target : undefined,
        booted: entry.booted === true,
        aliases,
      };
    })
    .filter((entry) => entry.platform === 'ios' && entry.id && entry.name);
}

export function providerForDevice(device: AgentDeviceEntry): InteractionProvider {
  return device.kind === 'simulator' ? SIMULATOR_PROVIDER : DEVICE_PROVIDER;
}

export async function runPhysicalDeviceCommand<T>(
  input: AssistantPluginActionExecutionInput,
  device: AgentDeviceEntry,
  operation: () => Promise<T>,
): Promise<T> {
  if (device.kind !== 'device') return operation();
  return withIosDeviceTransientOwnership(input.controllerHome, input.repoId, input.requestId, device.id, operation);
}

export function selectTarget(input: AssistantPluginActionExecutionInput, selector?: string): AgentDeviceEntry {
  const inventory = devices(input);
  const normalizedSelector = selector?.trim().toLocaleLowerCase('en-US');
  const exact = selector
    ? inventory.filter(
        (entry) =>
          entry.name === selector ||
          entry.aliases.some((alias) => alias.toLocaleLowerCase('en-US') === normalizedSelector),
      )
    : inventory.filter((entry) => entry.booted && entry.kind === 'simulator');
  const ready = exact.filter((entry) => entry.booted && (entry.kind === 'simulator' || entry.kind === 'device'));
  if (ready.length === 0) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      selector
        ? 'Select one connected physical iPhone or already-booted iOS Simulator by exact name or UDID.'
        : 'Select one already-booted iOS Simulator, or provide an exact physical iPhone name or UDID.',
      {
        retryable: false,
        details: {
          selector,
          matches: exact.map((entry) => ({ id: entry.id, name: entry.name, kind: entry.kind, booted: entry.booted })),
        },
      },
    );
  }
  if (ready.length !== 1) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'The iOS target selection is ambiguous; provide the exact UDID.',
      {
        retryable: false,
        details: { selector, matches: ready.map((entry) => ({ id: entry.id, name: entry.name, kind: entry.kind })) },
      },
    );
  }
  return ready[0]!;
}

export function signingFromArgs(args: Record<string, unknown>): AgentDeviceSigningConfig {
  const developerDir = optionalString(args.developer_dir);
  if (
    developerDir &&
    (!isAbsolute(developerDir) || !developerDir.endsWith('/Contents/Developer') || !existsSync(developerDir))
  ) {
    throw new AssistantPluginError(
      'PLUGIN_ACTION_ARGUMENT_INVALID',
      'developer_dir must be an existing absolute Xcode Contents/Developer directory.',
      { retryable: false },
    );
  }
  return {
    schemaVersion: 1,
    teamId: optionalString(args.team_id),
    bundleId: optionalString(args.runner_bundle_id),
    developerDir,
  };
}

export function getIosAgentDeviceHooks(): IosAgentDeviceRuntimeHooks {
  return hooks;
}
