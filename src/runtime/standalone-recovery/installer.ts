import { createHash, randomUUID } from 'crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { homedir } from 'os';
import { runProcess, type ProcessRunResult } from '../../effects/process-runner';
import { RUNTIME_OUTBOUND_PROXY_POLICY_ENV_KEY, resolveBunExecutable } from '../shared/process-environment';
import {
  installLaunchAgent,
  launchAgentPath,
  safeLaunchdHandoff,
  type LaunchctlCommandRunner,
  type SafeHandoffResult,
} from '../platform/launch-agents';
import { isProcessAlive } from '../shared/process-tree';
import {
  installSystemdUserUnit,
  systemdUserAvailable,
  systemdUserServicePid,
  systemdUserUnitName,
  systemdUserUnitPath,
  type SystemdUserUnitInput,
} from '../platform/systemd-user';
import { FORGE_VERSION } from '../../version';
import {
  initializeStandaloneRecovery,
  loadRecoveryConfig,
  normalizeRecoveryInstallProfile,
  recoveryInstallProfileRoles,
  type LaunchdPrimaryConnectorServiceConfig,
  type LaunchdPublicTunnelServiceConfig,
  type PrimaryConnectorServiceConfig,
  type PrimaryRuntimeServiceConfig,
  type PublicTunnelServiceConfig,
  type RecoveryConfig,
  type RecoveryInstallProfile,
  type RecoveryTunnelServiceConfig,
} from './core';
import { RECOVERY_DAEMON_LABEL, RECOVERY_GATEWAY_LABEL, RECOVERY_WATCHDOG_LABEL } from './service-labels';
import { acquireRecoveryOperationLock } from './operation-lock';
import { buildRecoveryGatewayHealthUrl } from './recovery-shared';
export { RECOVERY_DAEMON_LABEL, RECOVERY_GATEWAY_LABEL, RECOVERY_WATCHDOG_LABEL } from './service-labels';
import {
  RECOVERY_RELEASE_BINARIES,
  RECOVERY_RELEASE_ROLE_CANARY_ARG,
  publishRecoveryCompatibilityLinks,
  publishRecoveryRelease,
  readCurrentRecoveryRelease,
  readPreviousRecoveryRelease,
  readRecoveryRelease,
  readRecoveryRuntimeIdentity,
  recoveryCurrentPath,
  recoveryPreviousPath,
  recoveryReleasesRoot,
  recoveryRoot,
  setRecoveryGatewayDraining,
  writeRecoveryReleaseManifest,
  type RecoveryReleaseDescriptor,
  type RecoveryReleaseManifest,
  type RecoveryRuntimeRole,
} from './release';

function defaultRecoveryLaunchctl(args: string[]): ReturnType<LaunchctlCommandRunner> {
  const result = runProcess('launchctl', args, { timeoutMs: 10_000, maxOutputBytes: 64 * 1024 });
  return { ok: result.ok, stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 0 };
}

function recoveryLaunchAgentLabel(path: string): string | undefined {
  try {
    const content = readFileSync(path, 'utf8');
    return content.match(/<key>\s*Label\s*<\/key>\s*<string>([^<]+)<\/string>/i)?.[1]?.trim();
  } catch {
    return undefined;
  }
}

function bootoutAlreadyGone(detail: string): boolean {
  return /not found|no such process|could not be found|could not find service|service is not loaded/i.test(detail);
}

export function retireStaleRecoveryLaunchAgents(
  controllerHome: string,
  uid: number,
  runner: LaunchctlCommandRunner = defaultRecoveryLaunchctl,
): string[] {
  const generatedRoot = join(recoveryRoot(controllerHome), 'launchd');
  if (!existsSync(generatedRoot)) return [];
  const activeLabels = new Set([RECOVERY_DAEMON_LABEL]);
  const retired: string[] = [];
  for (const name of readdirSync(generatedRoot)) {
    if (!name.endsWith('.plist')) continue;
    const generatedPath = join(generatedRoot, name);
    const label = recoveryLaunchAgentLabel(generatedPath);
    if (!label || activeLabels.has(label) || !/^com\.moretea\..*recovery/i.test(label)) continue;
    const target = `gui/${uid}/${label}`;
    const observed = runner(['print', target]);
    if (observed.ok) {
      const bootout = runner(['bootout', target]);
      if (!bootout.ok && !bootoutAlreadyGone(`${bootout.stderr}\n${bootout.stdout}`)) {
        throw new Error(`RECOVERY_STALE_SERVICE_BOOTOUT_FAILED: ${label}`);
      }
    }
    rmSync(generatedPath, { force: true });
    rmSync(launchAgentPath(label), { force: true });
    retired.push(label);
  }
  return retired.sort();
}

const RECOVERY_RELEASE_SOURCE_PATHS = [
  'src/runtime/standalone-recovery',
  'src/runtime/root',
  'src/runtime/platform/launch-agents.ts',
  'src/runtime/platform/systemd-user.ts',
  'src/effects/controller-home.ts',
  'src/effects/process-runner.ts',
  'src/runtime/shared/process-tree.ts',
  'src/runtime/shared/json-files.ts',
  'src/version.ts',
  'scripts/install-standalone-recovery.ts',
  'scripts/load-standalone-recovery.sh',
  'package.json',
  'bun.lock',
] as const;

export interface RecoverySourceIdentity {
  sourceCommit: string;
  releaseRevision: string;
  cleanWorkspace: true;
  sourceRoot: string;
}

export interface StagedRecoveryRelease {
  release: RecoveryReleaseDescriptor;
  canary: { ok: true; detail: string };
}

export interface RecoveryActivationVerification {
  ok: boolean;
  expectedReleaseRevision: string;
  failures: string[];
  daemonPid?: number;
  gatewayPid?: number;
  watchdogPid?: number;
  healthStatus?: number;
}

export interface RecoveryServiceHandoffResult {
  platform: 'launchd' | 'systemd-user';
  serviceRegistered: boolean;
  pidReady: boolean;
  portReady: boolean;
  servicePath?: string;
  pid?: number;
  launchd?: SafeHandoffResult;
}
export interface RecoveryActivationResult {
  release: RecoveryReleaseDescriptor;
  previous?: RecoveryReleaseDescriptor;
  migratedLegacy?: RecoveryReleaseDescriptor;
  noOp?: boolean;
  handoff?: Partial<Record<RecoveryRuntimeRole, RecoveryServiceHandoffResult>>;
  verification: RecoveryActivationVerification;
  rollback?: {
    release: RecoveryReleaseDescriptor;
    verification: RecoveryActivationVerification;
  };
}

