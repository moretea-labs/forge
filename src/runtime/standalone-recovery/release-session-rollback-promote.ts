import { observeRuntimeStatus } from '../root/status';
import { inspectKnownGoodRecoveryBundle } from '../root/known-good-recovery';
import {
  readRuntimeReleaseAuthority,
  rollbackRuntimeReleaseWithResult,
  type RuntimeDatabaseRollbackDisposition,
  type RuntimeReleaseAuthority,
} from '../root/release-store';
import {
  advanceReleaseSession,
  listCompleteReleaseSessions,
  readReleaseSession,
  releaseSessionAcceptanceTimedOut,
  releaseSessionIsSoakingPredecessorOfStable,
  type ReleaseSession,
} from '../release/release-session';
import {
  audit,
  command,
  type ConfiguredRuntimeActivationResult,
  type RecoveryConfig,
  type ReleaseEvidence,
} from './recovery-shared';
import { currentUid } from './launchd-port-control';
import { configuredPrimaryRuntimeService, primaryRuntimeServiceOwner } from './primary-service-owners';
import type {
  PrimaryRuntimeRecoveryDependencies,
  ReleaseSessionCoreDeps,
  RuntimeReleaseKnownGoodDependencies,
} from './core-types';
import {
  releaseSessionChainCompensationAlreadyCommitted,
  releaseSessionHasAcceptanceTimeoutPolicy,
  releaseSessionMatchesCurrentCutoverAuthority,
  releaseSessionRollbackAlreadyCommitted,
  releaseSessionRollbackTransaction,
  restoreTimedPredecessorAuthorityAfterSuccessorRollback,
  sameReleaseSessionIdentity,
  sleep,
  timedSoakingPredecessorForSuccessor,
} from './release-session-helpers';

