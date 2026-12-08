import ts from 'typescript';
import { type SourceRecord, moduleForPath } from './architecture-health-graph.ts';

export interface DistributionStats {
  p50: number;
  p90: number;
  p95: number;
  max: number;
  mean: number;
}

export interface FunctionComplexityRecord {
  path: string;
  name: string;
  line: number;
  cyclomatic: number;
  lines: number;
}

export interface ComplexityDistributionSummary {
  fileCount: number;
  functionCount: number;
  cyclomatic: DistributionStats;
  functionLines: DistributionStats;
  topComplexFunctions: FunctionComplexityRecord[];
}

export interface ModulePublicApiMetric {
  module: string;
  fileCount: number;
  exportedSymbols: number;
  reExports: number;
}

export interface PublicApiSurfaceSummary {
  totalExportedSymbols: number;
  exportedReExports: number;
  byRoot: Record<string, number>;
  modules: ModulePublicApiMetric[];
  topModulesByExports: ModulePublicApiMetric[];
}

export interface ArchitectureHealthSnapshot {
  repository?: { revision?: string; branch?: string };
  sourceCoverage?: { fileCount?: number };
  dependencyGraph?: {
    resolvedFileEdges?: number;
    cycleCount?: number;
    crossModuleEdgeCount?: number;
    moduleCycleCount?: number;
    layerCycleCount?: number;
    kernelCrossDomainApiEdges?: { bypassingPublicApi?: number };
    propagationCost?: { propagationCost?: number; averageTransitiveDependents?: number };
    modules?: Array<{ module: string; crossModuleEdgeCount: number }>;
  };
  changeCoupling?: {
    crossModuleChangeSurface?: { multiModuleCommitRatio?: number };
  };
  complexityDistribution?: {
    functionCount?: number;
    cyclomatic?: { p95?: number; max?: number };
  };
  publicApiSurface?: {
    totalExportedSymbols?: number;
    modules?: Array<{ module: string; exportedSymbols: number }>;
  };
  checkerInventory?: {
    runtimeArchitecture?: { helperCallCount?: number };
  };
}

export interface ModuleDeltaRecord {
  module: string;
  baseline: number;
  current: number;
  delta: number;
}

export interface ArchitectureHealthTrendComparison {
  baselineRevision: string;
  currentRevision: string;
  deltas: {
    fileCount: number | null;
    resolvedFileEdges: number | null;
    cycleCount: number | null;
    crossModuleEdgeCount: number | null;
    moduleCycleCount: number | null;
    layerCycleCount: number | null;
    propagationCost: number | null;
    averageTransitiveDependents: number | null;
    kernelBypassingPublicApi: number | null;
    runtimeArchitectureHelperCalls: number | null;
    multiModuleCommitRatio: number | null;
    totalExportedSymbols: number | null;
    cyclomaticP95: number | null;
    cyclomaticMax: number | null;
  };
  topModuleExportGrowth: ModuleDeltaRecord[];
  topModuleCouplingShifts: ModuleDeltaRecord[];
  policy: {
    blocking: false;
    note: string;
  };
}

function scriptKindForPath(path: string): ts.ScriptKind {
  return path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index] ?? 0;
}

function computeDistribution(values: number[]): DistributionStats {
  if (values.length === 0) {
    return { p50: 0, p90: 0, p95: 0, max: 0, mean: 0 };
  }
  const sorted = [...values].sort((left, right) => left - right);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1] ?? 0,
    mean: Number((sum / sorted.length).toFixed(2)),
  };
}

function isFunctionLikeNode(node: ts.Node): node is ts.FunctionLikeDeclarationBase {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function functionNameForNode(node: ts.FunctionLikeDeclarationBase): string {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  if (node.name && ts.isStringLiteral(node.name)) return node.name.text;
  const parent = node.parent;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  return '<anonymous>';
}

function countDecisionPointsInBody(body: ts.Node): number {
  let decisions = 0;
  const visit = (node: ts.Node): void => {
    if (node !== body && isFunctionLikeNode(node)) {
      return;
    }
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCaseClause(node) ||
      ts.isCatchClause(node) ||
      ts.isConditionalExpression(node)
    ) {
      decisions += 1;
    } else if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        decisions += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return decisions;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function countExportedStatementSymbols(statement: ts.Statement): { symbols: number; reExports: number } {
  if (ts.isExportAssignment(statement)) {
    return { symbols: 1, reExports: 0 };
  }
  if (ts.isExportDeclaration(statement)) {
    const isReExport = Boolean(statement.moduleSpecifier);
    if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      const count = statement.exportClause.elements.length;
      return { symbols: count, reExports: isReExport ? count : 0 };
    }
    return { symbols: 1, reExports: isReExport ? 1 : 0 };
  }
  if (!hasExportModifier(statement)) {
    return { symbols: 0, reExports: 0 };
  }
  if (ts.isVariableStatement(statement)) {
    return { symbols: statement.declarationList.declarations.length, reExports: 0 };
  }
  if (
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement) ||
    ts.isTypeAliasDeclaration(statement) ||
    ts.isEnumDeclaration(statement)
  ) {
    return { symbols: 1, reExports: 0 };
  }
  return { symbols: 0, reExports: 0 };
}

