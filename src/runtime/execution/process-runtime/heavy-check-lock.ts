import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../../effects/fs-transaction';
import { readFileSnapshot, writeExclusiveFileSync } from '../../shared/file-lock';
import { isProcessAlive } from '../../shared/process-tree';

export interface HeavyCheckLockRecord {
  lockId?: string;
  pid?: number;
  controllerPid?: number;
  childPid?: number;
  checkId: string;
  createdAt: string;
}

export interface HeavyCheckLease {
  setChildPid(pid: number): void;
  release(): void;
}

export interface HeavyCheckLockOptions {
  /** Optional internal hook for deterministic payload-write failure injection tests. */
  writeContent?: (fd: number, content: string) => void;
  /** Maximum bounded retry attempts on EEXIST/stale reclaim races. */
  maxAttempts?: number;
  /** Grace period (ms) before an empty lock file is treated as stale rather than in-flight. */
  emptyLockGraceMs?: number;
}

const DEFAULT_MAX_ATTEMPTS = 8;
const DEFAULT_EMPTY_LOCK_GRACE_MS = 200;

export function heavyCheckLockName(checkId: string): string {
  const identity = createHash('sha256').update(checkId).digest('hex').slice(0, 24);
  return `heavy-check-${identity}.lock`;
}

function isOwnerOrChildAlive(record: HeavyCheckLockRecord | undefined): boolean {
  if (!record) return false;
  const controllerPid = record.controllerPid ?? record.pid;
  const controllerAlive = typeof controllerPid === 'number' && controllerPid > 0 && isProcessAlive(controllerPid);
  const childAlive = typeof record.childPid === 'number' && record.childPid > 0 && isProcessAlive(record.childPid);
  return controllerAlive || childAlive;
}

/**
 * Attempt to acquire an exclusive, UUID-tokenized heavy-check lease lock.
 *
 * Guarantees:
 * - Failed writes after O_EXCL creation remove the empty file before rethrowing.
 * - Stale/orphaned lock reclamation re-reads on-disk content before unlinking.
 * - Bounded retry loop replaces unbounded recursion on concurrent contention.
 */
export function tryAcquireHeavyCheckLock(
  lockRoot: string,
  checkId: string,
  options: HeavyCheckLockOptions = {},
): HeavyCheckLease | undefined {
  const lockPath = join(lockRoot, heavyCheckLockName(checkId));
  mkdirSync(dirname(lockPath), { recursive: true });
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const emptyLockGraceMs = Math.max(0, options.emptyLockGraceMs ?? DEFAULT_EMPTY_LOCK_GRACE_MS);
  const lockId = `${process.pid}:${Date.now()}:${randomUUID()}:${checkId}`;
  const record: HeavyCheckLockRecord = {
    lockId,
    controllerPid: process.pid,
    checkId,
    createdAt: new Date().toISOString(),
  };

  let acquired = false;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      writeExclusiveFileSync(lockPath, `${JSON.stringify(record)}\n`, {
        writeContent: options.writeContent,
      });
      acquired = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const snapshot = readFileSnapshot(lockPath);
      if (snapshot === null) {
        continue;
      }
      let existing: HeavyCheckLockRecord | undefined;
      try {
        existing = JSON.parse(snapshot.content) as HeavyCheckLockRecord;
      } catch {
        existing = undefined;
      }
      if (!existing && snapshot.content.trim().length === 0 && Date.now() - snapshot.mtimeMs < emptyLockGraceMs) {
        // Another caller may still be between O_EXCL create and payload write.
        return undefined;
      }
      if (!existing || !isOwnerOrChildAlive(existing)) {
        try {
          if (readFileSync(lockPath, 'utf-8') === snapshot.content) {
            rmSync(lockPath, { force: true });
          }
        } catch (reclaimError) {
          if ((reclaimError as NodeJS.ErrnoException).code !== 'ENOENT') {
            // Another contender already replaced or removed the stale lock.
          }
        }
        continue;
      }
      return undefined;
    }
  }
  if (!acquired) return undefined;

  const ownsLock = (): boolean => {
    try {
      return (JSON.parse(readFileSync(lockPath, 'utf-8')) as HeavyCheckLockRecord).lockId === lockId;
    } catch {
      return false;
    }
  };
  return {
    setChildPid(pid: number): void {
      if (ownsLock()) atomicWriteFileSync(lockPath, `${JSON.stringify({ ...record, childPid: pid })}\n`);
    },
    release(): void {
      if (ownsLock()) rmSync(lockPath, { force: true });
    },
  };
}

export async function acquireHeavyCheckLock(
  lockRoot: string,
  checkId: string,
  maxWaitMs: number,
): Promise<HeavyCheckLease> {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  while (true) {
    const lease = tryAcquireHeavyCheckLock(lockRoot, checkId);
    if (lease) return lease;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for repository heavy-check lock before ${checkId}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
}
