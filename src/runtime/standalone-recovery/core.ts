import { validateRecoveryProbeUrl } from './url-boundary';
import {
  measureRuntimePerformance,
  type RuntimePerformanceDependencies,
  type RuntimePerformanceEvidence,
  type RuntimePerformanceIdentity,
} from './performance';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { homedir, hostname } from 'os';
import { createServer as createNetServer } from 'net';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'path';
import { assertStorageHeadroom } from '../shared/storage-capacity';
import { resolveBunExecutable, runtimeAuthorityFreeEnvironment } from '../shared/process-environment';
import {
  backupControlPlaneDatabase,
  inspectControlPlaneDatabaseFile,
  sha256ControlPlaneDatabaseFile,
} from '../control-plane/persistence/sqlite-store';
import { measureReclaimablePath } from '../control-plane/lifecycle-retention-metrics';
import { cleanupControllerReleaseHistory } from '../control-plane/release-retention';
import { observeRuntimeStatus, readRuntimeStartupFailureEvidence } from '../root/status';
import { reconcileStoppedRuntimeOwnership, terminateVerifiedRuntimeOwner, readRuntimeOwner } from '../root/ownership';
import type { RuntimeOwnerRecord } from '../root/ownership';
import {
  activeRuntimeEntrypoint,
  activeRuntimeLaunchSpec,
  ensureForgeRuntimeLaunchAgentContract,
  forgeRuntimeServicePaths,
  inspectForgeRuntimeLaunchAgentContract,
  installForgeRuntimeService,
  readForgeRuntimeServiceConfig,
  restoreRuntimeConfigFromVerifiedLaunchdContract,
  verifiedRuntimePortFromLaunchdContract,
  syncForgeRuntimeActiveEntrypoint,
  uninstallForgeRuntimeService,
} from '../root/service';
import { removeRetiredCandidateExecutionLane } from '../root/runtime-lane';
import {
  inspectKnownGoodRecoveryBundle,
  knownGoodRecoveryBundleRoot,
  sha256FileBounded,
  type KnownGoodRecoveryBundle,
} from '../root/known-good-recovery';
import { systemdUserUnitName, systemdUserUnitPath } from '../platform/systemd-user';
import {
  openAiSecureTunnelStatusArgs,
  parseOpenAiSecureTunnelRuntimeStatus,
  type OpenAiSecureTunnelRuntimeObservation,
} from './openai-secure-tunnel';
import {
  renderPackageRuntimeSystemdUserService,
  systemdRuntimeInstallCommands,
  writePackageRuntimeSystemdUserService,
} from '../root/package-runtime-service';
import { loadRuntimeReleaseManifest } from '../root/release-manifest';
import type { RuntimeReleaseSourceState as ConfiguredRuntimeReleaseSourceState } from '../release/release-coordinator';
import { getRepository, selectRepositoryCheckout } from '../repositories/registry';
import {
  assertRuntimeReleaseExecutionCanaries,
  assertRuntimeReleaseFiles,
  promotePortableRuntimeRelease,
  runtimeReleaseTreeSha256,
  stageRuntimeReleaseFromCandidateSource,
  withRuntimeReleaseSourceSnapshot,
  type RuntimeReleaseExecutionCanaryDependencies,
  type StagedRuntimeRelease,
} from '../root/release-materialize';
import {
  prepareRuntimeReleaseDatabaseBackup,
  protectRuntimeReleaseAuthority,
  publishRuntimeRelease,
  readRuntimeReleaseAuthority,
  reconcileFailedRuntimeReleaseActivationAuthority,
  rollbackRuntimeReleaseWithResult,
  type RuntimeDatabaseRollbackDisposition,
  type RuntimePublishedRelease,
  type RuntimeReleaseAuthority,
} from '../root/release-store';
import type { RuntimeReleaseManifest } from '../root/types';
import {
  armPackageConnectorCutoverDrain,
  clearPackageConnectorCutoverDrain,
  ensurePackageConnectorService,
  packageConnectorAuthMode,
  packageConnectorServicePaths,
  readPackageConnectorServiceAuthority,
  type PackageConnectorReleaseBinding,
} from '../root/package-connector-service';
import { createRecoveryHttpTransport, type RecoveryHttpTransport } from './http-transport';
import { observeRecoveryWatchdogHealth } from './watchdog-heartbeat';
import {
  migrateStoppedRepoLocalControllerHomeStorage,
  repoLocalControllerHomeStorageNeedsMigration,
  rollbackStoppedRepoLocalControllerHomeStorage,
  type ControllerHomeStorageMigration,
} from '../../effects/controller-home';
import { readCurrentRecoveryRelease, type RecoveryRuntimeRole } from './release';
import {
  acquireRecoveryOperationLock,
  recoveryOperationLockOwnerAlive,
  recoveryOperationLockPath,
  RecoveryOperationLockRaceError,
  type RecoveryOperationLockRecord,
} from './operation-lock';
import {
  RECOVERY_MUTATION_IDENTITY_FIELDS,
  type RecoveryMutationIdentityArguments,
} from './mutation-identity-contract';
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
  recordReleaseSessionTransaction,
  releaseSessionCandidateIsRetired,
  releaseSessionAcceptanceTimedOut,
  releaseSessionSourceRepositoryId,
  releaseSessionIsSoakingPredecessorOfStable,
  releaseSessionIsSoakingSupersededByStableAuthority,
  releaseSessionIsSoakingSupersededByFailedCutoverCompensation,
  type ReleaseSession,
  type ReleaseSessionCandidateRelease,
  type ReleaseSessionStableRelease,
} from '../release/release-session';

import {
  STABLE_RECOVERY_READ_ONLY_TOOL,
  assertRecoveryMutationIdentity,
  audit,
  auditPath,
  command,
  configuredPrimaryPublicTunnel,
  configuredRecoveryTunnel,
  defaultPrimaryRuntimeServiceConfig,
  isPrimaryTunnelControlPlaneOnlyDegradation,
  json,
  loadWatchdogState,
  lockPath,
  normalizeRecoveryInstallProfile,
  normalizeRecoveryReadOnlyTool,
  persistWatchdogDiagnosticEvidence,
  quarantinePath,
  recoveryCommandEnvironment,
  recoveryCommandPath,
  recoveryInstallProfileRoles,
  recoveryMachineIdentity,
  recoveryMutationIdentityExpectations,
  recoveryRoot,
  runtimePinPath,
  saveWatchdogState,
  statePath,
  watchdogDiagnosticPath,
  watchdogStatePath,
  writeJson,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type ConfiguredRuntimeActivationResult,
  type KnownGoodStore,
  type LaunchdPrimaryConnectorServiceConfig,
  type LaunchdPublicTunnelServiceConfig,
  type OpenAiSecureTunnelServiceConfig,
  type PrimaryConnectorRestartResult,
  type PrimaryConnectorServiceConfig,
  type PrimaryRuntimeRecoveryResult,
  type PrimaryRuntimeRestartResult,
  type PrimaryRuntimeServiceConfig,
  type PublicTunnelRepairResult,
  type PublicTunnelServiceConfig,
  type RecoveryConfig,
  type RecoveryInstallProfile,
  type RecoveryLock,
  type RecoveryLockAttempt,
  type RecoveryLockIntent,
  type RecoveryMachineIdentity,
  type RecoveryMutationAction,
  type RecoveryTunnelServiceConfig,
  type RecoveryWatchdogDiagnosticEvidence,
  type ReleaseEvidence,
  type RollbackResult,
  type RuntimePinStore,
  type RuntimeReleaseActivationResult,
  type SystemdPrimaryConnectorServiceConfig,
  type SystemdUserRecoveryTunnelServiceConfig,
  type VerifyResult,
  type VerifyStableRuntimeOptions,
  type WatchdogDecision,
  type WatchdogState,
} from './recovery-shared';
import {
  canonicalRuntimeSafeForTargetedConnectorRecovery,
  closeRecoveryMcpSession,
  connectorCapacityRecoveryRecommended,
  ensureOpenAiTunnelRuntimeStarted,
  isUpstreamOpenAiControlPlaneIncident,
  mainToken,
  mcpCall,
  observeOpenAiRecoveryTunnel,
  observeOpenAiTunnelRuntime,
  observeRecentMacNetworkExtensionChanges,
  openAiTunnelObservationFromProbe,
  probe,
  probeRuntimeGateway,
  probeExternalMcp,
  probeOpenAiApiReachability,
  probeOpenAiRecoveryTunnel,
  probePublicGatewayReadiness,
  publicGatewayReadinessEndpoint,
  runtimeEndpoint,
  runtimeHealthEndpoint,
  tunnelClientWorkingDirectory,
} from './probe-observation';
import {
  WATCHDOG_RUNTIME_RESTART_BUDGET_STABLE_MS,
  WATCHDOG_RUNTIME_STARTUP_GRACE_MS,
  decideWatchdog,
  recordWatchdogRuntimeHealthy,
  runtimeRestartBudgetIdentity,
  runtimeWithinWatchdogStartupGrace,
  scopeWatchdogStateToRuntimeRelease,
  watchdogRuntimeRestartBudgetStableMs,
  watchdogRuntimeStartupGraceMs,
} from './watchdog-policy';
import {
  cleanupVerifiedStalePrimaryRuntimeListener,
  currentUid,
  ensureLaunchdServiceStarted,
  launchdServiceIsAbsent,
  observePrimaryRuntimePort,
  waitForLaunchdServiceUnloaded,
  waitForPrimaryRuntimePortReleased,
  type LaunchdService,
  type LaunchdStartOptions,
  type PrimaryRuntimePortCleanupResult,
} from './launchd-port-control';
import {
  configuredPrimaryRuntimeService,
  ensurePrimaryConnectorServiceStarted,
  ensurePrimaryRuntimeServiceStarted,
  primaryConnectorServiceOwner,
  primaryRuntimeServiceContractMatches,
  primaryRuntimeServiceOwner,
  probePrimaryConnectorLocal,
  stopPrimaryRuntimeServiceOwner,
  waitForPrimaryRuntimeServiceStopped,
  type PrimaryConnectorRecoveryDependencies,
  type PrimaryConnectorServiceOwner,
  type PrimaryRuntimeServiceOwner,
} from './primary-service-owners';
import {
  candidateCanaryReceipts,
  cleanupRetiredCandidateLane,
  installReleaseSessionCandidateService,
  reconcileOrphanCandidateLanes,
  stopReleaseSessionCandidateService,
  type ReleaseSessionCandidateRetirement,
} from './candidate-service-lifecycle';
export type { PrimaryConnectorRecoveryDependencies };
export {
  WATCHDOG_RUNTIME_RESTART_BUDGET_STABLE_MS,
  WATCHDOG_RUNTIME_STARTUP_GRACE_MS,
  decideWatchdog,
  recordWatchdogRuntimeHealthy,
  runtimeRestartBudgetIdentity,
  runtimeWithinWatchdogStartupGrace,
  scopeWatchdogStateToRuntimeRelease,
  watchdogRuntimeRestartBudgetStableMs,
  watchdogRuntimeStartupGraceMs,
};
export type { LaunchdStartOptions };
export {
  defaultPrimaryRuntimeServiceConfig,
  isPrimaryTunnelControlPlaneOnlyDegradation,
  loadWatchdogState,
  normalizeRecoveryInstallProfile,
  recoveryCommandEnvironment,
  recoveryCommandPath,
  recoveryInstallProfileRoles,
  recoveryMachineIdentity,
  recoveryMutationIdentityExpectations,
  saveWatchdogState,
  assertRecoveryMutationIdentity,
} from './recovery-shared';
export type {
  ConfiguredRuntimeActivationResult,
  LaunchdPrimaryConnectorServiceConfig,
  LaunchdPublicTunnelServiceConfig,
  OpenAiSecureTunnelServiceConfig,
  PrimaryConnectorRestartResult,
  PrimaryConnectorServiceConfig,
  PrimaryRuntimeRecoveryResult,
  PrimaryRuntimeRestartResult,
  PrimaryRuntimeServiceConfig,
  PublicTunnelRepairResult,
  PublicTunnelServiceConfig,
  RecoveryConfig,
  RecoveryInstallProfile,
  RecoveryMachineIdentity,
  RecoveryMutationAction,
  RecoveryTunnelServiceConfig,
  RecoveryWatchdogDiagnosticEvidence,
  RollbackResult,
  RuntimeReleaseActivationResult,
  SystemdPrimaryConnectorServiceConfig,
  SystemdUserRecoveryTunnelServiceConfig,
  VerifyResult,
  VerifyStableRuntimeOptions,
  WatchdogDecision,
  WatchdogState,
} from './recovery-shared';
export { observeOpenAiTunnelLocalHealthFallback, runtimeStatus } from './probe-observation';
import {
  executePublicTunnelRepair,
  executeRecoveryGatewayRestart,
  isExternalTunnelFailure,
  primaryPublicTunnelService,
  type PublicTunnelRepairDependencies,
  type RecoveryGatewayRestartDependencies,
  type RecoveryGatewayRestartResult,
  type RecoveryWatchdogRestartDependencies,
  type RecoveryWatchdogRestartResult,
} from './tunnel-gateway-repair';
import { sleep } from './release-session-helpers';
import type {
  ConfiguredRuntimeStageResult,
  PrimaryRuntimeRecoveryCoreDeps,
  ReleaseActivationCoreDeps,
} from './core-types';
export type { ConfiguredRuntimeStageResult } from './core-types';
import {
  observePrimaryRuntimeActivationReadiness as observePrimaryRuntimeActivationReadinessImpl,
  rebindStartAndVerifyPrimaryRuntime as rebindStartAndVerifyPrimaryRuntimeImpl,
  recoverPrimaryRuntimeImpl,
  repairPrimaryConnectorBinding,
  resolveRecoveryPackageConnectorExecutable,
  restartPrimaryConnectorImpl,
  restartPrimaryRuntimeImpl,
  stopPrimaryRuntimeForReleaseTransition as stopPrimaryRuntimeForReleaseTransitionImpl,
  verifyPrimaryRuntimeAfterStart as verifyPrimaryRuntimeAfterStartImpl,
} from './primary-runtime-recovery';
export { resolveRecoveryPackageConnectorExecutable };
import {
  activatePinnedRuntimeReleaseImpl,
  activateRuntimeReleaseImpl,
  activateRuntimeReleaseInternal as activateRuntimeReleaseInternalImpl,
  allocateCandidateLoopbackPort,
  assertStableReleaseSessionIdentityCurrent,
  candidateControllerHomeForSession,
  configuredRuntimeReleaseSourceStateImpl,
  resolveRuntimeReleaseSourceSelection,
  sameStableReleaseSessionIdentity,
  stableReleaseSessionIdentity,
  stageConfiguredRuntimeReleaseImpl,
  validateRuntimeReleaseCandidate,
} from './release-activation';
export { resolveRuntimeReleaseSourceSelection };
import type {
  AutomaticReleaseCutoverReadiness,
  ConfiguredRuntimeActivationDependencies,
  PrimaryRuntimeRebindStartResult,
  PrimaryRuntimeRecoveryDependencies,
  PrimaryRuntimeStoppedTransition,
  ReleaseSessionCandidateVerificationDependencies,
  ReleaseSessionCoreDeps,
  ReleaseSessionStorageEstimate,
  RuntimeReleaseActivationGuard,
  RuntimeReleaseKnownGoodDependencies,
  RuntimeReleaseSourceSelection,
  WatchdogTickCoreDeps,
} from './core-types';
export type {
  AutomaticReleaseCutoverReadiness,
  ConfiguredRuntimeActivationDependencies,
  PrimaryRuntimeRecoveryDependencies,
  ReleaseSessionCandidateVerificationDependencies,
  RuntimeReleaseActivationGuard,
  RuntimeReleaseKnownGoodDependencies,
  RuntimeReleaseSourceSelection,
} from './core-types';
import { prepareConfiguredRuntimeReleaseSessionImpl } from './release-session-prepare';
import {
  bootAndVerifyConfiguredRuntimeReleaseSessionCandidateImpl,
  verifyBootedReleaseSessionCandidateCanariesImpl,
} from './release-session-boot';
import {
  cancelConfiguredRuntimeReleaseSessionImpl,
  cancelReleaseSessionUnderLockImpl,
  cutoverConfiguredRuntimeReleaseSessionImpl,
} from './release-session-cutover';
import {
  promoteConfiguredRuntimeReleaseSessionKnownGoodImpl,
  rollbackConfiguredRuntimeReleaseSessionImpl,
} from './release-session-rollback-promote';
import { watchdogTickImpl } from './watchdog-tick';
export type {
  PublicTunnelRepairDependencies,
  RecoveryGatewayRestartDependencies,
  RecoveryGatewayRestartResult,
  RecoveryWatchdogRestartDependencies,
  RecoveryWatchdogRestartResult,
};
/** Standalone recovery reads only canonical Runtime observation and whole-release authority. */

