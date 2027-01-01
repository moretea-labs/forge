import { randomUUID } from 'crypto';
import {
  publishRuntimeRelease,
  reconcileFailedRuntimeReleaseActivationAuthority,
  rollbackRuntimeReleaseWithResult,
  type RuntimeDatabaseRollbackDisposition,
  type RuntimeReleaseAuthority,
} from '../root/release-store';
import type { RuntimeReleaseManifest } from '../root/types';
import {
  rollbackStoppedRepoLocalControllerHomeStorage,
  type ControllerHomeStorageMigration,
} from '../../effects/controller-home';
import {
  audit,
  type CommandRunner,
  type RecoveryConfig,
  type RollbackResult,
  type RuntimeReleaseActivationResult,
  type VerifyResult,
} from './recovery-shared';
import { configuredPrimaryRuntimeService, type PrimaryRuntimeServiceOwner } from './primary-service-owners';
import type {
  PrimaryRuntimeRebindStartResult,
  PrimaryRuntimeStoppedTransition,
  RuntimeReleaseActivationGuard,
} from './core-types';

export interface RollbackFailedActivationInput {
  config: RecoveryConfig;
  service: PrimaryRuntimeServiceOwner;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
  runtimeRunning: (config: RecoveryConfig) => boolean;
  verifyLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
  observeLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
  repairConnectorBinding: (
    config: RecoveryConfig,
  ) => Promise<{ ok: boolean; attempted: boolean; noOp?: boolean; detail: string }>;
  stopPrimaryRuntimeForReleaseTransition: (input: {
    config: RecoveryConfig;
    service: PrimaryRuntimeServiceOwner;
    now: () => number;
    wait: (ms: number) => Promise<void>;
    runCommand: CommandRunner;
    runtimeRunning: (config: RecoveryConfig) => boolean;
  }) => Promise<PrimaryRuntimeStoppedTransition>;
  rebindStartAndVerifyPrimaryRuntime: (input: {
    config: RecoveryConfig;
    service: PrimaryRuntimeServiceOwner;
    runCommand: CommandRunner;
    now: () => number;
    wait: (ms: number) => Promise<void>;
    verifyLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
    observeLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
    contractFailureContext: string;
    stopLocallyReadyRuntimeOnFailure: boolean;
    timeoutMs: number;
    successDetail: string;
    afterRuntimeReady: () => Promise<{ ok: boolean; detail: string }>;
  }) => Promise<PrimaryRuntimeRebindStartResult>;
  guard: RuntimeReleaseActivationGuard;
  operationId: string;
  current: RuntimeReleaseAuthority | undefined;
  previousActive: RuntimeReleaseAuthority['active'] | undefined;
  candidateManifest: RuntimeReleaseManifest;
  storageMigration: ControllerHomeStorageMigration | undefined;
}

