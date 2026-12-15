import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { dirname } from 'path';
import { observeRuntimeStatus } from '../root/status';
import { loadRuntimeReleaseManifest } from '../root/release-manifest';
import { runtimeReleaseTreeSha256 } from '../root/release-materialize';
import { readRuntimeReleaseAuthority } from '../root/release-store';
import {
  advanceReleaseSession,
  readReleaseSession,
  releaseSessionCandidateIsRetired,
  type ReleaseSession,
} from '../release/release-session';
import {
  audit,
  command,
  type CommandRunner,
  type ConfiguredRuntimeActivationResult,
  type RecoveryConfig,
  type RecoveryLockIntent,
} from './recovery-shared';
import {
  candidateCanaryReceipts,
  cleanupRetiredCandidateLane,
  installReleaseSessionCandidateService,
  stopReleaseSessionCandidateService,
} from './candidate-service-lifecycle';
import type { ReleaseSessionCandidateVerificationDependencies, ReleaseSessionCoreDeps } from './core-types';
import {
  RELEASE_SESSION_BUILD_COMMIT_LOCK_WAIT_MS,
  RELEASE_SESSION_CANDIDATE_VERIFY_TIMEOUT_MS,
  candidateRecoveryConfig,
  sameReleaseSessionIdentity,
  sleep,
} from './release-session-helpers';

