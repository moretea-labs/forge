import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeAtomicTextFile } from '../../src/runtime/shared/atomic-text-file';
import { writeJsonAtomic } from '../../src/runtime/shared/json-files';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-atomic-write-754-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('atomic write convergence (#754)', () => {
  test('writeJsonAtomic creates parent dirs, writes JSON atomically, and leaves no temp files', () => {
    const dir = makeTempDir();
    const target = join(dir, 'nested', 'state.json');

    writeJsonAtomic(target, { ok: true, count: 1 }, { mode: 0o600 });
    writeJsonAtomic(target, { ok: true, count: 2 }, { mode: 0o600 });

    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ok: true, count: 2 });
    expect(readFileSync(target, 'utf8').endsWith('\n')).toBe(true);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'nested'))).toEqual(['state.json']);
  });

  test('writeJsonAtomic cleans up temp file and preserves original error when rename fails', () => {
    const dir = makeTempDir();
    const target = join(dir, 'target-is-dir');
    mkdirSync(target, { recursive: true });

    expect(() => writeJsonAtomic(target, { failing: true })).toThrow();
    expect(readdirSync(dir)).toEqual(['target-is-dir']);
  });

  test('writeAtomicTextFile creates private parent dirs and cleans up temp file on rename failure', () => {
    const dir = makeTempDir();
    const okTarget = join(dir, 'private', 'manifest.json');
    writeAtomicTextFile(okTarget, '{"hello":"world"}\n', 0o600);
    expect(readFileSync(okTarget, 'utf8')).toBe('{"hello":"world"}\n');
    expect(statSync(okTarget).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'private'))).toEqual(['manifest.json']);

    const badTarget = join(dir, 'bad-dir');
    mkdirSync(badTarget, { recursive: true });
    expect(() => writeAtomicTextFile(badTarget, 'nope\n', 0o600)).toThrow();
    expect(readdirSync(dir).sort()).toEqual(['bad-dir', 'private']);
  });
});
