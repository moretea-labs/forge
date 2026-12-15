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

import { repairPrimaryConnectorBinding } from './primary-connector-recovery';

async function waitForPrimaryRuntimeState(input: {
  config: RecoveryConfig;
  expectedRunning: boolean;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runtimeRunning: (config: RecoveryConfig) => boolean;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    if (input.runtimeRunning(input.config) === input.expectedRunning) return true;
    await input.wait(500);
  }
  return input.runtimeRunning(input.config) === input.expectedRunning;
}

export async function stopPrimaryRuntimeForReleaseTransition(
  deps: PrimaryRuntimeRecoveryCoreDeps,
  input: {
    config: RecoveryConfig;
    service: PrimaryRuntimeServiceOwner;
    now: () => number;
    wait: (ms: number) => Promise<void>;
    runCommand: CommandRunner;
    runtimeRunning: (config: RecoveryConfig) => boolean;
  },
): Promise<PrimaryRuntimeStoppedTransition> {
  const ownerBeforeStop: RuntimeOwnerRecord | null = readRuntimeOwner(input.config.controllerHome) ?? null;
  const stopped = await stopPrimaryRuntimeServiceOwner(input.service, input.runCommand);
  if (!stopped.ok) return { ok: false, detail: stopped.detail };
  const serviceStopped = await waitForPrimaryRuntimeServiceStopped({
    owner: input.service,
    timeoutMs: 20_000,
    now: input.now,
    wait: input.wait,
    runCommand: input.runCommand,
  });
  if (!serviceStopped) {
    return {
      ok: false,
      detail:
        input.service.platform === 'launchd'
          ? 'primary Runtime launchd service remained loaded or its absence could not be verified after bounded bootout'
          : 'primary Runtime systemd-user service remained active after bounded stop',
    };
  }

  let runtimeStopped = await waitForPrimaryRuntimeState({
    config: input.config,
    expectedRunning: false,
    timeoutMs: 5_000,
    now: input.now,
    wait: input.wait,
    runtimeRunning: input.runtimeRunning,
  });
  if (!runtimeStopped) {
    const orphanTermination = await terminateVerifiedRuntimeOwner(input.config.controllerHome, ownerBeforeStop);
    if (!orphanTermination.ok) {
      return {
        ok: false,
        detail: `primary Runtime owner remained live after service shutdown and bounded identity-verified termination was refused/failed: ${orphanTermination.detail}`,
      };
    }
    runtimeStopped = await waitForPrimaryRuntimeState({
      config: input.config,
      expectedRunning: false,
      timeoutMs: 10_000,
      now: input.now,
      wait: input.wait,
      runtimeRunning: input.runtimeRunning,
    });
    if (!runtimeStopped) {
      return { ok: false, detail: 'primary Runtime owner remained live after verified orphan termination' };
    }
  }

  let portReleased = await waitForPrimaryRuntimePortReleased({
    config: input.config,
    timeoutMs: 20_000,
    now: input.now,
    wait: input.wait,
    runCommand: input.runCommand,
  });
  let staleListenerCleanup: PrimaryRuntimePortCleanupResult | undefined;
  if (!portReleased) {
    staleListenerCleanup = await cleanupVerifiedStalePrimaryRuntimeListener({
      config: input.config,
      uid: input.service.uid,
      now: input.now,
      wait: input.wait,
      runCommand: input.runCommand,
    });
    portReleased = staleListenerCleanup.released;
  }
  if (!portReleased) {
    return {
      ok: false,
      detail: `primary Runtime TCP port remained occupied after bounded ${input.service.platform} stop: ${staleListenerCleanup?.detail ?? 'listener did not release'}`,
      staleListenerCleanup,
    };
  }

  let ownership = reconcileStoppedRuntimeOwnership(input.config.controllerHome);
  if (!ownership.ok) {
    // A Runtime can finish its listener shutdown before its owner process has
    // exited. The service and port fences above make this a safe, bounded
    // orphan-termination point; use the same process-identity proof as the
    // running-state path instead of treating the durable owner as permanent.
    const orphanTermination = await terminateVerifiedRuntimeOwner(input.config.controllerHome, ownerBeforeStop);
    if (!orphanTermination.ok) {
      return {
        ok: false,
        detail: `primary Runtime ownership did not quiesce after bounded ${input.service.platform} stop: ${orphanTermination.detail}`,
        staleListenerCleanup,
      };
    }
    ownership = reconcileStoppedRuntimeOwnership(input.config.controllerHome);
    if (!ownership.ok) {
      return {
        ok: false,
        detail: `primary Runtime ownership did not quiesce after verified orphan termination: ${ownership.detail}`,
        staleListenerCleanup,
      };
    }
  }
  // A corrupt config is reconstructed through the original validated writer
  // only after the Runtime service, listener, and owner are quiescent.
  try {
    readForgeRuntimeServiceConfig(forgeRuntimeServicePaths(input.config.controllerHome).configPath);
  } catch {
    if (
      input.service.platform !== 'launchd' ||
      !restoreRuntimeConfigFromVerifiedLaunchdContract(input.config.controllerHome)
    ) {
      return {
        ok: false,
        detail: 'stopped Runtime config cannot be restored from an exact launchd contract',
        staleListenerCleanup,
      };
    }
  }
  return {
    ok: true,
    detail: `primary Runtime ${input.service.platform} service, owner, and TCP listener are quiescent`,
    staleListenerCleanup,
  };
}