export interface RecoveryInstallResult {
  controllerHome: string;
  profile: RecoveryInstallProfile;
  staged: StagedRecoveryRelease;
  activated?: RecoveryActivationResult;
  config: RecoveryConfig;
}

export interface RecoveryInstallerDependencies {
  platform?: NodeJS.Platform;
  systemdEnv?: NodeJS.ProcessEnv;
  systemdAvailable?: typeof systemdUserAvailable;
  installSystemdUnit?: typeof installSystemdUserUnit;
  now?: () => number;
  uuid?: () => string;
  compileBinary?: (input: { sourceRoot: string; outputPath: string }) => ProcessRunResult;
  runCanary?: (input: {
    binaryPath: string;
    controllerHome: string;
    productVersion: string;
    role?: RecoveryRuntimeRole;
  }) => ProcessRunResult;
  installAgent?: typeof installLaunchAgent;
  handoff?: typeof safeLaunchdHandoff;
  verify?: (input: {
    controllerHome: string;
    config: RecoveryConfig;
    expectedRelease: RecoveryReleaseDescriptor;
    profile?: RecoveryInstallProfile;
    timeoutMs?: number;
  }) => Promise<RecoveryActivationVerification>;
  currentPid?: (controllerHome: string, role: RecoveryRuntimeRole) => number | undefined;
  servicePid?: (controllerHome: string, role: RecoveryRuntimeRole) => number | undefined;
  launchctlRunner?: LaunchctlCommandRunner;
  uid?: () => number;
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function recoverySourceProductVersion(sourceRoot: string): string {
  const packagePath = join(resolve(sourceRoot), 'package.json');
  try {
    const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: unknown };
    const version = typeof parsed.version === 'string' ? parsed.version.trim() : '';
    if (version && version !== '0.0.0-unknown') return version;
  } catch {
    // Fall through to one explicit release-build error.
  }
  throw new Error(`RECOVERY_RELEASE_PRODUCT_VERSION_INVALID: ${packagePath}`);
}

function recoveryReleaseProductVersion(release: RecoveryReleaseDescriptor): string {
  const bound = release.productVersion?.trim();
  if (bound) return bound;
  // Compatibility for Recovery releases created before productVersion became
  // manifest-bound. Prefer their exact recorded source package when it still
  // exists; only the legacy fallback may inherit the current process version.
  try {
    return recoverySourceProductVersion(release.sourceRoot);
  } catch {
    /* legacy/retired source */
  }
  return FORGE_VERSION;
}

function gitText(root: string, args: string[]): string {
  const result = runProcess('git', ['-C', root, ...args], { timeoutMs: 15_000, maxOutputBytes: 128 * 1024 });
  if (!result.ok)
    throw new Error(`RECOVERY_RELEASE_GIT_FAILED: ${result.stderr || result.stdout || result.error}`.slice(0, 2_000));
  return result.stdout.trim();
}

export function recoverySourceIdentity(sourceRoot: string): RecoverySourceIdentity {
  const root = resolve(sourceRoot);
  const sourceCommit = gitText(root, ['rev-parse', '--verify', 'HEAD']);
  if (!/^[a-f0-9]{40}$/i.test(sourceCommit)) throw new Error('RECOVERY_RELEASE_SOURCE_COMMIT_INVALID');
  const dirty = gitText(root, [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--',
    ...RECOVERY_RELEASE_SOURCE_PATHS,
  ]);
  if (dirty) throw new Error(`RECOVERY_RELEASE_DIRTY_SOURCE: ${dirty.split(/\r?\n/).slice(0, 20).join(', ')}`);
  return { sourceCommit, releaseRevision: sourceCommit, cleanWorkspace: true, sourceRoot: root };
}

export function resolveRecoveryCompilerExecutable(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  accountHome?: string,
): string {
  const configured = env.FORGE_BUN_BIN?.trim();
  if (configured) return configured;
  return accountHome === undefined
    ? resolveBunExecutable(execPath, env)
    : resolveBunExecutable(execPath, env, accountHome);
}

function defaultCompileBinary(input: { sourceRoot: string; outputPath: string }): ProcessRunResult {
  const bun = resolveRecoveryCompilerExecutable();
  const compiled = runProcess(
    bun,
    [
      'build',
      join(input.sourceRoot, 'src/runtime/standalone-recovery/entry.ts'),
      '--compile',
      '--outfile',
      input.outputPath,
    ],
    { cwd: input.sourceRoot, timeoutMs: 180_000, maxOutputBytes: 512 * 1024 },
  );
  if (!compiled.ok || process.platform !== 'darwin') return compiled;

  // Bun's linker signature can become invalid after embedding the compiled
  // executable payload. Re-sign the final bytes before copies, manifest
  // digests and canaries; never rewrite a published immutable release.
  const signed = runProcess('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', input.outputPath], {
    timeoutMs: 30_000,
    maxOutputBytes: 128 * 1024,
  });
  if (!signed.ok) return signed;
  return runProcess('/usr/bin/codesign', ['--verify', '--deep', '--strict', input.outputPath], {
    timeoutMs: 30_000,
    maxOutputBytes: 128 * 1024,
  });
}

function defaultRunCanary(input: {
  binaryPath: string;
  controllerHome: string;
  productVersion: string;
  role?: RecoveryRuntimeRole;
}): ProcessRunResult {
  const args = input.role
    ? [input.role, RECOVERY_RELEASE_ROLE_CANARY_ARG, '--controller-home', input.controllerHome]
    : ['status', '--controller-home', input.controllerHome];
  return runProcess(input.binaryPath, args, {
    timeoutMs: 30_000,
    maxOutputBytes: 128 * 1024,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', FORGE_BUILD_VERSION: input.productVersion },
    replaceEnv: true,
  });
}

function completeArtifacts(releasePath: string): RecoveryReleaseManifest['artifacts'] {
  const artifacts = {} as RecoveryReleaseManifest['artifacts'];
  for (const binary of RECOVERY_RELEASE_BINARIES) artifacts[binary] = { sha256: sha256(join(releasePath, binary)) };
  return artifacts;
}