export async function rollbackConfiguredRuntimeReleaseSessionImpl(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  sessionId: string,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  const {
    recoveryBusyDetail,
    withLock,
    verifyLocalRuntime,
    repairPrimaryConnectorBinding,
    stopPrimaryRuntimeForReleaseTransition,
    observePrimaryRuntimeActivationReadiness,
    rebindStartAndVerifyPrimaryRuntime,
  } = deps;
  const locked = await withLock(
    config,
    {
      action: 'release_session_rollback',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async () => {
      let session = readReleaseSession(config.controllerHome, sessionId);
      if (!session) return { ok: false as const, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
      if (session.phase === 'rolled_back') {
        return {
          ok: true as const,
          attempted: false,
          noOp: true,
          detail: 'ReleaseSession is already rolled back',
          releaseSession: session,
        };
      }
      if (!['cutover_attempting', 'cutover_committed', 'soaking'].includes(session.phase)) {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: `RELEASE_SESSION_ROLLBACK_REQUIRES_CUTOVER: ${session.phase}`,
          releaseSession: session,
        };
      }

      const candidateRelease = session.candidateRelease;
      const transactionBeforeRollback = session.transaction;
      let timedPredecessor: ReleaseSession | undefined;
      try {
        timedPredecessor = timedSoakingPredecessorForSuccessor(config, session).predecessor;
      } catch (error) {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: error instanceof Error ? error.message : String(error),
          releaseSession: session,
        };
      }
      const authorityBeforeRollback = readRuntimeReleaseAuthority(config.controllerHome);
      if (
        timedPredecessor &&
        releaseSessionChainCompensationAlreadyCommitted(session, timedPredecessor, authorityBeforeRollback)
      ) {
        const live = observeRuntimeStatus(config.controllerHome);
        const predecessorIsLive =
          live.running &&
          live.ready &&
          !live.stale &&
          live.snapshot?.releaseId === session.stableRelease.releaseId &&
          live.snapshot?.artifactIdentity === session.stableRelease.artifactIdentity;
        if (!predecessorIsLive) {
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail: 'RELEASE_SESSION_CHAIN_COMPENSATION_COMMITTED_RUNTIME_NOT_YET_OBSERVED',
            releaseSession: session,
          };
        }
        session = advanceReleaseSession({
          controllerHome: config.controllerHome,
          sessionId,
          expectedRevision: session.revision,
          phase: 'rolled_back',
          receipts: [
            {
              id: 'rollback',
              kind: 'rollback',
              summary: `reconciled already-committed C→B chain compensation ${authorityBeforeRollback!.operationId}; exact predecessor ${session.stableRelease.releaseId} is live and no rollback effect was replayed`,
            },
          ],
        });
        audit(config, 'release_session_chain_compensation_reconciled', {
          sessionId,
          compensationOperationId: authorityBeforeRollback!.operationId,
          restoredPredecessorReleaseId: session.stableRelease.releaseId,
        });
        return {
          ok: true as const,
          attempted: false,
          noOp: true,
          detail:
            'ReleaseSession reconciled already-committed C→B chain compensation without replaying the rollback effect',
          releaseSession: session,
        };
      }
      const rollbackAlreadyCommitted = releaseSessionRollbackAlreadyCommitted(session, authorityBeforeRollback);
      if (rollbackAlreadyCommitted) {
        const live = observeRuntimeStatus(config.controllerHome);
        const stableIsLive =
          live.running &&
          live.ready &&
          !live.stale &&
          live.snapshot?.releaseId === session.stableRelease.releaseId &&
          live.snapshot?.artifactIdentity === session.stableRelease.artifactIdentity;
        if (!stableIsLive) {
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail: 'RELEASE_SESSION_ROLLBACK_COMMITTED_RUNTIME_NOT_YET_OBSERVED',
            releaseSession: session,
          };
        }
        if (timedPredecessor) {
          try {
            restoreTimedPredecessorAuthorityAfterSuccessorRollback(
              config,
              session,
              authorityBeforeRollback!,
              timedPredecessor,
            );
          } catch (error) {
            return {
              ok: false as const,
              attempted: false,
              noOp: true,
              detail: error instanceof Error ? error.message : String(error),
              releaseSession: session,
            };
          }
        }
        session = advanceReleaseSession({
          controllerHome: config.controllerHome,
          sessionId,
          expectedRevision: session.revision,
          phase: 'rolled_back',
          receipts: [
            {
              id: 'rollback',
              kind: 'rollback',
              summary: `reconciled already-committed rollback ${authorityBeforeRollback!.operationId}; exact Stable A ${session.stableRelease.releaseId} is live and no rollback effect was replayed`,
            },
          ],
        });
        audit(config, 'release_session_rollback_reconciled_committed', {
          sessionId,
          rollbackOperationId: authorityBeforeRollback!.operationId,
          restoredStableReleaseId: session.stableRelease.releaseId,
          candidateReleaseId: candidateRelease!.releaseId,
        });
        return {
          ok: true as const,
          attempted: false,
          noOp: true,
          detail:
            'ReleaseSession reconciled the already-committed Stable A rollback from durable authority without replaying the rollback effect',
          releaseSession: session,
        };
      }

      let transaction: NonNullable<ReleaseSession['transaction']>;
      try {
        transaction = releaseSessionRollbackTransaction(config, session);
      } catch (error) {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: error instanceof Error ? error.message : String(error),
          releaseSession: session,
        };
      }

      const platform = dependencies.platform ?? process.platform;
      const uid = await (dependencies.currentUid ?? currentUid)();
      const service = primaryRuntimeServiceOwner(config, platform, uid);
      if (!service) {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: `primary Forge Runtime ${configuredPrimaryRuntimeService(config, platform).platform} service is not installed for ${platform}`,
          releaseSession: session,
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

      const stopped = await stopPrimaryRuntimeForReleaseTransition({
        config,
        service,
        now,
        wait,
        runCommand,
        runtimeRunning,
      });
      if (!stopped.ok) {
        return { ok: false as const, attempted: true, detail: stopped.detail, releaseSession: session };
      }

      let restored: RuntimeReleaseAuthority;
      let databaseRollbackDisposition: RuntimeDatabaseRollbackDisposition = 'preserved_unversioned_backup';
      try {
        const rollbackResult = rollbackRuntimeReleaseWithResult(
          config.controllerHome,
          `release-session-rollback:${session.sessionId}:${Date.now()}`,
        );
        restored = rollbackResult.authority;
        databaseRollbackDisposition = rollbackResult.databaseDisposition;
        if (timedPredecessor) {
          restored = restoreTimedPredecessorAuthorityAfterSuccessorRollback(
            config,
            session,
            restored,
            timedPredecessor,
          );
        }
        if (
          restored.active.releaseId !== session.stableRelease.releaseId ||
          restored.active.artifactIdentity !== session.stableRelease.artifactIdentity ||
          restored.active.manifestSha256 !== session.stableRelease.manifestSha256
        )
          throw new Error('RELEASE_SESSION_ROLLBACK_STABLE_IDENTITY_MISMATCH');
      } catch (error) {
        const restart = await rebindStartAndVerifyPrimaryRuntime({
          config,
          service,
          runCommand,
          now,
          wait,
          verifyLocal,
          observeLocal,
          ensureRuntimeLaunchContract: dependencies.ensureRuntimeLaunchContract,
          timeoutMs: configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 60_000,
          successDetail:
            'ReleaseSession rollback transaction failed; current authoritative Runtime was restarted and verified',
        });
        return {
          ok: false as const,
          attempted: true,
          detail: `${error instanceof Error ? error.message : String(error)}; authoritative Runtime restart: ${restart.detail}`,
          releaseSession: session,
        };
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
        ensureRuntimeLaunchContract: dependencies.ensureRuntimeLaunchContract,
        contractFailureContext: 'after ReleaseSession rollback',
        timeoutMs: configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 60_000,
        successDetail:
          databaseRollbackDisposition === 'restored_backup'
            ? 'exact Stable A whole-Runtime release and unchanged SQLite backup restored, restarted, rebound, and verified'
            : 'exact Stable A Runtime release restored while newer live SQLite state was preserved, restarted, rebound, and verified',
        afterRuntimeReady: async () => {
          rollbackConnectorBinding = await repairConnectorBinding(config);
          return rollbackConnectorBinding.ok
            ? { ok: true, detail: rollbackConnectorBinding.detail }
            : {
                ok: false,
                detail: `Stable A persistent Connector binding failed after ReleaseSession rollback: ${rollbackConnectorBinding.detail}`,
              };
        },
      });

      const latest = readReleaseSession(config.controllerHome, sessionId) ?? session;
      session = advanceReleaseSession({
        controllerHome: config.controllerHome,
        sessionId,
        expectedRevision: latest.revision,
        phase: restarted.ok ? 'rolled_back' : 'failed',
        receipts: [
          {
            id: restarted.ok ? 'rollback' : 'rollback_failed',
            kind: 'rollback',
            summary: restarted.ok
              ? databaseRollbackDisposition === 'restored_backup'
                ? `exact Stable A ${latest.stableRelease.releaseId} and its unchanged SQLite backup restored from ReleaseSession activation transaction`
                : `exact Stable A ${latest.stableRelease.releaseId} restored while newer live SQLite state was preserved across rollback`
              : `Stable A authority restored but Runtime verification failed after rollback: ${restarted.detail}`.slice(
                  0,
                  500,
                ),
          },
        ],
      });
      audit(config, restarted.ok ? 'release_session_rolled_back' : 'release_session_rollback_restart_failed', {
        sessionId,
        releaseSessionTransactionOperationId: transaction.operationId,
        restoredStableReleaseId: restored.active.releaseId,
        connectorBindingRepaired: rollbackConnectorBinding?.ok === true,
        databaseRollbackDisposition,
        detail: restarted.detail,
      });
      return {
        ok: restarted.ok,
        attempted: true,
        detail: restarted.ok
          ? databaseRollbackDisposition === 'restored_backup'
            ? 'ReleaseSession rollback restored the exact frozen Stable A release, unchanged SQLite backup, service binding, and verified Runtime'
            : 'ReleaseSession rollback restored the exact frozen Stable A release while preserving newer live SQLite state, service binding, and verified Runtime'
          : `ReleaseSession restored Stable A authority but failed post-rollback Runtime verification: ${restarted.detail}`,
        releaseSession: session,
      };
    },
  );
  if (!locked.acquired) {
    return { ok: false, attempted: false, noOp: true, detail: recoveryBusyDetail(locked.owner) };
  }
  return locked.value;
}

