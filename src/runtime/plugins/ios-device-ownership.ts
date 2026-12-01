import { randomUUID } from 'crypto';
import { join } from 'path';
import { controllerSystemRoot } from '../../effects/controller-home';
import type { ControllerLockRecord } from '../../effects/controller-locks';
import { iosPhysicalDeviceResourceKey } from '../resources/claims/conflicts';
import {
  acquireExecutionLeases,
  listConflictingResourceLeases,
  releaseExecutionLeases,
  renewExecutionLeases,
} from '../resources/leases/store';
import type { ExecutionLease } from '../resources/leases/types';

const IOS_DEVICE_LOCK_TTL_MS = 2 * 60 * 60_000;
const EPHEMERAL_LEASE_OPTIONS = {
  visibility: 'ephemeral' as const,
  notifyScheduler: false,
  invalidateProjection: false,
  emitRuntimeEvent: false,
};

export interface IosDeviceOwnershipResult {
  acquired: boolean;
  lock?: ControllerLockRecord;
  blocker?: Pick<ControllerLockRecord, 'lockId' | 'owner' | 'pid' | 'acquiredAt' | 'heartbeatAt' | 'expiresAt'>;
}

function deviceResourceKey(deviceIdentifier: string): string {
  const normalized = deviceIdentifier.trim().toUpperCase();
  if (!normalized) throw new Error('IOS_DEVICE_IDENTIFIER_REQUIRED');
  return iosPhysicalDeviceResourceKey(normalized);
}

function sessionOwner(repoId: string, interactionId: string): string {
  const repo = repoId.trim();
  const interaction = interactionId.trim();
  if (!repo || !interaction) throw new Error('IOS_DEVICE_OWNERSHIP_ID_REQUIRED');
  return `ios-device-session:${repo}:${interaction}`;
}

function leaseToLockRecord(controllerHome: string, lease: ExecutionLease): ControllerLockRecord {
  return {
    lockId: lease.leaseId,
    scope: 'global',
    resource: lease.resourceKey,
    owner: lease.ownerJobId,
    pid: process.pid,
    acquiredAt: lease.acquiredAt,
    heartbeatAt: lease.heartbeatAt,
    expiresAt: lease.expiresAt,
    path: join(controllerSystemRoot(controllerHome), 'execution-leases', 'active', `${lease.leaseId}.json`),
  };
}

function blockerFromLease(lease: ExecutionLease): NonNullable<IosDeviceOwnershipResult['blocker']> {
  return {
    lockId: lease.leaseId,
    owner: lease.ownerJobId,
    pid: process.pid,
    acquiredAt: lease.acquiredAt,
    heartbeatAt: lease.heartbeatAt,
    expiresAt: lease.expiresAt,
  };
}

// Use the hardware UDID as the single physical iPhone identity shared with XCTest.
// CoreDevice identifier is a transport-local locator, not the agent-device device id.
export function iosCoreDeviceOwnershipId(device: { identifier: string; udid?: string }): string {
  const udid = device.udid?.trim();
  if (!udid) throw new Error('IOS_DEVICE_UDID_REQUIRED');
  return udid;
}

export function ensureIosDeviceOwnership(
  controllerHome: string,
  repoId: string,
  interactionId: string,
  deviceIdentifier: string,
): IosDeviceOwnershipResult {
  const resourceKey = deviceResourceKey(deviceIdentifier);
  const owner = sessionOwner(repoId, interactionId);
  const conflicting = listConflictingResourceLeases(controllerHome, resourceKey);
  const owned = conflicting.find((lease) => lease.ownerJobId === owner && lease.repoId === repoId);
  if (owned) {
    const otherBlocker = conflicting.find((lease) => lease.leaseId !== owned.leaseId);
    if (otherBlocker) return { acquired: false, blocker: blockerFromLease(otherBlocker) };
    const renewed = renewExecutionLeases(controllerHome, repoId, owner, IOS_DEVICE_LOCK_TTL_MS, [
      {
        leaseId: owned.leaseId,
        fencingToken: owned.fencingToken,
        repoId: owned.repoId,
        resourceKey: owned.resourceKey,
        ownerIdentityDigest: owned.ownerIdentityDigest,
      },
    ]);
    return renewed[0] ? { acquired: true, lock: leaseToLockRecord(controllerHome, renewed[0]) } : { acquired: false };
  }
  if (conflicting.length > 0) {
    return { acquired: false, blocker: blockerFromLease(conflicting[0]!) };
  }

  const acquisition = acquireExecutionLeases(
    controllerHome,
    repoId,
    owner,
    [{ resourceKey, mode: 'exclusive' }],
    { ...EPHEMERAL_LEASE_OPTIONS, ttlMs: IOS_DEVICE_LOCK_TTL_MS },
  );
  if (acquisition.acquired && acquisition.leases[0]) {
    return { acquired: true, lock: leaseToLockRecord(controllerHome, acquisition.leases[0]) };
  }
  const firstBlocker = acquisition.blockers[0];
  if (!firstBlocker) return { acquired: false };
  const nowIso = new Date().toISOString();
  return {
    acquired: false,
    blocker: {
      lockId: firstBlocker.leaseId,
      owner: firstBlocker.ownerJobId,
      pid: process.pid,
      acquiredAt: nowIso,
      heartbeatAt: nowIso,
    },
  };
}

export function releaseIosDeviceOwnership(
  controllerHome: string,
  repoId: string,
  interactionId: string,
  deviceIdentifier: string,
): boolean {
  const resourceKey = deviceResourceKey(deviceIdentifier);
  const owner = sessionOwner(repoId, interactionId);
  const conflicting = listConflictingResourceLeases(controllerHome, resourceKey).filter(
    (lease) => lease.ownerJobId === owner && lease.repoId === repoId,
  );
  if (conflicting.length === 0) return false;
  const released = releaseExecutionLeases(
    controllerHome,
    repoId,
    owner,
    conflicting.map((lease) => ({
      leaseId: lease.leaseId,
      fencingToken: lease.fencingToken,
      repoId: lease.repoId,
      resourceKey: lease.resourceKey,
      ownerIdentityDigest: lease.ownerIdentityDigest,
    })),
    EPHEMERAL_LEASE_OPTIONS,
  );
  return released > 0;
}

export async function withIosDeviceTransientOwnership<T>(
  controllerHome: string,
  repoId: string,
  requestId: string,
  deviceIdentifier: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  const resourceKey = deviceResourceKey(deviceIdentifier);
  const owner = `ios-device-transient:${repoId}:${requestId}:${randomUUID().slice(0, 8)}`;
  const acquisition = acquireExecutionLeases(
    controllerHome,
    repoId,
    owner,
    [{ resourceKey, mode: 'exclusive' }],
    { ...EPHEMERAL_LEASE_OPTIONS, ttlMs: IOS_DEVICE_LOCK_TTL_MS },
  );
  if (!acquisition.acquired) {
    const blocker = acquisition.blockers[0];
    throw new Error(
      `IOS_DEVICE_LEASE_BUSY: ${resourceKey} is owned by ${blocker?.ownerJobId ?? 'another active session'}`,
    );
  }
  try {
    return await operation();
  } finally {
    releaseExecutionLeases(
      controllerHome,
      repoId,
      owner,
      acquisition.leases.map((lease) => ({
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken,
        repoId: lease.repoId,
        resourceKey: lease.resourceKey,
        ownerIdentityDigest: lease.ownerIdentityDigest,
      })),
      EPHEMERAL_LEASE_OPTIONS,
    );
  }
}