export function stageRecoveryRelease(
  input: {
    controllerHome: string;
    sourceRoot: string;
  },
  dependencies: RecoveryInstallerDependencies = {},
): StagedRecoveryRelease {
  const identity = recoverySourceIdentity(input.sourceRoot);
  const productVersion = recoverySourceProductVersion(identity.sourceRoot);
  const now = dependencies.now ?? Date.now;
  const uuid = dependencies.uuid ?? randomUUID;
  const releasesRoot = recoveryReleasesRoot(input.controllerHome);
  mkdirSync(releasesRoot, { recursive: true, mode: 0o700 });
  const staging = join(releasesRoot, `.staging-${identity.releaseRevision}-${uuid().slice(0, 12)}`);
  const finalPath = join(releasesRoot, `${now()}-${identity.releaseRevision}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    const primary = join(staging, RECOVERY_RELEASE_BINARIES[0]);
    const compile = (dependencies.compileBinary ?? defaultCompileBinary)({
      sourceRoot: identity.sourceRoot,
      outputPath: primary,
    });
    if (!compile.ok)
      throw new Error(
        `RECOVERY_RELEASE_BUILD_FAILED: ${compile.stderr || compile.stdout || compile.error}`.slice(0, 2_000),
      );
    chmodSync(primary, 0o700);
    for (const binary of RECOVERY_RELEASE_BINARIES.slice(1)) {
      const destination = join(staging, binary);
      copyFileSync(primary, destination);
      chmodSync(destination, 0o700);
    }
    writeRecoveryReleaseManifest(staging, {
      schemaVersion: 1,
      ...identity,
      builtAt: new Date(now()).toISOString(),
      productVersion,
      artifacts: completeArtifacts(staging),
    });
    const runCanary = dependencies.runCanary ?? defaultRunCanary;
    const canaries: Array<{ label: string; binaryPath: string; role?: RecoveryRuntimeRole }> = [
      { label: 'primary', binaryPath: primary },
      { label: 'daemon', binaryPath: primary, role: 'daemon' },
    ];
    const canaryDetails: string[] = [];
    for (const canary of canaries) {
      const canaryResult = runCanary({
        binaryPath: canary.binaryPath,
        controllerHome: resolve(input.controllerHome),
        productVersion,
        role: canary.role,
      });
      if (!canaryResult.ok) {
        throw new Error(
          `RECOVERY_RELEASE_CANARY_FAILED (${canary.label}): ${canaryResult.stderr || canaryResult.stdout || canaryResult.error}`.slice(
            0,
            2_000,
          ),
        );
      }
      canaryDetails.push(`${canary.label}: ${canaryResult.stdout.trim() || 'passed'}`);
    }
    renameSync(staging, finalPath);
    const release = readRecoveryRelease(finalPath);
    if (!release) throw new Error('RECOVERY_RELEASE_FINAL_VALIDATION_FAILED');
    return { release, canary: { ok: true, detail: canaryDetails.join('; ') } };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function flatBinaryPaths(controllerHome: string): Record<(typeof RECOVERY_RELEASE_BINARIES)[number], string> {
  const root = join(recoveryRoot(controllerHome), 'bin');
  return Object.fromEntries(RECOVERY_RELEASE_BINARIES.map((binary) => [binary, join(root, binary)])) as Record<
    (typeof RECOVERY_RELEASE_BINARIES)[number],
    string
  >;
}

function flatBinaryIsLegacy(path: string): boolean {
  try {
    return !lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

export function captureLegacyRecoveryRelease(
  controllerHome: string,
  dependencies: Pick<RecoveryInstallerDependencies, 'now' | 'uuid'> = {},
): RecoveryReleaseDescriptor | undefined {
  if (readCurrentRecoveryRelease(controllerHome)) return undefined;
  const paths = flatBinaryPaths(controllerHome);
  const present = RECOVERY_RELEASE_BINARIES.filter((binary) => flatBinaryIsLegacy(paths[binary]));
  if (present.length === 0) return undefined;
  if (present.length !== RECOVERY_RELEASE_BINARIES.length) throw new Error('RECOVERY_LEGACY_RELEASE_INCOMPLETE');
  const aggregate = createHash('sha256');
  for (const binary of RECOVERY_RELEASE_BINARIES)
    aggregate.update(binary).update('\0').update(sha256(paths[binary])).update('\0');
  const revision = `legacy-${aggregate.digest('hex').slice(0, 24)}`;
  const now = dependencies.now ?? Date.now;
  const uuid = dependencies.uuid ?? randomUUID;
  const capturedAt = now();
  const releasesRoot = recoveryReleasesRoot(controllerHome);
  const stagingPath = join(releasesRoot, `.staging-${revision}-${uuid().slice(0, 12)}`);
  const releasePath = join(releasesRoot, `${capturedAt}-${revision}`);
  mkdirSync(stagingPath, { recursive: true, mode: 0o700 });
  try {
    for (const binary of RECOVERY_RELEASE_BINARIES) {
      copyFileSync(paths[binary], join(stagingPath, binary));
      chmodSync(join(stagingPath, binary), 0o700);
    }
    writeRecoveryReleaseManifest(stagingPath, {
      schemaVersion: 1,
      releaseRevision: revision,
      sourceCommit: 'legacy-unattributed',
      sourceRoot: releasePath,
      cleanWorkspace: false,
      builtAt: new Date(capturedAt).toISOString(),
      legacy: true,
      artifacts: completeArtifacts(stagingPath),
    });
    if (!readRecoveryRelease(stagingPath)) throw new Error('RECOVERY_LEGACY_RELEASE_CAPTURE_FAILED');
    renameSync(stagingPath, releasePath);
  } catch (error) {
    rmSync(stagingPath, { recursive: true, force: true });
    throw error;
  }
  const release = readRecoveryRelease(releasePath);
  if (!release) throw new Error('RECOVERY_LEGACY_RELEASE_FINAL_VALIDATION_FAILED');
  return release;
}

function recoveryProxyEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const proxy: Record<string, string> = {};
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
  ]) {
    const value = env[key];
    if (value?.trim()) proxy[key] = value;
  }
  return proxy;
}

export function recoverySystemdUserUnitInput(
  controllerHome: string,
  role: RecoveryRuntimeRole,
  env: NodeJS.ProcessEnv = process.env,
  productVersion: string = FORGE_VERSION,
): SystemdUserUnitInput {
  const binary =
    role === 'daemon' ? 'forge-recovery' : role === 'gateway' ? 'forge-recovery-gateway' : 'forge-recovery-watchdog';
  return {
    description:
      role === 'daemon'
        ? 'Forge Standalone Recovery'
        : role === 'gateway'
          ? 'Forge Standalone Recovery Gateway (legacy)'
          : 'Forge Standalone Recovery Watchdog (legacy)',
    executable: join(recoveryCurrentPath(controllerHome), binary),
    args: [role, '--controller-home', resolve(controllerHome)],
    environment: {
      ...recoveryProxyEnvironment(env),
      PATH: env.PATH?.trim() || '/usr/bin:/bin:/usr/sbin:/sbin',
      FORGE_BUILD_VERSION: productVersion,
      // Recovery can be running from its own compiled binary. Never let that
      // binary become the interpreter for the primary OAuth Connector after a
      // Controller Home cutover; preserve the explicit package executable.
      FORGE_CONNECTOR_EXECUTABLE: env.FORGE_CONNECTOR_EXECUTABLE?.trim() || process.execPath,
    },
    restart: 'always',
    restartSec: 5,
  };
}

function recoverySystemdLabel(role: RecoveryRuntimeRole): string {
  return role === 'daemon'
    ? RECOVERY_DAEMON_LABEL
    : role === 'gateway'
      ? RECOVERY_GATEWAY_LABEL
      : RECOVERY_WATCHDOG_LABEL;
}

function recoveryRoleServesGateway(role: RecoveryRuntimeRole): boolean {
  return role === 'daemon' || role === 'gateway';
}

export function recoveryPlist(
  input: {
    label: string;
    executable: string;
    command: RecoveryRuntimeRole;
    controllerHome: string;
    logPath: string;
    productVersion: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const xml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const argumentsList = [
    '/usr/bin/env',
    '-i',
    `HOME=${env.HOME?.trim() || homedir()}`,
    RUNTIME_OUTBOUND_PROXY_POLICY_ENV_KEY + '={\"mode\":\"macos-network\"}',
    'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
    `FORGE_BUILD_VERSION=${input.productVersion}`,
    `FORGE_CONNECTOR_EXECUTABLE=${process.execPath}`,
    input.executable,
    input.command,
    '--controller-home',
    input.controllerHome,
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${xml(input.label)}</string><key>ProgramArguments</key><array>${argumentsList.map((argument) => `<string>${xml(argument)}</string>`).join('')}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer><key>StandardOutPath</key><string>${xml(input.logPath)}</string><key>StandardErrorPath</key><string>${xml(input.logPath)}</string></dict></plist>\n`;
}

function launchctlText(args: string[]): string {
  const result = runProcess('launchctl', args, { timeoutMs: 10_000, maxOutputBytes: 64 * 1024 });
  return result.ok ? result.stdout : '';
}

export function recoveryLaunchdServicePid(label: string): number | undefined {
  if (process.platform !== 'darwin') return undefined;
  const uid = typeof process.getuid === 'function' ? process.getuid() : Number.NaN;
  const output = Number.isInteger(uid) ? launchctlText(['print', `gui/${uid}/${label}`]) : '';
  const match = output.match(/\bpid\s*=\s*(\d+)/);
  const pid = match ? Number(match[1]) : undefined;
  return pid && isProcessAlive(pid) ? pid : undefined;
}

export function recoveryLaunchdPid(role: RecoveryRuntimeRole): number | undefined {
  return recoveryLaunchdServicePid(recoverySystemdLabel(role));
}

function defaultCurrentPid(controllerHome: string, role: RecoveryRuntimeRole): number | undefined {
  const identity = readRecoveryRuntimeIdentity(controllerHome, role);
  if (identity && isProcessAlive(identity.pid)) return identity.pid;
  return recoveryLaunchdPid(role);
}

export async function verifyRecoveryReleaseActivation(
  input: {
    controllerHome: string;
    config: RecoveryConfig;
    expectedRelease: RecoveryReleaseDescriptor;
    profile?: RecoveryInstallProfile;
    timeoutMs?: number;
  },
  dependencies: Pick<RecoveryInstallerDependencies, 'servicePid' | 'platform' | 'systemdEnv'> = {},
): Promise<RecoveryActivationVerification> {
  const profile = normalizeRecoveryInstallProfile(input.profile ?? input.config.installProfile, 'self-healing');
  const selectedRoles = new Set(recoveryInstallProfileRoles(profile));
  const deadline = Date.now() + (input.timeoutMs ?? 60_000);
  let last: RecoveryActivationVerification = {
    ok: false,
    expectedReleaseRevision: input.expectedRelease.releaseRevision,
    failures: ['verification not started'],
  };
  while (Date.now() < deadline) {
    const failures: string[] = [];
    const current = readCurrentRecoveryRelease(input.controllerHome);
    if (
      !current ||
      current.releasePath !== input.expectedRelease.releasePath ||
      current.manifestSha256 !== input.expectedRelease.manifestSha256
    ) {
      failures.push('Recovery current authority does not match expected release');
    }
    const observedPids: Partial<Record<RecoveryRuntimeRole, number>> = {};
    const platform = dependencies.platform ?? process.platform;
    const servicePid =
      dependencies.servicePid ??
      ((_controllerHome: string, role: RecoveryRuntimeRole) =>
        platform === 'linux'
          ? systemdUserServicePid(recoverySystemdLabel(role), dependencies.systemdEnv ?? process.env)
          : recoveryLaunchdPid(role));
    for (const role of ['daemon', 'gateway', 'watchdog'] as const) {
      const managedPid = servicePid(input.controllerHome, role);
      if (!selectedRoles.has(role)) {
        if (managedPid) failures.push(`${role} service remains active outside Recovery profile ${profile}`);
        continue;
      }
      const identity = readRecoveryRuntimeIdentity(input.controllerHome, role);
      if (!managedPid) failures.push(`${role} service-owner PID is unavailable`);
      else observedPids[role] = managedPid;
      if (input.expectedRelease.legacy) continue;
      if (!identity) failures.push(`${role} runtime identity missing`);
      else {
        if (!isProcessAlive(identity.pid)) failures.push(`${role} PID ${identity.pid} is not alive`);
        if (managedPid !== undefined && identity.pid !== managedPid)
          failures.push(`${role} runtime identity PID does not match service-owner PID`);
        if (identity.releasePath !== input.expectedRelease.releasePath) failures.push(`${role} release path mismatch`);
        if (identity.releaseRevision !== input.expectedRelease.releaseRevision)
          failures.push(`${role} release revision mismatch`);
        if (identity.manifestSha256 !== input.expectedRelease.manifestSha256)
          failures.push(`${role} manifest hash mismatch`);
      }
    }
    let healthStatus: number | undefined;
    if ([...selectedRoles].some(recoveryRoleServesGateway)) {
      try {
        const response = await fetch(
          buildRecoveryGatewayHealthUrl(input.config.gateway?.host ?? '127.0.0.1', input.config.gateway?.port ?? 8787),
          {
            signal: AbortSignal.timeout(3_000),
          },
        );
        healthStatus = response.status;
        const health = (await response.json()) as {
          status?: unknown;
          version?: unknown;
          releaseRevision?: unknown;
          manifestSha256?: unknown;
        };
        if (response.status !== 200 || health.status !== 'ok') failures.push(`gateway health HTTP ${response.status}`);
        if (input.expectedRelease.productVersion && health.version !== input.expectedRelease.productVersion)
          failures.push('gateway health product version mismatch');
        if (!input.expectedRelease.legacy || health.releaseRevision !== undefined) {
          if (health.releaseRevision !== input.expectedRelease.releaseRevision)
            failures.push('gateway health release revision mismatch');
        }
        if (!input.expectedRelease.legacy || health.manifestSha256 !== undefined) {
          if (health.manifestSha256 !== input.expectedRelease.manifestSha256)
            failures.push('gateway health manifest hash mismatch');
        }
      } catch (error) {
        failures.push(`gateway health unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    last = {
      ok: failures.length === 0,
      expectedReleaseRevision: input.expectedRelease.releaseRevision,
      failures,
      daemonPid: observedPids.daemon,
      gatewayPid: observedPids.gateway,
      watchdogPid: observedPids.watchdog,
      healthStatus,
    };
    if (last.ok) return last;
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  return last;
}

export const RECOVERY_RELEASE_LOCK_WAIT_MS = 10 * 60_000;
export const RECOVERY_RELEASE_LOCK_POLL_MS = 2_000;

/**
 * An explicit operator release install must not fail merely because the Recovery
 * daemon is inside its own bounded autonomous mutation (release step, tunnel
 * repair, watchdog escalation). Wait for the single writer to finish, then take
 * the same mutation lock; the lock still guarantees exactly one writer, and the
 * bounded wait still fails closed if the holder never releases.
 */
export async function acquireRecoveryReleaseLock(
  controllerHome: string,
  dependencies: {
    acquire?: typeof acquireRecoveryOperationLock;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    waitMs?: number;
    report?: (detail: string) => void;
  } = {},
): Promise<{ path: string; instanceId: string; close: () => void }> {
  const acquire = dependencies.acquire ?? acquireRecoveryOperationLock;
  const sleep =
    dependencies.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  const now = dependencies.now ?? Date.now;
  const report = dependencies.report ?? ((detail: string) => process.stderr.write(detail));
  const deadline = now() + (dependencies.waitMs ?? RECOVERY_RELEASE_LOCK_WAIT_MS);
  let reported = false;
  for (;;) {
    const attempt = acquire({
      controllerHome,
      action: 'install_recovery_release',
      instanceIdPrefix: 'recovery-release-',
    });
    if (attempt.acquired) {
      return {
        path: attempt.handle.path,
        instanceId: attempt.handle.record.instanceId,
        close: attempt.handle.close,
      };
    }
    if (now() >= deadline) {
      throw new Error(
        `RECOVERY_OPERATION_LOCK_BUSY: ${attempt.owner.action} pid=${attempt.owner.pid} acquiredAt=${attempt.owner.acquiredAt}`,
      );
    }
    if (!reported) {
      report(
        `recovery release install waiting for in-flight Recovery mutation: action=${attempt.owner.action} pid=${attempt.owner.pid} acquiredAt=${attempt.owner.acquiredAt}\n`,
      );
      reported = true;
    }
    await sleep(RECOVERY_RELEASE_LOCK_POLL_MS);
  }
}

function recoveryRoleLabel(role: RecoveryRuntimeRole): string {
  return recoverySystemdLabel(role);
}

function retireRecoveryRoleService(input: {
  controllerHome: string;
  role: RecoveryRuntimeRole;
  dependencies: RecoveryInstallerDependencies;
}): void {
  const platform = input.dependencies.platform ?? process.platform;
  const label = recoveryRoleLabel(input.role);
  if (platform === 'linux' && !input.dependencies.handoff) {
    const env = input.dependencies.systemdEnv ?? process.env;
    const unit = systemdUserUnitName(label);
    const unitPath = systemdUserUnitPath(unit, env);
    const disabled = runProcess('systemctl', ['--user', 'disable', '--now', unit], {
      env,
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
    });
    const detail = `${disabled.stderr}\n${disabled.stdout}`;
    if (!disabled.ok && !/not loaded|not found|does not exist|not enabled|no files found/i.test(detail)) {
      throw new Error(`RECOVERY_SYSTEMD_RETIRE_FAILED: ${unit}: ${detail.trim()}`);
    }
    rmSync(unitPath, { force: true });
    const reload = runProcess('systemctl', ['--user', 'daemon-reload'], {
      env,
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
    });
    if (!reload.ok) throw new Error(`RECOVERY_SYSTEMD_DAEMON_RELOAD_FAILED: ${reload.stderr || reload.stdout}`);
    return;
  }
  if (platform !== 'darwin' && !input.dependencies.handoff) {
    throw new Error(`RECOVERY_RELEASE_ACTIVATION_UNSUPPORTED_PLATFORM: ${platform}`);
  }
  const uid = (
    input.dependencies.uid ?? (() => (typeof process.getuid === 'function' ? process.getuid() : Number.NaN))
  )();
  if (!Number.isInteger(uid)) throw new Error('RECOVERY_LAUNCHD_UID_UNAVAILABLE');
  const runner = input.dependencies.launchctlRunner ?? defaultRecoveryLaunchctl;
  const target = `gui/${uid}/${label}`;
  const observed = runner(['print', target]);
  if (observed.ok) {
    const bootout = runner(['bootout', target]);
    if (!bootout.ok && !bootoutAlreadyGone(`${bootout.stderr}\n${bootout.stdout}`)) {
      throw new Error(`RECOVERY_SERVICE_RETIRE_FAILED: ${label}`);
    }
  }
  rmSync(join(recoveryRoot(input.controllerHome), 'launchd', `${label}.plist`), { force: true });
  rmSync(launchAgentPath(label), { force: true });
}

async function handoffRecoveryServices(input: {
  controllerHome: string;
  config: RecoveryConfig;
  expectedRelease: RecoveryReleaseDescriptor;
  profile: RecoveryInstallProfile;
  dependencies: RecoveryInstallerDependencies;
}): Promise<{
  services: Partial<Record<RecoveryRuntimeRole, RecoveryServiceHandoffResult>>;
  verification: RecoveryActivationVerification;
}> {
  const platform = input.dependencies.platform ?? process.platform;
  const selectedRoles = new Set(recoveryInstallProfileRoles(input.profile));
  for (const role of ['gateway', 'watchdog'] as const) {
    if (!selectedRoles.has(role))
      retireRecoveryRoleService({ controllerHome: input.controllerHome, role, dependencies: input.dependencies });
  }

  const services: Partial<Record<RecoveryRuntimeRole, RecoveryServiceHandoffResult>> = {};
  if (platform === 'linux' && !input.dependencies.handoff) {
    const env = input.dependencies.systemdEnv ?? process.env;
    const available = input.dependencies.systemdAvailable ?? systemdUserAvailable;
    if (selectedRoles.size > 0 && !available(env)) throw new Error('RECOVERY_SYSTEMD_USER_UNAVAILABLE');
    const installUnit = input.dependencies.installSystemdUnit ?? installSystemdUserUnit;
    for (const role of recoveryInstallProfileRoles(input.profile)) {
      const servicePath = installUnit({
        unitName: recoveryRoleLabel(role),
        unit: recoverySystemdUserUnitInput(
          input.controllerHome,
          role,
          env,
          recoveryReleaseProductVersion(input.expectedRelease),
        ),
        env,
        errorPrefix: 'RECOVERY_SYSTEMD_INSTALL_FAILED',
      });
      services[role] = {
        platform: 'systemd-user',
        serviceRegistered: true,
        pidReady: false,
        portReady: !recoveryRoleServesGateway(role),
        servicePath,
      };
    }
  } else {
    if (platform !== 'darwin' && !input.dependencies.handoff)
      throw new Error(`RECOVERY_RELEASE_ACTIVATION_UNSUPPORTED_PLATFORM: ${platform}`);
    const uid = (
      input.dependencies.uid ?? (() => (typeof process.getuid === 'function' ? process.getuid() : Number.NaN))
    )();
    if (!Number.isInteger(uid)) throw new Error('RECOVERY_LAUNCHD_UID_UNAVAILABLE');
    const domain = `gui/${uid}`;
    retireStaleRecoveryLaunchAgents(input.controllerHome, uid, input.dependencies.launchctlRunner);
    const installAgent = input.dependencies.installAgent ?? installLaunchAgent;
    const currentPid = input.dependencies.currentPid ?? defaultCurrentPid;
    const handoff = input.dependencies.handoff ?? safeLaunchdHandoff;
    const generatedRoot = join(recoveryRoot(input.controllerHome), 'launchd');
    const auditRoot = join(recoveryRoot(input.controllerHome), 'audit');
    mkdirSync(generatedRoot, { recursive: true, mode: 0o700 });
    mkdirSync(auditRoot, { recursive: true, mode: 0o700 });
    const productVersion = recoveryReleaseProductVersion(input.expectedRelease);
    for (const role of recoveryInstallProfileRoles(input.profile)) {
      const label = recoveryRoleLabel(role);
      const generatedPath = join(generatedRoot, `${label}.plist`);
      writeFileSync(
        generatedPath,
        recoveryPlist({
          label,
          executable: join(
            recoveryCurrentPath(input.controllerHome),
            role === 'daemon'
              ? 'forge-recovery'
              : role === 'gateway'
                ? 'forge-recovery-gateway'
                : 'forge-recovery-watchdog',
          ),
          command: role,
          controllerHome: resolve(input.controllerHome),
          logPath: join(auditRoot, `${role}.log`),
          productVersion,
        }),
        { mode: 0o600 },
      );
      const installedPath = installAgent(generatedPath, label).path;
      const launched = await handoff({
        label,
        plistPath: installedPath,
        domain,
        oldPid: currentPid(input.controllerHome, role),
        ...(recoveryRoleServesGateway(role) ? { port: input.config.gateway?.port } : {}),
        maxBootoutWaitMs: 20_000,
        maxBootstrapRetry: 3,
      });
      if (
        !launched.serviceRegistered ||
        !launched.pidWaitClean ||
        (recoveryRoleServesGateway(role) && !launched.portWaitClean)
      ) {
        throw new Error(
          role === 'daemon'
            ? 'RECOVERY_DAEMON_HANDOFF_FAILED'
            : role === 'gateway'
              ? 'RECOVERY_GATEWAY_HANDOFF_FAILED'
              : 'RECOVERY_WATCHDOG_HANDOFF_FAILED',
        );
      }
      services[role] = {
        platform: 'launchd',
        serviceRegistered: launched.serviceRegistered,
        pidReady: launched.pidWaitClean,
        portReady: recoveryRoleServesGateway(role) ? launched.portWaitClean : true,
        servicePath: installedPath,
        launchd: launched,
      };
    }
  }

  const verification = await (
    input.dependencies.verify ?? ((verifyInput) => verifyRecoveryReleaseActivation(verifyInput, input.dependencies))
  )({
    controllerHome: input.controllerHome,
    config: input.config,
    expectedRelease: input.expectedRelease,
    profile: input.profile,
  });
  if (!verification.ok) throw new Error(`RECOVERY_RELEASE_VERIFICATION_FAILED: ${verification.failures.join('; ')}`);
  for (const role of recoveryInstallProfileRoles(input.profile)) {
    const service = services[role];
    if (!service) continue;
    service.pid =
      role === 'daemon'
        ? verification.daemonPid
        : role === 'gateway'
          ? verification.gatewayPid
          : verification.watchdogPid;
    service.pidReady = Boolean(service.pid);
    if (recoveryRoleServesGateway(role)) service.portReady = verification.healthStatus === 200;
  }
  return { services, verification };
}

function sameRecoveryReleasePayload(left: RecoveryReleaseDescriptor, right: RecoveryReleaseDescriptor): boolean {
  return (
    left.releaseRevision === right.releaseRevision &&
    left.sourceCommit === right.sourceCommit &&
    left.cleanWorkspace === right.cleanWorkspace &&
    left.productVersion === right.productVersion &&
    RECOVERY_RELEASE_BINARIES.every((binary) => left.artifacts[binary].sha256 === right.artifacts[binary].sha256)
  );
}

export async function activateRecoveryRelease(
  input: {
    controllerHome: string;
    config?: RecoveryConfig;
    candidate: RecoveryReleaseDescriptor;
  },
  dependencies: RecoveryInstallerDependencies = {},
): Promise<RecoveryActivationResult> {
  const controllerHome = resolve(input.controllerHome);
  const config = input.config ?? loadRecoveryConfig(controllerHome);
  const profile = normalizeRecoveryInstallProfile(config.installProfile, 'self-healing');
  const lock = await acquireRecoveryReleaseLock(controllerHome);
  const current = readCurrentRecoveryRelease(controllerHome);
  try {
    if (current && sameRecoveryReleasePayload(current, input.candidate)) {
      const verification = await (
        dependencies.verify ?? ((verifyInput) => verifyRecoveryReleaseActivation(verifyInput, dependencies))
      )({
        controllerHome,
        config,
        expectedRelease: current,
        profile,
      });
      if (verification.ok) {
        return {
          release: current,
          previous: readPreviousRecoveryRelease(controllerHome),
          noOp: true,
          verification,
        };
      }
    }
    const previous = current ?? captureLegacyRecoveryRelease(controllerHome, dependencies);
    const migratedLegacy = previous?.legacy ? previous : undefined;
    const drainArmed = Boolean(current);
    try {
      // The shared operation lock already excludes every Recovery mutation.
      // Stop new transport admission during handoff; retained read streams are
      // connections, not effects, and cannot be a second quiescence authority.
      if (drainArmed) setRecoveryGatewayDraining(controllerHome, true);
      publishRecoveryRelease(controllerHome, input.candidate.releasePath, previous?.releasePath);
      publishRecoveryCompatibilityLinks(controllerHome);
      try {
        const activated = await handoffRecoveryServices({
          controllerHome,
          config,
          expectedRelease: input.candidate,
          profile,
          dependencies,
        });
        return {
          release: input.candidate,
          previous,
          migratedLegacy,
          handoff: activated.services,
          verification: activated.verification,
        };
      } catch (activationError) {
        if (!previous) throw activationError;
        publishRecoveryRelease(controllerHome, previous.releasePath, input.candidate.releasePath);
        publishRecoveryCompatibilityLinks(controllerHome);
        let rollbackResult: Awaited<ReturnType<typeof handoffRecoveryServices>>;
        try {
          rollbackResult = await handoffRecoveryServices({
            controllerHome,
            config,
            expectedRelease: previous,
            profile,
            dependencies,
          });
        } catch (rollbackError) {
          throw new Error(
            `RECOVERY_RELEASE_ACTIVATION_FAILED: ${activationError instanceof Error ? activationError.message : String(activationError)}; ` +
              `rollback to ${previous.releaseRevision} failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
          );
        }
        throw new Error(
          `RECOVERY_RELEASE_ACTIVATION_FAILED_ROLLED_BACK: ${activationError instanceof Error ? activationError.message : String(activationError)}; ` +
            `restored=${previous.releaseRevision}; recovery=${rollbackResult.verification.daemonPid ?? rollbackResult.verification.gatewayPid ?? 'unknown'}`,
        );
      }
    } finally {
      if (drainArmed) setRecoveryGatewayDraining(controllerHome, false);
    }
  } finally {
    lock.close();
  }
}