async function failBootedReleaseSessionCandidateCanary(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  session: ReleaseSession,
  detail: string,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  const { withLock, recoveryBusyDetail } = deps;
  const retirement = await stopReleaseSessionCandidateService(session, command);
  const terminalDetail = retirement.ok ? detail : detail + '; Candidate B retirement failed: ' + retirement.detail;
  const committed = await withLock(
    config,
    {
      action: 'release_session_candidate_boot',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async () => {
      const latest = readReleaseSession(config.controllerHome, session.sessionId);
      if (!latest) {
        return { ok: false as const, attempted: true, detail: terminalDetail, releaseSession: session };
      }
      if (
        latest.revision !== session.revision ||
        latest.phase !== 'candidate_booted' ||
        !sameReleaseSessionIdentity(latest.candidateRelease, session.candidateRelease)
      ) {
        return {
          ok: false as const,
          attempted: true,
          detail: 'RELEASE_SESSION_CANDIDATE_CANARY_COMPLETION_STALE: ' + latest.phase + '@' + latest.revision,
          releaseSession: latest,
        };
      }
      if (!retirement.ok) {
        return { ok: false as const, attempted: true, detail: terminalDetail, releaseSession: latest };
      }
      const terminal = advanceReleaseSession({
        controllerHome: config.controllerHome,
        sessionId: latest.sessionId,
        expectedRevision: latest.revision,
        phase: 'failed',
        receipts: [{ id: 'candidate_failed', kind: 'candidate_canary', summary: terminalDetail.slice(0, 500) }],
      });
      cleanupRetiredCandidateLane(config, terminal);
      return { ok: false as const, attempted: true, detail: terminalDetail, releaseSession: terminal };
    },
  );
  audit(config, 'release_session_candidate_failed', {
    sessionId: session.sessionId,
    detail,
    candidateRetired: retirement.ok,
    candidateRetirementDetail: retirement.detail,
  });
  if (!committed.acquired) {
    return {
      ok: false,
      attempted: true,
      detail: terminalDetail + '; Stable A failure-commit lock is busy: ' + recoveryBusyDetail(committed.owner),
      releaseSession: readReleaseSession(config.controllerHome, session.sessionId) ?? session,
    };
  }
  return committed.value;
}

export async function verifyBootedReleaseSessionCandidateCanariesImpl(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  sessionId: string,
  requestId: string | undefined,
  dependencies: ReleaseSessionCandidateVerificationDependencies,
): Promise<ConfiguredRuntimeActivationResult> {
  const { recoveryBusyDetail, withLock, restartPrimaryRuntime, assertStableReleaseSessionIdentityCurrent } = deps;
  const session = readReleaseSession(config.controllerHome, sessionId);
  if (!session) return { ok: false, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
  if (session.phase === 'cutover_eligible') {
    return {
      ok: true,
      attempted: false,
      noOp: true,
      detail: 'Candidate B is already cutover-eligible',
      releaseSession: session,
    };
  }
  if (session.phase !== 'candidate_booted') {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'RELEASE_SESSION_CANDIDATE_CANARY_REQUIRES_BOOTED: ' + session.phase,
      releaseSession: session,
    };
  }
  const candidateRelease = session.candidateRelease;
  if (!candidateRelease) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'RELEASE_SESSION_CANDIDATE_RELEASE_REQUIRED',
      releaseSession: session,
    };
  }

  const observeCandidateRuntime = dependencies.observeCandidateRuntime ?? observeRuntimeStatus;
  const candidateConfig = candidateRecoveryConfig(session);
  const candidateAuthority = readRuntimeReleaseAuthority(session.candidate.controllerHome);
  const candidateObservation = observeCandidateRuntime(session.candidate.controllerHome);
  const restartCandidateRuntime = dependencies.restartCandidateRuntime ?? restartPrimaryRuntime;
  const restarted = await restartCandidateRuntime(candidateConfig, {
    forceHealthyRestart: true,
    requestId: requestId?.trim() ? requestId.trim() + ':candidate-restart' : undefined,
    expectedAuthorityRevision: candidateAuthority?.revision,
    expectedActiveReleaseId: candidateRelease.releaseId,
    expectedRuntimeInstanceId: candidateObservation.snapshot?.runtimeInstanceId,
    repairPrimaryConnectorBinding: async () => ({
      ok: true,
      attempted: false,
      noOp: true,
      detail: 'Candidate B owns no primary Connector; Stable A Connector lifecycle is independent',
    }),
  });

  const restartAlreadyPerformedByConcurrentCanary =
    !restarted.ok &&
    !restarted.attempted &&
    restarted.noOp &&
    restarted.detail.startsWith('RECOVERY_RUNTIME_RESTART_STALE_INSTANCE:');
  if (!restarted.ok && !restartAlreadyPerformedByConcurrentCanary) {
    if (
      !restarted.attempted &&
      restarted.noOp &&
      restarted.detail.startsWith('Recovery mutation already in progress:')
    ) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'Candidate B canary already in progress: ' + restarted.detail,
        releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? session,
      };
    }
    return failBootedReleaseSessionCandidateCanary(
      deps,
      config,
      session,
      'RELEASE_SESSION_CANDIDATE_RECOVERY_RESTART_FAILED: ' + restarted.detail,
      requestId,
    );
  }
  // A concurrent canary may have completed the Candidate B restart after this
  // invocation captured its expected instance ID. Accept only its fresh full
  // verification; candidateCanaryReceipts still checks live readiness and diagnostics.
  const verifiedCandidate = restarted.verify;
  if (!verifiedCandidate) {
    return failBootedReleaseSessionCandidateCanary(
      deps,
      config,
      session,
      'RELEASE_SESSION_CANDIDATE_RECOVERY_RESTART_VERIFICATION_MISSING',
      requestId,
    );
  }

  let receipts: Array<{ id: string; kind: 'candidate_canary'; summary: string }>;
  try {
    receipts = candidateCanaryReceipts(session, verifiedCandidate, observeCandidateRuntime);
  } catch (error) {
    return failBootedReleaseSessionCandidateCanary(
      deps,
      config,
      session,
      error instanceof Error ? error.message : String(error),
      requestId,
    );
  }

  const committed = await withLock(
    config,
    {
      action: 'release_session_candidate_boot',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async () => {
      let latest = readReleaseSession(config.controllerHome, sessionId);
      if (!latest) {
        return {
          ok: false as const,
          attempted: true,
          detail: 'RELEASE_SESSION_CANDIDATE_CANARY_COMPLETION_STALE: session missing',
        };
      }
      if (
        latest.phase === 'cutover_eligible' &&
        sameReleaseSessionIdentity(latest.candidateRelease, candidateRelease)
      ) {
        return {
          ok: true as const,
          attempted: false,
          noOp: true,
          detail: 'Candidate B is already cutover-eligible; duplicate canary completion ignored',
          releaseSession: latest,
        };
      }
      if (
        latest.revision !== session.revision ||
        latest.phase !== 'candidate_booted' ||
        latest.candidate.controllerHome !== session.candidate.controllerHome ||
        !sameReleaseSessionIdentity(latest.candidateRelease, candidateRelease)
      ) {
        return {
          ok: false as const,
          attempted: true,
          detail: 'RELEASE_SESSION_CANDIDATE_CANARY_COMPLETION_STALE: ' + latest.phase + '@' + latest.revision,
          releaseSession: latest,
        };
      }
      assertStableReleaseSessionIdentityCurrent(config, latest.stableRelease);
      latest = advanceReleaseSession({
        controllerHome: config.controllerHome,
        sessionId,
        expectedRevision: latest.revision,
        phase: 'candidate_verified',
        receipts,
      });
      latest = advanceReleaseSession({
        controllerHome: config.controllerHome,
        sessionId,
        expectedRevision: latest.revision,
        phase: 'cutover_eligible',
      });
      audit(config, 'release_session_candidate_verified', {
        sessionId,
        candidateReleaseId: candidateRelease.releaseId,
        candidateControllerHome: latest.candidate.controllerHome,
        candidatePort: latest.candidate.port,
        stableReleaseId: latest.stableRelease.releaseId,
      });
      return {
        ok: true as const,
        attempted: true,
        detail:
          'Candidate B restart and MCP/Scheduler/Controller canaries ran under Candidate B ownership and committed through exact Stable A/session CAS',
        releaseSession: latest,
      };
    },
  );
  if (!committed.acquired) {
    return {
      ok: false,
      attempted: true,
      detail:
        'Candidate B canaries passed; Stable A canary-commit lock is busy: ' + recoveryBusyDetail(committed.owner),
      releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? session,
    };
  }
  return committed.value;
}

