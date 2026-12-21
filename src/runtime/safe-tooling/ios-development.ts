import { createHash } from 'crypto';
import { existsSync, mkdirSync, readdirSync, statSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'fs';
import { basename, dirname, join, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import { runBoundedChild } from '../shared/bounded-child-supervisor';
import { runtimeAuthorityFreeEnvironment } from '../shared/process-environment';
import { hostBuildParallelism } from '../resources/leases/host-build-admission';
import { readIosWorkflowConfig } from './ios-workflow-config';
import type { RepositoryRecord } from '../../core/repository/types';

const IOS_BUILD_POLLUTION_ENV_KEYS = [
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'XCODE_XCCONFIG_FILE',
  'OBJROOT',
  'SYMROOT',
  'CONFIGURATION_BUILD_DIR',
  'BUILT_PRODUCTS_DIR',
  'SHARED_PRECOMPS_DIR',
  'MODULE_CACHE_DIR',
] as const;

/**
 * Strip Forge Runtime private authority and Xcode/DYLD environment overrides
 * so builds and inspections remain deterministic across hosts and sessions.
 */
export function sanitizedIosToolEnvironment(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sanitized = runtimeAuthorityFreeEnvironment(baseEnv);
  for (const key of IOS_BUILD_POLLUTION_ENV_KEYS) {
    delete sanitized[key];
  }
  return sanitized;
}

export interface IosCommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  command: string[];
}

export interface IosDevelopmentHooks {
  platform?: () => NodeJS.Platform;
  xcodebuildExecutable?: string;
  runCommand?: (command: string, args: string[], options?: { cwd?: string; timeoutMs?: number }) => IosCommandResult;
  now?: () => Date;
  sleep?: (ms: number) => void;
}

let hooks: IosDevelopmentHooks = {};
let artifactSequence = 0;
function xcodeResourceArgs(): string[] {
  // Xcode owns the outer worker pool; nested Swift worker pools must not multiply it.
  // Forge already reuses one stable DerivedData bucket for incremental builds.
  // Disable Xcode's separate compilation CAS so automation cannot grow
  // CompilationCache.noindex by many GiB alongside those normal incremental outputs.
  return [
    '-jobs',
    String(hostBuildParallelism()),
    'OTHER_SWIFT_FLAGS=$(inherited) -j 1',
    'COMPILER_INDEX_STORE_ENABLE=NO',
    'COMPILATION_CACHE_ENABLE_CACHING=NO',
  ];
}

/** Host Xcode/simctl probes are expensive (spawnSync). Cache them for hot MCP reads. */
const XCODE_STATUS_TTL_MS = 60_000;
const XCODE_STATUS_DEGRADED_TTL_MS = 10_000;
const PROJECT_DISCOVER_TTL_MS = 30_000;
const SCHEME_LIST_TTL_MS = 30_000;
let xcodeStatusCache: { expiresAt: number; value: ReturnType<typeof probeIosXcodeStatus> } | undefined;
const projectDiscoverCache = new Map<
  string,
  { expiresAt: number; value: ReturnType<typeof probeIosProjectDiscover> }
>();
const schemeListCache = new Map<string, { expiresAt: number; value: ReturnType<typeof probeIosSchemesList> }>();

export function setIosDevelopmentHooksForTest(next: IosDevelopmentHooks): void {
  hooks = next;
  artifactSequence = 0;
  xcodeStatusCache = undefined;
  projectDiscoverCache.clear();
  schemeListCache.clear();
}

export function resetIosDevelopmentHooksForTest(): void {
  hooks = {};
  artifactSequence = 0;
  xcodeStatusCache = undefined;
  projectDiscoverCache.clear();
  schemeListCache.clear();
}

/** Test helper: drop cached Xcode probe results without clearing hooks. */
export function clearIosXcodeStatusCacheForTest(): void {
  xcodeStatusCache = undefined;
  projectDiscoverCache.clear();
  schemeListCache.clear();
}

export function iosDevelopmentPlatform(): NodeJS.Platform {
  return hooks.platform?.() ?? process.platform;
}

function platform(): NodeJS.Platform {
  return iosDevelopmentPlatform();
}

function now(): Date {
  return hooks.now?.() ?? new Date();
}

function currentTimeMs(): number {
  return now().getTime();
}

function sleep(ms: number): void {
  const bounded = Math.max(0, Math.min(Math.trunc(ms), 30_000));
  if (bounded === 0) return;
  if (hooks.sleep) {
    hooks.sleep(bounded);
    return;
  }
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, bounded);
}

