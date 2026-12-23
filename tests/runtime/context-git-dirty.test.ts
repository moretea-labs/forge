import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  parseGitStatusPorcelainZ,
  readGitDirtySummary,
} from '../../adapters/mcp/runtime-gateway/context-git-dirty';

describe('parseGitStatusPorcelainZ', () => {
  test('parses renames, spaces, quotes, and non-ASCII paths accurately', () => {
    const raw = [
      ' M file with spaces.ts',
      'R  new "quoted" name.ts',
      'old name.ts',
      '?? 中文文件名.md',
      '',
    ].join('\0');
    expect(parseGitStatusPorcelainZ(raw)).toEqual({
      dirty: true,
      count: 3,
      files: ['file with spaces.ts', 'new "quoted" name.ts', '中文文件名.md'],
      truncated: false,
    });
  });
});

describe('readGitDirtySummary', () => {
  test('returns undefined for missing or non-git directories', () => {
    expect(readGitDirtySummary(undefined)).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), 'forge-git-dirty-nogit-'));
    try {
      expect(readGitDirtySummary(dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('reports clean repo, renames, special paths, and bounds preview to 20 entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-git-dirty-repo-'));
    try {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
      writeFileSync(join(dir, 'tracked.txt'), 'init\n');
      writeFileSync(join(dir, 'old name.txt'), 'rename me\n');
      execFileSync('git', ['add', 'tracked.txt', 'old name.txt'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

      expect(readGitDirtySummary(dir)).toEqual({
        dirty: false,
        count: 0,
        files: [],
        truncated: false,
      });

      writeFileSync(join(dir, 'tracked.txt'), 'modified\n');
      execFileSync('git', ['mv', 'old name.txt', 'new name.txt'], { cwd: dir });
      for (let i = 0; i < 23; i += 1) {
        writeFileSync(join(dir, `untracked-${i}.txt`), `${i}\n`);
      }

      const summary = readGitDirtySummary(dir);
      expect(summary?.dirty).toBe(true);
      expect(summary?.count).toBe(25);
      expect(summary?.files).toHaveLength(20);
      expect(summary?.truncated).toBe(true);
      expect(summary?.files).toContain('tracked.txt');
      expect(summary?.files).toContain('new name.txt');
      expect(summary?.files).not.toContain('old name.txt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
