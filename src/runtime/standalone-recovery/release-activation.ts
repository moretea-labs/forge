import { sleep } from './release-session-helpers';
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { observeRuntimeStatus } from '../root/status';
import { runtimeReleaseTreeSha256 } from '../root/release-materialize';
import type { RuntimeReleaseManifest } from '../root/types';
import {
  readReleaseSession,
  recordReleaseSessionTransaction,
  releaseSessionSourceRepositoryId,
  type ReleaseSession,
} from '../release/release-session';
import {
  prepareRuntimeReleaseDatabaseBackup,
  protectRuntimeReleaseAuthority,
  publishRuntimeRelease,
  readRuntimeReleaseAuthority,
  type RuntimeReleaseAuthority,
} from '../root/release-store';
import {
  migrateStoppedRepoLocalControllerHomeStorage,
  repoLocalControllerHomeStorageNeedsMigration,
  type ControllerHomeStorageMigration,
} from '../../effects/controller-home';
import {
  audit,
  command,
  type RecoveryConfig,
  type RecoveryLock,
  type ReleaseEvidence,
  type RuntimePinStore,
  type RuntimeReleaseActivationResult,
} from './recovery-shared';
import { currentUid } from './launchd-port-control';
import {
  configuredPrimaryRuntimeService,
  primaryRuntimeServiceContractMatches,
  primaryRuntimeServiceOwner,
} from './primary-service-owners';
import type {
  PrimaryRuntimeRecoveryDependencies,
  ReleaseActivationCoreDeps,
  RuntimeReleaseActivationGuard,
} from './core-types';
import {
  assertStableReleaseSessionIdentityCurrent,
  runtimeBehaviorEquivalent,
  validateRuntimeReleaseCandidate,
} from './release-source-staging';
import {
  recoverStoppedRuntimeAfterPublishFailure,
  rollbackFailedRuntimeReleaseActivation,
} from './release-activation-rollback';
export {
  allocateCandidateLoopbackPort,
  assertStableReleaseSessionIdentityCurrent,
  candidateControllerHomeForSession,
  configuredRuntimeReleaseSourceStateImpl,
  resolveRuntimeReleaseSourceSelection,
  sameStableReleaseSessionIdentity,
  stableReleaseSessionIdentity,
  stageConfiguredRuntimeReleaseImpl,
  validateRuntimeReleaseCandidate,
} from './release-source-staging';

