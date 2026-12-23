import { execFileSync } from 'child_process';

const GIT_DIRTY_PREVIEW_LIMIT = 20;
const GIT_DIRTY_TIMEOUT_MS = 800;

export interface GitDirtySummary {
  dirty: boolean;
  count: number;
  files: string[];
  truncated: boolean;
}

export function readGitDirtySummary(repoRoot: string | undefined): GitDirtySummary | undefined {
  if (!repoRoot?.trim()) return undefined;
  try {
    const output = execFileSync('git', ['status', '--porcelain'], {
      cwd: repoRoot,
      timeout: GIT_DIRTY_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const files: string[] = [];
    let count = 0;
    for (const rawLine of output.split('\n')) {
      if (rawLine.length < 4) continue;
      let relPath = rawLine.slice(3).trim();
      const renameIdx = relPath.indexOf(' -> ');
      if (renameIdx >= 0) relPath = relPath.slice(renameIdx + 4).trim();
      if (relPath.startsWith('"') && relPath.endsWith('"')) {
        relPath = relPath.slice(1, -1);
      }
      if (!relPath) continue;
      count += 1;
      if (files.length < GIT_DIRTY_PREVIEW_LIMIT) {
        files.push(relPath);
      }
    }
    return { dirty: count > 0, count, files, truncated: count > files.length };
  } catch {
    return undefined;
  }
}
