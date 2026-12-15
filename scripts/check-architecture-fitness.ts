#!/usr/bin/env bun
/**
 * Reusable cross-repository Architecture Fitness CLI (TypeScript, Swift, mixed).
 *
 * Usage:
 *   bun scripts/check-architecture-fitness.ts [--repo-root <dir>] [--base-ref <ref>] [--candidate-ref <ref>] [--policy <path>] [--json]
 */
import { resolve } from 'node:path';
import { ARCHITECTURE_FITNESS_POLICY_PATH } from './lib/architecture-fitness-policy.ts';
import { evaluateRepositoryArchitectureFitness } from './lib/architecture-fitness-ratchet.ts';

function parseArgs(argv: string[]): {
  repoRoot: string;
  baseRef?: string;
  candidateRef?: string;
  policyPath: string;
  json: boolean;
} {
  let repoRoot = process.cwd();
  let baseRef: string | undefined;
  let candidateRef: string | undefined;
  let policyPath = ARCHITECTURE_FITNESS_POLICY_PATH;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo-root' && argv[i + 1]) {
      repoRoot = resolve(argv[++i]!);
    } else if (arg === '--base-ref' && argv[i + 1]) {
      baseRef = argv[++i]!;
    } else if (arg === '--candidate-ref' && argv[i + 1]) {
      candidateRef = argv[++i]!;
    } else if (arg === '--policy' && argv[i + 1]) {
      policyPath = argv[++i]!;
    } else if (arg === '--json') {
      json = true;
    }
  }
  return { repoRoot, baseRef, candidateRef, policyPath, json };
}

const args = parseArgs(process.argv.slice(2));
const result = evaluateRepositoryArchitectureFitness({
  repoRoot: args.repoRoot,
  baseRef: args.baseRef,
  candidateRef: args.candidateRef,
  policyPath: args.policyPath,
});

if (args.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const status = result.passed ? 'passed' : 'FAILED';
  console.error(
    `[architecture-fitness] ${status} (ts=${result.coverage.typescriptFiles}, swift=${result.coverage.swiftFiles}, py=${result.coverage.pythonFiles}, rs=${result.coverage.rustFiles}, blocking=${result.summary.blockingCount}, advisory=${result.summary.advisoryCount}, base=${result.baseRef}, ${result.summary.durationMs.toFixed(2)}ms)`,
  );
  if (!result.passed) {
    for (const finding of result.findings.filter((f) => f.severity === 'blocking')) {
      console.error(
        `  - [${finding.ruleId}] ${finding.path}${finding.symbolOrEdge ? ` (${finding.symbolOrEdge})` : ''}: ${finding.evidence} | remediation: ${finding.remediation}`,
      );
    }
  }
}

if (!result.passed) {
  process.exit(1);
}