function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): IosCommandResult {
  if (hooks.runCommand) return hooks.runCommand(command, args, options);
  const executable = command === 'xcodebuild' ? (hooks.xcodebuildExecutable ?? command) : command;
  const result = spawnSync(executable, args, {
    cwd: options.cwd,
    env: sanitizedIosToolEnvironment(),
    encoding: 'utf-8',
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

function dependencyError(message: string, details?: Record<string, unknown>) {
  return {
    ready: false,
    error: { code: 'IOS_DEPENDENCY_UNAVAILABLE', message, details },
  };
}

function assertDarwin() {
  if (platform() !== 'darwin')
    return dependencyError('iOS Simulator tooling is available only on macOS.', { platform: platform() });
  return undefined;
}

function safeRepoRelativePath(repoRoot: string, value: string | undefined): string | undefined {
  if (!value) return undefined;
  const resolved = resolve(repoRoot, value);
  const rel = relative(resolve(repoRoot), resolved);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`))
    throw new Error('IOS_PATH_OUTSIDE_REPOSITORY: path must stay inside repository');
  return rel;
}

function safeArtifactDir(
  repository: RepositoryRecord,
  leaf: 'screenshots' | 'logs' | 'build-reports' | 'test-results' | 'DerivedData',
  overrideRoot?: string,
): string {
  const root = overrideRoot ? resolve(overrideRoot, leaf) : resolve(repository.canonicalRoot, '.forge', 'ios', leaf);
  mkdirSync(root, { recursive: true });
  return root;
}

function artifactRelativePath(repository: RepositoryRecord, absolutePath: string, overrideRoot?: string): string {
  if (overrideRoot) {
    const rel = relative(resolve(overrideRoot), resolve(absolutePath));
    if (rel && !rel.startsWith(`..${sep}`) && rel !== '..') return `controller-artifacts/ios/${rel}`;
  }
  return relative(repository.canonicalRoot, absolutePath);
}

function timestamp(): string {
  return now()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

function artifactStamp(): string {
  artifactSequence = (artifactSequence + 1) % Number.MAX_SAFE_INTEGER;
  return `${timestamp()}-${process.pid}-${artifactSequence}`;
}

function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'ios';
}

function stableBuildDerivedDataPath(
  repository: RepositoryRecord,
  input: {
    workspace?: string;
    project?: string;
    scheme: string;
    configuration: string;
    destinationPlatform: 'ios_simulator' | 'ios';
  },
): string {
  const identity = JSON.stringify([
    input.workspace ?? '',
    input.project ?? '',
    input.scheme,
    input.configuration,
    input.destinationPlatform,
  ]);
  const digest = createHash('sha256').update(identity).digest('hex').slice(0, 16);
  return join(safeArtifactDir(repository, 'DerivedData'), `build-${sanitize(input.scheme)}-${digest}`);
}

// Xcode owns invalidation within this checkout-local, platform/configuration bucket.
// Device identity and test selectors affect execution, not the reusable build cache.
async function runCachedXcodeCommand(
  repository: RepositoryRecord,
  derivedDataPath: string,
  args: string[],
  timeoutMs: number,
): Promise<IosCommandResult> {
  const touch = (): void => {
    const usedAt = now();
    utimesSync(derivedDataPath, usedAt, usedAt);
  };
  touch();
  try {
    const boundedTimeoutMs = Number.isFinite(timeoutMs)
      ? Math.max(1, Math.min(Math.trunc(timeoutMs), 15 * 60_000))
      : 10 * 60_000;
    if (hooks.runCommand)
      return hooks.runCommand('xcodebuild', args, { cwd: repository.canonicalRoot, timeoutMs: boundedTimeoutMs });
    // The existing child supervisor owns one process group, bounded logs and
    // timeout/signal cleanup. spawnSync only killed xcodebuild, leaving Swift
    // descendants alive and blocking the caller's event loop during the build.
    const result = await runBoundedChild(hooks.xcodebuildExecutable ?? 'xcodebuild', args, {
      cwd: repository.canonicalRoot,
      env: sanitizedIosToolEnvironment(),
      timeoutMs: boundedTimeoutMs,
      maxOutputBytes: 4 * 1024 * 1024,
      forwardSignals: true,
    });
    return {
      ok: result.status === 0 && !result.failureCode,
      status: result.status,
      stdout: result.stdout,
      stderr: [result.stderr, result.failureCode, result.error].filter(Boolean).join('\n'),
      command: ['xcodebuild', ...args],
    };
  } finally {
    // Reuse may only modify descendants; keep last-use grace on the bucket itself.
    touch();
  }
}

function boundedText(value: string, maxBytes = 20_000): { content: string; truncated: boolean } {
  const buffer = Buffer.from(value, 'utf-8');
  if (buffer.byteLength <= maxBytes) return { content: value, truncated: false };
  return { content: buffer.subarray(Math.max(0, buffer.byteLength - maxBytes)).toString('utf-8'), truncated: true };
}

function probeIosXcodeStatus() {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  // Keep path-resolution probes fast; give only the xcodebuild version probe cold-start headroom.
  const probeTimeoutMs = 1_000;
  const xcodebuildProbeTimeoutMs = 3_000;
  const xcodeSelect = runCommand('xcode-select', ['-p'], { timeoutMs: probeTimeoutMs });
  const xcodebuild = xcodeSelect.ok
    ? runCommand('xcodebuild', ['-version'], { timeoutMs: xcodebuildProbeTimeoutMs })
    : {
        ok: false,
        status: 1,
        stdout: '',
        stderr: 'Skipped because xcode-select is unavailable.',
        command: ['xcodebuild', '-version'],
      };
  // Resolve the simctl executable without starting its slower CLI help or inventory path.
  const simctl = xcodeSelect.ok
    ? runCommand('xcrun', ['--find', 'simctl'], { timeoutMs: probeTimeoutMs })
    : {
        ok: false,
        status: 1,
        stdout: '',
        stderr: 'Skipped because xcode-select is unavailable.',
        command: ['xcrun', '--find', 'simctl'],
      };
  return {
    ready: xcodeSelect.ok && xcodebuild.ok && simctl.ok,
    platform: platform(),
    xcodeSelectPath: xcodeSelect.ok ? xcodeSelect.stdout.trim() : undefined,
    xcodebuildVersion: xcodebuild.ok ? xcodebuild.stdout.trim() : undefined,
    simctlAvailable: simctl.ok,
    problems: [
      ...(xcodeSelect.ok
        ? []
        : [{ code: 'XCODE_SELECT_UNAVAILABLE', message: xcodeSelect.stderr || xcodeSelect.stdout }]),
      ...(xcodebuild.ok ? [] : [{ code: 'XCODEBUILD_UNAVAILABLE', message: xcodebuild.stderr || xcodebuild.stdout }]),
      ...(simctl.ok ? [] : [{ code: 'SIMCTL_UNAVAILABLE', message: simctl.stderr || simctl.stdout }]),
    ],
  };
}

export function iosXcodeStatusSnapshot() {
  const unsupported = assertDarwin();
  if (unsupported) return { status: unsupported, probed: true, cached: false };
  const currentMs = currentTimeMs();
  if (xcodeStatusCache && xcodeStatusCache.expiresAt > currentMs) {
    return { status: xcodeStatusCache.value, probed: true, cached: true };
  }
  return {
    status: {
      ready: false,
      platform: platform(),
      simctlAvailable: false,
      problems: [
        {
          code: 'XCODE_STATUS_NOT_PROBED',
          message: 'Xcode readiness has not been probed asynchronously or explicitly in this runtime yet.',
        },
      ],
    },
    probed: false,
    cached: false,
  };
}

export function iosXcodeStatus(options: { forceRefresh?: boolean } = {}) {
  const currentMs = currentTimeMs();
  if (!options.forceRefresh && xcodeStatusCache && xcodeStatusCache.expiresAt > currentMs) {
    return xcodeStatusCache.value;
  }
  const value = probeIosXcodeStatus();
  const cacheTtlMs =
    !('ready' in value) ||
    value.ready === true ||
    ('error' in value && (value as { error?: { code?: string } }).error?.code === 'IOS_DEPENDENCY_UNAVAILABLE')
      ? XCODE_STATUS_TTL_MS
      : XCODE_STATUS_DEGRADED_TTL_MS;
  xcodeStatusCache = { expiresAt: currentMs + cacheTtlMs, value };
  return value;
}

export function iosSimulatorsList(input: { runtime?: string; name?: string } = {}) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const result = runCommand('xcrun', ['simctl', 'list', 'devices', 'available', '--json']);
  if (!result.ok)
    return {
      ready: false,
      error: { code: 'SIMCTL_LIST_FAILED', message: result.stderr || result.stdout },
      command: result.command,
    };
  let parsed: {
    devices?: Record<
      string,
      Array<{ name?: string; udid?: string; state?: string; isAvailable?: boolean; availabilityError?: string }>
    >;
  };
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    return {
      ready: false,
      error: { code: 'SIMCTL_JSON_INVALID', message: error instanceof Error ? error.message : String(error) },
    };
  }
  const devices = Object.entries(parsed.devices ?? {})
    .flatMap(([runtime, entries]) =>
      entries.map((entry) => ({
        runtime,
        name: entry.name ?? '',
        udid: entry.udid ?? '',
        state: entry.state ?? 'Unknown',
        available: entry.isAvailable !== false && !entry.availabilityError,
      })),
    )
    .filter((device) => device.available && device.name && device.udid)
    .filter((device) => (input.runtime ? device.runtime.includes(input.runtime) : true))
    .filter((device) => (input.name ? device.name.includes(input.name) : true));
  return { ready: true, devices };
}

function findFiles(root: string, suffix: string, maxDepth = 6): string[] {
  const results: string[] = [];
  const skippedDirectories = new Set([
    'node_modules',
    '.git',
    '.forge',
    '.ai',
    'DerivedData',
    'Pods',
    '.build',
    'build',
    'dist',
    '.cache',
    'Carthage',
  ]);
  function visit(dir: string, depth: number) {
    if (depth > maxDepth || results.length > 50) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryName = String(entry.name);
      if (entryName.startsWith('.') || skippedDirectories.has(entryName)) continue;
      const path = join(dir, entryName);
      if (entry.isDirectory() && entryName.endsWith(suffix)) results.push(path);
      else if (entry.isDirectory()) visit(path, depth + 1);
      else if (entry.isFile() && entryName.endsWith(suffix)) results.push(path);
    }
  }
  visit(root, 0);
  return results.sort();
}

function probeIosProjectDiscover(repository: RepositoryRecord) {
  const root = repository.canonicalRoot;
  const workflow = readIosWorkflowConfig(root);
  const configuredProject = workflow.ready ? workflow.config.project : undefined;
  const preferExistingConfiguredPath = (discovered: string[], preferred: string | undefined) =>
    preferred && existsSync(join(root, preferred))
      ? [preferred, ...discovered.filter((path) => path !== preferred)]
      : discovered;
  const workspaces = preferExistingConfiguredPath(
    findFiles(root, '.xcworkspace').map((path) => relative(root, path)),
    configuredProject?.workspace,
  );
  const projects = preferExistingConfiguredPath(
    findFiles(root, '.xcodeproj').map((path) => relative(root, path)),
    configuredProject?.project,
  );
  const packageSwift = existsSync(join(root, 'Package.swift')) ? 'Package.swift' : undefined;
  const infoPlists = findFiles(root, '.plist', 4)
    .filter((path) => basename(path) === 'Info.plist')
    .map((path) => relative(root, path));
  return {
    ready: workspaces.length > 0 || projects.length > 0 || Boolean(packageSwift),
    workspace: workspaces[0],
    project: projects[0],
    workspaces,
    projects,
    packageSwift,
    infoPlists,
    defaultContainer: workspaces[0]
      ? { type: 'workspace', path: workspaces[0] }
      : projects[0]
        ? { type: 'project', path: projects[0] }
        : packageSwift
          ? { type: 'package', path: packageSwift }
          : undefined,
  };
}

export function iosProjectDiscover(repository: RepositoryRecord, options: { forceRefresh?: boolean } = {}) {
  const root = resolve(repository.canonicalRoot);
  if (!options.forceRefresh) {
    const cached = projectDiscoverCache.get(root);
    if (cached && cached.expiresAt > currentTimeMs()) return cached.value;
  }
  const value = probeIosProjectDiscover({ ...repository, canonicalRoot: root });
  projectDiscoverCache.set(root, { expiresAt: currentTimeMs() + PROJECT_DISCOVER_TTL_MS, value });
  return value;
}

function probeIosSchemesList(repository: RepositoryRecord, input: { workspace?: string; project?: string } = {}) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const workspace = safeRepoRelativePath(repository.canonicalRoot, input.workspace);
  const project = safeRepoRelativePath(repository.canonicalRoot, input.project);
  const args = workspace
    ? ['-list', '-json', '-workspace', workspace]
    : project
      ? ['-list', '-json', '-project', project]
      : ['-list', '-json'];
  const result = runCommand('xcodebuild', args, { cwd: repository.canonicalRoot, timeoutMs: 60_000 });
  if (!result.ok)
    return {
      ready: false,
      error: { code: 'XCODEBUILD_LIST_FAILED', message: result.stderr || result.stdout },
      command: result.command,
    };
  try {
    const parsed = JSON.parse(result.stdout) as {
      workspace?: { schemes?: string[] };
      project?: { schemes?: string[] };
    };
    return { ready: true, workspace, project, schemes: parsed.workspace?.schemes ?? parsed.project?.schemes ?? [] };
  } catch (error) {
    return {
      ready: false,
      error: { code: 'XCODEBUILD_LIST_JSON_INVALID', message: error instanceof Error ? error.message : String(error) },
    };
  }
}

export function iosSchemesList(repository: RepositoryRecord, input: { workspace?: string; project?: string } = {}) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const discovered = iosProjectDiscover(repository);
  const workspace = safeRepoRelativePath(repository.canonicalRoot, input.workspace ?? discovered.workspace);
  const project = safeRepoRelativePath(repository.canonicalRoot, input.project ?? discovered.project);
  const cacheKey = JSON.stringify([resolve(repository.canonicalRoot), workspace ?? '', project ?? '']);
  const currentMs = currentTimeMs();
  const cached = schemeListCache.get(cacheKey);
  if (cached && cached.expiresAt > currentMs) return cached.value;
  const value = probeIosSchemesList(repository, { workspace, project });
  if (value.ready) schemeListCache.set(cacheKey, { expiresAt: currentMs + SCHEME_LIST_TTL_MS, value });
  return value;
}

/** Adaptive *cold boot* admission only. Already-booted Simulators keep running.
 * A missing host probe is conservative; it never grants a new third slot.
 * The host-service Simulator lease still serializes admission races.
 */
function iosSimulatorBootCapacity() {
  const cpuProbe = runCommand('/usr/sbin/sysctl', ['-n', 'hw.logicalcpu'], { timeoutMs: 2_000 });
  const loadProbe = runCommand('/usr/sbin/sysctl', ['-n', 'vm.loadavg'], { timeoutMs: 2_000 });
  const memoryProbe = runCommand('/usr/bin/memory_pressure', ['-Q'], { timeoutMs: 3_000 });
  const cores = Number.parseInt(cpuProbe.stdout.trim(), 10);
  const loadMatch = loadProbe.stdout.match(/[\d.]+/);
  const load = Number(loadMatch?.[0]);
  const memoryMatch = memoryProbe.stdout.match(/System-wide memory free percentage:\s*([\d.]+)\s*%/);
  const memoryFree = memoryMatch ? Number(memoryMatch[1]) : undefined;
  if (!cpuProbe.ok || !loadProbe.ok || !Number.isFinite(cores) || cores < 1 || !Number.isFinite(load) || load < 0) {
    return { maxBooted: 1, reason: 'host_probe_unavailable', logicalCpus: 0, loadRatio: null, memoryFree };
  }
  const ratio = load / cores;
  let maxBooted: number;
  if (ratio >= 1.15 || (memoryFree !== undefined && memoryFree < 12)) {
    maxBooted = 0;
  } else if (ratio >= 0.85 || (memoryFree !== undefined && memoryFree < 23)) {
    maxBooted = 1;
  } else if (ratio >= 0.55 || (memoryFree !== undefined && memoryFree < 32)) {
    maxBooted = 2;
  } else {
    maxBooted = Math.min(3, Math.max(1, Math.floor(cores / 3)));
  }
  return {
    maxBooted,
    reason: 'measured_host_pressure',
    logicalCpus: cores,
    loadRatio: Number(ratio.toFixed(3)),
    memoryFree,
  };
}

export function iosSimulatorBoot(input: { udid: string; openSimulator?: boolean; timeoutMs?: number }) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const udid = String(input.udid ?? '').trim();
  if (!udid) throw new Error('IOS_SIMULATOR_UDID_REQUIRED');
  const timeoutMs = input.timeoutMs ?? 60_000;
  const inventory = iosSimulatorsList();
  if (!inventory.ready || !('devices' in inventory) || !Array.isArray(inventory.devices)) {
    return {
      ready: false,
      booted: false,
      udid,
      alreadyBooted: false,
      error: {
        code: 'IOS_SIMULATOR_INVENTORY_UNAVAILABLE',
        message: 'Cannot safely admit a Simulator boot without a trustworthy simctl inventory.',
      },
    };
  }
  const devices = inventory.devices.filter((device) => /SimRuntime\.iOS-/i.test(device.runtime));
  const target = devices.find((device) => device.udid === udid);
  if (!target) {
    return {
      ready: false,
      booted: false,
      udid,
      alreadyBooted: false,
      error: {
        code: 'IOS_SIMULATOR_UNAVAILABLE',
        message: 'The requested iOS Simulator is not available in simctl inventory.',
      },
    };
  }
  const alreadyRunning = target.state === 'Booted';
  if (!alreadyRunning) {
    if (target.state !== 'Shutdown') {
      return {
        ready: false,
        booted: false,
        udid,
        alreadyBooted: false,
        error: {
          code: 'IOS_SIMULATOR_STATE_NOT_READY',
          message: 'Simulator ' + udid + ' is ' + target.state + '; wait for its state to settle.',
        },
      };
    }
    const bootedDevices = devices
      .filter((device) => device.state === 'Booted')
      .map((device) => ({ udid: device.udid, name: device.name }));
    const host = iosSimulatorBootCapacity();
    if (bootedDevices.length >= host.maxBooted) {
      return {
        ready: false,
        booted: false,
        udid,
        alreadyBooted: false,
        maxBootedDevices: host.maxBooted,
        bootedDevices,
        hostPressure: host,
        error: {
          code: 'IOS_SIMULATOR_CAPACITY_REACHED',
          message:
            'Measured host Simulator cold-boot capacity ' +
            host.maxBooted +
            ' reached (currently ' +
            bootedDevices.length +
            ' booted). ' +
            'Keep other owners running; retry after CPU/memory pressure falls, ' +
            'reuse an authorized warm device, or explicitly release an idle owner.',
        },
      };
    }
  }
  // A warm, already Booted device needs readiness confirmation, not another boot.
  const boot = alreadyRunning ? undefined : runCommand('xcrun', ['simctl', 'boot', udid], { timeoutMs });
  const alreadyBooted =
    alreadyRunning || Boolean(boot && /current state:\s*Booted|already booted/i.test(boot.stderr + boot.stdout));
  if (boot && !boot.ok && !alreadyBooted) {
    return {
      ready: false,
      booted: false,
      udid,
      alreadyBooted: false,
      error: { code: 'SIMULATOR_BOOT_FAILED', message: boot.stderr || boot.stdout },
      command: boot.command,
    };
  }
  const readiness = runCommand('xcrun', ['simctl', 'bootstatus', udid, '-b'], { timeoutMs });
  if (!readiness.ok) {
    return {
      ready: false,
      booted: false,
      bootRequested: Boolean(boot?.ok) || alreadyBooted,
      udid,
      alreadyBooted,
      ownership: alreadyBooted ? 'reused' : 'started_by_work',
      ...(boot ? { command: boot.command } : {}),
      readinessCommand: readiness.command,
      error: { code: 'SIMULATOR_BOOTSTATUS_FAILED', message: readiness.stderr || readiness.stdout },
    };
  }
  // Headless tests must not launch a GPU-heavy GUI; manual launch opts in.
  if (input.openSimulator === true) runCommand('open', ['-a', 'Simulator']);
  return {
    ready: true,
    booted: true,
    udid,
    alreadyBooted,
    ownership: alreadyBooted ? 'reused' : 'started_by_work',
    ...(boot ? { command: boot.command } : {}),
    readinessCommand: readiness.command,
  };
}

export function iosSimulatorShutdown(input: { udid: string; timeoutMs?: number }) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const udid = String(input.udid ?? '').trim();
  if (!udid) throw new Error('IOS_SIMULATOR_UDID_REQUIRED');
  const result = runCommand('xcrun', ['simctl', 'shutdown', udid], { timeoutMs: input.timeoutMs ?? 60_000 });
  const alreadyShutdown = /current state:\s*Shutdown|already shutdown/i.test(result.stderr + result.stdout);
  return {
    ready: result.ok || alreadyShutdown,
    shutdown: result.ok || alreadyShutdown,
    udid,
    alreadyShutdown,
    command: result.command,
    error:
      result.ok || alreadyShutdown
        ? undefined
        : { code: 'SIMULATOR_SHUTDOWN_FAILED', message: result.stderr || result.stdout },
  };
}

export async function iosAppBuild(
  repository: RepositoryRecord,
  input: {
    scheme?: string;
    udid?: string;
    workspace?: string;
    project?: string;
    configuration?: string;
    timeoutMs?: number;
    simulatorName?: string;
    destinationPlatform?: 'ios_simulator' | 'ios';
    provisioning?: {
      allowUpdates: boolean;
      authentication?: { privateKeyPath: string; keyId: string; issuerId: string };
    };
  },
) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const listed = iosSchemesList(repository, { workspace: input.workspace, project: input.project });
  if (!listed.ready) return listed;
  const listedReady = listed as { ready: true; workspace?: string; project?: string; schemes: string[] };
  const scheme = String(input.scheme ?? listedReady.schemes?.[0] ?? '').trim();
  if (!scheme) throw new Error('IOS_SCHEME_REQUIRED: provide scheme or share at least one Xcode scheme');
  const workspace = safeRepoRelativePath(repository.canonicalRoot, input.workspace ?? listedReady.workspace);
  const project = safeRepoRelativePath(repository.canonicalRoot, input.project ?? listedReady.project);
  const configuration = input.configuration ?? 'Debug';
  const destinationPlatform = input.destinationPlatform ?? 'ios_simulator';
  const udid = String(input.udid ?? '').trim();
  if (destinationPlatform === 'ios' && !udid) throw new Error('IOS_PHYSICAL_DEVICE_UDID_REQUIRED');
  const destination =
    destinationPlatform === 'ios'
      ? `platform=iOS,id=${udid}`
      : udid
        ? `platform=iOS Simulator,id=${udid}`
        : `platform=iOS Simulator,name=${input.simulatorName ?? 'iPhone 16 Pro'}`;
  const derivedDataPath = stableBuildDerivedDataPath(repository, {
    workspace,
    project,
    scheme,
    configuration,
    destinationPlatform,
  });

  // Cloud-first GitHub Actions offload for clean, pushed iOS Simulator repos.
  // Automatically falls back to local resource-capped xcodebuild if gh is unavailable,
  // repo has local changes/unpushed commits, or cloud quota/runner is exhausted.
  const cloudScriptPath = resolve(dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))), 'scripts', 'ios-cloud-build-with-fallback.sh');
  const cloudConfigPath = join(repository.canonicalRoot, '.forge', 'ios-cloud.json');
  const cloudOffloadEnabled =
    destinationPlatform === 'ios_simulator' &&
    !hooks.runCommand &&
    process.env.FORGE_IOS_CLOUD_FIRST !== '0' &&
    !input.provisioning?.allowUpdates &&
    existsSync(cloudScriptPath) &&
    (process.env.FORGE_IOS_CLOUD_FIRST === '1' || existsSync(cloudConfigPath));

  if (cloudOffloadEnabled) {
    const cloudResult = await runBoundedChild('bash', [cloudScriptPath, repository.canonicalRoot], {
      cwd: repository.canonicalRoot,
      env: sanitizedIosToolEnvironment(),
      timeoutMs: input.timeoutMs ?? 15 * 60_000,
      maxOutputBytes: 4 * 1024 * 1024,
      forwardSignals: true,
    });
    const combinedOutput = `${cloudResult.stdout}\n${cloudResult.stderr}`;
    const cloudAppMatch = combinedOutput.match(/\[ios-build\] Cloud \.app ready: (.+?) \(/);
    const localFallbackMatch = combinedOutput.match(/\[ios-build\] Local \.app ready: (.+)$/m);
    const resolvedApp = cloudAppMatch?.[1]?.trim() ?? localFallbackMatch?.[1]?.trim();
    if (cloudResult.status === 0 && !cloudResult.failureCode && resolvedApp) {
      const relApp = relative(repository.canonicalRoot, resolvedApp);
      const isCloud = Boolean(cloudAppMatch?.[1]);
      return {
        ready: true,
        ok: true,
        scheme,
        configuration,
        destination,
        derivedDataPath: isCloud ? '.forge/ios/cloud-artifacts' : `.forge/ios/DerivedData/fallback-${scheme}`,
        derivedDataReused: !isCloud,
        appPath: relApp,
        binaryModifiedAt: undefined,
        builtApps: [relApp],
        newBuiltApps: [relApp],
        command: ['bash', cloudScriptPath, repository.canonicalRoot],
        stdout: boundedText(cloudResult.stdout),
        stderr: boundedText(cloudResult.stderr),
        error: undefined,
      };
    }
    // Fall through cleanly to local resource-capped xcodebuild on quota/auth/dirty/timeout
  }

  const derivedDataReused = existsSync(derivedDataPath);
  mkdirSync(derivedDataPath, { recursive: true });
  const priorBuiltApps = derivedDataReused ? findBuiltApps(repository, derivedDataPath) : [];
  const args = ['build', ...xcodeResourceArgs()];
  if (workspace) args.push('-workspace', workspace);
  else if (project) args.push('-project', project);
  args.push('-scheme', scheme, '-configuration', configuration, '-destination', destination);
  args.push('-derivedDataPath', derivedDataPath);
  const authentication = input.provisioning?.authentication;
  if (input.provisioning?.allowUpdates) args.push('-allowProvisioningUpdates');
  if (authentication) {
    args.push(
      '-authenticationKeyPath',
      authentication.privateKeyPath,
      '-authenticationKeyID',
      authentication.keyId,
      '-authenticationKeyIssuerID',
      authentication.issuerId,
    );
  }
  const result = await runCachedXcodeCommand(repository, derivedDataPath, args, input.timeoutMs ?? 10 * 60_000);
  const sensitiveValues = authentication
    ? [authentication.privateKeyPath, authentication.keyId, authentication.issuerId]
    : [];
  const redactSensitiveText = (value: string): string =>
    sensitiveValues.reduce((current, secret) => (secret ? current.split(secret).join('[REDACTED]') : current), value);
  const redactBoundedText = (value: string) => {
    const bounded = boundedText(value);
    return { ...bounded, content: redactSensitiveText(bounded.content) };
  };
  const sensitiveFlags = new Set(['-authenticationKeyPath', '-authenticationKeyID', '-authenticationKeyIssuerID']);
  const safeCommand = result.command.map((entry, index, command) =>
    index > 0 && sensitiveFlags.has(command[index - 1] ?? '') ? '[REDACTED]' : entry,
  );
  const safeStdout = redactBoundedText(result.stdout);
  const safeStderr = redactBoundedText(result.stderr);
  const builtApps = result.ok ? findBuiltApps(repository, derivedDataPath) : [];
  const priorSet = new Set(priorBuiltApps);
  const newBuiltApps = builtApps.filter((candidate) => !priorSet.has(candidate));
  const selected = result.ok
    ? selectBuiltAppProduct(scheme, newBuiltApps.length > 0 ? newBuiltApps : builtApps)
    : { appPath: undefined, error: undefined };
  const productError = result.ok ? selected.error : undefined;
  const binaryModifiedAt = (() => {
    if (!result.ok || !selected.appPath) return undefined;
    const absApp = resolve(repository.canonicalRoot, selected.appPath);
    try {
      let newestMs = statSync(absApp).mtimeMs;
      for (const entry of readdirSync(absApp)) {
        if (entry.endsWith('.debug.dylib') || entry === basename(absApp, '.app')) {
          const entryStat = statSync(join(absApp, entry));
          if (entryStat.mtimeMs > newestMs) newestMs = entryStat.mtimeMs;
        }
      }
      return new Date(newestMs).toISOString();
    } catch {
      return undefined;
    }
  })();
  return {
    ready: result.ok && Boolean(selected.appPath),
    ok: result.ok && Boolean(selected.appPath),
    scheme,
    configuration,
    destination,
    derivedDataPath: relative(repository.canonicalRoot, derivedDataPath),
    derivedDataReused,
    appPath: result.ok ? selected.appPath : undefined,
    binaryModifiedAt,
    builtApps,
    newBuiltApps,
    command: safeCommand,
    stdout: safeStdout,
    stderr: safeStderr,
    error: result.ok
      ? productError
      : { code: 'IOS_BUILD_FAILED', message: redactSensitiveText(result.stderr || result.stdout).slice(0, 2000) },
  };
}

export async function iosXcodeTest(
  repository: RepositoryRecord,
  input: {
    scheme?: string;
    udid?: string;
    simulatorName?: string;
    workspace?: string;
    project?: string;
    configuration?: string;
    onlyTesting?: string[];
    parallelTesting?: boolean;
    maxParallelTestingWorkers?: number;
    timeoutMs?: number;
  },
) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const listed = iosSchemesList(repository, { workspace: input.workspace, project: input.project });
  if (!listed.ready) return listed;
  const listedReady = listed as { ready: true; workspace?: string; project?: string; schemes: string[] };
  const scheme = String(input.scheme ?? listedReady.schemes?.[0] ?? '').trim();
  if (!scheme) throw new Error('IOS_SCHEME_REQUIRED: provide scheme or share at least one Xcode scheme');
  const workspace = safeRepoRelativePath(repository.canonicalRoot, input.workspace ?? listedReady.workspace);
  const project = safeRepoRelativePath(repository.canonicalRoot, input.project ?? listedReady.project);
  const configuration = input.configuration ?? 'Debug';
  // XCTest may auto-boot a named destination. Resolve and admit an exact warm
  // Simulator first so the host never silently starts a third device.
  let targetUdid: string;
  try {
    targetUdid = chooseSimulatorUdid(input);
  } catch (error) {
    return {
      ready: false,
      error: { code: 'IOS_SIMULATOR_UNAVAILABLE', message: error instanceof Error ? error.message : String(error) },
    };
  }
  const boot = iosSimulatorBoot({ udid: targetUdid, openSimulator: false });
  if (!boot.ready) return { ready: false, udid: targetUdid, error: 'error' in boot ? boot.error : undefined };
  const derivedDataPath = stableBuildDerivedDataPath(repository, {
    workspace,
    project,
    scheme,
    configuration,
    destinationPlatform: 'ios_simulator',
  });
  const resultBundlePath = join(
    safeArtifactDir(repository, 'test-results'),
    `${artifactStamp()}-${sanitize(scheme)}.xcresult`,
  );
  mkdirSync(derivedDataPath, { recursive: true });
  const args = ['test', ...xcodeResourceArgs()];
  if (workspace) args.push('-workspace', workspace);
  else if (project) args.push('-project', project);
  args.push('-scheme', scheme, '-configuration', input.configuration ?? 'Debug');
  args.push('-destination', `platform=iOS Simulator,id=${targetUdid}`);
  const parallelTesting = input.parallelTesting === true;
  const maxParallelTestingWorkers = parallelTesting
    ? Math.max(
        1,
        Math.min(
          2,
          Math.trunc(Number.isFinite(input.maxParallelTestingWorkers) ? input.maxParallelTestingWorkers! : 2),
        ),
      )
    : 1;
  args.push(
    '-parallel-testing-enabled',
    parallelTesting ? 'YES' : 'NO',
    '-maximum-parallel-testing-workers',
    String(maxParallelTestingWorkers),
  );
  for (const selector of (input.onlyTesting ?? []).slice(0, 50)) {
    const normalized = String(selector).trim();
    if (normalized) args.push(`-only-testing:${normalized}`);
  }
  args.push('-derivedDataPath', derivedDataPath, '-resultBundlePath', resultBundlePath);
  const result = await runCachedXcodeCommand(repository, derivedDataPath, args, input.timeoutMs ?? 15 * 60_000);
  return {
    ready: result.ok,
    ok: result.ok,
    scheme,
    configuration: input.configuration ?? 'Debug',
    onlyTesting: (input.onlyTesting ?? [])
      .map((entry) => String(entry).trim())
      .filter(Boolean)
      .slice(0, 50),
    parallelTesting,
    maxParallelTestingWorkers,
    derivedDataPath: artifactRelativePath(repository, derivedDataPath),
    resultBundlePath: artifactRelativePath(repository, resultBundlePath),
    command: result.command,
    stdout: boundedText(result.stdout, 64 * 1024),
    stderr: boundedText(result.stderr, 32 * 1024),
    error: result.ok
      ? undefined
      : { code: 'IOS_TEST_FAILED', message: (result.stderr || result.stdout).slice(0, 4000) },
  };
}

function findBuiltApps(repository: RepositoryRecord, buildRoot: string): string[] {
  const root = resolve(buildRoot);
  const apps: string[] = [];
  function visit(dir: string, depth: number) {
    if (depth > 8 || apps.length > 25) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, String(entry.name));
      if (entry.isDirectory() && String(entry.name).endsWith('.app'))
        apps.push(relative(repository.canonicalRoot, path));
      else if (entry.isDirectory()) visit(path, depth + 1);
    }
  }
  visit(root, 0);
  return apps.sort();
}

function normalizedProductName(value: string): string {
  return value
    .replace(/\.app$/i, '')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

function selectBuiltAppProduct(
  scheme: string,
  builtApps: string[],
): {
  appPath?: string;
  error?: { code: string; message: string; candidates?: string[] };
} {
  const productionCandidates = builtApps.filter((candidate) => {
    const name = basename(candidate);
    return !/(?:tests?|uitests?|xctrunner|runner|testhost)\.app$/i.test(name);
  });
  if (productionCandidates.length === 0) {
    return {
      error: {
        code: 'IOS_BUILD_PRODUCT_MISSING',
        message: 'Build succeeded but no application product was found in this DerivedData cache bucket.',
      },
    };
  }
  const normalizedScheme = normalizedProductName(scheme);
  const exact = productionCandidates.filter(
    (candidate) => normalizedProductName(basename(candidate)) === normalizedScheme,
  );
  if (exact.length === 1) return { appPath: exact[0] };
  if (productionCandidates.length === 1) return { appPath: productionCandidates[0] };
  return {
    error: {
      code: 'IOS_BUILD_PRODUCT_AMBIGUOUS',
      message: `Build produced multiple application products for scheme ${scheme}; pass a more specific scheme or product configuration.`,
      candidates: productionCandidates,
    },
  };
}

function readBuiltAppPlistValue(
  repository: RepositoryRecord,
  appPath: string,
  key: string,
  artifactRoot?: string,
): string | undefined {
  const appRoot = assertBoundedAppPath(repository, appPath, artifactRoot);
  const plist = join(appRoot, 'Info.plist');
  if (!existsSync(plist)) return undefined;
  const plutil = runCommand('plutil', ['-extract', key, 'raw', '-o', '-', plist]);
  return plutil.ok && plutil.stdout.trim() ? plutil.stdout.trim() : undefined;
}

function readBuiltAppBundleId(
  repository: RepositoryRecord,
  appPath: string,
  artifactRoot?: string,
): string | undefined {
  return readBuiltAppPlistValue(repository, appPath, 'CFBundleIdentifier', artifactRoot);
}

function readBuiltAppExecutable(
  repository: RepositoryRecord,
  appPath: string,
  artifactRoot?: string,
): string | undefined {
  return readBuiltAppPlistValue(repository, appPath, 'CFBundleExecutable', artifactRoot);
}

function compareSimulatorCandidates(
  left: { runtime: string; name: string; state: string; udid: string },
  right: { runtime: string; name: string; state: string; udid: string },
): number {
  const leftBooted = left.state === 'Booted' ? 1 : 0;
  const rightBooted = right.state === 'Booted' ? 1 : 0;
  if (leftBooted !== rightBooted) return rightBooted - leftBooted;
  const runtimeOrder = right.runtime.localeCompare(left.runtime, undefined, { numeric: true, sensitivity: 'base' });
  if (runtimeOrder !== 0) return runtimeOrder;
  return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' });
}

function chooseSimulatorUdid(input: { udid?: string; simulatorName?: string }): string {
  const requested = String(input.udid ?? '').trim();
  if (requested) return requested;
  const inventory = iosSimulatorsList();
  if (!inventory.ready) throw new Error('IOS_SIMULATOR_UNAVAILABLE: simulator inventory could not be read');
  const devices = (
    inventory as { ready: true; devices: Array<{ runtime: string; name: string; state: string; udid: string }> }
  ).devices.filter((device) => /SimRuntime\.iOS-/i.test(device.runtime));
  const requestedName = String(input.simulatorName ?? '').trim();
  const matches = requestedName
    ? devices.filter((device) => device.name.includes(requestedName)).sort(compareSimulatorCandidates)
    : [];
  if (matches[0]?.udid) return matches[0].udid;
  if (requestedName) throw new Error('IOS_SIMULATOR_UNAVAILABLE: requested simulator name was not found');
  if (!requestedName) {
    const booted = devices.filter((device) => device.state === 'Booted').sort(compareSimulatorCandidates);
    if (booted[0]?.udid) return booted[0].udid;
    const preferred = devices
      .filter((device) => device.name.includes('iPhone 16 Pro'))
      .sort(compareSimulatorCandidates);
    if (preferred[0]?.udid) return preferred[0].udid;
  }
  const fallback = [...devices].sort(compareSimulatorCandidates);
  if (fallback[0]?.udid) return fallback[0].udid;
  throw new Error('IOS_SIMULATOR_UNAVAILABLE: no available simulator was found');
}

function pathIsWithin(root: string, target: string): boolean {
  const canonicalRoot = existsSync(root) ? realpathSync(root) : resolve(root);
  const canonicalTarget = existsSync(target) ? realpathSync(target) : resolve(target);
  const rel = relative(canonicalRoot, canonicalTarget);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function assertBoundedAppPath(repository: RepositoryRecord, appPath: string, artifactRoot?: string): string {
  const controllerPrefix = 'controller-artifacts/ios/';
  const resolved =
    artifactRoot && appPath.startsWith(controllerPrefix)
      ? resolve(artifactRoot, appPath.slice(controllerPrefix.length))
      : resolve(repository.canonicalRoot, appPath);
  if (!resolved.endsWith('.app')) throw new Error('IOS_APP_PATH_INVALID: app_path must end with .app');
  const derivedDataRoot = resolve(repository.canonicalRoot, '.forge', 'ios', 'DerivedData');
  const cloudArtifactRoot = resolve(repository.canonicalRoot, '.forge', 'ios', 'cloud-artifacts');
  const controllerArtifactRoot = artifactRoot ? resolve(artifactRoot) : undefined;
  if (
    !pathIsWithin(derivedDataRoot, resolved) &&
    !pathIsWithin(cloudArtifactRoot, resolved) &&
    !(controllerArtifactRoot && pathIsWithin(controllerArtifactRoot, resolved))
  ) {
    throw new Error(
      controllerArtifactRoot
        ? 'IOS_APP_PATH_NOT_BOUNDED: app_path must be under .forge/ios/DerivedData, .forge/ios/cloud-artifacts, or the Controller iOS artifact root'
        : 'IOS_APP_PATH_NOT_BOUNDED: app_path must be under .forge/ios/DerivedData or .forge/ios/cloud-artifacts',
    );
  }
  return resolved;
}

export function iosAppInstall(
  repository: RepositoryRecord,
  input: { udid: string; appPath: string; artifactRoot?: string },
) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const udid = String(input.udid ?? '').trim();
  const appPath = assertBoundedAppPath(repository, String(input.appPath ?? ''), input.artifactRoot);
  const result = runCommand('xcrun', ['simctl', 'install', udid, appPath], { timeoutMs: 120_000 });
  return {
    ready: result.ok,
    installed: result.ok,
    udid,
    appPath: artifactRelativePath(repository, appPath, input.artifactRoot),
    absolutePath: appPath,
    error: result.ok ? undefined : { code: 'IOS_INSTALL_FAILED', message: result.stderr || result.stdout },
  };
}

export function iosAppLaunch(input: { udid: string; bundleId: string; arguments?: string[]; waitMs?: number }) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const udid = String(input.udid ?? '').trim();
  const bundleId = String(input.bundleId ?? '').trim();
  if (!udid || !bundleId) throw new Error('IOS_LAUNCH_ARGUMENTS_REQUIRED');
  const launchArgs = Array.isArray(input.arguments) ? input.arguments.map(String).slice(0, 20) : [];
  const result = runCommand('xcrun', ['simctl', 'launch', udid, bundleId, ...launchArgs], { timeoutMs: 60_000 });
  const waitMs = Math.max(0, Math.min(Math.trunc(input.waitMs ?? 1_500), 15_000));
  if (result.ok) sleep(waitMs);
  const pidMatch = result.ok ? result.stdout.match(/:\s*(\d+)\s*$/m) : undefined;
  const pid = pidMatch?.[1] ? Number(pidMatch[1]) : undefined;
  const processCheck =
    result.ok && Number.isFinite(pid)
      ? runCommand('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'procinfo', String(pid)], { timeoutMs: 10_000 })
      : undefined;
  const processCheckText = processCheck ? `${processCheck.stdout}\n${processCheck.stderr}` : '';
  const alive = processCheck
    ? processCheck.ok && !/No such process|could not resolve path/i.test(processCheckText)
    : undefined;
  const ready = result.ok && alive !== false;
  return {
    ready,
    launched: result.ok,
    alive,
    pid,
    udid,
    bundleId,
    waitMs,
    stdout: result.stdout.trim(),
    command: result.command,
    processCheckCommand: processCheck?.command,
    error: !result.ok
      ? { code: 'IOS_LAUNCH_FAILED', message: result.stderr || result.stdout }
      : alive === false
        ? {
            code: 'IOS_LAUNCH_PROCESS_EXITED',
            message:
              processCheck?.stderr || processCheck?.stdout || `Process ${pid} exited during post-launch verification.`,
          }
        : undefined,
  };
}

export function iosSimulatorScreenshot(
  repository: RepositoryRecord,
  input: { udid: string; label?: string; display?: number; artifactRoot?: string },
) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const udid = String(input.udid ?? '').trim();
  if (!udid) throw new Error('IOS_SIMULATOR_UDID_REQUIRED');
  if (input.display !== undefined && (!Number.isInteger(input.display) || input.display < 0 || input.display > 16)) {
    throw new Error('IOS_SIMULATOR_DISPLAY_INVALID');
  }
  const dir = safeArtifactDir(repository, 'screenshots', input.artifactRoot);
  const file = join(dir, `${artifactStamp()}-${sanitize(input.label ?? udid)}.png`);
  let display = input.display;
  const screenshotArgs = (selectedDisplay?: number): string[] => [
    'simctl',
    'io',
    udid,
    'screenshot',
    ...(selectedDisplay === undefined ? [] : ['--display=' + selectedDisplay]),
    file,
  ];
  let result = runCommand('xcrun', screenshotArgs(display), { timeoutMs: 60_000 });
  if (
    !result.ok &&
    display === undefined &&
    /Cannot choose between \d+ displays/.test(result.stderr || result.stdout)
  ) {
    // Multi-display iPhone Duo reports both (primary) and (primary-1).
    // Only select the *exact* primary, never guess a display identifier.
    const candidates = [
      ...(result.stderr + '\n' + result.stdout).matchAll(/--display=(\d+)\s+[^\n]*\(primary\)(?:\s|$)/g),
    ];
    if (candidates.length === 1) {
      display = Number(candidates[0]![1]);
      result = runCommand('xcrun', screenshotArgs(display), { timeoutMs: 60_000 });
    }
  }
  return {
    ready: result.ok,
    screenshot: result.ok ? artifactRelativePath(repository, file, input.artifactRoot) : undefined,
    absolutePath: result.ok ? file : undefined,
    artifactType: 'ios_simulator_screenshot',
    udid,
    display,
    command: result.command,
    error: result.ok ? undefined : { code: 'IOS_SCREENSHOT_FAILED', message: result.stderr || result.stdout },
    safety: { boundedPath: true, arbitraryPathAccepted: false },
  };
}

export function iosSimulatorLogTail(
  repository: RepositoryRecord,
  input: { udid: string; process?: string; last?: string; maxBytes?: number; artifactRoot?: string },
) {
  const unsupported = assertDarwin();
  if (unsupported) return unsupported;
  const udid = String(input.udid ?? '').trim();
  const predicate = input.process ? `process == "${String(input.process).replace(/"/g, '')}"` : 'process != ""';
  const last = input.last ?? '2m';
  const simulatorResult = runCommand(
    'xcrun',
    ['simctl', 'spawn', udid, 'log', 'show', '--last', last, '--predicate', predicate],
    { timeoutMs: 30_000 },
  );
  const hostResult = simulatorResult.ok
    ? undefined
    : runCommand('/usr/bin/log', ['show', '--style', 'compact', '--last', last, '--predicate', predicate], {
        timeoutMs: 30_000,
      });
  const diagnosticResult = simulatorResult.ok ? simulatorResult : hostResult?.ok ? hostResult : simulatorResult;
  const text = boundedText(diagnosticResult.stdout || diagnosticResult.stderr, input.maxBytes ?? 20_000);
  const dir = safeArtifactDir(repository, 'logs', input.artifactRoot);
  const file = join(dir, `${artifactStamp()}-${sanitize(input.process ?? udid)}.log`);
  writeFileSync(file, text.content, 'utf-8');
  return {
    ready: simulatorResult.ok,
    path: artifactRelativePath(repository, file, input.artifactRoot),
    absolutePath: file,
    content: text.content,
    truncated: text.truncated,
    command: simulatorResult.command,
    attempts: [simulatorResult.command, ...(hostResult ? [hostResult.command] : [])],
    source: simulatorResult.ok
      ? 'simulator_unified_log'
      : hostResult?.ok
        ? 'host_unified_log_diagnostic_fallback'
        : 'simulator_unified_log',
    targetProcess: input.process,
    error: simulatorResult.ok
      ? undefined
      : {
          code: 'IOS_LOG_TAIL_FAILED',
          message: [
            simulatorResult.stderr || simulatorResult.stdout,
            hostResult?.ok
              ? 'Host unified log fallback was captured for diagnostics only.'
              : hostResult?.stderr || hostResult?.stdout,
          ]
            .filter(Boolean)
            .join('\n--- fallback ---\n'),
        },
  };
}

export type IosSmokeStageId =
  | 'project_discovery'
  | 'scheme_selection'
  | 'build'
  | 'simulator_preparation'
  | 'install'
  | 'launch'
  | 'screenshot'
  | 'logs';

export type IosSmokeStageStatus = 'passed' | 'failed' | 'skipped';

export interface IosSmokeStageResult {
  stage: IosSmokeStageId;
  status: IosSmokeStageStatus;
  summary: string;
  command?: string[];
  evidence?: Record<string, unknown>;
  repairHint?: string;
  artifacts?: string[];
}

export interface IosSmokeReviewInput {
  udid?: string;
  simulatorName?: string;
  scheme?: string;
  bundleId?: string;
  workspace?: string;
  project?: string;
  configuration?: string;
  appPath?: string;
  screenshotLabel?: string;
  skipBuild?: boolean;
  launchWaitMs?: number;
  cleanupPolicy?: 'keep' | 'shutdown_on_success' | 'shutdown_always';
  artifactRoot?: string;
}

function stagePassed(
  stage: IosSmokeStageId,
  summary: string,
  extra: Partial<IosSmokeStageResult> = {},
): IosSmokeStageResult {
  return { stage, status: 'passed', summary, ...extra };
}

function stageFailed(
  stage: IosSmokeStageId,
  summary: string,
  repairHint: string,
  extra: Partial<IosSmokeStageResult> = {},
): IosSmokeStageResult {
  return { stage, status: 'failed', summary, repairHint, ...extra };
}

function stageSkipped(stage: IosSmokeStageId, summary: string): IosSmokeStageResult {
  return { stage, status: 'skipped', summary };
}

/**
 * Staged iOS smoke review. Each stage records independent evidence; later stages
 * are skipped when an earlier stage fails, without erasing successful evidence.
 */
export async function iosSmokeReview(repository: RepositoryRecord, input: IosSmokeReviewInput = {}) {
  const stages: IosSmokeStageResult[] = [];
  const artifacts: string[] = [];
  const commands: string[][] = [];
  let blockedStage: IosSmokeStageId | undefined;
  let overallStatus: 'passed' | 'failed' = 'passed';
  const cleanupPolicy = input.cleanupPolicy ?? 'shutdown_on_success';
  let simulatorOwnership: 'reused' | 'started_by_work' | undefined;
  let simulatorCleanup: ReturnType<typeof iosSimulatorShutdown> | undefined;

  const cleanupSimulator = (successful: boolean) => {
    if (simulatorOwnership !== 'started_by_work') return undefined;
    if (cleanupPolicy === 'keep') return undefined;
    if (cleanupPolicy === 'shutdown_on_success' && !successful) return undefined;
    simulatorCleanup = iosSimulatorShutdown({ udid });
    if (simulatorCleanup && 'command' in simulatorCleanup && Array.isArray(simulatorCleanup.command)) {
      commands.push(simulatorCleanup.command as string[]);
    }
    return simulatorCleanup;
  };

  const failRemaining = (fromIndex: number, reason: string) => {
    const remaining: IosSmokeStageId[] = [
      'project_discovery',
      'scheme_selection',
      'build',
      'simulator_preparation',
      'install',
      'launch',
      'screenshot',
      'logs',
    ].slice(fromIndex) as IosSmokeStageId[];
    for (const stage of remaining) {
      if (!stages.some((entry) => entry.stage === stage)) {
        stages.push(stageSkipped(stage, reason));
      }
    }
  };

  // 1. project_discovery
  const discovered = iosProjectDiscover(repository);
  if (!discovered.ready) {
    overallStatus = 'failed';
    blockedStage = 'project_discovery';
    stages.push(
      stageFailed(
        'project_discovery',
        'No Xcode workspace, project, or Package.swift was discovered.',
        'Add an .xcworkspace/.xcodeproj or Package.swift under the repository root.',
        { evidence: discovered as unknown as Record<string, unknown> },
      ),
    );
    failRemaining(1, 'Skipped because project_discovery failed.');
    return { ready: false, overallStatus, blockedStage, stages, artifacts, commands, discovery: discovered };
  }
  stages.push(
    stagePassed(
      'project_discovery',
      `Discovered ${discovered.defaultContainer?.type ?? 'project'} at ${discovered.defaultContainer?.path ?? '(unknown)'}.`,
      {
        evidence: {
          workspace: discovered.workspace,
          project: discovered.project,
          packageSwift: discovered.packageSwift,
          infoPlists: discovered.infoPlists?.slice(0, 10),
          defaultContainer: discovered.defaultContainer,
        },
      },
    ),
  );

  // 2. scheme_selection
  let selectedScheme = String(input.scheme ?? '').trim();
  let schemesList: ReturnType<typeof iosSchemesList> | undefined;
  const platformBlock = assertDarwin();
  if (platformBlock) {
    overallStatus = 'failed';
    blockedStage = 'scheme_selection';
    stages.push(
      stageFailed(
        'scheme_selection',
        platformBlock.error?.message ?? 'iOS tooling unavailable on this platform.',
        'Run smoke review on macOS with Xcode installed.',
        {
          evidence: platformBlock as unknown as Record<string, unknown>,
        },
      ),
    );
    failRemaining(2, 'Skipped because scheme_selection failed.');
    return { ready: false, overallStatus, blockedStage, stages, artifacts, commands, discovery: discovered };
  }

  schemesList = iosSchemesList(repository, {
    workspace: input.workspace ?? discovered.workspace,
    project: input.project ?? discovered.project,
  });
  if (schemesList && 'command' in schemesList && Array.isArray(schemesList.command))
    commands.push(schemesList.command as string[]);
  if (!schemesList.ready) {
    overallStatus = 'failed';
    blockedStage = 'scheme_selection';
    const message =
      'error' in schemesList &&
      schemesList.error &&
      typeof schemesList.error === 'object' &&
      'message' in schemesList.error
        ? String((schemesList.error as { message?: string }).message ?? 'xcodebuild -list failed')
        : 'xcodebuild -list failed';
    stages.push(
      stageFailed(
        'scheme_selection',
        message,
        'Ensure Xcode is installed and the project opens cleanly in Xcode, then re-run list_schemes.',
        {
          command: 'command' in schemesList ? (schemesList.command as string[]) : undefined,
          evidence: schemesList as unknown as Record<string, unknown>,
        },
      ),
    );
    failRemaining(2, 'Skipped because scheme_selection failed.');
    return {
      ready: false,
      overallStatus,
      blockedStage,
      stages,
      artifacts,
      commands,
      discovery: discovered,
      schemes: schemesList,
    };
  }

  const availableSchemes = (schemesList as { ready: true; schemes: string[] }).schemes;
  if (!selectedScheme) selectedScheme = availableSchemes[0] ?? '';
  if (!selectedScheme) {
    overallStatus = 'failed';
    blockedStage = 'scheme_selection';
    stages.push(
      stageFailed(
        'scheme_selection',
        'No schemes were available for the discovered project.',
        'Create a shared scheme in Xcode or pass scheme explicitly.',
        { evidence: { schemes: availableSchemes, workspace: discovered.workspace, project: discovered.project } },
      ),
    );
    failRemaining(2, 'Skipped because scheme_selection failed.');
    return {
      ready: false,
      overallStatus,
      blockedStage,
      stages,
      artifacts,
      commands,
      discovery: discovered,
      schemes: schemesList,
    };
  }
  if (availableSchemes.length > 0 && !availableSchemes.includes(selectedScheme)) {
    overallStatus = 'failed';
    blockedStage = 'scheme_selection';
    stages.push(
      stageFailed(
        'scheme_selection',
        `Requested scheme "${selectedScheme}" is not in the project scheme list.`,
        `Choose one of: ${availableSchemes.slice(0, 12).join(', ') || '(none)'}.`,
        { evidence: { requestedScheme: selectedScheme, schemes: availableSchemes } },
      ),
    );
    failRemaining(2, 'Skipped because scheme_selection failed.');
    return {
      ready: false,
      overallStatus,
      blockedStage,
      stages,
      artifacts,
      commands,
      discovery: discovered,
      schemes: schemesList,
    };
  }
  stages.push(
    stagePassed('scheme_selection', `Selected scheme ${selectedScheme}.`, {
      evidence: { scheme: selectedScheme, schemes: availableSchemes },
      command: 'command' in schemesList ? (schemesList.command as string[]) : undefined,
    }),
  );

  // 3. build
  let appPath = String(input.appPath ?? '').trim();
  let buildResult: Awaited<ReturnType<typeof iosAppBuild>> | undefined;
  let udid = '';
  try {
    udid = chooseSimulatorUdid(input);
  } catch (error) {
    // simulator udid selection deferred to simulator_preparation when prebuilt app is used
    udid = String(input.udid ?? '').trim();
  }

  if (input.skipBuild && appPath) {
    stages.push(
      stagePassed('build', `Skipped build; using provided app_path ${appPath}.`, {
        evidence: { appPath, skipped: true },
      }),
    );
  } else {
    buildResult = await iosAppBuild(repository, {
      scheme: selectedScheme,
      udid: udid || undefined,
      simulatorName: input.simulatorName,
      workspace: input.workspace ?? discovered.workspace,
      project: input.project ?? discovered.project,
      configuration: input.configuration,
    });
    if (buildResult && 'command' in buildResult && Array.isArray(buildResult.command))
      commands.push(buildResult.command as string[]);
    if (!buildResult.ready) {
      overallStatus = 'failed';
      blockedStage = 'build';
      const message =
        buildResult && 'error' in buildResult && buildResult.error
          ? String((buildResult.error as { message?: string }).message ?? 'Build failed')
          : 'Build failed';
      // Persist build log evidence when present
      if (buildResult && 'stdout' in buildResult) {
        const reportDir = safeArtifactDir(repository, 'build-reports', input.artifactRoot);
        const reportFile = join(reportDir, `${timestamp()}-build.log`);
        const reportBody = [
          `command: ${Array.isArray(buildResult.command) ? buildResult.command.join(' ') : ''}`,
          '',
          typeof buildResult.stdout === 'object' && buildResult.stdout && 'content' in buildResult.stdout
            ? String((buildResult.stdout as { content: string }).content)
            : '',
          typeof buildResult.stderr === 'object' && buildResult.stderr && 'content' in buildResult.stderr
            ? String((buildResult.stderr as { content: string }).content)
            : '',
        ].join('\n');
        writeFileSync(reportFile, reportBody, 'utf-8');
        const rel = artifactRelativePath(repository, reportFile, input.artifactRoot);
        artifacts.push(rel);
      }
      stages.push(
        stageFailed('build', message, 'Inspect xcodebuild output, fix compile errors, then re-run smoke_review.', {
          command: 'command' in buildResult ? (buildResult.command as string[]) : undefined,
          evidence: {
            scheme: selectedScheme,
            derivedDataPath: 'derivedDataPath' in buildResult ? buildResult.derivedDataPath : undefined,
            stdout: 'stdout' in buildResult ? buildResult.stdout : undefined,
            stderr: 'stderr' in buildResult ? buildResult.stderr : undefined,
          },
          artifacts: artifacts.slice(),
        }),
      );
      failRemaining(3, 'Skipped because build failed.');
      return {
        ready: false,
        overallStatus,
        blockedStage,
        stages,
        artifacts,
        commands,
        discovery: discovered,
        schemes: schemesList,
        scheme: selectedScheme,
        build: buildResult,
      };
    }
    appPath = String(('appPath' in buildResult ? buildResult.appPath : '') || appPath || '');
    if (!appPath) {
      overallStatus = 'failed';
      blockedStage = 'build';
      stages.push(
        stageFailed(
          'build',
          'Build completed without producing a .app under .forge/ios/DerivedData.',
          'Confirm the scheme builds an iOS app target and DerivedData path is writable.',
          { evidence: buildResult as unknown as Record<string, unknown> },
        ),
      );
      failRemaining(3, 'Skipped because build failed.');
      return {
        ready: false,
        overallStatus,
        blockedStage,
        stages,
        artifacts,
        commands,
        discovery: discovered,
        schemes: schemesList,
        scheme: selectedScheme,
        build: buildResult,
      };
    }
    stages.push(
      stagePassed('build', `Built scheme ${selectedScheme} → ${appPath}.`, {
        command: 'command' in buildResult ? (buildResult.command as string[]) : undefined,
        evidence: {
          scheme: selectedScheme,
          appPath,
          derivedDataPath: 'derivedDataPath' in buildResult ? buildResult.derivedDataPath : undefined,
          builtApps: 'builtApps' in buildResult ? buildResult.builtApps : undefined,
        },
      }),
    );
  }

  // 4. simulator_preparation
  try {
    if (!udid) udid = chooseSimulatorUdid(input);
  } catch (error) {
    overallStatus = 'failed';
    blockedStage = 'simulator_preparation';
    stages.push(
      stageFailed(
        'simulator_preparation',
        error instanceof Error ? error.message : String(error),
        'Install an iOS Simulator runtime in Xcode, or pass udid/simulator_name explicitly.',
      ),
    );
    failRemaining(4, 'Skipped because simulator_preparation failed.');
    return {
      ready: false,
      overallStatus,
      blockedStage,
      stages,
      artifacts,
      commands,
      discovery: discovered,
      schemes: schemesList,
      scheme: selectedScheme,
      build: buildResult,
      udid,
    };
  }
  const boot = iosSimulatorBoot({ udid });
  if (boot && 'command' in boot && Array.isArray(boot.command)) commands.push(boot.command as string[]);
  if (boot && 'readinessCommand' in boot && Array.isArray(boot.readinessCommand))
    commands.push(boot.readinessCommand as string[]);
  simulatorOwnership =
    'ownership' in boot && (boot.ownership === 'reused' || boot.ownership === 'started_by_work')
      ? boot.ownership
      : undefined;
  if (!boot.ready) {
    overallStatus = 'failed';
    blockedStage = 'simulator_preparation';
    stages.push(
      stageFailed(
        'simulator_preparation',
        'error' in boot && boot.error ? String((boot.error as { message?: string }).message) : 'Simulator boot failed',
        'Open Simulator.app, boot a device manually, or pick another udid from list_simulators.',
        {
          command: 'command' in boot ? (boot.command as string[]) : undefined,
          evidence: boot as unknown as Record<string, unknown>,
        },
      ),
    );
    failRemaining(4, 'Skipped because simulator_preparation failed.');
    cleanupSimulator(false);
    return {
      ready: false,
      overallStatus,
      blockedStage,
      stages,
      artifacts,
      commands,
      discovery: discovered,
      schemes: schemesList,
      scheme: selectedScheme,
      build: buildResult,
      udid,
      boot,
      simulatorOwnership,
      cleanupPolicy,
      simulatorCleanup,
    };
  }
  stages.push(
    stagePassed('simulator_preparation', `Simulator ${udid} is booted.`, {
      command: 'command' in boot ? (boot.command as string[]) : undefined,
      evidence: {
        udid,
        alreadyBooted: 'alreadyBooted' in boot ? boot.alreadyBooted : undefined,
        ownership: simulatorOwnership,
        cleanupPolicy,
      },
    }),
  );

  // 5. install
  const install = iosAppInstall(repository, { udid, appPath, artifactRoot: input.artifactRoot });
  if (!install.ready) {
    overallStatus = 'failed';
    blockedStage = 'install';
    stages.push(
      stageFailed(
        'install',
        'error' in install && install.error
          ? String((install.error as { message?: string }).message)
          : 'Install failed',
        'Confirm the .app path is under .forge/ios/DerivedData and matches the simulator architecture.',
        { evidence: install as unknown as Record<string, unknown> },
      ),
    );
    failRemaining(5, 'Skipped because install failed.');
    cleanupSimulator(false);
    return {
      ready: false,
      overallStatus,
      blockedStage,
      stages,
      artifacts,
      commands,
      discovery: discovered,
      schemes: schemesList,
      scheme: selectedScheme,
      build: buildResult,
      udid,
      boot,
      install,
      simulatorOwnership,
      cleanupPolicy,
      simulatorCleanup,
    };
  }
  stages.push(
    stagePassed('install', `Installed ${appPath} on ${udid}.`, {
      evidence: install as unknown as Record<string, unknown>,
    }),
  );

  // 6. launch
  const bundleId = String(input.bundleId ?? readBuiltAppBundleId(repository, appPath, input.artifactRoot) ?? '').trim();
  if (!bundleId) {
    overallStatus = 'failed';
    blockedStage = 'launch';
    stages.push(
      stageFailed(
        'launch',
        'Could not resolve CFBundleIdentifier for the built app.',
        'Pass bundle_id explicitly or ensure Info.plist contains CFBundleIdentifier.',
        { evidence: { appPath } },
      ),
    );
    failRemaining(6, 'Skipped because launch failed.');
    cleanupSimulator(false);
    return {
      ready: false,
      overallStatus,
      blockedStage,
      stages,
      artifacts,
      commands,
      discovery: discovered,
      schemes: schemesList,
      scheme: selectedScheme,
      build: buildResult,
      udid,
      boot,
      install,
      simulatorOwnership,
      cleanupPolicy,
      simulatorCleanup,
    };
  }
  const appExecutable = readBuiltAppExecutable(repository, appPath, input.artifactRoot);
  const launch = iosAppLaunch({ udid, bundleId, waitMs: input.launchWaitMs });
  if (!launch.ready) {
    overallStatus = 'failed';
    blockedStage = 'launch';
    stages.push(
      stageFailed(
        'launch',
        'error' in launch && launch.error ? String((launch.error as { message?: string }).message) : 'Launch failed',
        'Verify the bundle id, reinstall the app, and check Simulator console for crash logs.',
        { evidence: launch as unknown as Record<string, unknown> },
      ),
    );
    failRemaining(6, 'Skipped because launch failed.');
    cleanupSimulator(false);
    return {
      ready: false,
      overallStatus,
      blockedStage,
      stages,
      artifacts,
      commands,
      discovery: discovered,
      schemes: schemesList,
      scheme: selectedScheme,
      build: buildResult,
      udid,
      bundleId,
      boot,
      install,
      launch,
      simulatorOwnership,
      cleanupPolicy,
      simulatorCleanup,
    };
  }
  stages.push(
    stagePassed('launch', `Launched ${bundleId} on ${udid}.`, {
      evidence: launch as unknown as Record<string, unknown>,
    }),
  );

  // 7. screenshot
  const screenshot = iosSimulatorScreenshot(repository, {
    udid,
    label: input.screenshotLabel ?? selectedScheme,
    artifactRoot: input.artifactRoot,
  }) as {
    ready: boolean;
    screenshot?: string;
    absolutePath?: string;
    command?: string[];
    error?: { message?: string };
  };
  if (Array.isArray(screenshot.command)) commands.push(screenshot.command);
  if (screenshot.ready && screenshot.screenshot) artifacts.push(screenshot.screenshot);
  if (!screenshot.ready) {
    overallStatus = 'failed';
    blockedStage = 'screenshot';
    stages.push(
      stageFailed(
        'screenshot',
        screenshot.error?.message ?? 'Screenshot failed',
        'Ensure the simulator is booted and simctl io screenshot works for the selected udid.',
        { command: screenshot.command, evidence: screenshot as unknown as Record<string, unknown> },
      ),
    );
    // Continue to logs for diagnosis; do not add a skipped logs stage before the real attempt.
  } else {
    stages.push(
      stagePassed('screenshot', `Captured screenshot ${screenshot.screenshot}.`, {
        command: screenshot.command,
        evidence: { screenshot: screenshot.screenshot, absolutePath: screenshot.absolutePath },
        artifacts: screenshot.screenshot ? [screenshot.screenshot] : undefined,
      }),
    );
  }

  // 8. logs
  const logs = iosSimulatorLogTail(repository, {
    udid,
    process: appExecutable,
    maxBytes: 12_000,
    artifactRoot: input.artifactRoot,
  }) as {
    ready: boolean;
    path?: string;
    content?: string;
    truncated?: boolean;
    command?: string[];
    error?: { message?: string };
    source?: string;
    targetProcess?: string;
  };
  if (Array.isArray(logs.command)) commands.push(logs.command);
  if (logs.path) artifacts.push(logs.path);
  if (!logs.ready) {
    if (overallStatus === 'passed') {
      overallStatus = 'failed';
      blockedStage = 'logs';
    }
    stages.push(
      stageFailed(
        'logs',
        logs.error?.message ?? 'Log collection failed',
        'Simulator may still be booting; retry log_tail after a few seconds.',
        {
          command: logs.command,
          evidence: { path: logs.path, truncated: logs.truncated, process: appExecutable, source: logs.source },
          artifacts: logs.path ? [logs.path] : undefined,
        },
      ),
    );
  } else {
    stages.push(
      stagePassed('logs', `Collected logs at ${logs.path}.`, {
        command: logs.command,
        evidence: {
          path: logs.path,
          truncated: logs.truncated,
          process: appExecutable,
          source: logs.source,
          preview: logs.content?.slice(0, 500),
        },
        artifacts: logs.path ? [logs.path] : undefined,
      }),
    );
  }

  const failed = stages.find((stage) => stage.status === 'failed');
  cleanupSimulator(overallStatus === 'passed');
  return {
    ready: overallStatus === 'passed',
    overallStatus,
    blockedStage: failed?.stage,
    blockedRepairHint: failed?.repairHint,
    stages,
    artifacts,
    commands,
    discovery: discovered,
    schemes: schemesList,
    scheme: selectedScheme,
    bundleId,
    appExecutable,
    udid,
    build: buildResult,
    boot,
    install,
    launch,
    screenshot,
    logs,
    simulatorOwnership,
    cleanupPolicy,
    simulatorCleanup,
  };
}

export async function iosUiSmokeTest(
  repository: RepositoryRecord,
  input: {
    udid?: string;
    simulatorName?: string;
    scheme?: string;
    bundleId?: string;
    workspace?: string;
    project?: string;
    configuration?: string;
    appPath?: string;
    screenshotLabel?: string;
    launchWaitMs?: number;
    cleanupPolicy?: 'keep' | 'shutdown_on_success' | 'shutdown_always';
  },
) {
  const review = await iosSmokeReview(repository, input);
  return {
    ready: review.ready,
    udid: review.udid,
    scheme: review.scheme,
    bundleId: review.bundleId,
    build: review.build,
    install: review.install,
    boot: review.boot,
    launch: review.launch,
    screenshot: review.screenshot,
    logs: review.logs,
    stages: review.stages,
    overallStatus: review.overallStatus,
    blockedStage: review.blockedStage,
    artifacts: review.artifacts,
  };
}

export type IosEntitlementValue = string | boolean | number | string[];

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseXmlPlistDict(xml: string): Record<string, IosEntitlementValue> {
  const dictStart = xml.indexOf('<dict>');
  const dictEnd = xml.lastIndexOf('</dict>');
  if (dictStart < 0 || dictEnd <= dictStart) return {};
  const body = xml.slice(dictStart + '<dict>'.length, dictEnd);
  const result: Record<string, IosEntitlementValue> = {};
  const tokenPattern =
    /<key>([\s\S]*?)<\/key>\s*(<true\s*\/>|<false\s*\/>|<string>([\s\S]*?)<\/string>|<integer>([\s\S]*?)<\/integer>|<array>([\s\S]*?)<\/array>|<array\s*\/>)/g;
  for (;;) {
    const match = tokenPattern.exec(body);
    if (match === null) break;
    const key = decodeXmlEntities(match[1] ?? '').trim();
    const rawValue = match[2] ?? '';
    if (!key) continue;
    if (/^<true\s*\/>$/.test(rawValue)) {
      result[key] = true;
    } else if (/^<false\s*\/>$/.test(rawValue)) {
      result[key] = false;
    } else if (match[3] !== undefined) {
      result[key] = decodeXmlEntities(match[3]).trim();
    } else if (match[4] !== undefined) {
      const parsed = Number(match[4].trim());
      if (Number.isFinite(parsed)) result[key] = parsed;
    } else if (match[5] !== undefined) {
      const items: string[] = [];
      const itemPattern = /<string>([\s\S]*?)<\/string>/g;
      for (;;) {
        const itemMatch = itemPattern.exec(match[5]);
        if (itemMatch === null) break;
        items.push(decodeXmlEntities(itemMatch[1] ?? '').trim());
      }
      result[key] = items;
    } else if (/^<array\s*\/>$/.test(rawValue)) {
      result[key] = [];
    }
  }
  return result;
}

function entitlementValuesEqual(
  actual: IosEntitlementValue | undefined,
  expected: string | boolean | string[],
): boolean {
  if (actual === undefined) return false;
  if (typeof expected === 'boolean' || typeof expected === 'string') return actual === expected;
  if (!Array.isArray(actual)) return false;
  return expected.every((item) => actual.includes(item));
}

export interface IosAppPreflightInput {
  appPath: string;
  expectedBundleId?: string;
  expectedTeamId?: string;
  requiredEntitlements?: Record<string, string | boolean | string[]>;
  requireSigned?: boolean;
  artifactRoot?: string;
}

export interface IosAppPreflightCheckResult {
  ready: boolean;
  ok: boolean;
  appPath: string;
  bundleId?: string;
  signedIdentifier?: string;
  teamId?: string;
  cdHash?: string;
  authorities: string[];
  signatureValid: boolean;
  entitlements: Record<string, IosEntitlementValue>;
  checks: {
    signature: 'passed' | 'failed' | 'skipped_unsigned_allowed';
    bundleId: 'passed' | 'failed' | 'not_configured';
    teamId: 'passed' | 'failed' | 'not_configured';
    entitlements: 'passed' | 'failed' | 'not_configured';
  };
  mismatches: Array<{ field: string; expected?: unknown; actual?: unknown; message: string }>;
  warnings: string[];
}

export function iosAppPreflightCheck(
  repository: RepositoryRecord,
  input: IosAppPreflightInput,
): IosAppPreflightCheckResult {
  const unsupported = assertDarwin();
  if (unsupported) {
    throw new Error(unsupported.error.message);
  }
  const boundedAppPath = assertBoundedAppPath(repository, input.appPath, input.artifactRoot);
  const relAppPath = artifactRelativePath(repository, boundedAppPath, input.artifactRoot);
  const bundleId = readBuiltAppBundleId(repository, input.appPath, input.artifactRoot);
  const requireSigned = input.requireSigned !== false;
  const mismatches: IosAppPreflightCheckResult['mismatches'] = [];
  const warnings: string[] = [];

  const verified = runCommand('codesign', ['--verify', '--deep', '--strict', boundedAppPath], {
    cwd: repository.canonicalRoot,
    timeoutMs: 30_000,
  });
  const described = runCommand('codesign', ['-d', '--verbose=4', boundedAppPath], {
    cwd: repository.canonicalRoot,
    timeoutMs: 30_000,
  });
  const details = `${described.stdout}\n${described.stderr}`;
  const signedIdentifier = details.match(/^Identifier=(.+)$/m)?.[1]?.trim();
  const rawTeamId = details.match(/^TeamIdentifier=(.+)$/m)?.[1]?.trim();
  const teamId = rawTeamId && rawTeamId !== 'not set' ? rawTeamId : undefined;
  const cdHash = details.match(/^CDHash=([0-9A-Fa-f]+)$/m)?.[1]?.toLowerCase();
  const authorities = [...details.matchAll(/^Authority=(.+)$/gm)]
    .map((m) => m[1]?.trim())
    .filter((entry): entry is string => Boolean(entry));

  const entitlementsResult = runCommand('codesign', ['-d', '--entitlements', ':-', '--xml', boundedAppPath], {
    cwd: repository.canonicalRoot,
    timeoutMs: 30_000,
  });
  const entitlementsXml = `${entitlementsResult.stdout}\n${entitlementsResult.stderr}`;
  const entitlements = entitlementsResult.ok ? parseXmlPlistDict(entitlementsXml) : {};

  let signatureCheck: IosAppPreflightCheckResult['checks']['signature'] = 'passed';
  if (!verified.ok) {
    if (requireSigned) {
      signatureCheck = 'failed';
      mismatches.push({
        field: 'signature',
        expected: 'valid Apple code signature',
        actual: (verified.stderr || verified.stdout || 'codesign --verify failed').trim(),
        message: 'App bundle failed strict code signature verification.',
      });
    } else {
      signatureCheck = 'skipped_unsigned_allowed';
      warnings.push('App bundle is unsigned or ad-hoc verification failed, allowed because requireSigned=false.');
    }
  }

  let bundleIdCheck: IosAppPreflightCheckResult['checks']['bundleId'] = 'not_configured';
  if (!bundleId) {
    bundleIdCheck = 'failed';
    mismatches.push({
      field: 'bundleId',
      expected: input.expectedBundleId ?? 'non-empty CFBundleIdentifier in Info.plist',
      actual: undefined,
      message: 'Built app Info.plist is missing CFBundleIdentifier.',
    });
  } else {
    if (signedIdentifier && signedIdentifier !== bundleId) {
      bundleIdCheck = 'failed';
      mismatches.push({
        field: 'signedIdentifier',
        expected: bundleId,
        actual: signedIdentifier,
        message: `Signed identifier (${signedIdentifier}) does not match Info.plist CFBundleIdentifier (${bundleId}).`,
      });
    }
    if (input.expectedBundleId) {
      if (bundleId !== input.expectedBundleId) {
        bundleIdCheck = 'failed';
        mismatches.push({
          field: 'bundleId',
          expected: input.expectedBundleId,
          actual: bundleId,
          message: `Built app CFBundleIdentifier (${bundleId}) does not match expected Bundle ID (${input.expectedBundleId}).`,
        });
      } else if (bundleIdCheck !== 'failed') {
        bundleIdCheck = 'passed';
      }
    } else if (bundleIdCheck !== 'failed') {
      bundleIdCheck = 'passed';
    }
  }

  let teamIdCheck: IosAppPreflightCheckResult['checks']['teamId'] = 'not_configured';
  if (input.expectedTeamId) {
    if (teamId !== input.expectedTeamId) {
      teamIdCheck = 'failed';
      mismatches.push({
        field: 'teamId',
        expected: input.expectedTeamId,
        actual: teamId,
        message: `Signed TeamIdentifier (${teamId ?? 'none'}) does not match expected team (${input.expectedTeamId}).`,
      });
    } else {
      teamIdCheck = 'passed';
    }
  }

  let entitlementsCheck: IosAppPreflightCheckResult['checks']['entitlements'] = 'not_configured';
  const requiredEntitlements = input.requiredEntitlements ?? {};
  const entitlementEntries = Object.entries(requiredEntitlements);
  if (entitlementEntries.length > 0) {
    entitlementsCheck = 'passed';
    for (const [key, expectedValue] of entitlementEntries) {
      const actualValue = entitlements[key];
      if (!entitlementValuesEqual(actualValue, expectedValue)) {
        entitlementsCheck = 'failed';
        mismatches.push({
          field: `entitlements.${key}`,
          expected: expectedValue,
          actual: actualValue,
          message: `Entitlement "${key}" does not match expected value.`,
        });
      }
    }
  }

  const ok = mismatches.length === 0;
  return {
    ready: ok,
    ok,
    appPath: relAppPath,
    bundleId,
    signedIdentifier,
    teamId,
    cdHash,
    authorities,
    signatureValid: verified.ok,
    entitlements,
    checks: {
      signature: signatureCheck,
      bundleId: bundleIdCheck,
      teamId: teamIdCheck,
      entitlements: entitlementsCheck,
    },
    mismatches,
    warnings,
  };
}