function analyzeSingleSource(
  record: SourceRecord,
  functions: FunctionComplexityRecord[],
): { exportedSymbols: number; reExports: number } {
  const sourceFile = ts.createSourceFile(
    record.path,
    record.source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForPath(record.path),
  );
  let exportedSymbols = 0;
  let reExports = 0;

  for (const statement of sourceFile.statements) {
    const counts = countExportedStatementSymbols(statement);
    exportedSymbols += counts.symbols;
    reExports += counts.reExports;
  }

  const visit = (node: ts.Node): void => {
    if (isFunctionLikeNode(node) && node.body) {
      const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
      functions.push({
        path: record.path,
        name: functionNameForNode(node),
        line: start.line + 1,
        cyclomatic: 1 + countDecisionPointsInBody(node.body),
        lines: Math.max(1, end.line - start.line + 1),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return { exportedSymbols, reExports };
}

export function summarizeSourceComplexityAndApi(
  sources: SourceRecord[],
  options: { topFunctionsLimit?: number; topModulesLimit?: number } = {},
): {
  complexityDistribution: ComplexityDistributionSummary;
  publicApiSurface: PublicApiSurfaceSummary;
} {
  const topFunctionsLimit = options.topFunctionsLimit ?? 15;
  const topModulesLimit = options.topModulesLimit ?? 15;
  const functions: FunctionComplexityRecord[] = [];
  const moduleStats = new Map<string, ModulePublicApiMetric>();
  const byRoot: Record<string, number> = {};
  let totalExportedSymbols = 0;
  let exportedReExports = 0;

  for (const record of sources) {
    const { exportedSymbols, reExports } = analyzeSingleSource(record, functions);
    totalExportedSymbols += exportedSymbols;
    exportedReExports += reExports;
    const root = record.path.split('/')[0] ?? 'unknown';
    byRoot[root] = (byRoot[root] ?? 0) + exportedSymbols;

    const moduleName = moduleForPath(record.path);
    const existing = moduleStats.get(moduleName) ?? {
      module: moduleName,
      fileCount: 0,
      exportedSymbols: 0,
      reExports: 0,
    };
    existing.fileCount += 1;
    existing.exportedSymbols += exportedSymbols;
    existing.reExports += reExports;
    moduleStats.set(moduleName, existing);
  }

  const topComplexFunctions = [...functions]
    .sort(
      (left, right) =>
        right.cyclomatic - left.cyclomatic ||
        right.lines - left.lines ||
        left.path.localeCompare(right.path) ||
        left.line - right.line,
    )
    .slice(0, topFunctionsLimit);

  const sortedModules = [...moduleStats.values()].sort(
    (left, right) =>
      right.exportedSymbols - left.exportedSymbols ||
      right.fileCount - left.fileCount ||
      left.module.localeCompare(right.module),
  );

  return {
    complexityDistribution: {
      fileCount: sources.length,
      functionCount: functions.length,
      cyclomatic: computeDistribution(functions.map((item) => item.cyclomatic)),
      functionLines: computeDistribution(functions.map((item) => item.lines)),
      topComplexFunctions,
    },
    publicApiSurface: {
      totalExportedSymbols,
      exportedReExports,
      byRoot: Object.fromEntries(Object.entries(byRoot).sort(([left], [right]) => left.localeCompare(right))),
      modules: sortedModules,
      topModulesByExports: sortedModules.slice(0, topModulesLimit),
    },
  };
}

function numericDelta(baseline: number | undefined, current: number | undefined, decimals = 4): number | null {
  if (typeof baseline !== 'number' || typeof current !== 'number') return null;
  if (!Number.isFinite(baseline) || !Number.isFinite(current)) return null;
  return Number((current - baseline).toFixed(decimals));
}

function computeModuleDeltas(
  baselineItems: Array<{ module: string; value: number }>,
  currentItems: Array<{ module: string; value: number }>,
  limit: number,
): ModuleDeltaRecord[] {
  const baseMap = new Map(baselineItems.map((item) => [item.module, item.value]));
  const currMap = new Map(currentItems.map((item) => [item.module, item.value]));
  const allModules = new Set([...baseMap.keys(), ...currMap.keys()]);
  const rows: ModuleDeltaRecord[] = [];
  for (const module of allModules) {
    const baseline = baseMap.get(module) ?? 0;
    const current = currMap.get(module) ?? 0;
    const delta = current - baseline;
    if (delta !== 0) {
      rows.push({ module, baseline, current, delta });
    }
  }
  return rows
    .sort(
      (left, right) =>
        Math.abs(right.delta) - Math.abs(left.delta) ||
        right.delta - left.delta ||
        left.module.localeCompare(right.module),
    )
    .slice(0, limit);
}

export function compareArchitectureHealthReports(
  baseline: ArchitectureHealthSnapshot,
  current: ArchitectureHealthSnapshot,
  options: { limit?: number } = {},
): ArchitectureHealthTrendComparison {
  const limit = options.limit ?? 10;
  return {
    baselineRevision: baseline.repository?.revision ?? 'unknown',
    currentRevision: current.repository?.revision ?? 'unknown',
    deltas: {
      fileCount: numericDelta(baseline.sourceCoverage?.fileCount, current.sourceCoverage?.fileCount, 0),
      resolvedFileEdges: numericDelta(
        baseline.dependencyGraph?.resolvedFileEdges,
        current.dependencyGraph?.resolvedFileEdges,
        0,
      ),
      cycleCount: numericDelta(baseline.dependencyGraph?.cycleCount, current.dependencyGraph?.cycleCount, 0),
      crossModuleEdgeCount: numericDelta(
        baseline.dependencyGraph?.crossModuleEdgeCount,
        current.dependencyGraph?.crossModuleEdgeCount,
        0,
      ),
      moduleCycleCount: numericDelta(
        baseline.dependencyGraph?.moduleCycleCount,
        current.dependencyGraph?.moduleCycleCount,
        0,
      ),
      layerCycleCount: numericDelta(
        baseline.dependencyGraph?.layerCycleCount,
        current.dependencyGraph?.layerCycleCount,
        0,
      ),
      propagationCost: numericDelta(
        baseline.dependencyGraph?.propagationCost?.propagationCost,
        current.dependencyGraph?.propagationCost?.propagationCost,
        4,
      ),
      averageTransitiveDependents: numericDelta(
        baseline.dependencyGraph?.propagationCost?.averageTransitiveDependents,
        current.dependencyGraph?.propagationCost?.averageTransitiveDependents,
        2,
      ),
      kernelBypassingPublicApi: numericDelta(
        baseline.dependencyGraph?.kernelCrossDomainApiEdges?.bypassingPublicApi,
        current.dependencyGraph?.kernelCrossDomainApiEdges?.bypassingPublicApi,
        0,
      ),
      runtimeArchitectureHelperCalls: numericDelta(
        baseline.checkerInventory?.runtimeArchitecture?.helperCallCount,
        current.checkerInventory?.runtimeArchitecture?.helperCallCount,
        0,
      ),
      multiModuleCommitRatio: numericDelta(
        baseline.changeCoupling?.crossModuleChangeSurface?.multiModuleCommitRatio,
        current.changeCoupling?.crossModuleChangeSurface?.multiModuleCommitRatio,
        4,
      ),
      totalExportedSymbols: numericDelta(
        baseline.publicApiSurface?.totalExportedSymbols,
        current.publicApiSurface?.totalExportedSymbols,
        0,
      ),
      cyclomaticP95: numericDelta(
        baseline.complexityDistribution?.cyclomatic?.p95,
        current.complexityDistribution?.cyclomatic?.p95,
        0,
      ),
      cyclomaticMax: numericDelta(
        baseline.complexityDistribution?.cyclomatic?.max,
        current.complexityDistribution?.cyclomatic?.max,
        0,
      ),
    },
    topModuleExportGrowth: computeModuleDeltas(
      (baseline.publicApiSurface?.modules ?? []).map((item) => ({
        module: item.module,
        value: item.exportedSymbols,
      })),
      (current.publicApiSurface?.modules ?? []).map((item) => ({
        module: item.module,
        value: item.exportedSymbols,
      })),
      limit,
    ),
    topModuleCouplingShifts: computeModuleDeltas(
      (baseline.dependencyGraph?.modules ?? []).map((item) => ({
        module: item.module,
        value: item.crossModuleEdgeCount,
      })),
      (current.dependencyGraph?.modules ?? []).map((item) => ({
        module: item.module,
        value: item.crossModuleEdgeCount,
      })),
      limit,
    ),
    policy: {
      blocking: false,
      note: 'Trend deltas are diagnostic evolution signals, not universal pass/fail thresholds.',
    },
  };
}
