/**
 * Primary Runtime and Connector OS service-owner discovery, start/stop, and local health helpers.
 *
 * Extracted from standalone-recovery/core.ts so launchd/systemd-user owner resolution
 * and service contract checks live in one focused unit.
 */
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { systemdUserUnitName, systemdUserUnitPath } from '../platform/systemd-user';
import { packageConnectorAuthMode, packageConnectorServicePaths } from '../root/package-connector-service';
import { renderPackageRuntimeSystemdUserService } from '../root/package-runtime-service';
import { forgeRuntimeServicePaths, inspectForgeRuntimeLaunchAgentContract } from '../root/service';
import { createRecoveryHttpTransport } from './http-transport';
import {
  ensureLaunchdServiceStarted,
  waitForLaunchdServiceUnloaded,
  type LaunchdService,
  type LaunchdStartOptions,
} from './launchd-port-control';
import { probeExternalMcp, type probeOpenAiApiReachability } from './probe-observation';
import {
  defaultPrimaryRuntimeServiceConfig,
  type CommandRunner,
  type PrimaryRuntimeServiceConfig,
  type RecoveryConfig,
  type VerifyResult,
} from './recovery-shared';

export function configuredPrimaryRuntimeService(
  config: RecoveryConfig,
  platform: NodeJS.Platform = process.platform,
): PrimaryRuntimeServiceConfig {
  return config.primaryRuntimeService ?? defaultPrimaryRuntimeServiceConfig(platform);
}

export interface PrimaryRuntimeServiceOwner {
  platform: 'launchd' | 'systemd-user';
  target: string;
  uid: number;
  launchd?: LaunchdService;
  unitName?: string;
  unitPath?: string;
}

export function primaryRuntimeServiceOwner(
  config: RecoveryConfig,
  platform: NodeJS.Platform,
  uid: number | undefined,
): PrimaryRuntimeServiceOwner | undefined {
  if (uid === undefined) return undefined;
  const configured = configuredPrimaryRuntimeService(config, platform);
  const paths = forgeRuntimeServicePaths(config.controllerHome);
  if (platform === 'darwin' && configured.platform === 'launchd') {
    if (!existsSync(paths.installedPlistPath)) return undefined;
    const domain = `gui/${uid}`;
    const launchd: LaunchdService = {
      uid,
      domain,
      target: `${domain}/${paths.label}`,
      label: paths.label,
      plistPath: paths.installedPlistPath,
    };
    return { platform: 'launchd', target: launchd.target, uid, launchd };
  }
  if (platform === 'linux' && configured.platform === 'systemd-user') {
    const unitName = systemdUserUnitName(paths.label);
    const unitPath = systemdUserUnitPath(unitName);
    if (!existsSync(unitPath)) return undefined;
    return { platform: 'systemd-user', target: unitName, uid, unitName, unitPath };
  }
  return undefined;
}

export async function ensurePrimaryRuntimeServiceStarted(
  owner: PrimaryRuntimeServiceOwner,
  runCommand: CommandRunner,
  mode: 'start' | 'restart' = 'start',
): Promise<{ ok: boolean; detail: string }> {
  if (owner.platform === 'launchd') return ensureLaunchdServiceStarted(owner.launchd!, runCommand);
  const action = mode === 'restart' ? 'restart' : 'start';
  const result = await runCommand('systemctl', ['--user', action, owner.unitName!], 15_000);
  return result.ok
    ? { ok: true, detail: owner.target }
    : { ok: false, detail: `systemd-user ${action} failed: ${result.stderr || result.stdout || result.status}` };
}

export async function stopPrimaryRuntimeServiceOwner(
  owner: PrimaryRuntimeServiceOwner,
  runCommand: CommandRunner,
): Promise<{ ok: boolean; detail: string }> {
  if (owner.platform === 'launchd') {
    const stopped = await runCommand('launchctl', ['bootout', owner.launchd!.target], 15_000);
    const stoppedCleanly =
      stopped.ok ||
      /not found|no such process|could not find service|service is not loaded/i.test(
        `${stopped.stderr}\n${stopped.stdout}`,
      );
    return stoppedCleanly
      ? { ok: true, detail: owner.target }
      : { ok: false, detail: `primary Runtime bootout failed: ${stopped.stderr || stopped.stdout || stopped.status}` };
  }
  const stopArgs = ['--user', 'stop', owner.unitName!];
  let stopped = await runCommand('systemctl', stopArgs, 15_000);
  // A concurrent systemd transaction may cancel the stop job while the unit
  // actually reaches inactive. Trust only exact service state; if it is still
  // active, retry this idempotent stop once under Recovery's mutation lock.
  // The caller independently verifies service/PID/TCP quiescence afterward.
  if (!stopped.ok && `${stopped.stderr}\n${stopped.stdout}`.includes(`Job for ${owner.unitName!} canceled`)) {
    const observed = await runCommand(
      'systemctl',
      ['--user', 'show', '--property', 'ActiveState', '--value', owner.unitName!],
      5_000,
    );
    if (observed.ok && /^(inactive|failed)$/.test(observed.stdout.trim())) return { ok: true, detail: owner.target };
    stopped = await runCommand('systemctl', stopArgs, 15_000);
  }
  return stopped.ok
    ? { ok: true, detail: owner.target }
    : {
        ok: false,
        detail: `primary Runtime systemd-user stop failed: ${stopped.stderr || stopped.stdout || stopped.status}`,
      };
}

