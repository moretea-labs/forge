import {
  readRuntimeReleaseAuthority,
  reconcileFailedRuntimeReleaseActivationAuthority,
  type RuntimeReleaseAuthority,
} from '../root/release-store';
import {
  advanceReleaseSession,
  listCompleteReleaseSessions,
  readReleaseSession,
  releaseSessionIsSoakingPredecessorOfStable,
  type ReleaseSession,
} from '../release/release-session';
import {
  STABLE_RECOVERY_READ_ONLY_TOOL,
  audit,
  defaultPrimaryRuntimeServiceConfig,
  type RecoveryConfig,
} from './recovery-shared';

export const RELEASE_SESSION_BUILD_COMMIT_LOCK_WAIT_MS = 120_000;

export const RELEASE_SESSION_CANDIDATE_VERIFY_TIMEOUT_MS = 60_000;

export function candidateRecoveryConfig(session: ReleaseSession): RecoveryConfig {
  return {
    schemaVersion: 1,
    controllerHome: session.candidate.controllerHome,
    installProfile: 'manual',
    primaryRuntimeService: {
      ...defaultPrimaryRuntimeServiceConfig(),
      postRestartVerifyTimeoutMs: RELEASE_SESSION_CANDIDATE_VERIFY_TIMEOUT_MS,
    },
    mainMcpTokenFile: session.candidate.authTokenFile,
    readOnlyTool: {
      name: STABLE_RECOVERY_READ_ONLY_TOOL.name,
      arguments: { ...STABLE_RECOVERY_READ_ONLY_TOOL.arguments },
    },
  };
}

export function releaseSessionHasAcceptanceTimeoutPolicy(session: Pick<ReleaseSession, 'receipts'>): boolean {
  return session.receipts.some((receipt) => receipt.id === 'acceptance_timeout_policy_v1');
}

export function sameReleaseSessionIdentity(
  left: { releaseId?: string; artifactIdentity?: string; manifestSha256?: string } | undefined,
  right: { releaseId?: string; artifactIdentity?: string; manifestSha256?: string } | undefined,
): boolean {
  return Boolean(
    left &&
      right &&
      left.releaseId === right.releaseId &&
      left.artifactIdentity === right.artifactIdentity &&
      left.manifestSha256 === right.manifestSha256,
  );
}

export function timedSoakingPredecessorForSuccessor(
  config: RecoveryConfig,
  successor: ReleaseSession,
): { predecessor?: ReleaseSession; inventoryIncomplete: boolean } {
  const inventory = listCompleteReleaseSessions(config.controllerHome);
  const predecessors = inventory.sessions.filter(
    (existing) =>
      existing.sessionId !== successor.sessionId &&
      existing.phase === 'soaking' &&
      releaseSessionHasAcceptanceTimeoutPolicy(existing) &&
      releaseSessionIsSoakingPredecessorOfStable(existing, successor.stableRelease),
  );
  if (predecessors.length > 1) {
    throw new Error(
      `RELEASE_SESSION_MULTIPLE_TIMED_PREDECESSORS: ${predecessors.map((entry) => entry.sessionId).join(',')}`,
    );
  }
  return {
    predecessor: predecessors[0],
    inventoryIncomplete: inventory.invalidSessionFiles.length > 0 || inventory.truncated,
  };
}

/**
 * Exact durable proof that Recovery compensated one successor C→B while
 * preserving B's original B→A rollback transaction. The authority revision
 * remains monotonic; the operation id binds both session identities and the
 * current active/previous topology. This proof is valid only while that
 * compensation is still the latest authority write.
 */
export function releaseSessionChainCompensationAlreadyCommitted(
  successor: ReleaseSession,
  predecessor: ReleaseSession,
  authority: RuntimeReleaseAuthority | undefined,
): boolean {
  const successorCandidate = successor.candidateRelease;
  const successorTransaction = successor.transaction;
  const predecessorCandidate = predecessor.candidateRelease;
  const predecessorTransaction = predecessor.transaction;
  const prefix = `release-session-chain-restore:${successor.sessionId}:${predecessor.sessionId}:`;
  const operationId = authority?.operationId ?? '';
  const recordedAt = operationId.startsWith(prefix) ? operationId.slice(prefix.length) : '';
  return Boolean(
    recordedAt &&
      /^\d+$/.test(recordedAt) &&
      Number.isSafeInteger(Number(recordedAt)) &&
      authority &&
      predecessor.phase === 'soaking' &&
      releaseSessionHasAcceptanceTimeoutPolicy(predecessor) &&
      predecessorCandidate &&
      predecessorTransaction &&
      successorCandidate &&
      successorTransaction &&
      releaseSessionIsSoakingPredecessorOfStable(predecessor, successor.stableRelease) &&
      predecessorTransaction.candidateReleaseId === predecessorCandidate.releaseId &&
      successorTransaction.candidateReleaseId === successorCandidate.releaseId &&
      sameReleaseSessionIdentity(successor.stableRelease, predecessorCandidate) &&
      sameReleaseSessionIdentity(successorTransaction.rollbackRelease, successor.stableRelease) &&
      authority.revision > predecessorTransaction.cutoverAuthorityRevision &&
      sameReleaseSessionIdentity(authority.active, predecessorCandidate) &&
      sameReleaseSessionIdentity(authority.previous, predecessorTransaction.rollbackRelease) &&
      authority.previous?.databaseBackup?.path === predecessorTransaction.rollbackRelease.databaseBackup?.path,
  );
}

