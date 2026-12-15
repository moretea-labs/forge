import { evaluateArchitectureCommitGuard } from '../../control-plane/facade/architecture-write-feedback';
import { runBoundedGit } from './async-process';
import { FAST_PATH_MAX_OUTPUT_BYTES } from './types';

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(String).filter(Boolean);
}

/**
 * Mechanical pre-commit architecture gate.
 * Rejects commits introducing or worsening architecture violations (including
 * changes introduced via external terminal or editor).
 */
export function assertArchitectureCommitAllowed(repoRoot: string, paths: string[]): void {
  if (paths.length === 0) return;
  const guard = evaluateArchitectureCommitGuard(repoRoot, paths);
  if (!guard.enforced || guard.allowed) return;
  const details = guard.violations
    .slice(0, 5)
    .map((v) => `${v.path} [${v.ruleId}]: ${v.message} (${v.remediation})`)
    .join(' | ');
  throw new Error(`ARCHITECTURE_GATE_BLOCKED: ${details}`);
}

export async function executeFastGitCommit(
  repoRoot: string,
  input: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const commitText = String(input.message ?? '').trim();
  if (!commitText) throw new Error('GIT_COMMIT_MESSAGE_REQUIRED: message is required');
  if (commitText.length > 4_000 || commitText.includes('\0')) {
    throw new Error('GIT_COMMIT_MESSAGE_INVALID: message is too long or contains a null byte');
  }
  const paths = [
    ...new Set((stringList(input.paths) ?? []).map((path) => path.trim().replace(/\\/g, '/')).filter(Boolean)),
  ].sort();
  if (paths.length > 200) throw new Error('GIT_PATHS_INVALID: at most 200 paths are allowed');
  const allowEmpty = input.allow_empty === true;

  let stage: Awaited<ReturnType<typeof runBoundedGit>> | undefined;
  if (paths.length > 0) {
    stage = await runBoundedGit(repoRoot, ['add', '--all', '--', ...paths], {
      timeoutMs,
      maxOutputBytes: FAST_PATH_MAX_OUTPUT_BYTES,
      signal,
    });
    if (stage.cancelled) throw new Error('CANCELLED: git add cancelled');
    if (stage.timedOut) throw new Error('GIT_STAGE_TIMEOUT: git add timed out');
    if (!stage.ok) throw new Error(`GIT_STAGE_FAILED: ${stage.stderr || `exit ${stage.exitCode}`}`);
  }

  const diffCheck = await runBoundedGit(repoRoot, ['diff', '--cached', '--quiet'], {
    timeoutMs,
    maxOutputBytes: 8_192,
    signal,
  });
  if (diffCheck.cancelled) throw new Error('CANCELLED: staged diff check cancelled');
  if (diffCheck.timedOut) throw new Error('GIT_DIFF_CHECK_TIMEOUT: staged diff check timed out');
  if (diffCheck.exitCode !== 0 && diffCheck.exitCode !== 1) {
    throw new Error(`GIT_DIFF_CHECK_FAILED: ${diffCheck.stderr || `exit ${diffCheck.exitCode}`}`);
  }
  if (diffCheck.exitCode === 0 && !allowEmpty) {
    throw new Error('GIT_NOTHING_STAGED: no staged changes to commit');
  }

  // Enforce architecture rules on all staged paths (or explicit paths) before creating the commit.
  const stagedNames = await runBoundedGit(
    repoRoot,
    ['diff', '--cached', '--name-only', ...(paths.length > 0 ? ['--', ...paths] : [])],
    { timeoutMs: Math.min(timeoutMs, 5_000), maxOutputBytes: 65_536, signal },
  );
  const pathsToGuard = stagedNames.ok
    ? stagedNames.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : paths;
  assertArchitectureCommitAllowed(repoRoot, pathsToGuard);

  const commitArgs = [
    'commit',
    '-m',
    commitText,
    ...(allowEmpty ? ['--allow-empty'] : []),
    ...(paths.length > 0 ? ['--only', '--', ...paths] : []),
  ];
  const commit = await runBoundedGit(repoRoot, commitArgs, {
    timeoutMs,
    maxOutputBytes: FAST_PATH_MAX_OUTPUT_BYTES,
    signal,
  });
  if (commit.cancelled) throw new Error('CANCELLED: git commit cancelled');
  if (commit.timedOut) throw new Error('GIT_COMMIT_TIMEOUT: git commit timed out');
  if (!commit.ok) throw new Error(`GIT_COMMIT_FAILED: ${commit.stderr || `exit ${commit.exitCode}`}`);

  const head = await runBoundedGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], {
    timeoutMs: Math.min(timeoutMs, 5_000),
    maxOutputBytes: 4_096,
    signal,
  });
  if (!head.ok) throw new Error(`GIT_COMMIT_VERIFY_FAILED: ${head.stderr || `exit ${head.exitCode}`}`);

  return {
    committed: true,
    head: head.stdout.trim(),
    paths,
    stage: stage
      ? {
          exitCode: stage.exitCode,
          stdout: stage.stdout,
          stderr: stage.stderr,
        }
      : undefined,
    commit: {
      exitCode: commit.exitCode,
      stdout: commit.stdout,
      stderr: commit.stderr,
    },
  };
}
