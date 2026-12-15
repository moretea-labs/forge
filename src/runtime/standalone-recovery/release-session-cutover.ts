import { dirname } from 'path';
import { observeRuntimeStatus } from '../root/status';
import { promotePortableRuntimeRelease, runtimeReleaseTreeSha256 } from '../root/release-materialize';
import { readRuntimeReleaseAuthority } from '../root/release-store';
import {
  armPackageConnectorCutoverDrain,
  clearPackageConnectorCutoverDrain,
  readPackageConnectorServiceAuthority,
} from '../root/package-connector-service';
import {
  advanceReleaseSession,
  readReleaseSession,
  releaseSessionAcceptanceTimedOut,
  releaseSessionSourceRepositoryId,
  type ReleaseSession,
} from '../release/release-session';
import {
  audit,
  type ConfiguredRuntimeActivationResult,
  type RecoveryConfig,
  type RuntimeReleaseActivationResult,
} from './recovery-shared';
import { configuredPrimaryRuntimeService } from './primary-service-owners';
import { cleanupRetiredCandidateLane, stopReleaseSessionCandidateService } from './candidate-service-lifecycle';
import type { ReleaseSessionCoreDeps } from './core-types';
import {
  candidateRecoveryConfig,
  releaseSessionMatchesCurrentCutoverAuthority,
  releaseSessionRollbackAlreadyCommitted,
  restoreTimedPredecessorAuthorityAfterSuccessorRollback,
  sameReleaseSessionIdentity,
  sleep,
  terminalizeSupersededSoakingPredecessor,
  timedSoakingPredecessorForSuccessor,
} from './release-session-helpers';

