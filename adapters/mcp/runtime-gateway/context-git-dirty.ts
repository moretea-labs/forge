import { execFileSync } from 'child_process';

const GIT_DIRTY_PREVIEW_LIMIT = 20;
const GIT_DIRTY_TIMEOUT_MS = 800;

export interface GitDirtySummary {
  dirty: boolean;
  count: number;
  files: string[];
  truncated: boolean;
}

export function parseGitStatusPorcelainZ(output: string): GitDirtySummary {
  const entries = output.split('\0');
  const files: string[] = [];
  let count = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const statusX = entry[0];
    const statusY = entry[1];
    const relPath = entry.slice(3);
    if (!relPath) continue;

    // In porcelain v1 -z, renames/copies emit a second NUL-delimited path (the source path).
    if (statusX === 'R' || statusY === 'R' || statusX === 'C' || statusY === 'C') {
      i += 1;
    }

    count += 1;
    if (files.length < GIT_DIRTY_PREVIEW_LIMIT) {
      files.push(relPath);
    }
  }

  return {
    dirty: count > 0,
    count,
    files,
    truncated: count > files.length,
  };
}

export function readGitDirtySummary(repoRoot: string | undefined): GitDirtySummary | undefined {
  if (!repoRoot?.trim()) return undefined;
  try {
    const output = execFileSync(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-z'],
      {
        cwd: repoRoot,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        timeout: GIT_DIRTY_TIMEOUT_MS,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    return parseGitStatusPorcelainZ(output);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const status = (error as { status?: number } | null)?.status;
    // Expected for missing directories or non-git directories (exit 128).
    if (code === 'ENOENT' || status === 128) {
      return undefined;
    }
    const reason = code || (typeof status === 'number' ? `exit_${status}` : 'unknown');
    console.warn(`[rh_context] git dirty summary unavailable (${reason}) for ${repoRoot}`);
    return undefined;
  }
}