export async function rollbackFailedRuntimeReleaseActivation(
  input: RollbackFailedActivationInput,
): Promise<RollbackResult> {
  const {
    config,
    service,
    now,
    wait,
    runCommand,
    runtimeRunning,
    verifyLocal,
    observeLocal,
    repairConnectorBinding,
    stopPrimaryRuntimeForReleaseTransition,
    rebindStartAndVerifyPrimaryRuntime,
    guard,
    operationId,
    current,
    previousActive,
    candidateManifest,
    storageMigration,
  } = input;
  const rollbackStop = await stopPrimaryRuntimeForReleaseTransition({
    config,
    service,
    now,
    wait,
    runCommand,
    runtimeRunning,
  });
  if (!rollbackStop.ok) {
    return {
      ok: false,
      detail: rollbackStop.detail
        .replace('primary Runtime', 'candidate Runtime')
        .replace('bounded launchd bootout', 'bounded rollback bootout'),
    };
  }
  try {
    const rollbackOperationId = guard.preserveDatabaseOnFailure
      ? `recovery-activate-runtime-rollback-${Date.now()}-${randomUUID().slice(0, 8)}`
      : operationId;
    let rollbackDatabaseDisposition: RuntimeDatabaseRollbackDisposition | 'preserved_by_guard' = 'preserved_by_guard';
    const physicallyRestored =
      guard.preserveDatabaseOnFailure && previousActive
        ? publishRuntimeRelease(config.controllerHome, previousActive.manifestPath, rollbackOperationId)
        : (() => {
            const rollbackResult = rollbackRuntimeReleaseWithResult(config.controllerHome, rollbackOperationId);
            rollbackDatabaseDisposition = rollbackResult.databaseDisposition;
            return rollbackResult.authority;
          })();
    const restored =
      current && previousActive
        ? reconcileFailedRuntimeReleaseActivationAuthority(
            config.controllerHome,
            current,
            candidateManifest.releaseId,
            rollbackOperationId,
          )
        : physicallyRestored;
    if (storageMigration?.migrated) {
      rollbackStoppedRepoLocalControllerHomeStorage(storageMigration);
      audit(config, 'runtime_controller_home_noindex_migration_rolled_back', {
        serviceTarget: service.target,
        operationId,
        rollbackOperationId,
        logicalHome: storageMigration.logicalHome,
        physicalHome: storageMigration.physicalHome,
      });
    }
    const previousRevision = previousActive?.releaseId ?? '';
    const previousIdentity = previousActive?.artifactIdentity;
    if (
      restored.active.releaseId !== previousRevision ||
      (previousIdentity !== undefined && restored.active.artifactIdentity !== previousIdentity)
    ) {
      throw new Error('RECOVERY_RUNTIME_RELEASE_ROLLBACK_AUTHORITY_MISMATCH');
    }
    let rollbackConnectorBinding: { ok: boolean; attempted: boolean; noOp?: boolean; detail: string } | undefined;
    const restarted = await rebindStartAndVerifyPrimaryRuntime({
      config,
      service,
      runCommand,
      now,
      wait,
      verifyLocal,
      observeLocal,
      contractFailureContext: 'after rollback',
      stopLocallyReadyRuntimeOnFailure: false,
      timeoutMs: configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 60_000,
      successDetail:
        rollbackDatabaseDisposition === 'restored_backup'
          ? 'previous whole-Runtime release and unchanged SQLite backup restored, restarted, rebound, and verified'
          : 'previous Runtime release restored while live SQLite state was preserved, restarted, rebound, and verified',
      afterRuntimeReady: async () => {
        rollbackConnectorBinding = await repairConnectorBinding(config);
        if (rollbackConnectorBinding.ok) return { ok: true, detail: rollbackConnectorBinding.detail };
        audit(config, 'runtime_release_activation_rollback_connector_binding_failed', {
          serviceTarget: service.target,
          operationId,
          rollbackOperationId,
          detail: rollbackConnectorBinding.detail,
        });
        return {
          ok: false,
          detail: `previous persistent Connector binding failed after rollback Runtime readiness: ${rollbackConnectorBinding.detail}`,
        };
      },
    });
    return {
      ok: restarted.ok,
      operationId: rollbackOperationId,
      detail: restarted.detail,
      verify: restarted.verify,
    };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : 'previous whole-Runtime release rollback failed',
    };
  }
}

export async function recoverStoppedRuntimeAfterPublishFailure(
  input: Pick<
    RollbackFailedActivationInput,
    | 'config'
    | 'service'
    | 'now'
    | 'wait'
    | 'runCommand'
    | 'verifyLocal'
    | 'observeLocal'
    | 'repairConnectorBinding'
    | 'rebindStartAndVerifyPrimaryRuntime'
    | 'operationId'
  > & { publishDetail: string },
): Promise<RuntimeReleaseActivationResult> {
  const {
    config,
    service,
    now,
    wait,
    runCommand,
    verifyLocal,
    observeLocal,
    repairConnectorBinding,
    rebindStartAndVerifyPrimaryRuntime,
    operationId,
    publishDetail,
  } = input;
  const restarted = await rebindStartAndVerifyPrimaryRuntime({
    config,
    service,
    runCommand,
    now,
    wait,
    verifyLocal,
    observeLocal,
    contractFailureContext: 'after publish failure',
    stopLocallyReadyRuntimeOnFailure: false,
    timeoutMs: configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 60_000,
    successDetail: 'previous authoritative Runtime restarted, rebound, and verified after publish failure',
    afterRuntimeReady: async () => {
      const binding = await repairConnectorBinding(config);
      return binding.ok
        ? { ok: true, detail: binding.detail }
        : {
            ok: false,
            detail: `previous persistent Connector binding failed after publish-failure Runtime restart: ${binding.detail}`,
          };
    },
  });
  audit(config, 'runtime_release_activation_publish_failed_recovery', {
    serviceTarget: service.target,
    operationId,
    publishDetail,
    restartOk: restarted.ok,
    restartDetail: restarted.detail,
  });
  return {
    ok: false,
    attempted: true,
    detail: restarted.ok
      ? `${publishDetail}; previous authoritative Runtime restarted: ${restarted.detail}`
      : `${publishDetail}; previous authoritative Runtime restart failed: ${restarted.detail}`,
    serviceTarget: service.target,
    operationId,
    rollback: {
      ok: restarted.ok,
      operationId,
      detail: restarted.detail,
      verify: restarted.verify,
    },
    verify: restarted.verify,
  };
}