const DEFAULT_CONFIG: Omit<RecoveryConfig, 'controllerHome'> = {
  schemaVersion: 1,
  installProfile: 'self-healing',
  readOnlyTool: {
    name: STABLE_RECOVERY_READ_ONLY_TOOL.name,
    arguments: { ...STABLE_RECOVERY_READ_ONLY_TOOL.arguments },
  },
  primaryRuntimeService: defaultPrimaryRuntimeServiceConfig(),
};

function configuredRecoveryPublicUrl(config: RecoveryConfig): string | undefined {
  return config.recoveryPublicUrl;
}

export const STANDALONE_RECOVERY_REQUIRED_RELEASE_FILES = ['manifest.json', 'forge-runtime.mjs'] as const;

export function recoveryConfigPath(controllerHome: string): string {
  return join(resolve(controllerHome), 'recovery', 'config', 'recovery.json');
}

export function loadRecoveryConfig(controllerHome: string, explicit?: string): RecoveryConfig {
  const configPath = explicit ?? recoveryConfigPath(controllerHome);
  const loaded = json<Partial<RecoveryConfig> & Record<string, unknown>>(configPath) ?? {};
  const readOnlyTool = normalizeRecoveryReadOnlyTool(loaded.readOnlyTool);
  const config: RecoveryConfig = {
    ...DEFAULT_CONFIG,
    schemaVersion: 1,
    controllerHome: resolve(typeof loaded.controllerHome === 'string' ? loaded.controllerHome : controllerHome),
    installProfile: normalizeRecoveryInstallProfile(loaded.installProfile, 'self-healing'),
    ...(typeof loaded.publicMcpUrl === 'string' ? { publicMcpUrl: loaded.publicMcpUrl } : {}),
    ...(typeof loaded.recoveryPublicUrl === 'string' ? { recoveryPublicUrl: loaded.recoveryPublicUrl } : {}),
    ...(loaded.recoveryTunnelService ? { recoveryTunnelService: loaded.recoveryTunnelService } : {}),
    ...(loaded.primaryPublicTunnelService ? { primaryPublicTunnelService: loaded.primaryPublicTunnelService } : {}),
    ...(loaded.primaryRuntimeService ? { primaryRuntimeService: loaded.primaryRuntimeService } : {}),
    ...(typeof loaded.primaryRuntimeSourceRoot === 'string'
      ? { primaryRuntimeSourceRoot: resolve(loaded.primaryRuntimeSourceRoot) }
      : {}),
    ...(typeof loaded.primaryRuntimeSourceRepositoryId === 'string' && loaded.primaryRuntimeSourceRepositoryId.trim()
      ? { primaryRuntimeSourceRepositoryId: loaded.primaryRuntimeSourceRepositoryId.trim() }
      : {}),
    ...(loaded.primaryConnectorService ? { primaryConnectorService: loaded.primaryConnectorService } : {}),
    ...(typeof loaded.mainMcpTokenFile === 'string' ? { mainMcpTokenFile: loaded.mainMcpTokenFile } : {}),
    ...(typeof loaded.expectedToolFingerprint === 'string'
      ? { expectedToolFingerprint: loaded.expectedToolFingerprint }
      : {}),
    readOnlyTool,
    ...(loaded.gateway ? { gateway: loaded.gateway } : {}),
  };
  if (!config.controllerHome) throw new Error('RECOVERY_CONTROLLER_HOME_REQUIRED');
  return config;
}

export function createRecoveryConfig(controllerHome: string, input?: Partial<RecoveryConfig>): RecoveryConfig {
  const config = loadRecoveryConfig(controllerHome);
  const next: RecoveryConfig = {
    ...config,
    ...input,
    schemaVersion: 1,
    controllerHome: resolve(controllerHome),
    readOnlyTool: normalizeRecoveryReadOnlyTool(input?.readOnlyTool ?? config.readOnlyTool),
  };
  writeJson(recoveryConfigPath(controllerHome), next);
  return next;
}

function releaseEvidence(
  controllerHome: string,
  release: RuntimePublishedRelease | undefined,
  authority: RuntimeReleaseAuthority | undefined,
): ReleaseEvidence | undefined {
  if (!release || !authority) return undefined;
  return {
    path: release.manifestPath,
    revision: release.releaseId,
    artifactIdentity: release.artifactIdentity,
    manifestSha256: release.manifestSha256,
    workerProtocolVersion: release.workerProtocolVersion,
    controllerHome: resolve(controllerHome),
    releaseAuthorityRevision: authority.revision,
    releaseFencingTokenSha256: createHash('sha256').update(authority.fencingToken).digest('hex'),
  };
}

function releaseAuthority(config: RecoveryConfig): RuntimeReleaseAuthority | undefined {
  return readRuntimeReleaseAuthority(config.controllerHome);
}

function activeAuthorityRelease(config: RecoveryConfig): ReleaseEvidence | undefined {
  const authority = releaseAuthority(config);
  return releaseEvidence(config.controllerHome, authority?.active, authority);
}

function previousAuthorityRelease(config: RecoveryConfig): ReleaseEvidence | undefined {
  const authority = releaseAuthority(config);
  return releaseEvidence(config.controllerHome, authority?.previous, authority);
}

function sameReleaseIdentity(left: ReleaseEvidence, right: ReleaseEvidence): boolean {
  return (
    left.path === right.path &&
    left.revision === right.revision &&
    left.artifactIdentity === right.artifactIdentity &&
    left.manifestSha256 === right.manifestSha256 &&
    left.workerProtocolVersion === right.workerProtocolVersion
  );
}

/**
 * Attesting a Candidate's performance may commit recovery-bundle bytes before
 * its ReleaseSession reaches known_good. Those bytes are provisional: other
 * Recovery paths must not interpret them as a recoverable known-good release
 * until the matching opt-in Session has completed acceptance. The promotion
 * owner may read the provisional bundle to reconcile its own crash/retry.
 */
function provisionalCanaryKnownGood(config: RecoveryConfig, release: ReleaseEvidence): boolean {
  try {
    const inventory = listCompleteReleaseSessions(config.controllerHome);
    if (inventory.invalidSessionFiles.length > 0 || inventory.truncated) return true;
    return inventory.sessions.some(
      (session) =>
        session.candidateRelease?.releaseId === release.revision &&
        session.candidateRelease.artifactIdentity === release.artifactIdentity &&
        session.candidateRelease.manifestSha256 === release.manifestSha256 &&
        session.phase !== 'known_good',
    );
  } catch {
    // An incomplete session inventory cannot authorize recoverability.
    return true;
  }
}

function knownGoodAttestationEvidence(
  config: RecoveryConfig,
  entry: ReleaseEvidence | undefined,
  allowProvisional = false,
): ReleaseEvidence | undefined {
  if (!entry || !entry.attestedAt || !entry.releaseFencingTokenSha256 || typeof entry.controllerHome !== 'string')
    return undefined;
  if (!allowProvisional && provisionalCanaryKnownGood(config, entry)) return undefined;
  // Legacy metadata-only attestations are audit history, not recoverable authority.
  // The cheap tier requires durable bundle identity but never reads bundle contents.
  if (!entry.recoveryBundle || entry.recoveryBundle.schemaVersion !== 1) return undefined;
  if (resolve(entry.controllerHome) !== resolve(config.controllerHome)) return undefined;
  const authority = releaseAuthority(config);
  const candidates = [
    releaseEvidence(config.controllerHome, authority?.active, authority),
    releaseEvidence(config.controllerHome, authority?.previous, authority),
  ].filter((item): item is ReleaseEvidence => Boolean(item));
  return candidates.some((release) => sameReleaseIdentity(release, entry)) ? entry : undefined;
}

function knownGoodEvidence(
  config: RecoveryConfig,
  entry: ReleaseEvidence | undefined,
  allowProvisional = false,
): ReleaseEvidence | undefined {
  const attested = knownGoodAttestationEvidence(config, entry, allowProvisional);
  if (!attested) return undefined;
  try {
    inspectKnownGoodRecoveryBundle(config.controllerHome, attested);
  } catch {
    return undefined;
  }
  return attested;
}

function knownGood(config: RecoveryConfig): KnownGoodStore {
  return (
    json<KnownGoodStore>(statePath(config)) ?? { schemaVersion: 1, releases: [], updatedAt: new Date(0).toISOString() }
  );
}

