import { createHash, randomUUID } from 'crypto';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { checkHostBuildCpu } from './host-build-admission';
import { controllerSystemRoot } from '../../../effects/controller-home';
import {
  acquireControllerLock,
  ControllerLockContentionError,
  readControllerLock,
  releaseControllerLock,
  withControllerLock,
  withControllerLockAsync,
} from '../../../effects/controller-locks';
import type { ResourceClaimSpec } from '../../execution/jobs/types';
import { readJsonFile, removeFile, writeJsonAtomic } from '../../shared/json-files';
import { markRepositoryProjectionDirty } from '../../projections/invalidation';
import { touchSchedulerWakeSignal } from '../../control-plane/global-scheduler/wake-signal';
import { claimsConflict, normalizeClaimPath } from '../claims/conflicts';
import { appendRuntimeEvent } from '../../evidence/event-ledger';
import {
  assertRuntimeMayWrite,
  assertRuntimeMayWriteOrThrow,
  getRuntimeWriteClaim,
  isRuntimeWriteFenceError,
} from '../../root/write-fence';
import type {
  ExecutionLease,
  LeaseAcquisitionOptions,
  LeaseAcquisitionResult,
  LeaseVisibility,
  ExecutionLeaseOwnerIdentity,
} from './types';

const SYNC_LEASE_INDEX_WAIT_MS = 2_000;
const SYNC_LEASE_INDEX_RETRY_MS = 10;
const SYNC_LEASE_INDEX_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

/**
 * Lease-index metadata is globally serialized only for its tiny JSON transaction.
 * Independent source Writers must wait out this lock collision rather than fail
 * their completed mutation during lease release.
 */
function withSynchronousLeaseIndexLock<T>(controllerHome: string, owner: string, operation: () => T): T {
  const key = { scope: 'global', resource: 'execution-leases' } as const;
  const deadline = Date.now() + SYNC_LEASE_INDEX_WAIT_MS;
  for (;;) {
    let lock: ReturnType<typeof acquireControllerLock>;
    try {
      lock = acquireControllerLock(controllerHome, key, owner, 10_000);
    } catch (error) {
      if (!(error instanceof ControllerLockContentionError)) throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          'LEASE_STORE_LOCK_TIMEOUT: ' +
            owner +
            ' could not acquire the short lease-index metadata lock within ' +
            SYNC_LEASE_INDEX_WAIT_MS +
            'ms: ' +
            error.message,
        );
      }
      Atomics.wait(SYNC_LEASE_INDEX_WAIT_BUFFER, 0, 0, Math.min(SYNC_LEASE_INDEX_RETRY_MS, Math.max(1, remaining)));
      continue;
    }

    try {
      return operation();
    } finally {
      releaseControllerLock(controllerHome, key, lock.lockId);
    }
  }
}

function leaseRoot(controllerHome: string, _repoId: string): string {
  // Concrete resource leases coordinate across the whole ForgeInstance. repoId
  // is provenance/filter metadata, never the storage partition.
  return join(controllerSystemRoot(controllerHome), 'execution-leases');
}
function activeRoot(controllerHome: string, repoId: string): string {
  return join(leaseRoot(controllerHome, repoId), 'active');
}
function leasePath(controllerHome: string, repoId: string, leaseId: string): string {
  return join(activeRoot(controllerHome, repoId), `${leaseId}.json`);
}
function counterPath(controllerHome: string, repoId: string, resourceKey: string): string {
  const hash = createHash('sha256').update(resourceKey).digest('hex');
  return join(leaseRoot(controllerHome, repoId), 'counters', `${hash}.json`);
}
function expired(lease: ExecutionLease): boolean {
  return Date.parse(lease.expiresAt) <= Date.now();
}

function currentManagedRuntimeClaim(controllerHome: string) {
  const fence = assertRuntimeMayWrite(undefined, controllerHome);
  if (!fence.allowed) return undefined;
  const current = getRuntimeWriteClaim();
  return current && !current.unmanaged ? current : undefined;
}

function fencedEphemeralOwner(lease: ExecutionLease, current: ReturnType<typeof getRuntimeWriteClaim>): boolean {
  if (lease.visibility !== 'ephemeral' || !lease.ownerIdentity || !current || current.unmanaged) return false;
  const ownerInstanceId = lease.ownerIdentity.controllerInstanceId?.trim();
  const ownerGeneration = lease.ownerIdentity.controllerGeneration?.trim();
  if (!ownerInstanceId || !ownerGeneration || ownerGeneration === 'unbound') return false;
  return ownerInstanceId !== current.runtimeInstanceId;
}

function validateClaimScopes(repoId: string, claims: ResourceClaimSpec[]): void {
  const checkoutIds = new Set<string>();
  for (const claim of claims) {
    const claimRepoId = claim.repoId?.trim();
    const checkoutId = claim.checkoutId?.trim();
    if (claimRepoId && claimRepoId !== repoId) {
      throw new Error(`LEASE_REPOSITORY_SCOPE_MISMATCH: expected ${repoId}, received ${claimRepoId}`);
    }
    if (checkoutId) checkoutIds.add(checkoutId);
  }
  if (checkoutIds.size > 1) throw new Error('LEASE_CHECKOUT_SCOPE_AMBIGUOUS');
}

function ownerIdentityDigest(identity: ExecutionLeaseOwnerIdentity): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        identity.repositoryId,
        identity.checkoutId,
        identity.worktreeId,
        identity.branch,
        identity.principalId,
        identity.controllerInstanceId,
        identity.controllerGeneration,
      ]),
    )
    .digest('hex');
}

