import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ARCHITECTURE_FITNESS_POLICY_PATH = 'scripts/testing/architecture-fitness-policy.json';
export const ARCHITECTURE_FITNESS_POLICY_SCHEMA = 'forge-architecture-fitness-policy/v1';

export type ArchitectureFitnessRuleId =
  | 'arch.file-budget.new-over-limit'
  | 'arch.file-budget.ratchet-growth'
  | 'arch.file-budget.advisory'
  | 'arch.file-budget.density-evasion'
  | 'arch.file-budget.debt-transfer'
  | 'arch.dependency.new-cycle'
  | 'arch.dependency.worsened-cycle'
  | 'arch.dependency.forbidden-edge'
  | 'arch.policy.tampered-baseline'
  | 'arch.policy.expired-exception'
  | 'arch.policy.exclusion-abuse';

export type FindingSeverity = 'blocking' | 'advisory';

export interface ArchitectureFitnessFinding {
  ruleId: ArchitectureFitnessRuleId;
  severity: FindingSeverity;
  path: string;
  symbolOrEdge?: string;
  before?: number | string;
  after?: number | string;
  threshold?: number | string;
  evidence: string;
  remediation: string;
}

export interface FileBudgetConfig {
  advisoryLines: number;
  maxLines: number;
  maxStatementsPerLine?: number;
  minStatementsForDensityCheck?: number;
}

export interface RoleBudgetRule extends FileBudgetConfig {
  id: string;
  match: string[];
}

export interface ForbiddenEdgeRule {
  id: string;
  fromPrefix: string;
  toPrefix: string;
  description: string;
}

export interface ScopedFitnessException {
  path: string;
  ruleId: ArchitectureFitnessRuleId;
  maxLines?: number;
  expiresAt: string;
  reason: string;
  approvedBy: string;
}

export interface ArchitectureFitnessPolicy {
  schemaVersion: string;
  trustedBaseRef: string;
  sourceRoots: string[];
  supportedExtensions: string[];
  classifications: {
    excludedPatterns: string[];
    testPatterns: string[];
  };
  budgets: {
    default: FileBudgetConfig;
    roles: RoleBudgetRule[];
  };
  forbiddenEdges: ForbiddenEdgeRule[];
  cycles: {
    blockNewFileCycles: boolean;
    blockWorsenedFileCycles: boolean;
    blockNewModuleCycles: boolean;
    blockWorsenedModuleCycles: boolean;
  };
  maxExclusionPatterns: number;
  exceptions: ScopedFitnessException[];
}

export type FileClassification = 'production' | 'test' | 'excluded';

const OVERBROAD_EXCLUSION_PATTERNS = new Set([
  '*',
  '**',
  '**/*',
  'src/**',
  'packages/**',
  'adapters/**',
  'apps/**',
  'plugins/**',
  'scripts/**',
  '**/*.ts',
  '**/*.tsx',
  '**/*.swift',
  '**/*.rs',
]);

export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

export function matchesAnyGlob(path: string, patterns: string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(path));
}

export function classifyFile(path: string, policy: ArchitectureFitnessPolicy): FileClassification {
  if (matchesAnyGlob(path, policy.classifications.excludedPatterns)) return 'excluded';
  if (matchesAnyGlob(path, policy.classifications.testPatterns)) return 'test';
  return 'production';
}

export function resolveFileBudget(
  path: string,
  policy: ArchitectureFitnessPolicy,
): FileBudgetConfig & { roleId: string } {
  for (const role of policy.budgets.roles) {
    if (matchesAnyGlob(path, role.match)) {
      return {
        roleId: role.id,
        advisoryLines: role.advisoryLines,
        maxLines: role.maxLines,
        maxStatementsPerLine: role.maxStatementsPerLine ?? policy.budgets.default.maxStatementsPerLine ?? 2.5,
        minStatementsForDensityCheck:
          role.minStatementsForDensityCheck ?? policy.budgets.default.minStatementsForDensityCheck ?? 120,
      };
    }
  }
  return {
    roleId: 'default',
    advisoryLines: policy.budgets.default.advisoryLines,
    maxLines: policy.budgets.default.maxLines,
    maxStatementsPerLine: policy.budgets.default.maxStatementsPerLine ?? 2.5,
    minStatementsForDensityCheck: policy.budgets.default.minStatementsForDensityCheck ?? 120,
  };
}

