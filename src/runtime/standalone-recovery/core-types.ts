import type { RuntimeReleaseManifest } from '../root/types';
import type { observeRuntimeStatus } from '../root/status';
import type { OpenAiSecureTunnelRuntimeObservation } from './openai-secure-tunnel';
import type { RuntimeReleaseSourceState as ConfiguredRuntimeReleaseSourceState } from '../release/release-coordinator';
import type { stageRuntimeReleaseFromCandidateSource } from '../root/release-materialize';
import type { RuntimePublishedRelease, RuntimeReleaseAuthority } from '../root/release-store';
import type { RecoveryHttpTransport } from './http-transport';
import type { materializeCandidateExecutionLane } from '../root/runtime-lane';
import type { ReleaseSession, ReleaseSessionStableRelease } from '../release/release-session';
import type {
  CommandRunner,
  ConfiguredRuntimeActivationResult,
  KnownGoodStore,
  PrimaryConnectorRestartResult,
  PrimaryRuntimeRecoveryResult,
  PrimaryRuntimeRestartResult,
  PublicTunnelRepairResult,
  RecoveryConfig,
  RecoveryLock,
  RecoveryLockAttempt,
  RecoveryLockIntent,
  ReleaseEvidence,
  RuntimeReleaseActivationResult,
  VerifyResult,
  RollbackResult,
  RuntimePinStore,
  VerifyStableRuntimeOptions,
} from './recovery-shared';
import { currentUid, type PrimaryRuntimePortCleanupResult } from './launchd-port-control';
import type { PrimaryConnectorRecoveryDependencies, PrimaryRuntimeServiceOwner } from './primary-service-owners';
import type {
  PublicTunnelRepairDependencies,
  RecoveryGatewayRestartDependencies,
  RecoveryGatewayRestartResult,
} from './tunnel-gateway-repair';

export interface ReleaseSessionStorageEstimate {
  requiredBytes: number;
  reserveBytes: number;
}

