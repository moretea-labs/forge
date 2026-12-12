/**
 * macOS launchd service reconciliation and verified primary-runtime port cleanup.
 *
 * Extracted from standalone-recovery/core.ts so OS service registration, kickstart
 * reconciliation, and listener-identity-verified port release live in one focused unit.
 */
import { existsSync } from 'fs';
import { resolve } from 'path';
import {
  activeRuntimeEntrypoint,
  activeRuntimeLaunchSpec,
  forgeRuntimeServicePaths,
  readForgeRuntimeServiceConfig,
  verifiedRuntimePortFromLaunchdContract,
} from '../root/service';
import { command, type CommandResult, type CommandRunner, type RecoveryConfig } from './recovery-shared';

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export interface LaunchdService {
  uid: number;
  domain: string;
  target: string;
  label: string;
  plistPath: string;
}

export async function currentUid(): Promise<number | undefined> {
  if (typeof process.getuid === 'function') return process.getuid();
  const result = await command('id', ['-u'], 2_000);
  const value = Number(result.stdout.trim());
  return result.ok && Number.isInteger(value) ? value : undefined;
}

export interface LaunchdPrintState {
  status: 'running' | 'stopped' | 'transitioning' | 'absent' | 'loaded_unknown' | 'unknown';
  stateText?: string;
  pid?: number;
}

export function parseLaunchdPrintState(printed: CommandResult): LaunchdPrintState {
  if (!printed.ok) {
    return launchdServiceIsAbsent(printed) ? { status: 'absent' } : { status: 'unknown' };
  }
  const pidMatch = printed.stdout.match(/\bpid\s*=\s*(\d+)/i);
  const pid = pidMatch ? Number(pidMatch[1]) : undefined;
  const stateMatch = printed.stdout.match(/\bstate\s*=\s*([^\n\r]+)/i);
  const stateText = stateMatch?.[1]?.trim().toLowerCase();
  if (stateText) {
    if (stateText === 'running') return { status: 'running', stateText, pid };
    if (stateText === 'not running' || stateText === 'stopped' || stateText === 'exited') {
      return { status: 'stopped', stateText, pid };
    }
    if (/shutting down|terminating|draining|spawn scheduled|starting/.test(stateText)) {
      return { status: 'transitioning', stateText, pid };
    }
  }
  if (pid && Number.isInteger(pid)) return { status: 'running', pid };
  return { status: 'loaded_unknown' };
}

export async function reconcileLaunchdAfterKickstart(input: {
  service: LaunchdService;
  runCommand: CommandRunner;
  previousPid?: number;
  timedOut: boolean;
  alreadyInProgress: boolean;
  kickstartTimeoutMs: number;
  reconcileTimeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
}): Promise<{ ok: boolean; detail: string; repairRegistration?: boolean }> {
  const { service, runCommand, previousPid, timedOut, alreadyInProgress } = input;
  const deadline = input.now() + input.reconcileTimeoutMs;
  let lastPrint = parseLaunchdPrintState(await runCommand('launchctl', ['print', service.target], 5_000));

  while (true) {
    if (lastPrint.status === 'absent') {
      return { ok: false, detail: `launchd service ${service.target} is not loaded`, repairRegistration: true };
    }
    if (lastPrint.status === 'loaded_unknown' && alreadyInProgress && !timedOut) {
      return { ok: true, detail: service.target };
    }
    if (lastPrint.status === 'running') {
      if (previousPid === undefined || (lastPrint.pid !== undefined && lastPrint.pid !== previousPid)) {
        return { ok: true, detail: service.target };
      }
    }
    if (lastPrint.status === 'stopped') {
      const restarted = await runCommand('launchctl', ['kickstart', service.target], input.kickstartTimeoutMs);
      const restartDetail = `${restarted.stderr}\n${restarted.stdout}`.trim();
      if (restarted.ok) return { ok: true, detail: service.target };
      const after = parseLaunchdPrintState(await runCommand('launchctl', ['print', service.target], 5_000));
      if (after.status === 'running' && (previousPid === undefined || after.pid !== previousPid)) {
        return { ok: true, detail: service.target };
      }
      return {
        ok: false,
        detail:
          `launchd kickstart ${timedOut ? 'timed out' : 'returned in-progress'} while ${service.target} drained to stopped; follow-up kickstart failed: ` +
          (restartDetail || String(restarted.status ?? 'timeout')),
      };
    }
    if (input.now() >= deadline) {
      const stateLabel = lastPrint.stateText ?? lastPrint.status;
      return {
        ok: false,
        detail: `launchd kickstart ${timedOut ? `timed out after ${input.kickstartTimeoutMs}ms` : 'remained in progress'} while ${service.target} was ${stateLabel}`,
      };
    }
    await input.wait(500);
    lastPrint = parseLaunchdPrintState(await runCommand('launchctl', ['print', service.target], 5_000));
  }
}