export interface RecoveryTunnelLaunchdContract {
  label: string;
  plistPath: string;
  plistInstalled: boolean;
  runAtLoad: boolean;
  keepAliveAlways: boolean;
  keepAliveOnFailure: boolean;
  restartSafe: boolean;
}

function inspectLaunchdRestartContract(
  service: { platform: 'launchd'; label: string; plistPath?: string },
  allowConditionalKeepAlive: boolean,
): RecoveryTunnelLaunchdContract {
  const plistPath = service.plistPath ?? launchAgentPath(service.label);
  let source = '';
  if (existsSync(plistPath)) {
    try {
      source = readFileSync(plistPath, 'utf8');
    } catch {
      source = '';
    }
  }
  const runAtLoad = /<key>\s*RunAtLoad\s*<\/key>\s*<true\s*\/>/s.test(source);
  const keepAliveAlways = /<key>\s*KeepAlive\s*<\/key>\s*<true\s*\/>/s.test(source);
  const keepAliveOnFailure =
    /<key>\s*KeepAlive\s*<\/key>\s*<dict>[\s\S]*?<key>\s*SuccessfulExit\s*<\/key>\s*<false\s*\/>[\s\S]*?<\/dict>/s.test(
      source,
    );
  return {
    label: service.label,
    plistPath,
    plistInstalled: source.length > 0,
    runAtLoad,
    keepAliveAlways,
    keepAliveOnFailure,
    restartSafe: runAtLoad && (keepAliveAlways || (allowConditionalKeepAlive && keepAliveOnFailure)),
  };
}

