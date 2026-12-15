import { sleep } from './release-session-helpers';
import { createHash, randomUUID } from 'crypto';
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { createServer as createNetServer } from 'net';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { runtimeAuthorityFreeEnvironment } from '../shared/process-environment';
import { observeRuntimeStatus } from '../root/status';
import { loadRuntimeReleaseManifest } from '../root/release-manifest';
import type { RuntimeReleaseSourceState as ConfiguredRuntimeReleaseSourceState } from '../release/release-coordinator';
import { getRepository, selectRepositoryCheckout } from '../repositories/registry';
import {
  assertRuntimeReleaseExecutionCanaries,
  assertRuntimeReleaseFiles,
  runtimeReleaseTreeSha256,
  stageRuntimeReleaseFromCandidateSource,
  withRuntimeReleaseSourceSnapshot,
} from '../root/release-materialize';
import {
  prepareRuntimeReleaseDatabaseBackup,
  protectRuntimeReleaseAuthority,
  publishRuntimeRelease,
  readRuntimeReleaseAuthority,
  reconcileFailedRuntimeReleaseActivationAuthority,
  rollbackRuntimeReleaseWithResult,
  type RuntimeDatabaseRollbackDisposition,
  type RuntimeReleaseAuthority,
} from '../root/release-store';
import type { RuntimeReleaseManifest } from '../root/types';
import {
  migrateStoppedRepoLocalControllerHomeStorage,
  repoLocalControllerHomeStorageNeedsMigration,
  rollbackStoppedRepoLocalControllerHomeStorage,
  type ControllerHomeStorageMigration,
} from '../../effects/controller-home';
import {
  readReleaseSession,
  recordReleaseSessionTransaction,
  releaseSessionSourceRepositoryId,
  type ReleaseSession,
  type ReleaseSessionStableRelease,
} from '../release/release-session';
import {
  audit,
  command,
  recoveryCommandPath,
  type RecoveryConfig,
  type RecoveryLock,
  type ReleaseEvidence,
  type RollbackResult,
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
  ConfiguredRuntimeActivationDependencies,
  ConfiguredRuntimeStageResult,
  PrimaryRuntimeRecoveryDependencies,
  ReleaseActivationCoreDeps,
  RuntimeReleaseActivationGuard,
  RuntimeReleaseSourceSelection,
} from './core-types';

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

export function runtimeBehaviorEquivalent(leftManifestPath: string, rightManifestPath: string): boolean {
  return runtimeBehaviorIdentity(leftManifestPath) === runtimeBehaviorIdentity(rightManifestPath);
}

export function validateRuntimeReleaseCandidate(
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

export function configuredRuntimeReleaseSourceStateImpl(
  deps: ReleaseActivationCoreDeps,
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

export async function allocateCandidateLoopbackPort(stablePort: number): Promise<number> {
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

export function stableReleaseSessionIdentity(
  config: RecoveryConfig,
  readAuthority: (cfg: RecoveryConfig) => RuntimeReleaseAuthority | undefined,
): ReleaseSessionStableRelease {
  const authority = readAuthority(config);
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

export function sameStableReleaseSessionIdentity(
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

export function assertStableReleaseSessionIdentityCurrent(
  config: RecoveryConfig,
  expected: ReleaseSessionStableRelease,
  readAuthority: (cfg: RecoveryConfig) => RuntimeReleaseAuthority | undefined,
): void {
  const actual = stableReleaseSessionIdentity(config, readAuthority);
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

export function candidateControllerHomeForSession(config: RecoveryConfig, sessionId: string): string {
  return join(dirname(resolve(config.controllerHome)), 'candidate-runtime-lanes', sessionId);
}

export function stageConfiguredRuntimeReleaseImpl(
  deps: ReleaseActivationCoreDeps,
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