const PRIMARY_RUNTIME_READINESS_POLL_INTERVAL_MS = 250;

export async function observePrimaryRuntimeActivationReadiness(
  deps: PrimaryRuntimeRecoveryCoreDeps,
  config: RecoveryConfig,
): Promise<VerifyResult> {
  const { releaseAuthority, releaseEvidence } = deps;
  const observation = observeRuntimeStatus(config.controllerHome);
  const authority = releaseAuthority(config);
  const active = releaseEvidence(config.controllerHome, authority?.active, authority);
  const previous = releaseEvidence(config.controllerHome, authority?.previous, authority);
  const runtimeHealthy = observation.running && observation.ready && !observation.stale;
  const coherent = Boolean(
    authority &&
      active &&
      observation.snapshot?.releaseId === active.revision &&
      observation.snapshot?.artifactIdentity === active.artifactIdentity &&
      authority.active.workerProtocolVersion === active.workerProtocolVersion,
  );
  const probes: VerifyResult['probes'] = {
    runtime_status: {
      ok: observation.running && !observation.stale,
      detail: observation.running
        ? observation.stale
          ? 'canonical Runtime status is stale'
          : 'canonical Runtime owner is live'
        : 'canonical Runtime is not running',
    },
  };
  const endpoint = observation.snapshot?.endpoint;
  probes.active_gateway = endpoint
    ? await probe(createRecoveryHttpTransport(config.controllerHome), runtimeHealthEndpoint(endpoint), 750)
    : { ok: false, detail: 'canonical Runtime endpoint is unavailable' };
  return {
    ok: Boolean(runtimeHealthy && coherent && probes.active_gateway.ok),
    at: new Date().toISOString(),
    runtime: {
      ok: runtimeHealthy,
      running: observation.running,
      ready: observation.ready,
      stale: observation.stale,
      reasonCodes: [...observation.reasonCodes],
    },
    releases: { active, previous, coherent },
    probes,
  };
}

async function waitForPrimaryRuntimeRecoveryHealth(input: {
  config: RecoveryConfig;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  observeLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
}): Promise<VerifyResult> {
  const deadline = input.now() + input.timeoutMs;
  let observed = await input.observeLocal(input.config);
  while (!observed.ok && input.now() < deadline) {
    await input.wait(PRIMARY_RUNTIME_READINESS_POLL_INTERVAL_MS);
    observed = await input.observeLocal(input.config);
  }
  return observed;
}

export async function verifyPrimaryRuntimeAfterStart(
  deps: PrimaryRuntimeRecoveryCoreDeps,
  input: {
    config: RecoveryConfig;
    timeoutMs: number;
    now: () => number;
    wait: (ms: number) => Promise<void>;
    verifyLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
    observeLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
  },
): Promise<VerifyResult> {
  const readiness = await waitForPrimaryRuntimeRecoveryHealth({
    config: input.config,
    timeoutMs: input.timeoutMs,
    now: input.now,
    wait: input.wait,
    observeLocal: input.observeLocal ?? input.verifyLocal,
  });
  if (!readiness.ok) return readiness;
  // Readiness convergence is intentionally cheap. The acceptance gate remains
  // one strict whole-Runtime verification after the bounded observation phase.
  return input.verifyLocal(input.config);
}