export async function cutoverConfiguredRuntimeReleaseSessionImpl(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  const {
    recoveryBusyDetail,
    withLock,
    verifyLocalRuntimeForReleaseCutover,
    verifyLocalRuntimeForReleaseActivation,
    probeReleaseCutoverReadiness,
    observePrimaryRuntimeActivationReadiness,
    activateRuntimeReleaseInternal,
    assertStableReleaseSessionIdentityCurrent,
    rollbackConfiguredRuntimeReleaseSession,
  } = deps;
  const locked = await withLock(
    config,
    {
      action: 'release_session_cutover',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async (releaseSessionLock) => {
      const initialSession = readReleaseSession(config.controllerHome, sessionId);
      if (!initialSession)
        return { ok: false as const, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
      let session: ReleaseSession = initialSession;
      const candidateRelease = session.candidateRelease;
      if (!candidateRelease)
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: 'RELEASE_SESSION_CANDIDATE_RELEASE_REQUIRED',
          releaseSession: session,
        };

      const reconcileCutoverAttempt = async (
        reason: string,
        activation?: RuntimeReleaseActivationResult,
      ): Promise<ConfiguredRuntimeActivationResult> => {
        // Activation may have durably captured the ReleaseSession rollback
        // transaction and advanced its CAS revision. Re-read the one semantic
        // authority before any post-cutover phase transition.
        session = readReleaseSession(config.controllerHome, sessionId) ?? session;
        const retirement = await stopReleaseSessionCandidateService(session);
        if (!retirement.ok) {
          audit(config, 'release_session_candidate_retirement_failed', {
            sessionId,
            phase: session.phase,
            candidateControllerHome: session.candidate.controllerHome,
            detail: retirement.detail,
            reconciliationReason: reason,
          });
          return {
            ok: false as const,
            attempted: true,
            detail: `${reason}; Candidate B retirement failed: ${retirement.detail}`,
            releaseSession: session,
            ...(activation ? { activation } : {}),
          };
        }

        const reconciliationTimeoutMs = Math.max(
          1_000,
          configuredPrimaryRuntimeService(config).postRestartVerifyTimeoutMs ?? 60_000,
        );
        const reconciliationDeadline = Date.now() + reconciliationTimeoutMs;
        let stableNow = observeRuntimeStatus(config.controllerHome);
        const stableIdentity = () => {
          const liveRuntimeIdentityVerified = stableNow.running && stableNow.ready && !stableNow.stale;
          return {
            candidateIsStable: Boolean(
              liveRuntimeIdentityVerified &&
                stableNow.snapshot?.releaseId === candidateRelease.releaseId &&
                stableNow.snapshot?.artifactIdentity === candidateRelease.artifactIdentity,
            ),
            originalStableRestored: Boolean(
              liveRuntimeIdentityVerified &&
                stableNow.snapshot?.releaseId === session.stableRelease.releaseId &&
                stableNow.snapshot?.artifactIdentity === session.stableRelease.artifactIdentity,
            ),
          };
        };
        let observedIdentity = stableIdentity();
        while (
          !observedIdentity.candidateIsStable &&
          !observedIdentity.originalStableRestored &&
          Date.now() < reconciliationDeadline
        ) {
          await sleep(Math.min(500, Math.max(1, reconciliationDeadline - Date.now())));
          stableNow = observeRuntimeStatus(config.controllerHome);
          observedIdentity = stableIdentity();
        }
        const { candidateIsStable, originalStableRestored } = observedIdentity;

        if (candidateIsStable) {
          if (session.phase === 'cutover_attempting') {
            session = advanceReleaseSession({
              controllerHome: config.controllerHome,
              sessionId,
              expectedRevision: session.revision,
              phase: 'cutover_committed',
              receipts: [
                {
                  id: 'cutover',
                  kind: 'cutover',
                  summary: `Stable A runs verified Candidate B release ${candidateRelease.releaseId}; Candidate B retired before cutover commit`,
                },
              ],
            });
          }
          // Stable A now owns the successor and its transaction can roll back to
          // the predecessor release. Only at this durable boundary may the older
          // soaking session surrender its independent rollback/acceptance path.
          terminalizeSupersededSoakingPredecessor(config, session);
          session = advanceReleaseSession({
            controllerHome: config.controllerHome,
            sessionId,
            expectedRevision: session.revision,
            phase: 'soaking',
            receipts: [
              {
                id: 'soak_started',
                kind: 'soak',
                summary: `cutover reconciled at ${new Date().toISOString()}; Candidate B is retired and known-good promotion remains gated on later stable verification`,
              },
            ],
          });
          const cleanup = cleanupRetiredCandidateLane(config, session);
          audit(config, 'release_session_cutover_reconciled_committed', {
            sessionId,
            releaseId: candidateRelease.releaseId,
            candidateRetired: true,
            reason,
          });
          return {
            ok: true as const,
            attempted: true,
            detail: `ReleaseSession cutover reconciled to committed: Stable A runs the verified candidate artifact and Candidate B is retired${cleanup.ok ? '' : `; Candidate B cleanup failed: ${cleanup.detail}`}`,
            releaseSession: session,
            ...(activation ? { activation } : {}),
          };
        }

        if (originalStableRestored) {
          session = advanceReleaseSession({
            controllerHome: config.controllerHome,
            sessionId,
            expectedRevision: session.revision,
            phase: 'rolled_back',
            receipts: [
              {
                id: 'rollback',
                kind: 'rollback',
                summary: `cutover did not commit; exact Stable A ${session.stableRelease.releaseId} is active and verified, and Candidate B is retired`,
              },
            ],
          });
          const cleanup = cleanupRetiredCandidateLane(config, session);
          audit(config, 'release_session_cutover_reconciled_rolled_back', {
            sessionId,
            restoredStableReleaseId: session.stableRelease.releaseId,
            candidateRetired: true,
            reason,
          });
          return {
            ok: false as const,
            attempted: true,
            detail: `ReleaseSession cutover reconciled to rolled_back: exact Stable A is active and Candidate B is retired${cleanup.ok ? '' : `; Candidate B cleanup failed: ${cleanup.detail}`}`,
            releaseSession: session,
            ...(activation ? { activation } : {}),
          };
        }

        session = advanceReleaseSession({
          controllerHome: config.controllerHome,
          sessionId,
          expectedRevision: session.revision,
          phase: 'failed',
          receipts: [
            {
              id: 'cutover_failed',
              kind: 'cutover',
              summary: `${reason}; Stable A outcome is not fully verified; Candidate B is retired`.slice(0, 500),
            },
          ],
        });
        const cleanup = cleanupRetiredCandidateLane(config, session);
        audit(config, 'release_session_cutover_reconciled_failed', {
          sessionId,
          candidateReleaseId: candidateRelease.releaseId,
          candidateRetired: true,
          reason,
          observedActiveReleaseId: stableNow.snapshot?.releaseId,
        });
        return {
          ok: false as const,
          attempted: true,
          detail: `${reason}; Candidate B is retired but Stable A cutover/rollback outcome is not fully verified${cleanup.ok ? '' : `; Candidate B cleanup failed: ${cleanup.detail}`}`,
          releaseSession: session,
          ...(activation ? { activation } : {}),
        };
      };

      const resumeInterruptedCutover = async (reason: string): Promise<ConfiguredRuntimeActivationResult> => {
        session = readReleaseSession(config.controllerHome, sessionId) ?? session;
        const lookup = timedSoakingPredecessorForSuccessor(config, session);
        const predecessor = lookup.predecessor;
        if (lookup.inventoryIncomplete && !predecessor) {
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail: 'RELEASE_SESSION_INVENTORY_INCOMPLETE_BEFORE_SUCCESSOR_RECOVERY',
            releaseSession: session,
          };
        }
        if (predecessor) {
          const authority = readRuntimeReleaseAuthority(config.controllerHome);
          if (releaseSessionMatchesCurrentCutoverAuthority(session, authority)) {
            return {
              ok: false as const,
              attempted: false,
              noOp: true,
              detail: `RELEASE_SESSION_TIMED_PREDECESSOR_ROLLBACK_REQUIRED:${predecessor.sessionId}`,
              releaseSession: session,
            };
          }
          if (releaseSessionRollbackAlreadyCommitted(session, authority)) {
            restoreTimedPredecessorAuthorityAfterSuccessorRollback(config, session, authority!, predecessor);
          } else {
            const predecessorAuthority =
              predecessor.candidateRelease &&
              predecessor.transaction &&
              authority &&
              authority.revision === predecessor.transaction.cutoverAuthorityRevision &&
              sameReleaseSessionIdentity(authority.active, predecessor.candidateRelease) &&
              sameReleaseSessionIdentity(authority.previous, predecessor.transaction.rollbackRelease) &&
              sameReleaseSessionIdentity(predecessor.transaction.rollbackRelease, predecessor.stableRelease);
            if (!predecessorAuthority) {
              return {
                ok: false as const,
                attempted: false,
                noOp: true,
                detail: 'RELEASE_SESSION_TIMED_PREDECESSOR_AUTHORITY_MISMATCH',
                releaseSession: session,
              };
            }
          }
        }
        return reconcileCutoverAttempt(reason);
      };

      if (session.phase === 'cutover_attempting' || session.phase === 'cutover_committed') {
        return resumeInterruptedCutover(
          `resuming ReleaseSession from ${session.phase} without a second activation attempt`,
        );
      }
      if (session.phase !== 'cutover_eligible') {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: `RELEASE_SESSION_CUTOVER_REQUIRES_ELIGIBLE: ${session.phase}`,
          releaseSession: session,
        };
      }

      // A successor can prepare and verify in parallel but may not cut over
      // while a predecessor with a bounded Soak acceptance is still unsettled.
      // Re-read under the same Recovery mutation lock immediately before commit.
      const predecessorLookup = timedSoakingPredecessorForSuccessor(config, session);
      if (predecessorLookup.inventoryIncomplete && !predecessorLookup.predecessor) {
        throw new Error('RELEASE_SESSION_INVENTORY_INCOMPLETE_BEFORE_CUTOVER');
      }
      if (predecessorLookup.predecessor) {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: 'RELEASE_SESSION_CUTOVER_DEFERRED_FOR_UNACCEPTED_PREDECESSOR',
          releaseSession: session,
        };
      }
      try {
        assertStableReleaseSessionIdentityCurrent(config, session.stableRelease);
        const stableBefore = await verifyLocalRuntimeForReleaseCutover(config);
        if (!stableBefore.ok) {
          const reasonCodes = stableBefore.runtime.reasonCodes.join(',') || 'unknown';
          audit(config, 'release_session_cutover_precondition_deferred', {
            sessionId,
            detail: 'stable Runtime verification is temporarily unavailable before cutover',
            reasonCodes,
          });
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail: `RELEASE_SESSION_STABLE_RUNTIME_VERIFICATION_DEFERRED: ${reasonCodes}`,
            releaseSession: session,
          };
        }
        if (
          stableBefore.releases.active?.revision !== session.stableRelease.releaseId ||
          stableBefore.releases.active?.artifactIdentity !== session.stableRelease.artifactIdentity
        )
          throw new Error('RELEASE_SESSION_STABLE_RUNTIME_IDENTITY_CHANGED');

        const candidateConfig = candidateRecoveryConfig(session);
        const candidateBefore = await verifyLocalRuntimeForReleaseCutover(candidateConfig);
        if (
          !candidateBefore.ok ||
          candidateBefore.releases.active?.revision !== candidateRelease.releaseId ||
          candidateBefore.releases.active?.artifactIdentity !== candidateRelease.artifactIdentity
        )
          throw new Error('RELEASE_SESSION_CANDIDATE_NO_LONGER_VERIFIED');
        if (runtimeReleaseTreeSha256(dirname(candidateRelease.manifestPath)) !== candidateRelease.treeSha256) {
          throw new Error('RELEASE_SESSION_CANDIDATE_TREE_CHANGED');
        }

        const promoted = promotePortableRuntimeRelease({
          sourceManifestPath: candidateRelease.manifestPath,
          targetControllerHome: config.controllerHome,
          expectedTreeSha256: candidateRelease.treeSha256,
        });
        if (
          promoted.releaseId !== candidateRelease.releaseId ||
          promoted.artifactIdentity !== candidateRelease.artifactIdentity ||
          promoted.manifestSha256 !== candidateRelease.manifestSha256 ||
          promoted.treeSha256 !== candidateRelease.treeSha256
        )
          throw new Error('RELEASE_SESSION_PROMOTION_IDENTITY_MISMATCH');

        // Promotion writes only a new immutable release tree. Stable A must still
        // be the exact frozen authority before we enter the one cutover attempt.
        assertStableReleaseSessionIdentityCurrent(config, session.stableRelease);
        const stableAfterPromotion = await verifyLocalRuntimeForReleaseCutover(config);
        if (!stableAfterPromotion.ok) {
          const reasonCodes = stableAfterPromotion.runtime.reasonCodes.join(',') || 'unknown';
          audit(config, 'release_session_cutover_post_promotion_verification_deferred', {
            sessionId,
            detail:
              'stable Runtime verification is temporarily unavailable after immutable promotion and before activation',
            reasonCodes,
          });
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail: `RELEASE_SESSION_STABLE_POST_PROMOTION_VERIFICATION_DEFERRED: ${reasonCodes}`,
            releaseSession: session,
          };
        }
        if (
          stableAfterPromotion.releases.active?.revision !== session.stableRelease.releaseId ||
          stableAfterPromotion.releases.active?.artifactIdentity !== session.stableRelease.artifactIdentity
        )
          throw new Error('RELEASE_SESSION_STABLE_CHANGED_DURING_PROMOTION');

        // Withdraw admission from the existing Package Connector generation.
        // HTTP activity is diagnostic, not release authority: the canonical
        // Runtime stop owns bounded request draining and explicit outcome-unknown
        // settlement before socket teardown. The marker is scoped to this Stable A Connector
        // authority generation; Candidate/rollback rebinds change that generation
        // and therefore remain able to perform post-cutover verification.
        const connectorAuthority = readPackageConnectorServiceAuthority(config.controllerHome);
        const connectorDrain = connectorAuthority
          ? armPackageConnectorCutoverDrain({
              controllerHome: config.controllerHome,
              sessionId,
              stableReleaseId: session.stableRelease.releaseId,
              connectorAuthority,
            })
          : undefined;
        try {
          const readiness = await probeReleaseCutoverReadiness(config);
          if (!readiness.ready) {
            audit(config, 'release_session_cutover_mcp_activity', {
              sessionId,
              detail: readiness.detail,
              activeSessions: readiness.activeSessions,
              activePosts: readiness.activePosts,
              oldestActivePostAgeMs: readiness.oldestActivePostAgeMs,
              activeStreams: readiness.activeStreams,
              initializing: readiness.initializing,
              latestActivityAgeMs: readiness.latestActivityAgeMs,
              connectorDrainArmed: Boolean(connectorDrain),
              requestKind: requestId?.startsWith('recovery-auto-release:') ? 'automatic' : 'explicit',
            });
          }

          // Re-evaluate at the actual commit boundary: preceding readiness
          // and transport observation can consume the remainder of the Soak window.
          const finalPredecessorLookup = timedSoakingPredecessorForSuccessor(config, session);
          if (finalPredecessorLookup.inventoryIncomplete && !finalPredecessorLookup.predecessor) {
            throw new Error('RELEASE_SESSION_INVENTORY_INCOMPLETE_BEFORE_CUTOVER');
          }
          if (finalPredecessorLookup.predecessor) {
            return {
              ok: false as const,
              attempted: false,
              noOp: true,
              detail: 'RELEASE_SESSION_CUTOVER_DEFERRED_FOR_UNACCEPTED_PREDECESSOR',
              releaseSession: session,
            };
          }
          session = advanceReleaseSession({
            controllerHome: config.controllerHome,
            sessionId,
            expectedRevision: session.revision,
            phase: 'cutover_attempting',
            receipts: [
              {
                id: 'cutover_attempt',
                kind: 'cutover',
                summary: `byte-identical Candidate B ${candidateRelease.releaseId} promoted to Stable A release storage; beginning the single fenced cutover attempt`,
              },
            ],
          });

          const activation = await activateRuntimeReleaseInternal(
            config,
            promoted.manifestPath,
            {
              verifyLocal: verifyLocalRuntimeForReleaseActivation,
              observeLocal: observePrimaryRuntimeActivationReadiness,
            },
            {
              ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
              expectedAuthorityRevision: session.stableRelease.authorityRevision,
              expectedActiveReleaseId: session.stableRelease.releaseId,
              expectedSourceRepositoryId: releaseSessionSourceRepositoryId(session),
              expectedSourceRevision: session.sourceRevision,
              releaseSessionId: session.sessionId,
            },
            releaseSessionLock,
          );

          return reconcileCutoverAttempt(
            activation.ok
              ? 'cutover activation completed; reconciling canonical Runtime identity before phase progression'
              : `cutover activation returned failure: ${activation.detail}`,
            activation,
          );
        } finally {
          if (connectorDrain) clearPackageConnectorCutoverDrain(config.controllerHome);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const latest = readReleaseSession(config.controllerHome, sessionId) ?? session;
        session = latest;
        if (latest.phase === 'cutover_attempting' || latest.phase === 'cutover_committed') {
          return resumeInterruptedCutover(`cutover interrupted after entering ${latest.phase}: ${detail}`);
        }
        if (latest.phase === 'cutover_eligible') {
          const retirement = await stopReleaseSessionCandidateService(latest);
          if (!retirement.ok) {
            audit(config, 'release_session_candidate_retirement_failed', {
              sessionId,
              phase: latest.phase,
              candidateControllerHome: latest.candidate.controllerHome,
              detail: retirement.detail,
              cutoverError: detail,
            });
            return {
              ok: false as const,
              attempted: false,
              noOp: true,
              detail: `${detail}; Candidate B retirement failed: ${retirement.detail}`,
              releaseSession: latest,
            };
          }
          try {
            session = advanceReleaseSession({
              controllerHome: config.controllerHome,
              sessionId,
              expectedRevision: latest.revision,
              phase: 'failed',
              receipts: [
                {
                  id: 'cutover_precondition_failed',
                  kind: 'cutover',
                  summary: `${detail}; Candidate B retired`.slice(0, 500),
                },
              ],
            });
            cleanupRetiredCandidateLane(config, session);
          } catch {
            /* preserve original cutover precondition failure */
          }
          audit(config, 'release_session_cutover_precondition_failed', {
            sessionId,
            detail,
            candidateRetired: true,
          });
        }
        return { ok: false as const, attempted: false, noOp: true, detail, releaseSession: session };
      }
    },
  );
  if (!locked.acquired) return { ok: false, attempted: false, noOp: true, detail: recoveryBusyDetail(locked.owner) };
  const successorRollback = /^RELEASE_SESSION_TIMED_PREDECESSOR_ROLLBACK_REQUIRED:(.+)$/.exec(locked.value.detail);
  if (!successorRollback) return locked.value;

  const predecessorSessionId = successorRollback[1];
  const successorResult = await rollbackConfiguredRuntimeReleaseSession(
    config,
    sessionId,
    {},
    requestId?.trim() ? `${requestId.trim()}:timed-predecessor-successor-rollback` : undefined,
  );
  const predecessor = readReleaseSession(config.controllerHome, predecessorSessionId);
  if (!predecessor || predecessor.phase !== 'soaking' || !releaseSessionAcceptanceTimedOut(predecessor, Date.now())) {
    return {
      ...successorResult,
      ok: false,
      attempted: true,
      detail: `unaccepted predecessor ${predecessorSessionId} remains authoritative; successor ${sessionId} was unwound first: ${successorResult.detail}`,
    };
  }

  const predecessorResult = await rollbackConfiguredRuntimeReleaseSession(
    config,
    predecessorSessionId,
    {},
    requestId?.trim() ? `${requestId.trim()}:timed-predecessor-timeout-rollback` : undefined,
  );
  return {
    ...predecessorResult,
    detail: `successor ${sessionId} was unwound to predecessor ${predecessorSessionId} before enforcing its acceptance deadline; ${predecessorResult.detail}`,
  };
}

