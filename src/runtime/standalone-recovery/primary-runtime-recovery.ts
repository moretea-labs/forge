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
import {
  observePrimaryRuntimeActivationReadiness,
  rebindStartAndVerifyPrimaryRuntime,
  stopPrimaryRuntimeForReleaseTransition,
  verifyPrimaryRuntimeAfterStart,
} from './primary-runtime-transition';
export {
  activePackageConnectorReleaseBinding,
  repairPrimaryConnectorBinding,
  resolveRecoveryPackageConnectorExecutable,
  restartPrimaryConnectorImpl,
} from './primary-connector-recovery';
export {
  observePrimaryRuntimeActivationReadiness,
  rebindStartAndVerifyPrimaryRuntime,
  stopPrimaryRuntimeForReleaseTransition,
  verifyPrimaryRuntimeAfterStart,
} from './primary-runtime-transition';

export async function restartPrimaryRuntimeImpl(
  deps: PrimaryRuntimeRecoveryCoreDeps,
  config: RecoveryConfig,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
): Promise<PrimaryRuntimeRestartResult> {
  const { recoveryBusyDetail, releaseAuthority, verifyLocalRuntime, verifyRecoveryPreflight, withLock } = deps;
  const verifyLocal = dependencies.verifyLocal ?? verifyLocalRuntime;
  const observeLocal =
    dependencies.observeLocal ??
    (dependencies.verifyLocal
      ? dependencies.verifyLocal
      : (cfg: RecoveryConfig) => observePrimaryRuntimeActivationReadiness(deps, cfg));
  const initial = await verifyRecoveryPreflight(config, observeLocal, verifyLocal);
  const forceHealthyRestart = dependencies.forceHealthyRestart === true;
  if (initial.ok && !forceHealthyRestart)
    return {
      ok: true,
      attempted: false,
      noOp: true,
      detail: 'Canonical Forge Runtime is already healthy',
      verify: initial,
    };
  const platform = dependencies.platform ?? process.platform;
  const uid = await (dependencies.currentUid ?? currentUid)();
  const service = primaryRuntimeServiceOwner(config, platform, uid);
  if (!service) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `primary Forge Runtime ${configuredPrimaryRuntimeService(config, platform).platform} service is not installed for ${platform}`,
      verify: initial,
    };
  }
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const locked = await withLock(
    config,
    { action: 'restart_primary_runtime', requestId: dependencies.requestId },
    async () => {
      const before = await verifyRecoveryPreflight(config, observeLocal, verifyLocal);
      if (before.ok && !forceHealthyRestart)
        return {
          ok: true,
          attempted: false,
          noOp: true,
          detail: 'Canonical Forge Runtime recovered before restart',
          serviceTarget: service.target,
          verify: before,
        } satisfies PrimaryRuntimeRestartResult;
      const authority = releaseAuthority(config);
      if (
        (dependencies.expectedAuthorityRevision !== undefined &&
          authority?.revision !== dependencies.expectedAuthorityRevision) ||
        (dependencies.expectedActiveReleaseId !== undefined &&
          authority?.active.releaseId !== dependencies.expectedActiveReleaseId)
      ) {
        const detail = `RECOVERY_RUNTIME_RESTART_STALE_AUTHORITY: expected revision ${dependencies.expectedAuthorityRevision ?? 'unspecified'}, release ${dependencies.expectedActiveReleaseId ?? 'unspecified'}; observed ${authority?.revision ?? 'none'}, release ${authority?.active.releaseId ?? 'none'}`;
        audit(config, 'primary_runtime_restart_stale_authority', {
          requestId: dependencies.requestId,
          expectedAuthorityRevision: dependencies.expectedAuthorityRevision,
          expectedActiveReleaseId: dependencies.expectedActiveReleaseId,
          observedAuthorityRevision: authority?.revision,
          observedActiveReleaseId: authority?.active.releaseId,
        });
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          serviceTarget: service.target,
          verify: before,
        } satisfies PrimaryRuntimeRestartResult;
      }
      if (forceHealthyRestart && dependencies.expectedRuntimeInstanceId !== undefined) {
        const observedInstance = observeRuntimeStatus(config.controllerHome).snapshot?.runtimeInstanceId;
        if (observedInstance !== dependencies.expectedRuntimeInstanceId) {
          const detail = `RECOVERY_RUNTIME_RESTART_STALE_INSTANCE: expected ${dependencies.expectedRuntimeInstanceId}, observed ${observedInstance ?? 'none'}`;
          audit(config, 'primary_runtime_restart_stale_instance', {
            requestId: dependencies.requestId,
            expectedRuntimeInstanceId: dependencies.expectedRuntimeInstanceId,
            observedRuntimeInstanceId: observedInstance,
          });
          return {
            ok: false,
            attempted: false,
            noOp: true,
            detail,
            serviceTarget: service.target,
            verify: before,
          } satisfies PrimaryRuntimeRestartResult;
        }
      }
      const runCommand = dependencies.runCommand ?? command;
      const runtimeRunning =
        dependencies.runtimeRunning ?? ((value: RecoveryConfig) => observeRuntimeStatus(value.controllerHome).running);
      const stopped = await stopPrimaryRuntimeForReleaseTransition(deps, {
        config,
        service,
        now,
        wait,
        runCommand,
        runtimeRunning,
      });
      if (!stopped.ok) {
        audit(config, 'primary_runtime_restart_quiescence_failed', {
          requestId: dependencies.requestId,
          serviceTarget: service.target,
          detail: stopped.detail,
        });
        return {
          ok: false,
          attempted: true,
          detail: stopped.detail,
          serviceTarget: service.target,
          verify: before,
        } satisfies PrimaryRuntimeRestartResult;
      }
      const activeAuthority = releaseAuthority(config);
      if (activeAuthority) {
        const repairConnectorBinding =
          dependencies.repairPrimaryConnectorBinding ??
          ((value: RecoveryConfig) => repairPrimaryConnectorBinding(value, platform));
        const rebound = await rebindStartAndVerifyPrimaryRuntime(deps, {
          config,
          service,
          runCommand,
          now,
          wait,
          verifyLocal,
          observeLocal,
          ensureRuntimeLaunchContract: dependencies.ensureRuntimeLaunchContract,
          contractFailureContext: 'before restart',
          timeoutMs: configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 30_000,
          successDetail: 'Canonical Forge Runtime restarted and passed whole-Runtime verification',
          afterRuntimeReady: async () => {
            const connector = await repairConnectorBinding(config);
            return connector.ok
              ? { ok: true, detail: connector.detail }
              : {
                  ok: false,
                  detail: `persistent Connector binding failed after Runtime readiness: ${connector.detail}`,
                };
          },
        });
        if (rebound.ok) {
          audit(config, 'primary_runtime_restart_succeeded', {
            requestId: dependencies.requestId,
            serviceTarget: service.target,
            release: rebound.verify.releases.active?.revision,
            launchContractRebound: true,
          });
          return {
            ok: true,
            attempted: true,
            detail: rebound.detail,
            serviceTarget: service.target,
            verify: rebound.verify,
          } satisfies PrimaryRuntimeRestartResult;
        }
        audit(config, 'primary_runtime_restart_unverified', {
          requestId: dependencies.requestId,
          serviceTarget: service.target,
          reasonCodes: rebound.verify.runtime.reasonCodes,
          detail: rebound.detail,
          launchContractRebound: true,
        });
        return {
          ok: false,
          attempted: true,
          detail: rebound.detail,
          serviceTarget: service.target,
          verify: rebound.verify,
        } satisfies PrimaryRuntimeRestartResult;
      }
      const started = await ensurePrimaryRuntimeServiceStarted(service, runCommand, 'restart');
      if (!started.ok) {
        audit(config, 'primary_runtime_restart_failed', {
          requestId: dependencies.requestId,
          serviceTarget: service.target,
          detail: started.detail,
        });
        return {
          ok: false,
          attempted: true,
          detail: started.detail,
          serviceTarget: service.target,
          verify: before,
        } satisfies PrimaryRuntimeRestartResult;
      }
      const after = await verifyPrimaryRuntimeAfterStart(deps, {
        config,
        timeoutMs: configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 30_000,
        now,
        wait,
        verifyLocal,
        observeLocal,
      });
      if (after.ok) {
        audit(config, 'primary_runtime_restart_succeeded', {
          requestId: dependencies.requestId,
          serviceTarget: service.target,
          release: after.releases.active?.revision,
        });
        return {
          ok: true,
          attempted: true,
          detail: 'Canonical Forge Runtime restarted and passed whole-Runtime verification',
          serviceTarget: service.target,
          verify: after,
        } satisfies PrimaryRuntimeRestartResult;
      }
      audit(config, 'primary_runtime_restart_unverified', {
        requestId: dependencies.requestId,
        serviceTarget: service.target,
        reasonCodes: after.runtime.reasonCodes,
      });
      return {
        ok: false,
        attempted: true,
        detail: 'Canonical Forge Runtime restarted but did not pass whole-Runtime verification before timeout',
        serviceTarget: service.target,
        verify: after,
      } satisfies PrimaryRuntimeRestartResult;
    },
  );
  if (!locked.acquired)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      serviceTarget: service.target,
      verify: initial,
    };
  return locked.value;
}

