import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { writeAtomicTextFile } from '../../src/runtime/shared/atomic-text-file';
import { writeJsonAtomic } from '../../src/runtime/shared/json-files';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-atomic-write-754-'));
  tempDirs.push(dir);
  return dir;
}

function collectRuntimeTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectRuntimeTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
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

    writeJsonAtomic(target, { ok: true, count: 1 }, { mode: 0o600, dirMode: 0o700 });
    writeJsonAtomic(target, { ok: true, count: 2 }, { mode: 0o600, dirMode: 0o700 });

    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ok: true, count: 2 });
    expect(readFileSync(target, 'utf8').endsWith('\n')).toBe(true);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'nested')).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(dir, 'nested'))).toEqual(['state.json']);
  });

  test('writeJsonAtomic supports compact single-line JSON output', () => {
    const dir = makeTempDir();
    const target = join(dir, 'lease.json');

    writeJsonAtomic(target, { pid: 42, ok: true }, { mode: 0o600, compact: true });
    expect(readFileSync(target, 'utf8')).toBe('{"pid":42,"ok":true}\n');
    expect(statSync(target).mode & 0o777).toBe(0o600);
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

  test('src/runtime has zero remaining hand-rolled writeFileSync + renameSync text/JSON atomic writers', () => {
    const repoRoot = resolve(import.meta.dir, '../..');
    const runtimeRoot = join(repoRoot, 'src/runtime');
    // Legitimate non-text atomic writers: binary CAS blob, binary git index restore, and staged release dir publish.
    const allowedBinaryCasPaths = new Set([
      'src/runtime/control-plane/persistence/cognition-store.ts',
      'src/runtime/repositories/structured-git.ts',
      'src/runtime/root/release-materialize.ts',
    ]);
    const violations: string[] = [];

    for (const filePath of collectRuntimeTsFiles(runtimeRoot)) {
      const rel = relative(repoRoot, filePath).replace(/\\/g, '/');
      if (rel.startsWith('src/runtime/shared/') || allowedBinaryCasPaths.has(rel)) continue;
      const lines = readFileSync(filePath, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i]!.includes('renameSync(')) continue;
        const windowText = lines.slice(Math.max(0, i - 8), Math.min(lines.length, i + 3)).join('\n');
        if (windowText.includes('writeFileSync(')) {
          violations.push(`${rel}:${i + 1}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
