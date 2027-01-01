import { closeSync, constants, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';

const BACKUP_LOCK_WAIT_STATE = new Int32Array(new SharedArrayBuffer(4));
const BACKUP_LOCK_RETRY_MS = 10;
const DEFAULT_BACKUP_LOCK_MAX_WAIT_MS = 2_000;
const DEFAULT_BACKUP_LOCK_STALE_MS = 60_000;

export function backupMutationLockPath(controllerHome: string): string {
  return join(resolve(controllerHome), 'backups', '.backup-mutation.lock');
}

function isBackupLockStale(lockPath: string, staleMs: number): boolean {
  try {
    const content = readFileSync(lockPath, 'utf8').trim();
    const pid = Number.parseInt(content.split(':')[0] ?? '', 10);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs >= staleMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export function withBackupMutationLock<T>(
  controllerHome: string,
  operation: 'export' | 'restore',
  fn: () => T,
  options?: { maxWaitMs?: number; staleMs?: number },
): T {
  const backupsDir = join(resolve(controllerHome), 'backups');
  mkdirSync(backupsDir, { recursive: true });
  const lockPath = backupMutationLockPath(controllerHome);
  const maxWaitMs = Math.max(0, options?.maxWaitMs ?? DEFAULT_BACKUP_LOCK_MAX_WAIT_MS);
  const staleMs = Math.max(100, options?.staleMs ?? DEFAULT_BACKUP_LOCK_STALE_MS);
  const deadline = Date.now() + maxWaitMs;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        writeSync(fd, `${process.pid}:${operation}:${Date.now()}\n`);
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      if (isBackupLockStale(lockPath, staleMs)) {
        try {
          rmSync(lockPath, { force: true });
        } catch {
          /* retry race */
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`BACKUP_MUTATION_LOCK_BUSY: another backup ${operation} is in progress for ${resolve(controllerHome)}`);
      }
      Atomics.wait(BACKUP_LOCK_WAIT_STATE, 0, 0, BACKUP_LOCK_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    try {
      rmSync(lockPath, { force: true });
    } catch {
      /* best-effort unlock */
    }
  }
}