export async function recoverPrimaryRuntimeImpl(
  deps: PrimaryRuntimeRecoveryCoreDeps,
  config: RecoveryConfig,
  reason = 'watchdog exhausted bounded primary Runtime restarts',
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
): Promise<PrimaryRuntimeRecoveryResult> {
  const {
    recoveryBusyDetail,
    releaseAuthority,
    rollbackConfiguredRuntimeReleaseSession,
    rollbackPreviousLocked,
    verifyLocalRuntime,
    verifyRecoveryPreflight,
    withLock,
  } = deps;
  const verifyLocal = dependencies.verifyLocal ?? verifyLocalRuntime;
  const observeLocal =
    dependencies.observeLocal ??
    (dependencies.verifyLocal
      ? dependencies.verifyLocal
      : (cfg: RecoveryConfig) => observePrimaryRuntimeActivationReadiness(deps, cfg));
  const initial = await verifyRecoveryPreflight(config, observeLocal, verifyLocal);
  if (initial.ok)
    return {
      ok: true,
      attempted: false,
      noOp: true,
      detail: 'Canonical Forge Runtime recovered before rollback',
      verify: initial,
    };

  const releaseAuthoritySnapshot = releaseAuthority(config);
  if (releaseAuthoritySnapshot) {
    const inventory = listCompleteReleaseSessions(config.controllerHome);
    if (inventory.invalidSessionFiles.length > 0) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `RELEASE_SESSION_INVENTORY_INCOMPLETE: invalid=${inventory.invalidSessionFiles.join(',') || 'none'}`,
        verify: initial,
      };
    }
    const matching = inventory.sessions.filter(
      (session) =>
        ['cutover_attempting', 'cutover_committed', 'soaking'].includes(session.phase) &&
        session.transaction &&
        session.candidateRelease?.releaseId === releaseAuthoritySnapshot.active.releaseId &&
        session.candidateRelease.artifactIdentity === releaseAuthoritySnapshot.active.artifactIdentity,
    );
    if (matching.length > 1) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `RELEASE_SESSION_MULTIPLE_ACTIVE_FOR_RUNTIME: ${matching.map((session) => session.sessionId).join(',')}`,
        verify: initial,
      };
    }
    const session = matching[0];
    if (session) {
      const sessionRollback = await rollbackConfiguredRuntimeReleaseSession(
        config,
        session.sessionId,
        dependencies,
        `recover-primary-runtime:${session.transaction!.operationId}`,
      );
      const after = await verifyLocal(config);
      const rollback: RollbackResult = {
        ok: sessionRollback.ok,
        ...(sessionRollback.noOp === true ? { noOp: true } : {}),
        detail: sessionRollback.detail,
        verify: after,
      };
      return {
        ok: sessionRollback.ok,
        attempted: sessionRollback.attempted,
        ...(sessionRollback.noOp === true ? { noOp: true } : {}),
        detail: sessionRollback.detail,
        rollback,
        verify: after,
      };
    }
  }

  const platform = dependencies.platform ?? process.platform;
  const uid = await (dependencies.currentUid ?? currentUid)();
  const service = primaryRuntimeServiceOwner(config, platform, uid);
  if (!service) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `primary Forge Runtime ${configuredPrimaryRuntimeService(config, platform).platform} service is not installed for ${platform}`,
      verify: initial,
    };
  }
  const runCommand = dependencies.runCommand ?? command;
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const runtimeRunning =
    dependencies.runtimeRunning ?? ((value: RecoveryConfig) => observeRuntimeStatus(value.controllerHome).running);
  const locked = await withLock(config, { action: 'recover_primary_runtime' }, async () => {
    const before = await verifyRecoveryPreflight(config, observeLocal, verifyLocal);
    if (before.ok)
      return {
        ok: true,
        attempted: false,
        noOp: true,
        detail: 'Canonical Forge Runtime recovered before rollback',
        serviceTarget: service.target,
        verify: before,
      } satisfies PrimaryRuntimeRecoveryResult;

    const stopped = await stopPrimaryRuntimeForReleaseTransition(deps, {
      config,
      service,
      now,
      wait,
      runCommand,
      runtimeRunning,
    });
    if (!stopped.ok) {
      const action = stopped.detail.startsWith('primary Runtime bootout failed')
        ? 'primary_runtime_recovery_stop_failed'
        : 'primary_runtime_recovery_stop_unverified';
      audit(config, action, {
        serviceTarget: service.target,
        detail: stopped.detail,
        pid: stopped.staleListenerCleanup?.pid,
      });
      return {
        ok: false,
        attempted: true,
        detail: stopped.detail,
        serviceTarget: service.target,
        verify: await verifyLocal(config),
      } satisfies PrimaryRuntimeRecoveryResult;
    }
    if (stopped.staleListenerCleanup?.cleaned) {
      audit(config, 'primary_runtime_recovery_stale_listener_cleaned', {
        serviceTarget: service.target,
        pid: stopped.staleListenerCleanup.pid,
        signal: stopped.staleListenerCleanup.signal,
        detail: stopped.staleListenerCleanup.detail,
      });
    }

    const rollback = await rollbackPreviousLocked(config, reason);
    if (!rollback.ok) {
      audit(config, 'primary_runtime_recovery_rollback_failed', {
        serviceTarget: service.target,
        detail: rollback.detail,
      });
      return {
        ok: false,
        attempted: true,
        detail: rollback.detail,
        serviceTarget: service.target,
        rollback,
        verify: rollback.verify ?? (await verifyLocal(config)),
      } satisfies PrimaryRuntimeRecoveryResult;
    }

    const restarted = await rebindStartAndVerifyPrimaryRuntime(deps, {
      config,
      service,
      runCommand,
      now,
      wait,
      verifyLocal,
      observeLocal,
      ensureRuntimeLaunchContract: dependencies.ensureRuntimeLaunchContract,
      contractFailureContext: 'after rollback',
      timeoutMs: configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 45_000,
      successDetail: 'previous whole-Runtime release and SQLite backup restored, restarted, and verified',
    });
    if (restarted.ok) {
      audit(config, 'primary_runtime_recovery_succeeded', {
        serviceTarget: service.target,
        rollbackOperationId: rollback.operationId,
        restoredRelease: restarted.verify.releases.active?.revision,
      });
      return {
        ok: true,
        attempted: true,
        detail: restarted.detail,
        serviceTarget: service.target,
        rollback,
        verify: restarted.verify,
      } satisfies PrimaryRuntimeRecoveryResult;
    }
    const contractFailure = /^primary Runtime (launchd|systemd-user) contract rebuild failed/.test(restarted.detail);
    audit(
      config,
      contractFailure ? 'primary_runtime_recovery_service_contract_failed' : 'primary_runtime_recovery_unverified',
      {
        serviceTarget: service.target,
        rollbackOperationId: rollback.operationId,
        detail: restarted.detail,
        reasonCodes: restarted.verify.runtime.reasonCodes,
      },
    );
    return {
      ok: false,
      attempted: true,
      detail: restarted.detail,
      serviceTarget: service.target,
      rollback,
      verify: restarted.verify,
    } satisfies PrimaryRuntimeRecoveryResult;
  });
  if (!locked.acquired)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      serviceTarget: service.target,
      verify: initial,
    };
  return locked.value;
}
