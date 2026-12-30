import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RepositoryRecord } from '../../src/core/repository/types';
import {
  commitSelectedPaths,
  restoreSelectedPaths,
  stageSelectedPaths,
  unstageSelectedPaths,
} from '../../src/runtime/repositories/selected-path-actions';

const tempDirs: string[] = [];

function createTempFixture(): { controllerHome: string; repoRoot: string; repository: RepositoryRecord } {
  const root = mkdtempSync(join(tmpdir(), 'forge-git-stage-test-'));
  tempDirs.push(root);
  const controllerHome = join(root, 'controller');
  const repoRoot = join(root, 'repo');
  execFileSync('mkdir', ['-p', controllerHome, repoRoot]);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  writeFileSync(join(repoRoot, 'alpha.txt'), 'line 1\nline 2\n', 'utf8');
  writeFileSync(join(repoRoot, 'beta.txt'), 'beta 1\n', 'utf8');
  execFileSync('git', ['add', 'alpha.txt', 'beta.txt'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoRoot });
  const now = new Date().toISOString();
  const repository: RepositoryRecord = {
    schemaVersion: 1,
    repoId: 'repo_test_stage',
    displayName: 'stage-test',
    localRoot: repoRoot,
    canonicalRoot: repoRoot,
    activeCheckoutId: 'checkout_test_stage',
    checkouts: [
      {
        checkoutId: 'checkout_test_stage',
        localRoot: repoRoot,
        canonicalRoot: repoRoot,
        worktree: false,
        branch: 'main',
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      },
    ],
    defaultBranch: 'main',
    repositoryType: 'git',
    enabled: true,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    configurationPath: join(controllerHome, 'repo.json'),
    stateStorageStrategy: 'controller-home',
  };
  return { controllerHome, repoRoot, repository };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('selected-path git stage, unstage, selective staged_only commit, and >20KB restore', () => {
  test('stageSelectedPaths stages untracked and modified files, and unstageSelectedPaths reverses staging', () => {
    const { controllerHome, repoRoot, repository } = createTempFixture();
    writeFileSync(join(repoRoot, 'alpha.txt'), 'line 1\nline 2 modified\n', 'utf8');
    writeFileSync(join(repoRoot, 'new-file.txt'), 'hello untracked\n', 'utf8');

    const staged = stageSelectedPaths(controllerHome, repository, {
      paths: ['alpha.txt', 'new-file.txt'],
    });
    expect(staged.execution.ok).toBe(true);
    expect(staged.paths).toEqual(['alpha.txt', 'new-file.txt']);

    const cachedAfterStage = execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean)
      .sort();
    expect(cachedAfterStage).toEqual(['alpha.txt', 'new-file.txt']);

    const unstaged = unstageSelectedPaths(controllerHome, repository, {
      paths: ['alpha.txt', 'new-file.txt'],
    });
    expect(unstaged.execution.ok).toBe(true);
    expect(unstaged.paths).toEqual(['alpha.txt', 'new-file.txt']);

    const cachedAfterUnstage = execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    expect(cachedAfterUnstage).toBe('');
  });

  test('commitSelectedPaths with stagedOnly commits only staged content and preserves unstaged worktree edits', () => {
    const { controllerHome, repoRoot, repository } = createTempFixture();
    writeFileSync(join(repoRoot, 'alpha.txt'), 'line 1\nline 2 staged\n', 'utf8');
    stageSelectedPaths(controllerHome, repository, { paths: ['alpha.txt'] });
    writeFileSync(join(repoRoot, 'alpha.txt'), 'line 1\nline 2 staged\nline 3 unstaged\n', 'utf8');
    writeFileSync(join(repoRoot, 'beta.txt'), 'beta 1\nbeta unstaged\n', 'utf8');

    const result = commitSelectedPaths(controllerHome, repository, {
      paths: ['alpha.txt'],
      message: 'feat: commit staged alpha only',
      stagedOnly: true,
    });
    expect(result.commit.ok).toBe(true);
    expect(result.patchPaths).toEqual(['alpha.txt']);

    const committedAlpha = execFileSync('git', ['show', 'HEAD:alpha.txt'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(committedAlpha).toBe('line 1\nline 2 staged\n');

    expect(readFileSync(join(repoRoot, 'alpha.txt'), 'utf8')).toBe(
      'line 1\nline 2 staged\nline 3 unstaged\n',
    );
    const remainingWorktreeDiff = execFileSync('git', ['diff', '--', 'alpha.txt'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(remainingWorktreeDiff).toContain('+line 3 unstaged');
  });

  test('restoreSelectedPaths accepts expectedPatch larger than 20KB (up to 512KB)', () => {
    const { controllerHome, repoRoot, repository } = createTempFixture();
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const bigPayload =
      Array.from(
        { length: 600 },
        (_, i) => `added-line-${String(i).padStart(4, '0')}-${'x'.repeat(40)}`,
      ).join('\n') + '\n';
    writeFileSync(join(repoRoot, 'alpha.txt'), `line 1\nline 2\n${bigPayload}`, 'utf8');

    const patch = execFileSync('git', ['diff', '--', 'alpha.txt'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(patch.length).toBeGreaterThan(25_000);

    const restored = restoreSelectedPaths(controllerHome, repository, {
      paths: ['alpha.txt'],
      expectedHead: head,
      expectedBranch: 'main',
      expectedPatch: patch,
      confirmAuthorization: true,
    });
    expect(restored.error).toBeUndefined();
    expect(restored.execution?.ok).toBe(true);
    expect(readFileSync(join(repoRoot, 'alpha.txt'), 'utf8')).toBe('line 1\nline 2\n');
  });
});