export async function rebindStartAndVerifyPrimaryRuntime(
  deps: PrimaryRuntimeRecoveryCoreDeps,
  input: {
    config: RecoveryConfig;
    service: PrimaryRuntimeServiceOwner;
    runCommand: CommandRunner;
    now: () => number;
    wait: (ms: number) => Promise<void>;
    verifyLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
    observeLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
    ensureRuntimeLaunchContract?: (controllerHome: string) => void;
    beforeStart?: () => void;
    afterRuntimeReady?: () => Promise<{ ok: boolean; detail: string }>;
    contractFailureContext?: string;
    stopLocallyReadyRuntimeOnFailure?: boolean;
    timeoutMs: number;
    successDetail: string;
  },
): Promise<PrimaryRuntimeRebindStartResult> {
  try {
    if (input.service.platform === 'launchd') {
      const ensureRuntimeLaunchContract =
        input.ensureRuntimeLaunchContract ??
        ((controllerHome: string) => {
          ensureForgeRuntimeLaunchAgentContract({ controllerHome, installUserLaunchAgent: true });
        });
      ensureRuntimeLaunchContract(input.config.controllerHome);
    } else {
      const unitPath = writePackageRuntimeSystemdUserService(input.config.controllerHome);
      if (resolve(unitPath) !== resolve(input.service.unitPath!)) {
        throw new Error('canonical package Runtime systemd-user unit path changed during Recovery rebind');
      }
      for (const args of [
        ['--user', 'daemon-reload'],
        ['--user', 'enable', input.service.unitName!],
      ]) {
        const result = await input.runCommand('systemctl', args, 15_000);
        if (!result.ok)
          throw new Error(`systemctl ${args.join(' ')} failed: ${result.stderr || result.stdout || result.status}`);
      }
    }
  } catch (error) {
    const manager = input.service.platform === 'launchd' ? 'launchd' : 'systemd-user';
    return {
      ok: false,
      detail: `primary Runtime ${manager} contract rebuild failed ${input.contractFailureContext ?? 'after release transition'}: ${error instanceof Error ? error.message : String(error)}`,
      verify: await input.verifyLocal(input.config),
    };
  }

  try {
    input.beforeStart?.();
  } catch (error) {
    return {
      ok: false,
      detail: `release transition pre-start preparation failed: ${error instanceof Error ? error.message : String(error)}`,
      verify: await input.verifyLocal(input.config),
    };
  }

  const started = await ensurePrimaryRuntimeServiceStarted(input.service, input.runCommand, 'start');
  if (!started.ok) {
    return { ok: false, detail: started.detail, verify: await input.verifyLocal(input.config) };
  }
  const observeLocal = input.observeLocal ?? input.verifyLocal;
  const runtimeOnlyConfig: RecoveryConfig = input.afterRuntimeReady
    ? {
        ...input.config,
        publicMcpUrl: undefined,
        primaryConnectorService: undefined,
        primaryPublicTunnelService: undefined,
      }
    : input.config;
  const runtimeHealth = await waitForPrimaryRuntimeRecoveryHealth({
    config: runtimeOnlyConfig,
    timeoutMs: input.timeoutMs,
    now: input.now,
    wait: input.wait,
    observeLocal,
  });
  if (!runtimeHealth.ok) {
    await stopPrimaryRuntimeServiceOwner(input.service, input.runCommand);
    return {
      ok: false,
      detail: input.afterRuntimeReady
        ? 'release transition candidate Runtime did not reach local readiness before Connector rebinding'
        : 'release transition candidate Runtime did not reach local readiness',
      verify: runtimeHealth,
    };
  }
  if (input.afterRuntimeReady) {
    const postReady = await input.afterRuntimeReady();
    if (!postReady.ok) {
      if (input.stopLocallyReadyRuntimeOnFailure !== false) {
        await stopPrimaryRuntimeServiceOwner(input.service, input.runCommand);
      }
      return {
        ok: false,
        detail:
          input.stopLocallyReadyRuntimeOnFailure === false
            ? `${postReady.detail}; locally ready restored Runtime left running for bounded Connector recovery`
            : postReady.detail,
        verify: await input.verifyLocal(input.config),
      };
    }
  }
  // Readiness has converged and any Connector rebind has completed. Strict
  // acceptance runs once here; there is no second readiness polling phase.
  const verify = await input.verifyLocal(input.config);
  if (verify.ok) return { ok: true, detail: input.successDetail, verify };
  if (input.stopLocallyReadyRuntimeOnFailure !== false) {
    await stopPrimaryRuntimeServiceOwner(input.service, input.runCommand);
  }
  return {
    ok: false,
    detail:
      input.stopLocallyReadyRuntimeOnFailure === false
        ? 'restored known-good Runtime reached local readiness but failed whole-Runtime verification; service remains running for bounded Connector recovery'
        : 'release transition started a Runtime that failed whole-Runtime verification; service was stopped to prevent a restart loop',
    verify,
  };
}