export interface PrimaryRuntimeRecoveryDependencies {
  /** Explicit operator restart may recycle an already-healthy Runtime; watchdog/internal recovery keeps healthy no-op semantics. */
  forceHealthyRestart?: boolean;
  requestId?: string;
  expectedAuthorityRevision?: number;
  expectedActiveReleaseId?: string;
  expectedRuntimeInstanceId?: string;
  platform?: NodeJS.Platform;
  currentUid?: () => Promise<number | undefined>;
  runCommand?: CommandRunner;
  verifyLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
  /** Cheap readiness observation used while a restarted Runtime is converging; strict verification remains a separate acceptance boundary. */
  observeLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
  /** Rebind the independently supervised OAuth Connector after a whole-Runtime release switch. */
  repairPrimaryConnectorBinding?: (
    config: RecoveryConfig,
  ) => Promise<{ ok: boolean; attempted: boolean; noOp?: boolean; detail: string }>;
  runtimeRunning?: (config: RecoveryConfig) => boolean;
  ensureRuntimeLaunchContract?: (controllerHome: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RuntimeReleaseKnownGoodDependencies {
  rollback?: PrimaryRuntimeRecoveryDependencies;
  wallNow?: () => number;
}

export interface RuntimeReleaseActivationGuard {
  /** External caller identity for audit/lock attribution. */
  requestId?: string;
  /** Internal Recovery-only mode: allow explicit activation of current.previous when it is durably pinned. */
  allowPreviousRelease?: boolean;
  /** Internal Recovery-only mode: restore Runtime authority without restoring an older SQLite backup on activation failure. */
  preserveDatabaseOnFailure?: boolean;
  /** Internal Recovery-only pin fence checked after acquiring the mutation lock. */
  requiredPinnedReleaseRevision?: string;
  /** Authority snapshot observed when the caller decided to activate; null means the caller observed no authority. */
  expectedAuthorityRevision?: number | null;
  /** Active release observed when the caller decided to activate; null means the caller observed no active release. */
  expectedActiveReleaseId?: string | null;
  expectedSourceRepositoryId?: string;
  expectedSourceRevision?: string;
  /** Explicit incompatible-migration path may bind activation to one isolated Recovery ReleaseSession. */
  releaseSessionId?: string;
}

export interface AutomaticReleaseCutoverReadiness {
  ready: boolean;
  activeSessions?: number;
  activePosts?: number;
  oldestActivePostAgeMs?: number;
  activeStreams?: number;
  initializing?: number;
  latestActivityAgeMs?: number;
  detail: string;
}

export interface PrimaryRuntimeStoppedTransition {
  ok: boolean;
  detail: string;
  staleListenerCleanup?: PrimaryRuntimePortCleanupResult;
}

export interface PrimaryRuntimeRebindStartResult {
  ok: boolean;
  detail: string;
  verify: VerifyResult;
}

export interface RuntimeReleaseSourceSelection {
  sourceRepositoryId: string;
  sourceRoot: string;
  sourceRevision: string;
}

export interface ReleaseSessionCandidateVerificationDependencies {
  restartCandidateRuntime?: (
    config: RecoveryConfig,
    dependencies?: PrimaryRuntimeRecoveryDependencies,
  ) => Promise<PrimaryRuntimeRestartResult>;
  observeCandidateRuntime?: typeof observeRuntimeStatus;
  /** Test seam: install Candidate B's isolated service. */
  installCandidateService?: (session: ReleaseSession, runCommand: CommandRunner) => Promise<void>;
  /** Test seam: initial whole-Runtime verification of the freshly booted Candidate B. */
  verifyCandidateAfterStart?: ReleaseSessionCoreDeps['verifyPrimaryRuntimeAfterStart'];
}

export interface ConfiguredRuntimeActivationDependencies {
  stage?: typeof stageRuntimeReleaseFromCandidateSource;
  materializeCandidateLane?: typeof materializeCandidateExecutionLane;
  activate?: (
    config: RecoveryConfig,
    manifestPath: string,
    guard: RuntimeReleaseActivationGuard,
  ) => Promise<RuntimeReleaseActivationResult>;
}

export interface ReleaseSessionCoreDeps {
  releaseAuthority: (config: RecoveryConfig) => RuntimeReleaseAuthority | undefined;
  activeAuthorityRelease: (config: RecoveryConfig) => ReleaseEvidence | undefined;
  knownGood: (config: RecoveryConfig) => KnownGoodStore;
  matchingKnownGood: (
    config: RecoveryConfig,
    release: ReleaseEvidence | undefined,
    allowProvisional?: boolean,
  ) => ReleaseEvidence | undefined;
  sameReleaseEvidenceIdentity: (left: ReleaseEvidence | undefined, right: ReleaseEvidence | undefined) => boolean;
  liveRuntimeOwnsRelease: (config: RecoveryConfig, release: ReleaseEvidence) => boolean;
  recoveryBusyDetail: (owner: RecoveryLock) => string;
  withLock: <T>(
    config: RecoveryConfig,
    intent: RecoveryLockIntent,
    action: (lock: RecoveryLock) => Promise<T>,
  ) => Promise<RecoveryLockAttempt<T>>;
  verifyStableRuntime: (
    config: RecoveryConfig,
    transport?: RecoveryHttpTransport,
    options?: VerifyStableRuntimeOptions,
  ) => Promise<VerifyResult>;
  reconcileKnownGoodRecoveryRetention: (config: RecoveryConfig, verifiedStable: VerifyResult) => void;
  estimateReleaseSessionCandidateBytes: (config: RecoveryConfig, manifestPath: string) => ReleaseSessionStorageEstimate;
  attestVerifiedKnownGood: (config: RecoveryConfig, verified: VerifyResult) => Promise<ReleaseEvidence>;
  verifyLocalRuntime: (config: RecoveryConfig, options?: VerifyStableRuntimeOptions) => Promise<VerifyResult>;
  verifyLocalRuntimeForReleaseCutover: (config: RecoveryConfig) => Promise<VerifyResult>;
  verifyLocalRuntimeForReleaseActivation: (config: RecoveryConfig) => Promise<VerifyResult>;
  probeReleaseCutoverReadiness: (
    config: RecoveryConfig,
    options?: { transport?: RecoveryHttpTransport; quietMs?: number; timeoutMs?: number },
  ) => Promise<AutomaticReleaseCutoverReadiness>;
  repairPrimaryConnectorBinding: (
    config: RecoveryConfig,
    platform?: NodeJS.Platform,
  ) => Promise<{ ok: boolean; attempted: boolean; noOp?: boolean; detail: string }>;
  stopPrimaryRuntimeForReleaseTransition: (input: {
    config: RecoveryConfig;
    service: PrimaryRuntimeServiceOwner;
    now: () => number;
    wait: (ms: number) => Promise<void>;
    runCommand: CommandRunner;
    runtimeRunning: (config: RecoveryConfig) => boolean;
  }) => Promise<PrimaryRuntimeStoppedTransition>;
  observePrimaryRuntimeActivationReadiness: (config: RecoveryConfig) => Promise<VerifyResult>;
  verifyPrimaryRuntimeAfterStart: (input: {
    config: RecoveryConfig;
    timeoutMs: number;
    now: () => number;
    wait: (ms: number) => Promise<void>;
    verifyLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
    observeLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
  }) => Promise<VerifyResult>;
  rebindStartAndVerifyPrimaryRuntime: (input: {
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
  }) => Promise<PrimaryRuntimeRebindStartResult>;
  restartPrimaryRuntime: (
    config: RecoveryConfig,
    dependencies?: PrimaryRuntimeRecoveryDependencies,
  ) => Promise<PrimaryRuntimeRestartResult>;
  activateRuntimeReleaseInternal: (
    config: RecoveryConfig,
    candidateManifestPath: string,
    dependencies?: PrimaryRuntimeRecoveryDependencies,
    guard?: RuntimeReleaseActivationGuard,
    heldRecoveryLock?: RecoveryLock,
  ) => Promise<RuntimeReleaseActivationResult>;
  resolveRuntimeReleaseSourceSelection: (
    controllerHome: string,
    sourceRepositoryId?: string,
    expectedSourceRevision?: string,
  ) => RuntimeReleaseSourceSelection;
  configuredRuntimeReleaseSourceState: (
    config: RecoveryConfig,
    sourceRepositoryId?: string,
    expectedSourceRevision?: string,
  ) => ConfiguredRuntimeReleaseSourceState;
  allocateCandidateLoopbackPort: (stablePort: number) => Promise<number>;
  stableReleaseSessionIdentity: (config: RecoveryConfig) => ReleaseSessionStableRelease;
  sameStableReleaseSessionIdentity: (left: ReleaseSessionStableRelease, right: ReleaseSessionStableRelease) => boolean;
  assertStableReleaseSessionIdentityCurrent: (config: RecoveryConfig, expected: ReleaseSessionStableRelease) => void;
  candidateControllerHomeForSession: (config: RecoveryConfig, sessionId: string) => string;
  cancelReleaseSessionUnderLock: (
    config: RecoveryConfig,
    initialSession: ReleaseSession,
    reason: string,
  ) => Promise<ConfiguredRuntimeActivationResult>;
  cutoverConfiguredRuntimeReleaseSession: (
    config: RecoveryConfig,
    sessionId: string,
    requestId?: string,
  ) => Promise<ConfiguredRuntimeActivationResult>;
  rollbackConfiguredRuntimeReleaseSession: (
    config: RecoveryConfig,
    sessionId: string,
    dependencies?: PrimaryRuntimeRecoveryDependencies,
    requestId?: string,
  ) => Promise<ConfiguredRuntimeActivationResult>;
}

export interface WatchdogTickCoreDeps {
  activeAuthorityRelease: (config: RecoveryConfig) => ReleaseEvidence | undefined;
  liveRecoveryMutationLock: (config: RecoveryConfig) => RecoveryLock | undefined;
  managedPrimaryTransportNeedsConnectorRepair: (
    transportFailed: boolean,
    tunnelProbe: VerifyResult['probes'][string] | undefined,
  ) => boolean;
  matchingKnownGood: (
    config: RecoveryConfig,
    release: ReleaseEvidence | undefined,
    allowProvisional?: boolean,
  ) => ReleaseEvidence | undefined;
  observeWatchdogHealthTier: (config: RecoveryConfig, transport?: RecoveryHttpTransport) => Promise<VerifyResult>;
  persistOpenAiTransportIncidentEvidence: (input: {
    config: RecoveryConfig;
    verify: VerifyResult;
    runtimeObservation: ReturnType<typeof observeRuntimeStatus>;
    recoveryTunnel: OpenAiSecureTunnelRuntimeObservation;
  }) => Promise<void>;
  recoverPrimaryRuntime: (
    config: RecoveryConfig,
    reason?: string,
    dependencies?: PrimaryRuntimeRecoveryDependencies,
  ) => Promise<PrimaryRuntimeRecoveryResult>;
  recoveryLockOwnerAttributable: (owner: RecoveryLock) => boolean;
  repairPublicTunnel: (
    config: RecoveryConfig,
    dependencies?: PublicTunnelRepairDependencies,
  ) => Promise<PublicTunnelRepairResult>;
  restartPrimaryConnector: (
    config: RecoveryConfig,
    dependencies?: PrimaryConnectorRecoveryDependencies,
  ) => Promise<PrimaryConnectorRestartResult>;
  restartPrimaryRuntime: (
    config: RecoveryConfig,
    dependencies?: PrimaryRuntimeRecoveryDependencies,
  ) => Promise<PrimaryRuntimeRestartResult>;
  restartRecoveryGateway: (
    config: RecoveryConfig,
    dependencies?: RecoveryGatewayRestartDependencies,
  ) => Promise<RecoveryGatewayRestartResult>;
}

export interface ConfiguredRuntimeStageResult {
  ok: boolean;
  attempted: boolean;
  noOp?: boolean;
  detail: string;
  release?: {
    releaseId: string;
    releasePath: string;
    manifestPath: string;
    artifactIdentity: string;
    manifestSha256: string;
    treeSha256: string;
    sourceCommit: string;
    sourceRepositoryId: string;
  };
}

export interface PrimaryRuntimeRecoveryCoreDeps {
  reconnectMain: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string; verify: VerifyResult }>;
  recoveryBusyDetail: (owner: RecoveryLock) => string;
  releaseAuthority: (config: RecoveryConfig) => RuntimeReleaseAuthority | undefined;
  releaseEvidence: (
    controllerHome: string,
    release: RuntimePublishedRelease | undefined,
    authority: RuntimeReleaseAuthority | undefined,
  ) => ReleaseEvidence | undefined;
  rollbackConfiguredRuntimeReleaseSession: (
    config: RecoveryConfig,
    sessionId: string,
    dependencies?: PrimaryRuntimeRecoveryDependencies,
    requestId?: string,
  ) => Promise<ConfiguredRuntimeActivationResult>;
  rollbackPreviousLocked: (config: RecoveryConfig, reason: string) => Promise<RollbackResult>;
  verifyLocalRuntime: (config: RecoveryConfig, options?: VerifyStableRuntimeOptions) => Promise<VerifyResult>;
  verifyRecoveryPreflight: (
    config: RecoveryConfig,
    observeLocal: (config: RecoveryConfig) => Promise<VerifyResult>,
    verifyLocal: (config: RecoveryConfig) => Promise<VerifyResult>,
  ) => Promise<VerifyResult>;
  withLock: <T>(
    config: RecoveryConfig,
    intent: RecoveryLockIntent,
    action: (lock: RecoveryLock) => Promise<T>,
  ) => Promise<RecoveryLockAttempt<T>>;
}

export interface ReleaseActivationCoreDeps {
  liveRecoveryMutationLock: (config: RecoveryConfig) => RecoveryLock | undefined;
  observePrimaryRuntimeActivationReadiness: (config: RecoveryConfig) => Promise<VerifyResult>;
  rebindStartAndVerifyPrimaryRuntime: ReleaseSessionCoreDeps['rebindStartAndVerifyPrimaryRuntime'];
  recoveryBusyDetail: (owner: RecoveryLock) => string;
  releaseAuthority: (config: RecoveryConfig) => RuntimeReleaseAuthority | undefined;
  releaseEvidenceForPin: (
    config: RecoveryConfig,
    candidate: { manifest: RuntimeReleaseManifest; manifestPath: string },
  ) => ReleaseEvidence;
  repairPrimaryConnectorBinding: ReleaseSessionCoreDeps['repairPrimaryConnectorBinding'];
  runtimePin: (config: RecoveryConfig) => RuntimePinStore | undefined;
  stopPrimaryRuntimeForReleaseTransition: ReleaseSessionCoreDeps['stopPrimaryRuntimeForReleaseTransition'];
  verifyLocalRuntime: (config: RecoveryConfig, options?: VerifyStableRuntimeOptions) => Promise<VerifyResult>;
  verifyStableRuntime: (
    config: RecoveryConfig,
    transport?: RecoveryHttpTransport,
    options?: VerifyStableRuntimeOptions,
  ) => Promise<VerifyResult>;
  withLock: <T>(
    config: RecoveryConfig,
    intent: RecoveryLockIntent,
    action: (lock: RecoveryLock) => Promise<T>,
  ) => Promise<RecoveryLockAttempt<T>>;
}