function inspectKnownGoodRecoverability(config: RecoveryConfig): {
  available: ReleaseEvidence[];
  unavailable: Array<{ revision: string; path: string; reason: string }>;
} {
  const available: ReleaseEvidence[] = [];
  const unavailable: Array<{ revision: string; path: string; reason: string }> = [];
  const store = knownGood(config);
  // Pre-bundle records remain audit history only. They are deliberately
  // neither usable Recovery authority nor a readiness failure for an
  // otherwise healthy Runtime, because no action can make them restorable.
  if (store.schemaVersion !== 2) return { available, unavailable };
  const releasesRoot = resolve(config.controllerHome, 'runtime', 'releases');
  const authority = releaseAuthority(config);
  const rollbackReleasePaths = new Set<string>();
  if (authority) {
    rollbackReleasePaths.add(resolve(dirname(authority.active.manifestPath)));
    if (authority.previous) rollbackReleasePaths.add(resolve(dirname(authority.previous.manifestPath)));
  }
  for (const entry of store.releases) {
    if (!rollbackReleasePaths.has(resolve(dirname(entry.path)))) continue;
    // Physical bundle bytes are not an accepted restore point until its
    // matching opt-in ReleaseSession has committed known_good.
    if (provisionalCanaryKnownGood(config, entry)) continue;
    try {
      const inspected = inspectKnownGoodRecoveryBundle(config.controllerHome, entry);
      if (dirname(inspected.releaseRoot) !== releasesRoot)
        throw new Error('known-good path is outside Runtime release authority');
      available.push(entry);
    } catch (error) {
      unavailable.push({
        revision: entry.revision,
        path: entry.path,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { available, unavailable };
}

function matchingKnownGoodAttestation(
  config: RecoveryConfig,
  release: ReleaseEvidence | undefined,
): ReleaseEvidence | undefined {
  if (!release) return undefined;
  return knownGoodAttestationEvidence(
    config,
    knownGood(config).releases.find((entry) => sameReleaseIdentity(entry, release)),
  );
}

function matchingKnownGood(
  config: RecoveryConfig,
  release: ReleaseEvidence | undefined,
  allowProvisional = false,
): ReleaseEvidence | undefined {
  if (!release) return undefined;
  return knownGoodEvidence(
    config,
    knownGood(config).releases.find((entry) => sameReleaseIdentity(entry, release)),
    allowProvisional,
  );
}

function sameReleaseEvidenceIdentity(left: ReleaseEvidence | undefined, right: ReleaseEvidence | undefined): boolean {
  return Boolean(
    left &&
      right &&
      left.path === right.path &&
      left.revision === right.revision &&
      left.artifactIdentity === right.artifactIdentity &&
      left.manifestSha256 === right.manifestSha256 &&
      left.workerProtocolVersion === right.workerProtocolVersion,
  );
}

function liveRuntimeOwnsRelease(config: RecoveryConfig, release: ReleaseEvidence): boolean {
  const active = activeAuthorityRelease(config);
  const observed = observeRuntimeStatus(config.controllerHome);
  const snapshot = observed.snapshot;
  return Boolean(
    sameReleaseEvidenceIdentity(active, release) &&
      observed.running &&
      observed.ready &&
      !observed.stale &&
      snapshot &&
      snapshot.releaseId === release.revision &&
      snapshot.artifactIdentity === release.artifactIdentity,
  );
}

function runtimePin(config: RecoveryConfig): RuntimePinStore | undefined {
  const path = runtimePinPath(config);
  if (!existsSync(path)) return undefined;
  let parsed: RuntimePinStore;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as RuntimePinStore;
  } catch (error) {
    throw new Error(`RUNTIME_PIN_AUTHORITY_INVALID: ${error instanceof Error ? error.message : String(error)}`);
  }
  const release = parsed?.release;
  if (
    parsed?.schemaVersion !== 1 ||
    !release ||
    !release.revision?.trim() ||
    !release.path?.trim() ||
    !release.artifactIdentity?.trim() ||
    !release.manifestSha256?.trim() ||
    !Number.isInteger(release.workerProtocolVersion)
  ) {
    throw new Error('RUNTIME_PIN_AUTHORITY_INVALID');
  }
  const releasesRoot = resolve(config.controllerHome, 'runtime', 'releases');
  const manifestPath = resolve(release.path);
  const releaseRoot = dirname(manifestPath);
  if (
    basename(manifestPath) !== 'manifest.json' ||
    basename(releaseRoot) !== release.revision ||
    dirname(releaseRoot) !== releasesRoot
  ) {
    throw new Error('RUNTIME_PIN_AUTHORITY_PATH_INVALID');
  }
  return parsed;
}

function releaseEvidenceForPin(
  config: RecoveryConfig,
  candidate: { manifest: RuntimeReleaseManifest; manifestPath: string },
): ReleaseEvidence {
  const releasesRoot = resolve(config.controllerHome, 'runtime', 'releases');
  const releaseRoot = dirname(resolve(candidate.manifestPath));
  if (!existsSync(releasesRoot) || dirname(realpathSync(releaseRoot)) !== realpathSync(releasesRoot)) {
    throw new Error('RUNTIME_PIN_RELEASE_OUTSIDE_CONTROLLER_RUNTIME_ROOT');
  }
  const expectedRepositoryId = config.primaryRuntimeSourceRepositoryId?.trim();
  if (expectedRepositoryId && candidate.manifest.sourceRepositoryId !== expectedRepositoryId) {
    throw new Error(
      `RUNTIME_PIN_SOURCE_REPOSITORY_MISMATCH: expected ${expectedRepositoryId}, got ${candidate.manifest.sourceRepositoryId ?? 'missing'}`,
    );
  }
  return {
    path: candidate.manifestPath,
    revision: candidate.manifest.releaseId,
    artifactIdentity: candidate.manifest.artifactIdentity,
    manifestSha256: createHash('sha256').update(readFileSync(candidate.manifestPath)).digest('hex'),
    workerProtocolVersion: candidate.manifest.workerProtocolVersion,
    controllerHome: resolve(config.controllerHome),
    ...(candidate.manifest.sourceRepositoryId ? { sourceRepositoryId: candidate.manifest.sourceRepositoryId } : {}),
    pinnedAt: new Date().toISOString(),
  };
}

export async function pinRuntimeRelease(
  config: RecoveryConfig,
  candidateManifestPath: string,
  requestId?: string,
): Promise<Record<string, unknown>> {
  let candidate: { manifest: RuntimeReleaseManifest; releaseRoot: string; manifestPath: string };
  try {
    candidate = validateRuntimeReleaseCandidate(config, candidateManifestPath);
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
  let evidence: ReleaseEvidence;
  try {
    evidence = releaseEvidenceForPin(config, candidate);
  } catch (error) {
    return { ok: false, attempted: false, noOp: true, detail: error instanceof Error ? error.message : String(error) };
  }
  const locked = await withLock(config, { action: 'pin_runtime_release', requestId }, async () => {
    const current = runtimePin(config);
    if (current?.release.revision === evidence.revision && current.release.manifestSha256 === evidence.manifestSha256) {
      return {
        ok: true,
        attempted: false,
        noOp: true,
        detail: 'requested Runtime release is already pinned',
        pinned: current.release,
      };
    }
    const store: RuntimePinStore = { schemaVersion: 1, release: evidence, updatedAt: new Date().toISOString() };
    writeJson(runtimePinPath(config), store);
    audit(config, 'runtime_release_pinned', {
      requestId,
      revision: evidence.revision,
      artifactIdentity: evidence.artifactIdentity,
    });
    return {
      ok: true,
      attempted: true,
      detail: 'Runtime release pinned for retention and explicit Runtime-only activation',
      pinned: evidence,
    };
  });
  return locked.acquired
    ? locked.value
    : { ok: false, attempted: false, noOp: true, detail: recoveryBusyDetail(locked.owner) };
}

export async function unpinRuntimeRelease(
  config: RecoveryConfig,
  requestId?: string,
): Promise<Record<string, unknown>> {
  const locked = await withLock(config, { action: 'unpin_runtime_release', requestId }, async () => {
    const current = runtimePin(config);
    if (!current) return { ok: true, attempted: false, noOp: true, detail: 'no Runtime release is pinned' };
    rmSync(runtimePinPath(config), { force: true });
    audit(config, 'runtime_release_unpinned', {
      requestId,
      revision: current.release.revision,
      artifactIdentity: current.release.artifactIdentity,
    });
    return { ok: true, attempted: true, detail: 'Runtime release pin removed', unpinned: current.release };
  });
  return locked.acquired
    ? locked.value
    : { ok: false, attempted: false, noOp: true, detail: recoveryBusyDetail(locked.owner) };
}

export interface RecoveryHistoryEvent {
  at: string;
  event: string;
  ok?: boolean;
}

const RECOVERY_HISTORY_MAX_EVENTS = 50;
const RECOVERY_HISTORY_MAX_BYTES = 256 * 1024;

/**
 * Bounded read-only projection of the canonical Recovery audit. The projection
 * intentionally omits arbitrary detail payloads, filesystem paths, request ids,
 * service targets, and other mechanics that the desktop does not need.
 */
export function listRecoveryHistory(
  config: RecoveryConfig,
  requestedLimit = 20,
): { events: RecoveryHistoryEvent[]; bounded: true; truncated: boolean } {
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(Math.trunc(requestedLimit), RECOVERY_HISTORY_MAX_EVENTS))
    : 20;
  const path = auditPath(config);
  if (!existsSync(path)) return { events: [], bounded: true, truncated: false };

  const size = statSync(path).size;
  if (size <= 0) return { events: [], bounded: true, truncated: false };
  const start = Math.max(0, size - RECOVERY_HISTORY_MAX_BYTES);
  const length = size - start;
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  let read = 0;
  try {
    while (read < length) {
      const count = readSync(fd, buffer, read, length - read, start + read);
      if (count <= 0) break;
      read += count;
    }
  } finally {
    closeSync(fd);
  }

  let text = buffer.subarray(0, read).toString('utf8');
  if (start > 0) {
    const firstNewline = text.indexOf('\n');
    text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
  }
  const parsed: RecoveryHistoryEvent[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed) as { at?: unknown; event?: unknown; detail?: unknown };
      if (typeof value.at !== 'string' || typeof value.event !== 'string') continue;
      const detail =
        value.detail && typeof value.detail === 'object' && !Array.isArray(value.detail)
          ? (value.detail as Record<string, unknown>)
          : undefined;
      parsed.push({
        at: value.at,
        event: value.event,
        ...(typeof detail?.ok === 'boolean' ? { ok: detail.ok } : {}),
      });
    } catch {
      // A partially written final line is not a durable audit event yet.
    }
  }
  const truncated = start > 0 || parsed.length > limit;
  return { events: parsed.slice(-limit).reverse(), bounded: true, truncated };
}

function recoveryLockOwnerAttributable(owner: RecoveryLock): boolean {
  return Boolean(owner.action && owner.requestId?.trim());
}

function recoveryLockIdentityFailure(owner: RecoveryLock): string {
  return `RECOVERY_OPERATION_LOCK_IDENTITY_UNCERTAIN: live mutation lock pid=${owner.pid} instance=${owner.instanceId} is missing action/request identity`;
}

function assertRecoveryLockOwnerAttributable(config: RecoveryConfig, owner: RecoveryLock): void {
  if (recoveryLockOwnerAttributable(owner)) return;
  audit(config, 'recovery_operation_lock_identity_uncertain', {
    pid: owner.pid,
    instanceId: owner.instanceId,
    action: owner.action ?? null,
    requestId: owner.requestId ?? null,
    acquiredAt: owner.acquiredAt,
  });
  throw new Error(recoveryLockIdentityFailure(owner));
}

function recoveryBusyDetail(owner: RecoveryLock): string {
  return `Recovery mutation already in progress: action=${owner.action ?? 'invalid'} request=${owner.requestId ?? 'invalid'} pid=${owner.pid} instance=${owner.instanceId}`;
}

function liveRecoveryMutationLock(config: RecoveryConfig): RecoveryLock | undefined {
  const owner = json<RecoveryLock>(lockPath(config));
  if (
    !owner ||
    !Number.isInteger(owner.pid) ||
    owner.pid <= 0 ||
    typeof owner.instanceId !== 'string' ||
    !owner.instanceId.trim()
  )
    return undefined;
  return recoveryOperationLockOwnerAlive(owner) ? owner : undefined;
}

async function withLock<T>(
  config: RecoveryConfig,
  intent: RecoveryLockIntent,
  action: (lock: RecoveryLock) => Promise<T>,
): Promise<RecoveryLockAttempt<T>> {
  // Installer, certification and Recovery actions share one physical lock writer.
  // Core supplies only action attribution, audit and scoped handle release.
  let attempt: ReturnType<typeof acquireRecoveryOperationLock>;
  try {
    attempt = acquireRecoveryOperationLock({
      controllerHome: config.controllerHome,
      action: intent.action,
      requestId: intent.requestId,
    });
  } catch (error) {
    if (error instanceof RecoveryOperationLockRaceError) {
      audit(config, 'recovery_operation_lock_race', {
        existingInstanceId: error.existing.instanceId,
        existingPid: error.existing.pid,
        latestInstanceId: error.latest?.instanceId ?? null,
        latestPid: error.latest?.pid ?? null,
      });
    }
    throw error;
  }
  if (!attempt.acquired) {
    assertRecoveryLockOwnerAttributable(config, attempt.owner);
    return { acquired: false, owner: attempt.owner };
  }
  try {
    return { acquired: true, value: await action(attempt.handle.record) };
  } finally {
    attempt.handle.close();
  }
}

async function persistOpenAiTransportIncidentEvidence(input: {
  config: RecoveryConfig;
  verify: VerifyResult;
  runtimeObservation: ReturnType<typeof observeRuntimeStatus>;
  recoveryTunnel: OpenAiSecureTunnelRuntimeObservation;
}): Promise<void> {
  const primaryTunnel = configuredPrimaryPublicTunnel(input.config);
  const [openAiApi, connectorActivity, macNetworkExtension, primaryTunnelObservation] = await Promise.all([
    probeOpenAiApiReachability(input.config),
    probeReleaseCutoverReadiness(input.config, { timeoutMs: 1_000 }),
    observeRecentMacNetworkExtensionChanges(),
    primaryTunnel?.platform === 'openai-secure-tunnel'
      ? observeOpenAiTunnelRuntime(primaryTunnel)
      : Promise.resolve(undefined),
  ]);
  const activeReleaseSessions = listCompleteReleaseSessions(input.config.controllerHome)
    .sessions.filter((session) => !['known_good', 'rolled_back', 'failed'].includes(session.phase))
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .slice(0, 3)
    .map((session) => ({
      sessionId: session.sessionId,
      phase: session.phase,
      revision: session.revision,
      updatedAt: session.updatedAt,
    }));
  const incidentDetail = [
    `alias=${input.recoveryTunnel.alias}`,
    `tunnel=${input.recoveryTunnel.tunnelId}`,
    `client=${input.recoveryTunnel.clientInstanceId ?? 'unknown'}`,
    `controlPlane=${input.recoveryTunnel.controlPlaneState}`,
    input.recoveryTunnel.controlPlaneDetail,
  ].join('; ');
  const diagnostic = persistWatchdogDiagnosticEvidence(input.config, {
    ...input.verify,
    ok: false,
    probes: {
      recovery_tunnel_runtime: { ok: false, detail: incidentDetail },
    },
  });
  audit(input.config, 'network_transport_incident_observed', {
    diagnosticFingerprint: diagnostic?.fingerprint,
    recoveryTunnel: {
      alias: input.recoveryTunnel.alias,
      tunnelId: input.recoveryTunnel.tunnelId,
      clientInstanceId: input.recoveryTunnel.clientInstanceId,
      controlPlaneState: input.recoveryTunnel.controlPlaneState,
      controlPlaneDetail: input.recoveryTunnel.controlPlaneDetail,
      localHealthy: input.recoveryTunnel.healthy,
      localReady: input.recoveryTunnel.ready,
    },
    primaryTunnel: primaryTunnelObservation
      ? {
          alias: primaryTunnelObservation.alias,
          tunnelId: primaryTunnelObservation.tunnelId,
          clientInstanceId: primaryTunnelObservation.clientInstanceId,
          controlPlaneState: primaryTunnelObservation.controlPlaneState,
          controlPlaneDetail: primaryTunnelObservation.controlPlaneDetail,
          localHealthy: primaryTunnelObservation.healthy,
          localReady: primaryTunnelObservation.ready,
        }
      : undefined,
    openAiApi,
    connectorActivity,
    runtime: {
      releaseId: input.runtimeObservation.snapshot?.releaseId,
      runtimeInstanceId: input.runtimeObservation.snapshot?.runtimeInstanceId,
      pid: input.runtimeObservation.snapshot?.pid,
      ready: input.runtimeObservation.ready,
      stale: input.runtimeObservation.stale,
    },
    releaseSessions: activeReleaseSessions,
    macNetworkExtension,
  });
}

async function probeMcp(
  config: RecoveryConfig,
  transport: RecoveryHttpTransport,
): Promise<Record<string, { ok: boolean; detail: string; value?: unknown }>> {
  const url = config.publicMcpUrl ?? runtimeEndpoint(config);
  if (!url) return { mcp_initialize: { ok: false, detail: 'canonical Runtime MCP endpoint is unavailable' } };
  const token = mainToken(config);
  if (!token) return { mcp_initialize: { ok: false, detail: 'main MCP probe credential is unavailable' } };
  const initialized = await mcpCall(transport, url, token, 1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'standalone-recovery', version: '1' },
  });
  if (!initialized.ok || !initialized.sessionId) {
    return {
      mcp_initialize: {
        ok: false,
        detail: initialized.ok ? `${initialized.detail}; session id missing` : initialized.detail,
      },
    };
  }
  const sessionId = initialized.sessionId;
  const acknowledged = await mcpCall(
    transport,
    url,
    token,
    undefined,
    'notifications/initialized',
    undefined,
    sessionId,
  );
  if (!acknowledged.ok) {
    const closed = await closeRecoveryMcpSession(transport, url, token, sessionId);
    return {
      mcp_initialize: { ok: true, detail: initialized.detail },
      mcp_initialized_notification: { ok: false, detail: acknowledged.detail },
      mcp_session_close: { ok: closed.ok, detail: closed.detail },
    };
  }
  const listed = await mcpCall(transport, url, token, 2, 'tools/list', undefined, sessionId);
  const tools = Array.isArray((listed.payload?.result as { tools?: unknown } | undefined)?.tools)
    ? (listed.payload!.result as { tools: Array<{ name?: unknown }> }).tools
    : [];
  const names = tools
    .map((tool) => (typeof tool.name === 'string' ? tool.name : ''))
    .filter(Boolean)
    .sort();
  const fingerprint = createHash('sha256').update(names.join('\n')).digest('hex');
  const expected = config.expectedToolFingerprint;
  const expectedMatches =
    !expected ||
    (expected.length === fingerprint.length && timingSafeEqual(Buffer.from(expected), Buffer.from(fingerprint)));
  const toolListOk = listed.ok && names.length > 0 && expectedMatches;
  const readOnly = normalizeRecoveryReadOnlyTool(config.readOnlyTool);
  const called = toolListOk
    ? await mcpCall(
        transport,
        url,
        token,
        3,
        'tools/call',
        { name: readOnly.name, arguments: readOnly.arguments ?? {} },
        sessionId,
      )
    : undefined;
  const closed = await closeRecoveryMcpSession(transport, url, token, sessionId);
  return {
    mcp_initialize: { ok: initialized.ok, detail: initialized.detail },
    mcp_initialized_notification: { ok: acknowledged.ok, detail: acknowledged.detail },
    mcp_tools_list: {
      ok: toolListOk,
      detail: `${listed.detail}; count=${names.length}; fingerprint=${fingerprint}`,
      value: { count: names.length, fingerprint },
    },
    mcp_read_only_call: { ok: Boolean(called?.ok), detail: called?.detail ?? 'tools/list failed' },
    mcp_session_close: { ok: closed.ok, detail: closed.detail },
  };
}

