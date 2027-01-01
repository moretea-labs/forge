import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

const FILE_LOCK_WAIT_STATE = new Int32Array(new SharedArrayBuffer(4));

export interface TokenOwnedFileLockOptions {
  /** Retry interval in milliseconds when the lock is held. */
  retryMs: number;
  /** Maximum time to wait for lock acquisition before throwing. */
  maxWaitMs: number;
  /** Age threshold after which an abandoned/unowned lock may be reclaimed. */
  staleMs: number;
  /** Optional diagnostic label embedded in the lock token after the PID. */
  label?: string;
  /** Factory for the domain-specific timeout error. */
  timeoutError: () => Error;
  /** Optional internal hook for deterministic token-write failure injection tests. */
  writeToken?: (fd: number, content: string) => void;
}

interface LockSnapshot {
  content: string;
  mtimeMs: number;
}

function readLockSnapshot(lockPath: string): LockSnapshot | null {
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, constants.O_RDONLY);
    const content = readFileSync(fd, 'utf8');
    const mtimeMs = fstatSync(fd).mtimeMs;
    return { content, mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure on read-only snapshot handle.
      }
    }
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function isLockSnapshotStale(snapshot: LockSnapshot, staleMs: number): boolean {
  const pidText = snapshot.content.trim().split(':')[0] ?? '';
  const pid = Number.parseInt(pidText, 10);
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
    return !isPidAlive(pid);
  }
  return Date.now() - snapshot.mtimeMs >= staleMs;
}

function tryReclaimStaleLock(lockPath: string, expectedContent: string): void {
  try {
    const currentContent = readFileSync(lockPath, 'utf8');
    if (currentContent === expectedContent) {
      rmSync(lockPath, { force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // Best-effort reclaim; another contender may have replaced or removed it.
    }
  }
}

function writeFullSync(fd: number, content: string): void {
  const buffer = Buffer.from(content, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset);
    if (written <= 0) {
      throw new Error('FILE_LOCK_TOKEN_WRITE_FAILED');
    }
    offset += written;
  }
}

/**
 * Acquire an exclusive, token-owned advisory file lock via O_CREAT|O_EXCL.
 *
 * Guarantees:
 * - Failed token writes clean up the lock file created by this caller.
 * - Stale-lock reclamation re-checks the snapshot content before unlinking.
 * - Release only unlinks the lock file when its stored token matches ours.
 */
export function withTokenOwnedFileLock<T>(lockPath: string, options: TokenOwnedFileLockOptions, fn: () => T): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const retryMs = Math.max(1, options.retryMs);
  const maxWaitMs = Math.max(0, options.maxWaitMs);
  const staleMs = Math.max(100, options.staleMs);
  const deadline = Date.now() + maxWaitMs;
  const labelSegment = options.label ? `${options.label}:` : '';
  const lockToken = `${process.pid}:${labelSegment}${Date.now()}:${randomBytes(8).toString('hex')}\n`;

  let acquired = false;
  while (!acquired) {
    let createdFd: number | null = null;
    try {
      createdFd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      (options.writeToken ?? writeFullSync)(createdFd, lockToken);
      closeSync(createdFd);
      createdFd = null;
      acquired = true;
    } catch (error) {
      if (createdFd !== null) {
        try {
          closeSync(createdFd);
        } catch {
          // Ignore close cleanup failure.
        }
        try {
          rmSync(lockPath, { force: true });
        } catch {
          // Best-effort cleanup of the empty lock we just created.
        }
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

      const snapshot = readLockSnapshot(lockPath);
      if (snapshot === null) {
        continue;
      }
      if (isLockSnapshotStale(snapshot, staleMs)) {
        tryReclaimStaleLock(lockPath, snapshot.content);
        continue;
      }
      if (Date.now() >= deadline) {
        throw options.timeoutError();
      }
      Atomics.wait(FILE_LOCK_WAIT_STATE, 0, 0, retryMs);
    }
  }

  try {
    return fn();
  } finally {
    try {
      if (readFileSync(lockPath, 'utf8') === lockToken) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      // Lock was already removed or replaced; never unlink another owner's lock.
    }
  }
}
