import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupMutationLockPath, withBackupMutationLock } from '../../src/runtime/backup/restore-lock';
import {
  requestExplicitAuthorization,
  invalidateAuthorizationRequest,
  readAuthorizationRequest,
  resolveAuthorizationRequest,
} from '../../src/runtime/control-plane/governance/authorization';
import { withTokenOwnedFileLock } from '../../src/runtime/shared/file-lock';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Refs #754 shared token-owned file lock convergence', () => {
  test('acquires, exposes PID-prefixed token, and releases owned lock', () => {
    const dir = makeTempDir('forge-file-lock-');
    const lockPath = join(dir, 'nested', 'state.lock');
    let observedToken = '';

    const result = withTokenOwnedFileLock(
      lockPath,
      {
        retryMs: 5,
        maxWaitMs: 500,
        staleMs: 10_000,
        label: 'test',
        timeoutError: () => new Error('LOCK_TIMEOUT'),
      },
      () => {
        observedToken = readFileSync(lockPath, 'utf8');
        return 42;
      },
    );

    expect(result).toBe(42);
    expect(observedToken.startsWith(`${process.pid}:test:`)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  test('never unlinks a replacement foreign lock on release', () => {
    const dir = makeTempDir('forge-file-lock-foreign-');
    const lockPath = join(dir, 'state.lock');
    const foreignToken = '999999:foreign:token\n';

    withTokenOwnedFileLock(
      lockPath,
      {
        retryMs: 5,
        maxWaitMs: 500,
        staleMs: 10_000,
        timeoutError: () => new Error('LOCK_TIMEOUT'),
      },
      () => {
        writeFileSync(lockPath, foreignToken, 'utf8');
      },
    );

    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(foreignToken);
  });

  test('reclaims stale dead-PID lock and expired same-PID empty lock', () => {
    const dir = makeTempDir('forge-file-lock-stale-');
    const deadPidLock = join(dir, 'dead.lock');
    writeFileSync(deadPidLock, '99999999:dead:0\n', 'utf8');

    const deadResult = withTokenOwnedFileLock(
      deadPidLock,
      {
        retryMs: 5,
        maxWaitMs: 500,
        staleMs: 60_000,
        timeoutError: () => new Error('DEAD_LOCK_TIMEOUT'),
      },
      () => 'recovered-dead',
    );
    expect(deadResult).toBe('recovered-dead');
    expect(existsSync(deadPidLock)).toBe(false);

    const emptyLock = join(dir, 'empty.lock');
    writeFileSync(emptyLock, '', 'utf8');
    const oldTime = new Date(Date.now() - 5_000);
    utimesSync(emptyLock, oldTime, oldTime);

    const emptyResult = withTokenOwnedFileLock(
      emptyLock,
      {
        retryMs: 5,
        maxWaitMs: 500,
        staleMs: 200,
        timeoutError: () => new Error('EMPTY_LOCK_TIMEOUT'),
      },
      () => 'recovered-empty',
    );
    expect(emptyResult).toBe('recovered-empty');
    expect(existsSync(emptyLock)).toBe(false);
  });

  test('does not steal a live same-PID lock before staleMs expires', () => {
    const dir = makeTempDir('forge-file-lock-live-');
    const lockPath = join(dir, 'live.lock');
    writeFileSync(lockPath, `${process.pid}:live:active\n`, 'utf8');

    expect(() =>
      withTokenOwnedFileLock(
        lockPath,
        {
          retryMs: 5,
          maxWaitMs: 40,
          staleMs: 10_000,
          timeoutError: () => new Error('EXPECTED_LIVE_TIMEOUT'),
        },
        () => 'should-not-run',
      ),
    ).toThrow('EXPECTED_LIVE_TIMEOUT');
    expect(existsSync(lockPath)).toBe(true);
  });

  test('withBackupMutationLock preserves a replaced foreign lock on release', () => {
    const home = makeTempDir('forge-backup-lock-');
    const lockPath = backupMutationLockPath(home);
    const foreignToken = '999998:restore:foreign\n';

    withBackupMutationLock(home, 'export', () => {
      mkdirSync(join(home, 'backups'), { recursive: true });
      writeFileSync(lockPath, foreignToken, 'utf8');
    });

    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(foreignToken);
  });

  test('authorization request resolve vs invalidate serializes cleanly with shared lock', () => {
    const home = makeTempDir('forge-auth-lock-');
    const created = requestExplicitAuthorization({
      controllerHome: home,
      repositoryId: 'repo_test_754',
      requestKey: 'req-key-754',
      risk: 'local_command',
      command: ['echo', 'ok'],
      permissionSnapshotVersion: 3,
      humanSummary: 'Run echo ok',
      consequences: ['prints ok'],
      continuation: 'continue',
      sessionId: 'sess_1',
      principalId: 'principal_1',
    });

    const invalidated = invalidateAuthorizationRequest({
      controllerHome: home,
      repositoryId: 'repo_test_754',
      approvalRequestId: created.approvalRequestId,
      reason: 'policy changed',
    });
    expect(invalidated.status).toBe('invalidated');

    expect(() =>
      resolveAuthorizationRequest({
        controllerHome: home,
        repositoryId: 'repo_test_754',
        approvalRequestId: created.approvalRequestId,
        sessionId: 'sess_1',
        principalId: 'principal_1',
        permissionSnapshotVersion: 3,
        confirm: true,
      }),
    ).toThrow('APPROVAL_REQUEST_INVALIDATED');

    const reloaded = readAuthorizationRequest(home, 'repo_test_754', created.approvalRequestId);
    expect(reloaded.status).toBe('invalidated');
  });

  test('cleans up newly created lock file when token write throws midway', () => {
    const dir = makeTempDir('forge-file-lock-write-fail-');
    const lockPath = join(dir, 'poisoned.lock');

    expect(() =>
      withTokenOwnedFileLock(
        lockPath,
        {
          retryMs: 5,
          maxWaitMs: 200,
          staleMs: 10_000,
          timeoutError: () => new Error('SHOULD_NOT_TIMEOUT'),
          writeToken: () => {
            throw new Error('INJECTED_TOKEN_WRITE_FAILURE');
          },
        },
        () => 'unreachable',
      ),
    ).toThrow('INJECTED_TOKEN_WRITE_FAILURE');

    expect(existsSync(lockPath)).toBe(false);

    const recovered = withTokenOwnedFileLock(
      lockPath,
      {
        retryMs: 5,
        maxWaitMs: 200,
        staleMs: 10_000,
        timeoutError: () => new Error('RECOVERY_TIMEOUT'),
      },
      () => 'ok-after-failure',
    );
    expect(recovered).toBe('ok-after-failure');
    expect(existsSync(lockPath)).toBe(false);
  });

  test('serializes concurrent multi-process stale-lock steals without overlap or leak', async () => {
    const dir = makeTempDir('forge-file-lock-mp-');
    const lockPath = join(dir, 'shared.lock');
    const logPath = join(dir, 'events.log');
    const modulePath = join(process.cwd(), 'src/runtime/shared/file-lock.ts');
    writeFileSync(lockPath, '99999999:dead-owner:0:stale\n', 'utf8');

    const workerScript = `
      import { appendFileSync } from 'node:fs';
      import { withTokenOwnedFileLock } from ${JSON.stringify(modulePath)};
      const lockPath = process.argv[1];
      const logPath = process.argv[2];
      const id = process.argv[3];
      withTokenOwnedFileLock(
        lockPath,
        {
          retryMs: 5,
          maxWaitMs: 5000,
          staleMs: 60000,
          label: 'worker-' + id,
          timeoutError: () => new Error('MP_LOCK_TIMEOUT_' + id),
        },
        () => {
          appendFileSync(logPath, 'ENTER:' + id + '\\n', 'utf8');
          Bun.sleepSync(25);
          appendFileSync(logPath, 'EXIT:' + id + '\\n', 'utf8');
        },
      );
    `;

    const workerCount = 6;
    const procs = Array.from({ length: workerCount }, (_, index) =>
      Bun.spawn(['bun', '-e', workerScript, lockPath, logPath, String(index)], {
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );

    const results = await Promise.all(
      procs.map(async (proc) => ({
        exitCode: await proc.exited,
        stderr: await new Response(proc.stderr).text(),
      })),
    );
    for (const res of results) {
      expect(res.stderr).toBe('');
      expect(res.exitCode).toBe(0);
    }

    const lines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines.length).toBe(workerCount * 2);

    let activeHolder: string | null = null;
    const completed = new Set<string>();
    for (const line of lines) {
      const [event, id] = line.split(':');
      if (event === 'ENTER') {
        expect(activeHolder).toBeNull();
        activeHolder = id ?? null;
      } else if (event === 'EXIT') {
        expect(activeHolder).toBe(id ?? null);
        activeHolder = null;
        if (id) completed.add(id);
      } else {
        throw new Error(`Unexpected log line: ${line}`);
      }
    }
    expect(activeHolder).toBeNull();
    expect(completed.size).toBe(workerCount);
    expect(existsSync(lockPath)).toBe(false);
  });
});