async function reconcileTimedPredecessorSuccessorBeforePromotion(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  predecessor: ReleaseSession,
  dependencies: RuntimeReleaseKnownGoodDependencies,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult | undefined> {
  const { cutoverConfiguredRuntimeReleaseSession, rollbackConfiguredRuntimeReleaseSession } = deps;
  if (predecessor.phase !== 'soaking' || !releaseSessionHasAcceptanceTimeoutPolicy(predecessor)) return undefined;
  const inventory = listCompleteReleaseSessions(config.controllerHome);
  const inventoryIncomplete = inventory.invalidSessionFiles.length > 0 || inventory.truncated;
  const successors = inventory.sessions.filter(
    (successor) =>
      successor.sessionId !== predecessor.sessionId &&
      ['cutover_attempting', 'cutover_committed', 'soaking'].includes(successor.phase) &&
      releaseSessionIsSoakingPredecessorOfStable(predecessor, successor.stableRelease),
  );
  if (successors.length > 1) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `RELEASE_SESSION_MULTIPLE_TIMED_SUCCESSORS: ${successors.map((entry) => entry.sessionId).join(',')}`,
      releaseSession: predecessor,
    };
  }

  const authority = readRuntimeReleaseAuthority(config.controllerHome);
  const activeSuccessors = successors.filter((successor) =>
    releaseSessionMatchesCurrentCutoverAuthority(successor, authority),
  );
  const committedSuccessorRollbacks = successors.filter(
    (successor) =>
      releaseSessionRollbackAlreadyCommitted(successor, authority) ||
      releaseSessionChainCompensationAlreadyCommitted(successor, predecessor, authority),
  );
  if (activeSuccessors.length > 1 || committedSuccessorRollbacks.length > 1) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'RELEASE_SESSION_TIMED_SUCCESSOR_AUTHORITY_AMBIGUOUS',
      releaseSession: predecessor,
    };
  }
  const predecessorIsCurrent = releaseSessionMatchesCurrentCutoverAuthority(predecessor, authority);
  if (inventoryIncomplete && successors.length === 0) {
    if (!predecessorIsCurrent) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'RELEASE_SESSION_INVENTORY_INCOMPLETE_FOR_TIMED_SUCCESSOR_RECOVERY',
        releaseSession: predecessor,
      };
    }
    if (releaseSessionAcceptanceTimedOut(predecessor, dependencies.wallNow?.() ?? Date.now())) {
      const rollback = await rollbackConfiguredRuntimeReleaseSession(
        config,
        predecessor.sessionId,
        dependencies.rollback ?? {},
        requestId?.trim() ? `${requestId.trim()}:inventory-incomplete-timeout` : undefined,
      );
      return {
        ...rollback,
        ok: false,
        detail: `incomplete ReleaseSession inventory blocks normal B promotion; exact timed-predecessor rollback was attempted: ${rollback.detail}`,
        releaseSession:
          rollback.releaseSession ?? readReleaseSession(config.controllerHome, predecessor.sessionId) ?? predecessor,
      };
    }
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'RELEASE_SESSION_INVENTORY_INCOMPLETE_FOR_TIMED_SUCCESSOR_RECOVERY',
      releaseSession: predecessor,
    };
  }
  const successor = activeSuccessors[0] ?? committedSuccessorRollbacks[0] ?? successors[0];
  if (!successor) {
    return predecessorIsCurrent
      ? undefined
      : {
          ok: false,
          attempted: false,
          noOp: true,
          detail: 'RELEASE_SESSION_TIMED_PREDECESSOR_AUTHORITY_MISMATCH',
          releaseSession: predecessor,
        };
  }

  if (activeSuccessors.length === 0 && committedSuccessorRollbacks.length === 0) {
    // C has a durable cutover-attempt record but never acquired Runtime
    // authority. Reconcile that exact attempt first; B remains the live
    // rollback/acceptance owner and may then prove C-C-D or time out to A.
    if (!predecessorIsCurrent) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'RELEASE_SESSION_TIMED_SUCCESSOR_AUTHORITY_MISMATCH',
        releaseSession: predecessor,
      };
    }
    const aborted = await cutoverConfiguredRuntimeReleaseSession(
      config,
      successor.sessionId,
      requestId?.trim() ? `${requestId.trim()}:abort-uncommitted-successor` : undefined,
    );
    const latestSuccessor = readReleaseSession(config.controllerHome, successor.sessionId);
    const afterAbortAuthority = readRuntimeReleaseAuthority(config.controllerHome);
    const afterAbortRuntime = observeRuntimeStatus(config.controllerHome);
    const predecessorStillLive = Boolean(
      predecessor.candidateRelease &&
        releaseSessionMatchesCurrentCutoverAuthority(predecessor, afterAbortAuthority) &&
        afterAbortRuntime.running &&
        afterAbortRuntime.ready &&
        !afterAbortRuntime.stale &&
        afterAbortRuntime.snapshot?.releaseId === predecessor.candidateRelease.releaseId &&
        afterAbortRuntime.snapshot?.artifactIdentity === predecessor.candidateRelease.artifactIdentity,
    );
    if (latestSuccessor?.phase !== 'rolled_back' || !predecessorStillLive) {
      return {
        ok: false,
        attempted: true,
        detail: `timed predecessor successor ${successor.sessionId} was not safely aborted while B remained active; ${aborted.detail}`,
        releaseSession: readReleaseSession(config.controllerHome, predecessor.sessionId) ?? predecessor,
      };
    }
    const latestPredecessor = readReleaseSession(config.controllerHome, predecessor.sessionId) ?? predecessor;
    if (releaseSessionAcceptanceTimedOut(latestPredecessor, dependencies.wallNow?.() ?? Date.now())) {
      const predecessorRollback = await rollbackConfiguredRuntimeReleaseSession(
        config,
        latestPredecessor.sessionId,
        dependencies.rollback ?? {},
        requestId?.trim() ? `${requestId.trim()}:predecessor-timeout` : undefined,
      );
      return {
        ...predecessorRollback,
        ok: false,
        attempted: true,
        detail: `uncommitted successor ${successor.sessionId} was aborted before enforcing predecessor ${latestPredecessor.sessionId}'s deadline; ${predecessorRollback.detail}`,
      };
    }
    if (inventoryIncomplete) {
      return {
        ok: false,
        attempted: true,
        detail: `RELEASE_SESSION_INVENTORY_INCOMPLETE_FOR_TIMED_SUCCESSOR_RECOVERY: uncommitted successor ${successor.sessionId} was aborted, but normal promotion of predecessor ${latestPredecessor.sessionId} remains blocked until the inventory is complete`,
        releaseSession: latestPredecessor,
      };
    }
    return undefined;
  }

  // Recovery owns this ordered unwind. The successor rollback restores B's
  // original authority topology under its lock; only then can B's frozen
  // transaction safely roll back to Stable A if its deadline has elapsed.
  const successorResult = await rollbackConfiguredRuntimeReleaseSession(
    config,
    successor.sessionId,
    dependencies.rollback ?? {},
    requestId?.trim() ? `${requestId.trim()}:successor-first` : undefined,
  );
  const afterSuccessor = readRuntimeReleaseAuthority(config.controllerHome);
  const predecessorTransaction = predecessor.transaction;
  const predecessorCandidate = predecessor.candidateRelease;
  const exactPredecessorRestored = Boolean(
    predecessorTransaction &&
      predecessorCandidate &&
      afterSuccessor &&
      sameReleaseSessionIdentity(afterSuccessor.active, predecessorCandidate) &&
      sameReleaseSessionIdentity(afterSuccessor.previous, predecessorTransaction.rollbackRelease) &&
      sameReleaseSessionIdentity(predecessorTransaction.rollbackRelease, predecessor.stableRelease),
  );
  if (!exactPredecessorRestored) {
    return {
      ...successorResult,
      ok: false,
      attempted: true,
      detail: `timed successor ${successor.sessionId} was not reconciled to the exact predecessor authority; B→A rollback remains blocked: ${successorResult.detail}`,
    };
  }

  const latestPredecessor = readReleaseSession(config.controllerHome, predecessor.sessionId) ?? predecessor;
  if (releaseSessionAcceptanceTimedOut(latestPredecessor, dependencies.wallNow?.() ?? Date.now())) {
    const predecessorRollback = await rollbackConfiguredRuntimeReleaseSession(
      config,
      predecessor.sessionId,
      dependencies.rollback ?? {},
      requestId?.trim() ? `${requestId.trim()}:predecessor-timeout` : undefined,
    );
    return {
      ...predecessorRollback,
      ok: false,
      attempted: true,
      detail: `successor ${successor.sessionId} was unwound to predecessor ${predecessor.sessionId} before enforcing its deadline; ${predecessorRollback.detail}`,
    };
  }
  return {
    ok: false,
    attempted: true,
    detail: `successor ${successor.sessionId} was unwound to preserve predecessor ${predecessor.sessionId}'s remaining acceptance window; ${successorResult.detail}`,
    releaseSession: latestPredecessor,
  };
}

