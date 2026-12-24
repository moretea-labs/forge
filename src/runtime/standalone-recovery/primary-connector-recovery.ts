import { sleep } from './release-session-helpers';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { resolveBunExecutable } from '../shared/process-environment';
import { observeRuntimeStatus } from '../root/status';
import { reconcileStoppedRuntimeOwnership, terminateVerifiedRuntimeOwner, readRuntimeOwner } from '../root/ownership';
import type { RuntimeOwnerRecord } from '../root/ownership';
import {
  ensureForgeRuntimeLaunchAgentContract,
  forgeRuntimeServicePaths,
  readForgeRuntimeServiceConfig,
  restoreRuntimeConfigFromVerifiedLaunchdContract,
} from '../root/service';
import { writePackageRuntimeSystemdUserService } from '../root/package-runtime-service';
import { loadRuntimeReleaseManifest } from '../root/release-manifest';
import { readRuntimeReleaseAuthority } from '../root/release-store';
import {
  ensurePackageConnectorService,
  packageConnectorServicePaths,
  type PackageConnectorReleaseBinding,
} from '../root/package-connector-service';
import { createRecoveryHttpTransport } from './http-transport';
import { listCompleteReleaseSessions } from '../release/release-session';
import {
  audit,
  command,
  configuredPrimaryPublicTunnel,
  type CommandRunner,
  type PrimaryConnectorRestartResult,
  type PrimaryRuntimeRecoveryResult,
  type PrimaryRuntimeRestartResult,
  type RecoveryConfig,
  type RollbackResult,
  type VerifyResult,
} from './recovery-shared';
import {
  canonicalRuntimeSafeForTargetedConnectorRecovery,
  ensureOpenAiTunnelRuntimeStarted,
  isUpstreamOpenAiControlPlaneIncident,
  observeOpenAiTunnelRuntime,
  probe,
  probeOpenAiApiReachability,
  runtimeHealthEndpoint,
  tunnelClientWorkingDirectory,
} from './probe-observation';
import {
  cleanupVerifiedStalePrimaryRuntimeListener,
  currentUid,
  ensureLaunchdServiceStarted,
  waitForPrimaryRuntimePortReleased,
  type PrimaryRuntimePortCleanupResult,
} from './launchd-port-control';
import {
  configuredPrimaryRuntimeService,
  ensurePrimaryConnectorServiceStarted,
  ensurePrimaryRuntimeServiceStarted,
  primaryConnectorServiceOwner,
  primaryRuntimeServiceOwner,
  probePrimaryConnectorLocal,
  stopPrimaryRuntimeServiceOwner,
  waitForPrimaryRuntimeServiceStopped,
  type PrimaryConnectorRecoveryDependencies,
  type PrimaryConnectorServiceOwner,
  type PrimaryRuntimeServiceOwner,
} from './primary-service-owners';
import { primaryPublicTunnelService } from './tunnel-gateway-repair';
import type {
  PrimaryRuntimeRebindStartResult,
  PrimaryRuntimeRecoveryCoreDeps,
  PrimaryRuntimeRecoveryDependencies,
  PrimaryRuntimeStoppedTransition,
} from './core-types';