function probeRuntimeExecutionSurface(
  config: RecoveryConfig,
  release: ReleaseEvidence | undefined,
  dependencies: RuntimeReleaseExecutionCanaryDependencies = {},
): VerifyResult['probes'][string] {
  if (!release) return { ok: false, detail: 'active immutable Runtime release is unavailable' };
  try {
    const surface = assertRuntimeReleaseExecutionCanaries(release.path, config.controllerHome, dependencies);
    return {
      ok: true,
      detail: 'Process Runtime release entries are manifest-attested, executable, and canary-ready',
      value: {
        entries: surface.entries.map((entry) => ({ name: entry.name, artifactIdentity: entry.artifactIdentity })),
      },
    };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function verifyStableRuntime(
  config: RecoveryConfig,
  transport = createRecoveryHttpTransport(config.controllerHome),
  options: VerifyStableRuntimeOptions = {},
): Promise<VerifyResult> {
  const observation = observeRuntimeStatus(config.controllerHome);
  const authority = releaseAuthority(config);
  const active = activeAuthorityRelease(config);
  const previous = previousAuthorityRelease(config);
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
  const knownGoodRecoverability = inspectKnownGoodRecoverability(config);
  const known = active
    ? knownGoodRecoverability.available.find((entry) => sameReleaseIdentity(entry, active))
    : undefined;
  probes.recovery_known_good_recoverability = {
    ok: knownGoodRecoverability.unavailable.length === 0,
    detail:
      knownGoodRecoverability.unavailable.length === 0
        ? `${knownGoodRecoverability.available.length} bounded known-good Runtime release(s) are physically recoverable`
        : `${knownGoodRecoverability.unavailable.length} known-good attestation(s) no longer have a matching immutable Runtime release`,
    value: knownGoodRecoverability,
  };
  if (!observation.running || !observation.ready) {
    const startupFailure = readRuntimeStartupFailureEvidence(config.controllerHome);
    if (startupFailure && (!active || !startupFailure.releaseId || startupFailure.releaseId === active.revision)) {
      probes.runtime_startup_failure = {
        ok: false,
        detail: `latest Runtime startup failed during ${startupFailure.stage}: ${startupFailure.reasonCode}${startupFailure.message ? ` — ${startupFailure.message}` : ''}`,
        value: startupFailure,
      };
    }
  }
  const endpoint = observation.snapshot?.endpoint;
  probes.active_gateway = endpoint
    ? await (options.stabilizeActiveGatewayTransport !== false
        ? probeRuntimeGateway(transport, runtimeHealthEndpoint(endpoint))
        : probe(transport, runtimeHealthEndpoint(endpoint)))
    : { ok: false, detail: 'canonical Runtime endpoint is unavailable' };
  probes.runtime_execution_surface = probeRuntimeExecutionSurface(config, active, options);
  if (config.publicMcpUrl) {
    probes.external_mcp_http = await probeExternalMcp(transport, config.publicMcpUrl);
    const connectorReadinessEndpoint = config.primaryConnectorService?.localMcpUrl?.trim() || config.publicMcpUrl;
    probes.primary_connector_ready = await probePublicGatewayReadiness(transport, connectorReadinessEndpoint, {
      acceptOAuthChallenge: packageConnectorAuthMode(config.controllerHome) === 'oauth',
    });
  }
  const primaryTunnel = configuredPrimaryPublicTunnel(config);
  if (primaryTunnel?.platform === 'openai-secure-tunnel') {
    const observed = await observeOpenAiTunnelRuntime(primaryTunnel);
    probes.primary_tunnel_runtime = { ok: observed.ok, detail: observed.detail, value: observed };
  }
  const primaryConnectorLocal = await probePrimaryConnectorLocal(config, transport);
  if (primaryConnectorLocal) probes.primary_connector_local = primaryConnectorLocal;
  if (config.gateway)
    probes.recovery_gateway = await probe(transport, `http://${config.gateway.host}:${config.gateway.port}/health`);
  const watchdogHealth = observeRecoveryWatchdogHealth(config.controllerHome, config.installProfile !== 'manual');
  probes.recovery_watchdog = {
    ok: watchdogHealth.ok,
    detail: watchdogHealth.detail,
    value: {
      pulseAgeMs: watchdogHealth.pulseAgeMs,
      tickAgeMs: watchdogHealth.tickAgeMs,
      currentReleaseRevision: watchdogHealth.currentReleaseRevision,
      watchdogReleaseRevision: watchdogHealth.runtimeIdentity?.releaseRevision,
      watchdogPid: watchdogHealth.runtimeIdentity?.pid,
    },
  };
  const recoveryPublicUrl = configuredRecoveryPublicUrl(config);
  if (recoveryPublicUrl) probes.recovery_external_http = await probeExternalMcp(transport, recoveryPublicUrl);
  const recoveryTunnelRuntime = await probeOpenAiRecoveryTunnel(config);
  if (recoveryTunnelRuntime) probes.recovery_tunnel_runtime = recoveryTunnelRuntime;
  if (options.probeMcpProtocol !== false) Object.assign(probes, await probeMcp(config, transport));
  const mcpProtocolProbeNames = [
    'mcp_initialize',
    'mcp_initialized_notification',
    'mcp_tools_list',
    'mcp_read_only_call',
    'mcp_session_close',
  ] as const;
  const mcpProtocolHealthy =
    options.probeMcpProtocol !== false && mcpProtocolProbeNames.every((name) => probes[name]?.ok === true);
  const coreChecks = Object.entries(probes)
    .filter(([name]) => !name.startsWith('recovery_'))
    // The unauthenticated public initialize probe remains diagnostic and is the
    // authority for dedicated external/tunnel verification. Once the stronger
    // authenticated MCP session completes end-to-end, that raw reachability
    // probe cannot independently veto full stable Runtime verification.
    .filter(([name]) => !(name === 'external_mcp_http' && mcpProtocolHealthy))
    // The OpenAI tunnel control-plane lookup is likewise diagnostic when the
    // local tunnel identity/readiness is exact and the stronger public MCP data
    // plane has already completed end-to-end. Real tunnel/data-plane failures
    // still remain in coreChecks and fail closed.
    .filter(
      ([name, entry]) =>
        !(name === 'primary_tunnel_runtime' && isPrimaryTunnelControlPlaneOnlyDegradation(entry, mcpProtocolHealthy)),
    )
    .every(([, entry]) => entry.ok);
  const runtimeHealthy = observation.running && observation.ready && !observation.stale;
  const coherent = Boolean(
    authority &&
      active &&
      observation.snapshot?.releaseId === active.revision &&
      observation.snapshot?.artifactIdentity === active.artifactIdentity &&
      authority.active.workerProtocolVersion === active.workerProtocolVersion,
  );
  const ok = Boolean(coreChecks && runtimeHealthy && coherent);
  const result: VerifyResult = {
    ok,
    at: new Date().toISOString(),
    runtime: {
      ok: runtimeHealthy,
      running: observation.running,
      ready: observation.ready,
      stale: observation.stale,
      reasonCodes: [...observation.reasonCodes],
    },
    releases: { active, previous, knownGood: known, coherent },
    probes,
  };
  const diagnosticEvidence = persistWatchdogDiagnosticEvidence(config, result);
  audit(config, 'verify', {
    ok,
    activeRevision: active?.revision,
    previousRevision: previous?.revision,
    coherent,
    ...(diagnosticEvidence
      ? {
          diagnostic: {
            fingerprint: diagnosticEvidence.fingerprint,
            components: diagnosticEvidence.components,
            failedProbes: diagnosticEvidence.failedProbes,
            occurrences: diagnosticEvidence.occurrences,
          },
        }
      : {}),
  });
  return result;
}
function recoveryBundleId(): string {
  return `attestation-${Date.now()}-${randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

/**
 * Build a self-contained, Recovery-owned restore point before publishing its
 * attestation.  The copy is intentionally made while the full Runtime is
 * still verified and fenced; a later crash cannot turn a metadata-only record
 * into a false known-good authority.
 */
function createKnownGoodRecoveryBundle(config: RecoveryConfig): KnownGoodRecoveryBundle {
  const attestationId = recoveryBundleId();
  const root = join(knownGoodRecoveryBundleRoot(config.controllerHome), attestationId);
  const databasePath = join(root, 'controller.sqlite');
  const serviceContractPath = join(root, 'service-contract.json');
  try {
    const database = backupControlPlaneDatabase(config.controllerHome, databasePath);
    const servicePaths = forgeRuntimeServicePaths(config.controllerHome);
    const serviceConfig = readForgeRuntimeServiceConfig(servicePaths.configPath);
    const serviceContract = {
      schemaVersion: 1 as const,
      configPath: servicePaths.configPath,
      serviceConfig,
      // The label and fixed executable path are derived, never copied from a
      // mutable launchd plist. Recovery can rebuild that contract from this
      // declarative service configuration plus the immutable release.
      label: servicePaths.label,
      activeEntrypointPath: servicePaths.activeEntrypointPath,
      createdAt: new Date().toISOString(),
    };
    writeJson(serviceContractPath, serviceContract);
    return {
      schemaVersion: 1,
      attestationId,
      root,
      database: {
        path: databasePath,
        sha256: sha256FileBounded(databasePath),
        schemaVersion: database.schemaVersion,
        recordCount: database.recordCount,
        auditEventCount: database.auditEventCount,
      },
      serviceContract: { path: serviceContractPath, sha256: sha256FileBounded(serviceContractPath) },
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function dedupePreviousKnownGoodDatabase(
  config: RecoveryConfig,
  entry: ReleaseEvidence,
  previous: RuntimePublishedRelease,
): ReleaseEvidence {
  const bundle = entry.recoveryBundle;
  const backup = previous.databaseBackup;
  if (!bundle || bundle.schemaVersion !== 1 || !backup?.databaseSha256) return entry;

  const root = resolve(bundle.root);
  const databasePath = resolve(bundle.database.path);
  if (databasePath !== resolve(root, 'controller.sqlite') || !existsSync(databasePath)) {
    throw new Error('PREVIOUS_KNOWN_GOOD_DATABASE_PATH_INVALID');
  }
  const backupsRoot = resolve(config.controllerHome, 'runtime', 'releases', 'backups');
  const backupPath = resolve(backup.path);
  if (dirname(backupPath) !== backupsRoot || !backupPath.endsWith('.sqlite') || !existsSync(backupPath)) {
    throw new Error('PREVIOUS_KNOWN_GOOD_AUTHORITY_BACKUP_INVALID');
  }

  const inspection = inspectControlPlaneDatabaseFile(backupPath);
  const backupSha256 = sha256ControlPlaneDatabaseFile(backupPath);
  if (
    backupSha256 !== backup.databaseSha256 ||
    inspection.schemaVersion !== backup.schemaVersion ||
    (backup.recordCount !== undefined && inspection.recordCount !== backup.recordCount) ||
    (backup.auditEventCount !== undefined && inspection.auditEventCount !== backup.auditEventCount)
  ) {
    throw new Error('PREVIOUS_KNOWN_GOOD_AUTHORITY_BACKUP_MISMATCH');
  }

  const existing = statSync(databasePath);
  const authoritative = statSync(backupPath);
  const metadataMatches =
    bundle.database.sha256 === backupSha256 &&
    bundle.database.schemaVersion === inspection.schemaVersion &&
    bundle.database.recordCount === inspection.recordCount &&
    bundle.database.auditEventCount === inspection.auditEventCount;
  if (existing.dev === authoritative.dev && existing.ino === authoritative.ino && metadataMatches) return entry;
  if (existing.dev !== authoritative.dev || existing.ino !== authoritative.ino) {
    const token = randomUUID();
    const replacementPath = resolve(root, `.controller.sqlite-authority-${token}`);
    const originalPath = resolve(root, `.controller.sqlite-original-${token}`);
    try {
      linkSync(databasePath, originalPath);
      linkSync(backupPath, replacementPath);
      rmSync(databasePath);
      renameSync(replacementPath, databasePath);
      rmSync(originalPath, { force: true });
    } catch (error) {
      rmSync(replacementPath, { force: true });
      if (!existsSync(databasePath) && existsSync(originalPath)) renameSync(originalPath, databasePath);
      else rmSync(originalPath, { force: true });
      audit(config, 'known_good_previous_database_dedupe_skipped', {
        revision: entry.revision,
        detail: error instanceof Error ? error.message : String(error),
      });
      return entry;
    }
  }

  return {
    ...entry,
    recoveryBundle: {
      ...bundle,
      database: {
        path: databasePath,
        sha256: backupSha256,
        schemaVersion: inspection.schemaVersion,
        recordCount: inspection.recordCount,
        auditEventCount: inspection.auditEventCount,
      },
    },
  };
}

function pruneRetiredKnownGoodRecoveryBundles(config: RecoveryConfig, releases: readonly ReleaseEvidence[]): void {
  const root = knownGoodRecoveryBundleRoot(config.controllerHome);
  if (!existsSync(root)) return;
  const retained = new Set(
    releases.flatMap((release) => (release.recoveryBundle ? [resolve(release.recoveryBundle.root)] : [])),
  );
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = resolve(root, entry.name);
    if (dirname(path) !== resolve(root) || retained.has(path)) continue;
    rmSync(path, { recursive: true, force: true });
  }
}

/**
 * Reconcile Recovery's restore-point ledger with the only releases that the
 * committed Runtime authority can actually roll back to. Historical
 * attestations are evidence, not a second rollback authority, and must not
 * keep full SQLite bundles and immutable Runtime trees alive indefinitely.
 */
function reconcileKnownGoodRecoveryRetention(config: RecoveryConfig, verifiedStable: VerifyResult): void {
  const store = knownGood(config);
  if (store.schemaVersion !== 2 || store.releases.length === 0) return;
  if (verifiedStable.probes.recovery_known_good_recoverability?.ok !== true) {
    throw new Error('KNOWN_GOOD_RETENTION_REQUIRES_PREVERIFIED_RECOVERABILITY');
  }
  const authority = releaseAuthority(config);
  if (!authority) throw new Error('KNOWN_GOOD_RETENTION_RUNTIME_AUTHORITY_MISSING');
  const rollbackReleases = [
    releaseEvidence(config.controllerHome, authority.active, authority),
    ...(authority.previous ? [releaseEvidence(config.controllerHome, authority.previous, authority)] : []),
  ].filter((release): release is ReleaseEvidence => Boolean(release));
  const verifiedRollbackReleases = [verifiedStable.releases.active, verifiedStable.releases.previous].filter(
    (release): release is ReleaseEvidence => Boolean(release),
  );
  if (
    rollbackReleases.some(
      (release) => !verifiedRollbackReleases.some((verified) => sameReleaseIdentity(verified, release)),
    )
  ) {
    throw new Error('KNOWN_GOOD_RETENTION_RUNTIME_AUTHORITY_CHANGED_AFTER_VERIFY');
  }

  let changed = false;
  const previousEvidence = authority.previous
    ? releaseEvidence(config.controllerHome, authority.previous, authority)
    : undefined;
  const retained = store.releases.flatMap((entry) => {
    if (!rollbackReleases.some((release) => sameReleaseIdentity(release, entry))) {
      changed = true;
      return [];
    }
    if (authority.previous && previousEvidence && sameReleaseIdentity(previousEvidence, entry)) {
      const deduped = dedupePreviousKnownGoodDatabase(config, entry, authority.previous);
      if (deduped !== entry) changed = true;
      return [deduped];
    }
    return [entry];
  });
  // verifyStableRuntime already validated Recovery bundle contents for the same
  // rollback identities before this mutation lock. Retention only rewires the
  // previous bundle DB to the exact Authority backup and never creates a second
  // rollback/database authority.
  if (!changed) return;
  writeJson(statePath(config), {
    schemaVersion: 2,
    releases: retained,
    updatedAt: new Date().toISOString(),
  } satisfies KnownGoodStore);
  pruneRetiredKnownGoodRecoveryBundles(config, retained);
}

function estimateReleaseSessionCandidateBytes(
  config: RecoveryConfig,
  manifestPath: string,
): ReleaseSessionStorageEstimate {
  const releaseRoot = dirname(resolve(manifestPath));
  const releaseMeasurement = measureReclaimablePath(releaseRoot, 100_000);
  const sourceRoot = config.primaryRuntimeSourceRoot?.trim();
  if (!sourceRoot) throw new Error('RELEASE_SESSION_STORAGE_SOURCE_UNAVAILABLE');
  const resolvedSourceRoot = resolve(sourceRoot);
  const sourceMeasurement = measureReclaimablePath(resolvedSourceRoot, 100_000);
  const dependencyRoot = join(resolvedSourceRoot, 'node_modules');
  const dependencyMeasurement = existsSync(dependencyRoot)
    ? measureReclaimablePath(realpathSync(dependencyRoot), 1_000_000)
    : { bytes: 0, entries: 0, complete: true };
  const databasePath = join(resolve(config.controllerHome), 'control-plane.sqlite');
  let databaseBytes: number;
  try {
    databaseBytes = Math.max(0, statSync(databasePath).size);
  } catch (error) {
    throw new Error(
      `RELEASE_SESSION_STORAGE_DATABASE_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!releaseMeasurement.complete) throw new Error('RELEASE_SESSION_STORAGE_RELEASE_ESTIMATE_INCOMPLETE');
  if (!sourceMeasurement.complete) throw new Error('RELEASE_SESSION_STORAGE_SOURCE_ESTIMATE_INCOMPLETE');
  if (!dependencyMeasurement.complete) throw new Error('RELEASE_SESSION_STORAGE_DEPENDENCY_ESTIMATE_INCOMPLETE');
  // The candidate is rebuilt from the frozen checkout, not copied from the
  // active release. It creates a detached worktree, a dependency-inclusive
  // package snapshot, compiled artifacts, and a consistent SQLite snapshot.
  // Account for each independently rather than treating the active tree as a
  // proxy for the build's incremental footprint.
  const sourceBytes = releaseMeasurement.bytes + sourceMeasurement.bytes + dependencyMeasurement.bytes + databaseBytes;
  if (!Number.isFinite(sourceBytes) || sourceBytes < 1) throw new Error('RELEASE_SESSION_STORAGE_ESTIMATE_INVALID');
  // Keep an equally sized reserve for compiler/materialization variance and
  // atomic promotion, rather than treating the global warning threshold as
  // rollback capacity.
  const measuredBytes = Math.max(1, Math.ceil(sourceBytes));
  return { requiredBytes: measuredBytes, reserveBytes: measuredBytes };
}

/** Persist recoverability only after strict whole-Runtime mechanical verification. */
function persistVerifiedKnownGood(config: RecoveryConfig, verified: VerifyResult): ReleaseEvidence {
  const authority = releaseAuthority(config);
  const active = verified.releases.active;
  if (
    !verified.ok ||
    !authority ||
    !active ||
    authority.active.releaseId !== active.revision ||
    authority.active.artifactIdentity !== active.artifactIdentity ||
    authority.active.manifestSha256 !== active.manifestSha256 ||
    authority.active.workerProtocolVersion !== active.workerProtocolVersion ||
    !liveRuntimeOwnsRelease(config, active)
  ) {
    throw new Error('RECOVERY_KNOWN_GOOD_ATTESTATION_REQUIRES_FULL_VERIFY_AND_RELEASE_AUTHORITY');
  }
  const attested: ReleaseEvidence = {
    ...active,
    controllerHome: resolve(config.controllerHome),
    releaseAuthorityRevision: authority.revision,
    releaseFencingTokenSha256: createHash('sha256').update(authority.fencingToken).digest('hex'),
    attestedAt: new Date().toISOString(),
    recoveryBundle: createKnownGoodRecoveryBundle(config),
  };
  const store = knownGood(config);
  const previous = authority.previous
    ? releaseEvidence(config.controllerHome, authority.previous, authority)
    : undefined;
  const previousAttestations =
    previous && authority.previous
      ? store.releases
          .filter((entry) => sameReleaseIdentity(entry, previous))
          .map((entry) => dedupePreviousKnownGoodDatabase(config, entry, authority.previous!))
      : [];
  const releases = [attested, ...previousAttestations];
  writeJson(statePath(config), {
    schemaVersion: 2,
    releases,
    updatedAt: new Date().toISOString(),
  } satisfies KnownGoodStore);
  pruneRetiredKnownGoodRecoveryBundles(config, releases);
  audit(config, 'known_good_attested', {
    revision: active.revision,
    artifactIdentity: active.artifactIdentity,
    manifestSha256: active.manifestSha256,
    releaseAuthorityRevision: authority.revision,
  });
  return attested;
}

function runtimePerformanceIdentity(config: RecoveryConfig): RuntimePerformanceIdentity {
  const authority = releaseAuthority(config);
  const status = observeRuntimeStatus(config.controllerHome);
  const snapshot = status.snapshot;
  if (
    !authority ||
    !status.running ||
    !status.ready ||
    status.stale ||
    !snapshot ||
    snapshot.releaseId !== authority.active.releaseId ||
    snapshot.artifactIdentity !== authority.active.artifactIdentity
  ) {
    throw new Error('RECOVERY_PERFORMANCE_UNKNOWN: coherent live Runtime required');
  }
  return {
    releaseId: authority.active.releaseId,
    authorityRevision: authority.revision,
    pid: snapshot.pid,
    runtimeInstanceId: snapshot.runtimeInstanceId,
    startedAt: snapshot.startedAt,
  };
}

export async function measureConfiguredRuntimePerformance(
  config: RecoveryConfig,
  dependencies: RuntimePerformanceDependencies = {},
): Promise<RuntimePerformanceEvidence> {
  return await measureRuntimePerformance(() => runtimePerformanceIdentity(config), dependencies);
}

export const RECOVERY_INTERNAL_PERFORMANCE_COMMAND = '__measure-runtime-performance';

async function attestVerifiedKnownGood(config: RecoveryConfig, verified: VerifyResult): Promise<ReleaseEvidence> {
  if (!verified.ok || !verified.releases.active || !liveRuntimeOwnsRelease(config, verified.releases.active)) {
    throw new Error('RECOVERY_KNOWN_GOOD_ATTESTATION_REQUIRES_FULL_VERIFY_AND_RELEASE_AUTHORITY');
  }
  const locked = await withLock(config, { action: 'attest_known_good' }, async () =>
    persistVerifiedKnownGood(config, verified),
  );
  if (!locked.acquired) throw new Error(recoveryBusyDetail(locked.owner));
  return locked.value;
}

export async function attestKnownGood(config: RecoveryConfig): Promise<ReleaseEvidence> {
  return attestVerifiedKnownGood(config, await verifyStableRuntime(config));
}

function quarantine(config: RecoveryConfig, release: ReleaseEvidence | undefined, reason: string): void {
  if (!release) return;
  const current = json<{ schemaVersion: 1; releases: Array<ReleaseEvidence & { reason: string; at: string }> }>(
    quarantinePath(config),
  ) ?? { schemaVersion: 1, releases: [] };
  const releases = [
    { ...release, reason, at: new Date().toISOString() },
    ...current.releases.filter((item) => item.path !== release.path),
  ].slice(0, 32);
  writeJson(quarantinePath(config), { schemaVersion: 1, releases });
}

async function rollbackPreviousLocked(config: RecoveryConfig, reason: string): Promise<RollbackResult> {
  const before = await verifyStableRuntime(config);
  const active = before.releases.active;
  if (before.runtime.running) {
    return {
      ok: false,
      noOp: true,
      detail: 'rollback refused: stop the complete Canonical Runtime before restoring its release and SQLite backup',
      verify: before,
    };
  }
  const target = matchingKnownGood(config, before.releases.previous);
  if (!active || !target) {
    audit(config, 'rollback_refused', {
      reason: 'the atomic previous whole-Runtime release is not independently attested known-good',
      activeRevision: active?.revision,
    });
    return {
      ok: false,
      detail: 'rollback refused: no attested previous whole-Runtime release with a bound SQLite backup is available',
      verify: before,
    };
  }
  const targetExecution = probeRuntimeExecutionSurface(config, target);
  if (!targetExecution.ok) {
    audit(config, 'rollback_refused', {
      reason: 'attested previous release failed Process Runtime execution canary',
      targetRevision: target.revision,
      detail: targetExecution.detail,
    });
    return {
      ok: false,
      detail: `rollback refused: previous whole-Runtime release failed Process Runtime execution verification: ${targetExecution.detail}`,
      verify: before,
    };
  }
  const operationId = `recovery-rollback-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    const rollbackResult = rollbackRuntimeReleaseWithResult(config.controllerHome, operationId);
    const committed = rollbackResult.authority;
    if (
      committed.active.releaseId !== target.revision ||
      committed.active.artifactIdentity !== target.artifactIdentity ||
      committed.active.manifestSha256 !== target.manifestSha256
    )
      throw new Error('RECOVERY_ROLLBACK_AUTHORITY_MISMATCH');
    quarantine(config, active, 'whole-Runtime rollback completed');
    audit(config, 'rollback_succeeded', {
      operationId,
      reason: reason.slice(0, 500),
      activeRevision: active.revision,
      restoredRevision: target.revision,
      restoredManifestSha256: target.manifestSha256,
      databaseDisposition: rollbackResult.databaseDisposition,
      liveAuditEventCount: rollbackResult.liveAuditEventCount,
      rollbackAuditEventCount: rollbackResult.rollbackAuditEventCount,
    });
    return {
      ok: true,
      operationId,
      detail:
        rollbackResult.databaseDisposition === 'restored_backup'
          ? 'whole-Runtime release and unchanged SQLite backup restored; Canonical Runtime remains stopped until its sole launcher starts it'
          : 'whole-Runtime release restored while newer live SQLite state was preserved; Canonical Runtime remains stopped until its sole launcher starts it',
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'whole-Runtime rollback failed';
    audit(config, 'rollback_failed', {
      operationId,
      activeRevision: active.revision,
      targetRevision: target.revision,
      detail,
    });
    return { ok: false, operationId, detail, verify: await verifyStableRuntime(config) };
  }
}

export async function rollbackPrevious(
  config: RecoveryConfig,
  reason = 'standalone recovery',
): Promise<RollbackResult> {
  const locked = await withLock(config, { action: 'rollback_previous' }, () => rollbackPreviousLocked(config, reason));
  if (!locked.acquired)
    return {
      ok: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      verify: await verifyStableRuntime(config),
    };
  return locked.value;
}

export async function reconnectMain(
  config: RecoveryConfig,
): Promise<{ ok: boolean; detail: string; verify: VerifyResult }> {
  // A recovery connector must survive a main failure; this action is therefore
  // intentionally a bounded health/reconnect observation, never a rollout.
  const verified = await verifyStableRuntime(config);
  const publicProbe = verified.probes.external_mcp_http;
  const primaryTunnel = configuredPrimaryPublicTunnel(config);
  const remoteTransportOk =
    primaryTunnel?.platform === 'openai-secure-tunnel'
      ? verified.probes.primary_tunnel_runtime?.ok === true
      : publicProbe?.ok === true || publicProbe?.status === 401;
  const ok =
    verified.probes.active_gateway?.ok === true &&
    verified.probes.primary_connector_ready?.ok !== false &&
    remoteTransportOk;
  audit(config, 'reconnect_main', {
    ok,
    externalStatus: publicProbe?.status,
    primaryTunnelPlatform: primaryTunnel?.platform,
  });
  return {
    ok,
    detail: ok
      ? 'canonical Runtime Gateway and primary endpoint are reachable; client session may refresh'
      : 'primary endpoint remains unavailable; recovery channel remains independent',
    verify: verified,
  };
}

async function verifyLocalRuntime(
  config: RecoveryConfig,
  options: VerifyStableRuntimeOptions = {},
): Promise<VerifyResult> {
  // Do not let an external tunnel outage masquerade as a local MCP failure.
  // Local and public verification intentionally probe the same stable facade
  // tool so Recovery cannot depend on retired atomic tools that are absent from
  // the bounded default MCP surface.
  return verifyStableRuntime(
    {
      ...config,
      publicMcpUrl: undefined,
      recoveryPublicUrl: undefined,
      recoveryTunnelService: undefined,
      primaryPublicTunnelService: undefined,
      readOnlyTool: {
        name: STABLE_RECOVERY_READ_ONLY_TOOL.name,
        arguments: { ...STABLE_RECOVERY_READ_ONLY_TOOL.arguments },
      },
    },
    createRecoveryHttpTransport(config.controllerHome),
    options,
  );
}

/**
 * Release cutover must not create fresh sessions on the Connector whose quiet
 * window fences the activation.  The Runtime/Recovery surfaces are sufficient
 * to verify the frozen Stable A and Candidate B identities; probing the
 * primary Connector here would refresh its activity timestamp and make the
 * cutover gate self-starve on every automatic retry.
 */
async function verifyLocalRuntimeForReleaseCutover(config: RecoveryConfig): Promise<VerifyResult> {
  return verifyLocalRuntime({ ...config, primaryConnectorService: undefined }, { probeMcpProtocol: false });
}

async function verifyLocalRuntimeForReleaseActivation(config: RecoveryConfig): Promise<VerifyResult> {
  return verifyLocalRuntime(config, { stabilizeActiveGatewayTransport: true });
}

async function verifyRecoveryPreflight(
  config: RecoveryConfig,
  observeLocal: (config: RecoveryConfig) => Promise<VerifyResult>,
  verifyLocal: (config: RecoveryConfig) => Promise<VerifyResult>,
): Promise<VerifyResult> {
  const observed = await observeLocal(config);
  return observed.ok ? verifyLocal(config) : observed;
}

/**
 * Bounded observation owns health, not release verification. Keep this path
 * deliberately bounded to already-published Runtime authority/status plus local
 * HTTP transport checks needed for prompt targeted repair. Expensive execution
 * canaries, known-good bundle inspection, external transport probes and MCP
 * initialize/list/call stay in verifyStableRuntime/verifyLocalRuntime and run
 * only on the periodic verification deadline or an explicit strict boundary.
 */
async function observeBoundedRuntimeHealth(
  config: RecoveryConfig,
  transport: RecoveryHttpTransport,
  options: {
    /**
     * Primary Connector probing is excluded from repair surfaces that must keep
     * working while the primary transport is the broken thing.
     */
    includePrimaryConnectorLocal?: boolean;
    /**
     * Public/Connector transport probes are lightweight health evidence but
     * create Connector activity. Disable them while a ReleaseSession is waiting
     * for the cutover quiet window so watchdog observation cannot self-starve it.
     */
    includePrimaryTransport?: boolean;
  } = {},
): Promise<VerifyResult> {
  const observation = observeRuntimeStatus(config.controllerHome);
  const authority = releaseAuthority(config);
  const active = activeAuthorityRelease(config);
  const previous = previousAuthorityRelease(config);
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
    ? await probe(transport, runtimeHealthEndpoint(endpoint))
    : { ok: false, detail: 'canonical Runtime endpoint is unavailable' };
  if (options.includePrimaryTransport !== false && config.publicMcpUrl) {
    probes.external_mcp_http = await probeExternalMcp(transport, config.publicMcpUrl);
    const connectorReadinessEndpoint = config.primaryConnectorService?.localMcpUrl?.trim() || config.publicMcpUrl;
    probes.primary_connector_ready = await probePublicGatewayReadiness(transport, connectorReadinessEndpoint, {
      acceptOAuthChallenge: packageConnectorAuthMode(config.controllerHome) === 'oauth',
    });
  }
  if (options.includePrimaryTransport !== false) {
    const primaryTunnel = configuredPrimaryPublicTunnel(config);
    if (primaryTunnel?.platform === 'openai-secure-tunnel') {
      const observed = await observeOpenAiTunnelRuntime(primaryTunnel);
      probes.primary_tunnel_runtime = { ok: observed.ok, detail: observed.detail, value: observed };
    }
  }
  if (options.includePrimaryConnectorLocal !== false) {
    const primaryConnectorLocal = await probePrimaryConnectorLocal(config, transport);
    if (primaryConnectorLocal) probes.primary_connector_local = primaryConnectorLocal;
  }
  if (config.gateway)
    probes.recovery_gateway = await probe(transport, `http://${config.gateway.host}:${config.gateway.port}/health`);
  const watchdogHealth = observeRecoveryWatchdogHealth(config.controllerHome, config.installProfile !== 'manual');
  probes.recovery_watchdog = {
    ok: watchdogHealth.ok,
    detail: watchdogHealth.detail,
    value: {
      pulseAgeMs: watchdogHealth.pulseAgeMs,
      tickAgeMs: watchdogHealth.tickAgeMs,
      currentReleaseRevision: watchdogHealth.currentReleaseRevision,
      watchdogReleaseRevision: watchdogHealth.runtimeIdentity?.releaseRevision,
      watchdogPid: watchdogHealth.runtimeIdentity?.pid,
    },
  };
  // The dedicated Recovery transport is the only channel that can repair a
  // broken primary transport. It must be observed on every liveness tick, or a
  // dead Recovery tunnel stays invisible while the watchdog keeps reporting a
  // healthy system and never reaches the bounded tunnel-repair path.
  const recoveryTransport = await probeOpenAiRecoveryTunnel(config);
  if (recoveryTransport) probes.recovery_tunnel_runtime = recoveryTransport;
  const recoveryPublicUrl = configuredRecoveryPublicUrl(config);
  if (recoveryPublicUrl && configuredRecoveryTunnel(config)?.platform !== 'openai-secure-tunnel') {
    try {
      const recoveryHealthUrl = recoveryExternalHealthEndpoint(config)!;
      probes.recovery_external_http = await probe(transport, recoveryHealthUrl);
    } catch (error) {
      probes.recovery_external_http = {
        ok: false,
        detail: error instanceof Error ? error.message.slice(0, 180) : 'invalid Recovery public health URL',
      };
    }
  }
  const localChecks = Object.entries(probes)
    .filter(([name]) => !name.startsWith('recovery_'))
    .every(([, entry]) => entry.ok);
  return {
    ok: Boolean(runtimeHealthy && coherent && localChecks),
    at: new Date().toISOString(),
    runtime: {
      ok: runtimeHealthy,
      running: observation.running,
      ready: observation.ready,
      stale: observation.stale,
      reasonCodes: [...observation.reasonCodes],
    },
    releases: {
      active,
      previous,
      // This tier reports durable attestation identity only. Physical bundle
      // integrity is deliberately reserved for strict verification boundaries.
      knownGood: matchingKnownGoodAttestation(config, active),
      coherent,
    },
    probes,
  };
}

async function observeWatchdogHealthTier(
  config: RecoveryConfig,
  transport = createRecoveryHttpTransport(config.controllerHome),
): Promise<VerifyResult> {
  // The primary Connector quiet window is a cutover fence. Once the same
  // ReleaseSession is eligible for cutover, Recovery's five-second health
  // probe must stop opening Connector MCP sessions or it will continuously
  // refresh the very activity timestamp that the fence is waiting to drain.
  // An incomplete inventory fails closed by retaining the normal probe.
  const inventory = listCompleteReleaseSessions(config.controllerHome);
  const cutoverQuietWindowRequired =
    inventory.invalidSessionFiles.length === 0 &&
    inventory.sessions.some(
      (session) =>
        session.phase === 'cutover_eligible' ||
        session.phase === 'cutover_attempting' ||
        session.phase === 'cutover_committed',
    );
  const primaryTransportAttributionRequired = Boolean(
    config.primaryConnectorService || configuredPrimaryPublicTunnel(config),
  );
  return observeBoundedRuntimeHealth(config, transport, {
    includePrimaryConnectorLocal: !cutoverQuietWindowRequired,
    // A plain public URL is strict-verification evidence, not a five-second
    // liveness dependency. Probe primary transport on the cheap tier only when
    // Recovery has a managed Connector/tunnel whose failure attribution can
    // drive a bounded repair decision.
    includePrimaryTransport: !cutoverQuietWindowRequired && primaryTransportAttributionRequired,
  });
}

export async function diagnose(config: RecoveryConfig): Promise<Record<string, unknown>> {
  const verified = await verifyStableRuntime(config);
  return {
    verified,
    knownGood: inspectKnownGoodRecoverability(config),
    quarantine: json(quarantinePath(config)) ?? { releases: [] },
  };
}

export async function listReleases(config: RecoveryConfig): Promise<Record<string, unknown>> {
  const observation = observeRuntimeStatus(config.controllerHome);
  const knownGoodRecoverability = inspectKnownGoodRecoverability(config);
  return {
    runtimeRunning: observation.running,
    runtimeReady: observation.ready,
    active: activeAuthorityRelease(config),
    previous: previousAuthorityRelease(config),
    knownGood: knownGoodRecoverability.available,
    knownGoodUnavailable: knownGoodRecoverability.unavailable,
    pinned: runtimePin(config)?.release,
  };
}

const AUTOMATIC_RELEASE_CUTOVER_QUIET_MS = 30_000;
const AUTOMATIC_RELEASE_CUTOVER_HEALTH_TIMEOUT_MS = 2_000;

export function recoveryExternalHealthEndpoint(config: RecoveryConfig): string | undefined {
  const recoveryPublicUrl = configuredRecoveryPublicUrl(config);
  if (!recoveryPublicUrl) return undefined;
  const recoveryHealthUrl = validateRecoveryProbeUrl(recoveryPublicUrl);
  recoveryHealthUrl.pathname = '/recovery/health';
  recoveryHealthUrl.search = '';
  recoveryHealthUrl.hash = '';
  return recoveryHealthUrl.toString();
}

export function primaryConnectorHealthEndpoint(config: RecoveryConfig): string | undefined {
  const localMcpUrl = config.primaryConnectorService?.localMcpUrl?.trim();
  if (!localMcpUrl) return undefined;
  try {
    const url = new URL(localMcpUrl);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username ||
      url.password ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase())
    ) {
      return undefined;
    }
    url.pathname = '/health';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return undefined;
  }
}