async function failReleaseSessionCandidateBoot(
  config: RecoveryConfig,
  initial: ReleaseSession,
  detail: string,
  runCommand: CommandRunner,
): Promise<ConfiguredRuntimeActivationResult> {
  let session = initial;
  const retirement = await stopReleaseSessionCandidateService(session, runCommand);
  const terminalDetail = retirement.ok ? detail : `${detail}; Candidate B retirement failed: ${retirement.detail}`;
  try {
    const latest = readReleaseSession(config.controllerHome, session.sessionId) ?? session;
    session = latest;
    if (retirement.ok && !['failed', 'rolled_back', 'known_good'].includes(latest.phase)) {
      session = advanceReleaseSession({
        controllerHome: config.controllerHome,
        sessionId: latest.sessionId,
        expectedRevision: latest.revision,
        phase: 'failed',
        receipts: [{ id: 'candidate_failed', kind: 'candidate_canary', summary: terminalDetail.slice(0, 500) }],
      });
    }
    if (retirement.ok && ['failed', 'rolled_back'].includes(session.phase)) {
      cleanupRetiredCandidateLane(config, session);
    }
  } catch {
    /* preserve original Candidate B failure */
  }
  audit(config, 'release_session_candidate_failed', {
    sessionId: session.sessionId,
    detail,
    candidateRetired: retirement.ok,
    candidateRetirementDetail: retirement.detail,
  });
  return { ok: false, attempted: true, detail: terminalDetail, releaseSession: session };
}

interface ReleaseSessionCandidateBootContext {
  session: ReleaseSession;
  candidateConfig: RecoveryConfig;
  runCommand: CommandRunner;
}

type ReleaseSessionCandidateBootStep =
  | (ConfiguredRuntimeActivationResult & { continueCandidateCanary?: true })
  | { bootContext: ReleaseSessionCandidateBootContext };

