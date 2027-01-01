import { join, resolve } from 'node:path';
import { withTokenOwnedFileLock } from '../shared/file-lock';

const BACKUP_LOCK_RETRY_MS = 10;
const DEFAULT_BACKUP_LOCK_MAX_WAIT_MS = 2_000;
const DEFAULT_BACKUP_LOCK_STALE_MS = 60_000;

export function backupMutationLockPath(controllerHome: string): string {
  return join(resolve(controllerHome), 'backups', '.backup-mutation.lock');
}

export function withBackupMutationLock<T>(
  controllerHome: string,
  operation: 'export' | 'restore',
  fn: () => T,
  options?: { maxWaitMs?: number; staleMs?: number },
): T {
  const lockPath = backupMutationLockPath(controllerHome);
  const maxWaitMs = Math.max(0, options?.maxWaitMs ?? DEFAULT_BACKUP_LOCK_MAX_WAIT_MS);
  const staleMs = Math.max(100, options?.staleMs ?? DEFAULT_BACKUP_LOCK_STALE_MS);

  return withTokenOwnedFileLock(
    lockPath,
    {
      retryMs: BACKUP_LOCK_RETRY_MS,
      maxWaitMs,
      staleMs,
      label: operation,
      timeoutError: () =>
        new Error(`BACKUP_MUTATION_LOCK_BUSY: another backup ${operation} is in progress for ${resolve(controllerHome)}`),
    },
    fn,
  );
}