export interface LaunchdStartOptions {
  kickstartTimeoutMs?: number;
  reconcileTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export async function ensureLaunchdServiceStarted(
  service: LaunchdService,
  runCommand: CommandRunner = command,
  options: LaunchdStartOptions = {},
): Promise<{ ok: boolean; detail: string }> {
  const proveRegistered = async (): Promise<CommandResult> => runCommand('launchctl', ['print', service.target], 5_000);

  const registerExactService = async (
    context: 'initial' | 'kickstart-repair',
  ): Promise<{ ok: boolean; detail: string }> => {
    if (!existsSync(service.plistPath)) return { ok: false, detail: `launchd plist is missing: ${service.plistPath}` };
    const bootstrapped = await runCommand('launchctl', ['bootstrap', service.domain, service.plistPath], 15_000);
    const bootstrapDetail = `${bootstrapped.stderr}\n${bootstrapped.stdout}`;
    const toleratedBootstrapFailure =
      !bootstrapped.ok && /already|in progress|Input\/output error/i.test(bootstrapDetail);
    if (!bootstrapped.ok && !toleratedBootstrapFailure) {
      return {
        ok: false,
        detail: `launchd bootstrap failed: ${bootstrapped.stderr || bootstrapped.stdout || bootstrapped.status}`,
      };
    }

    let loaded = await proveRegistered();
    if (!loaded.ok && toleratedBootstrapFailure) {
      // macOS occasionally returns bootstrap EIO without retaining the user job.
      // The legacy load path is bounded to this exact plist, and acceptance still
      // requires launchctl print of the exact gui/<uid>/<label> target.
      const loadedLegacy = await runCommand('launchctl', ['load', service.plistPath], 15_000);
      const legacyDetail = `${loadedLegacy.stderr}\n${loadedLegacy.stdout}`;
      if (!loadedLegacy.ok && !/already|in progress|service is already loaded/i.test(legacyDetail)) {
        return {
          ok: false,
          detail:
            `launchd ${context} bootstrap did not retain service and legacy load failed: ` +
            (loadedLegacy.stderr || loadedLegacy.stdout || loadedLegacy.status),
        };
      }
      loaded = await proveRegistered();
    }
    if (!loaded.ok) {
      return {
        ok: false,
        detail: `launchd ${context} registration did not load exact service: ${loaded.stderr || loaded.stdout || loaded.status}`,
      };
    }
    await runCommand('launchctl', ['enable', service.target], 5_000);
    return { ok: true, detail: service.target };
  };

  const kickstartTimeoutMs = options.kickstartTimeoutMs ?? 45_000;
  const reconcileTimeoutMs = options.reconcileTimeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;

  const printed = await proveRegistered();
  if (!printed.ok) {
    const registered = await registerExactService('initial');
    if (!registered.ok) return registered;
  }
  const previousPid = printed.ok ? parseLaunchdPrintState(printed).pid : undefined;

  const kickstart = async (): Promise<CommandResult> =>
    runCommand('launchctl', ['kickstart', '-k', service.target], kickstartTimeoutMs);
  let started = await kickstart();
  let kickstartDetail = started.stderr + '\n' + started.stdout;
  let serviceNotFound = /could not find service|service could not be found/i.test(kickstartDetail);
  let alreadyInProgress = !serviceNotFound && (started.status === 37 || /already|in progress/i.test(kickstartDetail));

  if (!started.ok && serviceNotFound) {
    let registered = await proveRegistered();
    if (registered.ok) {
      // Preserve the established benign lookup-race semantics: a missing-service
      // kickstart is acceptable only while the exact gui/<uid>/<label> target is
      // still registered.
      return { ok: true, detail: service.target };
    }

    // A bounded restart can race with launchd dropping the just-bootstrapped
    // user job. Re-register only the exact verified plist/label, then retry
    // kickstart once. This keeps the identity fence strict while recovering
    // the observed macOS launchd registration loss.
    const repaired = await registerExactService('kickstart-repair');
    if (!repaired.ok) {
      return {
        ok: false,
        detail:
          'launchd kickstart failed: ' +
          (started.stderr || started.stdout || started.status) +
          '; exact service registration re-probe failed; bounded repair failed: ' +
          repaired.detail,
      };
    }
    registered = await proveRegistered();
    if (!registered.ok) {
      return {
        ok: false,
        detail:
          'launchd kickstart failed: ' +
          (started.stderr || started.stdout || started.status) +
          '; exact service registration re-probe failed after repair: ' +
          (registered.stderr || registered.stdout || registered.status),
      };
    }

    started = await kickstart();
    kickstartDetail = started.stderr + '\n' + started.stdout;
    serviceNotFound = /could not find service|service could not be found/i.test(kickstartDetail);
    alreadyInProgress = !serviceNotFound && (started.status === 37 || /already|in progress/i.test(kickstartDetail));
    if (!started.ok && serviceNotFound) {
      const registeredAfterRetry = await proveRegistered();
      if (registeredAfterRetry.ok) return { ok: true, detail: service.target };
      return {
        ok: false,
        detail:
          'launchd kickstart retry failed: ' +
          (started.stderr || started.stdout || started.status) +
          '; exact service registration re-probe failed: ' +
          (registeredAfterRetry.stderr || registeredAfterRetry.stdout || registeredAfterRetry.status),
      };
    }
  }

  const timedOut = !started.ok && !serviceNotFound && (started.status === null || /timed out/i.test(kickstartDetail));
  if ((!started.ok && timedOut) || alreadyInProgress) {
    const reconciled = await reconcileLaunchdAfterKickstart({
      service,
      runCommand,
      previousPid,
      timedOut,
      alreadyInProgress,
      kickstartTimeoutMs,
      reconcileTimeoutMs,
      now,
      wait,
    });
    if (reconciled.ok) return { ok: true, detail: reconciled.detail };
    return { ok: false, detail: reconciled.detail };
  }
  if (!started.ok) {
    return { ok: false, detail: 'launchd kickstart failed: ' + (started.stderr || started.stdout || started.status) };
  }
  return { ok: true, detail: service.target };
}

export function launchdServiceIsAbsent(result: { ok: boolean; stdout: string; stderr: string }): boolean {
  if (result.ok) return false;
  return /no such process|could not be found|could not find service|service(?: is)? not loaded|service not found/i.test(
    result.stderr + ' ' + result.stdout,
  );
}

export async function waitForLaunchdServiceUnloaded(input: {
  service: LaunchdService;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    const printed = await input.runCommand('launchctl', ['print', input.service.target], 5_000);
    if (launchdServiceIsAbsent(printed)) return true;
    await input.wait(250);
  }
  const printed = await input.runCommand('launchctl', ['print', input.service.target], 5_000);
  return launchdServiceIsAbsent(printed);
}

export interface PrimaryRuntimePortObservation {
  port: number;
  pids: number[];
  uncertain?: string;
}

export interface PrimaryRuntimePortCleanupResult {
  released: boolean;
  cleaned: boolean;
  detail: string;
  pid?: number;
  signal?: 'SIGTERM' | 'SIGKILL';
}

export async function observePrimaryRuntimePort(
  config: RecoveryConfig,
  runCommand: CommandRunner,
): Promise<PrimaryRuntimePortObservation> {
  const paths = forgeRuntimeServicePaths(config.controllerHome);
  let port: number;
  try {
    port = readForgeRuntimeServiceConfig(paths.configPath).port;
  } catch {
    const provenPort = verifiedRuntimePortFromLaunchdContract(config.controllerHome);
    if (!provenPort)
      return {
        port: -1,
        pids: [],
        uncertain: 'primary Runtime service port could not be read from config or exact launchd contract',
      };
    port = provenPort;
  }
  const result = await runCommand('lsof', ['-nP', '-Fp', `-iTCP:${port}`, '-sTCP:LISTEN'], 3_000);
  if (result.status === 1 && result.stderr.trim().length === 0) return { port, pids: [] };
  if (!result.ok) {
    return {
      port,
      pids: [],
      uncertain: `primary Runtime listener observation failed: ${result.stderr || result.stdout || result.status}`,
    };
  }
  const pids = [
    ...new Set(
      result.stdout
        .split(/\r?\n/)
        .map((line) => /^p(\d+)$/.exec(line.trim())?.[1])
        .filter((value): value is string => Boolean(value))
        .map(Number)
        .filter((value) => Number.isInteger(value) && value > 0),
    ),
  ];
  if (result.stdout.trim().length > 0 && pids.length === 0) {
    return { port, pids: [], uncertain: 'primary Runtime listener identity was not machine-readable' };
  }
  return { port, pids };
}

export async function waitForPrimaryRuntimePortReleased(input: {
  config: RecoveryConfig;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    const observation = await observePrimaryRuntimePort(input.config, input.runCommand);
    if (!observation.uncertain && observation.pids.length === 0) return true;
    await input.wait(250);
  }
  const observation = await observePrimaryRuntimePort(input.config, input.runCommand);
  return !observation.uncertain && observation.pids.length === 0;
}

export function commandLineHasArgument(commandLine: string, flag: string, value: string): boolean {
  const candidates = [`${flag} ${value}`, `${flag} "${value}"`, `${flag} '${value}'`];
  return candidates.some((candidate) => {
    const index = commandLine.indexOf(candidate);
    if (index < 0) return false;
    const before = index === 0 ? '' : commandLine[index - 1];
    const afterIndex = index + candidate.length;
    const after = afterIndex >= commandLine.length ? '' : commandLine[afterIndex];
    return (!before || /\s/.test(before)) && (!after || /\s/.test(after));
  });
}

export async function verifyPrimaryRuntimeListenerIdentity(input: {
  config: RecoveryConfig;
  pid: number;
  uid: number;
  port: number;
  runCommand: CommandRunner;
}): Promise<{ ok: boolean; detail: string }> {
  const paths = forgeRuntimeServicePaths(input.config.controllerHome);
  const physicalEntrypoint = activeRuntimeEntrypoint(input.config.controllerHome);
  const launchSpec = activeRuntimeLaunchSpec(input.config.controllerHome);
  if (!physicalEntrypoint || !launchSpec)
    return { ok: false, detail: 'active Runtime release identity is unavailable' };
  const manifestIndex = launchSpec.args.indexOf('--release-manifest');
  const manifestPath = manifestIndex >= 0 ? launchSpec.args[manifestIndex + 1] : undefined;
  if (!manifestPath) return { ok: false, detail: 'active Runtime release manifest identity is unavailable' };

  const result = await input.runCommand('ps', ['-ww', '-p', String(input.pid), '-o', 'uid=', '-o', 'command='], 3_000);
  if (!result.ok)
    return {
      ok: false,
      detail: `listener process identity could not be read: ${result.stderr || result.stdout || result.status}`,
    };
  const line = result.stdout.trim().split(/\r?\n/).find(Boolean) ?? '';
  const match = /^\s*(\d+)\s+(.+)$/.exec(line);
  if (!match) return { ok: false, detail: 'listener process identity was not machine-readable' };
  const observedUid = Number(match[1]);
  const commandLine = match[2]!.trim();
  if (observedUid !== input.uid)
    return { ok: false, detail: `listener uid ${observedUid} does not match Recovery uid ${input.uid}` };
  const executableMatches = [resolve(paths.activeEntrypointPath), resolve(physicalEntrypoint)].some(
    (candidate) => commandLine === candidate || commandLine.startsWith(`${candidate} `),
  );
  if (!executableMatches)
    return { ok: false, detail: 'listener executable is not the active Forge Runtime entrypoint' };
  if (!commandLineHasArgument(commandLine, '--controller-home', resolve(input.config.controllerHome))) {
    return { ok: false, detail: 'listener controller-home identity does not match' };
  }
  if (!commandLineHasArgument(commandLine, '--port', String(input.port))) {
    return { ok: false, detail: 'listener port identity does not match' };
  }
  if (!commandLineHasArgument(commandLine, '--release-manifest', resolve(manifestPath))) {
    return { ok: false, detail: 'listener release-manifest identity does not match' };
  }
  return { ok: true, detail: 'listener matches the current Forge Runtime release and controller identity' };
}

export async function cleanupVerifiedStalePrimaryRuntimeListener(input: {
  config: RecoveryConfig;
  uid: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
}): Promise<PrimaryRuntimePortCleanupResult> {
  const initial = await observePrimaryRuntimePort(input.config, input.runCommand);
  if (initial.uncertain) return { released: false, cleaned: false, detail: initial.uncertain };
  if (initial.pids.length === 0)
    return { released: true, cleaned: false, detail: 'primary Runtime port is already released' };
  if (initial.pids.length !== 1)
    return {
      released: false,
      cleaned: false,
      detail: `primary Runtime port has ${initial.pids.length} listeners; cleanup requires exactly one`,
    };
  const pid = initial.pids[0]!;
  const identity = await verifyPrimaryRuntimeListenerIdentity({
    config: input.config,
    pid,
    uid: input.uid,
    port: initial.port,
    runCommand: input.runCommand,
  });
  if (!identity.ok) return { released: false, cleaned: false, detail: identity.detail, pid };

  const term = await input.runCommand('kill', ['-TERM', String(pid)], 3_000);
  const releasedAfterTerm = await waitForPrimaryRuntimePortReleased({ ...input, timeoutMs: 5_000 });
  if (releasedAfterTerm)
    return {
      released: true,
      cleaned: true,
      detail: 'verified stale Forge Runtime listener released after SIGTERM',
      pid,
      signal: 'SIGTERM',
    };
  if (!term.ok)
    return {
      released: false,
      cleaned: false,
      detail: `verified listener SIGTERM failed: ${term.stderr || term.stdout || term.status}`,
      pid,
    };

  const beforeKill = await observePrimaryRuntimePort(input.config, input.runCommand);
  if (beforeKill.uncertain || beforeKill.pids.length !== 1 || beforeKill.pids[0] !== pid) {
    return {
      released: false,
      cleaned: false,
      detail: 'listener identity changed after SIGTERM; refusing SIGKILL',
      pid,
    };
  }
  const identityBeforeKill = await verifyPrimaryRuntimeListenerIdentity({
    config: input.config,
    pid,
    uid: input.uid,
    port: beforeKill.port,
    runCommand: input.runCommand,
  });
  if (!identityBeforeKill.ok)
    return {
      released: false,
      cleaned: false,
      detail: `listener identity changed after SIGTERM: ${identityBeforeKill.detail}`,
      pid,
    };
  const killed = await input.runCommand('kill', ['-KILL', String(pid)], 3_000);
  if (!killed.ok)
    return {
      released: false,
      cleaned: false,
      detail: `verified listener SIGKILL failed: ${killed.stderr || killed.stdout || killed.status}`,
      pid,
    };
  const releasedAfterKill = await waitForPrimaryRuntimePortReleased({ ...input, timeoutMs: 5_000 });
  return releasedAfterKill
    ? {
        released: true,
        cleaned: true,
        detail: 'verified stale Forge Runtime listener released after SIGKILL',
        pid,
        signal: 'SIGKILL',
      }
    : {
        released: false,
        cleaned: false,
        detail: 'verified stale Forge Runtime listener remained on the port after SIGKILL',
        pid,
      };
}
