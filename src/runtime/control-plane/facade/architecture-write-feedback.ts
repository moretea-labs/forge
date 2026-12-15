import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, posix } from 'node:path';

export type ArchitectureRuleId =
  | 'arch.file-budget.new-over-limit'
  | 'arch.file-budget.ratchet-growth'
  | 'arch.file-budget.advisory'
  | 'arch.file-budget.density-evasion'
  | 'arch.dependency.forbidden-edge'
  | 'arch.policy.tampered-baseline'
  | 'arch.policy.unavailable';

export interface IncrementalArchitectureWarning {
  ruleId: ArchitectureRuleId;
  severity?: 'error' | 'warning';
  path: string;
  before?: number;
  after?: number;
  threshold?: number;
  message: string;
  remediation: string;
}

export interface IncrementalArchitectureFeedback {
  advisoryOnly: boolean;
  enforced?: boolean;
  note: string;
  warnings: IncrementalArchitectureWarning[];
}

export interface ArchitectureGuardCandidateFile {
  path: string;
  exists: boolean;
  content?: string;
}

export interface ArchitectureGuardResult {
  enforced: boolean;
  allowed: boolean;
  policyVersion?: string;
  violations: IncrementalArchitectureWarning[];
  warnings: IncrementalArchitectureWarning[];
}

interface ForbiddenEdgeRule {
  id: string;
  fromPrefix: string;
  toPrefix: string;
  description: string;
}

interface ThinPolicyShape {
  schemaVersion?: string;
  supportedExtensions?: string[];
  classifications?: { excludedPatterns?: string[]; testPatterns?: string[] };
  budgets?: {
    default?: {
      advisoryLines: number;
      maxLines: number;
      maxStatementsPerLine?: number;
      minStatementsForDensityCheck?: number;
    };
    roles?: Array<{ id: string; match: string[]; advisoryLines: number; maxLines: number }>;
  };
  forbiddenEdges?: ForbiddenEdgeRule[];
  maxExclusionPatterns?: number;
}

const POLICY_REL_PATH = 'scripts/testing/architecture-fitness-policy.json';
const DEFAULT_SUPPORTED_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.swift', '.rs'];

function normalizeRelPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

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

function resolveBudget(
  path: string,
  policy: ThinPolicyShape,
): {
  advisoryLines: number;
  maxLines: number;
  maxStatementsPerLine: number;
  minStatementsForDensityCheck: number;
} {
  const defaultBudget = policy.budgets?.default;
  const maxStatementsPerLine = defaultBudget?.maxStatementsPerLine ?? 2.5;
  const minStatementsForDensityCheck = defaultBudget?.minStatementsForDensityCheck ?? 120;
  for (const role of policy.budgets?.roles ?? []) {
    if (matchesAny(path, role.match)) {
      return {
        advisoryLines: role.advisoryLines,
        maxLines: role.maxLines,
        maxStatementsPerLine,
        minStatementsForDensityCheck,
      };
    }
  }
  return {
    advisoryLines: defaultBudget?.advisoryLines ?? 400,
    maxLines: defaultBudget?.maxLines ?? 800,
    maxStatementsPerLine,
    minStatementsForDensityCheck,
  };
}

