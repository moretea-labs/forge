import { randomUUID } from 'crypto';
import { dirname, join, resolve } from 'path';
import { assertStorageHeadroom } from '../shared/storage-capacity';
import { cleanupControllerReleaseHistory } from '../control-plane/release-retention';
import {
  assertRuntimeReleaseFiles,
  runtimeReleaseTreeSha256,
  stageRuntimeReleaseFromCandidateSource,
  withRuntimeReleaseSourceSnapshot,
} from '../root/release-materialize';
import { readRuntimeReleaseAuthority } from '../root/release-store';
import {
  materializeCandidateExecutionLane,
  planCandidateExecutionLane,
  readStableExecutionLane,
} from '../root/runtime-lane';
import {
  advanceReleaseSession,
  createReleaseSession,
  listCompleteReleaseSessions,
  readReleaseSession,
  releaseSessionCandidateIsRetired,
  releaseSessionSourceRepositoryId,
  releaseSessionIsSoakingPredecessorOfStable,
  releaseSessionIsSoakingSupersededByStableAuthority,
  releaseSessionIsSoakingSupersededByFailedCutoverCompensation,
  type ReleaseSession,
  type ReleaseSessionCandidateRelease,
} from '../release/release-session';
import {
  audit,
  type ConfiguredRuntimeActivationResult,
  type RecoveryConfig,
  type RecoveryLockIntent,
} from './recovery-shared';
import { cleanupRetiredCandidateLane, reconcileOrphanCandidateLanes } from './candidate-service-lifecycle';
import type {
  ConfiguredRuntimeActivationDependencies,
  ReleaseSessionCoreDeps,
  RuntimeReleaseSourceSelection,
} from './core-types';
import { RELEASE_SESSION_BUILD_COMMIT_LOCK_WAIT_MS, candidateRecoveryConfig, sleep } from './release-session-helpers';