export async function waitForPrimaryRuntimeServiceStopped(input: {
  owner: PrimaryRuntimeServiceOwner;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
}): Promise<boolean> {
  if (input.owner.platform === 'launchd') {
    return waitForLaunchdServiceUnloaded({
      service: input.owner.launchd!,
      timeoutMs: input.timeoutMs,
      now: input.now,
      wait: input.wait,
      runCommand: input.runCommand,
    });
  }
  const observe = async () => {
    const result = await input.runCommand(
      'systemctl',
      ['--user', 'show', '--property', 'ActiveState', '--value', input.owner.unitName!],
      5_000,
    );
    if (!result.ok) return false;
    return /^(inactive|failed)$/.test(result.stdout.trim());
  };
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    if (await observe()) return true;
    await input.wait(250);
  }
  return observe();
}

export function primaryRuntimeServiceContractMatches(
  config: RecoveryConfig,
  owner: PrimaryRuntimeServiceOwner,
): boolean {
  if (owner.platform === 'launchd') {
    return inspectForgeRuntimeLaunchAgentContract({
      controllerHome: config.controllerHome,
      inspectUserLaunchAgent: true,
    }).matches;
  }
  try {
    const unit = readFileSync(owner.unitPath!, 'utf8');
    return unit === renderPackageRuntimeSystemdUserService(config.controllerHome);
  } catch {
    return false;
  }
}

export interface PrimaryConnectorRecoveryDependencies {
  /** Explicit operator recovery; watchdog calls leave a healthy Connector alone. */
  forceHealthyRestart?: boolean;
  /** Durable caller identity propagated into the Recovery mutation lock and audit trail. */
  requestId?: string;
  platform?: NodeJS.Platform;
  currentUid?: () => Promise<number | undefined>;
  runCommand?: CommandRunner;
  verifyLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
  reconnect?: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string; verify: VerifyResult }>;
  probeConnectorLocal?: (
    config: RecoveryConfig,
  ) => Promise<{ ok: boolean; detail: string; status?: number } | undefined>;
  probeConnectorOwnership?: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string }>;
  repairConnectorBinding?: (
    config: RecoveryConfig,
  ) => Promise<{ ok: boolean; attempted: boolean; noOp?: boolean; detail: string }>;
  probeOpenAiReachability?: (config: RecoveryConfig) => ReturnType<typeof probeOpenAiApiReachability>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PrimaryConnectorServiceOwner {
  platform: 'launchd' | 'systemd-user';
  label: string;
  target: string;
  uid: number;
  launchd?: LaunchdService;
  unitName?: string;
  unitPath?: string;
}

export function primaryConnectorServiceOwner(
  config: RecoveryConfig,
  platform: NodeJS.Platform,
  uid: number | undefined,
): PrimaryConnectorServiceOwner | undefined {
  const configured = config.primaryConnectorService;
  if (!configured || uid === undefined) return undefined;
  const paths = packageConnectorServicePaths(config.controllerHome);
  if (configured.platform === 'launchd') {
    if (platform !== 'darwin' || !configured.label.trim()) return undefined;
    const label = configured.label.trim();
    const plistPath = resolve(configured.plistPath ?? join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`));
    if (!existsSync(plistPath)) return undefined;
    const domain = `gui/${uid}`;
    const launchd = { uid, domain, target: `${domain}/${label}`, label, plistPath };
    return { platform: 'launchd', label, target: launchd.target, uid, launchd };
  }
  if (platform !== 'linux') return undefined;
  if (configured.label?.trim() && configured.label.trim() !== paths.label) return undefined;
  const unitName = systemdUserUnitName(paths.label);
  return {
    platform: 'systemd-user',
    label: paths.label,
    target: `systemd-user:${unitName}`,
    uid,
    unitName,
    unitPath: systemdUserUnitPath(paths.label),
  };
}

export async function ensurePrimaryConnectorServiceStarted(
  owner: PrimaryConnectorServiceOwner,
  runCommand: CommandRunner,
  options: LaunchdStartOptions = {},
): Promise<{ ok: boolean; detail: string }> {
  if (owner.platform === 'launchd') return ensureLaunchdServiceStarted(owner.launchd!, runCommand, options);
  const restarted = await runCommand('systemctl', ['--user', 'restart', owner.unitName!], 15_000);
  return restarted.ok
    ? { ok: true, detail: owner.target }
    : { ok: false, detail: `systemd-user restart failed: ${restarted.stderr || resultError(restarted)}` };
}

function resultError(result: { stdout: string; status: number | null }): string {
  return result.stdout || String(result.status);
}

export async function probePrimaryConnectorLocal(
  config: RecoveryConfig,
  transport = createRecoveryHttpTransport(config.controllerHome),
): Promise<{ ok: boolean; detail: string; status?: number } | undefined> {
  const localMcpUrl = config.primaryConnectorService?.localMcpUrl?.trim();
  if (!localMcpUrl) return undefined;
  return probeExternalMcp(transport, localMcpUrl, {
    acceptOAuthChallenge: packageConnectorAuthMode(config.controllerHome) === 'oauth',
  });
}
