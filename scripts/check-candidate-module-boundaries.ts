#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  materializeCommittedTypeScriptCandidate,
  materializeWorkspaceTypeScriptCandidate,
} from './testing/source-quality-candidate';
import { workspaceValidationPaths } from './testing/test-governance';

/** Check the exact published Git tree; do not treat another Writer's dirty source as this candidate. */
export function runCandidateModuleBoundaries(
  root: string,
  committed: boolean,
  revision?: string,
  workspacePaths?: string[],
): number {
  if (committed && !revision) throw new Error('Committed module boundary check requires candidate SHA');

  const checkRoot = committed
    ? materializeCommittedTypeScriptCandidate(root, revision!)
    : workspacePaths
      ? materializeWorkspaceTypeScriptCandidate(root, workspacePaths)
      : root;
  try {
    if (committed) console.error(`[module-boundaries] checking pinned committed candidate ${revision?.slice(0, 12)}`);
    else if (workspacePaths)
      console.error(
        `[module-boundaries] checking path-scoped workspace candidate (${workspacePaths.length} overlay(s))`,
      );
    const result = spawnSync('node', ['scripts/check-module-boundaries.mjs'], {
      cwd: checkRoot,
      stdio: 'inherit',
      timeout: 2 * 60_000,
    });
    if (result.error) console.error(`[module-boundaries] could not run checker: ${result.error.message}`);
    return result.status === 0 ? 0 : 1;
  } finally {
    if (checkRoot !== root) rmSync(checkRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..');
  const committed = process.env.FORGE_CHECK_SOURCE_QUALITY_MODE === 'committed';
  process.exitCode = runCandidateModuleBoundaries(
    root,
    committed,
    process.env.FORGE_CHECK_CANDIDATE_SHA,
    committed ? undefined : workspaceValidationPaths(root),
  );
}
