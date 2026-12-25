/**
 * Public tunnel repair and Recovery daemon launchd restart extracted from standalone-recovery/core.ts.
 *
 * Keeps external-tunnel failure attribution, launchd/systemd/OpenAI-tunnel repair, and
 * Recovery gateway restart decoupled from release-session and primary-runtime orchestration.
 */
import { existsSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join } from 'path';
import { createRecoveryHttpTransport } from './http-transport';
import { currentUid, ensureLaunchdServiceStarted, type LaunchdService } from './launchd-port-control';
import { openAiSecureTunnelConnectArgs } from './openai-secure-tunnel';
import {
  isUpstreamOpenAiControlPlaneIncident,
  observeOpenAiRecoveryTunnel,
  openAiTunnelObservationFromProbe,
  probe,
  probeOpenAiApiReachability,
  tunnelClientWorkingDirectory,
} from './probe-observation';
import {
  audit,
  buildRecoveryGatewayHealthUrl,
  command,
  configuredPrimaryPublicTunnel,
  configuredRecoveryTunnel,
  json,
  publicTunnelRepairStatePath,
  recoveryRoot,
  writeJson,
  type CommandRunner,
  type PublicTunnelRepairResult,
  type RecoveryConfig,
  type RecoveryLock,
  type RecoveryLockAttempt,
  type RecoveryLockIntent,
  type RecoveryTunnelServiceConfig,
  type VerifyResult,
} from './recovery-shared';
import { RECOVERY_DAEMON_LABEL } from './service-labels';

export interface PublicTunnelRepairDependencies {
  platform?: NodeJS.Platform;
  currentUid?: () => Promise<number | undefined>;
  runCommand?: CommandRunner;
  verify?: (config: RecoveryConfig) => Promise<VerifyResult>;
  verifyLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
  probeOpenAiReachability?: (config: RecoveryConfig) => ReturnType<typeof probeOpenAiApiReachability>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RecoveryGatewayRestartResult {
  ok: boolean;
  attempted: boolean;
  noOp?: boolean;
  detail: string;
  serviceTarget?: string;
}

export interface RecoveryWatchdogRestartResult {
  ok: boolean;
  attempted: boolean;
  noOp?: boolean;
  detail: string;
  serviceTarget?: string;
}

interface RecoveryRoleRestartDependencies {
  platform?: NodeJS.Platform;
  currentUid?: () => Promise<number | undefined>;
  runCommand?: CommandRunner;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RecoveryGatewayRestartDependencies extends RecoveryRoleRestartDependencies {
  probeGateway?: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string }>;
}

export interface RecoveryWatchdogRestartDependencies extends RecoveryRoleRestartDependencies {
  probeWatchdog?: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string }>;
}

export interface TunnelGatewayRepairRuntimeContext {
  withLock: <T>(
    config: RecoveryConfig,
    intent: RecoveryLockIntent,
    action: (lock: RecoveryLock) => Promise<T>,
  ) => Promise<RecoveryLockAttempt<T>>;
  recoveryBusyDetail: (owner: RecoveryLock) => string;
  verifySurface: (config: RecoveryConfig) => Promise<VerifyResult>;
}