export function inspectRecoveryTunnelLaunchdContract(
  service: LaunchdPublicTunnelServiceConfig,
): RecoveryTunnelLaunchdContract {
  return inspectLaunchdRestartContract(service, false);
}

export function inspectPrimaryConnectorLaunchdContract(
  service: LaunchdPrimaryConnectorServiceConfig,
): RecoveryTunnelLaunchdContract {
  return inspectLaunchdRestartContract(service, true);
}

export function inspectPrimaryPublicTunnelLaunchdContract(
  service: LaunchdPublicTunnelServiceConfig,
): RecoveryTunnelLaunchdContract {
  return inspectLaunchdRestartContract(service, true);
}

function pathInside(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !rel.startsWith('\\'));
}

function assertDurablePrimaryRuntimeSourceRoot(
  controllerHome: string,
  sourceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const root = resolve(sourceRoot);
  const normalizedSegments = root.replace(/\\/g, '/').split('/').filter(Boolean);
  const explicitWorktreeHome = env.FORGE_WORKTREE_HOME?.trim();
  const underExplicitWorktreeHome = explicitWorktreeHome ? pathInside(explicitWorktreeHome, root) : false;
  if (normalizedSegments.includes('managed-worktrees') || underExplicitWorktreeHome) {
    throw new Error(`RECOVERY_PRIMARY_RUNTIME_SOURCE_ROOT_DURABLE_REQUIRED: ${root}`);
  }
  if (pathInside(resolve(controllerHome, 'managed-worktrees'), root)) {
    throw new Error(`RECOVERY_PRIMARY_RUNTIME_SOURCE_ROOT_DURABLE_REQUIRED: ${root}`);
  }
}