export function releaseSessionMatchesCurrentCutoverAuthority(
  session: ReleaseSession,
  authority: RuntimeReleaseAuthority | undefined,
): boolean {
  const candidate = session.candidateRelease;
  const transaction = session.transaction;
  let chainCompensation = false;
  const operationParts = authority?.operationId.split(':') ?? [];
  if (
    operationParts.length === 4 &&
    operationParts[0] === 'release-session-chain-restore' &&
    operationParts[2] === session.sessionId &&
    /^\d+$/.test(operationParts[3] ?? '')
  ) {
    try {
      const successor = readReleaseSession(session.stable.controllerHome, operationParts[1] ?? '');
      chainCompensation = Boolean(
        successor && releaseSessionChainCompensationAlreadyCommitted(successor, session, authority),
      );
    } catch {
      chainCompensation = false;
    }
  }
  return Boolean(
    candidate &&
      transaction &&
      authority &&
      transaction.candidateReleaseId === candidate.releaseId &&
      (authority.revision === transaction.cutoverAuthorityRevision || chainCompensation) &&
      sameReleaseSessionIdentity(authority.active, candidate) &&
      sameReleaseSessionIdentity(authority.previous, transaction.rollbackRelease) &&
      authority.previous?.databaseBackup?.path === transaction.rollbackRelease.databaseBackup?.path &&
      sameReleaseSessionIdentity(transaction.rollbackRelease, session.stableRelease),
  );
}

export function restoreTimedPredecessorAuthorityAfterSuccessorRollback(
  config: RecoveryConfig,
  successor: ReleaseSession,
  authority: RuntimeReleaseAuthority,
  predecessor: ReleaseSession,
): RuntimeReleaseAuthority {
  const candidate = successor.candidateRelease;
  const successorTransaction = successor.transaction;
  const predecessorCandidate = predecessor.candidateRelease;
  const predecessorTransaction = predecessor.transaction;
  if (
    !releaseSessionHasAcceptanceTimeoutPolicy(predecessor) ||
    predecessor.phase !== 'soaking' ||
    !releaseSessionIsSoakingPredecessorOfStable(predecessor, successor.stableRelease) ||
    !candidate ||
    !successorTransaction ||
    !predecessorCandidate ||
    !predecessorTransaction ||
    !releaseSessionRollbackAlreadyCommitted(successor, authority) ||
    !sameReleaseSessionIdentity(authority.active, predecessorCandidate) ||
    !sameReleaseSessionIdentity(authority.previous, candidate) ||
    !sameReleaseSessionIdentity(successorTransaction.rollbackRelease, successor.stableRelease) ||
    !sameReleaseSessionIdentity(predecessorTransaction.rollbackRelease, predecessor.stableRelease)
  ) {
    throw new Error('RELEASE_SESSION_TIMED_PREDECESSOR_CHAIN_IDENTITY_MISMATCH');
  }

  // The ordinary C→B rollback records C as B's new previous release. Restore
  // B's exact pre-C authority topology under the same Recovery lock so the
  // original fenced B→A transaction remains executable without replaying C.
  const predecessorAuthorityBeforeSuccessor = {
    ...authority,
    revision: predecessorTransaction.cutoverAuthorityRevision,
    previous: predecessorTransaction.rollbackRelease,
    operationId: predecessorTransaction.operationId,
  };
  const restored = reconcileFailedRuntimeReleaseActivationAuthority(
    config.controllerHome,
    predecessorAuthorityBeforeSuccessor,
    candidate.releaseId,
    `release-session-chain-restore:${successor.sessionId}:${predecessor.sessionId}:${Date.now()}`,
  );
  audit(config, 'release_session_timed_predecessor_authority_restored', {
    predecessorSessionId: predecessor.sessionId,
    predecessorReleaseId: predecessorCandidate.releaseId,
    successorSessionId: successor.sessionId,
    successorReleaseId: candidate.releaseId,
    restoredRollbackReleaseId: restored.previous?.releaseId,
  });
  return restored;
}