export async function cancelReleaseSessionUnderLockImpl(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  initialSession: ReleaseSession,
  reason: string,
): Promise<ConfiguredRuntimeActivationResult> {
  let session = initialSession;
  if (session.phase === 'failed') {
    return {
      ok: true,
      attempted: false,
      noOp: true,
      detail: 'ReleaseSession is already terminal failed',
      releaseSession: session,
    };
  }
  if (['cutover_attempting', 'cutover_committed', 'soaking'].includes(session.phase)) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `RELEASE_SESSION_CANCEL_AFTER_CUTOVER_FORBIDDEN: ${session.phase}; use exact ReleaseSession rollback/soak resolution`,
      releaseSession: session,
    };
  }
  if (session.phase === 'known_good' || session.phase === 'rolled_back') {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `RELEASE_SESSION_CANCEL_TERMINAL: ${session.phase}`,
      releaseSession: session,
    };
  }

  const priorPhase = session.phase;
  if (['candidate_booted', 'candidate_verified', 'cutover_eligible'].includes(session.phase)) {
    const retirement = await stopReleaseSessionCandidateService(session);
    if (!retirement.ok) {
      return {
        ok: false,
        attempted: true,
        detail: `RELEASE_SESSION_CANCEL_CANDIDATE_RETIRE_FAILED: ${retirement.detail}`,
        releaseSession: session,
      };
    }
  }

  session = advanceReleaseSession({
    controllerHome: config.controllerHome,
    sessionId: session.sessionId,
    expectedRevision: session.revision,
    phase: 'failed',
    receipts: [
      {
        id: 'candidate_cancelled',
        kind: 'candidate_canary',
        summary: `Candidate B was retired before cutover: ${reason}`.slice(0, 500),
      },
    ],
  });
  const cleanup = cleanupRetiredCandidateLane(config, session);
  audit(config, cleanup.ok ? 'release_session_cancelled' : 'release_session_cancelled_cleanup_failed', {
    sessionId: session.sessionId,
    priorPhase,
    candidateControllerHome: session.candidate.controllerHome,
    reason,
    cleanupDetail: cleanup.detail,
  });
  return {
    ok: cleanup.ok,
    attempted: true,
    detail: cleanup.ok
      ? 'ReleaseSession Candidate B was terminalized failed and its isolated lane was retired before cutover; Stable A remained unchanged'
      : `ReleaseSession was terminalized failed but Candidate B lane cleanup failed: ${cleanup.detail}`,
    releaseSession: session,
  };
}

export async function cancelConfiguredRuntimeReleaseSessionImpl(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  const { recoveryBusyDetail, withLock, cancelReleaseSessionUnderLock } = deps;
  const locked = await withLock(
    config,
    {
      action: 'release_session_cancel',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async () => {
      const session = readReleaseSession(config.controllerHome, sessionId);
      if (!session) return { ok: false as const, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
      return cancelReleaseSessionUnderLockImpl(deps, config, session, 'explicit Recovery cancellation');
    },
  );
  if (!locked.acquired) {
    return { ok: false, attempted: false, noOp: true, detail: recoveryBusyDetail(locked.owner) };
  }
  return locked.value;
}