function readGitHeadText(repoRoot: string, relPath: string): string | undefined {
  try {
    return execFileSync('git', ['show', `HEAD:${relPath}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
      maxBuffer: 8 * 1024 * 1024,
    }).toString('utf8');
  } catch {
    return undefined;
  }
}

function readHeadLines(repoRoot: string, relPath: string): number | undefined {
  const text = readGitHeadText(repoRoot, relPath);
  return text === undefined ? undefined : countLines(text);
}

function loadTrustedPolicy(repoRoot: string): {
  present: boolean;
  policy?: ThinPolicyShape;
  error?: string;
} {
  const policyFile = join(repoRoot, POLICY_REL_PATH);
  const headPolicyText = readGitHeadText(repoRoot, POLICY_REL_PATH);
  const diskExists = existsSync(policyFile);
  if (!diskExists && headPolicyText === undefined) {
    return { present: false };
  }
  // Prefer trusted HEAD policy when present so same-change tampering cannot relax rules.
  const raw = headPolicyText ?? (diskExists ? readFileSync(policyFile, 'utf8') : undefined);
  if (!raw) {
    return { present: true, error: 'Architecture fitness policy is missing or unreadable.' };
  }
  try {
    const parsed = JSON.parse(raw) as ThinPolicyShape;
    if (!parsed || typeof parsed !== 'object' || !parsed.budgets?.default) {
      return { present: true, error: 'Architecture fitness policy is malformed or missing default budgets.' };
    }
    return { present: true, policy: parsed };
  } catch (error) {
    return {
      present: true,
      error: `Architecture fitness policy failed to parse: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function checkStatementDensity(
  relPath: string,
  content: string,
  budget: { maxStatementsPerLine: number; minStatementsForDensityCheck: number },
): IncrementalArchitectureWarning | undefined {
  const ext = extname(relPath);
  if (!['.ts', '.tsx', '.mts', '.cts', '.mjs'].includes(ext)) return undefined;
  const nonEmptyLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('//') && !line.startsWith('*'));
  if (nonEmptyLines.length === 0) return undefined;
  // Strip single/double/template strings crudely to avoid false positives on semicolons in literals.
  const stripped = nonEmptyLines.join('\n').replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  const semicolonCount = (stripped.match(/;/g) ?? []).length;
  if (semicolonCount < budget.minStatementsForDensityCheck) return undefined;
  const density = semicolonCount / nonEmptyLines.length;
  if (density > budget.maxStatementsPerLine) {
    return {
      ruleId: 'arch.file-budget.density-evasion',
      severity: 'error',
      path: relPath,
      after: Number(density.toFixed(2)),
      threshold: budget.maxStatementsPerLine,
      message: `Statement density (${density.toFixed(2)} stmts/line over ${semicolonCount} statements) exceeds ${budget.maxStatementsPerLine} limit.`,
      remediation: 'Format normally and decompose by cohesive domain responsibility instead of compressing lines.',
    };
  }
  return undefined;
}

function checkForbiddenEdges(
  relPath: string,
  content: string,
  forbiddenEdges: ForbiddenEdgeRule[] | undefined,
): IncrementalArchitectureWarning[] {
  if (!forbiddenEdges?.length) return [];
  const ext = extname(relPath);
  if (!['.ts', '.tsx', '.mts', '.cts', '.mjs'].includes(ext)) return [];
  const matchingRules = forbiddenEdges.filter((rule) => relPath.startsWith(rule.fromPrefix));
  if (matchingRules.length === 0) return [];

  const specifiers: string[] = [];
  const importRegex = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = importRegex.exec(content)) !== null) {
    const spec = match[1] ?? match[2];
    if (spec && spec.startsWith('.')) specifiers.push(spec);
  }

  const baseDir = dirname(relPath).replace(/\\/g, '/');
  const violations: IncrementalArchitectureWarning[] = [];
  const seen = new Set<string>();
  for (const spec of specifiers) {
    const resolved = posix.normalize(posix.join(baseDir, spec)).replace(/^\.\//, '');
    for (const rule of matchingRules) {
      if (resolved.startsWith(rule.toPrefix)) {
        const key = `${rule.id}:${resolved}`;
        if (seen.has(key)) continue;
        seen.add(key);
        violations.push({
          ruleId: 'arch.dependency.forbidden-edge',
          severity: 'error',
          path: relPath,
          message: `Forbidden dependency edge (${rule.id}): ${relPath} imports ${resolved}. ${rule.description}.`,
          remediation: `Invert the dependency or move shared contracts out of ${rule.toPrefix}.`,
        });
      }
    }
  }
  return violations;
}

function inspectCandidateFile(
  repoRoot: string,
  candidate: ArchitectureGuardCandidateFile,
  policy: ThinPolicyShape,
  supportedExtensions: Set<string>,
  batchSize: number,
): { violations: IncrementalArchitectureWarning[]; warnings: IncrementalArchitectureWarning[] } {
  const relPath = normalizeRelPath(candidate.path);
  const violations: IncrementalArchitectureWarning[] = [];
  const warnings: IncrementalArchitectureWarning[] = [];

  if (relPath === POLICY_REL_PATH) {
    if (batchSize > 1) {
      violations.push({
        ruleId: 'arch.policy.tampered-baseline',
        severity: 'error',
        path: relPath,
        message: 'Cannot modify architecture fitness policy in the same change as production code.',
        remediation: 'Keep architecture policy updates isolated in a dedicated reviewed change.',
      });
    } else {
      warnings.push({
        ruleId: 'arch.policy.tampered-baseline',
        severity: 'warning',
        path: relPath,
        message: 'Modified trusted architecture fitness policy; candidate gate requires independent policy review.',
        remediation: 'Keep policy changes separate from feature edits.',
      });
    }
    return { violations, warnings };
  }

  if (!candidate.exists) return { violations, warnings };
  if (!supportedExtensions.has(extname(relPath))) return { violations, warnings };
  if (matchesAny(relPath, policy.classifications?.excludedPatterns)) return { violations, warnings };
  if (matchesAny(relPath, policy.classifications?.testPatterns)) return { violations, warnings };

  const content =
    candidate.content !== undefined
      ? candidate.content
      : existsSync(join(repoRoot, relPath))
        ? readFileSync(join(repoRoot, relPath), 'utf8')
        : '';
  const after = countLines(content);
  const before = readHeadLines(repoRoot, relPath);
  const budget = resolveBudget(relPath, policy);

  if (before === undefined) {
    if (after > budget.maxLines) {
      violations.push({
        ruleId: 'arch.file-budget.new-over-limit',
        severity: 'error',
        path: relPath,
        before: 0,
        after,
        threshold: budget.maxLines,
        message: `New production file (${after} lines) exceeds ${budget.maxLines}-line hard limit.`,
        remediation: 'Decompose into cohesive domain modules before writing.',
      });
    } else if (after > budget.advisoryLines) {
      warnings.push({
        ruleId: 'arch.file-budget.advisory',
        severity: 'warning',
        path: relPath,
        before: 0,
        after,
        threshold: budget.advisoryLines,
        message: `New production file (${after} lines) exceeds advisory threshold (${budget.advisoryLines} lines).`,
        remediation: 'Keep responsibilities cohesive before approaching hard limit.',
      });
    }
  } else if (after > budget.maxLines && after > before) {
    violations.push({
      ruleId: 'arch.file-budget.ratchet-growth',
      severity: 'error',
      path: relPath,
      before,
      after,
      threshold: Math.max(budget.maxLines, before),
      message: `Oversized production file grew ${before} -> ${after} lines above ${budget.maxLines}-line budget.`,
      remediation: 'Extract new logic into a cohesive helper module so this file stays equal or shrinks.',
    });
  }

  const densityViolation = checkStatementDensity(relPath, content, budget);
  if (densityViolation) violations.push(densityViolation);
  violations.push(...checkForbiddenEdges(relPath, content, policy.forbiddenEdges));

  return { violations, warnings };
}

/**
 * Mechanical pre-write / pre-commit architecture guard.
 * Evaluates a whole atomic batch of proposed file states against the trusted
 * repository policy (fail-closed if policy is present but unreadable/corrupted).
 */
export function evaluateArchitectureWriteGuard(
  repoRoot: string,
  candidates: ArchitectureGuardCandidateFile[],
): ArchitectureGuardResult {
  if (!repoRoot || candidates.length === 0) {
    return { enforced: false, allowed: true, violations: [], warnings: [] };
  }
  const loaded = loadTrustedPolicy(repoRoot);
  if (!loaded.present) {
    return { enforced: false, allowed: true, violations: [], warnings: [] };
  }
  if (!loaded.policy) {
    return {
      enforced: true,
      allowed: false,
      violations: [
        {
          ruleId: 'arch.policy.unavailable',
          severity: 'error',
          path: POLICY_REL_PATH,
          message: loaded.error ?? 'Architecture fitness policy is unavailable.',
          remediation: 'Restore a valid scripts/testing/architecture-fitness-policy.json before mutating source files.',
        },
      ],
      warnings: [],
    };
  }

  const supported = new Set(loaded.policy.supportedExtensions ?? DEFAULT_SUPPORTED_EXTENSIONS);
  const violations: IncrementalArchitectureWarning[] = [];
  const warnings: IncrementalArchitectureWarning[] = [];
  for (const candidate of candidates) {
    const inspected = inspectCandidateFile(repoRoot, candidate, loaded.policy, supported, candidates.length);
    violations.push(...inspected.violations);
    warnings.push(...inspected.warnings);
  }
  return {
    enforced: true,
    allowed: violations.length === 0,
    policyVersion: loaded.policy.schemaVersion,
    violations,
    warnings,
  };
}

/**
 * Evaluate working-tree files at a commit or post-command boundary against HEAD.
 */
export function evaluateArchitectureCommitGuard(repoRoot: string, changedPaths: string[]): ArchitectureGuardResult {
  const uniquePaths = [...new Set(changedPaths.map(normalizeRelPath).filter(Boolean))];
  const candidates: ArchitectureGuardCandidateFile[] = uniquePaths.map((relPath) => {
    const fullPath = join(repoRoot, relPath);
    if (!existsSync(fullPath)) return { path: relPath, exists: false };
    return { path: relPath, exists: true, content: readFileSync(fullPath, 'utf8') };
  });
  return evaluateArchitectureWriteGuard(repoRoot, candidates);
}

/**
 * Backward-compatible incremental write feedback projection combining hard
 * violations and advisory warnings for already-written paths.
 */
export function evaluateIncrementalWriteFeedback(
  repoRoot: string,
  changedFiles: string[],
): IncrementalArchitectureFeedback | undefined {
  if (!repoRoot || changedFiles.length === 0) return undefined;
  const guard = evaluateArchitectureCommitGuard(repoRoot, changedFiles);
  if (!guard.enforced) return undefined;
  const combined = [...guard.violations, ...guard.warnings];
  if (combined.length === 0) return undefined;
  return {
    advisoryOnly: true,
    enforced: guard.violations.length > 0,
    note:
      guard.violations.length > 0
        ? 'Hard architecture rule violations detected; managed write and commit gates enforce these rules.'
        : 'Advisory architecture threshold warnings.',
    warnings: combined,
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