export function parseArchitectureFitnessPolicy(raw: string): ArchitectureFitnessPolicy {
  const parsed = JSON.parse(raw) as Partial<ArchitectureFitnessPolicy>;
  if (parsed.schemaVersion !== ARCHITECTURE_FITNESS_POLICY_SCHEMA) {
    throw new Error(`Unsupported architecture fitness policy schemaVersion: ${String(parsed.schemaVersion)}`);
  }
  if (!parsed.budgets?.default || typeof parsed.budgets.default.maxLines !== 'number') {
    throw new Error('Architecture fitness policy requires budgets.default.maxLines');
  }
  return {
    schemaVersion: parsed.schemaVersion,
    trustedBaseRef: parsed.trustedBaseRef ?? 'origin/main',
    sourceRoots: parsed.sourceRoots ?? ['src', 'packages', 'adapters', 'apps', 'plugins', 'scripts'],
    supportedExtensions: parsed.supportedExtensions ?? ['.ts', '.tsx', '.mts', '.cts', '.mjs', '.swift', '.rs'],
    classifications: {
      excludedPatterns: parsed.classifications?.excludedPatterns ?? [],
      testPatterns: parsed.classifications?.testPatterns ?? [],
    },
    budgets: {
      default: parsed.budgets.default,
      roles: parsed.budgets.roles ?? [],
    },
    forbiddenEdges: parsed.forbiddenEdges ?? [],
    cycles: {
      blockNewFileCycles: parsed.cycles?.blockNewFileCycles ?? true,
      blockWorsenedFileCycles: parsed.cycles?.blockWorsenedFileCycles ?? true,
      blockNewModuleCycles: parsed.cycles?.blockNewModuleCycles ?? true,
      blockWorsenedModuleCycles: parsed.cycles?.blockWorsenedModuleCycles ?? true,
    },
    maxExclusionPatterns: parsed.maxExclusionPatterns ?? 24,
    exceptions: parsed.exceptions ?? [],
  };
}

export function loadArchitectureFitnessPolicy(
  root: string,
  policyPath = ARCHITECTURE_FITNESS_POLICY_PATH,
): ArchitectureFitnessPolicy {
  const absolute = resolve(root, policyPath);
  if (!existsSync(absolute)) {
    throw new Error(`Missing architecture fitness policy: ${policyPath}`);
  }
  return parseArchitectureFitnessPolicy(readFileSync(absolute, 'utf8'));
}

export function detectPolicyIntegrityViolations(options: {
  policyPath?: string;
  basePolicy?: ArchitectureFitnessPolicy;
  candidatePolicy: ArchitectureFitnessPolicy;
  allowPolicyChange?: boolean;
  now?: Date;
}): ArchitectureFitnessFinding[] {
  const findings: ArchitectureFitnessFinding[] = [];
  const policyPath = options.policyPath ?? ARCHITECTURE_FITNESS_POLICY_PATH;
  const now = options.now ?? new Date();
  const { basePolicy, candidatePolicy, allowPolicyChange = false } = options;

  for (const pattern of candidatePolicy.classifications.excludedPatterns) {
    if (OVERBROAD_EXCLUSION_PATTERNS.has(pattern.trim())) {
      findings.push({
        ruleId: 'arch.policy.exclusion-abuse',
        severity: 'blocking',
        path: policyPath,
        symbolOrEdge: pattern,
        evidence: `Exclusion pattern "${pattern}" broadly suppresses production governance coverage.`,
        remediation: 'Restrict exclusions to generated, build, or vendor paths.',
      });
    }
  }

  if (candidatePolicy.classifications.excludedPatterns.length > candidatePolicy.maxExclusionPatterns) {
    findings.push({
      ruleId: 'arch.policy.exclusion-abuse',
      severity: 'blocking',
      path: policyPath,
      after: candidatePolicy.classifications.excludedPatterns.length,
      threshold: candidatePolicy.maxExclusionPatterns,
      evidence: 'Exclusion pattern count exceeds configured ceiling.',
      remediation: 'Remove unnecessary exclusions instead of bypassing architecture budgets.',
    });
  }

  for (const exception of candidatePolicy.exceptions) {
    const expiryMs = Date.parse(exception.expiresAt);
    if (Number.isNaN(expiryMs) || expiryMs <= now.getTime()) {
      findings.push({
        ruleId: 'arch.policy.expired-exception',
        severity: 'blocking',
        path: exception.path,
        symbolOrEdge: exception.ruleId,
        after: exception.expiresAt,
        threshold: now.toISOString(),
        evidence: `Scoped exception for ${exception.path} (${exception.ruleId}) expired at ${exception.expiresAt}.`,
        remediation: 'Complete the planned refactor or renew the exception through independent review.',
      });
    }
  }

  if (basePolicy && !allowPolicyChange) {
    const baseSerialized = JSON.stringify(basePolicy);
    const candidateSerialized = JSON.stringify(candidatePolicy);
    if (baseSerialized !== candidateSerialized) {
      findings.push({
        ruleId: 'arch.policy.tampered-baseline',
        severity: 'blocking',
        path: policyPath,
        evidence:
          'Candidate modified the trusted architecture fitness policy or exception ledger without independent policy review.',
        remediation:
          'Revert policy/exception edits from feature changes; submit policy changes in an independently reviewed change.',
      });
    }
  }

  return findings;
}