export async function installStandaloneRecovery(
  input: {
    controllerHome: string;
    repoRoot: string;
    primaryRuntimeSourceRepositoryId?: string;
    sourceRoot?: string;
    port?: number;
    publicMcpUrl?: string;
    recoveryPublicUrl?: string;
    recoveryTunnelService?: RecoveryTunnelServiceConfig;
    primaryPublicTunnelService?: PublicTunnelServiceConfig;
    primaryRuntimeService?: PrimaryRuntimeServiceConfig;
    primaryConnectorService?: PrimaryConnectorServiceConfig;
    profile?: RecoveryInstallProfile;
    /** @deprecated Compatibility alias for profile=manual without config/service activation. */
    stageOnly?: boolean;
  },
  dependencies: RecoveryInstallerDependencies = {},
): Promise<RecoveryInstallResult> {
  const controllerHome = resolve(input.controllerHome);
  const profile = input.stageOnly ? 'manual' : normalizeRecoveryInstallProfile(input.profile, 'self-healing');
  const sourceRoot = resolve(input.sourceRoot ?? input.repoRoot);
  const primaryRuntimeSourceRoot = resolve(input.repoRoot);
  const primaryRuntimeSourceRepositoryId = input.primaryRuntimeSourceRepositoryId?.trim();
  if (!input.stageOnly) {
    assertDurablePrimaryRuntimeSourceRoot(controllerHome, primaryRuntimeSourceRoot);
    if (!primaryRuntimeSourceRepositoryId) throw new Error('RECOVERY_PRIMARY_RUNTIME_SOURCE_REPOSITORY_ID_REQUIRED');
  }
  if (input.recoveryTunnelService?.platform === 'launchd') {
    const tunnelContract = inspectRecoveryTunnelLaunchdContract(input.recoveryTunnelService);
    if (!tunnelContract.plistInstalled) {
      throw new Error(`RECOVERY_TUNNEL_LAUNCHD_PLIST_MISSING: ${tunnelContract.plistPath}`);
    }
    if (!tunnelContract.restartSafe) {
      throw new Error('RECOVERY_TUNNEL_LAUNCHD_RESTART_CONTRACT_REQUIRED: RunAtLoad=true and KeepAlive=true');
    }
  }
  if (input.primaryPublicTunnelService?.platform === 'launchd') {
    const tunnelContract = inspectPrimaryPublicTunnelLaunchdContract(input.primaryPublicTunnelService);
    if (!tunnelContract.plistInstalled) {
      throw new Error(`RECOVERY_PRIMARY_TUNNEL_LAUNCHD_PLIST_MISSING: ${tunnelContract.plistPath}`);
    }
    if (!tunnelContract.restartSafe) {
      throw new Error(
        'RECOVERY_PRIMARY_TUNNEL_LAUNCHD_RESTART_CONTRACT_REQUIRED: RunAtLoad=true and KeepAlive=true or KeepAlive.SuccessfulExit=false',
      );
    }
  }
  if (input.primaryConnectorService?.platform === 'launchd') {
    const connectorContract = inspectPrimaryConnectorLaunchdContract(input.primaryConnectorService);
    if (!connectorContract.plistInstalled) {
      throw new Error(`RECOVERY_PRIMARY_CONNECTOR_LAUNCHD_PLIST_MISSING: ${connectorContract.plistPath}`);
    }
    if (!connectorContract.restartSafe) {
      throw new Error(
        'RECOVERY_PRIMARY_CONNECTOR_LAUNCHD_RESTART_CONTRACT_REQUIRED: RunAtLoad=true and KeepAlive=true or KeepAlive.SuccessfulExit=false',
      );
    }
  }
  const staged = stageRecoveryRelease({ controllerHome, sourceRoot }, dependencies);
  if (input.stageOnly) {
    return { controllerHome, profile: 'manual', staged, config: loadRecoveryConfig(controllerHome) };
  }
  const config = initializeStandaloneRecovery(controllerHome, input.port ?? 8787, {
    installProfile: profile,
    ...(input.publicMcpUrl ? { publicMcpUrl: input.publicMcpUrl } : {}),
    ...(input.recoveryPublicUrl ? { recoveryPublicUrl: input.recoveryPublicUrl } : {}),
    ...(input.recoveryTunnelService ? { recoveryTunnelService: input.recoveryTunnelService } : {}),
    ...(input.primaryPublicTunnelService ? { primaryPublicTunnelService: input.primaryPublicTunnelService } : {}),
    ...(input.primaryRuntimeService ? { primaryRuntimeService: input.primaryRuntimeService } : {}),
    primaryRuntimeSourceRoot,
    ...(primaryRuntimeSourceRepositoryId ? { primaryRuntimeSourceRepositoryId } : {}),
    ...(input.primaryConnectorService ? { primaryConnectorService: input.primaryConnectorService } : {}),
  });
  const activated = await activateRecoveryRelease({ controllerHome, config, candidate: staged.release }, dependencies);
  return { controllerHome, profile, staged, activated, config };
}

export function recoveryReleaseAuthoritySnapshot(controllerHome: string): {
  current?: RecoveryReleaseDescriptor;
  previous?: RecoveryReleaseDescriptor;
  currentPath: string;
  previousPath: string;
  daemonLaunchAgent: string;
  gatewayLaunchAgent: string;
  watchdogLaunchAgent: string;
} {
  return {
    current: readCurrentRecoveryRelease(controllerHome),
    previous: readPreviousRecoveryRelease(controllerHome),
    currentPath: recoveryCurrentPath(controllerHome),
    previousPath: recoveryPreviousPath(controllerHome),
    daemonLaunchAgent: launchAgentPath(RECOVERY_DAEMON_LABEL),
    gatewayLaunchAgent: launchAgentPath(RECOVERY_GATEWAY_LABEL),
    watchdogLaunchAgent: launchAgentPath(RECOVERY_WATCHDOG_LABEL),
  };
}
