import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

export interface IncrementalArchitectureWarning {
  ruleId:
    | 'arch.file-budget.new-over-limit'
    | 'arch.file-budget.ratchet-growth'
    | 'arch.file-budget.advisory'
    | 'arch.policy.tampered-baseline';
  path: string;
  before?: number;
  after?: number;
  threshold?: number;
  message: string;
  remediation: string;
}

export interface IncrementalArchitectureFeedback {
  advisoryOnly: true;
  note: string;
  warnings: IncrementalArchitectureWarning[];
}

interface ThinPolicyShape {
  schemaVersion?: string;
  supportedExtensions?: string[];
  classifications?: { excludedPatterns?: string[]; testPatterns?: string[] };
  budgets?: {
    default?: { advisoryLines: number; maxLines: number };
    roles?: Array<{ id: string; match: string[]; advisoryLines: number; maxLines: number }>;
  };
}

const POLICY_REL_PATH = 'scripts/testing/architecture-fitness-policy.json';

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

function matchesAny(path: string, patterns: string[] | undefined): boolean {
  return (patterns ?? []).some((pattern) => globToRegExp(pattern).test(path));
}

function countLines(source: string): number {
  if (source.length === 0) return 0;
  return source.endsWith('\n') ? source.split(/\r?\n/).length - 1 : source.split(/\r?\n/).length;
}

function resolveBudget(path: string, policy: ThinPolicyShape): { advisoryLines: number; maxLines: number } {
  for (const role of policy.budgets?.roles ?? []) {
    if (matchesAny(path, role.match)) return { advisoryLines: role.advisoryLines, maxLines: role.maxLines };
  }
  return policy.budgets?.default ?? { advisoryLines: 400, maxLines: 800 };
}

function readHeadLines(repoRoot: string, relPath: string): number | undefined {
  try {
    const content = execFileSync('git', ['show', `HEAD:${relPath}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
      maxBuffer: 8 * 1024 * 1024,
    }).toString('utf8');
    return countLines(content);
  } catch {
    return undefined;
  }
}

function inspectChangedFile(
  repoRoot: string,
  relPath: string,
  policy: ThinPolicyShape,
  supportedExtensions: Set<string>,
): IncrementalArchitectureWarning | undefined {
  if (relPath === POLICY_REL_PATH) {
    return {
      ruleId: 'arch.policy.tampered-baseline',
      path: relPath,
      message: 'Modified trusted architecture fitness policy; candidate gate requires independent policy review.',
      remediation: 'Keep policy changes separate from feature edits.',
    };
  }
  if (!supportedExtensions.has(extname(relPath))) return undefined;
  if (matchesAny(relPath, policy.classifications?.excludedPatterns)) return undefined;
  if (matchesAny(relPath, policy.classifications?.testPatterns)) return undefined;

  const fullPath = join(repoRoot, relPath);
  if (!existsSync(fullPath)) return undefined;
  const after = countLines(readFileSync(fullPath, 'utf8'));
  const before = readHeadLines(repoRoot, relPath);
  const budget = resolveBudget(relPath, policy);

  if (before === undefined) {
    if (after > budget.maxLines) {
      return {
        ruleId: 'arch.file-budget.new-over-limit',
        path: relPath,
        before: 0,
        after,
        threshold: budget.maxLines,
        message: `New production file (${after} lines) exceeds ${budget.maxLines}-line limit; final candidate gate will block unless decomposed.`,
        remediation: 'Split by cohesive domain responsibility before promotion.',
      };
    }
    if (after > budget.advisoryLines) {
      return {
        ruleId: 'arch.file-budget.advisory',
        path: relPath,
        before: 0,
        after,
        threshold: budget.advisoryLines,
        message: `New production file (${after} lines) exceeds advisory threshold (${budget.advisoryLines} lines).`,
        remediation: 'Keep responsibilities cohesive before approaching hard limit.',
      };
    }
    return undefined;
  }

  if (after > budget.maxLines && after > before) {
    return {
      ruleId: 'arch.file-budget.ratchet-growth',
      path: relPath,
      before,
      after,
      threshold: Math.max(budget.maxLines, before),
      message: `File grew ${before} -> ${after} lines above ${budget.maxLines}-line budget; final candidate gate will block unless extracted.`,
      remediation: 'Complete multi-file extraction so this file stays equal or shrinks before promotion.',
    };
  }
  return undefined;
}

/**
 * Non-blocking incremental architecture feedback for managed writes.
 * Never rejects transient states during multi-file refactors; hard enforcement
 * runs at complete candidate and committed gates.
 */
export function evaluateIncrementalWriteFeedback(
  repoRoot: string,
  changedFiles: string[],
): IncrementalArchitectureFeedback | undefined {
  if (!repoRoot || changedFiles.length === 0) return undefined;
  const policyFile = join(repoRoot, POLICY_REL_PATH);
  if (!existsSync(policyFile)) return undefined;
  let policy: ThinPolicyShape;
  try {
    policy = JSON.parse(readFileSync(policyFile, 'utf8')) as ThinPolicyShape;
  } catch {
    return undefined;
  }
  const supported = new Set(policy.supportedExtensions ?? ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.swift', '.rs']);
  const warnings: IncrementalArchitectureWarning[] = [];
  for (const relPath of changedFiles) {
    const warning = inspectChangedFile(repoRoot, relPath, policy, supported);
    if (warning) warnings.push(warning);
  }
  if (warnings.length === 0) return undefined;
  return {
    advisoryOnly: true,
    note: 'Incremental write feedback is non-blocking to allow multi-file refactors; complete candidate and committed gates enforce hard rules.',
    warnings,
  };
}

export function buildIncrementalWriteFeedbackField(
  repoRoot: string,
  status: string,
  changedFiles: string[],
): { architectureFeedback?: IncrementalArchitectureFeedback } {
  if (status !== 'applied') return {};
  const architectureFeedback = evaluateIncrementalWriteFeedback(repoRoot, changedFiles);
  return architectureFeedback ? { architectureFeedback } : {};
}