export interface RecoveryGatewayRestartRuntimeContext {
  withLock: <T>(
    config: RecoveryConfig,
    intent: RecoveryLockIntent,
    action: (lock: RecoveryLock) => Promise<T>,
  ) => Promise<RecoveryLockAttempt<T>>;
  recoveryBusyDetail: (owner: RecoveryLock) => string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function configuredRecoveryPublicUrl(config: RecoveryConfig): string | undefined {
  return config.recoveryPublicUrl;
}

export function isExternalTunnelFailure(
  config: RecoveryConfig,
  verified: VerifyResult,
  localVerify: VerifyResult,
  allowOpenAiControlPlaneReconnect = false,
): boolean {
  const configured = configuredRecoveryTunnel(config);
  const localRecoveryGatewayHealthy = localVerify.probes.recovery_gateway?.ok ?? true;
  if (!configured || !localVerify.ok || !localRecoveryGatewayHealthy) return false;
  if (configured.platform === 'openai-secure-tunnel') {
    const observed = openAiTunnelObservationFromProbe(verified.probes.recovery_tunnel_runtime);
    // Locally healthy + degraded polling is ambiguous: it may be a genuine
    // upstream outage, or a long-lived tunnel-client process pinned to a stale
    // proxy environment. Reconnect only after a fresh direct/current-proxy
    // OpenAI egress probe proves this host has a viable route now.
    if (isUpstreamOpenAiControlPlaneIncident(observed) && !allowOpenAiControlPlaneReconnect) return false;
    return verified.probes.recovery_tunnel_runtime?.ok !== true;
  }
  const external = verified.probes.recovery_external_http ?? verified.probes.external_mcp_http;
  return Boolean(configuredRecoveryPublicUrl(config) && external?.ok !== true);
}

function tunnelLaunchdService(
  configured: RecoveryTunnelServiceConfig | undefined,
  uid: number,
): LaunchdService | undefined {
  if (!configured || configured.platform !== 'launchd') return undefined;
  if (!/^com\.[A-Za-z0-9._-]{1,180}$/.test(configured.label)) return undefined;
  const plistPath = configured.plistPath;
  if (plistPath !== undefined && (!isAbsolute(plistPath) || !existsSync(plistPath))) return undefined;
  return {
    uid,
    domain: `gui/${uid}`,
    target: `gui/${uid}/${configured.label}`,
    label: configured.label,
    plistPath: plistPath ?? join(homedir(), 'Library', 'LaunchAgents', `${configured.label}.plist`),
  };
}

function recoveryTunnelService(config: RecoveryConfig, uid: number): LaunchdService | undefined {
  return tunnelLaunchdService(configuredRecoveryTunnel(config), uid);
}

function recoverySystemdTunnelUnit(config: RecoveryConfig): string | undefined {
  const configured = configuredRecoveryTunnel(config);
  if (!configured || configured.platform !== 'systemd-user') return undefined;
  const unitName = configured.unitName.trim();
  if (!/^[A-Za-z0-9_.@-]{1,180}\.service$/.test(unitName)) return undefined;
  return unitName;
}

export function primaryPublicTunnelService(config: RecoveryConfig, uid: number): LaunchdService | undefined {
  return tunnelLaunchdService(configuredPrimaryPublicTunnel(config), uid);
}

function tunnelRepairAllowed(config: RecoveryConfig, now: number): boolean {
  const cooldownMs = configuredRecoveryTunnel(config)?.cooldownMs ?? 60_000;
  const prior = json<{ lastAttemptAt?: unknown }>(publicTunnelRepairStatePath(config));
  return typeof prior?.lastAttemptAt !== 'number' || now - prior.lastAttemptAt >= cooldownMs;
}

export async function executePublicTunnelRepair(
  config: RecoveryConfig,
  dependencies: PublicTunnelRepairDependencies,
  runtime: TunnelGatewayRepairRuntimeContext,
): Promise<PublicTunnelRepairResult> {
  const verify = dependencies.verify ?? runtime.verifySurface;
  // The repair runs in-process with the Recovery gateway it protects, so the
  // local precondition uses the same bounded surface instead of strict
  // whole-Runtime verification.
  const verifyLocal = dependencies.verifyLocal ?? runtime.verifySurface;
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const runCommand = dependencies.runCommand ?? command;
  const initial = await verify(config);
  const configured = configuredRecoveryTunnel(config);
  if (!configured)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'public tunnel repair is not configured',
      verify: initial,
    };
  const localVerify = await verifyLocal(config);
  const tunnelProbe =
    configured.platform === 'openai-secure-tunnel'
      ? initial.probes.recovery_tunnel_runtime
      : (initial.probes.recovery_external_http ?? initial.probes.external_mcp_http);
  const initialOpenAiObservation =
    configured.platform === 'openai-secure-tunnel' ? openAiTunnelObservationFromProbe(tunnelProbe) : undefined;
  const initialOpenAiReachability = isUpstreamOpenAiControlPlaneIncident(initialOpenAiObservation)
    ? await (dependencies.probeOpenAiReachability ?? probeOpenAiApiReachability)(config)
    : undefined;
  const allowInitialOpenAiControlPlaneReconnect = initialOpenAiReachability?.ok === true;
  if (!isExternalTunnelFailure(config, initial, localVerify, allowInitialOpenAiControlPlaneReconnect)) {
    const blockedByFreshOpenAiEgress =
      isUpstreamOpenAiControlPlaneIncident(initialOpenAiObservation) && initialOpenAiReachability?.ok === false;
    return {
      ok: tunnelProbe?.ok === true,
      attempted: false,
      noOp: true,
      detail: blockedByFreshOpenAiEgress
        ? `Recovery OpenAI tunnel has degraded control-plane polling and fresh outbound OpenAI transport is unavailable: ${initialOpenAiReachability!.detail}`
        : 'Recovery tunnel repair requires a healthy local runtime and failed managed Recovery tunnel',
      verify: initial,
      localVerify,
    };
  }

