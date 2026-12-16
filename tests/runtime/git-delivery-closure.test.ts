import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveGitDeliverySummary, parsePorcelainAheadBehind } from '../../src/runtime/projections/git-status-sampler';
import { buildRequirementBoard } from '../../src/runtime/control-plane/facade/requirement-board';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { writeJsonAtomic } from '../../src/runtime/shared/json-files';
import { repositoryControllerRoot } from '../../src/effects/controller-home';
import { execFileSync } from 'node:child_process';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('git delivery closure projection', () => {
  test('parses ahead/behind counts from git status porcelain branch header', () => {
    expect(parsePorcelainAheadBehind('## main...origin/main [ahead 31]\n')).toEqual({
      aheadCount: 31,
      behindCount: 0,
    });
    expect(parsePorcelainAheadBehind('## main...origin/main [ahead 3, behind 2]\n M a.ts\n')).toEqual({
      aheadCount: 3,
      behindCount: 2,
    });
    expect(parsePorcelainAheadBehind('## main...origin/main\n')).toEqual({
      aheadCount: 0,
      behindCount: 0,
    });
    expect(parsePorcelainAheadBehind('## main\n')).toEqual({
      aheadCount: 0,
      behindCount: 0,
    });
  });

  test('derives uncommitted, committed_unpushed, synced, and local_only delivery states', () => {
    const base = {
      branch: 'main',
      head: 'abc1234567890',
      upstream: 'origin/main',
      observedAt: '2026-12-16T09:00:00.000Z',
    };

    expect(
      deriveGitDeliverySummary({
        ...base,
        porcelain: '## main...origin/main [ahead 2]\n M src/a.ts\n',
        clean: false,
        staged: [],
        unstaged: ['src/a.ts'],
        untracked: [],
      }),
    ).toMatchObject({
      dirtyCount: 1,
      aheadCount: 2,
      behindCount: 0,
      deliveryState: 'uncommitted',
    });

    expect(
      deriveGitDeliverySummary({
        ...base,
        porcelain: '## main...origin/main [ahead 5]\n',
        clean: true,
        staged: [],
        unstaged: [],
        untracked: [],
      }),
    ).toMatchObject({
      dirtyCount: 0,
      aheadCount: 5,
      behindCount: 0,
      deliveryState: 'committed_unpushed',
    });

    expect(
      deriveGitDeliverySummary({
        ...base,
        porcelain: '## main...origin/main\n',
        clean: true,
        staged: [],
        unstaged: [],
        untracked: [],
      }),
    ).toMatchObject({
      dirtyCount: 0,
      aheadCount: 0,
      behindCount: 0,
      deliveryState: 'synced',
    });

    expect(
      deriveGitDeliverySummary({
        ...base,
        upstream: null,
        porcelain: '## main\n',
        clean: true,
        staged: [],
        unstaged: [],
        untracked: [],
      }),
    ).toMatchObject({
      dirtyCount: 0,
      aheadCount: 0,
      behindCount: 0,
      deliveryState: 'local_only',
    });
  });

  test('surfaces gitDelivery summary on buildRequirementBoard when a repo status sample exists', () => {
    const home = makeTempDir('forge-delivery-home-');
    const repoDir = makeTempDir('forge-delivery-repo-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    const repo = registerRepository({
      controllerHome: home,
      path: repoDir,
      displayName: 'Delivery Test Repo',
    });

    const sampleFile = join(
      repositoryControllerRoot(home, repo.repoId),
      'projections',
      'git-status',
      `${repo.activeCheckoutId}.json`,
    );
    writeJsonAtomic(sampleFile, {
      repoId: repo.repoId,
      checkoutId: repo.activeCheckoutId,
      observedAt: '2026-12-16T09:10:00.000Z',
      staleAgeMs: 0,
      sampleSource: 'live',
      sampledBy: 'caller',
      branch: 'main',
      head: '1234567890abcdef',
      upstream: 'origin/main',
      porcelain: '## main...origin/main [ahead 4]\n',
      shortStatus: '## main...origin/main [ahead 4]\n',
      staged: [],
      unstaged: [],
      untracked: [],
      clean: true,
    });

    const board = buildRequirementBoard({ controllerHome: home, repoId: repo.repoId });
    expect(board.gitDelivery).toEqual({
      branch: 'main',
      head: '1234567890abcdef',
      upstream: 'origin/main',
      dirtyCount: 0,
      aheadCount: 4,
      behindCount: 0,
      deliveryState: 'committed_unpushed',
      observedAt: '2026-12-16T09:10:00.000Z',
    });
  });
});