export async function activateRuntimeReleaseInternal(
  deps: ReleaseActivationCoreDeps,
  config: RecoveryConfig,
  candidateManifestPath: string,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  guard: RuntimeReleaseActivationGuard = {},
  heldRecoveryLock?: RecoveryLock,
): Promise<RuntimeReleaseActivationResult> {
  const {
    liveRecoveryMutationLock,
    observePrimaryRuntimeActivationReadiness,
    rebindStartAndVerifyPrimaryRuntime,
    recoveryBusyDetail,
    releaseAuthority,
    repairPrimaryConnectorBinding,
    runtimePin,
    stopPrimaryRuntimeForReleaseTransition,
    verifyLocalRuntime,
    verifyStableRuntime,
    withLock,
  } = deps;
  let candidate: { manifest: RuntimeReleaseManifest; releaseRoot: string; manifestPath: string };
  try {
    candidate = validateRuntimeReleaseCandidate(config, candidateManifestPath, guard.expectedSourceRepositoryId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'runtime release candidate validation failed';
    audit(config, 'runtime_release_activation_candidate_invalid', {
      detail,
      ...(guard.requestId ? { requestId: guard.requestId } : {}),
    });
    return { ok: false, attempted: false, noOp: true, detail };
  }
  const expectedSourceRevision = guard.expectedSourceRevision?.trim();
  if (
    candidate.manifest.deploymentScope === 'portable' &&
    !guard.requiredPinnedReleaseRevision &&
    !guard.releaseSessionId?.trim() &&
    !expectedSourceRevision
  ) {
    return { ok: false, attempted: false, noOp: true, detail: 'RUNTIME_RELEASE_EXPECTED_SOURCE_REVISION_REQUIRED' };
  }
  if (expectedSourceRevision) {
    if (!/^[a-f0-9]{40}$/i.test(expectedSourceRevision)) {
      return { ok: false, attempted: false, noOp: true, detail: 'RUNTIME_RELEASE_EXPECTED_SOURCE_REVISION_INVALID' };
    }
    if (candidate.manifest.sourceCommit !== expectedSourceRevision) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `RUNTIME_RELEASE_SOURCE_REVISION_MISMATCH: expected ${expectedSourceRevision}, got ${candidate.manifest.sourceCommit}`,
      };
    }
  }
  const expectedSourceRepositoryId = guard.expectedSourceRepositoryId?.trim();
  if (
    candidate.manifest.deploymentScope === 'portable' &&
    !guard.requiredPinnedReleaseRevision &&
    !guard.releaseSessionId?.trim() &&
    !expectedSourceRepositoryId
  ) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'RUNTIME_RELEASE_EXPECTED_SOURCE_REPOSITORY_ID_REQUIRED',
    };
  }
  if (expectedSourceRepositoryId && !/^repo_[A-Za-z0-9_-]+$/.test(expectedSourceRepositoryId)) {
    return { ok: false, attempted: false, noOp: true, detail: 'RUNTIME_RELEASE_EXPECTED_SOURCE_REPOSITORY_ID_INVALID' };
  }
  if (
    candidate.manifest.deploymentScope === 'portable' &&
    !guard.requiredPinnedReleaseRevision &&
    guard.releaseSessionId?.trim()
  ) {
    const releaseSessionId = guard.releaseSessionId.trim();
    let session: ReleaseSession | undefined;
    try {
      session = readReleaseSession(config.controllerHome, releaseSessionId);
    } catch {
      session = undefined;
    }
    if (!session) {
      return { ok: false, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
    }
    if (session.phase !== 'cutover_attempting') {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `RELEASE_SESSION_NOT_CUTOVER_ATTEMPTING: ${session.phase}`,
      };
    }
    if (resolve(session.stable.controllerHome) !== resolve(config.controllerHome)) {
      return { ok: false, attempted: false, noOp: true, detail: 'RELEASE_SESSION_STABLE_LANE_MISMATCH' };
    }
    const bound = session.candidateRelease;
    if (!bound) {
      return { ok: false, attempted: false, noOp: true, detail: 'RELEASE_SESSION_CANDIDATE_RELEASE_REQUIRED' };
    }
    const observedManifestSha256 = createHash('sha256').update(readFileSync(candidate.manifestPath)).digest('hex');
    const observedTreeSha256 = runtimeReleaseTreeSha256(candidate.releaseRoot);
    if (
      bound.releaseId !== candidate.manifest.releaseId ||
      bound.artifactIdentity !== candidate.manifest.artifactIdentity ||
      bound.manifestSha256 !== observedManifestSha256 ||
      bound.treeSha256 !== observedTreeSha256 ||
      session.sourceRevision !== candidate.manifest.sourceCommit ||
      releaseSessionSourceRepositoryId(session) !== candidate.manifest.sourceRepositoryId
    ) {
      return { ok: false, attempted: false, noOp: true, detail: 'RELEASE_SESSION_CANDIDATE_IDENTITY_MISMATCH' };
    }
    try {
      assertStableReleaseSessionIdentityCurrent(config, session.stableRelease, releaseAuthority);
    } catch (error) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: error instanceof Error ? error.message : String(error),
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
      verify: await verifyStableRuntime(config),
    };
  }
  const runCommand = dependencies.runCommand ?? command;
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const runtimeRunning =
    dependencies.runtimeRunning ?? ((value: RecoveryConfig) => observeRuntimeStatus(value.controllerHome).running);
  const verifyLocal = dependencies.verifyLocal ?? verifyLocalRuntime;
  const observeLocal =
    dependencies.observeLocal ??
    (dependencies.verifyLocal ? dependencies.verifyLocal : observePrimaryRuntimeActivationReadiness);
  const repairConnectorBinding =
    dependencies.repairPrimaryConnectorBinding ??
    ((value: RecoveryConfig) => repairPrimaryConnectorBinding(value, platform));
  const operationId = `recovery-activate-runtime-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const lockRequestId = guard.requestId?.trim() || operationId;
  const activateUnderRecoveryAuthority = async () => {
    // Re-read authority only after acquiring the mutation lock. A caller may
    // have selected its candidate before another activation completed; stale
    // decisions must fail before bootout/publish rather than overwrite the newer
    // active release.
    const current = releaseAuthority(config);
    const previousActive = current?.active;
    if (guard.requiredPinnedReleaseRevision) {
      const pinned = runtimePin(config)?.release;
      if (
        !pinned ||
        pinned.revision !== guard.requiredPinnedReleaseRevision ||
        pinned.revision !== candidate.manifest.releaseId
      ) {
        const detail = `RUNTIME_PIN_AUTHORITY_CHANGED: expected ${guard.requiredPinnedReleaseRevision}, observed ${pinned?.revision ?? 'none'}`;
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          operationId,
        } satisfies RuntimeReleaseActivationResult;
      }
    }
    const expectedRevision = guard.expectedAuthorityRevision;
    const expectedActiveReleaseId =
      typeof guard.expectedActiveReleaseId === 'string'
        ? guard.expectedActiveReleaseId.trim()
        : guard.expectedActiveReleaseId;
    const authorityRevisionStale =
      expectedRevision !== undefined &&
      (expectedRevision === null ? current !== undefined : current?.revision !== expectedRevision);
    const activeReleaseStale =
      expectedActiveReleaseId !== undefined &&
      (expectedActiveReleaseId === null
        ? current?.active !== undefined
        : current?.active.releaseId !== expectedActiveReleaseId);
    const requestedCandidateAlreadyActive = Boolean(
      current &&
        current.active.releaseId === candidate.manifest.releaseId &&
        current.active.artifactIdentity === candidate.manifest.artifactIdentity &&
        resolve(current.active.manifestPath) === resolve(candidate.manifestPath),
    );
    if ((authorityRevisionStale || activeReleaseStale) && requestedCandidateAlreadyActive) {
      const verify = await verifyLocal(config);
      audit(config, 'runtime_release_activation_reconciled_active', {
        operationId,
        requestId: lockRequestId,
        candidateRevision: candidate.manifest.releaseId,
        expectedAuthorityRevision: expectedRevision,
        observedAuthorityRevision: current?.revision,
        expectedActiveReleaseId,
        observedActiveReleaseId: current?.active.releaseId,
        ok: verify.ok,
      });
      return {
        ok: verify.ok,
        attempted: false,
        noOp: true,
        detail: verify.ok
          ? 'requested exact Runtime release is already active after the caller observation; stale activation replay reconciled without another mutation'
          : 'requested exact Runtime release is already active after the caller observation, but local Runtime verification is not healthy',
        operationId,
        verify,
      } satisfies RuntimeReleaseActivationResult;
    }
    if (authorityRevisionStale) {
      const detail = `RUNTIME_RELEASE_ACTIVATION_STALE_BASE: expected authority revision ${expectedRevision}, observed ${current?.revision ?? 'none'}`;
      audit(config, 'runtime_release_activation_stale_base', {
        operationId,
        requestId: lockRequestId,
        candidateRevision: candidate.manifest.releaseId,
        expectedAuthorityRevision: expectedRevision,
        observedAuthorityRevision: current?.revision,
        expectedActiveReleaseId,
        observedActiveReleaseId: current?.active.releaseId,
      });
      return { ok: false, attempted: false, noOp: true, detail, operationId } satisfies RuntimeReleaseActivationResult;
    }
    if (activeReleaseStale) {
      const detail = `RUNTIME_RELEASE_ACTIVATION_STALE_BASE: expected active release ${expectedActiveReleaseId}, observed ${current?.active.releaseId ?? 'none'}`;
      audit(config, 'runtime_release_activation_stale_base', {
        operationId,
        requestId: lockRequestId,
        candidateRevision: candidate.manifest.releaseId,
        expectedAuthorityRevision: expectedRevision,
        observedAuthorityRevision: current?.revision,
        expectedActiveReleaseId,
        observedActiveReleaseId: current?.active.releaseId,
      });
      return { ok: false, attempted: false, noOp: true, detail, operationId } satisfies RuntimeReleaseActivationResult;
    }
    let storageMigrationRequired = false;
    try {
      storageMigrationRequired = repoLocalControllerHomeStorageNeedsMigration(config.controllerHome, platform);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Controller Home storage migration preflight failed';
      audit(config, 'runtime_release_activation_storage_preflight_failed', {
        operationId,
        requestId: lockRequestId,
        detail,
      });
      return { ok: false, attempted: false, noOp: true, detail, operationId } satisfies RuntimeReleaseActivationResult;
    }
    if (current && current.active.releaseId === candidate.manifest.releaseId) {
      if (storageMigrationRequired) {
        const detail =
          'CONTROLLER_HOME_STORAGE_MIGRATION_REQUIRES_STAGED_RELEASE: stage a fresh immutable Runtime release so Recovery can migrate storage inside the activation transaction';
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          operationId,
        } satisfies RuntimeReleaseActivationResult;
      }
      return {
        ok: (await repairConnectorBinding(config)).ok,
        attempted: false,
        noOp: true,
        detail:
          'requested Runtime release is already the active whole-Runtime release; its persistent Connector binding was reconciled',
        operationId,
        verify: await verifyLocal(config),
      } satisfies RuntimeReleaseActivationResult;
    }
    if (current) {
      const behaviorEquivalent = runtimeBehaviorEquivalent(current.active.manifestPath, candidate.manifestPath);
      let serviceContractMatches = false;
      if (behaviorEquivalent && !storageMigrationRequired) {
        try {
          serviceContractMatches = primaryRuntimeServiceContractMatches(config, service);
        } catch (error) {
          audit(config, 'runtime_release_activation_service_contract_inspection_failed', {
            operationId,
            requestId: lockRequestId,
            activeRevision: current.active.releaseId,
            candidateRevision: candidate.manifest.releaseId,
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (behaviorEquivalent && !storageMigrationRequired && serviceContractMatches) {
        const verify = await verifyLocal(config);
        audit(config, 'runtime_release_activation_behavior_identical', {
          operationId,
          requestId: lockRequestId,
          activeRevision: current.active.releaseId,
          candidateRevision: candidate.manifest.releaseId,
          artifactIdentity: candidate.manifest.artifactIdentity,
        });
        return {
          ok: verify.ok,
          attempted: false,
          noOp: true,
          detail: verify.ok
            ? 'candidate Runtime behavior and installed service contract are identical to the active release; restart skipped'
            : 'candidate Runtime behavior and installed service contract are identical to the active release, but the active Runtime is unhealthy',
          operationId,
          verify,
        } satisfies RuntimeReleaseActivationResult;
      }
    }
    if (!guard.allowPreviousRelease && current?.previous?.releaseId === candidate.manifest.releaseId) {
      const detail =
        'RUNTIME_RELEASE_REVERSE_ACTIVATION_REQUIRES_ROLLBACK: activate_runtime_release cannot replace the active release with current.previous; use rollback_previous or recover_primary_runtime';
      audit(config, 'runtime_release_reverse_activation_rejected', {
        operationId,
        requestId: lockRequestId,
        candidateRevision: candidate.manifest.releaseId,
        activeRevision: current.active.releaseId,
        authorityRevision: current.revision,
      });
      return { ok: false, attempted: false, noOp: true, detail, operationId } satisfies RuntimeReleaseActivationResult;
    }
    // Candidate startup may run release GC after publication removes the old
    // previous pointer. Compensation still needs that exact captured topology.
    const releaseAuthorityProtection = protectRuntimeReleaseAuthority(config.controllerHome, current, operationId);
    try {
      // Snapshot Stable A while it is still serving. The release store keeps a
      // database-wide SQLite data_version observer open across this snapshot and
      // the stop boundary. Any intervening commit invalidates the speculative
      // snapshot and publish falls back to a stopped-state backup.
      let preparedDatabaseBackup;
      try {
        preparedDatabaseBackup = current
          ? prepareRuntimeReleaseDatabaseBackup(config.controllerHome, operationId)
          : undefined;
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'runtime release rollback database preparation failed';
        audit(config, 'runtime_release_activation_backup_prepare_failed', {
          serviceTarget: service.target,
          operationId,
          detail,
        });
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          serviceTarget: service.target,
          verify: await observeLocal(config),
        } satisfies RuntimeReleaseActivationResult;
      }
      const stopped = await stopPrimaryRuntimeForReleaseTransition({
        config,
        service,
        now,
        wait,
        runCommand,
        runtimeRunning,
      });
      if (!stopped.ok) {
        preparedDatabaseBackup?.discard();
        const action = stopped.detail.startsWith('primary Runtime bootout failed')
          ? 'runtime_release_activation_stop_failed'
          : 'runtime_release_activation_stop_unverified';
        audit(config, action, {
          serviceTarget: service.target,
          operationId,
          detail: stopped.detail,
          pid: stopped.staleListenerCleanup?.pid,
        });
        return {
          ok: false,
          attempted: true,
          detail: stopped.detail,
          serviceTarget: service.target,
          verify: await verifyLocal(config),
        } satisfies RuntimeReleaseActivationResult;
      }
      if (stopped.staleListenerCleanup?.cleaned) {
        audit(config, 'runtime_release_activation_stale_listener_cleaned', {
          serviceTarget: service.target,
          operationId,
          pid: stopped.staleListenerCleanup.pid,
          signal: stopped.staleListenerCleanup.signal,
          detail: stopped.staleListenerCleanup.detail,
        });
      }
      let committed: RuntimeReleaseAuthority;
      try {
        committed = publishRuntimeRelease(
          config.controllerHome,
          candidate.manifestPath,
          operationId,
          undefined,
          preparedDatabaseBackup,
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'runtime release authority publish failed';
        audit(config, 'runtime_release_activation_publish_failed', {
          serviceTarget: service.target,
          operationId,
          detail,
        });
        return recoverStoppedRuntimeAfterPublishFailure({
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
          publishDetail: detail,
        });
      }
      if (
        committed.active.releaseId !== candidate.manifest.releaseId ||
        committed.active.artifactIdentity !== candidate.manifest.artifactIdentity
      ) {
        const detail = 'runtime release activation commit identity mismatch';
        audit(config, 'runtime_release_activation_commit_mismatch', { serviceTarget: service.target, operationId });
        return {
          ok: false,
          attempted: true,
          detail,
          serviceTarget: service.target,
          verify: await verifyLocal(config),
        } satisfies RuntimeReleaseActivationResult;
      }

      // Once the physical authority switch is durable, persist exact Stable A
      // rollback identity before Candidate B starts. A later start/Connector/verify
      // failure therefore never precedes ReleaseSession rollback authority.
      let releaseSessionTransactionPersisted = false;
      let activationFailureDetail: string | undefined;
      if (!guard.preserveDatabaseOnFailure && guard.releaseSessionId?.trim()) {
        try {
          const session = readReleaseSession(config.controllerHome, guard.releaseSessionId.trim());
          if (
            committed.operationId !== operationId ||
            !committed.previous?.databaseBackup ||
            !session ||
            session.phase !== 'cutover_attempting'
          )
            throw new Error('RELEASE_SESSION_TRANSACTION_CAPTURE_PRECONDITION_FAILED');
          recordReleaseSessionTransaction({
            controllerHome: config.controllerHome,
            sessionId: session.sessionId,
            expectedRevision: session.revision,
            transaction: {
              schemaVersion: 1,
              operationId,
              candidateReleaseId: candidate.manifest.releaseId,
              cutoverAuthorityRevision: committed.revision,
              rollbackRelease: committed.previous,
              startedAt: committed.committedAt,
            },
          });
          releaseSessionTransactionPersisted = true;
        } catch (error) {
          activationFailureDetail = `ReleaseSession rollback transaction capture failed before Runtime start: ${error instanceof Error ? error.message : String(error)}`;
          audit(config, 'release_session_transaction_capture_failed', {
            serviceTarget: service.target,
            operationId,
            requestId: lockRequestId,
            releaseSessionId: guard.releaseSessionId.trim(),
            detail: activationFailureDetail,
          });
        }
      }

      // The Connector is independently supervised, but its package snapshot proxies
      // the Canonical Runtime. Starting/rebinding it while the Runtime is stopped
      // creates a dependency cycle: Connector readiness waits on a Runtime that has
      // not started yet. Start the candidate first, require Runtime-only readiness,
      // then rebind the Connector and finally require whole-Runtime verification.
      let candidateConnectorBinding: { ok: boolean; attempted: boolean; noOp?: boolean; detail: string } | undefined;
      let storageMigration: ControllerHomeStorageMigration | undefined;
      const activated = activationFailureDetail
        ? { ok: false, detail: activationFailureDetail, verify: await observeLocal(config) }
        : await rebindStartAndVerifyPrimaryRuntime({
            config,
            service,
            runCommand,
            now,
            wait,
            verifyLocal,
            observeLocal,
            timeoutMs: configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 60_000,
            successDetail: 'requested Runtime release started and passed whole-Runtime verification',
            beforeStart: () => {
              storageMigration = migrateStoppedRepoLocalControllerHomeStorage(config.controllerHome, platform);
              if (storageMigration.migrated) {
                audit(config, 'runtime_controller_home_noindex_migrated', {
                  serviceTarget: service.target,
                  operationId,
                  logicalHome: storageMigration.logicalHome,
                  physicalHome: storageMigration.physicalHome,
                });
              }
            },
            afterRuntimeReady: async () => {
              candidateConnectorBinding = await repairConnectorBinding(config);
              if (candidateConnectorBinding.ok) return { ok: true, detail: candidateConnectorBinding.detail };
              const detail = `persistent Connector binding failed after Runtime readiness: ${candidateConnectorBinding.detail}`;
              activationFailureDetail = detail;
              audit(config, 'runtime_release_activation_connector_binding_failed', {
                serviceTarget: service.target,
                operationId,
                requestId: lockRequestId,
                detail: candidateConnectorBinding.detail,
              });
              return { ok: false, detail };
            },
          });
      const after = activated.verify;
      if (activated.ok && after.releases.active?.revision === candidate.manifest.releaseId) {
        audit(config, 'runtime_release_activation_succeeded', {
          serviceTarget: service.target,
          operationId,
          requestId: lockRequestId,
          activeRevision: after.releases.active?.revision,
          expectedAuthorityRevision: guard.expectedAuthorityRevision,
          expectedActiveReleaseId: guard.expectedActiveReleaseId,
          controllerHomeStorageMigrated: storageMigration?.migrated === true,
          connectorBindingRepaired: candidateConnectorBinding?.attempted === true,
          releaseSessionTransactionPersisted,
          ...(guard.releaseSessionId?.trim() ? { releaseSessionId: guard.releaseSessionId.trim() } : {}),
        });
        return {
          ok: true,
          attempted: true,
          detail: releaseSessionTransactionPersisted
            ? 'requested Runtime release activated and verified; physical activation committed and ReleaseSession owns rollback authority through soak'
            : storageMigration?.migrated
              ? 'requested Runtime release activated, Controller Home migrated to .noindex storage, persistent Connector rebound, and whole-Runtime verification passed'
              : 'requested Runtime release activated, persistent Connector rebound, and whole-Runtime verification passed',
          serviceTarget: service.target,
          operationId,
          verify: after,
        } satisfies RuntimeReleaseActivationResult;
      }
      if (!activated.ok && !activationFailureDetail) {
        activationFailureDetail = activated.detail;
        const auditAction = /^primary Runtime (launchd|systemd-user) contract rebuild failed/.test(activated.detail)
          ? 'runtime_release_activation_service_contract_failed'
          : activated.detail.startsWith('release transition pre-start preparation failed')
            ? 'runtime_controller_home_noindex_migration_failed'
            : activated.detail.includes('start')
              ? 'runtime_release_activation_start_failed'
              : 'runtime_release_activation_unverified';
        audit(config, auditAction, { serviceTarget: service.target, operationId, detail: activated.detail });
      } else if (!activationFailureDetail) {
        activationFailureDetail = `activated Runtime release identity mismatch: expected ${candidate.manifest.releaseId}, observed ${after.releases.active?.revision ?? 'none'}`;
        audit(config, 'runtime_release_activation_commit_mismatch', {
          serviceTarget: service.target,
          operationId,
          detail: activationFailureDetail,
        });
      }

      // Activation failed: stop and restore the previous whole release.
      const rollback = await rollbackFailedRuntimeReleaseActivation({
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
        candidateManifest: candidate.manifest,
        storageMigration,
      });
      audit(config, 'runtime_release_activation_failed', {
        serviceTarget: service.target,
        operationId,
        candidateRevision: candidate.manifest.releaseId,
        rollbackOperationId: rollback.operationId,
        rollbackOk: rollback.ok,
        rollbackDetail: rollback.detail,
        reasonCodes: after.runtime.reasonCodes,
      });
      return {
        ok: false,
        attempted: true,
        detail: rollback.ok
          ? activationFailureDetail
            ? `requested Runtime release failed to start; previous release restored: ${activationFailureDetail}`
            : 'requested Runtime release activated but failed whole-Runtime verification; previous release restored'
          : `requested Runtime release activation failed; previous release recovery failed: ${rollback.detail}`,
        serviceTarget: service.target,
        operationId,
        rollback,
        verify: after,
      } satisfies RuntimeReleaseActivationResult;
    } finally {
      releaseAuthorityProtection();
    }
  };

  if (heldRecoveryLock) {
    const live = liveRecoveryMutationLock(config);
    if (
      !live ||
      live.instanceId !== heldRecoveryLock.instanceId ||
      live.pid !== heldRecoveryLock.pid ||
      live.processStartTime !== heldRecoveryLock.processStartTime
    ) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'RECOVERY_OPERATION_LOCK_AUTHORITY_CHANGED',
        serviceTarget: service.target,
        verify: await verifyStableRuntime(config),
      };
    }
    return activateUnderRecoveryAuthority();
  }

  const locked = await withLock(config, { action: 'activate_runtime_release', requestId: lockRequestId }, async () =>
    activateUnderRecoveryAuthority(),
  );
  if (!locked.acquired) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      serviceTarget: service.target,
      verify: await verifyStableRuntime(config),
    };
  }
  return locked.value;
}

export async function activateRuntimeReleaseImpl(
  deps: ReleaseActivationCoreDeps,
  config: RecoveryConfig,
  candidateManifestPath: string,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  guard: RuntimeReleaseActivationGuard = {},
): Promise<RuntimeReleaseActivationResult> {
  return activateRuntimeReleaseInternal(deps, config, candidateManifestPath, dependencies, guard);
}

export async function activatePinnedRuntimeReleaseImpl(
  deps: ReleaseActivationCoreDeps,
  config: RecoveryConfig,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  guard: RuntimeReleaseActivationGuard = {},
): Promise<RuntimeReleaseActivationResult> {
  const { releaseEvidenceForPin, runtimePin } = deps;
  let pin: RuntimePinStore | undefined;
  try {
    pin = runtimePin(config);
  } catch (error) {
    return { ok: false, attempted: false, noOp: true, detail: error instanceof Error ? error.message : String(error) };
  }
  if (!pin)
    return { ok: false, attempted: false, noOp: true, detail: 'RUNTIME_PIN_REQUIRED: no Runtime release is pinned' };
  let candidate: { manifest: RuntimeReleaseManifest; releaseRoot: string; manifestPath: string };
  try {
    candidate = validateRuntimeReleaseCandidate(config, pin.release.path);
  } catch (error) {
    return { ok: false, attempted: false, noOp: true, detail: error instanceof Error ? error.message : String(error) };
  }
  if (candidate.manifest.deploymentScope === 'portable') {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail:
        'RUNTIME_PIN_PORTABLE_RELEASE_FORBIDDEN: portable source candidates require a verified Recovery ReleaseSession',
    };
  }
  let observed: ReleaseEvidence;
  try {
    observed = releaseEvidenceForPin(config, candidate);
  } catch (error) {
    return { ok: false, attempted: false, noOp: true, detail: error instanceof Error ? error.message : String(error) };
  }
  if (
    observed.revision !== pin.release.revision ||
    observed.artifactIdentity !== pin.release.artifactIdentity ||
    observed.manifestSha256 !== pin.release.manifestSha256
  ) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'RUNTIME_PIN_IDENTITY_MISMATCH: pinned immutable release changed on disk',
    };
  }
  return activateRuntimeReleaseImpl(deps, config, pin.release.path, dependencies, {
    ...guard,
    allowPreviousRelease: true,
    preserveDatabaseOnFailure: true,
    requiredPinnedReleaseRevision: pin.release.revision,
  });
}
