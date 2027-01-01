import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listRepositories } from '../repositories/registry';

function errorText(scope: string, error: unknown): string {
  return `${scope}: ${error instanceof Error ? error.message : String(error)}`;
}

export function resolveWorktreeSourceRoot(worktreePath: string): string | undefined {
  const gitMarker = join(worktreePath, '.git');
  if (!existsSync(gitMarker)) return undefined;
  try {
    const stats = lstatSync(gitMarker);
    if (stats.isDirectory()) return undefined;
    const content = readFileSync(gitMarker, 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/i.exec(content);
    if (!match) return undefined;
    const gitDir = resolve(worktreePath, match[1].trim()).replace(/\\/g, '/');
    const marker = '/.git/worktrees/';
    const index = gitDir.lastIndexOf(marker);
    if (index <= 0) return undefined;
    return gitDir.slice(0, index);
  } catch {
    return undefined;
  }
}

export function removeOrphanWorktreeDirectory(path: string, errors: string[], relativePath: string): boolean {
  const sourceRoot = resolveWorktreeSourceRoot(path);
  if (sourceRoot) {
    try {
      execFileSync('git', ['-C', sourceRoot, 'worktree', 'remove', '--force', path], {
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 256 * 1024,
      });
      if (!existsSync(path)) return true;
    } catch {
      // Fall through to filesystem removal + prune.
    }
  }
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    errors.push(errorText(`worktree cleanup ${relativePath}`, error));
    return false;
  }
  if (sourceRoot) {
    try {
      execFileSync('git', ['-C', sourceRoot, 'worktree', 'prune', '--expire', 'now'], {
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 64 * 1024,
      });
    } catch {
      // Prune is best-effort; directory removal is the primary goal.
    }
  }
  return !existsSync(path);
}

export function pruneStaleRegisteredRepositoryWorktreeMetadata(
  controllerHome: string,
  errors: string[],
): { inspected: number; prunedRepositories: string[] } {
  let inspected = 0;
  const prunedRepositories: string[] = [];
  for (const repository of listRepositories(controllerHome)) {
    if (!repository.enabled || !existsSync(repository.canonicalRoot)) continue;
    inspected += 1;
    try {
      const before = execFileSync('git', ['-C', repository.canonicalRoot, 'worktree', 'list', '--porcelain'], {
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: 256 * 1024,
      });
      if (!/^prunable\s+/m.test(before)) continue;
      execFileSync('git', ['-C', repository.canonicalRoot, 'worktree', 'prune', '--expire', 'now'], {
        encoding: 'utf8',
        timeout: 30_000,
        maxBuffer: 128 * 1024,
      });
      const after = execFileSync('git', ['-C', repository.canonicalRoot, 'worktree', 'list', '--porcelain'], {
        encoding: 'utf8',
        timeout: 15_000,
        maxBuffer: 256 * 1024,
      });
      if (/^prunable\s+/m.test(after)) {
        errors.push(`git-worktree-metadata-prune ${repository.repoId}: stale metadata remains after prune`);
        continue;
      }
      prunedRepositories.push(repository.repoId);
    } catch (error) {
      errors.push(errorText(`git-worktree-metadata-prune ${repository.repoId}`, error));
    }
  }
  return { inspected, prunedRepositories: prunedRepositories.sort() };
}