function normalizedOwnerIdentity(
  repoId: string,
  ownerJobId: string,
  claims: ResourceClaimSpec[],
  provided?: ExecutionLeaseOwnerIdentity,
): ExecutionLeaseOwnerIdentity {
  const claimCheckout = claims.find((claim) => claim.checkoutId?.trim())?.checkoutId?.trim();
  if (provided?.repositoryId !== undefined && provided.repositoryId !== repoId) {
    throw new Error(`LEASE_OWNER_REPOSITORY_MISMATCH: expected ${repoId}, received ${provided.repositoryId}`);
  }
  if (provided?.checkoutId && claimCheckout && provided.checkoutId !== claimCheckout) {
    throw new Error(`LEASE_OWNER_CHECKOUT_MISMATCH: claim ${claimCheckout}, owner ${provided.checkoutId}`);
  }
  const checkoutId = provided?.checkoutId?.trim() || claimCheckout || 'unscoped';
  return {
    repositoryId: repoId,
    checkoutId,
    worktreeId: provided?.worktreeId?.trim() || checkoutId,
    branch: provided?.branch?.trim() || 'unknown',
    principalId: provided?.principalId?.trim() || `owner:${ownerJobId}`,
    controllerInstanceId:
      provided?.controllerInstanceId?.trim() ||
      process.env.FORGE_RUNTIME_INSTANCE_ID?.trim() ||
      process.env.FORGE_WRITER_INSTANCE_ID?.trim() ||
      process.env.FORGE_DAEMON_INSTANCE_ID?.trim() ||
      `process:${process.pid}`,
    controllerGeneration:
      provided?.controllerGeneration?.trim() ||
      process.env.FORGE_RUNTIME_INCARNATION_GENERATION?.trim() ||
      process.env.FORGE_WRITER_GENERATION?.trim() ||
      process.env.FORGE_ACTIVE_RUNTIME_REVISION?.trim() ||
      'unbound',
  };
}

function nextFencingToken(controllerHome: string, repoId: string, resourceKey: string): number {
  const path = counterPath(controllerHome, repoId, resourceKey);
  const current = readJsonFile<{ value: number }>(path, { value: 0 });
  const value = Math.max(0, current.value) + 1;
  writeJsonAtomic(path, { value, resourceKey, updatedAt: new Date().toISOString() });
  return value;
}

function resolveSideEffects(
  options?: LeaseAcquisitionOptions,
  visibility?: LeaseVisibility,
): {
  visibility: LeaseVisibility;
  notifyScheduler: boolean;
  invalidateProjection: boolean;
  emitRuntimeEvent: boolean;
} {
  const vis = options?.visibility ?? visibility ?? 'durable';
  const ephemeral = vis === 'ephemeral';
  return {
    visibility: vis,
    notifyScheduler: options?.notifyScheduler ?? !ephemeral,
    invalidateProjection: options?.invalidateProjection ?? !ephemeral,
    emitRuntimeEvent: options?.emitRuntimeEvent ?? !ephemeral,
  };
}

function leaseLifecycleData(lease: ExecutionLease): Record<string, unknown> {
  return {
    ownerJobId: lease.ownerJobId,
    ownerIdentityDigest: lease.ownerIdentityDigest,
    checkoutId: lease.checkoutId,
    resourceKey: lease.resourceKey,
    mode: lease.mode,
    visibility: lease.visibility ?? 'durable',
    fencingToken: lease.fencingToken,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
    heartbeatAt: lease.heartbeatAt,
  };
}

function appendLeaseLifecycleEvent(
  controllerHome: string,
  lease: ExecutionLease,
  eventType: 'lease_acquired' | 'lease_released' | 'lease_expired' | 'lease_fenced' | 'lease_preempted',
  additionalData: Record<string, unknown> = {},
): void {
  appendRuntimeEvent(controllerHome, {
    repoId: lease.repoId,
    entityType: 'lease',
    entityId: lease.leaseId,
    eventType,
    requestId: lease.ownerJobId,
    correlationId: lease.ownerJobId,
    revision: lease.fencingToken,
    data: { ...leaseLifecycleData(lease), ...additionalData },
  });
}

/** Instrumentation counters for Thin Harness metrics (process-local). */
const leaseSideEffectMetrics = {
  durableAcquireEvents: 0,
  durableReleaseEvents: 0,
  projectionDirtyMarks: 0,
  schedulerWakes: 0,
  ephemeralAcquires: 0,
  ephemeralReleases: 0,
};

export function getLeaseSideEffectMetrics() {
  return { ...leaseSideEffectMetrics };
}

export function resetLeaseSideEffectMetrics(): void {
  leaseSideEffectMetrics.durableAcquireEvents = 0;
  leaseSideEffectMetrics.durableReleaseEvents = 0;
  leaseSideEffectMetrics.projectionDirtyMarks = 0;
  leaseSideEffectMetrics.schedulerWakes = 0;
  leaseSideEffectMetrics.ephemeralAcquires = 0;
  leaseSideEffectMetrics.ephemeralReleases = 0;
}

