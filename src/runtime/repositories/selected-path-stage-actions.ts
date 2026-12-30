import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { capProcessOutput, redactProcessOutput } from '../../effects/process-runner';
import type { RepositoryRecord } from '../../core/repository/types';
import {
  executeRepositoryGitCommand,
  type RepositoryGitExecution,
} from './git-command-executor';

const MAX_STAGE_OUTPUT_BYTES = 512 * 1024;

function runStageGit(
  repository: RepositoryRecord,
  args: string[],
  maxOutputBytes = MAX_STAGE_OUTPUT_BYTES,
  options: { input?: string; env?: Record<string, string> } = {},
): { ok: boolean; exitCode: number; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-C', repository.canonicalRoot, ...args], {
    cwd: repository.canonicalRoot,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      CI: '1',
      ...options.env,
    },
    ...(options.input !== undefined ? { input: options.input } : {}),
    stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    maxBuffer: Math.max(maxOutputBytes, 1024 * 1024),
  });
  const stderr = [
    typeof result.stderr === 'string' ? result.stderr : '',
    result.error instanceof Error ? result.error.message : '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    ok: result.status === 0 && !result.error,
    exitCode: result.status ?? 1,
    stdout: capProcessOutput(redactProcessOutput(typeof result.stdout === 'string' ? result.stdout : ''), maxOutputBytes),
    stderr: capProcessOutput(redactProcessOutput(stderr), maxOutputBytes),
  };
}

function nulSeparatedPaths(output: string): string[] {
  return output
    .split('\0')
    .map((value) => value.trim())
    .filter(Boolean)
    .sort();
}

function patchPathInScope(path: string, selectedPaths: string[]): boolean {
  return selectedPaths.some((selected) => path === selected || path.startsWith(`${selected}/`));
}

export function executeStagePaths(
  controllerHome: string,
  repository: RepositoryRecord,
  paths: string[],
): { paths: string[]; execution: RepositoryGitExecution } {
  return {
    paths,
    execution: executeRepositoryGitCommand(controllerHome, repository, {
      args: ['add', '--all', '--', ...paths],
      authorization: 'explicit_user_request',
    }),
  };
}

export function executeUnstagePaths(
  controllerHome: string,
  repository: RepositoryRecord,
  paths: string[],
): { paths: string[]; execution: RepositoryGitExecution } {
  const headCheck = runStageGit(repository, ['rev-parse', '--verify', 'HEAD'], 16 * 1024);
  const hasHead = headCheck.ok && headCheck.stdout.trim().length > 0;
  return {
    paths,
    execution: executeRepositoryGitCommand(controllerHome, repository, {
      args: hasHead ? ['reset', 'HEAD', '--', ...paths] : ['rm', '--cached', '-r', '--ignore-unmatch', '--', ...paths],
      authorization: 'explicit_user_request',
    }),
  };
}

export function exactStagedIndexCandidate(
  repository: RepositoryRecord,
  baseHead: string,
  selectedPaths: string[],
  message: string,
): { candidateHead: string; paths: string[] } {
  const tempRoot = mkdtempSync(join(tmpdir(), 'forge-exact-staged-index-'));
  const indexPath = join(tempRoot, 'index');
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    const readTree = runStageGit(repository, ['read-tree', baseHead], 64 * 1024, { env });
    if (!readTree.ok) {
      throw new Error(`SELECTED_COMMIT_INDEX_INIT_FAILED: ${readTree.stderr || `exit ${readTree.exitCode}`}`);
    }
    const stagedEntries = runStageGit(
      repository,
      ['ls-files', '--stage', '-z', '--', ...selectedPaths],
      MAX_STAGE_OUTPUT_BYTES,
    );
    if (!stagedEntries.ok) {
      throw new Error(
        `SELECTED_COMMIT_STAGED_INDEX_READ_FAILED: ${stagedEntries.stderr || `exit ${stagedEntries.exitCode}`}`,
      );
    }
    const rawRecords = stagedEntries.stdout.split('\0').filter(Boolean);
    const presentPaths = new Set<string>();
    const indexInfoLines: string[] = [];
    for (const record of rawRecords) {
      const tabIndex = record.indexOf('\t');
      if (tabIndex <= 0) continue;
      const meta = record.slice(0, tabIndex);
      const path = record.slice(tabIndex + 1);
      if (!path) continue;
      presentPaths.add(path);
      indexInfoLines.push(`${meta}\t${path}`);
    }
    if (indexInfoLines.length > 0) {
      const applied = runStageGit(repository, ['update-index', '--index-info'], MAX_STAGE_OUTPUT_BYTES, {
        env,
        input: `${indexInfoLines.join('\n')}\n`,
      });
      if (!applied.ok) {
        throw new Error(`SELECTED_COMMIT_STAGED_INDEX_APPLY_FAILED: ${applied.stderr || `exit ${applied.exitCode}`}`);
      }
    }
    const headTreePaths = runStageGit(
      repository,
      ['ls-tree', '-r', '--name-only', '-z', baseHead, '--', ...selectedPaths],
      MAX_STAGE_OUTPUT_BYTES,
    );
    if (!headTreePaths.ok) {
      throw new Error(
        `SELECTED_COMMIT_HEAD_TREE_READ_FAILED: ${headTreePaths.stderr || `exit ${headTreePaths.exitCode}`}`,
      );
    }
    const deletedPaths = nulSeparatedPaths(headTreePaths.stdout).filter((path) => !presentPaths.has(path));
    if (deletedPaths.length > 0) {
      const removed = runStageGit(repository, ['update-index', '--force-remove', '--', ...deletedPaths], 128 * 1024, {
        env,
      });
      if (!removed.ok) {
        throw new Error(`SELECTED_COMMIT_STAGED_DELETE_FAILED: ${removed.stderr || `exit ${removed.exitCode}`}`);
      }
    }
    const names = runStageGit(
      repository,
      ['diff', '--cached', '--no-renames', '--name-only', '-z', baseHead, '--'],
      128 * 1024,
      { env },
    );
    if (!names.ok) {
      throw new Error(`SELECTED_COMMIT_SCOPE_READ_FAILED: ${names.stderr || `exit ${names.exitCode}`}`);
    }
    const paths = nulSeparatedPaths(names.stdout);
    if (paths.length === 0) throw new Error('GIT_NOTHING_STAGED: selected paths contain no staged changes to commit');
    const outOfScope = paths.filter((path) => !patchPathInScope(path, selectedPaths));
    if (outOfScope.length > 0) {
      throw new Error(`SELECTED_COMMIT_SCOPE_DENIED: candidate touches unselected paths: ${outOfScope.join(', ')}`);
    }
    const tree = runStageGit(repository, ['write-tree'], 64 * 1024, { env });
    if (!tree.ok || !tree.stdout.trim()) {
      throw new Error(`SELECTED_COMMIT_WRITE_TREE_FAILED: ${tree.stderr || `exit ${tree.exitCode}`}`);
    }
    const commit = runStageGit(repository, ['commit-tree', tree.stdout.trim(), '-p', baseHead], 64 * 1024, {
      env,
      input: `${message}\n`,
    });
    if (!commit.ok || !commit.stdout.trim()) {
      throw new Error(`SELECTED_COMMIT_TREE_FAILED: ${commit.stderr || `exit ${commit.exitCode}`}`);
    }
    return { candidateHead: commit.stdout.trim(), paths };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