export function terminalizeSupersededSoakingPredecessor(
  config: RecoveryConfig,
  successor: ReleaseSession,
): ReleaseSession | undefined {
  const inventory = listCompleteReleaseSessions(config.controllerHome);
  if (inventory.invalidSessionFiles.length > 0 || inventory.truncated) {
    throw new Error(
      `RELEASE_SESSION_INVENTORY_INCOMPLETE: invalid=${inventory.invalidSessionFiles.join(',') || 'none'}`,
    );
  }
  const predecessors = inventory.sessions.filter(
    (existing) =>
      existing.sessionId !== successor.sessionId &&
      existing.sourceRevision !== successor.sourceRevision &&
      releaseSessionIsSoakingPredecessorOfStable(existing, successor.stableRelease),
  );
  if (predecessors.length > 1) {
    throw new Error(
      `RELEASE_SESSION_MULTIPLE_SOAKING_PREDECESSORS: ${predecessors.map((entry) => entry.sessionId).join(',')}`,
    );
  }
  const predecessor = predecessors[0];
  if (!predecessor) return undefined;
  if (releaseSessionHasAcceptanceTimeoutPolicy(predecessor)) {
    throw new Error('RELEASE_SESSION_UNACCEPTED_TIMED_PREDECESSOR_MUST_NOT_BE_TERMINALIZED');
  }
  const terminal = advanceReleaseSession({
    controllerHome: config.controllerHome,
    sessionId: predecessor.sessionId,
    expectedRevision: predecessor.revision,
    phase: 'failed',
    receipts: [
      {
        id: `successor_cutover:${successor.sessionId}`,
        kind: 'soak',
        summary: `superseded without known-good promotion after successor ${successor.sessionId} committed a cutover from Stable A ${successor.stableRelease.releaseId}`,
      },
    ],
  });
  audit(config, 'release_session_soaking_predecessor_superseded', {
    predecessorSessionId: predecessor.sessionId,
    predecessorReleaseId: predecessor.candidateRelease?.releaseId,
    successorSessionId: successor.sessionId,
    successorReleaseId: successor.candidateRelease?.releaseId,
  });
  return terminal;
}

export function releaseSessionRollbackTransaction(
  config: RecoveryConfig,
  session: ReleaseSession,
): NonNullable<ReleaseSession['transaction']> {
  const authority = readRuntimeReleaseAuthority(config.controllerHome);
  const transaction = session.transaction;
  const candidateRelease = session.candidateRelease;
  const previous = authority?.previous;
  if (!authority || !transaction || !candidateRelease || !previous?.databaseBackup) {
    throw new Error('RELEASE_SESSION_ROLLBACK_TRANSACTION_REQUIRED');
  }
  if (
    transaction.candidateReleaseId !== candidateRelease.releaseId ||
    authority.active.releaseId !== candidateRelease.releaseId ||
    authority.active.artifactIdentity !== candidateRelease.artifactIdentity ||
    previous.releaseId !== transaction.rollbackRelease.releaseId ||
    previous.artifactIdentity !== transaction.rollbackRelease.artifactIdentity ||
    previous.manifestSha256 !== transaction.rollbackRelease.manifestSha256 ||
    previous.databaseBackup.path !== transaction.rollbackRelease.databaseBackup?.path ||
    transaction.rollbackRelease.releaseId !== session.stableRelease.releaseId ||
    transaction.rollbackRelease.artifactIdentity !== session.stableRelease.artifactIdentity ||
    transaction.rollbackRelease.manifestSha256 !== session.stableRelease.manifestSha256
  ) {
    throw new Error('RELEASE_SESSION_ROLLBACK_TRANSACTION_IDENTITY_MISMATCH');
  }
  return transaction;
}

/**
 * A rollback can durably switch release authority before the process gets to
 * write the ReleaseSession terminal phase. This is sufficient proof only when
 * the authority operation, Stable A, Candidate B, and fenced transaction all
 * agree; a merely similar active/previous pair must not terminalize a session.
 */
export function releaseSessionRollbackAlreadyCommitted(
  session: ReleaseSession,
  authority: RuntimeReleaseAuthority | undefined,
): boolean {
  const candidateRelease = session.candidateRelease;
  const transaction = session.transaction;
  return Boolean(
    candidateRelease &&
      transaction &&
      authority?.operationId?.startsWith(`release-session-rollback:${session.sessionId}:`) &&
      authority.active.releaseId === session.stableRelease.releaseId &&
      authority.active.artifactIdentity === session.stableRelease.artifactIdentity &&
      authority.active.manifestSha256 === session.stableRelease.manifestSha256 &&
      authority.previous?.releaseId === candidateRelease.releaseId &&
      authority.previous?.artifactIdentity === candidateRelease.artifactIdentity &&
      transaction.candidateReleaseId === candidateRelease.releaseId &&
      transaction.rollbackRelease.releaseId === session.stableRelease.releaseId &&
      transaction.rollbackRelease.artifactIdentity === session.stableRelease.artifactIdentity,
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
