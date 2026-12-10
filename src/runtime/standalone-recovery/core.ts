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
  openAiSecureTunnelConnectArgs,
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
import { RECOVERY_DAEMON_LABEL } from './service-labels';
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
  publicTunnelRepairStatePath,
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

interface ReleaseSessionStorageEstimate {
  requiredBytes: number;
  reserveBytes: number;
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
      const recoveryHealthUrl = new URL(recoveryPublicUrl);
      recoveryHealthUrl.pathname = '/recovery/health';
      recoveryHealthUrl.search = '';
      recoveryHealthUrl.hash = '';
      probes.recovery_external_http = await probe(transport, recoveryHealthUrl.toString());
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

function isExternalTunnelFailure(
  config: RecoveryConfig,
  verified: VerifyResult,
  localVerify: VerifyResult,
  allowOpenAiControlPlaneReconnect = false,
): boolean {
  const configured = configuredRecoveryTunnel(config);
  const localRecoveryGatewayHealthy = localVerify.probes.recovery_gateway?.ok ?? true;
  if (!configured || !localVerify.ok || !localRecoveryGatewayHealthy) return false;
  if (configured.platform === 'openai-secure-tunnel') {
    const observed = openAiTunnelObservationFromProbe(verified.probes.recovery_tunnel_runtime);
    // Locally healthy + degraded polling is ambiguous: it may be a genuine
    // upstream outage, or a long-lived tunnel-client process pinned to a stale
    // proxy environment. Reconnect only after a fresh direct/current-proxy
    // OpenAI egress probe proves this host has a viable route now.
    if (isUpstreamOpenAiControlPlaneIncident(observed) && !allowOpenAiControlPlaneReconnect) return false;
    return verified.probes.recovery_tunnel_runtime?.ok !== true;
  }
  const external = verified.probes.recovery_external_http ?? verified.probes.external_mcp_http;
  return Boolean(configuredRecoveryPublicUrl(config) && external?.ok !== true);
}

export const WATCHDOG_RUNTIME_STARTUP_GRACE_MS = 60_000;
export const WATCHDOG_RUNTIME_RESTART_BUDGET_STABLE_MS = 5 * 60_000;

export function watchdogRuntimeStartupGraceMs(config: Pick<RecoveryConfig, 'primaryRuntimeService'>): number {
  const configuredVerifyTimeout = config.primaryRuntimeService?.postRestartVerifyTimeoutMs;
  return Math.max(
    WATCHDOG_RUNTIME_STARTUP_GRACE_MS,
    Number.isFinite(configuredVerifyTimeout) ? Math.max(0, configuredVerifyTimeout ?? 0) : 0,
  );
}

export function runtimeWithinWatchdogStartupGrace(
  input: { running: boolean; stale: boolean; snapshot?: { startedAt?: string } },
  nowMs = Date.now(),
  graceMs = WATCHDOG_RUNTIME_STARTUP_GRACE_MS,
): boolean {
  const startedAtMs = input.snapshot?.startedAt ? Date.parse(input.snapshot.startedAt) : Number.NaN;
  return Boolean(
    input.running &&
      !input.stale &&
      Number.isFinite(startedAtMs) &&
      nowMs >= startedAtMs &&
      nowMs - startedAtMs < Math.max(0, graceMs),
  );
}

export function runtimeRestartBudgetIdentity(
  release: Pick<ReleaseEvidence, 'revision' | 'artifactIdentity' | 'manifestSha256'> | undefined,
): string | undefined {
  if (!release?.revision || !release.artifactIdentity || !release.manifestSha256) return undefined;
  return `${release.revision}:${release.artifactIdentity}:${release.manifestSha256}`;
}

/**
 * Bind primary Runtime restart accounting to the exact immutable Runtime release.
 * A missing identity is a legacy-state migration: retain its counters and bind
 * them to the currently observed release so a watchdog upgrade cannot mint a
 * fresh restart budget for an already failing Runtime.
 */
export function scopeWatchdogStateToRuntimeRelease(
  state: WatchdogState,
  release: Pick<ReleaseEvidence, 'revision' | 'artifactIdentity' | 'manifestSha256'> | undefined,
): WatchdogState {
  const identity = runtimeRestartBudgetIdentity(release);
  if (!identity || state.runtimeRestartBudgetIdentity === identity) return state;
  if (!state.runtimeRestartBudgetIdentity) return { ...state, runtimeRestartBudgetIdentity: identity };
  return {
    ...state,
    failures: 0,
    firstFailureAt: undefined,
    rollbackUsed: false,
    runtimeRestartAttempts: 0,
    runtimeRestartFailures: 0,
    runtimeRestartLastAttemptAt: undefined,
    runtimeHealthySince: undefined,
    runtimeRestartBudgetExhaustedAt: undefined,
    runtimeRecoveryFailures: 0,
    runtimeRecoveryLastAttemptAt: undefined,
    runtimeRestartBudgetIdentity: identity,
  };
}

export function recordWatchdogRuntimeHealthy(
  state: WatchdogState,
  nowMs: number,
  stableDurationMs = WATCHDOG_RUNTIME_RESTART_BUDGET_STABLE_MS,
): WatchdogState {
  const runtimeHealthySince = state.runtimeHealthySince ?? nowMs;
  if (nowMs - runtimeHealthySince < Math.max(0, stableDurationMs)) {
    return { ...state, runtimeHealthySince };
  }
  return {
    ...state,
    runtimeHealthySince,
    runtimeRestartAttempts: 0,
    runtimeRestartFailures: 0,
    runtimeRestartLastAttemptAt: undefined,
    runtimeRestartBudgetExhaustedAt: undefined,
  };
}

export function watchdogRuntimeRestartBudgetStableMs(config: Pick<RecoveryConfig, 'primaryRuntimeService'>): number {
  const configured = config.primaryRuntimeService?.restartBudgetStableDurationMs;
  return Number.isFinite(configured) ? Math.max(0, configured ?? 0) : WATCHDOG_RUNTIME_RESTART_BUDGET_STABLE_MS;
}

export function decideWatchdog(input: {
  failures: number;
  firstFailureAt?: number;
  evidenceClasses: string[];
  activeKnownGood: boolean;
  previousKnownGood: boolean;
  rollbackUsed: boolean;
  recoveryGatewayFailed?: boolean;
  recoveryGatewayRestartUsed?: boolean;
  primaryConnectorConfigured?: boolean;
  primaryConnectorFailed?: boolean;
  primaryConnectorFailures?: number;
  primaryConnectorFirstFailureAt?: number;
  primaryConnectorRestartAttempts?: number;
  primaryConnectorMaximumRestartAttempts?: number;
  primaryConnectorRestartLastAttemptAt?: number;
  primaryConnectorRestartCooldownMs?: number;
  primaryConnectorMinimumFailures?: number;
  primaryConnectorMinimumFailureDurationMs?: number;
  primaryRuntimeFailed?: boolean;
  runtimeRestartAttempts?: number;
  runtimeMaximumRestartAttempts?: number;
  runtimeRestartLastAttemptAt?: number;
  runtimeRestartCooldownMs?: number;
  runtimeMinimumFailures?: number;
  runtimeMinimumFailureDurationMs?: number;
  runtimeRecoveryLastAttemptAt?: number;
  runtimeRecoveryCooldownMs?: number;
  publicTunnelConfigured?: boolean;
  publicTunnelFailed?: boolean;
  publicTunnelFailures?: number;
  publicTunnelFirstFailureAt?: number;
  publicTunnelRepairFailures?: number;
  publicTunnelMinimumFailures?: number;
  publicTunnelMinimumFailureDurationMs?: number;
  nowMs?: number;
}): WatchdogDecision {
  const now = input.nowMs ?? Date.now();
  if (input.publicTunnelConfigured && input.publicTunnelFailed) {
    const failures = input.publicTunnelFailures ?? 0;
    const minimumFailures = input.publicTunnelMinimumFailures ?? 2;
    const minimumDuration = input.publicTunnelMinimumFailureDurationMs ?? 5_000;
    const sustained =
      input.publicTunnelFirstFailureAt !== undefined && now - input.publicTunnelFirstFailureAt >= minimumDuration;
    if (failures >= minimumFailures && sustained)
      return {
        action: 'repair_public_tunnel',
        reason:
          'local runtime and Recovery Gateway are healthy while the dedicated Recovery public endpoint is unavailable',
      };
    return { action: 'degraded', reason: 'Recovery tunnel failure has not yet met the bounded repair threshold' };
  }
  if (input.primaryConnectorConfigured && input.primaryConnectorFailed) {
    const failures = input.primaryConnectorFailures ?? 0;
    const minimumFailures = Math.max(1, input.primaryConnectorMinimumFailures ?? 2);
    const minimumDurationMs = Math.max(0, input.primaryConnectorMinimumFailureDurationMs ?? 5_000);
    const sustained =
      input.primaryConnectorFirstFailureAt !== undefined &&
      now - input.primaryConnectorFirstFailureAt >= minimumDurationMs;
    const attempts = input.primaryConnectorRestartAttempts ?? 0;
    const maximumAttempts = Math.max(1, input.primaryConnectorMaximumRestartAttempts ?? 3);
    const cooldownMs = Math.max(0, input.primaryConnectorRestartCooldownMs ?? 30_000);
    const cooldownElapsed =
      input.primaryConnectorRestartLastAttemptAt === undefined ||
      now - input.primaryConnectorRestartLastAttemptAt >= cooldownMs;
    if (failures >= minimumFailures && sustained && attempts < maximumAttempts && cooldownElapsed) {
      return {
        action: 'restart_primary_connector',
        reason: `local Runtime is healthy but the primary Connector endpoint is unavailable; restart attempt ${attempts + 1}/${maximumAttempts}`,
      };
    }
    return {
      action: 'degraded',
      reason:
        attempts >= maximumAttempts
          ? `primary Connector restart budget exhausted (${attempts}/${maximumAttempts}); keeping the local Runtime available for independent Recovery`
          : 'primary Connector failure has not yet met its bounded restart threshold or cooldown',
    };
  }
  if (input.failures === 0) return { action: 'healthy', reason: 'all recovery probes healthy' };
  const recoveryRestartSustained = input.firstFailureAt !== undefined && now - input.firstFailureAt >= 5_000;
  if (
    input.failures >= 2 &&
    recoveryRestartSustained &&
    input.recoveryGatewayFailed &&
    !input.recoveryGatewayRestartUsed
  ) {
    return {
      action: 'restart_recovery_gateway',
      reason: 'the independent Recovery Gateway health endpoint failed after a sustained bounded failure window',
    };
  }

  const restartAttempts = input.runtimeRestartAttempts ?? 0;
  const maximumRestartAttempts = Math.max(1, input.runtimeMaximumRestartAttempts ?? 3);
  const restartMinimumFailures = Math.max(1, input.runtimeMinimumFailures ?? 2);
  const restartMinimumDurationMs = Math.max(0, input.runtimeMinimumFailureDurationMs ?? 5_000);
  const restartSustained = input.firstFailureAt !== undefined && now - input.firstFailureAt >= restartMinimumDurationMs;
  const restartCooldownMs = Math.max(0, input.runtimeRestartCooldownMs ?? 10_000);
  const restartCooldownElapsed =
    input.runtimeRestartLastAttemptAt === undefined || now - input.runtimeRestartLastAttemptAt >= restartCooldownMs;
  if (
    input.primaryRuntimeFailed &&
    input.failures >= restartMinimumFailures &&
    restartSustained &&
    restartAttempts < maximumRestartAttempts &&
    restartCooldownElapsed
  ) {
    return {
      action: 'restart_primary_runtime',
      reason: `canonical Runtime failed sustained verification; attempt bounded whole-Runtime restart ${restartAttempts + 1}/${maximumRestartAttempts}`,
    };
  }

  const rollbackSustained = input.firstFailureAt !== undefined && now - input.firstFailureAt >= 30_000;
  const recoveryCooldownMs = Math.max(0, input.runtimeRecoveryCooldownMs ?? 60_000);
  const recoveryCooldownElapsed =
    input.runtimeRecoveryLastAttemptAt === undefined || now - input.runtimeRecoveryLastAttemptAt >= recoveryCooldownMs;
  const independentEvidence = new Set(input.evidenceClasses).size >= 2;
  if (
    input.primaryRuntimeFailed &&
    restartAttempts >= maximumRestartAttempts &&
    input.failures >= 6 &&
    rollbackSustained &&
    independentEvidence &&
    !input.activeKnownGood &&
    input.previousKnownGood &&
    !input.rollbackUsed &&
    recoveryCooldownElapsed
  ) {
    return {
      action: 'rollback',
      reason:
        'bounded primary Runtime restarts were exhausted and sustained multi-signal evidence permits previous whole-release recovery',
    };
  }
  if (
    input.primaryRuntimeFailed &&
    restartAttempts >= maximumRestartAttempts &&
    input.failures >= restartMinimumFailures &&
    restartSustained &&
    recoveryCooldownElapsed
  ) {
    return {
      action: 'recovery_exhausted',
      reason: `automatic restart budget exhausted for the active Runtime release (${restartAttempts}/${maximumRestartAttempts}); holding for rollback eligibility or operator handoff`,
    };
  }
  return {
    action: 'degraded',
    reason: 'restart or rollback threshold, duration, cooldown, or independent-evidence quorum not met',
  };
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

interface LaunchdService {
  uid: number;
  domain: string;
  target: string;
  label: string;
  plistPath: string;
}

export interface PublicTunnelRepairDependencies {
  platform?: NodeJS.Platform;
  currentUid?: () => Promise<number | undefined>;
  runCommand?: CommandRunner;
  verify?: (config: RecoveryConfig) => Promise<VerifyResult>;
  verifyLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
  probeOpenAiReachability?: (config: RecoveryConfig) => ReturnType<typeof probeOpenAiApiReachability>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

async function currentUid(): Promise<number | undefined> {
  if (typeof process.getuid === 'function') return process.getuid();
  const result = await command('id', ['-u'], 2_000);
  const value = Number(result.stdout.trim());
  return result.ok && Number.isInteger(value) ? value : undefined;
}

interface LaunchdPrintState {
  status: 'running' | 'stopped' | 'transitioning' | 'absent' | 'loaded_unknown' | 'unknown';
  stateText?: string;
  pid?: number;
}

function parseLaunchdPrintState(printed: CommandResult): LaunchdPrintState {
  if (!printed.ok) {
    return launchdServiceIsAbsent(printed) ? { status: 'absent' } : { status: 'unknown' };
  }
  const pidMatch = printed.stdout.match(/\bpid\s*=\s*(\d+)/i);
  const pid = pidMatch ? Number(pidMatch[1]) : undefined;
  const stateMatch = printed.stdout.match(/\bstate\s*=\s*([^\n\r]+)/i);
  const stateText = stateMatch?.[1]?.trim().toLowerCase();
  if (stateText) {
    if (stateText === 'running') return { status: 'running', stateText, pid };
    if (stateText === 'not running' || stateText === 'stopped' || stateText === 'exited') {
      return { status: 'stopped', stateText, pid };
    }
    if (/shutting down|terminating|draining|spawn scheduled|starting/.test(stateText)) {
      return { status: 'transitioning', stateText, pid };
    }
  }
  if (pid && Number.isInteger(pid)) return { status: 'running', pid };
  return { status: 'loaded_unknown' };
}

async function reconcileLaunchdAfterKickstart(input: {
  service: LaunchdService;
  runCommand: CommandRunner;
  previousPid?: number;
  timedOut: boolean;
  alreadyInProgress: boolean;
  kickstartTimeoutMs: number;
  reconcileTimeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
}): Promise<{ ok: boolean; detail: string; repairRegistration?: boolean }> {
  const { service, runCommand, previousPid, timedOut, alreadyInProgress } = input;
  const deadline = input.now() + input.reconcileTimeoutMs;
  let lastPrint = parseLaunchdPrintState(await runCommand('launchctl', ['print', service.target], 5_000));

  while (true) {
    if (lastPrint.status === 'absent') {
      return { ok: false, detail: `launchd service ${service.target} is not loaded`, repairRegistration: true };
    }
    if (lastPrint.status === 'loaded_unknown' && alreadyInProgress && !timedOut) {
      return { ok: true, detail: service.target };
    }
    if (lastPrint.status === 'running') {
      if (previousPid === undefined || (lastPrint.pid !== undefined && lastPrint.pid !== previousPid)) {
        return { ok: true, detail: service.target };
      }
    }
    if (lastPrint.status === 'stopped') {
      const restarted = await runCommand('launchctl', ['kickstart', service.target], input.kickstartTimeoutMs);
      const restartDetail = `${restarted.stderr}\n${restarted.stdout}`.trim();
      if (restarted.ok) return { ok: true, detail: service.target };
      const after = parseLaunchdPrintState(await runCommand('launchctl', ['print', service.target], 5_000));
      if (after.status === 'running' && (previousPid === undefined || after.pid !== previousPid)) {
        return { ok: true, detail: service.target };
      }
      return {
        ok: false,
        detail:
          `launchd kickstart ${timedOut ? 'timed out' : 'returned in-progress'} while ${service.target} drained to stopped; follow-up kickstart failed: ` +
          (restartDetail || String(restarted.status ?? 'timeout')),
      };
    }
    if (input.now() >= deadline) {
      const stateLabel = lastPrint.stateText ?? lastPrint.status;
      return {
        ok: false,
        detail: `launchd kickstart ${timedOut ? `timed out after ${input.kickstartTimeoutMs}ms` : 'remained in progress'} while ${service.target} was ${stateLabel}`,
      };
    }
    await input.wait(500);
    lastPrint = parseLaunchdPrintState(await runCommand('launchctl', ['print', service.target], 5_000));
  }
}

export interface LaunchdStartOptions {
  kickstartTimeoutMs?: number;
  reconcileTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

async function ensureLaunchdServiceStarted(
  service: LaunchdService,
  runCommand: CommandRunner = command,
  options: LaunchdStartOptions = {},
): Promise<{ ok: boolean; detail: string }> {
  const proveRegistered = async (): Promise<CommandResult> => runCommand('launchctl', ['print', service.target], 5_000);

  const registerExactService = async (
    context: 'initial' | 'kickstart-repair',
  ): Promise<{ ok: boolean; detail: string }> => {
    if (!existsSync(service.plistPath)) return { ok: false, detail: `launchd plist is missing: ${service.plistPath}` };
    const bootstrapped = await runCommand('launchctl', ['bootstrap', service.domain, service.plistPath], 15_000);
    const bootstrapDetail = `${bootstrapped.stderr}\n${bootstrapped.stdout}`;
    const toleratedBootstrapFailure =
      !bootstrapped.ok && /already|in progress|Input\/output error/i.test(bootstrapDetail);
    if (!bootstrapped.ok && !toleratedBootstrapFailure) {
      return {
        ok: false,
        detail: `launchd bootstrap failed: ${bootstrapped.stderr || bootstrapped.stdout || bootstrapped.status}`,
      };
    }

    let loaded = await proveRegistered();
    if (!loaded.ok && toleratedBootstrapFailure) {
      // macOS occasionally returns bootstrap EIO without retaining the user job.
      // The legacy load path is bounded to this exact plist, and acceptance still
      // requires launchctl print of the exact gui/<uid>/<label> target.
      const loadedLegacy = await runCommand('launchctl', ['load', service.plistPath], 15_000);
      const legacyDetail = `${loadedLegacy.stderr}\n${loadedLegacy.stdout}`;
      if (!loadedLegacy.ok && !/already|in progress|service is already loaded/i.test(legacyDetail)) {
        return {
          ok: false,
          detail:
            `launchd ${context} bootstrap did not retain service and legacy load failed: ` +
            (loadedLegacy.stderr || loadedLegacy.stdout || loadedLegacy.status),
        };
      }
      loaded = await proveRegistered();
    }
    if (!loaded.ok) {
      return {
        ok: false,
        detail: `launchd ${context} registration did not load exact service: ${loaded.stderr || loaded.stdout || loaded.status}`,
      };
    }
    await runCommand('launchctl', ['enable', service.target], 5_000);
    return { ok: true, detail: service.target };
  };

  const kickstartTimeoutMs = options.kickstartTimeoutMs ?? 45_000;
  const reconcileTimeoutMs = options.reconcileTimeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;

  const printed = await proveRegistered();
  if (!printed.ok) {
    const registered = await registerExactService('initial');
    if (!registered.ok) return registered;
  }
  const previousPid = printed.ok ? parseLaunchdPrintState(printed).pid : undefined;

  const kickstart = async (): Promise<CommandResult> =>
    runCommand('launchctl', ['kickstart', '-k', service.target], kickstartTimeoutMs);
  let started = await kickstart();
  let kickstartDetail = started.stderr + '\n' + started.stdout;
  let serviceNotFound = /could not find service|service could not be found/i.test(kickstartDetail);
  let alreadyInProgress = !serviceNotFound && (started.status === 37 || /already|in progress/i.test(kickstartDetail));

  if (!started.ok && serviceNotFound) {
    let registered = await proveRegistered();
    if (registered.ok) {
      // Preserve the established benign lookup-race semantics: a missing-service
      // kickstart is acceptable only while the exact gui/<uid>/<label> target is
      // still registered.
      return { ok: true, detail: service.target };
    }

    // A bounded restart can race with launchd dropping the just-bootstrapped
    // user job. Re-register only the exact verified plist/label, then retry
    // kickstart once. This keeps the identity fence strict while recovering
    // the observed macOS launchd registration loss.
    const repaired = await registerExactService('kickstart-repair');
    if (!repaired.ok) {
      return {
        ok: false,
        detail:
          'launchd kickstart failed: ' +
          (started.stderr || started.stdout || started.status) +
          '; exact service registration re-probe failed; bounded repair failed: ' +
          repaired.detail,
      };
    }
    registered = await proveRegistered();
    if (!registered.ok) {
      return {
        ok: false,
        detail:
          'launchd kickstart failed: ' +
          (started.stderr || started.stdout || started.status) +
          '; exact service registration re-probe failed after repair: ' +
          (registered.stderr || registered.stdout || registered.status),
      };
    }

    started = await kickstart();
    kickstartDetail = started.stderr + '\n' + started.stdout;
    serviceNotFound = /could not find service|service could not be found/i.test(kickstartDetail);
    alreadyInProgress = !serviceNotFound && (started.status === 37 || /already|in progress/i.test(kickstartDetail));
    if (!started.ok && serviceNotFound) {
      const registeredAfterRetry = await proveRegistered();
      if (registeredAfterRetry.ok) return { ok: true, detail: service.target };
      return {
        ok: false,
        detail:
          'launchd kickstart retry failed: ' +
          (started.stderr || started.stdout || started.status) +
          '; exact service registration re-probe failed: ' +
          (registeredAfterRetry.stderr || registeredAfterRetry.stdout || registeredAfterRetry.status),
      };
    }
  }

  const timedOut = !started.ok && !serviceNotFound && (started.status === null || /timed out/i.test(kickstartDetail));
  if ((!started.ok && timedOut) || alreadyInProgress) {
    const reconciled = await reconcileLaunchdAfterKickstart({
      service,
      runCommand,
      previousPid,
      timedOut,
      alreadyInProgress,
      kickstartTimeoutMs,
      reconcileTimeoutMs,
      now,
      wait,
    });
    if (reconciled.ok) return { ok: true, detail: reconciled.detail };
    return { ok: false, detail: reconciled.detail };
  }
  if (!started.ok) {
    return { ok: false, detail: 'launchd kickstart failed: ' + (started.stderr || started.stdout || started.status) };
  }
  return { ok: true, detail: service.target };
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

function configuredPrimaryRuntimeService(
  config: RecoveryConfig,
  platform: NodeJS.Platform = process.platform,
): PrimaryRuntimeServiceConfig {
  return config.primaryRuntimeService ?? defaultPrimaryRuntimeServiceConfig(platform);
}

interface PrimaryRuntimeServiceOwner {
  platform: 'launchd' | 'systemd-user';
  target: string;
  uid: number;
  launchd?: LaunchdService;
  unitName?: string;
  unitPath?: string;
}

function primaryRuntimeServiceOwner(
  config: RecoveryConfig,
  platform: NodeJS.Platform,
  uid: number | undefined,
): PrimaryRuntimeServiceOwner | undefined {
  if (uid === undefined) return undefined;
  const configured = configuredPrimaryRuntimeService(config, platform);
  const paths = forgeRuntimeServicePaths(config.controllerHome);
  if (platform === 'darwin' && configured.platform === 'launchd') {
    if (!existsSync(paths.installedPlistPath)) return undefined;
    const domain = `gui/${uid}`;
    const launchd: LaunchdService = {
      uid,
      domain,
      target: `${domain}/${paths.label}`,
      label: paths.label,
      plistPath: paths.installedPlistPath,
    };
    return { platform: 'launchd', target: launchd.target, uid, launchd };
  }
  if (platform === 'linux' && configured.platform === 'systemd-user') {
    const unitName = systemdUserUnitName(paths.label);
    const unitPath = systemdUserUnitPath(unitName);
    if (!existsSync(unitPath)) return undefined;
    return { platform: 'systemd-user', target: unitName, uid, unitName, unitPath };
  }
  return undefined;
}

async function ensurePrimaryRuntimeServiceStarted(
  owner: PrimaryRuntimeServiceOwner,
  runCommand: CommandRunner,
  mode: 'start' | 'restart' = 'start',
): Promise<{ ok: boolean; detail: string }> {
  if (owner.platform === 'launchd') return ensureLaunchdServiceStarted(owner.launchd!, runCommand);
  const action = mode === 'restart' ? 'restart' : 'start';
  const result = await runCommand('systemctl', ['--user', action, owner.unitName!], 15_000);
  return result.ok
    ? { ok: true, detail: owner.target }
    : { ok: false, detail: `systemd-user ${action} failed: ${result.stderr || result.stdout || result.status}` };
}

async function stopPrimaryRuntimeServiceOwner(
  owner: PrimaryRuntimeServiceOwner,
  runCommand: CommandRunner,
): Promise<{ ok: boolean; detail: string }> {
  if (owner.platform === 'launchd') {
    const stopped = await runCommand('launchctl', ['bootout', owner.launchd!.target], 15_000);
    const stoppedCleanly =
      stopped.ok ||
      /not found|no such process|could not find service|service is not loaded/i.test(
        `${stopped.stderr}\n${stopped.stdout}`,
      );
    return stoppedCleanly
      ? { ok: true, detail: owner.target }
      : { ok: false, detail: `primary Runtime bootout failed: ${stopped.stderr || stopped.stdout || stopped.status}` };
  }
  const stopArgs = ['--user', 'stop', owner.unitName!];
  let stopped = await runCommand('systemctl', stopArgs, 15_000);
  // A concurrent systemd transaction may cancel the stop job while the unit
  // actually reaches inactive. Trust only exact service state; if it is still
  // active, retry this idempotent stop once under Recovery's mutation lock.
  // The caller independently verifies service/PID/TCP quiescence afterward.
  if (!stopped.ok && `${stopped.stderr}\n${stopped.stdout}`.includes(`Job for ${owner.unitName!} canceled`)) {
    const observed = await runCommand(
      'systemctl',
      ['--user', 'show', '--property', 'ActiveState', '--value', owner.unitName!],
      5_000,
    );
    if (observed.ok && /^(inactive|failed)$/.test(observed.stdout.trim())) return { ok: true, detail: owner.target };
    stopped = await runCommand('systemctl', stopArgs, 15_000);
  }
  return stopped.ok
    ? { ok: true, detail: owner.target }
    : {
        ok: false,
        detail: `primary Runtime systemd-user stop failed: ${stopped.stderr || stopped.stdout || stopped.status}`,
      };
}

async function waitForPrimaryRuntimeServiceStopped(input: {
  owner: PrimaryRuntimeServiceOwner;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
}): Promise<boolean> {
  if (input.owner.platform === 'launchd') {
    return waitForLaunchdServiceUnloaded({
      service: input.owner.launchd!,
      timeoutMs: input.timeoutMs,
      now: input.now,
      wait: input.wait,
      runCommand: input.runCommand,
    });
  }
  const observe = async () => {
    const result = await input.runCommand(
      'systemctl',
      ['--user', 'show', '--property', 'ActiveState', '--value', input.owner.unitName!],
      5_000,
    );
    if (!result.ok) return false;
    return /^(inactive|failed)$/.test(result.stdout.trim());
  };
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    if (await observe()) return true;
    await input.wait(250);
  }
  return observe();
}

function primaryRuntimeServiceContractMatches(config: RecoveryConfig, owner: PrimaryRuntimeServiceOwner): boolean {
  if (owner.platform === 'launchd') {
    return inspectForgeRuntimeLaunchAgentContract({
      controllerHome: config.controllerHome,
      inspectUserLaunchAgent: true,
    }).matches;
  }
  try {
    const unit = readFileSync(owner.unitPath!, 'utf8');
    return unit === renderPackageRuntimeSystemdUserService(config.controllerHome);
  } catch {
    return false;
  }
}

export interface PrimaryConnectorRecoveryDependencies {
  /** Explicit operator recovery; watchdog calls leave a healthy Connector alone. */
  forceHealthyRestart?: boolean;
  /** Durable caller identity propagated into the Recovery mutation lock and audit trail. */
  requestId?: string;
  platform?: NodeJS.Platform;
  currentUid?: () => Promise<number | undefined>;
  runCommand?: CommandRunner;
  verifyLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
  reconnect?: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string; verify: VerifyResult }>;
  probeConnectorLocal?: (
    config: RecoveryConfig,
  ) => Promise<{ ok: boolean; detail: string; status?: number } | undefined>;
  probeConnectorOwnership?: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string }>;
  repairConnectorBinding?: (
    config: RecoveryConfig,
  ) => Promise<{ ok: boolean; attempted: boolean; noOp?: boolean; detail: string }>;
  probeOpenAiReachability?: (config: RecoveryConfig) => ReturnType<typeof probeOpenAiApiReachability>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface PrimaryConnectorServiceOwner {
  platform: 'launchd' | 'systemd-user';
  label: string;
  target: string;
  uid: number;
  launchd?: LaunchdService;
  unitName?: string;
  unitPath?: string;
}

function primaryConnectorServiceOwner(
  config: RecoveryConfig,
  platform: NodeJS.Platform,
  uid: number | undefined,
): PrimaryConnectorServiceOwner | undefined {
  const configured = config.primaryConnectorService;
  if (!configured || uid === undefined) return undefined;
  const paths = packageConnectorServicePaths(config.controllerHome);
  if (configured.platform === 'launchd') {
    if (platform !== 'darwin' || !configured.label.trim()) return undefined;
    const label = configured.label.trim();
    const plistPath = resolve(configured.plistPath ?? join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`));
    if (!existsSync(plistPath)) return undefined;
    const domain = `gui/${uid}`;
    const launchd = { uid, domain, target: `${domain}/${label}`, label, plistPath };
    return { platform: 'launchd', label, target: launchd.target, uid, launchd };
  }
  if (platform !== 'linux') return undefined;
  if (configured.label?.trim() && configured.label.trim() !== paths.label) return undefined;
  const unitName = systemdUserUnitName(paths.label);
  return {
    platform: 'systemd-user',
    label: paths.label,
    target: `systemd-user:${unitName}`,
    uid,
    unitName,
    unitPath: systemdUserUnitPath(paths.label),
  };
}

async function ensurePrimaryConnectorServiceStarted(
  owner: PrimaryConnectorServiceOwner,
  runCommand: CommandRunner,
  options: LaunchdStartOptions = {},
): Promise<{ ok: boolean; detail: string }> {
  if (owner.platform === 'launchd') return ensureLaunchdServiceStarted(owner.launchd!, runCommand, options);
  const restarted = await runCommand('systemctl', ['--user', 'restart', owner.unitName!], 15_000);
  return restarted.ok
    ? { ok: true, detail: owner.target }
    : { ok: false, detail: `systemd-user restart failed: ${restarted.stderr || restarted.stdout || restarted.status}` };
}

async function probePrimaryConnectorLocal(
  config: RecoveryConfig,
  transport = createRecoveryHttpTransport(config.controllerHome),
): Promise<{ ok: boolean; detail: string; status?: number } | undefined> {
  const localMcpUrl = config.primaryConnectorService?.localMcpUrl?.trim();
  if (!localMcpUrl) return undefined;
  return probeExternalMcp(transport, localMcpUrl, {
    acceptOAuthChallenge: packageConnectorAuthMode(config.controllerHome) === 'oauth',
  });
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

const AUTOMATIC_RELEASE_CUTOVER_QUIET_MS = 30_000;
const AUTOMATIC_RELEASE_CUTOVER_HEALTH_TIMEOUT_MS = 2_000;

function primaryConnectorHealthEndpoint(config: RecoveryConfig): string | undefined {
  const localMcpUrl = config.primaryConnectorService?.localMcpUrl?.trim();
  if (!localMcpUrl) return undefined;
  try {
    const url = new URL(localMcpUrl);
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

function activePackageConnectorReleaseBinding(config: RecoveryConfig): PackageConnectorReleaseBinding | undefined {
  const configured = config.primaryConnectorService;
  if (!configured || !configured.localMcpUrl?.trim()) return undefined;
  const authority = readRuntimeReleaseAuthority(config.controllerHome);
  if (!authority) return undefined;
  const releaseRoot = dirname(resolve(authority.active.manifestPath));
  const packageRoot = join(releaseRoot, 'package');
  const paths = packageConnectorServicePaths(config.controllerHome);
  if (configured.platform === 'launchd') {
    const configuredPlist = resolve(configured.plistPath ?? paths.installedPlistPath);
    if (configured.label !== paths.label || configuredPlist !== resolve(paths.installedPlistPath)) return undefined;
  } else if (configured.label?.trim() && configured.label.trim() !== paths.label) {
    return undefined;
  }
  if (
    !existsSync(join(packageRoot, 'src', 'cli', 'index.ts')) ||
    !existsSync(join(packageRoot, 'src', 'runtime', 'shared', 'node-ts-loader.mjs'))
  )
    return undefined;
  const manifest = loadRuntimeReleaseManifest(authority.active.manifestPath, config.controllerHome);
  return {
    releaseId: authority.active.releaseId,
    releaseRoot,
    packageRoot,
    ...(manifest.connectorEntrypoint === 'forge-mcp-gateway' && manifest.connectorArtifactIdentity
      ? {
          connectorEntrypoint: manifest.connectorEntrypoint,
          connectorArtifactIdentity: manifest.connectorArtifactIdentity,
        }
      : {}),
  };
}

export function resolveRecoveryPackageConnectorExecutable(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
  accountHome: string = homedir(),
): string {
  return resolveBunExecutable(execPath, env, accountHome);
}

async function repairPrimaryConnectorBinding(
  config: RecoveryConfig,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean; attempted: boolean; noOp?: boolean; detail: string }> {
  const release = activePackageConnectorReleaseBinding(config);
  const endpoint = config.primaryConnectorService?.localMcpUrl?.trim();
  if (!release || !endpoint)
    return {
      ok: true,
      attempted: false,
      noOp: true,
      detail: 'primary Connector does not use the canonical package-release binding contract',
    };
  try {
    const executable = resolveRecoveryPackageConnectorExecutable();
    const result = await ensurePackageConnectorService({
      release,
      controllerHome: config.controllerHome,
      endpoint,
      executable,
      platform,
    });
    const attempted = result.reused !== true;
    return {
      ok: true,
      attempted,
      ...(attempted ? {} : { noOp: true }),
      detail: attempted
        ? `primary Connector binding repaired to active immutable Runtime release ${release.releaseId}`
        : `primary Connector binding already matches active immutable Runtime release ${release.releaseId}`,
    };
  } catch (error) {
    return {
      ok: false,
      attempted: true,
      detail: error instanceof Error ? error.message : 'primary Connector binding repair failed',
    };
  }
}

async function probePrimaryConnectorOwnership(
  config: RecoveryConfig,
  service: PrimaryConnectorServiceOwner,
  runCommand: CommandRunner = command,
): Promise<{ ok: boolean; detail: string }> {
  const localMcpUrl = config.primaryConnectorService?.localMcpUrl?.trim();
  if (!localMcpUrl) return { ok: false, detail: 'primary Connector local MCP endpoint is not configured' };
  let port: number;
  try {
    const parsed = new URL(localMcpUrl);
    const rawPort = parsed.port || (parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '');
    port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('invalid port');
  } catch {
    return { ok: false, detail: `primary Connector local MCP endpoint has no verifiable TCP port: ${localMcpUrl}` };
  }
  let pid: number | undefined;
  if (service.platform === 'launchd') {
    const printed = await runCommand('launchctl', ['print', service.target], 5_000);
    const pidMatch = printed.ok ? printed.stdout.match(/\bpid\s*=\s*(\d+)/) : null;
    pid = pidMatch ? Number(pidMatch[1]) : undefined;
  } else {
    const shown = await runCommand(
      'systemctl',
      ['--user', 'show', '--property', 'MainPID', '--value', service.unitName!],
      5_000,
    );
    const parsed = Number(shown.stdout.trim());
    pid = shown.ok && Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  if (!pid || !Number.isInteger(pid)) {
    return {
      ok: false,
      detail: `configured primary Connector ${service.platform} service has no live pid: ${service.target}`,
    };
  }
  const listening = await runCommand('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], 5_000);
  const listenerPids = [
    ...new Set(
      listening.stdout
        .split(/\s+/)
        .map((value) => Number(value))
        .filter(Number.isInteger),
    ),
  ];
  let ownerPid: number | undefined;
  for (const listenerPid of listenerPids) {
    let candidate = listenerPid;
    const visited = new Set<number>();
    for (let depth = 0; depth < 32 && candidate > 1 && !visited.has(candidate); depth += 1) {
      if (candidate === pid) {
        ownerPid = listenerPid;
        break;
      }
      visited.add(candidate);
      const parent = await runCommand('ps', ['-o', 'ppid=', '-p', String(candidate)], 5_000);
      if (!parent.ok) break;
      const parentPid = Number(parent.stdout.trim());
      if (!Number.isInteger(parentPid) || parentPid <= 0) break;
      candidate = parentPid;
    }
    if (ownerPid !== undefined) break;
  }
  const ok = listening.ok && ownerPid !== undefined;
  return {
    ok,
    detail: ok
      ? `configured primary Connector process family rooted at pid ${pid} owns TCP ${port} through pid ${ownerPid}`
      : `configured primary Connector process family rooted at pid ${pid} does not own TCP ${port}`,
  };
}

export async function restartPrimaryConnector(
  config: RecoveryConfig,
  dependencies: PrimaryConnectorRecoveryDependencies = {},
): Promise<PrimaryConnectorRestartResult> {
  const verifyLocal = dependencies.verifyLocal ?? verifyLocalRuntime;
  const initialLocal = await verifyLocal(config);
  const forceHealthyRestart = dependencies.forceHealthyRestart === true;
  // `verifyLocalRuntime` also reports the Connector's own loopback probe.
  // That probe is expected to be false when this recovery action is needed,
  // so it must not prevent a healthy canonical Runtime from repairing the
  // Connector service.
  const canonicalRuntimeHealthy = canonicalRuntimeSafeForTargetedConnectorRecovery(initialLocal);
  if (!canonicalRuntimeHealthy) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail:
        'Canonical Runtime ownership/release execution authority must be healthy before the primary Connector is restarted',
      verify: initialLocal,
    };
  }
  const platform = dependencies.platform ?? process.platform;
  const uid = await (dependencies.currentUid ?? currentUid)();
  const service = primaryConnectorServiceOwner(config, platform, uid);
  if (!service) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `primary Connector ${config.primaryConnectorService?.platform ?? 'service'} is not configured for ${platform}`,
      verify: initialLocal,
    };
  }
  const reconnect = dependencies.reconnect ?? reconnectMain;
  const probeConnectorLocal = dependencies.probeConnectorLocal ?? probePrimaryConnectorLocal;
  const runCommand = dependencies.runCommand ?? command;
  const probeConnectorOwnership =
    dependencies.probeConnectorOwnership ??
    ((candidateConfig: RecoveryConfig) => probePrimaryConnectorOwnership(candidateConfig, service, runCommand));
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const timeoutMs = config.primaryConnectorService?.postRestartVerifyTimeoutMs ?? 30_000;
  const locked = await withLock(
    config,
    { action: 'restart_primary_connector', requestId: dependencies.requestId },
    async () => {
      const tunnelConfigured = Boolean(configuredPrimaryPublicTunnel(config));
      const repairConnectorBinding =
        dependencies.repairConnectorBinding ??
        ((candidateConfig: RecoveryConfig) => repairPrimaryConnectorBinding(candidateConfig, platform));
      const bindingRepair = await repairConnectorBinding(config);
      if (bindingRepair.attempted) {
        audit(
          config,
          bindingRepair.ok ? 'primary_connector_binding_repaired' : 'primary_connector_binding_repair_failed',
          { detail: bindingRepair.detail },
        );
      }
      if (!bindingRepair.ok) {
        return {
          ok: false,
          attempted: true,
          detail: `primary Connector immutable release binding repair failed: ${bindingRepair.detail}`,
          serviceTarget: service.target,
          verify: initialLocal,
        } satisfies PrimaryConnectorRestartResult;
      }
      let localConnector = await probeConnectorLocal(config);
      let connectorOwnership = localConnector?.ok ? await probeConnectorOwnership(config) : undefined;
      let observed = localConnector?.ok && connectorOwnership?.ok ? await reconnect(config) : undefined;
      if (observed?.ok && !forceHealthyRestart) {
        return {
          ok: true,
          attempted: bindingRepair.attempted,
          ...(bindingRepair.attempted ? {} : { noOp: true }),
          detail: bindingRepair.attempted
            ? 'primary Connector immutable release binding was repaired and the public MCP endpoint recovered'
            : 'primary Connector and public MCP endpoint recovered before restart',
          serviceTarget: service.target,
          verify: observed.verify,
        } satisfies PrimaryConnectorRestartResult;
      }

      // A healthy local OAuth endpoint proves the Connector is not the broken hop.
      // If a distinct primary tunnel is configured, skip the pointless Gateway
      // restart and repair the public hop directly.
      const restartConnector =
        forceHealthyRestart || !localConnector?.ok || !connectorOwnership?.ok || !tunnelConfigured;
      if (restartConnector) {
        const restarted = await ensurePrimaryConnectorServiceStarted(service, runCommand, {
          kickstartTimeoutMs: 45_000,
          reconcileTimeoutMs: 15_000,
          now,
          sleep: wait,
        });
        if (!restarted.ok) {
          audit(config, 'primary_connector_restart_failed', {
            serviceTarget: service.target,
            detail: restarted.detail,
          });
          return {
            ok: false,
            attempted: true,
            detail: restarted.detail,
            serviceTarget: service.target,
            verify: initialLocal,
          } satisfies PrimaryConnectorRestartResult;
        }

        const localDeadline = now() + timeoutMs;
        localConnector = await probeConnectorLocal(config);
        while (localConnector && !localConnector.ok && now() < localDeadline) {
          await wait(1_000);
          localConnector = await probeConnectorLocal(config);
        }
        connectorOwnership = localConnector?.ok ? await probeConnectorOwnership(config) : undefined;
        if (localConnector && (!localConnector.ok || !connectorOwnership?.ok)) {
          const detail = localConnector.ok
            ? (connectorOwnership?.detail ?? 'configured primary Connector listener ownership could not be verified')
            : localConnector.detail;
          audit(config, 'primary_connector_restart_local_unverified', { serviceTarget: service.target, detail });
          return {
            ok: false,
            attempted: true,
            detail: localConnector.ok
              ? `primary Connector restarted but the configured ${service.platform} service does not own its local MCP listener`
              : 'primary Connector restarted but its local MCP endpoint did not recover before timeout',
            serviceTarget: service.target,
            verify: initialLocal,
          } satisfies PrimaryConnectorRestartResult;
        }
      }

      if (restartConnector) observed = await reconnect(config);
      else observed ??= await reconnect(config);
      const primaryTunnel = configuredPrimaryPublicTunnel(config);
      if (!observed.ok && localConnector?.ok && connectorOwnership?.ok && primaryTunnel) {
        let tunnelRestarted: { ok: boolean; attempted: boolean; detail: string; serviceTarget: string } | undefined;
        if (primaryTunnel.platform === 'launchd') {
          const tunnel = primaryPublicTunnelService(config, service.uid);
          if (tunnel) {
            const result = await ensureLaunchdServiceStarted(tunnel, runCommand);
            tunnelRestarted = { ok: result.ok, attempted: true, detail: result.detail, serviceTarget: tunnel.target };
          }
        } else {
          const currentTunnel = await observeOpenAiTunnelRuntime(primaryTunnel, runCommand);
          let allowControlPlaneReconnect = false;
          if (isUpstreamOpenAiControlPlaneIncident(currentTunnel)) {
            const openAiReachability = await (dependencies.probeOpenAiReachability ?? probeOpenAiApiReachability)(
              config,
            );
            if (!openAiReachability.ok) {
              tunnelRestarted = {
                ok: false,
                attempted: false,
                detail: `OpenAI Secure MCP Tunnel runtime ${primaryTunnel.alias} has degraded control-plane polling and fresh outbound OpenAI transport is unavailable: ${openAiReachability.detail}`,
                serviceTarget: `tunnel-client:${primaryTunnel.alias}`,
              };
            } else {
              allowControlPlaneReconnect = true;
            }
          }
          tunnelRestarted ??= await ensureOpenAiTunnelRuntimeStarted(
            primaryTunnel,
            runCommand,
            tunnelClientWorkingDirectory(config.controllerHome),
            { allowControlPlaneReconnect },
          );
        }
        if (!tunnelRestarted?.ok) {
          const detail =
            tunnelRestarted?.detail ?? 'primary public tunnel service configuration is invalid or unavailable';
          audit(config, 'primary_public_tunnel_restart_failed', {
            serviceTarget: tunnelRestarted?.serviceTarget,
            detail,
          });
          return {
            ok: false,
            attempted: tunnelRestarted?.attempted ?? false,
            detail: `primary Connector is locally healthy but public tunnel restart failed: ${detail}`,
            serviceTarget: service.target,
            verify: observed.verify,
          } satisfies PrimaryConnectorRestartResult;
        }
        const tunnelDeadline = now() + (primaryTunnel.postRestartVerifyTimeoutMs ?? 20_000);
        while (!observed.ok && now() < tunnelDeadline) {
          await wait(1_000);
          observed = await reconnect(config);
        }
        audit(
          config,
          observed.ok ? 'primary_public_tunnel_restart_succeeded' : 'primary_public_tunnel_restart_unverified',
          {
            serviceTarget: tunnelRestarted.serviceTarget,
            detail: observed.detail,
          },
        );
      } else {
        const deadline = now() + timeoutMs;
        while (!observed.ok && now() < deadline) {
          await wait(1_000);
          observed = await reconnect(config);
        }
      }

      audit(config, observed.ok ? 'primary_connector_restart_succeeded' : 'primary_connector_restart_unverified', {
        serviceTarget: service.target,
        detail: observed.detail,
      });
      return {
        ok: observed.ok,
        attempted: true,
        detail: observed.ok
          ? 'primary Connector recovery completed and the public MCP endpoint is reachable'
          : 'primary Connector recovery completed but the public MCP endpoint did not recover before timeout',
        serviceTarget: service.target,
        verify: observed.verify,
      } satisfies PrimaryConnectorRestartResult;
    },
  );
  if (!locked.acquired) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      serviceTarget: service.target,
      verify: initialLocal,
    };
  }
  return locked.value;
}

async function waitForPrimaryRuntimeState(input: {
  config: RecoveryConfig;
  expectedRunning: boolean;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runtimeRunning: (config: RecoveryConfig) => boolean;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    if (input.runtimeRunning(input.config) === input.expectedRunning) return true;
    await input.wait(500);
  }
  return input.runtimeRunning(input.config) === input.expectedRunning;
}

function launchdServiceIsAbsent(result: { ok: boolean; stdout: string; stderr: string }): boolean {
  if (result.ok) return false;
  return /no such process|could not be found|could not find service|service(?: is)? not loaded|service not found/i.test(
    result.stderr + ' ' + result.stdout,
  );
}

async function waitForLaunchdServiceUnloaded(input: {
  service: LaunchdService;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    const printed = await input.runCommand('launchctl', ['print', input.service.target], 5_000);
    if (launchdServiceIsAbsent(printed)) return true;
    await input.wait(250);
  }
  const printed = await input.runCommand('launchctl', ['print', input.service.target], 5_000);
  return launchdServiceIsAbsent(printed);
}

interface PrimaryRuntimePortObservation {
  port: number;
  pids: number[];
  uncertain?: string;
}

interface PrimaryRuntimePortCleanupResult {
  released: boolean;
  cleaned: boolean;
  detail: string;
  pid?: number;
  signal?: 'SIGTERM' | 'SIGKILL';
}

async function observePrimaryRuntimePort(
  config: RecoveryConfig,
  runCommand: CommandRunner,
): Promise<PrimaryRuntimePortObservation> {
  const paths = forgeRuntimeServicePaths(config.controllerHome);
  let port: number;
  try {
    port = readForgeRuntimeServiceConfig(paths.configPath).port;
  } catch {
    const provenPort = verifiedRuntimePortFromLaunchdContract(config.controllerHome);
    if (!provenPort)
      return {
        port: -1,
        pids: [],
        uncertain: 'primary Runtime service port could not be read from config or exact launchd contract',
      };
    port = provenPort;
  }
  const result = await runCommand('lsof', ['-nP', '-Fp', `-iTCP:${port}`, '-sTCP:LISTEN'], 3_000);
  if (result.status === 1 && result.stderr.trim().length === 0) return { port, pids: [] };
  if (!result.ok) {
    return {
      port,
      pids: [],
      uncertain: `primary Runtime listener observation failed: ${result.stderr || result.stdout || result.status}`,
    };
  }
  const pids = [
    ...new Set(
      result.stdout
        .split(/\r?\n/)
        .map((line) => /^p(\d+)$/.exec(line.trim())?.[1])
        .filter((value): value is string => Boolean(value))
        .map(Number)
        .filter((value) => Number.isInteger(value) && value > 0),
    ),
  ];
  if (result.stdout.trim().length > 0 && pids.length === 0) {
    return { port, pids: [], uncertain: 'primary Runtime listener identity was not machine-readable' };
  }
  return { port, pids };
}

async function waitForPrimaryRuntimePortReleased(input: {
  config: RecoveryConfig;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
}): Promise<boolean> {
  const deadline = input.now() + input.timeoutMs;
  while (input.now() < deadline) {
    const observation = await observePrimaryRuntimePort(input.config, input.runCommand);
    if (!observation.uncertain && observation.pids.length === 0) return true;
    await input.wait(250);
  }
  const observation = await observePrimaryRuntimePort(input.config, input.runCommand);
  return !observation.uncertain && observation.pids.length === 0;
}

function commandLineHasArgument(commandLine: string, flag: string, value: string): boolean {
  const candidates = [`${flag} ${value}`, `${flag} "${value}"`, `${flag} '${value}'`];
  return candidates.some((candidate) => {
    const index = commandLine.indexOf(candidate);
    if (index < 0) return false;
    const before = index === 0 ? '' : commandLine[index - 1];
    const afterIndex = index + candidate.length;
    const after = afterIndex >= commandLine.length ? '' : commandLine[afterIndex];
    return (!before || /\s/.test(before)) && (!after || /\s/.test(after));
  });
}

async function verifyPrimaryRuntimeListenerIdentity(input: {
  config: RecoveryConfig;
  pid: number;
  uid: number;
  port: number;
  runCommand: CommandRunner;
}): Promise<{ ok: boolean; detail: string }> {
  const paths = forgeRuntimeServicePaths(input.config.controllerHome);
  const physicalEntrypoint = activeRuntimeEntrypoint(input.config.controllerHome);
  const launchSpec = activeRuntimeLaunchSpec(input.config.controllerHome);
  if (!physicalEntrypoint || !launchSpec)
    return { ok: false, detail: 'active Runtime release identity is unavailable' };
  const manifestIndex = launchSpec.args.indexOf('--release-manifest');
  const manifestPath = manifestIndex >= 0 ? launchSpec.args[manifestIndex + 1] : undefined;
  if (!manifestPath) return { ok: false, detail: 'active Runtime release manifest identity is unavailable' };

  const result = await input.runCommand('ps', ['-ww', '-p', String(input.pid), '-o', 'uid=', '-o', 'command='], 3_000);
  if (!result.ok)
    return {
      ok: false,
      detail: `listener process identity could not be read: ${result.stderr || result.stdout || result.status}`,
    };
  const line = result.stdout.trim().split(/\r?\n/).find(Boolean) ?? '';
  const match = /^\s*(\d+)\s+(.+)$/.exec(line);
  if (!match) return { ok: false, detail: 'listener process identity was not machine-readable' };
  const observedUid = Number(match[1]);
  const commandLine = match[2]!.trim();
  if (observedUid !== input.uid)
    return { ok: false, detail: `listener uid ${observedUid} does not match Recovery uid ${input.uid}` };
  const executableMatches = [resolve(paths.activeEntrypointPath), resolve(physicalEntrypoint)].some(
    (candidate) => commandLine === candidate || commandLine.startsWith(`${candidate} `),
  );
  if (!executableMatches)
    return { ok: false, detail: 'listener executable is not the active Forge Runtime entrypoint' };
  if (!commandLineHasArgument(commandLine, '--controller-home', resolve(input.config.controllerHome))) {
    return { ok: false, detail: 'listener controller-home identity does not match' };
  }
  if (!commandLineHasArgument(commandLine, '--port', String(input.port))) {
    return { ok: false, detail: 'listener port identity does not match' };
  }
  if (!commandLineHasArgument(commandLine, '--release-manifest', resolve(manifestPath))) {
    return { ok: false, detail: 'listener release-manifest identity does not match' };
  }
  return { ok: true, detail: 'listener matches the current Forge Runtime release and controller identity' };
}

async function cleanupVerifiedStalePrimaryRuntimeListener(input: {
  config: RecoveryConfig;
  uid: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
}): Promise<PrimaryRuntimePortCleanupResult> {
  const initial = await observePrimaryRuntimePort(input.config, input.runCommand);
  if (initial.uncertain) return { released: false, cleaned: false, detail: initial.uncertain };
  if (initial.pids.length === 0)
    return { released: true, cleaned: false, detail: 'primary Runtime port is already released' };
  if (initial.pids.length !== 1)
    return {
      released: false,
      cleaned: false,
      detail: `primary Runtime port has ${initial.pids.length} listeners; cleanup requires exactly one`,
    };
  const pid = initial.pids[0]!;
  const identity = await verifyPrimaryRuntimeListenerIdentity({
    config: input.config,
    pid,
    uid: input.uid,
    port: initial.port,
    runCommand: input.runCommand,
  });
  if (!identity.ok) return { released: false, cleaned: false, detail: identity.detail, pid };

  const term = await input.runCommand('kill', ['-TERM', String(pid)], 3_000);
  const releasedAfterTerm = await waitForPrimaryRuntimePortReleased({ ...input, timeoutMs: 5_000 });
  if (releasedAfterTerm)
    return {
      released: true,
      cleaned: true,
      detail: 'verified stale Forge Runtime listener released after SIGTERM',
      pid,
      signal: 'SIGTERM',
    };
  if (!term.ok)
    return {
      released: false,
      cleaned: false,
      detail: `verified listener SIGTERM failed: ${term.stderr || term.stdout || term.status}`,
      pid,
    };

  const beforeKill = await observePrimaryRuntimePort(input.config, input.runCommand);
  if (beforeKill.uncertain || beforeKill.pids.length !== 1 || beforeKill.pids[0] !== pid) {
    return {
      released: false,
      cleaned: false,
      detail: 'listener identity changed after SIGTERM; refusing SIGKILL',
      pid,
    };
  }
  const identityBeforeKill = await verifyPrimaryRuntimeListenerIdentity({
    config: input.config,
    pid,
    uid: input.uid,
    port: beforeKill.port,
    runCommand: input.runCommand,
  });
  if (!identityBeforeKill.ok)
    return {
      released: false,
      cleaned: false,
      detail: `listener identity changed after SIGTERM: ${identityBeforeKill.detail}`,
      pid,
    };
  const killed = await input.runCommand('kill', ['-KILL', String(pid)], 3_000);
  if (!killed.ok)
    return {
      released: false,
      cleaned: false,
      detail: `verified listener SIGKILL failed: ${killed.stderr || killed.stdout || killed.status}`,
      pid,
    };
  const releasedAfterKill = await waitForPrimaryRuntimePortReleased({ ...input, timeoutMs: 5_000 });
  return releasedAfterKill
    ? {
        released: true,
        cleaned: true,
        detail: 'verified stale Forge Runtime listener released after SIGKILL',
        pid,
        signal: 'SIGKILL',
      }
    : {
        released: false,
        cleaned: false,
        detail: 'verified stale Forge Runtime listener remained on the port after SIGKILL',
        pid,
      };
}

interface PrimaryRuntimeStoppedTransition {
  ok: boolean;
  detail: string;
  staleListenerCleanup?: PrimaryRuntimePortCleanupResult;
}

/**
 * Stop the one canonical Runtime service and prove that every execution owner
 * boundary is gone before release authority may change. This is the shared
 * transition primitive for activation and recovery; callers must not publish
 * or roll back a release after a partial stop.
 */
async function stopPrimaryRuntimeForReleaseTransition(input: {
  config: RecoveryConfig;
  service: PrimaryRuntimeServiceOwner;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  runCommand: CommandRunner;
  runtimeRunning: (config: RecoveryConfig) => boolean;
}): Promise<PrimaryRuntimeStoppedTransition> {
  const ownerBeforeStop: RuntimeOwnerRecord | null = readRuntimeOwner(input.config.controllerHome) ?? null;
  const stopped = await stopPrimaryRuntimeServiceOwner(input.service, input.runCommand);
  if (!stopped.ok) return { ok: false, detail: stopped.detail };
  const serviceStopped = await waitForPrimaryRuntimeServiceStopped({
    owner: input.service,
    timeoutMs: 20_000,
    now: input.now,
    wait: input.wait,
    runCommand: input.runCommand,
  });
  if (!serviceStopped) {
    return {
      ok: false,
      detail:
        input.service.platform === 'launchd'
          ? 'primary Runtime launchd service remained loaded or its absence could not be verified after bounded bootout'
          : 'primary Runtime systemd-user service remained active after bounded stop',
    };
  }

  let runtimeStopped = await waitForPrimaryRuntimeState({
    config: input.config,
    expectedRunning: false,
    timeoutMs: 5_000,
    now: input.now,
    wait: input.wait,
    runtimeRunning: input.runtimeRunning,
  });
  if (!runtimeStopped) {
    const orphanTermination = await terminateVerifiedRuntimeOwner(input.config.controllerHome, ownerBeforeStop);
    if (!orphanTermination.ok) {
      return {
        ok: false,
        detail: `primary Runtime owner remained live after service shutdown and bounded identity-verified termination was refused/failed: ${orphanTermination.detail}`,
      };
    }
    runtimeStopped = await waitForPrimaryRuntimeState({
      config: input.config,
      expectedRunning: false,
      timeoutMs: 10_000,
      now: input.now,
      wait: input.wait,
      runtimeRunning: input.runtimeRunning,
    });
    if (!runtimeStopped) {
      return { ok: false, detail: 'primary Runtime owner remained live after verified orphan termination' };
    }
  }

  let portReleased = await waitForPrimaryRuntimePortReleased({
    config: input.config,
    timeoutMs: 20_000,
    now: input.now,
    wait: input.wait,
    runCommand: input.runCommand,
  });
  let staleListenerCleanup: PrimaryRuntimePortCleanupResult | undefined;
  if (!portReleased) {
    staleListenerCleanup = await cleanupVerifiedStalePrimaryRuntimeListener({
      config: input.config,
      uid: input.service.uid,
      now: input.now,
      wait: input.wait,
      runCommand: input.runCommand,
    });
    portReleased = staleListenerCleanup.released;
  }
  if (!portReleased) {
    return {
      ok: false,
      detail: `primary Runtime TCP port remained occupied after bounded ${input.service.platform} stop: ${staleListenerCleanup?.detail ?? 'listener did not release'}`,
      staleListenerCleanup,
    };
  }

  let ownership = reconcileStoppedRuntimeOwnership(input.config.controllerHome);
  if (!ownership.ok) {
    // A Runtime can finish its listener shutdown before its owner process has
    // exited. The service and port fences above make this a safe, bounded
    // orphan-termination point; use the same process-identity proof as the
    // running-state path instead of treating the durable owner as permanent.
    const orphanTermination = await terminateVerifiedRuntimeOwner(input.config.controllerHome, ownerBeforeStop);
    if (!orphanTermination.ok) {
      return {
        ok: false,
        detail: `primary Runtime ownership did not quiesce after bounded ${input.service.platform} stop: ${orphanTermination.detail}`,
        staleListenerCleanup,
      };
    }
    ownership = reconcileStoppedRuntimeOwnership(input.config.controllerHome);
    if (!ownership.ok) {
      return {
        ok: false,
        detail: `primary Runtime ownership did not quiesce after verified orphan termination: ${ownership.detail}`,
        staleListenerCleanup,
      };
    }
  }
  // A corrupt config is reconstructed through the original validated writer
  // only after the Runtime service, listener, and owner are quiescent.
  try {
    readForgeRuntimeServiceConfig(forgeRuntimeServicePaths(input.config.controllerHome).configPath);
  } catch {
    if (
      input.service.platform !== 'launchd' ||
      !restoreRuntimeConfigFromVerifiedLaunchdContract(input.config.controllerHome)
    ) {
      return {
        ok: false,
        detail: 'stopped Runtime config cannot be restored from an exact launchd contract',
        staleListenerCleanup,
      };
    }
  }
  return {
    ok: true,
    detail: `primary Runtime ${input.service.platform} service, owner, and TCP listener are quiescent`,
    staleListenerCleanup,
  };
}

const PRIMARY_RUNTIME_READINESS_POLL_INTERVAL_MS = 250;

async function observePrimaryRuntimeActivationReadiness(config: RecoveryConfig): Promise<VerifyResult> {
  const observation = observeRuntimeStatus(config.controllerHome);
  const authority = releaseAuthority(config);
  const active = releaseEvidence(config.controllerHome, authority?.active, authority);
  const previous = releaseEvidence(config.controllerHome, authority?.previous, authority);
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
    ? await probe(createRecoveryHttpTransport(config.controllerHome), runtimeHealthEndpoint(endpoint), 750)
    : { ok: false, detail: 'canonical Runtime endpoint is unavailable' };
  return {
    ok: Boolean(runtimeHealthy && coherent && probes.active_gateway.ok),
    at: new Date().toISOString(),
    runtime: {
      ok: runtimeHealthy,
      running: observation.running,
      ready: observation.ready,
      stale: observation.stale,
      reasonCodes: [...observation.reasonCodes],
    },
    releases: { active, previous, coherent },
    probes,
  };
}

async function waitForPrimaryRuntimeRecoveryHealth(input: {
  config: RecoveryConfig;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  observeLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
}): Promise<VerifyResult> {
  const deadline = input.now() + input.timeoutMs;
  let observed = await input.observeLocal(input.config);
  while (!observed.ok && input.now() < deadline) {
    await input.wait(PRIMARY_RUNTIME_READINESS_POLL_INTERVAL_MS);
    observed = await input.observeLocal(input.config);
  }
  return observed;
}

async function verifyPrimaryRuntimeAfterStart(input: {
  config: RecoveryConfig;
  timeoutMs: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  verifyLocal: (config: RecoveryConfig) => Promise<VerifyResult>;
  observeLocal?: (config: RecoveryConfig) => Promise<VerifyResult>;
}): Promise<VerifyResult> {
  const readiness = await waitForPrimaryRuntimeRecoveryHealth({
    config: input.config,
    timeoutMs: input.timeoutMs,
    now: input.now,
    wait: input.wait,
    observeLocal: input.observeLocal ?? input.verifyLocal,
  });
  if (!readiness.ok) return readiness;
  // Readiness convergence is intentionally cheap. The acceptance gate remains
  // one strict whole-Runtime verification after the bounded observation phase.
  return input.verifyLocal(input.config);
}

interface PrimaryRuntimeRebindStartResult {
  ok: boolean;
  detail: string;
  verify: VerifyResult;
}

/**
 * Complete the only safe restart sequence after release authority changes:
 * rebind the release-pinned launchd contract, start the sole Runtime service,
 * and require whole-Runtime verification. A started-but-unverified Runtime is
 * stopped again so callers never leave a restart loop behind.
 */
async function rebindStartAndVerifyPrimaryRuntime(input: {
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
}): Promise<PrimaryRuntimeRebindStartResult> {
  try {
    if (input.service.platform === 'launchd') {
      const ensureRuntimeLaunchContract =
        input.ensureRuntimeLaunchContract ??
        ((controllerHome: string) => {
          ensureForgeRuntimeLaunchAgentContract({ controllerHome, installUserLaunchAgent: true });
        });
      ensureRuntimeLaunchContract(input.config.controllerHome);
    } else {
      const unitPath = writePackageRuntimeSystemdUserService(input.config.controllerHome);
      if (resolve(unitPath) !== resolve(input.service.unitPath!)) {
        throw new Error('canonical package Runtime systemd-user unit path changed during Recovery rebind');
      }
      for (const args of [
        ['--user', 'daemon-reload'],
        ['--user', 'enable', input.service.unitName!],
      ]) {
        const result = await input.runCommand('systemctl', args, 15_000);
        if (!result.ok)
          throw new Error(`systemctl ${args.join(' ')} failed: ${result.stderr || result.stdout || result.status}`);
      }
    }
  } catch (error) {
    const manager = input.service.platform === 'launchd' ? 'launchd' : 'systemd-user';
    return {
      ok: false,
      detail: `primary Runtime ${manager} contract rebuild failed ${input.contractFailureContext ?? 'after release transition'}: ${error instanceof Error ? error.message : String(error)}`,
      verify: await input.verifyLocal(input.config),
    };
  }

  try {
    input.beforeStart?.();
  } catch (error) {
    return {
      ok: false,
      detail: `release transition pre-start preparation failed: ${error instanceof Error ? error.message : String(error)}`,
      verify: await input.verifyLocal(input.config),
    };
  }

  const started = await ensurePrimaryRuntimeServiceStarted(input.service, input.runCommand, 'start');
  if (!started.ok) {
    return { ok: false, detail: started.detail, verify: await input.verifyLocal(input.config) };
  }
  const observeLocal = input.observeLocal ?? input.verifyLocal;
  const runtimeOnlyConfig: RecoveryConfig = input.afterRuntimeReady
    ? {
        ...input.config,
        publicMcpUrl: undefined,
        primaryConnectorService: undefined,
        primaryPublicTunnelService: undefined,
      }
    : input.config;
  const runtimeHealth = await waitForPrimaryRuntimeRecoveryHealth({
    config: runtimeOnlyConfig,
    timeoutMs: input.timeoutMs,
    now: input.now,
    wait: input.wait,
    observeLocal,
  });
  if (!runtimeHealth.ok) {
    await stopPrimaryRuntimeServiceOwner(input.service, input.runCommand);
    return {
      ok: false,
      detail: input.afterRuntimeReady
        ? 'release transition candidate Runtime did not reach local readiness before Connector rebinding'
        : 'release transition candidate Runtime did not reach local readiness',
      verify: runtimeHealth,
    };
  }
  if (input.afterRuntimeReady) {
    const postReady = await input.afterRuntimeReady();
    if (!postReady.ok) {
      if (input.stopLocallyReadyRuntimeOnFailure !== false) {
        await stopPrimaryRuntimeServiceOwner(input.service, input.runCommand);
      }
      return {
        ok: false,
        detail:
          input.stopLocallyReadyRuntimeOnFailure === false
            ? `${postReady.detail}; locally ready restored Runtime left running for bounded Connector recovery`
            : postReady.detail,
        verify: await input.verifyLocal(input.config),
      };
    }
  }
  // Readiness has converged and any Connector rebind has completed. Strict
  // acceptance runs once here; there is no second readiness polling phase.
  const verify = await input.verifyLocal(input.config);
  if (verify.ok) return { ok: true, detail: input.successDetail, verify };
  if (input.stopLocallyReadyRuntimeOnFailure !== false) {
    await stopPrimaryRuntimeServiceOwner(input.service, input.runCommand);
  }
  return {
    ok: false,
    detail:
      input.stopLocallyReadyRuntimeOnFailure === false
        ? 'restored known-good Runtime reached local readiness but failed whole-Runtime verification; service remains running for bounded Connector recovery'
        : 'release transition started a Runtime that failed whole-Runtime verification; service was stopped to prevent a restart loop',
    verify,
  };
}

export async function restartPrimaryRuntime(
  config: RecoveryConfig,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
): Promise<PrimaryRuntimeRestartResult> {
  const verifyLocal = dependencies.verifyLocal ?? verifyLocalRuntime;
  const observeLocal =
    dependencies.observeLocal ??
    (dependencies.verifyLocal ? dependencies.verifyLocal : observePrimaryRuntimeActivationReadiness);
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
      const stopped = await stopPrimaryRuntimeForReleaseTransition({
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
        const rebound = await rebindStartAndVerifyPrimaryRuntime({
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
      const after = await verifyPrimaryRuntimeAfterStart({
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

export async function recoverPrimaryRuntime(
  config: RecoveryConfig,
  reason = 'watchdog exhausted bounded primary Runtime restarts',
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
): Promise<PrimaryRuntimeRecoveryResult> {
  const verifyLocal = dependencies.verifyLocal ?? verifyLocalRuntime;
  const observeLocal =
    dependencies.observeLocal ??
    (dependencies.verifyLocal ? dependencies.verifyLocal : observePrimaryRuntimeActivationReadiness);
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

    const stopped = await stopPrimaryRuntimeForReleaseTransition({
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

    const restarted = await rebindStartAndVerifyPrimaryRuntime({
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

function canonicalRuntimeManifestValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalRuntimeManifestValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalRuntimeManifestValue(entry)]),
  );
}

function runtimeBehaviorIdentity(manifestPath: string): string {
  const parsed = JSON.parse(readFileSync(resolve(manifestPath), 'utf8')) as Record<string, unknown>;
  const behavior = { ...parsed };
  // These fields identify a build/release event but do not change the process or
  // any co-located runtime helper. Every other manifest field participates by
  // default so newly added sidecars cannot silently bypass restart detection.
  for (const field of ['releaseId', 'sourceCommit', 'releaseRevision', 'cleanWorkspace', 'createdAt']) {
    delete behavior[field];
  }
  return createHash('sha256')
    .update(JSON.stringify(canonicalRuntimeManifestValue(behavior)))
    .digest('hex');
}

function runtimeBehaviorEquivalent(leftManifestPath: string, rightManifestPath: string): boolean {
  return runtimeBehaviorIdentity(leftManifestPath) === runtimeBehaviorIdentity(rightManifestPath);
}

function validateRuntimeReleaseCandidate(
  config: RecoveryConfig,
  manifestPath: string,
  selectedSourceRepositoryId?: string,
): { manifest: RuntimeReleaseManifest; releaseRoot: string; manifestPath: string } {
  if (!isAbsolute(manifestPath))
    throw new Error('RUNTIME_RELEASE_CANDIDATE_PATH_REQUIRED: an absolute release manifest path is required');
  if (!existsSync(manifestPath)) throw new Error(`RUNTIME_RELEASE_CANDIDATE_MANIFEST_MISSING: ${manifestPath}`);
  const resolvedManifestPath = resolve(manifestPath);
  const manifest = loadRuntimeReleaseManifest(resolvedManifestPath, config.controllerHome);
  const releaseRoot = dirname(resolvedManifestPath);
  const releasesRoot = resolve(config.controllerHome, 'runtime', 'releases');
  if (
    basename(resolvedManifestPath) !== 'manifest.json' ||
    basename(releaseRoot) !== manifest.releaseId ||
    !existsSync(releasesRoot) ||
    dirname(realpathSync(releaseRoot)) !== realpathSync(releasesRoot)
  ) {
    throw new Error(
      'RUNTIME_RELEASE_CANDIDATE_PATH_INVALID: manifest must be the canonical immutable release under this Controller Home',
    );
  }
  const expectedRepositoryId = selectedSourceRepositoryId?.trim() ?? config.primaryRuntimeSourceRepositoryId?.trim();
  if (
    manifest.deploymentScope === 'portable' &&
    expectedRepositoryId &&
    manifest.sourceRepositoryId !== expectedRepositoryId
  ) {
    throw new Error(
      `RUNTIME_RELEASE_SOURCE_REPOSITORY_MISMATCH: expected ${expectedRepositoryId}, got ${manifest.sourceRepositoryId ?? 'missing'}`,
    );
  }
  const executable = join(releaseRoot, manifest.entrypoint);
  if (!existsSync(executable)) throw new Error(`RUNTIME_RELEASE_CANDIDATE_ENTRYPOINT_MISSING: ${executable}`);
  const identity = `sha256:${createHash('sha256').update(readFileSync(executable)).digest('hex')}`;
  if (identity !== manifest.artifactIdentity) {
    throw new Error(
      `RUNTIME_RELEASE_CANDIDATE_ARTIFACT_MISMATCH: expected ${manifest.artifactIdentity} observed ${identity}`,
    );
  }
  assertRuntimeReleaseExecutionCanaries(resolvedManifestPath, config.controllerHome);
  return { manifest, releaseRoot, manifestPath: resolvedManifestPath };
}

/**
 * Activate an already staged and validated immutable Runtime release without
 * depending on the primary Runtime execution plane. RuntimeReleaseAuthority
 * changes only physical active/previous identity plus the SQLite backup; when a
 * ReleaseSession owns the cutover, its transaction snapshot is the sole durable
 * semantic rollback authority through soak.
 */
async function activateRuntimeReleaseInternal(
  config: RecoveryConfig,
  candidateManifestPath: string,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  guard: RuntimeReleaseActivationGuard = {},
  heldRecoveryLock?: RecoveryLock,
): Promise<RuntimeReleaseActivationResult> {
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
      assertStableReleaseSessionIdentityCurrent(config, session.stableRelease);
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
        return {
          ok: false,
          attempted: true,
          detail,
          serviceTarget: service.target,
          verify: await verifyLocal(config),
        } satisfies RuntimeReleaseActivationResult;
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

      // Activation failed: stop and restore the previous whole release. SQLite
      // rollback is allowed only when the live durable-mutation generation still
      // equals the captured backup; newer Controller Home state is preserved.
      let rollback: RollbackResult;
      const rollbackStop = await stopPrimaryRuntimeForReleaseTransition({
        config,
        service,
        now,
        wait,
        runCommand,
        runtimeRunning,
      });
      if (!rollbackStop.ok) {
        rollback = {
          ok: false,
          detail: rollbackStop.detail
            .replace('primary Runtime', 'candidate Runtime')
            .replace('bounded launchd bootout', 'bounded rollback bootout'),
        };
      } else {
        try {
          const rollbackOperationId = guard.preserveDatabaseOnFailure
            ? `recovery-activate-runtime-rollback-${Date.now()}-${randomUUID().slice(0, 8)}`
            : operationId;
          let rollbackDatabaseDisposition: RuntimeDatabaseRollbackDisposition | 'preserved_by_guard' =
            'preserved_by_guard';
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
                  candidate.manifest.releaseId,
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
            // Stable A is already a known-good release and has crossed local
            // readiness. A transient Connector/public verification failure must
            // not turn a failed cutover into a complete local Runtime outage.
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
          rollback = {
            ok: restarted.ok,
            operationId: rollbackOperationId,
            detail: restarted.detail,
            verify: restarted.verify,
          };
        } catch (error) {
          rollback = {
            ok: false,
            detail: error instanceof Error ? error.message : 'previous whole-Runtime release rollback failed',
          };
        }
      }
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

export async function activateRuntimeRelease(
  config: RecoveryConfig,
  candidateManifestPath: string,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  guard: RuntimeReleaseActivationGuard = {},
): Promise<RuntimeReleaseActivationResult> {
  return activateRuntimeReleaseInternal(config, candidateManifestPath, dependencies, guard);
}

export async function activatePinnedRuntimeRelease(
  config: RecoveryConfig,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  guard: RuntimeReleaseActivationGuard = {},
): Promise<RuntimeReleaseActivationResult> {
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
  return activateRuntimeRelease(config, pin.release.path, dependencies, {
    ...guard,
    allowPreviousRelease: true,
    preserveDatabaseOnFailure: true,
    requiredPinnedReleaseRevision: pin.release.revision,
  });
}

function configuredSourceRevision(sourceRoot: string, expectedSourceRevision?: string): string {
  const revision = expectedSourceRevision?.trim().toLowerCase() ?? '';
  if (!revision) throw new Error('RELEASE_SESSION_SOURCE_REVISION_REQUIRED');
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('RELEASE_SESSION_SOURCE_REVISION_INVALID');

  const env = {
    ...runtimeAuthorityFreeEnvironment(process.env),
    PATH: recoveryCommandPath(),
  };
  // A release is built only from the exact commit selected by the caller or
  // already frozen in its ReleaseSession. Never infer a release source from
  // HEAD, origin/main, or another moving ref.
  const selected = spawnSync('git', ['-C', sourceRoot, 'rev-parse', '--verify', revision + '^{commit}'], {
    encoding: 'utf8',
    env,
    timeout: 10_000,
  });
  const resolved = (selected.stdout ?? '').trim().toLowerCase();
  if (selected.status !== 0 || resolved !== revision) {
    throw new Error('RELEASE_SESSION_SOURCE_REVISION_UNAVAILABLE');
  }
  return revision;
}

export interface RuntimeReleaseSourceSelection {
  sourceRepositoryId: string;
  sourceRoot: string;
  sourceRevision: string;
}

function resolveRuntimeReleaseSourceRepository(
  controllerHome: string,
  sourceRepositoryId?: string,
): Pick<RuntimeReleaseSourceSelection, 'sourceRepositoryId' | 'sourceRoot'> {
  const selectedRepositoryId = sourceRepositoryId?.trim() ?? '';
  if (!selectedRepositoryId) throw new Error('RELEASE_SOURCE_REPOSITORY_ID_REQUIRED');
  if (!/^repo_[A-Za-z0-9_-]+$/.test(selectedRepositoryId)) {
    throw new Error('RELEASE_SOURCE_REPOSITORY_ID_INVALID');
  }

  let repository: ReturnType<typeof getRepository>;
  try {
    repository = getRepository(selectedRepositoryId, controllerHome);
  } catch {
    throw new Error('RELEASE_SOURCE_REPOSITORY_UNKNOWN');
  }
  if (!repository.enabled || repository.disabledAt || repository.removedAt) {
    throw new Error('RELEASE_SOURCE_REPOSITORY_DISABLED');
  }
  if (repository.repositoryType !== 'git' && repository.repositoryType !== 'local-git') {
    throw new Error('RELEASE_SOURCE_REPOSITORY_TYPE_UNSUPPORTED');
  }

  let selectedCheckout: ReturnType<typeof selectRepositoryCheckout>;
  try {
    selectedCheckout = selectRepositoryCheckout(repository, repository.activeCheckoutId);
  } catch {
    throw new Error('RELEASE_SOURCE_REPOSITORY_CHECKOUT_UNAVAILABLE');
  }
  const checkoutRoot = selectedCheckout.canonicalRoot?.trim();
  if (!checkoutRoot || !existsSync(checkoutRoot)) {
    throw new Error('RELEASE_SOURCE_REPOSITORY_ROOT_UNAVAILABLE');
  }

  let sourceRoot: string;
  try {
    sourceRoot = realpathSync(checkoutRoot);
    if (!statSync(sourceRoot).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error('RELEASE_SOURCE_REPOSITORY_ROOT_UNAVAILABLE');
  }

  const env = {
    ...runtimeAuthorityFreeEnvironment(process.env),
    PATH: recoveryCommandPath(),
  };
  const topLevel = spawnSync('git', ['-C', sourceRoot, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    env,
    timeout: 10_000,
  });
  let canonicalTopLevel = '';
  try {
    if (topLevel.status === 0) canonicalTopLevel = realpathSync((topLevel.stdout ?? '').trim());
  } catch {
    canonicalTopLevel = '';
  }
  if (topLevel.status !== 0 || !canonicalTopLevel || canonicalTopLevel !== sourceRoot) {
    throw new Error('RELEASE_SOURCE_REPOSITORY_ROOT_MISMATCH');
  }

  return { sourceRepositoryId: selectedRepositoryId, sourceRoot };
}

export function resolveRuntimeReleaseSourceSelection(
  controllerHome: string,
  sourceRepositoryId?: string,
  expectedSourceRevision?: string,
): RuntimeReleaseSourceSelection {
  const repository = resolveRuntimeReleaseSourceRepository(controllerHome, sourceRepositoryId);
  return {
    ...repository,
    sourceRevision: configuredSourceRevision(repository.sourceRoot, expectedSourceRevision),
  };
}

/**
 * Validate one caller-selected repository/commit pair and observe the active
 * Runtime's immutable source provenance. This never creates or advances a session.
 */
export function configuredRuntimeReleaseSourceState(
  config: RecoveryConfig,
  sourceRepositoryId?: string,
  expectedSourceRevision?: string,
): ConfiguredRuntimeReleaseSourceState {
  if (!sourceRepositoryId?.trim() || !expectedSourceRevision?.trim()) return { configured: false };
  const selected = resolveRuntimeReleaseSourceSelection(
    config.controllerHome,
    sourceRepositoryId,
    expectedSourceRevision,
  );
  const authority = readRuntimeReleaseAuthority(config.controllerHome);
  if (!authority) throw new Error('RELEASE_AUTOMATION_ACTIVE_RELEASE_AUTHORITY_UNKNOWN');
  const manifest = loadRuntimeReleaseManifest(authority.active.manifestPath, config.controllerHome);
  return {
    configured: true,
    sourceRepositoryId: selected.sourceRepositoryId,
    sourceRevision: selected.sourceRevision,
    activeSourceCommit: manifest.sourceCommit?.trim() || undefined,
    activeSourceRepositoryId: manifest.sourceRepositoryId?.trim() || undefined,
    activeReleaseId: authority.active.releaseId,
  };
}

async function allocateCandidateLoopbackPort(stablePort: number): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const port = await new Promise<number>((resolvePort, rejectPort) => {
      const server = createNetServer();
      server.unref();
      server.once('error', rejectPort);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const address = server.address();
        const selected = address && typeof address === 'object' ? address.port : 0;
        server.close((error) => (error ? rejectPort(error) : resolvePort(selected)));
      });
    });
    if (port > 0 && port !== stablePort) return port;
  }
  throw new Error('RELEASE_SESSION_CANDIDATE_PORT_UNAVAILABLE');
}

function stableReleaseSessionIdentity(config: RecoveryConfig): ReleaseSessionStableRelease {
  const authority = releaseAuthority(config);
  if (!authority) throw new Error('RELEASE_SESSION_STABLE_RELEASE_AUTHORITY_REQUIRED');
  return {
    authorityRevision: authority.revision,
    releaseId: authority.active.releaseId,
    artifactIdentity: authority.active.artifactIdentity,
    manifestSha256: authority.active.manifestSha256,
    workerProtocolVersion: authority.active.workerProtocolVersion,
    releaseFencingTokenSha256: createHash('sha256').update(authority.fencingToken).digest('hex'),
  };
}

function sameStableReleaseSessionIdentity(
  left: ReleaseSessionStableRelease,
  right: ReleaseSessionStableRelease,
): boolean {
  return (
    left.authorityRevision === right.authorityRevision &&
    left.releaseId === right.releaseId &&
    left.artifactIdentity === right.artifactIdentity &&
    left.manifestSha256 === right.manifestSha256 &&
    left.workerProtocolVersion === right.workerProtocolVersion &&
    left.releaseFencingTokenSha256 === right.releaseFencingTokenSha256
  );
}

function assertStableReleaseSessionIdentityCurrent(
  config: RecoveryConfig,
  expected: ReleaseSessionStableRelease,
): void {
  const actual = stableReleaseSessionIdentity(config);
  if (
    actual.authorityRevision !== expected.authorityRevision ||
    actual.releaseId !== expected.releaseId ||
    actual.artifactIdentity !== expected.artifactIdentity ||
    actual.manifestSha256 !== expected.manifestSha256 ||
    actual.workerProtocolVersion !== expected.workerProtocolVersion ||
    actual.releaseFencingTokenSha256 !== expected.releaseFencingTokenSha256
  )
    throw new Error('RELEASE_SESSION_STABLE_AUTHORITY_CHANGED');
}

function candidateControllerHomeForSession(config: RecoveryConfig, sessionId: string): string {
  return join(dirname(resolve(config.controllerHome)), 'candidate-runtime-lanes', sessionId);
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

export function stageConfiguredRuntimeRelease(
  config: RecoveryConfig,
  sourceRepositoryId: string,
  expectedSourceRevision: string,
  dependencies: Pick<ConfiguredRuntimeActivationDependencies, 'stage'> = {},
  requestId?: string,
): ConfiguredRuntimeStageResult {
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
  const { sourceRoot, sourceRepositoryId: selectedSourceRepositoryId, sourceRevision } = selection;
  try {
    const staged = withRuntimeReleaseSourceSnapshot({ sourceRoot, sourceRevision }, (frozenSourceRoot) =>
      (dependencies.stage ?? stageRuntimeReleaseFromCandidateSource)({
        controllerHome: config.controllerHome,
        sourceRoot: frozenSourceRoot,
        dependencyRoot: sourceRoot,
        sourceRepositoryId: selectedSourceRepositoryId,
      }),
    );
    assertRuntimeReleaseFiles(staged);
    assertRuntimeReleaseExecutionCanaries(staged.manifestPath, config.controllerHome);
    if (staged.sourceCommit !== sourceRevision || staged.sourceRepositoryId !== selectedSourceRepositoryId) {
      throw new Error('RUNTIME_RELEASE_STAGED_SOURCE_IDENTITY_MISMATCH');
    }
    const release = {
      releaseId: staged.releaseId,
      releasePath: staged.releasePath,
      manifestPath: staged.manifestPath,
      artifactIdentity: staged.artifactIdentity,
      manifestSha256: staged.manifestSha256,
      treeSha256: runtimeReleaseTreeSha256(staged.releasePath),
      sourceCommit: staged.sourceCommit,
      sourceRepositoryId: selectedSourceRepositoryId,
    };
    audit(config, 'runtime_release_staged', {
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
      releaseId: release.releaseId,
      sourceCommit: release.sourceCommit,
      sourceRepositoryId: selectedSourceRepositoryId,
      artifactIdentity: release.artifactIdentity,
      manifestSha256: release.manifestSha256,
      treeSha256: release.treeSha256,
    });
    return {
      ok: true,
      attempted: true,
      detail: `staged exact accepted Runtime source ${sourceRevision} as immutable release ${release.releaseId}; live Runtime authority is unchanged`,
      release,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    audit(config, 'runtime_release_stage_failed', {
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
      sourceCommit: sourceRevision,
      sourceRepositoryId: selectedSourceRepositoryId,
      detail: detail.slice(0, 500),
    });
    return { ok: false, attempted: true, detail };
  }
}

const RELEASE_SESSION_BUILD_COMMIT_LOCK_WAIT_MS = 120_000;

export async function prepareConfiguredRuntimeReleaseSession(
  config: RecoveryConfig,
  dependencies: Pick<ConfiguredRuntimeActivationDependencies, 'stage' | 'materializeCandidateLane'> = {},
  requestId?: string,
  sourceRepositoryId?: string,
  expectedSourceRevision?: string,
): Promise<ConfiguredRuntimeActivationResult> {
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

const RELEASE_SESSION_CANDIDATE_VERIFY_TIMEOUT_MS = 60_000;

function candidateRecoveryConfig(session: ReleaseSession): RecoveryConfig {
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

async function installReleaseSessionCandidateService(
  session: ReleaseSession,
  runCommand: CommandRunner = command,
): Promise<void> {
  const candidateRelease = session.candidateRelease;
  if (!candidateRelease) throw new Error('RELEASE_SESSION_CANDIDATE_RELEASE_REQUIRED');
  const home = session.candidate.controllerHome;
  const serviceConfig = readForgeRuntimeServiceConfig(forgeRuntimeServicePaths(home).configPath);
  if (
    resolve(serviceConfig.controllerHome) !== resolve(home) ||
    serviceConfig.port !== session.candidate.port ||
    resolve(serviceConfig.authTokenFile) !== resolve(session.candidate.authTokenFile)
  )
    throw new Error('RELEASE_SESSION_CANDIDATE_SERVICE_CONTRACT_MISMATCH');

  const operationId = `release-session-candidate-${session.sessionId}`;
  const authority = publishRuntimeRelease(home, candidateRelease.manifestPath, operationId);
  if (
    authority.active.releaseId !== candidateRelease.releaseId ||
    authority.active.artifactIdentity !== candidateRelease.artifactIdentity ||
    authority.active.manifestSha256 !== candidateRelease.manifestSha256
  )
    throw new Error('RELEASE_SESSION_CANDIDATE_AUTHORITY_MISMATCH');
  syncForgeRuntimeActiveEntrypoint(home);

  if (process.platform === 'darwin') {
    await installForgeRuntimeService({
      config: serviceConfig,
      // Ignored in release mode; a non-empty bounded path keeps bootstrap fallback explicit.
      runnerPath: candidateRelease.manifestPath,
    });
    return;
  }
  if (process.platform === 'linux') {
    const env = runtimeAuthorityFreeEnvironment(process.env);
    writePackageRuntimeSystemdUserService(home, env);
    for (const args of systemdRuntimeInstallCommands(forgeRuntimeServicePaths(home).label)) {
      const result = await runCommand('systemctl', args, 20_000);
      if (!result.ok)
        throw new Error(
          `RELEASE_SESSION_CANDIDATE_SYSTEMD_INSTALL_FAILED: ${result.stderr || result.stdout || 'systemctl'}`,
        );
    }
    return;
  }
  throw new Error(`RELEASE_SESSION_CANDIDATE_SERVICE_PLATFORM_UNSUPPORTED: ${process.platform}`);
}

interface ReleaseSessionCandidateRetirement {
  ok: boolean;
  detail: string;
}

function cleanupRetiredCandidateLane(
  config: RecoveryConfig,
  session: ReleaseSession,
): ReleaseSessionCandidateRetirement {
  try {
    const removed = removeRetiredCandidateExecutionLane(session.stable, session.candidate);
    if (removed) {
      audit(config, 'release_session_candidate_lane_cleaned', {
        sessionId: session.sessionId,
        candidateControllerHome: session.candidate.controllerHome,
        phase: session.phase,
      });
    }
    return {
      ok: true,
      detail: removed
        ? 'Candidate B Controller Home was removed after terminal ReleaseSession cleanup'
        : 'Candidate B Controller Home was already absent after terminal ReleaseSession cleanup',
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    audit(config, 'release_session_candidate_lane_cleanup_failed', {
      sessionId: session.sessionId,
      candidateControllerHome: session.candidate.controllerHome,
      phase: session.phase,
      detail,
    });
    return { ok: false, detail };
  }
}

async function stopCandidateServiceAtHome(
  home: string,
  runCommand: CommandRunner = command,
): Promise<ReleaseSessionCandidateRetirement> {
  try {
    if (process.platform === 'darwin') {
      try {
        await uninstallForgeRuntimeService(home);
      } catch (error) {
        const uid = await currentUid();
        if (uid === undefined) {
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
        const paths = forgeRuntimeServicePaths(home);
        const loaded = await runCommand('launchctl', ['print', `gui/${uid}/${paths.label}`], 5_000);
        if (loaded.ok) {
          return { ok: false, detail: error instanceof Error ? error.message : String(error) };
        }
        // An already-absent launchd job is an idempotent retirement. Remove only
        // its stale installed declaration, then verify the Runtime itself below.
        rmSync(paths.installedPlistPath, { force: true });
      }
    } else if (process.platform === 'linux') {
      const label = forgeRuntimeServicePaths(home).label;
      const unitName = systemdUserUnitName(label);
      const stopped = await runCommand('systemctl', ['--user', 'disable', '--now', unitName], 20_000);
      const stoppedDetail = `${stopped.stderr}\n${stopped.stdout}`;
      const unitPath = systemdUserUnitPath(unitName);
      const busUnavailable = /failed to connect to bus|no medium found/i.test(stoppedDetail);
      const candidateAlreadyAbsent = busUnavailable && !existsSync(unitPath) && !observeRuntimeStatus(home).running;
      if (
        !stopped.ok &&
        !candidateAlreadyAbsent &&
        !/not loaded|not found|does not exist|no such file/i.test(stoppedDetail)
      ) {
        return {
          ok: false,
          detail: `RELEASE_SESSION_CANDIDATE_SYSTEMD_STOP_FAILED: ${stoppedDetail.trim() || stopped.status}`,
        };
      }
      rmSync(unitPath, { force: true });
      if (!candidateAlreadyAbsent) {
        const reloaded = await runCommand('systemctl', ['--user', 'daemon-reload'], 20_000);
        if (!reloaded.ok) {
          return {
            ok: false,
            detail: `RELEASE_SESSION_CANDIDATE_SYSTEMD_RELOAD_FAILED: ${reloaded.stderr || reloaded.stdout || reloaded.status}`,
          };
        }
      }
    } else {
      return { ok: false, detail: `RELEASE_SESSION_CANDIDATE_SERVICE_PLATFORM_UNSUPPORTED: ${process.platform}` };
    }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }

  const observation = observeRuntimeStatus(home);
  if (observation.running) {
    return { ok: false, detail: 'RELEASE_SESSION_CANDIDATE_STILL_RUNNING_AFTER_RETIREMENT' };
  }
  return { ok: true, detail: 'Candidate B persistent service is absent and its Runtime process is not running' };
}

async function stopReleaseSessionCandidateService(
  session: ReleaseSession,
  runCommand: CommandRunner = command,
): Promise<ReleaseSessionCandidateRetirement> {
  return stopCandidateServiceAtHome(session.candidate.controllerHome, runCommand);
}

async function reconcileOrphanCandidateLanes(
  config: RecoveryConfig,
  stable: ReturnType<typeof readStableExecutionLane>,
  sessions: ReleaseSession[],
): Promise<void> {
  const candidateRoot = resolve(dirname(resolve(config.controllerHome)), 'candidate-runtime-lanes');
  if (!existsSync(candidateRoot)) return;
  const knownHomes = new Set(sessions.map((session) => resolve(session.candidate.controllerHome)));
  const entries = readdirSync(candidateRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));
  if (entries.length > 512) throw new Error(`RELEASE_SESSION_CANDIDATE_LANE_INVENTORY_INCOMPLETE: ${entries.length}`);

  for (const entry of entries) {
    const candidateHome = resolve(candidateRoot, entry.name);
    if (knownHomes.has(candidateHome)) continue;
    try {
      // Reuse ReleaseSession's own id parser as the identity fence. A directory
      // whose name is not a valid session id is visible debt, not delete authority.
      if (readReleaseSession(config.controllerHome, entry.name)) continue;
    } catch (error) {
      audit(config, 'release_session_orphan_candidate_identity_invalid', {
        candidateControllerHome: candidateHome,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    let candidateConfig;
    try {
      candidateConfig = readForgeRuntimeServiceConfig(forgeRuntimeServicePaths(candidateHome).configPath, {
        missingRepositoryRoot: 'omit',
      });
    } catch (error) {
      audit(config, 'release_session_orphan_candidate_service_contract_unproven', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (resolve(candidateConfig.controllerHome) !== candidateHome || candidateConfig.port === stable.port) {
      audit(config, 'release_session_orphan_candidate_service_contract_mismatch', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        configuredControllerHome: candidateConfig.controllerHome,
        configuredPort: candidateConfig.port,
        stablePort: stable.port,
      });
      continue;
    }

    let running = true;
    try {
      running = observeRuntimeStatus(candidateHome).running;
    } catch (error) {
      audit(config, 'release_session_orphan_candidate_owner_unknown', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (running) {
      audit(config, 'release_session_orphan_candidate_active_owner', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
      });
      continue;
    }

    const retirement = await stopCandidateServiceAtHome(candidateHome);
    if (!retirement.ok) {
      audit(config, 'release_session_orphan_candidate_service_retirement_failed', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        detail: retirement.detail,
      });
      continue;
    }
    try {
      const removed = removeRetiredCandidateExecutionLane(stable, {
        controllerHome: candidateHome,
        sessionId: entry.name,
      });
      if (removed) {
        audit(config, 'release_session_orphan_candidate_lane_cleaned', {
          sessionId: entry.name,
          candidateControllerHome: candidateHome,
        });
      }
    } catch (error) {
      audit(config, 'release_session_orphan_candidate_lane_cleanup_failed', {
        sessionId: entry.name,
        candidateControllerHome: candidateHome,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function candidateCanaryReceipts(
  session: ReleaseSession,
  verified: VerifyResult,
  observeCandidateRuntime: typeof observeRuntimeStatus = observeRuntimeStatus,
): Array<{ id: string; kind: 'candidate_canary'; summary: string }> {
  const observation = observeCandidateRuntime(session.candidate.controllerHome);
  if (
    !verified.runtime.ok ||
    !verified.runtime.running ||
    !verified.runtime.ready ||
    verified.runtime.stale ||
    !observation.running ||
    !observation.ready ||
    observation.stale
  ) {
    throw new Error('RELEASE_SESSION_CANDIDATE_RUNTIME_NOT_READY_AFTER_RESTART');
  }
  const diagnostics = observation.snapshot?.readiness.diagnostics;
  const mcpProbeNames = [
    'mcp_initialize',
    'mcp_initialized_notification',
    'mcp_tools_list',
    'mcp_read_only_call',
    'mcp_session_close',
  ];
  const failedMcp = mcpProbeNames.filter((name) => verified.probes[name]?.ok !== true);
  if (failedMcp.length > 0) throw new Error(`RELEASE_SESSION_CANDIDATE_MCP_CANARY_FAILED: ${failedMcp.join(',')}`);
  if (diagnostics?.scheduler.outcome !== 'pass') throw new Error('RELEASE_SESSION_CANDIDATE_SCHEDULER_CANARY_FAILED');
  if (
    diagnostics?.database.outcome !== 'pass' ||
    diagnostics?.releaseCoherence.outcome !== 'pass' ||
    diagnostics?.mcpEndToEnd.outcome !== 'pass'
  ) {
    throw new Error('RELEASE_SESSION_CANDIDATE_RUNTIME_DIAGNOSTICS_FAILED');
  }
  return [
    {
      id: 'recovery',
      kind: 'candidate_canary',
      summary:
        'Candidate B stopped and restarted through Recovery service lifecycle and returned whole-Runtime healthy',
    },
    {
      id: 'mcp',
      kind: 'candidate_canary',
      summary:
        'Candidate B MCP initialize/tools-list/read-only-call/session-close passed using the Candidate credential',
    },
    {
      id: 'scheduler',
      kind: 'candidate_canary',
      summary: 'Candidate B scheduler readiness diagnostic passed after recovery restart',
    },
    {
      id: 'controller',
      kind: 'candidate_canary',
      summary: 'Candidate B controller read-only facade completed through MCP after restart',
    },
  ];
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
  verifyCandidateAfterStart?: typeof verifyPrimaryRuntimeAfterStart;
}

async function failBootedReleaseSessionCandidateCanary(
  config: RecoveryConfig,
  session: ReleaseSession,
  detail: string,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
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

export async function verifyBootedReleaseSessionCandidateCanaries(
  config: RecoveryConfig,
  sessionId: string,
  requestId: string | undefined,
  dependencies: ReleaseSessionCandidateVerificationDependencies,
): Promise<ConfiguredRuntimeActivationResult> {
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

export async function bootAndVerifyConfiguredRuntimeReleaseSessionCandidate(
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
  dependencies: ReleaseSessionCandidateVerificationDependencies = {},
): Promise<ConfiguredRuntimeActivationResult> {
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
    return verifyBootedReleaseSessionCandidateCanaries(config, sessionId, requestId, dependencies);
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
    return verifyBootedReleaseSessionCandidateCanaries(config, sessionId, requestId, dependencies);
  }
  return committed.value;
}

function releaseSessionHasAcceptanceTimeoutPolicy(session: Pick<ReleaseSession, 'receipts'>): boolean {
  return session.receipts.some((receipt) => receipt.id === 'acceptance_timeout_policy_v1');
}

function sameReleaseSessionIdentity(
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

function timedSoakingPredecessorForSuccessor(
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
function releaseSessionChainCompensationAlreadyCommitted(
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

function releaseSessionMatchesCurrentCutoverAuthority(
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

function restoreTimedPredecessorAuthorityAfterSuccessorRollback(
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

function terminalizeSupersededSoakingPredecessor(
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

export async function cutoverConfiguredRuntimeReleaseSession(
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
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

async function cancelReleaseSessionUnderLock(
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

export async function cancelConfiguredRuntimeReleaseSession(
  config: RecoveryConfig,
  sessionId: string,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  const locked = await withLock(
    config,
    {
      action: 'release_session_cancel',
      ...(requestId?.trim() ? { requestId: requestId.trim() } : {}),
    },
    async () => {
      const session = readReleaseSession(config.controllerHome, sessionId);
      if (!session) return { ok: false as const, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
      return cancelReleaseSessionUnderLock(config, session, 'explicit Recovery cancellation');
    },
  );
  if (!locked.acquired) {
    return { ok: false, attempted: false, noOp: true, detail: recoveryBusyDetail(locked.owner) };
  }
  return locked.value;
}

function releaseSessionRollbackTransaction(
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
function releaseSessionRollbackAlreadyCommitted(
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

export async function rollbackConfiguredRuntimeReleaseSession(
  config: RecoveryConfig,
  sessionId: string,
  dependencies: PrimaryRuntimeRecoveryDependencies = {},
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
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
  config: RecoveryConfig,
  predecessor: ReleaseSession,
  dependencies: RuntimeReleaseKnownGoodDependencies,
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult | undefined> {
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

export async function promoteConfiguredRuntimeReleaseSessionKnownGood(
  config: RecoveryConfig,
  sessionId: string,
  dependencies: RuntimeReleaseKnownGoodDependencies = {},
  requestId?: string,
): Promise<ConfiguredRuntimeActivationResult> {
  const initial = readReleaseSession(config.controllerHome, sessionId);
  if (!initial) return { ok: false, attempted: false, noOp: true, detail: 'RELEASE_SESSION_MISSING' };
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

export interface ConfiguredRuntimeActivationDependencies {
  stage?: typeof stageRuntimeReleaseFromCandidateSource;
  materializeCandidateLane?: typeof materializeCandidateExecutionLane;
  activate?: (
    config: RecoveryConfig,
    manifestPath: string,
    guard: RuntimeReleaseActivationGuard,
  ) => Promise<RuntimeReleaseActivationResult>;
}

function tunnelLaunchdService(
  configured: RecoveryTunnelServiceConfig | undefined,
  uid: number,
): LaunchdService | undefined {
  if (!configured || configured.platform !== 'launchd') return undefined;
  if (!/^com\.[A-Za-z0-9._-]{1,180}$/.test(configured.label)) return undefined;
  const plistPath = configured.plistPath;
  if (plistPath !== undefined && (!isAbsolute(plistPath) || !existsSync(plistPath))) return undefined;
  return {
    uid,
    domain: `gui/${uid}`,
    target: `gui/${uid}/${configured.label}`,
    label: configured.label,
    plistPath: plistPath ?? join(homedir(), 'Library', 'LaunchAgents', `${configured.label}.plist`),
  };
}

function recoveryTunnelService(config: RecoveryConfig, uid: number): LaunchdService | undefined {
  return tunnelLaunchdService(configuredRecoveryTunnel(config), uid);
}

function recoverySystemdTunnelUnit(config: RecoveryConfig): string | undefined {
  const configured = configuredRecoveryTunnel(config);
  if (!configured || configured.platform !== 'systemd-user') return undefined;
  const unitName = configured.unitName.trim();
  if (!/^[A-Za-z0-9_.@-]{1,180}\.service$/.test(unitName)) return undefined;
  return unitName;
}

function primaryPublicTunnelService(config: RecoveryConfig, uid: number): LaunchdService | undefined {
  return tunnelLaunchdService(configuredPrimaryPublicTunnel(config), uid);
}

function tunnelRepairAllowed(config: RecoveryConfig, now: number): boolean {
  const cooldownMs = configuredRecoveryTunnel(config)?.cooldownMs ?? 60_000;
  const prior = json<{ lastAttemptAt?: unknown }>(publicTunnelRepairStatePath(config));
  return typeof prior?.lastAttemptAt !== 'number' || now - prior.lastAttemptAt >= cooldownMs;
}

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
  const verify = dependencies.verify ?? verifyRecoveryTunnelRepairSurface;
  // The repair runs in-process with the Recovery gateway it protects, so the
  // local precondition uses the same bounded surface instead of strict
  // whole-Runtime verification.
  const verifyLocal = dependencies.verifyLocal ?? verifyRecoveryTunnelRepairSurface;
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const runCommand = dependencies.runCommand ?? command;
  const initial = await verify(config);
  const configured = configuredRecoveryTunnel(config);
  if (!configured)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'public tunnel repair is not configured',
      verify: initial,
    };
  const localVerify = await verifyLocal(config);
  const tunnelProbe =
    configured.platform === 'openai-secure-tunnel'
      ? initial.probes.recovery_tunnel_runtime
      : (initial.probes.recovery_external_http ?? initial.probes.external_mcp_http);
  const initialOpenAiObservation =
    configured.platform === 'openai-secure-tunnel' ? openAiTunnelObservationFromProbe(tunnelProbe) : undefined;
  const initialOpenAiReachability = isUpstreamOpenAiControlPlaneIncident(initialOpenAiObservation)
    ? await (dependencies.probeOpenAiReachability ?? probeOpenAiApiReachability)(config)
    : undefined;
  const allowInitialOpenAiControlPlaneReconnect = initialOpenAiReachability?.ok === true;
  if (!isExternalTunnelFailure(config, initial, localVerify, allowInitialOpenAiControlPlaneReconnect)) {
    const blockedByFreshOpenAiEgress =
      isUpstreamOpenAiControlPlaneIncident(initialOpenAiObservation) && initialOpenAiReachability?.ok === false;
    return {
      ok: tunnelProbe?.ok === true,
      attempted: false,
      noOp: true,
      detail: blockedByFreshOpenAiEgress
        ? `Recovery OpenAI tunnel has degraded control-plane polling and fresh outbound OpenAI transport is unavailable: ${initialOpenAiReachability!.detail}`
        : 'Recovery tunnel repair requires a healthy local runtime and failed managed Recovery tunnel',
      verify: initial,
      localVerify,
    };
  }

  let serviceLabel: string;
  let serviceTarget: string;
  let launchdService: LaunchdService | undefined;
  let systemdUnitName: string | undefined;
  if (configured.platform === 'launchd') {
    if ((dependencies.platform ?? process.platform) !== 'darwin') {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'configured launchd public tunnel can only be repaired on macOS',
        verify: initial,
        localVerify,
      };
    }
    const uid = await (dependencies.currentUid ?? currentUid)();
    launchdService = uid === undefined ? undefined : recoveryTunnelService(config, uid);
    if (!launchdService)
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'public tunnel launchd configuration is invalid or unavailable',
        verify: initial,
        localVerify,
      };
    serviceLabel = launchdService.label;
    serviceTarget = launchdService.target;
  } else if (configured.platform === 'systemd-user') {
    if ((dependencies.platform ?? process.platform) !== 'linux') {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'configured systemd-user public tunnel can only be repaired on Linux',
        verify: initial,
        localVerify,
      };
    }
    systemdUnitName = recoverySystemdTunnelUnit(config);
    if (!systemdUnitName)
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: 'public tunnel systemd-user configuration is invalid',
        verify: initial,
        localVerify,
      };
    const loaded = await runCommand(
      'systemctl',
      ['--user', 'show', '--property=LoadState', '--value', systemdUnitName],
      5_000,
    );
    if (!loaded.ok || loaded.stdout.trim() !== 'loaded') {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `public tunnel systemd-user unit is not loaded: ${systemdUnitName}`,
        verify: initial,
        localVerify,
      };
    }
    serviceLabel = systemdUnitName;
    serviceTarget = systemdUnitName;
  } else {
    serviceLabel = configured.alias;
    serviceTarget = `tunnel-client:${configured.alias}`;
    const observed = await observeOpenAiRecoveryTunnel(config, runCommand);
    if (observed?.observedTunnelId && !observed.tunnelMatches) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `OpenAI tunnel alias ${configured.alias} is already bound to a different tunnel id`,
        serviceLabel,
        serviceTarget,
        verify: initial,
        localVerify,
      };
    }
    if (observed?.profilePath && !observed.endpointMatches) {
      return {
        ok: false,
        attempted: false,
        noOp: true,
        detail: `OpenAI tunnel alias ${configured.alias} is already bound to a different MCP endpoint`,
        serviceLabel,
        serviceTarget,
        verify: initial,
        localVerify,
      };
    }
  }

  if (!tunnelRepairAllowed(config, now())) {
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: 'public tunnel repair is in cooldown',
      serviceLabel,
      serviceTarget,
      verify: initial,
      localVerify,
    };
  }

  const locked = await withLock(config, { action: 'repair_public_tunnel' }, async () => {
    // Recheck after acquiring ownership so a concurrent watchdog never causes a restart storm.
    const before = await verify(config);
    const localBefore = await verifyLocal(config);
    const beforeProbe =
      configured.platform === 'openai-secure-tunnel'
        ? before.probes.recovery_tunnel_runtime
        : (before.probes.recovery_external_http ?? before.probes.external_mcp_http);
    const beforeOpenAiObservation =
      configured.platform === 'openai-secure-tunnel' ? openAiTunnelObservationFromProbe(beforeProbe) : undefined;
    const beforeOpenAiReachability = isUpstreamOpenAiControlPlaneIncident(beforeOpenAiObservation)
      ? await (dependencies.probeOpenAiReachability ?? probeOpenAiApiReachability)(config)
      : undefined;
    const allowBeforeOpenAiControlPlaneReconnect = beforeOpenAiReachability?.ok === true;
    if (!isExternalTunnelFailure(config, before, localBefore, allowBeforeOpenAiControlPlaneReconnect)) {
      const blockedByFreshOpenAiEgress =
        isUpstreamOpenAiControlPlaneIncident(beforeOpenAiObservation) && beforeOpenAiReachability?.ok === false;
      return {
        ok: beforeProbe?.ok === true,
        attempted: false,
        noOp: true,
        detail: blockedByFreshOpenAiEgress
          ? `Recovery OpenAI tunnel still has degraded control-plane polling and fresh outbound OpenAI transport is unavailable: ${beforeOpenAiReachability!.detail}`
          : 'Recovery tunnel recovered before restart',
        serviceLabel,
        serviceTarget,
        verify: before,
        localVerify: localBefore,
      };
    }
    writeJson(publicTunnelRepairStatePath(config), { lastAttemptAt: now(), serviceLabel, serviceTarget });

    if (configured.platform === 'launchd') {
      const started = await ensureLaunchdServiceStarted(launchdService!, runCommand);
      if (!started.ok) {
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail: started.detail });
        return {
          ok: false,
          attempted: true,
          detail: started.detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
    } else if (configured.platform === 'systemd-user') {
      const restarted = await runCommand('systemctl', ['--user', 'restart', systemdUnitName!], 15_000);
      if (!restarted.ok) {
        const detail = `systemd-user restart failed: ${restarted.stderr || restarted.stdout || restarted.status}`;
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
    } else {
      const observed = await observeOpenAiRecoveryTunnel(config, runCommand);
      if (observed?.observedTunnelId && !observed.tunnelMatches) {
        const detail = `OpenAI tunnel alias ${configured.alias} changed ownership to ${observed.observedTunnelId}; refusing to repoint it`;
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
      if (observed?.profilePath && !observed.endpointMatches) {
        const detail = `OpenAI tunnel alias ${configured.alias} targets a different MCP endpoint; refusing to repoint it`;
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
      let args: string[];
      try {
        args = openAiSecureTunnelConnectArgs({
          alias: configured.alias,
          tunnelId: configured.tunnelId,
          mcpServerUrl: configured.mcpServerUrl,
          runtimeApiKeyRef: configured.runtimeApiKeyRef,
          profile: configured.profile,
          profileDir: configured.profileDir,
          adminProfile: configured.adminProfile,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'OpenAI tunnel runtime configuration is invalid';
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: false,
          noOp: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
      const connected = await runCommand(
        'tunnel-client',
        args,
        Math.max(30_000, configured.postRestartVerifyTimeoutMs ?? 20_000),
        {
          cwd: tunnelClientWorkingDirectory(config.controllerHome),
        },
      );
      if (!connected.ok) {
        const detail = `OpenAI Secure MCP Tunnel runtime connect failed: ${connected.stderr || connected.stdout || connected.status}`;
        audit(config, 'public_tunnel_restart_failed', { serviceLabel, serviceTarget, detail });
        return {
          ok: false,
          attempted: true,
          detail,
          serviceLabel,
          serviceTarget,
          verify: before,
          localVerify: localBefore,
        };
      }
    }

    const timeoutMs = configured.postRestartVerifyTimeoutMs ?? 20_000;
    const deadline = now() + timeoutMs;
    let after = before;
    while (now() < deadline) {
      await wait(1_000);
      if (configured.platform === 'openai-secure-tunnel') {
        const observed = await observeOpenAiRecoveryTunnel(config, runCommand);
        if (!observed?.ok) continue;
      }
      after = await verify(config);
      const recovered =
        configured.platform === 'openai-secure-tunnel'
          ? after.probes.recovery_tunnel_runtime?.ok === true
          : (after.probes.recovery_external_http ?? after.probes.external_mcp_http)?.ok === true;
      if (recovered) {
        audit(config, 'public_tunnel_restart_succeeded', { serviceLabel, serviceTarget });
        return {
          ok: true,
          attempted: true,
          detail: 'public tunnel service restarted and external tunnel readiness verified',
          serviceLabel,
          serviceTarget,
          verify: after,
          localVerify: await verifyLocal(config),
        };
      }
    }
    after = await verify(config);
    audit(config, 'public_tunnel_restart_unverified', { serviceLabel, serviceTarget });
    return {
      ok: false,
      attempted: true,
      detail: 'public tunnel service restarted but external tunnel readiness did not recover before timeout',
      serviceLabel,
      serviceTarget,
      verify: after,
      localVerify: await verifyLocal(config),
    };
  });
  if (!locked.acquired)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      serviceLabel,
      serviceTarget,
      verify: initial,
      localVerify,
    };
  return locked.value;
}

export interface RecoveryGatewayRestartResult {
  ok: boolean;
  attempted: boolean;
  noOp?: boolean;
  detail: string;
  serviceTarget?: string;
}

export interface RecoveryWatchdogRestartResult {
  ok: boolean;
  attempted: boolean;
  noOp?: boolean;
  detail: string;
  serviceTarget?: string;
}

interface RecoveryRoleRestartDependencies {
  platform?: NodeJS.Platform;
  currentUid?: () => Promise<number | undefined>;
  runCommand?: CommandRunner;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RecoveryGatewayRestartDependencies extends RecoveryRoleRestartDependencies {
  probeGateway?: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string }>;
}

export interface RecoveryWatchdogRestartDependencies extends RecoveryRoleRestartDependencies {
  probeWatchdog?: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string }>;
}

function recoveryRoleLaunchdService(config: RecoveryConfig, uid: number, _role: 'gateway'): LaunchdService {
  const label = RECOVERY_DAEMON_LABEL;
  const generated = join(recoveryRoot(config), 'launchd', `${label}.plist`);
  const installed = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  return {
    uid,
    domain: `gui/${uid}`,
    target: `gui/${uid}/${label}`,
    label,
    plistPath: existsSync(installed) ? installed : generated,
  };
}

async function probeRecoveryGateway(config: RecoveryConfig): Promise<{ ok: boolean; detail: string }> {
  if (!config.gateway) return { ok: false, detail: 'Recovery Gateway is not configured' };
  return probe(
    createRecoveryHttpTransport(config.controllerHome),
    `http://${config.gateway.host}:${config.gateway.port}/health`,
  );
}

async function restartRecoveryRole(input: {
  config: RecoveryConfig;
  role: 'gateway';
  action: 'restart_recovery_gateway';
  check: (config: RecoveryConfig) => Promise<{ ok: boolean; detail: string }>;
  dependencies: RecoveryRoleRestartDependencies;
}): Promise<RecoveryGatewayRestartResult> {
  const display = 'Recovery daemon';
  if ((input.dependencies.platform ?? process.platform) !== 'darwin')
    return { ok: false, attempted: false, noOp: true, detail: `${display} launchd restart is only supported on macOS` };
  const initial = await input.check(input.config);
  if (initial.ok) return { ok: true, attempted: false, noOp: true, detail: `${display} is already healthy` };
  const uid = await (input.dependencies.currentUid ?? currentUid)();
  if (uid === undefined)
    return { ok: false, attempted: false, noOp: true, detail: `${display} launchd UID is unavailable` };
  const service = recoveryRoleLaunchdService(input.config, uid, input.role);
  if (!existsSync(service.plistPath))
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: `${display} launchd plist is missing: ${service.plistPath}`,
      serviceTarget: service.target,
    };
  const eventPrefix = 'recovery_daemon';
  const locked = await withLock(input.config, { action: input.action }, async () => {
    const before = await input.check(input.config);
    if (before.ok)
      return {
        ok: true,
        attempted: false,
        noOp: true,
        detail: `${display} recovered before restart`,
        serviceTarget: service.target,
      } satisfies RecoveryGatewayRestartResult;
    const started = await ensureLaunchdServiceStarted(service, input.dependencies.runCommand ?? command);
    if (!started.ok) {
      audit(input.config, `${eventPrefix}_restart_failed`, { serviceTarget: service.target, detail: started.detail });
      return {
        ok: false,
        attempted: true,
        detail: started.detail,
        serviceTarget: service.target,
      } satisfies RecoveryGatewayRestartResult;
    }
    const now = input.dependencies.now ?? Date.now;
    const wait = input.dependencies.sleep ?? sleep;
    const deadline = now() + 20_000;
    let observed = before;
    while (now() < deadline) {
      await wait(1_000);
      observed = await input.check(input.config);
      if (observed.ok) {
        audit(input.config, `${eventPrefix}_restart_succeeded`, { serviceTarget: service.target });
        return {
          ok: true,
          attempted: true,
          detail: `${display} restarted and passed local health verification`,
          serviceTarget: service.target,
        } satisfies RecoveryGatewayRestartResult;
      }
    }
    audit(input.config, `${eventPrefix}_restart_unverified`, {
      serviceTarget: service.target,
      detail: observed.detail,
    });
    return {
      ok: false,
      attempted: true,
      detail: `${display} restarted but did not pass local health verification before timeout`,
      serviceTarget: service.target,
    } satisfies RecoveryGatewayRestartResult;
  });
  if (!locked.acquired)
    return {
      ok: false,
      attempted: false,
      noOp: true,
      detail: recoveryBusyDetail(locked.owner),
      serviceTarget: service.target,
    };
  return locked.value;
}

export async function restartRecoveryGateway(
  config: RecoveryConfig,
  dependencies: RecoveryGatewayRestartDependencies = {},
): Promise<RecoveryGatewayRestartResult> {
  if (!config.gateway) return { ok: false, attempted: false, noOp: true, detail: 'Recovery Gateway is not configured' };
  return restartRecoveryRole({
    config,
    role: 'gateway',
    action: 'restart_recovery_gateway',
    check: dependencies.probeGateway ?? probeRecoveryGateway,
    dependencies,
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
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
  const now = Date.now();
  const scopedPrior = scopeWatchdogStateToRuntimeRelease(prior, activeAuthorityRelease(config));
  const runtimeObservation = observeRuntimeStatus(config.controllerHome);
  const runtimeStartupGrace = runtimeWithinWatchdogStartupGrace(
    runtimeObservation,
    now,
    watchdogRuntimeStartupGraceMs(config),
  );
  // Watchdog owns bounded health observation only. Never run strict Runtime or
  // known-good bundle verification from startup or the five-second tick, even
  // when the bounded tier degrades: those checks can hash/inspect multi-GB
  // recovery evidence and would make liveness depend on release-acceptance cost.
  // Explicit verify/attest/release/rollback operations remain the sole strict
  // recoverability boundaries. Keep the legacy timestamp as non-authoritative
  // compatibility state so existing persisted WatchdogState remains readable.
  const health = await observeWatchdogHealthTier(config);
  const verified = health;
  const localVerify = health;
  const lastFullVerifyAt = scopedPrior.lastFullVerifyAt ?? now;
  const activeMutation = liveRecoveryMutationLock(config);
  if (activeMutation) {
    const attributable = recoveryLockOwnerAttributable(activeMutation);
    if (!attributable) {
      audit(config, 'recovery_operation_lock_identity_uncertain', {
        pid: activeMutation.pid,
        instanceId: activeMutation.instanceId,
        action: activeMutation.action ?? null,
        requestId: activeMutation.requestId ?? null,
        acquiredAt: activeMutation.acquiredAt,
      });
    }
    const reason = attributable
      ? `Recovery mutation in progress: action=${activeMutation.action} request=${activeMutation.requestId}; watchdog repair escalation suppressed`
      : 'Recovery mutation lock identity is uncertain; watchdog repair escalation suppressed';
    const state: WatchdogState = {
      ...scopedPrior,
      failures: 0,
      firstFailureAt: undefined,
      publicTunnelFailures: 0,
      publicTunnelFirstFailureAt: undefined,
      primaryConnectorFailures: 0,
      primaryConnectorFirstFailureAt: undefined,
      lastFullVerifyAt,
      lastDecision: 'degraded',
      lastReason: reason,
    };
    return { state, decision: { action: 'degraded', reason }, verify: verified };
  }
  if (runtimeStartupGrace && !localVerify.runtime.ok) {
    const state: WatchdogState = {
      ...scopedPrior,
      failures: 0,
      firstFailureAt: undefined,
      runtimeHealthySince: undefined,
      lastFullVerifyAt,
      lastDecision: 'degraded',
      lastReason: 'canonical Runtime is within startup grace; restart escalation suppressed',
    };
    return {
      state,
      decision: {
        action: 'degraded',
        reason: 'canonical Runtime is within startup grace; restart escalation suppressed',
      },
      verify: verified,
    };
  }
  // Recovery is only usable when the transport the Recovery connector actually
  // reaches is itself verified. Treat the configured Recovery transport as part
  // of the recovery-health gate so a dead tunnel degrades the watchdog and
  // reaches the bounded `repair_public_tunnel` path instead of reporting healthy.
  const recoveryTransportHealthy =
    configuredRecoveryTunnel(config)?.platform === 'openai-secure-tunnel'
      ? verified.probes.recovery_tunnel_runtime?.ok === true
      : verified.probes.recovery_external_http?.ok !== false;
  const recoveryHealthy = verified.probes.recovery_gateway?.ok !== false && recoveryTransportHealthy;
  const recoveryTunnelObservation = openAiTunnelObservationFromProbe(verified.probes.recovery_tunnel_runtime);
  if (isUpstreamOpenAiControlPlaneIncident(recoveryTunnelObservation) && scopedPrior.failures === 0) {
    await persistOpenAiTransportIncidentEvidence({
      config,
      verify: verified,
      runtimeObservation,
      recoveryTunnel: recoveryTunnelObservation!,
    });
  }
  const primaryRuntimeHealthy = canonicalRuntimeSafeForTargetedConnectorRecovery(localVerify);
  const primaryConnectorConfigured = Boolean(config.primaryConnectorService);
  const primaryConnectorLocalFailed = verified.probes.primary_connector_local?.ok === false;
  const primaryConnectorCapacityFailed = connectorCapacityRecoveryRecommended(verified);
  const primaryPublicTunnel = configuredPrimaryPublicTunnel(config);
  const primaryPublicTransportManaged = Boolean(primaryPublicTunnel);
  const primaryTunnelControlPlaneOnlyDegradation = isPrimaryTunnelControlPlaneOnlyDegradation(
    verified.probes.primary_tunnel_runtime,
    verified.probes.external_mcp_http?.ok === true &&
      verified.probes.primary_connector_ready?.ok === true &&
      verified.probes.primary_connector_local?.ok === true,
  );
  const primaryPublicTransportFailed = Boolean(
    primaryRuntimeHealthy &&
      !primaryConnectorCapacityFailed &&
      ((primaryPublicTunnel?.platform === 'openai-secure-tunnel' &&
        verified.probes.primary_tunnel_runtime?.ok === false &&
        !primaryTunnelControlPlaneOnlyDegradation) ||
        (Boolean(config.publicMcpUrl) &&
          (verified.probes.external_mcp_http?.ok === false || verified.probes.primary_connector_ready?.ok === false))),
  );
  const primaryConnectorFailed = Boolean(
    primaryConnectorConfigured &&
      primaryRuntimeHealthy &&
      (primaryConnectorLocalFailed ||
        primaryConnectorCapacityFailed ||
        (primaryPublicTransportManaged &&
          managedPrimaryTransportNeedsConnectorRepair(
            primaryPublicTransportFailed,
            verified.probes.primary_tunnel_runtime,
          ))),
  );
  if (primaryRuntimeHealthy && !primaryConnectorFailed && !primaryPublicTransportFailed && recoveryHealthy) {
    const stable = recordWatchdogRuntimeHealthy(
      scopeWatchdogStateToRuntimeRelease(scopedPrior, verified.releases.active),
      now,
      watchdogRuntimeRestartBudgetStableMs(config),
    );
    const state: WatchdogState = {
      ...stable,
      failures: 0,
      firstFailureAt: undefined,
      runtimeRecoveryFailures: 0,
      runtimeRecoveryLastAttemptAt: undefined,
      publicTunnelFailures: 0,
      publicTunnelFirstFailureAt: undefined,
      publicTunnelRepairFailures: 0,
      primaryConnectorFailures: 0,
      primaryConnectorFirstFailureAt: undefined,
      primaryConnectorRestartAttempts: 0,
      primaryConnectorRestartFailures: 0,
      primaryConnectorRestartLastAttemptAt: undefined,
      recoveryGatewayRestartUsed: false,
      lastFullVerifyAt,
      lastDecision: 'healthy',
      lastReason: 'primary runtime and standalone Recovery verification passed',
    };
    return {
      state,
      decision: { action: 'healthy', reason: 'primary runtime and standalone Recovery verification passed' },
      verify: verified,
    };
  }
  if (primaryRuntimeHealthy && !primaryConnectorFailed && primaryPublicTransportFailed && recoveryHealthy) {
    const reason = primaryPublicTransportManaged
      ? 'primary public transport is unavailable but no safely repairable primary Connector path was established'
      : 'primary public transport is unavailable while the local Connector is healthy, but no managed primary public tunnel is configured; external transport repair is required';
    const state: WatchdogState = {
      ...recordWatchdogRuntimeHealthy(
        scopeWatchdogStateToRuntimeRelease(scopedPrior, verified.releases.active),
        now,
        watchdogRuntimeRestartBudgetStableMs(config),
      ),
      failures: scopedPrior.failures + 1,
      firstFailureAt: scopedPrior.firstFailureAt ?? now,
      primaryConnectorFailures: 0,
      primaryConnectorFirstFailureAt: undefined,
      lastFullVerifyAt,
      lastDecision: 'degraded',
      lastReason: reason,
    };
    return { state, decision: { action: 'degraded', reason }, verify: verified };
  }
  const publicTunnelFailed = isExternalTunnelFailure(config, verified, localVerify);
  const evidenceClasses = Object.entries(localVerify.probes)
    .filter(([name, value]) => !name.startsWith('recovery_') && !value.ok)
    .map(([name]) => (name.startsWith('mcp') ? 'mcp' : name.startsWith('active') ? 'gateway' : name));
  if (!localVerify.runtime.ok) evidenceClasses.push('runtime');
  const activeKnownGood = Boolean(matchingKnownGood(config, verified.releases.active));
  const previousKnownGood = Boolean(matchingKnownGood(config, verified.releases.previous));
  const budgetPrior = primaryRuntimeHealthy
    ? recordWatchdogRuntimeHealthy(
        scopeWatchdogStateToRuntimeRelease(scopedPrior, verified.releases.active),
        now,
        watchdogRuntimeRestartBudgetStableMs(config),
      )
    : scopedPrior;
  const state: WatchdogState = publicTunnelFailed
    ? {
        ...budgetPrior,
        lastFullVerifyAt,
        failures: budgetPrior.failures + 1,
        firstFailureAt: budgetPrior.firstFailureAt ?? now,
        publicTunnelFailures: (budgetPrior.publicTunnelFailures ?? 0) + 1,
        publicTunnelFirstFailureAt: budgetPrior.publicTunnelFirstFailureAt ?? now,
        primaryConnectorFailures: 0,
        primaryConnectorFirstFailureAt: undefined,
      }
    : primaryConnectorFailed
      ? {
          ...budgetPrior,
          lastFullVerifyAt,
          failures: budgetPrior.failures + 1,
          firstFailureAt: budgetPrior.firstFailureAt ?? now,
          publicTunnelFailures: 0,
          publicTunnelFirstFailureAt: undefined,
          primaryConnectorFailures: (budgetPrior.primaryConnectorFailures ?? 0) + 1,
          primaryConnectorFirstFailureAt: budgetPrior.primaryConnectorFirstFailureAt ?? now,
        }
      : {
          ...budgetPrior,
          lastFullVerifyAt,
          failures: budgetPrior.failures + 1,
          firstFailureAt: budgetPrior.firstFailureAt ?? now,
          publicTunnelFailures: 0,
          publicTunnelFirstFailureAt: undefined,
          primaryConnectorFailures: 0,
          primaryConnectorFirstFailureAt: undefined,
        };
  if (!primaryRuntimeHealthy) state.runtimeHealthySince = undefined;
  const primaryConfig = configuredPrimaryRuntimeService(config);
  const decision = decideWatchdog({
    ...state,
    nowMs: now,
    evidenceClasses,
    activeKnownGood,
    previousKnownGood,
    primaryRuntimeFailed: !primaryRuntimeHealthy,
    runtimeMaximumRestartAttempts: primaryConfig.maximumRestartAttempts,
    runtimeRestartCooldownMs: primaryConfig.restartCooldownMs,
    runtimeMinimumFailures: primaryConfig.minimumFailures,
    runtimeMinimumFailureDurationMs: primaryConfig.minimumFailureDurationMs,
    runtimeRecoveryLastAttemptAt: state.runtimeRecoveryLastAttemptAt,
    runtimeRecoveryCooldownMs: primaryConfig.recoveryCooldownMs,
    recoveryGatewayFailed: verified.probes.recovery_gateway?.ok === false,
    primaryConnectorConfigured,
    primaryConnectorFailed,
    primaryConnectorFailures: state.primaryConnectorFailures,
    primaryConnectorFirstFailureAt: state.primaryConnectorFirstFailureAt,
    primaryConnectorRestartAttempts: state.primaryConnectorRestartAttempts,
    primaryConnectorMaximumRestartAttempts: config.primaryConnectorService?.maximumRestartAttempts,
    primaryConnectorRestartLastAttemptAt: state.primaryConnectorRestartLastAttemptAt,
    primaryConnectorRestartCooldownMs: config.primaryConnectorService?.restartCooldownMs,
    primaryConnectorMinimumFailures: config.primaryConnectorService?.minimumFailures,
    primaryConnectorMinimumFailureDurationMs: config.primaryConnectorService?.minimumFailureDurationMs,
    publicTunnelConfigured: Boolean(configuredRecoveryTunnel(config)),
    publicTunnelFailed,
    publicTunnelMinimumFailures: configuredRecoveryTunnel(config)?.minimumFailures,
    publicTunnelMinimumFailureDurationMs: configuredRecoveryTunnel(config)?.minimumFailureDurationMs,
  });
  if (
    config.installProfile !== 'self-healing' &&
    (decision.action === 'restart_primary_connector' ||
      decision.action === 'restart_primary_runtime' ||
      decision.action === 'rollback')
  ) {
    const profileDecision: WatchdogDecision = {
      action: 'degraded',
      reason: `Recovery install profile ${config.installProfile} permits only Recovery publication self-heal; ${decision.action} requires self-healing`,
    };
    state.lastDecision = profileDecision.action;
    state.lastReason = profileDecision.reason;
    return { state, decision: profileDecision, verify: verified };
  }
  state.lastDecision = decision.action;
  state.lastReason = decision.reason;
  if (decision.action === 'repair_public_tunnel') {
    const publicTunnelRepair = await repairPublicTunnel(config);
    const nextState = publicTunnelRepair.ok
      ? {
          ...state,
          failures: 0,
          publicTunnelFailures: 0,
          publicTunnelRepairFailures: 0,
          firstFailureAt: undefined,
          publicTunnelFirstFailureAt: undefined,
        }
      : { ...state, publicTunnelRepairFailures: (state.publicTunnelRepairFailures ?? 0) + 1 };
    return { state: nextState, decision, verify: verified, publicTunnelRepair };
  }
  if (decision.action === 'restart_recovery_gateway') {
    const recoveryGatewayRestart = await restartRecoveryGateway(config);
    return {
      state: { ...state, recoveryGatewayRestartUsed: true },
      decision,
      verify: verified,
      recoveryGatewayRestart,
    };
  }
  if (decision.action === 'restart_primary_connector') {
    const primaryConnectorRestart = await restartPrimaryConnector(config, {
      requestId: `watchdog:restart_primary_connector:${now}`,
    });
    const attempts = (state.primaryConnectorRestartAttempts ?? 0) + (primaryConnectorRestart.attempted ? 1 : 0);
    const nextState: WatchdogState = primaryConnectorRestart.ok
      ? {
          ...state,
          failures: 0,
          firstFailureAt: undefined,
          primaryConnectorFailures: 0,
          primaryConnectorFirstFailureAt: undefined,
          primaryConnectorRestartAttempts: 0,
          primaryConnectorRestartFailures: 0,
          primaryConnectorRestartLastAttemptAt: now,
        }
      : {
          ...state,
          primaryConnectorRestartAttempts: attempts,
          primaryConnectorRestartFailures:
            (state.primaryConnectorRestartFailures ?? 0) + (primaryConnectorRestart.attempted ? 1 : 0),
          primaryConnectorRestartLastAttemptAt: now,
        };
    return { state: nextState, decision, verify: verified, primaryConnectorRestart };
  }
  if (decision.action === 'restart_primary_runtime') {
    const primaryRuntimeRestart = await restartPrimaryRuntime(config);
    const attempts = (state.runtimeRestartAttempts ?? 0) + (primaryRuntimeRestart.attempted ? 1 : 0);
    const nextState: WatchdogState = primaryRuntimeRestart.ok
      ? {
          ...state,
          failures: 0,
          firstFailureAt: undefined,
          runtimeRestartAttempts: attempts,
          runtimeRestartFailures: state.runtimeRestartFailures ?? 0,
          runtimeRestartLastAttemptAt: now,
          runtimeHealthySince: undefined,
        }
      : {
          ...state,
          runtimeRestartAttempts: attempts,
          runtimeRestartFailures: (state.runtimeRestartFailures ?? 0) + 1,
          runtimeRestartLastAttemptAt: now,
        };
    return { state: nextState, decision, verify: verified, primaryRuntimeRestart };
  }
  if (decision.action === 'rollback') {
    const primaryRuntimeRecovery = await recoverPrimaryRuntime(
      config,
      'watchdog exhausted bounded primary Runtime restarts with sustained multi-signal failure',
    );
    const rollbackCommitted =
      primaryRuntimeRecovery.rollback?.ok === true && primaryRuntimeRecovery.rollback.noOp !== true;
    return {
      state: {
        ...state,
        rollbackUsed: state.rollbackUsed || rollbackCommitted,
        runtimeRestartAttempts: rollbackCommitted ? 0 : state.runtimeRestartAttempts,
        runtimeRestartFailures: rollbackCommitted ? 0 : state.runtimeRestartFailures,
        runtimeRestartLastAttemptAt: rollbackCommitted ? undefined : state.runtimeRestartLastAttemptAt,
        runtimeRecoveryFailures: primaryRuntimeRecovery.ok ? 0 : (state.runtimeRecoveryFailures ?? 0) + 1,
        runtimeRecoveryLastAttemptAt: now,
      },
      decision,
      verify: verified,
      primaryRuntimeRecovery,
      ...(primaryRuntimeRecovery.rollback ? { rollback: primaryRuntimeRecovery.rollback } : {}),
    };
  }
  if (decision.action === 'recovery_exhausted') {
    if (state.runtimeRestartBudgetExhaustedAt === undefined) {
      audit(config, 'primary_runtime_restart_budget_exhausted', {
        runtimeRestartBudgetIdentity: state.runtimeRestartBudgetIdentity,
        attempts: state.runtimeRestartAttempts ?? 0,
        maximumRestartAttempts: primaryConfig.maximumRestartAttempts ?? 3,
        activeKnownGood,
        previousKnownGood,
        evidenceClasses,
      });
    }
    return {
      state: { ...state, runtimeRestartBudgetExhaustedAt: state.runtimeRestartBudgetExhaustedAt ?? now },
      decision,
      verify: verified,
    };
  }
  return { state, decision, verify: verified };
}