  let serviceLabel: string;
  let serviceTarget: string;
  let launchdService: LaunchdService | undefined;
  let systemdUnitName: string | undefined;
  if (configured.platform === 'launchd') {
    if ((dependencies.platform ?? process.platform) !== 'darwin') {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'configured launchd public tunnel can only be repaired on macOS',
        verify: initial,
        localVerify,
      };
    }
    const uid = await (dependencies.currentUid ?? currentUid)();
    launchdService = uid === undefined ? undefined : recoveryTunnelService(config, uid);
    if (!launchdService)
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'public tunnel launchd configuration is invalid or unavailable',
        verify: initial,
        localVerify,
      };
    serviceLabel = launchdService.label;
    serviceTarget = launchdService.target;
  } else if (configured.platform === 'systemd-user') {
    if ((dependencies.platform ?? process.platform) !== 'linux') {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'configured systemd-user public tunnel can only be repaired on Linux',
        verify: initial,
        localVerify,
      };
    }
    systemdUnitName = recoverySystemdTunnelUnit(config);
    if (!systemdUnitName)
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'public tunnel systemd-user configuration is invalid',
        verify: initial,
        localVerify,
      };
    const loaded = await runCommand(
      'systemctl',
      ['--user', 'show', '--property=LoadState', '--value', systemdUnitName],
      5_000,
    );
    if (!loaded.ok || loaded.stdout.trim() !== 'loaded') {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `public tunnel systemd-user unit is not loaded: ${systemdUnitName}`,
        verify: initial,
        localVerify,
      };
    }
    serviceLabel = systemdUnitName;
    serviceTarget = systemdUnitName;
  } else {
    serviceLabel = configured.alias;
    serviceTarget = `tunnel-client:${configured.alias}`;
    const observed = await observeOpenAiRecoveryTunnel(config, runCommand);
    if (observed?.observedTunnelId && !observed.tunnelMatches) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `OpenAI tunnel alias ${configured.alias} is already bound to a different tunnel id`,
        serviceLabel,
        serviceTarget,
        verify: initial,
        localVerify,
      };
    }
    if (observed?.profilePath && !observed.endpointMatches) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `OpenAI tunnel alias ${configured.alias} is already bound to a different MCP endpoint`,
        serviceLabel,
        serviceTarget,
        verify: initial,
        localVerify,
      };
    }
  }

  if (!tunnelRepairAllowed(config, now())) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'public tunnel repair is in cooldown',
      serviceLabel,
      serviceTarget,
      verify: initial,
      localVerify,
    };
  }

  const locked = await runtime.withLock(config, { action: 'repair_public_tunnel' }, async () => {
    // Recheck after acquiring ownership so a concurrent watchdog never causes a restart storm.
    const before = await verify(config);
    const localBefore = await verifyLocal(config);
    const beforeProbe =
      configured.platform === 'openai-secure-tunnel'
        ? before.probes.recovery_tunnel_runtime
        : (before.probes.recovery_external_http ?? before.probes.external_mcp_http);
    const beforeOpenAiObservation =
      configured.platform === 'openai-secure-tunnel' ? openAiTunnelObservationFromProbe(beforeProbe) : undefined;
    const beforeOpenAiReachability = isUpstreamOpenAiControlPlaneIncident(beforeOpenAiObservation)
      ? await (dependencies.probeOpenAiReachability ?? probeOpenAiApiReachability)(config)
      : undefined;
    const allowBeforeOpenAiControlPlaneReconnect = beforeOpenAiReachability?.ok === true;
    if (!isExternalTunnelFailure(config, before, localBefore, allowBeforeOpenAiControlPlaneReconnect)) {
      const blockedByFreshOpenAiEgress =
        isUpstreamOpenAiControlPlaneIncident(beforeOpenAiObservation) && beforeOpenAiReachability?.ok === false;
      return {
        ok: beforeProbe?.ok === true,
        attempted: false,
        noOp: true,
        detail: blockedByFreshOpenAiEgress
          ? `Recovery OpenAI tunnel still has degraded control-plane polling and fresh outbound OpenAI transport is unavailable: ${beforeOpenAiReachability!.detail}`
          : 'Recovery tunnel recovered before restart',
        serviceLabel,
        serviceTarget,
        verify: before,
        localVerify: localBefore,
      };
    }
    writeJson(publicTunnelRepairStatePath(config), { lastAttemptAt: now(), serviceLabel, serviceTarget });

    if (configured.platform === 'launchd') {
      const started = await ensureLaunchdServiceStarted(launchdService!, runCommand);
      if (!started.ok) {
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail: started.detail });
        return {
          ok: false,
          attempted: true,
          detail: started.detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
    } else if (configured.platform === 'systemd-user') {
      const restarted = await runCommand('systemctl', ['--user', 'restart', systemdUnitName!], 15_000);
      if (!restarted.ok) {
        const detail = `systemd-user restart failed: ${restarted.stderr || restarted.stdout || restarted.status}`;
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
    } else {
      const observed = await observeOpenAiRecoveryTunnel(config, runCommand);
      if (observed?.observedTunnelId && !observed.tunnelMatches) {
        const detail = `OpenAI tunnel alias ${configured.alias} changed ownership to ${observed.observedTunnelId}; refusing to repoint it`;
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
      if (observed?.profilePath && !observed.endpointMatches) {
        const detail = `OpenAI tunnel alias ${configured.alias} targets a different MCP endpoint; refusing to repoint it`;
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
      let args: string[];
      try {
        args = openAiSecureTunnelConnectArgs({
          alias: configured.alias,
          tunnelId: configured.tunnelId,
          mcpServerUrl: configured.mcpServerUrl,
          runtimeApiKeyRef: configured.runtimeApiKeyRef,
          profile: configured.profile,
          profileDir: configured.profileDir,
          adminProfile: configured.adminProfile,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'OpenAI tunnel runtime configuration is invalid';
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
      const connected = await runCommand(
        'tunnel-client',
        args,
        Math.max(30_000, configured.postRestartVerifyTimeoutMs ?? 20_000),
        {
          cwd: tunnelClientWorkingDirectory(config.controllerHome),
        },
      );
      if (!connected.ok) {
        const detail = `OpenAI Secure MCP Tunnel runtime connect failed: ${connected.stderr || connected.stdout || connected.status}`;
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
    }

    const timeoutMs = configured.postRestartVerifyTimeoutMs ?? 20_000;
    const deadline = now() + timeoutMs;
    let after = before;
    while (now() < deadline) {
      await wait(1_000);
      if (configured.platform === 'openai-secure-tunnel') {
        const observed = await observeOpenAiRecoveryTunnel(config, runCommand);
        if (!observed?.ok) continue;
      }
      after = await verify(config);
      const recovered =
        configured.platform === 'openai-secure-tunnel'
          ? after.probes.recovery_tunnel_runtime?.ok === true
          : (after.probes.recovery_external_http ?? after.probes.external_mcp_http)?.ok === true;
      if (recovered) {
        audit(config, 'public_tunnel_restart_succeeded', { serviceLabel, serviceTarget });
        return {
          ok: true,
          attempted: true,
          detail: 'public tunnel service restarted and external tunnel readiness verified',
          serviceLabel,
          serviceTarget,
          verify: after,
          localVerify: await verifyLocal(config),
        };
      }
    }
    after = await verify(config);
    audit(config, 'public_tunnel_restart_unverified', { serviceLabel, serviceTarget });
    return {
      ok: false,
      attempted: true,
      detail: 'public tunnel service restarted but external tunnel readiness did not recover before timeout',
      serviceLabel,
      serviceTarget,
      verify: after,
      localVerify: await verifyLocal(config),
    };
  });
  if (!locked.acquired)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: runtime.recoveryBusyDetail(locked.owner),
      serviceLabel,
      serviceTarget,
      verify: initial,
      localVerify,
    };
  return locked.value;
}

function recoveryRoleLaunchdService(config: RecoveryConfig, uid: number, _role: 'gateway'): LaunchdService {
  const label = RECOVERY_DAEMON_LABEL;
  const generated = join(recoveryRoot(config), 'launchd', `${label}.plist`);
  const installed = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  return {
    uid,
    domain: `gui/${uid}`,
    target: `gui/${uid}/${label}`,
    label,
    plistPath: existsSync(installed) ? installed : generated,
  };
}

async function probeRecoveryGateway(config: RecoveryConfig): Promise<{ ok: boolean; detail: string }> {
  if (!config.gateway) return { ok: false, detail: 'Recovery Gateway is not configured' };
  return probe(
    createRecoveryHttpTransport(config.controllerHome),
    buildRecoveryGatewayHealthUrl(config.gateway.host, config.gateway.port),
  );
}

async function restartRecoveryRole(
  input: {
    config: RecoveryConfig;
    role: 'gateway';
    action: 'restart_recovery_gateway';
    check: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string }>;
    dependencies: RecoveryRoleRestartDependencies;
  },
  runtime: RecoveryGatewayRestartRuntimeContext,
): Promise<RecoveryGatewayRestartResult> {
  const display = 'Recovery daemon';
  if ((input.dependencies.platform ?? process.platform) !== 'darwin')
    return { ok: false, attempted: false, noOp: true, detail: `${display} launchd restart is only supported on macOS` };
  const initial = await input.check(input.config);
  if (initial.ok) return { ok: true, attempted: false, noOp: true, detail: `${display} is already healthy` };
  const uid = await (input.dependencies.currentUid ?? currentUid)();
  if (uid === undefined)
    return { ok: false, attempted: false, noOp: true, detail: `${display} launchd UID is unavailable` };
  const service = recoveryRoleLaunchdService(input.config, uid, input.role);
  if (!existsSync(service.plistPath))
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `${display} launchd plist is missing: ${service.plistPath}`,
      serviceTarget: service.target,
    };
  const eventPrefix = 'recovery_daemon';
  const locked = await runtime.withLock(input.config, { action: input.action }, async () => {
    const before = await input.check(input.config);
    if (before.ok)
      return {
        ok: true,
        attempted: false,
        noOp: true,
        detail: `${display} recovered before restart`,
        serviceTarget: service.target,
      } satisfies RecoveryGatewayRestartResult;
    const started = await ensureLaunchdServiceStarted(service, input.dependencies.runCommand ?? command);
    if (!started.ok) {
      audit(input.config, `${eventPrefix}_restart_failed`, { serviceTarget: service.target, detail: started.detail });
      return {
        ok: false,
        attempted: true,
        detail: started.detail,
        serviceTarget: service.target,
      } satisfies RecoveryGatewayRestartResult;
    }
    const now = input.dependencies.now ?? Date.now;
    const wait = input.dependencies.sleep ?? sleep;
    const deadline = now() + 20_000;
    let observed = before;
    while (now() < deadline) {
      await wait(1_000);
      observed = await input.check(input.config);
      if (observed.ok) {
        audit(input.config, `${eventPrefix}_restart_succeeded`, { serviceTarget: service.target });
        return {
          ok: true,
          attempted: true,
          detail: `${display} restarted and passed local health verification`,
          serviceTarget: service.target,
        } satisfies RecoveryGatewayRestartResult;
      }
    }
    audit(input.config, `${eventPrefix}_restart_unverified`, {
      serviceTarget: service.target,
      detail: observed.detail,
    });
    return {
      ok: false,
      attempted: true,
      detail: `${display} restarted but did not pass local health verification before timeout`,
      serviceTarget: service.target,
    } satisfies RecoveryGatewayRestartResult;
  });
  if (!locked.acquired)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: runtime.recoveryBusyDetail(locked.owner),
      serviceTarget: service.target,
    };
  return locked.value;
}

export async function executeRecoveryGatewayRestart(
  config: RecoveryConfig,
  dependencies: RecoveryGatewayRestartDependencies,
  runtime: RecoveryGatewayRestartRuntimeContext,
): Promise<RecoveryGatewayRestartResult> {
  if (!config.gateway) return { ok: false, attempted: false, noOp: true, detail: 'Recovery Gateway is not configured' };
  return restartRecoveryRole(
    {
      config,
      role: 'gateway',
      action: 'restart_recovery_gateway',
      check: dependencies.probeGateway ?? probeRecoveryGateway,
      dependencies,
    },
    runtime,
  );
}