export async function bootAndVerifyConfiguredRuntimeReleaseSessionCandidateImpl(
  deps: ReleaseSessionCoreDeps,
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
  dependencies: ReleaseSessionCandidateVerificationDependencies = {},
): Promise<ConfiguredRuntimeActivationResult> {
  const {
    recoveryBusyDetail,
    withLock,
    verifyLocalRuntime,
    observePrimaryRuntimeActivationReadiness,
    verifyPrimaryRuntimeAfterStart,
    assertStableReleaseSessionIdentityCurrent,
  } = deps;
  const locked = await withLock(
    config,
    {
      action: 'release_session_candidate_boot',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async (): Promise<ReleaseSessionCandidateBootStep> => {
      let session = readReleaseSession(config.controllerHome, sessionId);
      if (!session) return { ok: false as const, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
      if (session.phase === 'candidate_booted') {
        const candidateSession = session;
        const observeCandidateRuntime = dependencies.observeCandidateRuntime ?? observeRuntimeStatus;
        const candidateConfig = candidateRecoveryConfig(candidateSession);
        // A restart briefly makes Runtime observation report running=false while
        // its launchd job is unloaded. Never interpret that transient state as an
        // interrupted canary until we own Candidate B's Recovery lock: otherwise
        // a duplicate Stable A invocation can uninstall the plist underneath the
        // in-flight restart and make launchctl restart fail.
        const candidateInspection = await withLock(
          candidateConfig,
          {
            action: 'release_session_candidate_boot',
            ...(requestId?.trim() ? { requestId: requestId.trim() + ':inspect-candidate' } : {}),
          },
          async () => {
            let candidateObservation: ReturnType<typeof observeRuntimeStatus>;
            try {
              candidateObservation = observeCandidateRuntime(candidateSession.candidate.controllerHome);
            } catch (error) {
              return {
                kind: 'unknown' as const,
                detail:
                  'Candidate B owner state is uncertain; preserving the booted candidate: ' +
                  (error instanceof Error ? error.message : String(error)),
              };
            }
            if (candidateObservation.running) return { kind: 'running' as const };

            const retirement = await stopReleaseSessionCandidateService(candidateSession);
            if (!retirement.ok) {
              return {
                kind: 'retirement_failed' as const,
                detail: 'Candidate B boot/restart canary was interrupted and retirement failed: ' + retirement.detail,
              };
            }
            const latest = readReleaseSession(config.controllerHome, sessionId);
            if (!latest || latest.revision !== candidateSession.revision || latest.phase !== 'candidate_booted') {
              return {
                kind: 'stale' as const,
                latest,
              };
            }
            const terminal = advanceReleaseSession({
              controllerHome: config.controllerHome,
              sessionId,
              expectedRevision: latest.revision,
              phase: 'failed',
              receipts: [
                {
                  id: 'candidate_failed',
                  kind: 'candidate_canary',
                  summary:
                    'Candidate B boot/restart canary was interrupted; Candidate B was retired before terminalizing the ReleaseSession',
                },
              ],
            });
            return { kind: 'retired' as const, session: terminal };
          },
        );
        if (!candidateInspection.acquired) {
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail:
              'Candidate B mutation already in progress; preserving it for canary verification: ' +
              recoveryBusyDetail(candidateInspection.owner),
            releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? session,
          };
        }
        if (candidateInspection.value.kind === 'running') {
          return {
            ok: true as const,
            attempted: false,
            noOp: true,
            detail: 'Candidate B is already running; preserving it for candidate canary verification',
            releaseSession: session,
            continueCandidateCanary: true,
          };
        }
        if (candidateInspection.value.kind === 'unknown') {
          return {
            ok: false as const,
            attempted: false,
            noOp: true,
            detail: candidateInspection.value.detail,
            releaseSession: session,
          };
        }
        if (candidateInspection.value.kind === 'retirement_failed') {
          return {
            ok: false as const,
            attempted: true,
            detail: candidateInspection.value.detail,
            releaseSession: session,
          };
        }
        if (candidateInspection.value.kind === 'stale') {
          return {
            ok: false as const,
            attempted: true,
            detail:
              'RELEASE_SESSION_CANDIDATE_CANARY_COMPLETION_STALE: ' +
              (candidateInspection.value.latest
                ? candidateInspection.value.latest.phase + '@' + candidateInspection.value.latest.revision
                : 'session missing'),
            ...(candidateInspection.value.latest ? { releaseSession: candidateInspection.value.latest } : {}),
          };
        }
        session = candidateInspection.value.session;
        cleanupRetiredCandidateLane(config, session);
        return {
          ok: false as const,
          attempted: true,
          detail:
            'Candidate B boot/restart canary was interrupted; Candidate B is retired and the ReleaseSession is terminal failed',
          releaseSession: session,
        };
      }
      if (session.phase !== 'built' && session.phase !== 'static_verified') {
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: `RELEASE_SESSION_CANDIDATE_BOOT_REQUIRES_BUILT_ARTIFACT: ${session.phase}`,
          releaseSession: session,
        };
      }
      const candidateRelease = session.candidateRelease;
      if (!candidateRelease)
        return {
          ok: false as const,
          attempted: false,
          noOp: true,
          detail: 'RELEASE_SESSION_CANDIDATE_RELEASE_REQUIRED',
          releaseSession: session,
        };
      const runCommand = command;
      const candidateConfig = candidateRecoveryConfig(session);
      try {
        assertStableReleaseSessionIdentityCurrent(config, session.stableRelease);
        const manifest = loadRuntimeReleaseManifest(candidateRelease.manifestPath, session.candidate.controllerHome);
        if (
          manifest.deploymentScope !== 'portable' ||
          manifest.releaseId !== candidateRelease.releaseId ||
          manifest.artifactIdentity !== candidateRelease.artifactIdentity ||
          createHash('sha256').update(readFileSync(candidateRelease.manifestPath)).digest('hex') !==
            candidateRelease.manifestSha256 ||
          runtimeReleaseTreeSha256(dirname(candidateRelease.manifestPath)) !== candidateRelease.treeSha256
        )
          throw new Error('RELEASE_SESSION_CANDIDATE_IDENTITY_MISMATCH');
        // Installing and booting Candidate B is isolated work. Only validation and the
        // frozen session snapshot happen under the Stable A lock; the boot itself runs
        // under Candidate B's own lock and commits back with a Stable A/session CAS.
        return { bootContext: { session, candidateConfig, runCommand } };
      } catch (error) {
        return failReleaseSessionCandidateBoot(
          config,
          session,
          error instanceof Error ? error.message : String(error),
          runCommand,
        );
      }
    },
  );
  if (!locked.acquired) return { ok: false, attempted: false, noOp: true, detail: recoveryBusyDetail(locked.owner) };
  if ('continueCandidateCanary' in locked.value && locked.value.continueCandidateCanary === true) {
    return verifyBootedReleaseSessionCandidateCanariesImpl(deps, config, sessionId, requestId, dependencies);
  }
  if (!('bootContext' in locked.value)) return locked.value;

  const { session: frozenSession, candidateConfig, runCommand } = locked.value.bootContext;
  const bootIntent: RecoveryLockIntent = {
    action: 'release_session_candidate_boot',
    ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
  };

  // Serialize the long install/boot/verify only inside Candidate B's own
  // ControllerHome so unrelated Stable A Recovery mutations are not blocked.
  const bootAttempt = await withLock(candidateConfig, bootIntent, async () => {
    try {
      await (dependencies.installCandidateService ?? installReleaseSessionCandidateService)(frozenSession, runCommand);
      const initialVerify = await (dependencies.verifyCandidateAfterStart ?? verifyPrimaryRuntimeAfterStart)({
        config: candidateConfig,
        timeoutMs: RELEASE_SESSION_CANDIDATE_VERIFY_TIMEOUT_MS,
        now: Date.now,
        wait: sleep,
        verifyLocal: verifyLocalRuntime,
        observeLocal: observePrimaryRuntimeActivationReadiness,
      });
      if (!initialVerify.ok) {
        return {
          ok: false as const,
          detail: `RELEASE_SESSION_CANDIDATE_BOOT_UNVERIFIED: ${initialVerify.runtime.reasonCodes.join(',')}`,
        };
      }
      return { ok: true as const };
    } catch (error) {
      return { ok: false as const, detail: error instanceof Error ? error.message : String(error) };
    }
  });
  if (!bootAttempt.acquired) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'Candidate B boot already in progress: ' + recoveryBusyDetail(bootAttempt.owner),
      releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? frozenSession,
    };
  }
  const bootOutcome = bootAttempt.value;

  const commitBootedCandidate = () =>
    withLock(config, bootIntent, async () => {
      const latest = readReleaseSession(config.controllerHome, sessionId);
      if (!latest || latest.revision !== frozenSession.revision || latest.phase !== frozenSession.phase) {
        // The ReleaseSession moved while Candidate B booted outside the Stable A lock.
        // Never commit over it; retire Candidate B only when the session is gone or terminal.
        const retire = !latest || releaseSessionCandidateIsRetired(latest);
        const retirement = retire
          ? await stopReleaseSessionCandidateService(latest ?? frozenSession, runCommand)
          : undefined;
        if (latest && retirement?.ok) cleanupRetiredCandidateLane(config, latest);
        return {
          ok: false as const,
          attempted: true,
          detail:
            'RELEASE_SESSION_CANDIDATE_BOOT_COMPLETION_STALE: ' +
            (latest ? latest.phase + '@' + latest.revision : 'session disappeared') +
            (retirement && !retirement.ok ? '; Candidate B retirement failed: ' + retirement.detail : ''),
          ...(latest ? { releaseSession: latest } : {}),
        };
      }
      if (!bootOutcome.ok) {
        return failReleaseSessionCandidateBoot(config, latest, bootOutcome.detail, runCommand);
      }
      try {
        assertStableReleaseSessionIdentityCurrent(config, latest.stableRelease);
        const booted = advanceReleaseSession({
          controllerHome: config.controllerHome,
          sessionId,
          expectedRevision: latest.revision,
          phase: 'candidate_booted',
          receipts: [
            {
              id: 'candidate_boot',
              kind: 'candidate_canary',
              summary:
                'Candidate B booted and passed initial whole-Runtime verification while Stable A remained healthy',
            },
          ],
        });
        return {
          ok: true as const,
          attempted: true,
          detail:
            'Candidate B booted in isolation under its own lock and committed candidate_booted with an exact Stable A/session CAS; restart/MCP/Scheduler/Controller canaries continue outside Stable A lock',
          releaseSession: booted,
          continueCandidateCanary: true as const,
        };
      } catch (error) {
        return failReleaseSessionCandidateBoot(
          config,
          latest,
          error instanceof Error ? error.message : String(error),
          runCommand,
        );
      }
    });

  let committed = await commitBootedCandidate();
  const commitDeadline = Date.now() + RELEASE_SESSION_BUILD_COMMIT_LOCK_WAIT_MS;
  while (!committed.acquired && Date.now() < commitDeadline) {
    await sleep(250);
    committed = await commitBootedCandidate();
  }
  if (!committed.acquired) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail:
        'Candidate B booted; Stable A commit lock remained busy after bounded wait: ' +
        recoveryBusyDetail(committed.owner),
      releaseSession: readReleaseSession(config.controllerHome, sessionId) ?? frozenSession,
    };
  }
  if ('continueCandidateCanary' in committed.value && committed.value.continueCandidateCanary === true) {
    return verifyBootedReleaseSessionCandidateCanariesImpl(deps, config, sessionId, requestId, dependencies);
  }
  return committed.value;
}