export async function promoteConfiguredRuntimeReleaseSessionKnownGoodImpl(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  sessionId: string,
  dependencies: RuntimeReleaseKnownGoodDependencies = {},
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  const {
    activeAuthorityRelease,
    matchingKnownGood,
    sameReleaseEvidenceIdentity,
    liveRuntimeOwnsRelease,
    recoveryBusyDetail,
    withLock,
    verifyStableRuntime,
    attestVerifiedKnownGood,
    rollbackConfiguredRuntimeReleaseSession,
  } = deps;
  const initial = readReleaseSession(config.controllerHome, sessionId);
  if (!initial) return { ok: false, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
  if (initial.phase === 'known_good') {
    return {
      ok: true,
      attempted: false,
      noOp: true,
      detail: 'ReleaseSession is already known-good',
      releaseSession: initial,
    };
  }
  if (initial.phase !== 'soaking') {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `RELEASE_SESSION_KNOWN_GOOD_REQUIRES_SOAKING: ${initial.phase}`,
      releaseSession: initial,
    };
  }
  // A crash or caller timeout may happen after rollback authority is committed
  // but before its ReleaseSession receipt is written. Reconcile that terminal
  // fact before candidate identity or any expensive whole-Runtime acceptance
  // work; Candidate B is no longer active, so it can never become known-good.
  if (releaseSessionRollbackAlreadyCommitted(initial, readRuntimeReleaseAuthority(config.controllerHome))) {
    return rollbackConfiguredRuntimeReleaseSession(
      config,
      sessionId,
      dependencies.rollback ?? {},
      requestId?.trim() ? `${requestId.trim()}:reconcile-committed-rollback` : undefined,
    );
  }
  const candidateRelease = initial.candidateRelease;
  if (!candidateRelease)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'RELEASE_SESSION_CANDIDATE_RELEASE_REQUIRED',
      releaseSession: initial,
    };
  const timedSuccessorReconciliation = await reconcileTimedPredecessorSuccessorBeforePromotion(
    deps,
    config,
    initial,
    dependencies,
    requestId,
  );
  if (timedSuccessorReconciliation) return timedSuccessorReconciliation;

  let attested: ReleaseEvidence;
  try {
    const active = activeAuthorityRelease(config);
    if (
      !active ||
      active.revision !== candidateRelease.releaseId ||
      active.artifactIdentity !== candidateRelease.artifactIdentity ||
      active.manifestSha256 !== candidateRelease.manifestSha256
    )
      throw new Error('RELEASE_SESSION_SOAK_RUNTIME_IDENTITY_MISMATCH');
    const activeAuthority = readRuntimeReleaseAuthority(config.controllerHome);
    if (
      !activeAuthority ||
      activeAuthority.active.releaseId !== candidateRelease.releaseId ||
      activeAuthority.active.artifactIdentity !== candidateRelease.artifactIdentity ||
      activeAuthority.active.manifestSha256 !== candidateRelease.manifestSha256
    )
      throw new Error('RELEASE_SESSION_SOAK_RUNTIME_IDENTITY_MISMATCH');
    const existingAttestation = matchingKnownGood(config, active, true);
    if (existingAttestation) {
      if (!liveRuntimeOwnsRelease(config, existingAttestation))
        throw new Error('RELEASE_SESSION_ATTESTED_RUNTIME_NOT_CURRENT');
      attested = existingAttestation;
    } else {
      const before = await verifyStableRuntime(config);
      if (!before.ok) throw new Error('RELEASE_SESSION_SOAK_RUNTIME_VERIFY_FAILED');
      if (!sameReleaseEvidenceIdentity(before.releases.active, active))
        throw new Error('RELEASE_SESSION_SOAK_RUNTIME_IDENTITY_MISMATCH');
      attested = await attestVerifiedKnownGood(config, before);
    }
    if (
      attested.revision !== candidateRelease.releaseId ||
      attested.artifactIdentity !== candidateRelease.artifactIdentity ||
      attested.manifestSha256 !== candidateRelease.manifestSha256 ||
      !attested.recoveryBundle
    )
      throw new Error('RELEASE_SESSION_KNOWN_GOOD_ATTESTATION_IDENTITY_MISMATCH');
    inspectKnownGoodRecoveryBundle(config.controllerHome, attested);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    audit(config, 'release_session_known_good_failed', { sessionId, detail });
    return {
      ok: false,
      attempted: true,
      detail,
      releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? initial,
    };
  }

  const locked = await withLock(
    config,
    {
      action: 'release_session_known_good',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async () => {
      let session = readReleaseSession(config.controllerHome, sessionId);
      if (!session) return { ok: false as const, attempted: true, detail: 'RELEASE_SESSION_MISSING' };
      if (session.phase === 'known_good') {
        return {
          ok: true as const,
          attempted: false,
          noOp: true,
          detail: 'ReleaseSession is already known-good',
          releaseSession: session,
        };
      }
      if (session.phase !== 'soaking') {
        return {
          ok: false as const,
          attempted: true,
          detail: `RELEASE_SESSION_CHANGED_DURING_KNOWN_GOOD_ATTESTATION: ${session.phase}`,
          releaseSession: session,
        };
      }
      if (!liveRuntimeOwnsRelease(config, attested)) {
        return {
          ok: false as const,
          attempted: true,
          detail: 'RELEASE_SESSION_RUNTIME_CHANGED_AFTER_KNOWN_GOOD_ATTESTATION',
          releaseSession: session,
        };
      }
      try {
        releaseSessionRollbackTransaction(config, session);
      } catch (error) {
        return {
          ok: false as const,
          attempted: true,
          detail: error instanceof Error ? error.message : String(error),
          releaseSession: session,
        };
      }
      session = advanceReleaseSession({
        controllerHome: config.controllerHome,
        sessionId,
        expectedRevision: session.revision,
        phase: 'known_good',
        receipts: [
          {
            id: 'known_good',
            kind: 'known_good',
            summary: `release ${attested.revision} passed strict whole-Runtime verification and owns recoverable bundle ${attested.recoveryBundle!.attestationId}`,
          },
        ],
      });
      audit(config, 'release_session_known_good', {
        sessionId,
        releaseId: attested.revision,
        attestationId: attested.recoveryBundle!.attestationId,
        releaseAuthorityRevision: attested.releaseAuthorityRevision,
        releaseSessionTransactionOperationId: session.transaction?.operationId,
      });
      return {
        ok: true as const,
        attempted: true,
        detail:
          'ReleaseSession became known-good after strict whole-Runtime verification and recoverable release+SQLite+service bundle attestation',
        releaseSession: session,
      };
    },
  );
  if (!locked.acquired)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      releaseSession: initial,
    };
  return locked.value;
}