export async function probeReleaseCutoverReadiness(
  config: RecoveryConfig,
  options: { transport?: RecoveryHttpTransport; quietMs?: number; timeoutMs?: number } = {},
): Promise<AutomaticReleaseCutoverReadiness> {
  const healthUrl = primaryConnectorHealthEndpoint(config);
  if (!healthUrl) return { ready: false, detail: 'primary Connector health endpoint is not configured' };
  const quietMs = options.quietMs ?? AUTOMATIC_RELEASE_CUTOVER_QUIET_MS;
  const timeoutMs = options.timeoutMs ?? AUTOMATIC_RELEASE_CUTOVER_HEALTH_TIMEOUT_MS;
  const transport = options.transport ?? createRecoveryHttpTransport(config.controllerHome);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('RECOVERY_AUTOMATIC_RELEASE_CUTOVER_HEALTH_TIMEOUT'), timeoutMs);
  try {
    const response = await transport.request({
      url: healthUrl,
      headers: { accept: 'application/json' },
      timeoutMs,
      signal: controller.signal,
    });
    if (!response.ok) return { ready: false, detail: `primary Connector health returned HTTP ${response.status}` };
    let payload: {
      sessions?: {
        active?: unknown;
        activePosts?: unknown;
        oldestActivePostAgeMs?: unknown;
        activeStreams?: unknown;
        initializing?: unknown;
        latestActivityAgeMs?: unknown;
      };
    };
    try {
      payload = JSON.parse(response.body) as typeof payload;
    } catch {
      return { ready: false, detail: 'primary Connector health returned invalid JSON' };
    }
    const activeSessions = Number(payload.sessions?.active);
    const activePosts = Number(payload.sessions?.activePosts);
    const oldestActivePostAgeMs =
      payload.sessions?.oldestActivePostAgeMs === undefined
        ? undefined
        : Number(payload.sessions.oldestActivePostAgeMs);
    const activeStreams = Number(payload.sessions?.activeStreams);
    const initializing = Number(payload.sessions?.initializing);
    const latestActivityAgeMs = Number(payload.sessions?.latestActivityAgeMs);
    if (
      !Number.isFinite(activeSessions) ||
      !Number.isFinite(activePosts) ||
      !Number.isFinite(activeStreams) ||
      !Number.isFinite(initializing)
    ) {
      return { ready: false, detail: 'primary Connector health omitted bounded session activity counters' };
    }
    const evidence = {
      activeSessions,
      activePosts,
      ...(oldestActivePostAgeMs !== undefined && Number.isFinite(oldestActivePostAgeMs)
        ? { oldestActivePostAgeMs }
        : {}),
      ...(Number.isFinite(activeStreams) ? { activeStreams } : {}),
      initializing,
      ...(Number.isFinite(latestActivityAgeMs) ? { latestActivityAgeMs } : {}),
    };
    if (activePosts > 0 || activeStreams > 0 || initializing > 0) {
      return {
        ready: false,
        ...evidence,
        detail: `primary Connector is busy: activePosts=${activePosts}; activeStreams=${activeStreams}; initializing=${initializing}${oldestActivePostAgeMs !== undefined && Number.isFinite(oldestActivePostAgeMs) ? `; oldestActivePostAgeMs=${oldestActivePostAgeMs}` : ''}`,
      };
    }
    if (activeSessions > 0 && (!Number.isFinite(latestActivityAgeMs) || latestActivityAgeMs < quietMs)) {
      const remainingMs = Number.isFinite(latestActivityAgeMs) ? Math.max(0, quietMs - latestActivityAgeMs) : quietMs;
      return {
        ready: false,
        ...evidence,
        detail: `waiting for ${remainingMs}ms more MCP quiet time before Runtime cutover`,
      };
    }
    return {
      ready: true,
      ...evidence,
      detail:
        activeSessions === 0
          ? 'primary Connector has no live MCP sessions'
          : `primary Connector has been MCP-idle for ${latestActivityAgeMs}ms`,
    };
  } catch (error) {
    return {
      ready: false,
      detail: `primary Connector health is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stop the one canonical Runtime service and prove that every execution owner
 * boundary is gone before release authority may change. This is the shared
 * transition primitive for activation and recovery; callers must not publish
 * or roll back a release after a partial stop.
 */

/**
 * Complete the only safe restart sequence after release authority changes:
 * rebind the release-pinned launchd contract, start the sole Runtime service,
 * and require whole-Runtime verification. A started-but-unverified Runtime is
 * stopped again so callers never leave a restart loop behind.
 */

/**
 * Activate an already staged and validated immutable Runtime release without
 * depending on the primary Runtime execution plane. RuntimeReleaseAuthority
 * changes only physical active/previous identity plus the SQLite backup; when a
 * ReleaseSession owns the cutover, its transaction snapshot is the sole durable
 * semantic rollback authority through soak.
 */

/**
 * Validate one caller-selected repository/commit pair and observe the active
 * Runtime's immutable source provenance. This never creates or advances a session.
 */

/**
 * Exact durable proof that Recovery compensated one successor C→B while
 * preserving B's original B→A rollback transaction. The authority revision
 * remains monotonic; the operation id binds both session identities and the
 * current active/previous topology. This proof is valid only while that
 * compensation is still the latest authority write.
 */

/**
 * A rollback can durably switch release authority before the process gets to
 * write the ReleaseSession terminal phase. This is sufficient proof only when
 * the authority operation, Stable A, Candidate B, and fenced transaction all
 * agree; a merely similar active/previous pair must not terminalize a session.
 */

async function verifyRecoveryTunnelRepairSurface(config: RecoveryConfig): Promise<VerifyResult> {
  // Recovery tunnel repair is a bootstrap control-plane operation. It must not
  // depend on the primary public MCP/Connector transport that Recovery exists
  // to repair around, and it must stay bounded: the repair runs inside the same
  // process that serves the Recovery gateway, so strict whole-Runtime or
  // known-good bundle verification here starves that gateway, delays the tunnel's
  // own OAuth discovery, and turns a repair into a multi-minute Recovery outage.
  // Observe canonical Runtime authority/status plus the local Recovery gateway
  // and the dedicated Recovery transport only.
  return observeBoundedRuntimeHealth(config, createRecoveryHttpTransport(config.controllerHome), {
    includePrimaryConnectorLocal: false,
  });
}

export async function repairPublicTunnel(
  config: RecoveryConfig,
  dependencies: PublicTunnelRepairDependencies = {},
): Promise<PublicTunnelRepairResult> {
  return executePublicTunnelRepair(config, dependencies, {
    withLock,
    recoveryBusyDetail,
    verifySurface: verifyRecoveryTunnelRepairSurface,
  });
}

export async function restartRecoveryGateway(
  config: RecoveryConfig,
  dependencies: RecoveryGatewayRestartDependencies = {},
): Promise<RecoveryGatewayRestartResult> {
  return executeRecoveryGatewayRestart(config, dependencies, {
    withLock,
    recoveryBusyDetail,
  });
}

function pidAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function gatewayToken(config: RecoveryConfig): string | undefined {
  const file = config.gateway?.bearerTokenFile;
  const parsed = file ? json<{ token?: unknown; expiresAt?: unknown }>(file) : undefined;
  if (typeof parsed?.expiresAt === 'string' && Date.parse(parsed.expiresAt) <= Date.now()) return undefined;
  return typeof parsed?.token === 'string' && parsed.token.length >= 32 ? parsed.token : undefined;
}

export function initializeStandaloneRecovery(
  controllerHome: string,
  port = 8787,
  extensions: Partial<
    Pick<
      RecoveryConfig,
      | 'installProfile'
      | 'publicMcpUrl'
      | 'recoveryPublicUrl'
      | 'recoveryTunnelService'
      | 'primaryPublicTunnelService'
      | 'primaryRuntimeService'
      | 'primaryRuntimeSourceRoot'
      | 'primaryRuntimeSourceRepositoryId'
      | 'primaryConnectorService'
      | 'readOnlyTool'
    >
  > = {},
): RecoveryConfig {
  const root = resolve(controllerHome);
  const tokenPath = join(root, 'recovery', 'config', 'gateway-token.json');
  if (!existsSync(tokenPath)) {
    mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      tokenPath,
      `${JSON.stringify({ token: randomBytes(32).toString('base64url'), createdAt: new Date().toISOString() })}\n`,
      { mode: 0o600 },
    );
    try {
      chmodSync(tokenPath, 0o600);
    } catch {
      /* best effort */
    }
  }
  return createRecoveryConfig(root, {
    gateway: { host: '127.0.0.1', port, bearerTokenFile: tokenPath },
    ...extensions,
  });
}

export function secureEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * A failed remote Tunnel lookup is not proof that its local Connector is broken.
 * Preserve the existing degraded transport diagnosis, but do not restart the
 * healthy Connector when the Tunnel process, identity and binding are verified.
 */
export function managedPrimaryTransportNeedsConnectorRepair(
  transportFailed: boolean,
  tunnelProbe: VerifyResult['probes'][string] | undefined,
): boolean {
  return transportFailed && !isUpstreamOpenAiControlPlaneIncident(openAiTunnelObservationFromProbe(tunnelProbe));
}

function buildReleaseSessionCoreDeps(): ReleaseSessionCoreDeps {
  return {
    releaseAuthority,
    activeAuthorityRelease,
    knownGood,
    matchingKnownGood,
    sameReleaseEvidenceIdentity,
    liveRuntimeOwnsRelease,
    recoveryBusyDetail,
    withLock,
    verifyStableRuntime,
    reconcileKnownGoodRecoveryRetention,
    estimateReleaseSessionCandidateBytes,
    attestVerifiedKnownGood,
    verifyLocalRuntime,
    verifyLocalRuntimeForReleaseCutover,
    verifyLocalRuntimeForReleaseActivation,
    probeReleaseCutoverReadiness,
    repairPrimaryConnectorBinding,
    stopPrimaryRuntimeForReleaseTransition,
    observePrimaryRuntimeActivationReadiness,
    verifyPrimaryRuntimeAfterStart,
    rebindStartAndVerifyPrimaryRuntime,
    restartPrimaryRuntime,
    activateRuntimeReleaseInternal,
    resolveRuntimeReleaseSourceSelection,
    configuredRuntimeReleaseSourceState,
    allocateCandidateLoopbackPort,
    stableReleaseSessionIdentity: (cfg) => stableReleaseSessionIdentity(cfg, releaseAuthority),
    sameStableReleaseSessionIdentity,
    assertStableReleaseSessionIdentityCurrent: (cfg, expected) =>
      assertStableReleaseSessionIdentityCurrent(cfg, expected, releaseAuthority),
    candidateControllerHomeForSession,
    cancelReleaseSessionUnderLock: (config, initialSession, reason) =>
      cancelReleaseSessionUnderLockImpl(buildReleaseSessionCoreDeps(), config, initialSession, reason),
    cutoverConfiguredRuntimeReleaseSession,
    rollbackConfiguredRuntimeReleaseSession,
  };
}

function buildWatchdogTickCoreDeps(): WatchdogTickCoreDeps {
  return {
    activeAuthorityRelease,
    liveRecoveryMutationLock,
    managedPrimaryTransportNeedsConnectorRepair,
    matchingKnownGood,
    observeWatchdogHealthTier,
    persistOpenAiTransportIncidentEvidence,
    recoverPrimaryRuntime,
    recoveryLockOwnerAttributable,
    repairPublicTunnel,
    restartPrimaryConnector,
    restartPrimaryRuntime,
    restartRecoveryGateway,
  };
}

export async function prepareConfiguredRuntimeReleaseSession(
  config: RecoveryConfig,
  dependencies: Pick<ConfiguredRuntimeActivationDependencies, 'stage' | 'materializeCandidateLane'> = {},
  requestId?: string,
  sourceRepositoryId?: string,
  expectedSourceRevision?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  return prepareConfiguredRuntimeReleaseSessionImpl(
    buildReleaseSessionCoreDeps(),
    config,
    dependencies,
    requestId,
    sourceRepositoryId,
    expectedSourceRevision,
  );
}

export async function verifyBootedReleaseSessionCandidateCanaries(
  config: RecoveryConfig,
  sessionId: string,
  requestId: string | undefined,
  dependencies: ReleaseSessionCandidateVerificationDependencies,
): Promise<ConfiguredRuntimeActivationResult> {
  return verifyBootedReleaseSessionCandidateCanariesImpl(
    buildReleaseSessionCoreDeps(),
    config,
    sessionId,
    requestId,
    dependencies,
  );
}

export async function bootAndVerifyConfiguredRuntimeReleaseSessionCandidate(
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
  dependencies: ReleaseSessionCandidateVerificationDependencies = {},
): Promise<ConfiguredRuntimeActivationResult> {
  return bootAndVerifyConfiguredRuntimeReleaseSessionCandidateImpl(
    buildReleaseSessionCoreDeps(),
    config,
    sessionId,
    requestId,
    dependencies,
  );
}

export async function cutoverConfiguredRuntimeReleaseSession(
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  return cutoverConfiguredRuntimeReleaseSessionImpl(buildReleaseSessionCoreDeps(), config, sessionId, requestId);
}

export async function cancelConfiguredRuntimeReleaseSession(
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  return cancelConfiguredRuntimeReleaseSessionImpl(buildReleaseSessionCoreDeps(), config, sessionId, requestId);
}

export async function rollbackConfiguredRuntimeReleaseSession(
  config: RecoveryConfig,
  sessionId: string,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  return rollbackConfiguredRuntimeReleaseSessionImpl(
    buildReleaseSessionCoreDeps(),
    config,
    sessionId,
    dependencies,
    requestId,
  );
}

export async function promoteConfiguredRuntimeReleaseSessionKnownGood(
  config: RecoveryConfig,
  sessionId: string,
  dependencies: RuntimeReleaseKnownGoodDependencies = {},
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  return promoteConfiguredRuntimeReleaseSessionKnownGoodImpl(
    buildReleaseSessionCoreDeps(),
    config,
    sessionId,
    dependencies,
    requestId,
  );
}

export async function watchdogTick(
  config: RecoveryConfig,
  prior: WatchdogState,
): Promise<{
  state: WatchdogState;
  decision: WatchdogDecision;
  verify: VerifyResult;
  rollback?: RollbackResult;
  publicTunnelRepair?: PublicTunnelRepairResult;
  recoveryGatewayRestart?: RecoveryGatewayRestartResult;
  primaryConnectorRestart?: PrimaryConnectorRestartResult;
  primaryRuntimeRestart?: PrimaryRuntimeRestartResult;
  primaryRuntimeRecovery?: PrimaryRuntimeRecoveryResult;
}> {
  return watchdogTickImpl(buildWatchdogTickCoreDeps(), config, prior);
}

function buildPrimaryRuntimeRecoveryCoreDeps(): PrimaryRuntimeRecoveryCoreDeps {
  return {
    reconnectMain,
    recoveryBusyDetail,
    releaseAuthority,
    releaseEvidence,
    rollbackConfiguredRuntimeReleaseSession,
    rollbackPreviousLocked,
    verifyLocalRuntime,
    verifyRecoveryPreflight,
    withLock,
  };
}

function buildReleaseActivationCoreDeps(): ReleaseActivationCoreDeps {
  return {
    liveRecoveryMutationLock,
    observePrimaryRuntimeActivationReadiness,
    rebindStartAndVerifyPrimaryRuntime,
    recoveryBusyDetail,
    releaseAuthority,
    releaseEvidenceForPin,
    repairPrimaryConnectorBinding,
    runtimePin,
    stopPrimaryRuntimeForReleaseTransition,
    verifyLocalRuntime,
    verifyStableRuntime,
    withLock,
  };
}

async function stopPrimaryRuntimeForReleaseTransition(
  input: Parameters<typeof stopPrimaryRuntimeForReleaseTransitionImpl>[1],
): Promise<PrimaryRuntimeStoppedTransition> {
  return stopPrimaryRuntimeForReleaseTransitionImpl(buildPrimaryRuntimeRecoveryCoreDeps(), input);
}

async function observePrimaryRuntimeActivationReadiness(config: RecoveryConfig): Promise<VerifyResult> {
  return observePrimaryRuntimeActivationReadinessImpl(buildPrimaryRuntimeRecoveryCoreDeps(), config);
}

async function verifyPrimaryRuntimeAfterStart(
  input: Parameters<typeof verifyPrimaryRuntimeAfterStartImpl>[1],
): Promise<VerifyResult> {
  return verifyPrimaryRuntimeAfterStartImpl(buildPrimaryRuntimeRecoveryCoreDeps(), input);
}

async function rebindStartAndVerifyPrimaryRuntime(
  input: Parameters<typeof rebindStartAndVerifyPrimaryRuntimeImpl>[1],
): Promise<PrimaryRuntimeRebindStartResult> {
  return rebindStartAndVerifyPrimaryRuntimeImpl(buildPrimaryRuntimeRecoveryCoreDeps(), input);
}

export async function restartPrimaryConnector(
  config: RecoveryConfig,
  dependencies: PrimaryConnectorRecoveryDependencies = {},
): Promise<PrimaryConnectorRestartResult> {
  return restartPrimaryConnectorImpl(buildPrimaryRuntimeRecoveryCoreDeps(), config, dependencies);
}

export async function restartPrimaryRuntime(
  config: RecoveryConfig,
  dependencies?: PrimaryRuntimeRecoveryDependencies,
): Promise<PrimaryRuntimeRestartResult> {
  return restartPrimaryRuntimeImpl(buildPrimaryRuntimeRecoveryCoreDeps(), config, dependencies);
}

export async function recoverPrimaryRuntime(
  config: RecoveryConfig,
  reason?: string,
  dependencies?: PrimaryRuntimeRecoveryDependencies,
): Promise<PrimaryRuntimeRecoveryResult> {
  return recoverPrimaryRuntimeImpl(buildPrimaryRuntimeRecoveryCoreDeps(), config, reason, dependencies);
}

async function activateRuntimeReleaseInternal(
  config: RecoveryConfig,
  candidateManifestPath: string,
  dependencies?: PrimaryRuntimeRecoveryDependencies,
  guard?: RuntimeReleaseActivationGuard,
  heldRecoveryLock?: RecoveryLock,
): Promise<RuntimeReleaseActivationResult> {
  return activateRuntimeReleaseInternalImpl(
    buildReleaseActivationCoreDeps(),
    config,
    candidateManifestPath,
    dependencies,
    guard,
    heldRecoveryLock,
  );
}

export async function activateRuntimeRelease(
  config: RecoveryConfig,
  candidateManifestPath: string,
  dependencies?: PrimaryRuntimeRecoveryDependencies,
  guard?: RuntimeReleaseActivationGuard,
): Promise<RuntimeReleaseActivationResult> {
  return activateRuntimeReleaseImpl(
    buildReleaseActivationCoreDeps(),
    config,
    candidateManifestPath,
    dependencies,
    guard,
  );
}

export async function activatePinnedRuntimeRelease(
  config: RecoveryConfig,
  dependencies?: PrimaryRuntimeRecoveryDependencies,
  guard?: RuntimeReleaseActivationGuard,
): Promise<RuntimeReleaseActivationResult> {
  return activatePinnedRuntimeReleaseImpl(buildReleaseActivationCoreDeps(), config, dependencies, guard);
}

export function configuredRuntimeReleaseSourceState(
  config: RecoveryConfig,
  sourceRepositoryId?: string,
  expectedSourceRevision?: string,
): ConfiguredRuntimeReleaseSourceState {
  return configuredRuntimeReleaseSourceStateImpl(
    buildReleaseActivationCoreDeps(),
    config,
    sourceRepositoryId,
    expectedSourceRevision,
  );
}

export function stageConfiguredRuntimeRelease(
  config: RecoveryConfig,
  sourceRepositoryId: string,
  expectedSourceRevision: string,
  dependencies: Pick<ConfiguredRuntimeActivationDependencies, 'stage'> = {},
  requestId?: string,
): ConfiguredRuntimeStageResult {
  return stageConfiguredRuntimeReleaseImpl(
    buildReleaseActivationCoreDeps(),
    config,
    sourceRepositoryId,
    expectedSourceRevision,
    dependencies,
    requestId,
  );
}