function listAllActiveLeases(controllerHome: string): ExecutionLease[] {
  const root = activeRoot(controllerHome, '__instance__');
  if (!existsSync(root)) return [];
  const currentRuntime = currentManagedRuntimeClaim(controllerHome);
  const leases: ExecutionLease[] = [];
  for (const name of readdirSync(root).filter((entry) => entry.endsWith('.json'))) {
    const path = join(root, name);
    try {
      const lease = readJsonFile<ExecutionLease>(path);
      if (!lease?.leaseId || !lease.repoId || !lease.resourceKey || !lease.ownerJobId) {
        throw new Error('required lease identity is missing');
      }
      if (expired(lease)) {
        appendLeaseLifecycleEvent(controllerHome, lease, 'lease_expired', { expiryReason: 'ttl_expired' });
        removeFile(path);
      } else if (fencedEphemeralOwner(lease, currentRuntime)) {
        appendLeaseLifecycleEvent(controllerHome, lease, 'lease_fenced', { fenceReason: 'runtime_instance_changed' });
        removeFile(path);
      } else {
        leases.push(lease);
      }
    } catch (error) {
      throw new Error(`LEASE_STORE_CORRUPT: ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return leases;
}

function listActiveLeasesUnlocked(controllerHome: string, repoId: string): ExecutionLease[] {
  return listAllActiveLeases(controllerHome).filter((lease) => lease.repoId === repoId);
}

export function listActiveLeases(controllerHome: string, repoId: string): ExecutionLease[] {
  return withControllerLock(
    controllerHome,
    { scope: 'global', resource: 'execution-leases' },
    `lease-list:${repoId}`,
    () => listActiveLeasesUnlocked(controllerHome, repoId),
    10_000,
  );
}

/** Instance-wide active leases across all repositories from the sole ExecutionLease store. */
export function listAllActiveExecutionLeases(controllerHome: string): ExecutionLease[] {
  return withControllerLock(
    controllerHome,
    { scope: 'global', resource: 'execution-leases' },
    'lease-list:all',
    () => listAllActiveLeases(controllerHome),
    10_000,
  );
}

/** Cross-repository ownership of one resource from the sole ExecutionLease store. */
export function listConflictingResourceLeases(controllerHome: string, resourceKey: string): ExecutionLease[] {
  return withControllerLock(
    controllerHome,
    { scope: 'global', resource: 'execution-leases' },
    `lease-list-resource:${resourceKey}`,
    () => listAllActiveLeases(controllerHome).filter((lease) => claimsConflict({ resourceKey, mode: 'write' }, lease)),
    10_000,
  );
}

/** Compatibility fence: Process admission still observes legacy repository source locks. */
function repositorySourceResourceKey(resourceKey: string): boolean {
  return /^(?:path:|git-index:|git-head:|git-ref:|git-refs:|git-worktrees:|repo-content:)/.test(resourceKey);
}

export function withRepositoryMutationExclusion<T>(
  controllerHome: string,
  repoId: string,
  owner: string,
  mutate: (leaseOwnerJobId?: string) => T,
  ttlMs?: number,
  mutationClaims?: ResourceClaimSpec[],
): T {
  // Every source mutation must declare claims from the canonical Resource
  // Claim Authority. Unknown scope is an operation-level error, never a
  // repository-wide lock or an implicit writer grant.
  if (mutationClaims === undefined) throw new Error('MUTATION_RESOURCE_CLAIMS_REQUIRED');
  if (mutationClaims.length === 0) return mutate();

  const leaseOwner = `editor:${owner}:${randomUUID()}`;
  const effects = {
    visibility: 'ephemeral' as const,
    notifyScheduler: false,
    invalidateProjection: false,
    emitRuntimeEvent: false,
  };
  // Preserve checkout placement from the exact resource keys so successor
  // session recovery does not mistake local source writers for "unscoped".
  const scopedClaims = mutationClaims.map((claim) => {
    const checkoutFromKey = /^(?:path|git-index|git-head):([^:]+)/.exec(claim.resourceKey)?.[1];
    if (claim.checkoutId && checkoutFromKey && claim.checkoutId !== checkoutFromKey) {
      throw new Error('LEASE_CHECKOUT_SCOPE_MISMATCH');
    }
    return {
      ...claim,
      repoId: claim.repoId ?? repoId,
      ...(claim.checkoutId || checkoutFromKey ? { checkoutId: claim.checkoutId ?? checkoutFromKey } : {}),
    };
  });
  const deadline = Date.now() + SYNC_LEASE_INDEX_WAIT_MS;
  let acquired: LeaseAcquisitionResult;
  for (;;) {
    acquired = acquireExecutionLeases(controllerHome, repoId, leaseOwner, scopedClaims, {
      ...effects,
      ttlMs: ttlMs ?? 60_000,
    });
    if (
      acquired.acquired ||
      acquired.blockers.length === 0 ||
      acquired.blockers.some((blocker) => blocker.resourceKey !== 'controller-lock')
    ) {
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    Atomics.wait(SYNC_LEASE_INDEX_WAIT_BUFFER, 0, 0, Math.min(SYNC_LEASE_INDEX_RETRY_MS, Math.max(1, remaining)));
  }
  if (!acquired.acquired) {
    const blocker = acquired.blockers[0];
    throw new Error(
      `REPOSITORY_PROCESS_LEASE_HELD: ${blocker?.resourceKey ?? 'unknown-resource'}` +
        ` owned by ${blocker?.ownerJobId ?? 'unknown-owner'}; refusing overlapping source mutation`,
    );
  }
  try {
    // Successor-HEAD reconciliation must recognize its own exact-path editor
    // lease, not mistake it for an unrelated active Writer (#713).
    return mutate(leaseOwner);
  } finally {
    releaseExecutionLeases(
      controllerHome,
      repoId,
      leaseOwner,
      acquired.leases.map((lease) => ({
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken,
        repoId: lease.repoId,
        checkoutId: lease.checkoutId,
        resourceKey: lease.resourceKey,
        ownerIdentityDigest: lease.ownerIdentityDigest,
      })),
      effects,
    );
  }
}

/** The same canonical resource lease authority for awaited worker-backed edit mutations. */
export async function withRepositoryMutationExclusionAsync<T>(
  controllerHome: string,
  repoId: string,
  owner: string,
  mutate: () => Promise<T>,
  ttlMs?: number,
  mutationClaims?: ResourceClaimSpec[],
): Promise<T> {
  // Async and synchronous edits use the same Resource Claim Authority. Unknown
  // scope is rejected at this operation; it never falls back to a repo lock.
  if (mutationClaims === undefined) throw new Error('MUTATION_RESOURCE_CLAIMS_REQUIRED');
  if (mutationClaims.length === 0) return await mutate();
  const supportedClaims = mutationClaims.every((claim) => {
    if (!claim.resourceKey.startsWith('path:')) {
      return /^(?:git-index:|git-head:|git-ref:|git-refs:)/.test(claim.resourceKey);
    }
    const match = /^path:([^:/]+):(.+)$/.exec(claim.resourceKey);
    return match !== null && normalizeClaimPath(match[2]!) !== null;
  });
  if (!supportedClaims) throw new Error('MUTATION_RESOURCE_CLAIMS_UNSUPPORTED');

  const leaseOwner = `editor:${owner}:${randomUUID()}`;
  const effects = {
    visibility: 'ephemeral' as const,
    notifyScheduler: false,
    invalidateProjection: false,
    emitRuntimeEvent: false,
  };
  const scopedClaims = mutationClaims.map((claim) => {
    const checkoutFromKey = /^(?:path|git-index|git-head):([^:]+)/.exec(claim.resourceKey)?.[1];
    if (claim.checkoutId && checkoutFromKey && claim.checkoutId !== checkoutFromKey) {
      throw new Error('LEASE_CHECKOUT_SCOPE_MISMATCH');
    }
    return {
      ...claim,
      repoId: claim.repoId ?? repoId,
      ...(claim.checkoutId || checkoutFromKey ? { checkoutId: claim.checkoutId ?? checkoutFromKey } : {}),
    };
  });
  const leaseTtlMs = Math.max(15_000, ttlMs ?? 60_000);
  const acquired = await acquireExecutionLeasesAsync(controllerHome, repoId, leaseOwner, scopedClaims, {
    ...effects,
    ttlMs: leaseTtlMs,
  });
  if (!acquired.acquired) {
    const blocker = acquired.blockers[0];
    throw new Error(
      `REPOSITORY_PROCESS_LEASE_HELD: ${blocker?.resourceKey ?? 'unknown-resource'}` +
        ` owned by ${blocker?.ownerJobId ?? 'unknown-owner'}; refusing overlapping source mutation`,
    );
  }
  const expected = acquired.leases.map((lease) => ({
    leaseId: lease.leaseId,
    fencingToken: lease.fencingToken,
    repoId: lease.repoId,
    checkoutId: lease.checkoutId,
    resourceKey: lease.resourceKey,
    ownerIdentityDigest: lease.ownerIdentityDigest,
  }));
  let renewalFailure: unknown;
  const heartbeat = setInterval(
    () => {
      if (renewalFailure) return;
      try {
        renewExecutionLeases(controllerHome, repoId, leaseOwner, leaseTtlMs, expected);
      } catch (error) {
        if (!(error instanceof ControllerLockContentionError)) renewalFailure = error;
      }
    },
    Math.max(1_000, Math.min(10_000, Math.trunc(leaseTtlMs / 3))),
  );
  heartbeat.unref?.();
  try {
    const result = await mutate();
    if (renewalFailure) throw renewalFailure;
    renewExecutionLeases(controllerHome, repoId, leaseOwner, leaseTtlMs, expected);
    return result;
  } finally {
    clearInterval(heartbeat);
    releaseExecutionLeases(controllerHome, repoId, leaseOwner, expected, effects);
  }
}

export function acquireExecutionLeases(
  controllerHome: string,
  repoId: string,
  ownerJobId: string,
  claims: ResourceClaimSpec[],
  ttlMsOrOptions: number | LeaseAcquisitionOptions = 30_000,
): LeaseAcquisitionResult {
  // Canonical Runtime fencing: passive or stale runtimes must not acquire leases.
  const fence = assertRuntimeMayWrite('renew_lease', controllerHome);
  if (!fence.allowed) {
    return {
      acquired: false,
      leases: [],
      blockers: [
        {
          resourceKey: 'runtime-authority',
          ownerJobId: 'runtime-fence',
          leaseId: fence.reason ?? 'runtime_fenced',
          mode: 'exclusive',
        },
      ],
    };
  }

  validateClaimScopes(repoId, claims);
  const options: LeaseAcquisitionOptions =
    typeof ttlMsOrOptions === 'number' ? { ttlMs: ttlMsOrOptions } : ttlMsOrOptions;
  const ttlMs = options.ttlMs ?? 30_000;
  const effects = resolveSideEffects(options);
  const ownerIdentity = normalizedOwnerIdentity(repoId, ownerJobId, claims, options.ownerIdentity);
  const identityDigest = ownerIdentityDigest(ownerIdentity);
  // Slow/unavailable host probes must not hold the shared lease-store lock.
  const buildPressure = claims.some((c) => c.resourceKey === 'host-service:ios-build' && c.mode !== 'read')
    ? checkHostBuildCpu()
    : undefined;

  try {
    return withControllerLock(
      controllerHome,
      { scope: 'global', resource: 'execution-leases' },
      `lease-acquire:${ownerJobId}`,
      () => {
        // Once an editor owns the physical repository lock, a new Process writer
        // must not publish a conflicting resource lease. The editor performs the
        // inverse check before touching bytes (under that same repository lock).
        if (
          claims.some((claim) => {
            if (claim.mode === 'read' || !repositorySourceResourceKey(claim.resourceKey)) return false;
            const exact = /^path:([^:]+):(.+)$/.exec(claim.resourceKey);
            // Exact validated paths arbitrate through the existing Lease store below.
            // A legacy checkout lock must not serialize independent source work.
            return !exact || exact[1] !== claim.checkoutId || normalizeClaimPath(exact[2]!) !== exact[2];
          })
        ) {
          const held = readControllerLock(controllerHome, { scope: 'repository', repoId });
          if (held) {
            return {
              acquired: false,
              leases: [],
              blockers: [
                {
                  resourceKey: 'repository-writer',
                  ownerJobId: held.owner,
                  leaseId: held.lockId,
                  mode: 'exclusive' as const,
                },
              ],
            };
          }
        }
        // A single atomic CPU pressure gate protects both direct Process and
        // iOS Plugin native builds; previous lease owners continue unchanged.
        if (buildPressure) {
          const pressure = buildPressure;
          if (!pressure.allowed)
            return {
              acquired: false,
              leases: [],
              blockers: [
                {
                  resourceKey: 'host-service:ios-build:cpu-pressure',
                  ownerJobId: 'host-capacity-governor',
                  leaseId: `cpu-${pressure.reason}-${pressure.ratio ?? 'unknown'}`,
                  mode: 'exclusive' as const,
                },
              ],
            };
        }
        const active = listAllActiveLeases(controllerHome).filter(
          (lease) => lease.ownerJobId !== ownerJobId || lease.repoId !== repoId,
        );
        const blockers = claims.flatMap((claim) =>
          active
            .filter((lease) => claimsConflict(claim, lease))
            .map((lease) => ({
              resourceKey: lease.resourceKey,
              ownerJobId: lease.ownerJobId,
              leaseId: lease.leaseId,
              mode: lease.mode,
              expiresAt: lease.expiresAt,
              ownerIdentityDigest: lease.ownerIdentityDigest,
            })),
        );
        if (blockers.length > 0) return { acquired: false, leases: [], blockers };
        const timestamp = new Date().toISOString();
        const expiresAt = new Date(Date.now() + Math.max(5_000, ttlMs)).toISOString();
        const leases = claims.map(
          (claim): ExecutionLease => ({
            schemaVersion: 1,
            leaseId: `LEASE-${Date.now()}-${randomUUID().slice(0, 8)}`,
            repoId,
            ...(claim.checkoutId?.trim() ? { checkoutId: claim.checkoutId.trim() } : {}),
            resourceKey: claim.resourceKey,
            mode: claim.mode,
            ownerJobId,
            ownerIdentity,
            ownerIdentityDigest: identityDigest,
            fencingToken: nextFencingToken(controllerHome, repoId, claim.resourceKey),
            acquiredAt: timestamp,
            expiresAt,
            heartbeatAt: timestamp,
            visibility: effects.visibility,
          }),
        );
        for (const lease of leases) {
          writeJsonAtomic(leasePath(controllerHome, repoId, lease.leaseId), lease);
          if (effects.emitRuntimeEvent) {
            appendLeaseLifecycleEvent(controllerHome, lease, 'lease_acquired');
            leaseSideEffectMetrics.durableAcquireEvents += 1;
          } else {
            leaseSideEffectMetrics.ephemeralAcquires += 1;
          }
        }
        if (leases.length > 0) {
          if (effects.invalidateProjection) {
            markRepositoryProjectionDirty(controllerHome, repoId, `leases-acquired:${ownerJobId}`);
            leaseSideEffectMetrics.projectionDirtyMarks += 1;
          }
          if (effects.notifyScheduler) {
            touchSchedulerWakeSignal(controllerHome, `leases-acquired:${ownerJobId}`);
            leaseSideEffectMetrics.schedulerWakes += 1;
          }
        }
        return { acquired: true, leases, blockers: [] };
      },
      10_000,
    );
  } catch (error) {
    if (error instanceof ControllerLockContentionError) {
      return {
        acquired: false,
        leases: [],
        blockers: [
          {
            resourceKey: 'controller-lock',
            ownerJobId: error.contention.existing?.owner ?? 'controller-lock',
            leaseId: error.contention.existing?.lockId ?? 'controller-lock-contention',
            mode: 'exclusive',
          },
        ],
      };
    }
    throw error;
  }
}

/**
 * Async plugin effects may queue briefly for the shared atomic lease-index lock.
 * A real resource/Writer conflict never retries here. Every attempt uses the
 * existing synchronous Lease authority; no provider effect is replayed.
 */
export async function acquireExecutionLeasesAsync(
  controllerHome: string,
  repoId: string,
  ownerJobId: string,
  claims: ResourceClaimSpec[],
  ttlMsOrOptions: number | LeaseAcquisitionOptions = 30_000,
): Promise<LeaseAcquisitionResult> {
  const deadline = performance.now() + 5_000;
  while (true) {
    const result = acquireExecutionLeases(controllerHome, repoId, ownerJobId, claims, ttlMsOrOptions);
    if (
      result.acquired ||
      result.blockers.length === 0 ||
      result.blockers.some((blocker) => blocker.resourceKey !== 'controller-lock')
    )
      return result;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return result;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(20, remaining)));
  }
}

export interface ExpectedLeaseRef {
  leaseId: string;
  fencingToken: number;
  repoId?: string;
  checkoutId?: string;
  resourceKey?: string;
  ownerIdentityDigest?: string;
}

function expectedLeaseMap(expected?: ExpectedLeaseRef[]): Map<string, ExpectedLeaseRef> | undefined {
  return expected ? new Map(expected.map((ref) => [ref.leaseId, ref])) : undefined;
}

function leaseMatchesExpected(lease: ExecutionLease, expected: ExpectedLeaseRef | undefined): boolean {
  if (!expected || expected.fencingToken !== lease.fencingToken) return false;
  if (expected.repoId && expected.repoId !== lease.repoId) return false;
  if (expected.checkoutId && expected.checkoutId !== lease.checkoutId) return false;
  if (expected.resourceKey && expected.resourceKey !== lease.resourceKey) return false;
  if (expected.ownerIdentityDigest && expected.ownerIdentityDigest !== lease.ownerIdentityDigest) return false;
  return true;
}

export function renewExecutionLeases(
  controllerHome: string,
  repoId: string,
  ownerJobId: string,
  ttlMs = 30_000,
  expected?: ExpectedLeaseRef[],
): ExecutionLease[] {
  try {
    assertRuntimeMayWriteOrThrow('renew_lease', controllerHome);
  } catch (error) {
    if (isRuntimeWriteFenceError(error)) throw error;
    /* unbound legacy */
  }
  return withControllerLock(
    controllerHome,
    { scope: 'global', resource: 'execution-leases' },
    `lease-renew:${ownerJobId}`,
    () => {
      const expectedRefs = expectedLeaseMap(expected);
      const timestamp = new Date().toISOString();
      const owned = listActiveLeasesUnlocked(controllerHome, repoId)
        .filter((lease) => lease.ownerJobId === ownerJobId)
        .filter((lease) => !expectedRefs || leaseMatchesExpected(lease, expectedRefs.get(lease.leaseId)));
      if (expectedRefs && owned.length !== expectedRefs.size) {
        throw new Error(`FENCING_TOKEN_STALE: ${ownerJobId} no longer owns the expected scoped lease set`);
      }
      return owned.map((lease) => {
        const next = { ...lease, heartbeatAt: timestamp, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
        writeJsonAtomic(leasePath(controllerHome, repoId, lease.leaseId), next);
        return next;
      });
    },
    10_000,
  );
}

export function releaseExecutionLeases(
  controllerHome: string,
  repoId: string,
  ownerJobId: string,
  expected?: ExpectedLeaseRef[],
  options?: Pick<
    LeaseAcquisitionOptions,
    'visibility' | 'notifyScheduler' | 'invalidateProjection' | 'emitRuntimeEvent'
  >,
): number {
  // Writer fencing: passive / fenced runtimes must not release leases belonging
  // to (or managed by) the active runtime, even if they still hold matching lease tokens.
  try {
    assertRuntimeMayWriteOrThrow('release_lease', controllerHome);
  } catch (error) {
    if (isRuntimeWriteFenceError(error)) throw error;
    /* unbound legacy */
  }
  return withSynchronousLeaseIndexLock(controllerHome, 'lease-release:' + ownerJobId, () => {
    const expectedRefs = expectedLeaseMap(expected);
    let releasedCount = 0;
    let visibility: LeaseVisibility = options?.visibility ?? 'durable';
    for (const lease of listActiveLeasesUnlocked(controllerHome, repoId)) {
      if (lease.ownerJobId !== ownerJobId) continue;
      if (expectedRefs && !leaseMatchesExpected(lease, expectedRefs.get(lease.leaseId))) continue;
      visibility = lease.visibility ?? visibility;
      appendLeaseLifecycleEvent(controllerHome, lease, 'lease_released', { releaseReason: 'explicit_release' });
      leaseSideEffectMetrics.durableReleaseEvents += 1;
      removeFile(leasePath(controllerHome, repoId, lease.leaseId));
      if (lease.visibility === 'ephemeral') leaseSideEffectMetrics.ephemeralReleases += 1;
      releasedCount += 1;
    }
    if (releasedCount > 0) {
      const effects = resolveSideEffects(options, visibility);
      if (effects.invalidateProjection) {
        markRepositoryProjectionDirty(controllerHome, repoId, `leases-released:${ownerJobId}`);
        leaseSideEffectMetrics.projectionDirtyMarks += 1;
      }
      if (effects.notifyScheduler) {
        touchSchedulerWakeSignal(controllerHome, `leases-released:${ownerJobId}`);
        leaseSideEffectMetrics.schedulerWakes += 1;
      }
    }
    return releasedCount;
  });
}

export interface LeasePreemptionResult {
  releasedCount: number;
  releasedLeases: ExecutionLease[];
}

/**
 * Preempt active execution leases held by a lower-priority task owner,
 * recording a durable lease_preempted receipt before deleting the lease files.
 */
export function preemptExecutionLeases(
  controllerHome: string,
  repoId: string,
  targetOwnerJobId: string,
  input: {
    preemptedByJobId: string;
    reason: string;
    expected?: ExpectedLeaseRef[];
    options?: Pick<
      LeaseAcquisitionOptions,
      'visibility' | 'notifyScheduler' | 'invalidateProjection' | 'emitRuntimeEvent'
    >;
  },
): LeasePreemptionResult {
  assertExecutionLeaseReleaseWritable(controllerHome);
  return withSynchronousLeaseIndexLock(controllerHome, `lease-preempt:${targetOwnerJobId}`, () => {
    const expectedRefs = expectedLeaseMap(input.expected);
    const releasedLeases: ExecutionLease[] = [];
    let visibility: LeaseVisibility = input.options?.visibility ?? 'durable';
    for (const lease of listActiveLeasesUnlocked(controllerHome, repoId)) {
      if (lease.ownerJobId !== targetOwnerJobId) continue;
      if (expectedRefs && !leaseMatchesExpected(lease, expectedRefs.get(lease.leaseId))) continue;
      visibility = lease.visibility ?? visibility;
      appendLeaseLifecycleEvent(controllerHome, lease, 'lease_preempted', {
        releaseReason: 'preempted',
        preemptedByJobId: input.preemptedByJobId,
        preemptionReason: input.reason,
      });
      leaseSideEffectMetrics.durableReleaseEvents += 1;
      removeFile(leasePath(controllerHome, repoId, lease.leaseId));
      if (lease.visibility === 'ephemeral') leaseSideEffectMetrics.ephemeralReleases += 1;
      releasedLeases.push(lease);
    }
    if (releasedLeases.length > 0) {
      const effects = resolveSideEffects(input.options, visibility);
      if (effects.invalidateProjection) {
        markRepositoryProjectionDirty(controllerHome, repoId, `leases-preempted:${targetOwnerJobId}`);
        leaseSideEffectMetrics.projectionDirtyMarks += 1;
      }
      if (effects.notifyScheduler) {
        touchSchedulerWakeSignal(controllerHome, `leases-preempted:${targetOwnerJobId}`);
        leaseSideEffectMetrics.schedulerWakes += 1;
      }
    }
    return {
      releasedCount: releasedLeases.length,
      releasedLeases,
    };
  });
}

// Writer fencing: a passive or fenced Runtime cannot release a lease owned by the active Runtime.
function assertExecutionLeaseReleaseWritable(controllerHome: string): void {
  try {
    assertRuntimeMayWriteOrThrow('release_lease', controllerHome);
  } catch (error) {
    if (isRuntimeWriteFenceError(error)) throw error;
    /* unbound legacy */
  }
}

function releaseExactExecutionLeasesUnlocked(
  controllerHome: string,
  repoId: string,
  ownerJobId: string,
  expected: ExpectedLeaseRef[],
  options?: Pick<
    LeaseAcquisitionOptions,
    'visibility' | 'notifyScheduler' | 'invalidateProjection' | 'emitRuntimeEvent'
  >,
): number {
  const expectedRefs = expectedLeaseMap(expected) ?? new Map<string, ExpectedLeaseRef>();
  if (expectedRefs.size !== expected.length) {
    throw new Error('LEASE_SET_INVALID: ' + ownerJobId + ' contains duplicate lease ids');
  }
  const owned = listActiveLeasesUnlocked(controllerHome, repoId).filter((lease) => lease.ownerJobId === ownerJobId);
  if (owned.length !== expectedRefs.size) {
    throw new Error(
      'LEASE_SET_MISMATCH: ' + ownerJobId + ' owns ' + owned.length + ' active leases, expected ' + expectedRefs.size,
    );
  }
  for (const lease of owned) {
    if (!leaseMatchesExpected(lease, expectedRefs.get(lease.leaseId))) {
      throw new Error('LEASE_SET_FENCE_MISMATCH: ' + ownerJobId + ' no longer owns ' + lease.leaseId);
    }
  }

  let releasedCount = 0;
  let visibility: LeaseVisibility = options?.visibility ?? 'durable';
  for (const lease of owned) {
    visibility = lease.visibility ?? visibility;
    appendLeaseLifecycleEvent(controllerHome, lease, 'lease_released', {
      releaseReason: 'explicit_release',
      exactSet: true,
    });
    leaseSideEffectMetrics.durableReleaseEvents += 1;
    removeFile(leasePath(controllerHome, repoId, lease.leaseId));
    if (lease.visibility === 'ephemeral') leaseSideEffectMetrics.ephemeralReleases += 1;
    releasedCount += 1;
  }
  if (releasedCount > 0) {
    const effects = resolveSideEffects(options, visibility);
    if (effects.invalidateProjection) {
      markRepositoryProjectionDirty(controllerHome, repoId, 'leases-released-exact:' + ownerJobId);
      leaseSideEffectMetrics.projectionDirtyMarks += 1;
    }
    if (effects.notifyScheduler) {
      touchSchedulerWakeSignal(controllerHome, 'leases-released-exact:' + ownerJobId);
      leaseSideEffectMetrics.schedulerWakes += 1;
    }
  }
  return releasedCount;
}

export function releaseExactExecutionLeases(
  controllerHome: string,
  repoId: string,
  ownerJobId: string,
  expected: ExpectedLeaseRef[],
  options?: Pick<
    LeaseAcquisitionOptions,
    'visibility' | 'notifyScheduler' | 'invalidateProjection' | 'emitRuntimeEvent'
  >,
): number {
  assertExecutionLeaseReleaseWritable(controllerHome);
  return withControllerLock(
    controllerHome,
    { scope: 'global', resource: 'execution-leases' },
    'lease-release-exact:' + ownerJobId,
    () => releaseExactExecutionLeasesUnlocked(controllerHome, repoId, ownerJobId, expected, options),
    10_000,
  );
}

/**
 * Async plugin-action cleanup waits briefly for the shared lease lock instead
 * of converting transient lock-list contention into an unknown provider effect.
 * The exact owner, lease set and fencing tokens are revalidated after acquisition;
 * provider dispatch is never retried here.
 */
export async function releaseExactExecutionLeasesAsync(
  controllerHome: string,
  repoId: string,
  ownerJobId: string,
  expected: ExpectedLeaseRef[],
  options?: Pick<
    LeaseAcquisitionOptions,
    'visibility' | 'notifyScheduler' | 'invalidateProjection' | 'emitRuntimeEvent'
  >,
): Promise<number> {
  assertExecutionLeaseReleaseWritable(controllerHome);
  return withControllerLockAsync(
    controllerHome,
    { scope: 'global', resource: 'execution-leases' },
    'lease-release-exact:' + ownerJobId,
    async () => releaseExactExecutionLeasesUnlocked(controllerHome, repoId, ownerJobId, expected, options),
  );
}

/**
 * Release only the exact active lease set owned by one terminal Process.
 *
 * Writer generation is deliberately not part of this authorization: a
 * controller restart changes that generation, while the terminal Process id
 * and durable lease fencing tokens remain stable. The caller must first prove
 * terminal Process state; this function proves exact owner/scope/token identity
 * atomically under the repository lock. Extra or changed leases fail closed.
 */
export function releaseTerminalProcessLeases(
  controllerHome: string,
  repoId: string,
  processId: string,
  expected: ExpectedLeaseRef[],
  options?: Pick<
    LeaseAcquisitionOptions,
    'visibility' | 'notifyScheduler' | 'invalidateProjection' | 'emitRuntimeEvent'
  >,
): number {
  const normalizedProcessId = processId.trim();
  if (!normalizedProcessId) throw new Error('TERMINAL_PROCESS_ID_REQUIRED');
  const ownerJobId = `process:${normalizedProcessId}`;
  return withControllerLock(
    controllerHome,
    { scope: 'global', resource: 'execution-leases' },
    `terminal-lease-release:${ownerJobId}`,
    () => {
      const expectedRefs = expectedLeaseMap(expected) ?? new Map<string, ExpectedLeaseRef>();
      if (expectedRefs.size !== expected.length) {
        throw new Error(`TERMINAL_PROCESS_LEASE_SET_INVALID: ${normalizedProcessId} contains duplicate lease ids`);
      }
      for (const ref of expected) {
        if (ref.repoId && ref.repoId !== repoId) {
          throw new Error(
            `TERMINAL_PROCESS_LEASE_SCOPE_MISMATCH: ${normalizedProcessId} references another repository`,
          );
        }
      }

      const owned = listActiveLeasesUnlocked(controllerHome, repoId).filter((lease) => lease.ownerJobId === ownerJobId);
      for (const lease of owned) {
        const ref = expectedRefs.get(lease.leaseId);
        if (!ref) {
          throw new Error(
            `TERMINAL_PROCESS_LEASE_SET_MISMATCH: ${normalizedProcessId} owns an unrecorded lease ${lease.leaseId}`,
          );
        }
        if (!leaseMatchesExpected(lease, ref)) {
          throw new Error(
            `TERMINAL_PROCESS_LEASE_FENCE_MISMATCH: ${normalizedProcessId} no longer owns the recorded lease ${lease.leaseId}`,
          );
        }
      }

      let releasedCount = 0;
      let visibility: LeaseVisibility = options?.visibility ?? 'durable';
      for (const lease of owned) {
        visibility = lease.visibility ?? visibility;
        appendLeaseLifecycleEvent(controllerHome, lease, 'lease_released', {
          releaseReason: 'explicit_release',
          terminalProcessId: normalizedProcessId,
        });
        removeFile(leasePath(controllerHome, repoId, lease.leaseId));
        leaseSideEffectMetrics.durableReleaseEvents += 1;
        if (lease.visibility === 'ephemeral') leaseSideEffectMetrics.ephemeralReleases += 1;
        releasedCount += 1;
      }
      if (releasedCount > 0) {
        const effects = resolveSideEffects(options, visibility);
        if (effects.invalidateProjection) {
          markRepositoryProjectionDirty(controllerHome, repoId, `terminal-leases-released:${ownerJobId}`);
          leaseSideEffectMetrics.projectionDirtyMarks += 1;
        }
        if (effects.notifyScheduler) {
          touchSchedulerWakeSignal(controllerHome, `terminal-leases-released:${ownerJobId}`);
          leaseSideEffectMetrics.schedulerWakes += 1;
        }
      }
      return releasedCount;
    },
    10_000,
  );
}

export function assertFencingToken(
  controllerHome: string,
  repoId: string,
  leaseId: string,
  fencingToken: number,
): ExecutionLease {
  return withControllerLock(
    controllerHome,
    { scope: 'global', resource: 'execution-leases' },
    `lease-assert:${leaseId}`,
    () => {
      const path = leasePath(controllerHome, repoId, leaseId);
      if (!existsSync(path)) throw new Error(`LEASE_EXPIRED: ${leaseId}`);
      const lease = readJsonFile<ExecutionLease>(path);
      if (lease.repoId !== repoId)
        throw new Error(`LEASE_REPOSITORY_SCOPE_MISMATCH: expected ${repoId}, received ${lease.repoId}`);
      if (expired(lease)) {
        appendLeaseLifecycleEvent(controllerHome, lease, 'lease_expired', { expiryReason: 'ttl_expired' });
        removeFile(path);
        throw new Error(`LEASE_EXPIRED: ${leaseId}`);
      }
      if (lease.fencingToken !== fencingToken) throw new Error(`FENCING_TOKEN_STALE: ${leaseId}`);
      return lease;
    },
    10_000,
  );
}