export function activePackageConnectorReleaseBinding(
  config: RecoveryConfig,
): PackageConnectorReleaseBinding | undefined {
  const configured = config.primaryConnectorService;
  if (!configured || !configured.localMcpUrl?.trim()) return undefined;
  const authority = readRuntimeReleaseAuthority(config.controllerHome);
  if (!authority) return undefined;
  const releaseRoot = dirname(resolve(authority.active.manifestPath));
  const packageRoot = join(releaseRoot, 'package');
  const paths = packageConnectorServicePaths(config.controllerHome);
  if (configured.platform === 'launchd') {
    const configuredPlist = resolve(configured.plistPath ?? paths.installedPlistPath);
    if (configured.label !== paths.label || configuredPlist !== resolve(paths.installedPlistPath)) return undefined;
  } else if (configured.label?.trim() && configured.label.trim() !== paths.label) {
    return undefined;
  }
  if (
    !existsSync(join(packageRoot, 'src', 'cli', 'index.ts')) ||
    !existsSync(join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'))
  )
    return undefined;
  const manifest = loadRuntimeReleaseManifest(authority.active.manifestPath, config.controllerHome);
  return {
    releaseId: authority.active.releaseId,
    releaseRoot,
    packageRoot,
    ...(manifest.connectorEntrypoint === 'forge-mcp-gateway' && manifest.connectorArtifactIdentity
      ? {
          connectorEntrypoint: manifest.connectorEntrypoint,
          connectorArtifactIdentity: manifest.connectorArtifactIdentity,
        }
      : {}),
  };
}

export function resolveRecoveryPackageConnectorExecutable(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  accountHome: string = homedir(),
): string {
  return resolveBunExecutable(execPath, env, accountHome);
}

export async function repairPrimaryConnectorBinding(
  config: RecoveryConfig,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean; attempted: boolean; noOp?: boolean; detail: string }> {
  const release = activePackageConnectorReleaseBinding(config);
  const endpoint = config.primaryConnectorService?.localMcpUrl?.trim();
  if (!release || !endpoint)
    return {
      ok: true,
      attempted: false,
      noOp: true,
      detail: 'primary Connector does not use the canonical package-release binding contract',
    };
  try {
    const executable = resolveRecoveryPackageConnectorExecutable();
    const result = await ensurePackageConnectorService({
      release,
      controllerHome: config.controllerHome,
      endpoint,
      executable,
      platform,
    });
    const attempted = result.reused !== true;
    return {
      ok: true,
      attempted,
      ...(attempted ? {} : { noOp: true }),
      detail: attempted
        ? `primary Connector binding repaired to active immutable Runtime release ${release.releaseId}`
        : `primary Connector binding already matches active immutable Runtime release ${release.releaseId}`,
    };
  } catch (error) {
    return {
      ok: false,
      attempted: true,
      detail: error instanceof Error ? error.message : 'primary Connector binding repair failed',
    };
  }
}

export async function probePrimaryConnectorOwnership(
  config: RecoveryConfig,
  service: PrimaryConnectorServiceOwner,
  runCommand: CommandRunner = command,
): Promise<{ ok: boolean; detail: string }> {
  const localMcpUrl = config.primaryConnectorService?.localMcpUrl?.trim();
  if (!localMcpUrl) return { ok: false, detail: 'primary Connector local MCP endpoint is not configured' };
  let port: number;
  try {
    const parsed = new URL(localMcpUrl);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname.toLowerCase())
    ) {
      throw new Error('non-loopback or unsafe endpoint');
    }
    const rawPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid port');
  } catch {
    return { ok: false, detail: `primary Connector local MCP endpoint has no verifiable TCP port: ${localMcpUrl}` };
  }
  let pid: number | undefined;
  if (service.platform === 'launchd') {
    const printed = await runCommand('launchctl', ['print', service.target], 5_000);
    const pidMatch = printed.ok ? printed.stdout.match(/\bpid\s*=\s*(\d+)/) : null;
    pid = pidMatch ? Number(pidMatch[1]) : undefined;
  } else {
    const shown = await runCommand(
      'systemctl',
      ['--user', 'show', '--property', 'MainPID', '--value', service.unitName!],
      5_000,
    );
    const parsed = Number(shown.stdout.trim());
    pid = shown.ok && Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  if (!pid || !Number.isInteger(pid)) {
    return {
      ok: false,
      detail: `configured primary Connector ${service.platform} service has no live pid: ${service.target}`,
    };
  }
  const listening = await runCommand('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], 5_000);
  const listenerPids = [
    ...new Set(
      listening.stdout
        .split(/\s+/)
        .map((value) => Number(value))
        .filter(Number.isInteger),
    ),
  ];
  let ownerPid: number | undefined;
  for (const listenerPid of listenerPids) {
    let candidate = listenerPid;
    const visited = new Set<number>();
    for (let depth = 0; depth < 32 && candidate > 1 && !visited.has(candidate); depth += 1) {
      if (candidate === pid) {
        ownerPid = listenerPid;
        break;
      }
      visited.add(candidate);
      const parent = await runCommand('ps', ['-o', 'ppid=', '-p', String(candidate)], 5_000);
      if (!parent.ok) break;
      const parentPid = Number(parent.stdout.trim());
      if (!Number.isInteger(parentPid) || parentPid <= 0) break;
      candidate = parentPid;
    }
    if (ownerPid !== undefined) break;
  }
  const ok = listening.ok && ownerPid !== undefined;
  return {
    ok,
    detail: ok
      ? `configured primary Connector process family rooted at pid ${pid} owns TCP ${port} through pid ${ownerPid}`
      : `configured primary Connector process family rooted at pid ${pid} does not own TCP ${port}`,
  };
}

export async function restartPrimaryConnectorImpl(
  deps: PrimaryRuntimeRecoveryCoreDeps,
  config: RecoveryConfig,
  dependencies: PrimaryConnectorRecoveryDependencies = {},
): Promise<PrimaryConnectorRestartResult> {
  const { reconnectMain, recoveryBusyDetail, verifyLocalRuntime, withLock } = deps;
  const verifyLocal = dependencies.verifyLocal ?? verifyLocalRuntime;
  const initialLocal = await verifyLocal(config);
  const forceHealthyRestart = dependencies.forceHealthyRestart === true;
  // `verifyLocalRuntime` also reports the Connector's own loopback probe.
  // That probe is expected to be false when this recovery action is needed,
  // so it must not prevent a healthy canonical Runtime from repairing the
  // Connector service.
  const canonicalRuntimeHealthy = canonicalRuntimeSafeForTargetedConnectorRecovery(initialLocal);
  if (!canonicalRuntimeHealthy) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail:
        'Canonical Runtime ownership/release execution authority must be healthy before the primary Connector is restarted',
      verify: initialLocal,
    };
  }
  const platform = dependencies.platform ?? process.platform;
  const uid = await (dependencies.currentUid ?? currentUid)();
  const service = primaryConnectorServiceOwner(config, platform, uid);
  if (!service) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `primary Connector ${config.primaryConnectorService?.platform ?? 'service'} is not configured for ${platform}`,
      verify: initialLocal,
    };
  }
  const reconnect = dependencies.reconnect ?? reconnectMain;
  const probeConnectorLocal = dependencies.probeConnectorLocal ?? probePrimaryConnectorLocal;
  const runCommand = dependencies.runCommand ?? command;
  const probeConnectorOwnership =
    dependencies.probeConnectorOwnership ??
    ((candidateConfig: RecoveryConfig) => probePrimaryConnectorOwnership(candidateConfig, service, runCommand));
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const timeoutMs = config.primaryConnectorService?.postRestartVerifyTimeoutMs ?? 30_000;
  const locked = await withLock(
    config,
    { action: 'restart_primary_connector', requestId: dependencies.requestId },
    async () => {
      const tunnelConfigured = Boolean(configuredPrimaryPublicTunnel(config));
      const repairConnectorBinding =
        dependencies.repairConnectorBinding ??
        ((candidateConfig: RecoveryConfig) => repairPrimaryConnectorBinding(candidateConfig, platform));
      const bindingRepair = await repairConnectorBinding(config);
      if (bindingRepair.attempted) {
        audit(
          config,
          bindingRepair.ok ? 'primary_connector_binding_repaired' : 'primary_connector_binding_repair_failed',
          { detail: bindingRepair.detail },
        );
      }
      if (!bindingRepair.ok) {
        return {
          ok: false,
          attempted: true,
          detail: `primary Connector immutable release binding repair failed: ${bindingRepair.detail}`,
          serviceTarget: service.target,
          verify: initialLocal,
        } satisfies PrimaryConnectorRestartResult;
      }
      let localConnector = await probeConnectorLocal(config);
      let connectorOwnership = localConnector?.ok ? await probeConnectorOwnership(config) : undefined;
      let observed = localConnector?.ok && connectorOwnership?.ok ? await reconnect(config) : undefined;
      if (observed?.ok && !forceHealthyRestart) {
        return {
          ok: true,
          attempted: bindingRepair.attempted,
          ...(bindingRepair.attempted ? {} : { noOp: true }),
          detail: bindingRepair.attempted
            ? 'primary Connector immutable release binding was repaired and the public MCP endpoint recovered'
            : 'primary Connector and public MCP endpoint recovered before restart',
          serviceTarget: service.target,
          verify: observed.verify,
        } satisfies PrimaryConnectorRestartResult;
      }

      // A healthy local OAuth endpoint proves the Connector is not the broken hop.
      // If a distinct primary tunnel is configured, skip the pointless Gateway
      // restart and repair the public hop directly.
      const restartConnector =
        forceHealthyRestart || !localConnector?.ok || !connectorOwnership?.ok || !tunnelConfigured;
      if (restartConnector) {
        const restarted = await ensurePrimaryConnectorServiceStarted(service, runCommand, {
          kickstartTimeoutMs: 45_000,
          reconcileTimeoutMs: 15_000,
          now,
          sleep: wait,
        });
        if (!restarted.ok) {
          audit(config, 'primary_connector_restart_failed', {
            serviceTarget: service.target,
            detail: restarted.detail,
          });
          return {
            ok: false,
            attempted: true,
            detail: restarted.detail,
            serviceTarget: service.target,
            verify: initialLocal,
          } satisfies PrimaryConnectorRestartResult;
        }

        const localDeadline = now() + timeoutMs;
        localConnector = await probeConnectorLocal(config);
        while (localConnector && !localConnector.ok && now() < localDeadline) {
          await wait(1_000);
          localConnector = await probeConnectorLocal(config);
        }
        connectorOwnership = localConnector?.ok ? await probeConnectorOwnership(config) : undefined;
        if (localConnector && (!localConnector.ok || !connectorOwnership?.ok)) {
          const detail = localConnector.ok
            ? (connectorOwnership?.detail ?? 'configured primary Connector listener ownership could not be verified')
            : localConnector.detail;
          audit(config, 'primary_connector_restart_local_unverified', { serviceTarget: service.target, detail });
          return {
            ok: false,
            attempted: true,
            detail: localConnector.ok
              ? `primary Connector restarted but the configured ${service.platform} service does not own its local MCP listener`
              : 'primary Connector restarted but its local MCP endpoint did not recover before timeout',
            serviceTarget: service.target,
            verify: initialLocal,
          } satisfies PrimaryConnectorRestartResult;
        }
      }

      if (restartConnector) observed = await reconnect(config);
      else observed ??= await reconnect(config);
      const primaryTunnel = configuredPrimaryPublicTunnel(config);
      if (!observed.ok && localConnector?.ok && connectorOwnership?.ok && primaryTunnel) {
        let tunnelRestarted: { ok: boolean; attempted: boolean; detail: string; serviceTarget: string } | undefined;
        if (primaryTunnel.platform === 'launchd') {
          const tunnel = primaryPublicTunnelService(config, service.uid);
          if (tunnel) {
            const result = await ensureLaunchdServiceStarted(tunnel, runCommand);
            tunnelRestarted = { ok: result.ok, attempted: true, detail: result.detail, serviceTarget: tunnel.target };
          }
        } else {
          const currentTunnel = await observeOpenAiTunnelRuntime(primaryTunnel, runCommand);
          let allowControlPlaneReconnect = false;
          if (isUpstreamOpenAiControlPlaneIncident(currentTunnel)) {
            const openAiReachability = await (dependencies.probeOpenAiReachability ?? probeOpenAiApiReachability)(
              config,
            );
            if (!openAiReachability.ok) {
              tunnelRestarted = {
                ok: false,
                attempted: false,
                detail: `OpenAI Secure MCP Tunnel runtime ${primaryTunnel.alias} has degraded control-plane polling and fresh outbound OpenAI transport is unavailable: ${openAiReachability.detail}`,
                serviceTarget: `tunnel-client:${primaryTunnel.alias}`,
              };
            } else {
              allowControlPlaneReconnect = true;
            }
          }
          tunnelRestarted ??= await ensureOpenAiTunnelRuntimeStarted(
            primaryTunnel,
            runCommand,
            tunnelClientWorkingDirectory(config.controllerHome),
            { allowControlPlaneReconnect },
          );
        }
        if (!tunnelRestarted?.ok) {
          const detail =
            tunnelRestarted?.detail ?? 'primary public tunnel service configuration is invalid or unavailable';
          audit(config, 'primary_public_tunnel_restart_failed', {
            serviceTarget: tunnelRestarted?.serviceTarget,
            detail,
          });
          return {
            ok: false,
            attempted: tunnelRestarted?.attempted ?? false,
            detail: `primary Connector is locally healthy but public tunnel restart failed: ${detail}`,
            serviceTarget: service.target,
            verify: observed.verify,
          } satisfies PrimaryConnectorRestartResult;
        }
        const tunnelDeadline = now() + (primaryTunnel.postRestartVerifyTimeoutMs ?? 20_000);
        while (!observed.ok && now() < tunnelDeadline) {
          await wait(1_000);
          observed = await reconnect(config);
        }
        audit(
          config,
          observed.ok ? 'primary_public_tunnel_restart_succeeded' : 'primary_public_tunnel_restart_unverified',
          {
            serviceTarget: tunnelRestarted.serviceTarget,
            detail: observed.detail,
          },
        );
      } else {
        const deadline = now() + timeoutMs;
        while (!observed.ok && now() < deadline) {
          await wait(1_000);
          observed = await reconnect(config);
        }
      }

      audit(config, observed.ok ? 'primary_connector_restart_succeeded' : 'primary_connector_restart_unverified', {
        serviceTarget: service.target,
        detail: observed.detail,
      });
      return {
        ok: observed.ok,
        attempted: true,
        detail: observed.ok
          ? 'primary Connector recovery completed and the public MCP endpoint is reachable'
          : 'primary Connector recovery completed but the public MCP endpoint did not recover before timeout',
        serviceTarget: service.target,
        verify: observed.verify,
      } satisfies PrimaryConnectorRestartResult;
    },
  );
  if (!locked.acquired) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      serviceTarget: service.target,
      verify: initialLocal,
    };
  }
  return locked.value;
}