export async function prepareConfiguredRuntimeReleaseSessionImpl(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  dependencies: Pick<ConfiguredRuntimeActivationDependencies, 'stage' | 'materializeCandidateLane'> = {},
  requestId?: string,
  sourceRepositoryId?: string,
  expectedSourceRevision?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  const {
    releaseAuthority,
    activeAuthorityRelease,
    knownGood,
    matchingKnownGood,
    liveRuntimeOwnsRelease,
    recoveryBusyDetail,
    withLock,
    verifyStableRuntime,
    reconcileKnownGoodRecoveryRetention,
    estimateReleaseSessionCandidateBytes,
    resolveRuntimeReleaseSourceSelection,
    configuredRuntimeReleaseSourceState,
    allocateCandidateLoopbackPort,
    stableReleaseSessionIdentity,
    sameStableReleaseSessionIdentity,
    assertStableReleaseSessionIdentityCurrent,
    candidateControllerHomeForSession,
    cancelReleaseSessionUnderLock,
  } = deps;
  let selection: RuntimeReleaseSourceSelection;
  try {
    selection = resolveRuntimeReleaseSourceSelection(config.controllerHome, sourceRepositoryId, expectedSourceRevision);
  } catch (error) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const {
    sourceRoot,
    sourceRepositoryId: selectedSourceRepositoryId,
    sourceRevision: selectedSourceRevision,
  } = selection;

  const verifiedStable = await verifyStableRuntime(config);
  if (!verifiedStable.ok) {
    return { ok: false, attempted: false, noOp: true, detail: 'RELEASE_SESSION_STABLE_RUNTIME_NOT_VERIFIED' };
  }

  const locked = await withLock(
    config,
    {
      action: 'release_session_prepare',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async () => {
      const stable = readStableExecutionLane(config.controllerHome);
      const stableRelease = stableReleaseSessionIdentity(config);

      // ReleaseSession owns semantic progression. This Recovery lock serializes only
      // physical preparation. Resume the exact source_frozen session after an
      // interruption instead of inventing a second release authority.
      const inventory = listCompleteReleaseSessions(config.controllerHome);
      if (inventory.invalidSessionFiles.length > 0) {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: `RELEASE_SESSION_INVENTORY_INCOMPLETE: invalid=${inventory.invalidSessionFiles.join(',') || 'none'}`,
        };
      }
      const unresolvedCutover = inventory.sessions.find(
        (existing) => existing.phase === 'cutover_attempting' || existing.phase === 'cutover_committed',
      );
      if (unresolvedCutover) {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail:
            'RELEASE_SESSION_PREPARE_REQUIRES_RECONCILIATION: ' +
            unresolvedCutover.sessionId +
            ':' +
            unresolvedCutover.phase,
          releaseSession: unresolvedCutover,
        };
      }
      const unresolvedSoak = inventory.sessions.find(
        (existing) =>
          existing.phase === 'soaking' &&
          existing.sourceRevision === selectedSourceRevision &&
          releaseSessionSourceRepositoryId(existing) === selectedSourceRepositoryId &&
          releaseSessionIsSoakingPredecessorOfStable(existing, stableRelease),
      );
      if (unresolvedSoak) {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: 'RELEASE_SESSION_PREPARE_REQUIRES_SOAK_RESOLUTION: ' + unresolvedSoak.sessionId,
          releaseSession: unresolvedSoak,
        };
      }
      await reconcileOrphanCandidateLanes(config, stable, inventory.sessions);
      let resumableMatchingSession: ReleaseSession | undefined;
      for (const existing of [...inventory.sessions].sort((left, right) =>
        left.updatedAt.localeCompare(right.updatedAt),
      )) {
        // Candidate B becomes disposable once the semantic ReleaseSession says it
        // is retired. Cleanup is deliberately retried here because process death
        // can happen after the phase CAS but before the physical lane removal. The
        // remover is session/path fenced and idempotent, so this reconciles leaked
        // bytes without creating another retention authority.
        if (releaseSessionCandidateIsRetired(existing)) cleanupRetiredCandidateLane(config, existing);
        if (existing.phase === 'failed' || existing.phase === 'rolled_back' || existing.phase === 'known_good')
          continue;
        const preparationReusablePhase =
          existing.phase === 'source_frozen' ||
          existing.phase === 'built' ||
          existing.phase === 'static_verified' ||
          existing.phase === 'candidate_booted' ||
          existing.phase === 'candidate_verified' ||
          existing.phase === 'cutover_eligible';
        if (
          preparationReusablePhase &&
          existing.sourceRevision === selectedSourceRevision &&
          releaseSessionSourceRepositoryId(existing) === selectedSourceRepositoryId &&
          sameStableReleaseSessionIdentity(existing.stableRelease, stableRelease)
        ) {
          if (resumableMatchingSession) {
            return {
              ok: false as const,
              attempted: false,
              noOp: true,
              detail: `RELEASE_SESSION_MULTIPLE_ACTIVE: ${resumableMatchingSession.sessionId}:${resumableMatchingSession.phase},${existing.sessionId}:${existing.phase}`,
            };
          }
          resumableMatchingSession = existing;
          continue;
        }
        if (existing.phase === 'cutover_attempting' || existing.phase === 'cutover_committed') {
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail: `RELEASE_SESSION_PREPARE_REQUIRES_RECONCILIATION: ${existing.sessionId}:${existing.phase}`,
            releaseSession: existing,
          };
        }
        if (existing.phase === 'soaking') {
          const candidateIsCurrentStable = releaseSessionIsSoakingPredecessorOfStable(existing, stableRelease);
          if (
            candidateIsCurrentStable &&
            existing.sourceRevision === selectedSourceRevision &&
            releaseSessionSourceRepositoryId(existing) === selectedSourceRepositoryId
          ) {
            return {
              ok: false as const,
              attempted: false,
              noOp: true,
              detail: `RELEASE_SESSION_PREPARE_REQUIRES_SOAK_RESOLUTION: ${existing.sessionId}`,
              releaseSession: existing,
            };
          }
          if (candidateIsCurrentStable) {
            // A newer source is allowed to prepare against the exact release that
            // this predecessor already cut over. The predecessor remains soaking
            // so its rollback authority survives until the successor commits.
            continue;
          }
          if (releaseSessionIsSoakingSupersededByStableAuthority(existing, stableRelease)) {
            const superseded = advanceReleaseSession({
              controllerHome: config.controllerHome,
              sessionId: existing.sessionId,
              expectedRevision: existing.revision,
              phase: 'failed',
              receipts: [
                {
                  id: 'soak_superseded_by_runtime_authority',
                  kind: 'soak',
                  summary:
                    `Soaking release ${existing.candidateRelease?.releaseId ?? 'unknown'} was superseded by active Runtime authority ${stableRelease.releaseId}@${stableRelease.authorityRevision}`.slice(
                      0,
                      500,
                    ),
                },
              ],
            });
            audit(config, 'release_session_soak_superseded_by_runtime_authority', {
              sessionId: existing.sessionId,
              priorCutoverAuthorityRevision: existing.transaction?.cutoverAuthorityRevision,
              activeAuthorityRevision: stableRelease.authorityRevision,
              activeReleaseId: stableRelease.releaseId,
            });
            cleanupRetiredCandidateLane(config, superseded);
            continue;
          }
          // A later failed cutover may restore the same binary while advancing
          // the authority fence. Only its exact recorded compensation and a
          // healthy known-good stable Runtime can retire this stale soak.
          const authority = readRuntimeReleaseAuthority(config.controllerHome);
          const active = activeAuthorityRelease(config);
          const knownGood = active && matchingKnownGood(config, active);
          const compensated =
            authority?.revision === stableRelease.authorityRevision &&
            knownGood &&
            liveRuntimeOwnsRelease(config, knownGood)
              ? inventory.sessions.find((later) =>
                  releaseSessionIsSoakingSupersededByFailedCutoverCompensation(
                    existing,
                    later,
                    stableRelease,
                    authority.operationId,
                  ),
                )
              : undefined;
          if (compensated) {
            const superseded = advanceReleaseSession({
              controllerHome: config.controllerHome,
              sessionId: existing.sessionId,
              expectedRevision: existing.revision,
              phase: 'failed',
              receipts: [
                {
                  id: 'soak_superseded_by_compensated_cutover',
                  kind: 'soak',
                  summary: (
                    'Later failed cutover ' +
                    compensated.sessionId +
                    ' restored attested Stable A at authority ' +
                    stableRelease.authorityRevision
                  ).slice(0, 500),
                },
              ],
            });
            audit(config, 'release_session_soak_superseded_by_compensated_cutover', {
              sessionId: existing.sessionId,
              compensatingSessionId: compensated.sessionId,
              activeAuthorityRevision: stableRelease.authorityRevision,
            });
            cleanupRetiredCandidateLane(config, superseded);
            continue;
          }
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail: `RELEASE_SESSION_SOAK_RUNTIME_IDENTITY_MISMATCH: ${existing.sessionId}`,
            releaseSession: existing,
          };
        }
        const superseded = await cancelReleaseSessionUnderLock(
          config,
          existing,
          'superseded by a newer ReleaseSession source freeze',
        );
        if (!superseded.ok) return superseded;
      }

      const sourceState = configuredRuntimeReleaseSourceState(
        config,
        selectedSourceRepositoryId,
        selectedSourceRevision,
      );
      if (
        sourceState.activeSourceCommit === selectedSourceRevision &&
        sourceState.activeSourceRepositoryId === selectedSourceRepositoryId
      ) {
        if (resumableMatchingSession) {
          const retired = await cancelReleaseSessionUnderLock(
            config,
            resumableMatchingSession,
            'selected source commit and repository are already active in Stable A',
          );
          if (!retired.ok) return retired;
          return {
            ...retired,
            noOp: false,
            detail:
              'RELEASE_SESSION_SOURCE_ALREADY_ACTIVE: ' +
              selectedSourceRepositoryId +
              '@' +
              selectedSourceRevision +
              '; redundant pre-cutover Candidate B was retired',
          };
        }
        return {
          ok: true as const,
          attempted: false,
          noOp: true,
          detail: 'RELEASE_SESSION_SOURCE_ALREADY_ACTIVE: ' + selectedSourceRepositoryId + '@' + selectedSourceRevision,
        };
      }

      if (resumableMatchingSession && resumableMatchingSession.phase !== 'source_frozen') {
        return {
          ok: true as const,
          attempted: false,
          noOp: true,
          detail: `matching ReleaseSession ${resumableMatchingSession.sessionId} already advanced to ${resumableMatchingSession.phase}; preparation is idempotent and must not supersede it`,
          releaseSession: resumableMatchingSession,
        };
      }

      // Reconcile and reclaim only bytes that no current rollback authority needs.
      // This is one bounded lifecycle attempt, not a second GC owner, and it
      // retains fail-closed behavior whenever an authority cannot be proven.
      reconcileKnownGoodRecoveryRetention(config, verifiedStable);
      const releaseRetention = cleanupControllerReleaseHistory(config.controllerHome, {
        graceMs: 0,
        stagingGraceMs: 0,
        maxRemovals: 16,
      });
      if (releaseRetention.errors.length > 0) {
        throw new Error(
          `RELEASE_SESSION_RETENTION_RECONCILIATION_FAILED: ${releaseRetention.errors.slice(0, 3).join('; ')}`,
        );
      }

      // Capacity is operation-specific: the candidate is a measured copy of the
      // current immutable Runtime tree plus a consistent SQLite snapshot. The
      // global warning threshold is observability, not rollback reserve; existing
      // active/previous authorities are already allocated and protected above.
      const candidateRoot = join(dirname(resolve(config.controllerHome)), 'candidate-runtime-lanes');
      const storageEstimate = estimateReleaseSessionCandidateBytes(
        config,
        releaseAuthority(config)!.active.manifestPath,
      );
      assertStorageHeadroom(candidateRoot, {
        operation: 'release_session_prepare',
        requiredBytes: storageEstimate.requiredBytes,
        reserveBytes: storageEstimate.reserveBytes,
      });

      let session: ReleaseSession;
      let candidateLane: ReturnType<typeof planCandidateExecutionLane>;
      if (resumableMatchingSession) {
        session = resumableMatchingSession;
        candidateLane = session.candidate;
      } else {
        const nextSessionId = `release-${Date.now()}-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
        const candidatePort = await allocateCandidateLoopbackPort(stable.port);
        candidateLane = planCandidateExecutionLane({
          stable,
          candidateControllerHome: candidateControllerHomeForSession(config, nextSessionId),
          candidatePort,
          sessionId: nextSessionId,
        });
        session = createReleaseSession({
          controllerHome: config.controllerHome,
          sessionId: nextSessionId,
          stable,
          stableRelease,
          candidate: candidateLane,
          sourceRepositoryId: selectedSourceRepositoryId,
          sourceRevision: selectedSourceRevision,
        });
      }
      return {
        buildContext: {
          session,
          candidateLane,
          stableRelease,
          sourceRepositoryId: selectedSourceRepositoryId,
          sourceRevision: selectedSourceRevision,
        },
      };
    },
  );

  if (!locked.acquired) {
    return { ok: false, attempted: false, noOp: true, detail: recoveryBusyDetail(locked.owner) };
  }
  if (!('buildContext' in locked.value)) return locked.value;

  const {
    session: frozenSession,
    candidateLane,
    stableRelease,
    sourceRepositoryId: frozenSourceRepositoryId,
    sourceRevision,
  } = locked.value.buildContext;
  const sessionId = frozenSession.sessionId;

  // Building Candidate B is isolated work. Serialize it only inside Candidate B's
  // own ControllerHome so Stable A Recovery mutations are not blocked for the
  // duration of an immutable build.
  const candidateBuild = await withLock(
    candidateRecoveryConfig(frozenSession),
    {
      action: 'release_session_prepare',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async () => {
      try {
        (dependencies.materializeCandidateLane ?? materializeCandidateExecutionLane)({
          stable: frozenSession.stable,
          candidate: candidateLane,
        });
        const staged = withRuntimeReleaseSourceSnapshot({ sourceRoot, sourceRevision }, (frozenSourceRoot) =>
          (dependencies.stage ?? stageRuntimeReleaseFromCandidateSource)({
            controllerHome: candidateLane.controllerHome,
            sourceRoot: frozenSourceRoot,
            dependencyRoot: sourceRoot,
            sourceRepositoryId: frozenSourceRepositoryId,
          }),
        );
        assertRuntimeReleaseFiles(staged);
        if (staged.sourceCommit !== sourceRevision || staged.sourceRepositoryId !== frozenSourceRepositoryId)
          throw new Error('RELEASE_SESSION_SOURCE_IDENTITY_CHANGED_DURING_BUILD');
        const candidateRelease: ReleaseSessionCandidateRelease = {
          releaseId: staged.releaseId,
          manifestPath: staged.manifestPath,
          artifactIdentity: staged.artifactIdentity,
          manifestSha256: staged.manifestSha256,
          treeSha256: runtimeReleaseTreeSha256(staged.releasePath),
          sourceCommit: staged.sourceCommit,
          sourceRepositoryId: frozenSourceRepositoryId,
        };
        return { ok: true as const, staged, candidateRelease };
      } catch (error) {
        return { ok: false as const, detail: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  if (!candidateBuild.acquired) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'Candidate B build already in progress: ' + recoveryBusyDetail(candidateBuild.owner),
      releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? frozenSession,
    };
  }

  if (!candidateBuild.value.ok) {
    const detail = candidateBuild.value.detail;
    audit(config, 'release_session_candidate_build_failed', {
      sessionId,
      sourceRepositoryId: frozenSourceRepositoryId,
      sourceRevision,
      detail,
    });
    const failed = await withLock(
      config,
      {
        action: 'release_session_prepare',
        ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
      },
      async () => {
        const latest = readReleaseSession(config.controllerHome, sessionId);
        if (!latest) return { ok: false as const, attempted: true, detail, releaseSession: frozenSession };
        if (latest.revision !== frozenSession.revision || latest.phase !== 'source_frozen') {
          if (releaseSessionCandidateIsRetired(latest)) cleanupRetiredCandidateLane(config, latest);
          return {
            ok: false as const,
            attempted: true,
            detail: 'RELEASE_SESSION_BUILD_COMPLETION_STALE: ' + latest.phase + '@' + latest.revision + '; ' + detail,
            releaseSession: latest,
          };
        }
        const terminal = advanceReleaseSession({
          controllerHome: config.controllerHome,
          sessionId,
          expectedRevision: latest.revision,
          phase: 'failed',
          receipts: [{ id: 'build_failed', kind: 'build', summary: detail.slice(0, 500) }],
        });
        cleanupRetiredCandidateLane(config, terminal);
        return { ok: false as const, attempted: true, detail, releaseSession: terminal };
      },
    );
    if (!failed.acquired) {
      return {
        ok: false,
        attempted: true,
        detail: detail + '; build failure could not acquire Stable A commit lock: ' + recoveryBusyDetail(failed.owner),
        releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? frozenSession,
      };
    }
    return failed.value;
  }

  const { staged, candidateRelease } = candidateBuild.value;
  const commitIntent: RecoveryLockIntent = {
    action: 'release_session_prepare',
    ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
  };
  const commitBuiltCandidate = () =>
    withLock(config, commitIntent, async () => {
      const latest = readReleaseSession(config.controllerHome, sessionId);
      if (!latest) {
        return {
          ok: false as const,
          attempted: true,
          detail: 'RELEASE_SESSION_BUILD_COMPLETION_STALE: session disappeared before build commit',
        };
      }
      if (
        latest.revision !== frozenSession.revision ||
        latest.phase !== 'source_frozen' ||
        latest.sourceRevision !== sourceRevision ||
        latest.candidate.controllerHome !== frozenSession.candidate.controllerHome
      ) {
        if (releaseSessionCandidateIsRetired(latest)) cleanupRetiredCandidateLane(config, latest);
        return {
          ok: false as const,
          attempted: true,
          detail: 'RELEASE_SESSION_BUILD_COMPLETION_STALE: ' + latest.phase + '@' + latest.revision,
          releaseSession: latest,
        };
      }
      try {
        assertStableReleaseSessionIdentityCurrent(config, stableRelease);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const terminal = advanceReleaseSession({
          controllerHome: config.controllerHome,
          sessionId,
          expectedRevision: latest.revision,
          phase: 'failed',
          receipts: [{ id: 'build_stale_stable', kind: 'build', summary: detail.slice(0, 500) }],
        });
        cleanupRetiredCandidateLane(config, terminal);
        return { ok: false as const, attempted: true, detail, releaseSession: terminal };
      }

      const session = advanceReleaseSession({
        controllerHome: config.controllerHome,
        sessionId,
        expectedRevision: latest.revision,
        phase: 'built',
        candidateRelease,
        receipts: [
          {
            id: 'build',
            kind: 'build',
            summary: 'portable candidate ' + staged.releaseId + ' built under isolated Candidate B; Stable A unchanged',
          },
        ],
      });
      audit(config, 'release_session_candidate_built', {
        sessionId,
        sourceRepositoryId: frozenSourceRepositoryId,
        sourceRevision,
        stableReleaseId: stableRelease.releaseId,
        stableAuthorityRevision: stableRelease.authorityRevision,
        candidateControllerHome: candidateLane.controllerHome,
        candidatePort: candidateLane.port,
        candidateReleaseId: staged.releaseId,
        candidateTreeSha256: candidateRelease.treeSha256,
      });
      return {
        ok: true as const,
        attempted: true,
        detail:
          'configured Runtime source was built under Candidate B lock and committed with an exact Stable A/session CAS; Stable A was not stopped or activated',
        staged,
        releaseSession: session,
      };
    });

  let committed = await commitBuiltCandidate();
  const commitDeadline = Date.now() + RELEASE_SESSION_BUILD_COMMIT_LOCK_WAIT_MS;
  while (!committed.acquired && Date.now() < commitDeadline) {
    await sleep(250);
    committed = await commitBuiltCandidate();
  }
  if (!committed.acquired) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail:
        'Candidate B build completed; Stable A commit lock remained busy after bounded wait: ' +
        recoveryBusyDetail(committed.owner),
      staged,
      releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? frozenSession,
    };
  }
  return committed.value;
}
