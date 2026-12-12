#!/usr/bin/env bun
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ARCHITECTURE_FITNESS_POLICY_PATH } from './lib/architecture-fitness-policy.ts';
import { evaluateRepositoryArchitectureFitness } from './lib/architecture-fitness-ratchet.ts';
import {
  materializeCommittedTypeScriptCandidate,
  materializeWorkspaceTypeScriptCandidate,
} from './testing/source-quality-candidate';
import { workspaceValidationPaths } from './testing/test-governance';

function resolveTrustedBaseRef(repoRoot: string, committed: boolean, revision?: string): string {
  const explicit = process.env.FORGE_ARCHITECTURE_BASE_REF?.trim() || process.env.TEST_BASE_REF?.trim();
  if (explicit) return explicit;
  if (!committed) return 'HEAD';
  const candidateRef = revision ?? 'HEAD';
  for (const candidateBase of ['origin/main', `${candidateRef}~1`]) {
    try {
      const resolvedBase = execFileSync('git', ['rev-parse', '--verify', `${candidateBase}^{commit}`], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString('utf8')
        .trim();
      const resolvedCandidate = execFileSync('git', ['rev-parse', '--verify', `${candidateRef}^{commit}`], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString('utf8')
        .trim();
      if (resolvedBase && resolvedBase !== resolvedCandidate) return candidateBase;
    } catch {
      // Try next fallback base ref.
    }
  }
  return `${candidateRef}~1`;
}

const root = resolve(import.meta.dir, '..');
const jsonOutput = process.argv.includes('--json');
const committed = process.env.FORGE_CHECK_SOURCE_QUALITY_MODE === 'committed';
const revision = process.env.FORGE_CHECK_CANDIDATE_SHA;
if (committed && !revision) throw new Error('Committed architecture check requires candidate SHA');

const workspacePaths = committed ? undefined : workspaceValidationPaths(root);
const candidateRoot = committed
  ? materializeCommittedTypeScriptCandidate(root, revision!)
  : workspacePaths
    ? materializeWorkspaceTypeScriptCandidate(root, workspacePaths)
    : root;
try {
  if (committed) console.error(`[architecture] checking pinned committed candidate ${revision?.slice(0, 12)}`);
  else if (workspacePaths)
    console.error(`[architecture] checking path-scoped workspace candidate (${workspacePaths.length} overlay(s))`);
  const result = spawnSync('node', ['scripts/check-runtime-architecture.mjs'], {
    cwd: candidateRoot,
    stdio: 'inherit',
    timeout: 5 * 60_000,
  });
  if (result.error) console.error(`[architecture] could not run checker: ${result.error.message}`);
  let exitCode = result.status === 0 ? 0 : 1;

  if (existsSync(join(candidateRoot, ARCHITECTURE_FITNESS_POLICY_PATH))) {
    const baseRef = resolveTrustedBaseRef(root, committed, revision);
    const fitness = evaluateRepositoryArchitectureFitness({
      repoRoot: root,
      candidateRoot,
      baseRef,
      candidateRef: committed ? revision : undefined,
      allowPolicyChange: process.env.FORGE_ALLOW_POLICY_CHANGE === '1',
    });
    if (jsonOutput) {
      console.log(JSON.stringify(fitness, null, 2));
    } else if (!fitness.passed) {
      console.error(
        `[architecture-fitness] FAILED (${fitness.summary.blockingCount} blocking, ${fitness.summary.advisoryCount} advisory, base=${fitness.baseRef}, ${fitness.summary.durationMs}ms)`,
      );
      for (const finding of fitness.findings.filter((item) => item.severity === 'blocking')) {
        console.error(
          `  - [${finding.ruleId}] ${finding.path}${finding.symbolOrEdge ? ` (${finding.symbolOrEdge})` : ''}: ${finding.evidence} | remediation: ${finding.remediation}`,
        );
      }
    } else {
      console.error(
        `[architecture-fitness] passed (${fitness.summary.evaluatedFiles} files, ${fitness.summary.advisoryCount} advisory, base=${fitness.baseRef}, ${fitness.summary.durationMs}ms)`,
      );
    }
    if (!fitness.passed) exitCode = 1;
  }

  process.exitCode = exitCode;
} finally {
  if (candidateRoot !== root) rmSync(candidateRoot, { recursive: true, force: true });
}
