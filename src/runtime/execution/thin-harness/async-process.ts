import { runBoundedProcess, type BoundedProcessResult } from '../../shared/bounded-process';
export { runBoundedProcess, type BoundedProcessResult, type BoundedProcessOptions } from '../../shared/bounded-process';

export async function runBoundedGit(
  repoRoot: string,
  args: readonly string[],
  options: { timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
): Promise<BoundedProcessResult> {
  return runBoundedProcess('git', ['-C', repoRoot, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      CI: '1',
    },
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    signal: options.signal,
  });
}
