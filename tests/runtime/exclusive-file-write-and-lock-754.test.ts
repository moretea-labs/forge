import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  heavyCheckLockName,
  tryAcquireHeavyCheckLock,
} from '../../src/runtime/execution/process-runtime/heavy-check-lock';
import { readFileSnapshot, writeExclusiveFileSync } from '../../src/runtime/shared/file-lock';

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

describe('exclusive file write and heavy-check lock convergence (#754)', () => {
  test('writeExclusiveFileSync creates exclusively and rejects existing path with EEXIST', () => {
    const dir = makeTempDir('forge-excl-write-');
    const target = join(dir, 'claim.json');

    writeExclusiveFileSync(target, '{"ok":true}\n');
    expect(readFileSync(target, 'utf8')).toBe('{"ok":true}\n');

    let caughtCode: string | undefined;
    try {
      writeExclusiveFileSync(target, '{"ok":false}\n');
    } catch (error) {
      caughtCode = (error as NodeJS.ErrnoException).code;
    }
    expect(caughtCode).toBe('EEXIST');
    expect(readFileSync(target, 'utf8')).toBe('{"ok":true}\n');
  });

  test('writeExclusiveFileSync removes partial/empty file when writeContent throws', () => {
    const dir = makeTempDir('forge-excl-throw-');
    const target = join(dir, 'claim.json');

    expect(() =>
      writeExclusiveFileSync(target, 'payload', {
        writeContent: () => {
          throw new Error('INJECTED_WRITE_FAILURE');
        },
      }),
    ).toThrow('INJECTED_WRITE_FAILURE');

    expect(existsSync(target)).toBe(false);

    // Subsequent caller must succeed without hitting a poisoned empty file.
    writeExclusiveFileSync(target, 'recovered\n');
    expect(readFileSync(target, 'utf8')).toBe('recovered\n');
  });

  test('readFileSnapshot returns null for ENOENT and returns content + mtimeMs for existing files', () => {
    const dir = makeTempDir('forge-snapshot-');
    const missing = join(dir, 'missing.lock');
    expect(readFileSnapshot(missing)).toBeNull();

    const present = join(dir, 'present.lock');
    writeFileSync(present, 'hello\n', 'utf8');
    const snapshot = readFileSnapshot(present);
    expect(snapshot).not.toBeNull();
    expect(snapshot?.content).toBe('hello\n');
    expect(typeof snapshot?.mtimeMs).toBe('number');
    expect((snapshot?.mtimeMs ?? 0) > 0).toBe(true);
  });

  test('tryAcquireHeavyCheckLock enforces mutual exclusion and cleans up on mid-write failure', () => {
    const lockRoot = makeTempDir('forge-heavy-lock-');
    const checkId = 'typecheck';
    const lockPath = join(lockRoot, heavyCheckLockName(checkId));

    expect(() =>
      tryAcquireHeavyCheckLock(lockRoot, checkId, {
        writeContent: () => {
          throw new Error('HEAVY_LOCK_WRITE_BOOM');
        },
      }),
    ).toThrow('HEAVY_LOCK_WRITE_BOOM');
    expect(existsSync(lockPath)).toBe(false);

    const lease1 = tryAcquireHeavyCheckLock(lockRoot, checkId);
    expect(lease1).toBeDefined();
    expect(tryAcquireHeavyCheckLock(lockRoot, checkId)).toBeUndefined();

    const firstRecord = JSON.parse(readFileSync(lockPath, 'utf8')) as { lockId: string };
    lease1?.release();
    expect(existsSync(lockPath)).toBe(false);

    const lease2 = tryAcquireHeavyCheckLock(lockRoot, checkId);
    expect(lease2).toBeDefined();
    const secondRecord = JSON.parse(readFileSync(lockPath, 'utf8')) as { lockId: string };
    expect(secondRecord.lockId).not.toBe(firstRecord.lockId);
    lease2?.release();
  });

  test('tryAcquireHeavyCheckLock respects empty-lock grace window for in-flight creators', () => {
    const lockRoot = makeTempDir('forge-heavy-grace-');
    const checkId = 'lint';
    const lockPath = join(lockRoot, heavyCheckLockName(checkId));
    writeFileSync(lockPath, '', 'utf8');

    const lease = tryAcquireHeavyCheckLock(lockRoot, checkId, { emptyLockGraceMs: 5_000 });
    expect(lease).toBeUndefined();
    expect(existsSync(lockPath)).toBe(true);
  });

  test('tryAcquireHeavyCheckLock reclaims orphaned dead-PID and corrupt locks without clobbering replacements', () => {
    const lockRoot = makeTempDir('forge-heavy-stale-');
    const checkId = 'build';
    const lockPath = join(lockRoot, heavyCheckLockName(checkId));

    writeFileSync(
      lockPath,
      `${JSON.stringify({ lockId: 'dead', controllerPid: 99_999_999, checkId, createdAt: new Date(0).toISOString() })}\n`,
      'utf8',
    );
    const reclaimed = tryAcquireHeavyCheckLock(lockRoot, checkId);
    expect(reclaimed).toBeDefined();

    // Simulate external replacement before release/setChildPid.
    const foreignPayload = `${JSON.stringify({ lockId: 'foreign-owner', controllerPid: process.pid, checkId, createdAt: new Date().toISOString() })}\n`;
    writeFileSync(lockPath, foreignPayload, 'utf8');
    reclaimed?.setChildPid(12_345);
    reclaimed?.release();
    expect(readFileSync(lockPath, 'utf8')).toBe(foreignPayload);

    // Corrupt non-empty lock is reclaimed cleanly.
    writeFileSync(lockPath, '{corrupt', 'utf8');
    const afterCorrupt = tryAcquireHeavyCheckLock(lockRoot, checkId);
    expect(afterCorrupt).toBeDefined();
    afterCorrupt?.release();
  });
});
