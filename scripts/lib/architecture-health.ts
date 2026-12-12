import { resolve } from 'node:path';
import {
  SOURCE_ROOTS,
  analyzeSourceGraph,
  collectChangeCoupling,
  collectProductionTypeScriptSources,
  stronglyConnectedComponents,
  summarizeDependencyGraph,
  summarizeLayerDependencies,
  summarizePropagationCost,
  summarizeModuleCycles,
} from './architecture-health-graph.ts';
import {
  extractGateStepLabels,
  inventoryDurableMutationAuthority,
  inventoryModuleBoundaryChecker,
  inventoryRuntimeArchitectureChecker,
  inventorySemanticCheckerModule,
  inventorySourceDuplicationChecker,
  inventorySourceQualityChecker,
  inventoryTestGovernance,
  readOptional,
} from './architecture-health-inventory.ts';

import { collectMultiLanguageArchitectureCoverage } from './architecture-health-multilang.ts';
import { summarizeSourceComplexityAndApi } from './architecture-health-signals.ts';

export * from './architecture-health-graph.ts';
export {
  analyzeRustSources,
  analyzeSwiftSources,
  collectMultiLanguageArchitectureCoverage,
  parseCargoManifest,
  parseSwiftPackageManifest,
} from './architecture-health-multilang.ts';
export {
  compareArchitectureHealthReports,
  summarizeSourceComplexityAndApi,
} from './architecture-health-signals.ts';
export { inventoryRuntimeArchitectureChecker } from './architecture-health-inventory.ts';
export {
  ARCHITECTURE_FITNESS_POLICY_PATH,
  ARCHITECTURE_FITNESS_POLICY_SCHEMA,
  classifyFile,
  detectPolicyIntegrityViolations,
  loadArchitectureFitnessPolicy,
  parseArchitectureFitnessPolicy,
  resolveFileBudget,
  type ArchitectureFitnessFinding,
  type ArchitectureFitnessPolicy,
  type ArchitectureFitnessRuleId,
  type ScopedFitnessException,
} from './architecture-fitness-policy.ts';
export {
  countPhysicalLines,
  evaluateArchitectureFitness,
  evaluateRepositoryArchitectureFitness,
  type ArchitectureFitnessCoverage,
  type ArchitectureFitnessResult,
  type EvaluateArchitectureFitnessInput,
} from './architecture-fitness-ratchet.ts';

export function buildArchitectureHealthReport(options: {
  root: string;
  revision?: string;
  branch?: string;
  workingTree?: { changedPathCount: number; paths?: string[] };
}) {
  const root = resolve(options.root);
  const sources = collectProductionTypeScriptSources(root);
  const analysis = analyzeSourceGraph(sources);
  const cycles = stronglyConnectedComponents(analysis.graph);
  const moduleCycles = summarizeModuleCycles(analysis.graph);
  const graphSummary = summarizeDependencyGraph(analysis.graph);
  const layerSummary = summarizeLayerDependencies(analysis.graph);
  const propagationCost = summarizePropagationCost(analysis.graph);
  const changeCoupling = collectChangeCoupling(root, new Set(sources.map((item) => item.path)));
  const { complexityDistribution, publicApiSurface } = summarizeSourceComplexityAndApi(sources);
  const multiLanguageCoverage = collectMultiLanguageArchitectureCoverage(root);
  const sourceCountsByRoot: Record<string, number> = {};

  for (const source of sources) {
    const topLevel = source.path.split('/')[0];
    sourceCountsByRoot[topLevel] = (sourceCountsByRoot[topLevel] ?? 0) + 1;
  }

  const runtimeArchitectureSource = readOptional(root, 'scripts/check-runtime-architecture.mjs');
  const moduleBoundariesSource = readOptional(root, 'scripts/check-module-boundaries.mjs');
  const sourceDuplicationSource = readOptional(root, 'scripts/check-source-duplication.mjs');
  const sourceQualitySource = readOptional(root, 'scripts/check-source-quality.mjs');
  const governedGateSource = readOptional(root, 'scripts/run-governed-gate.ts');
  const mutationAuthority = inventoryDurableMutationAuthority(root);
  const testGovernance = inventoryTestGovernance(root);
  const packageSource = readOptional(root, 'package.json');
  const packageJson = packageSource ? JSON.parse(packageSource) : {};
  const scripts = packageJson.scripts ?? {};
  const semanticModules = [
    inventorySemanticCheckerModule(root, 'scripts/lib/durable-mutation-ownership.mjs'),
    inventorySemanticCheckerModule(root, 'scripts/lib/typescript-source-graph.mjs'),
    inventorySemanticCheckerModule(root, 'scripts/lib/dependency-boundary-guard.mjs'),
    inventorySemanticCheckerModule(root, 'scripts/lib/semantic-symbol-guard.mjs'),
  ].filter((item) => item !== undefined);
  const report = {
    schemaVersion: 'forge-architecture-health/v1',
    reportOnly: true,
    repository: {
      revision: options.revision ?? 'unknown',
      branch: options.branch ?? 'unknown',
      workingTree: options.workingTree ?? { changedPathCount: 0 },
    },
    sourceCoverage: {
      language: 'TypeScript',
      roots: [...SOURCE_ROOTS],
      fileCount: analysis.sourceFileCount,
      filesByRoot: Object.fromEntries(
        Object.entries(sourceCountsByRoot).sort(([left], [right]) => left.localeCompare(right)),
      ),
      includesAppsTypeScript: (sourceCountsByRoot.apps ?? 0) > 0,
    },
    dependencyGraph: {
      graphScope: 'static relative TypeScript imports resolved within the declared source roots',
      fileCount: analysis.graph.size,
      resolvedFileEdges: [...analysis.graph.values()].reduce((total, targets) => total + targets.size, 0),
      unresolvedRelativeSourceImports: analysis.unresolvedRelativeImports.length,
      unresolvedImportExamples: analysis.unresolvedRelativeImports.slice(0, 20),
      nonRelativeImportCount: analysis.nonRelativeImportCount,
      nonRelativeImportScope:
        'Includes package specifiers and configured aliases; not classified as external dependencies.',
      nonLiteralImportCount: analysis.nonLiteralImportCount,
      cycleCount: cycles.length,
      cycles: cycles.slice(0, 20),
      crossModuleEdgeCount: graphSummary.crossModuleEdgeCount,
      moduleCycleCount: moduleCycles.length,
      moduleCycles: moduleCycles.slice(0, 10),
      layerGrouping: 'top-level source-root prefixes; a dependency-direction heuristic, not an ownership contract',
      layerEdges: layerSummary.edges,
      layerCycleCount: layerSummary.cycles.length,
      layerCycles: layerSummary.cycles.slice(0, 10),
      layerReviewCandidates: layerSummary.reviewCandidates,
      kernelCrossDomainApiEdges: layerSummary.kernelCrossDomainApiEdges,
      moduleGrouping: 'directory-derived heuristic; not a declared ownership model',
      modules: graphSummary.modules.slice(0, 40),
      topFilesByFanOut: graphSummary.topFilesByFanOut,
      topFilesByFanIn: graphSummary.topFilesByFanIn,
      propagationCost,
    },
    changeCoupling,
    complexityDistribution,
    publicApiSurface,
    multiLanguageCoverage,
    checkerInventory: {
      runtimeArchitecture: runtimeArchitectureSource
        ? inventoryRuntimeArchitectureChecker(runtimeArchitectureSource)
        : undefined,
      moduleBoundaries: inventoryModuleBoundaryChecker(moduleBoundariesSource),
      sourceDuplication: inventorySourceDuplicationChecker(sourceDuplicationSource),
      sourceQuality: inventorySourceQualityChecker(sourceQualitySource),
      governedGateSteps: extractGateStepLabels(governedGateSource),
      semanticModules,
      mutationAuthority,
      testGovernance,
      workflowScripts: {
        sourceQuality: scripts['check:source-quality'],
        runtimeArchitecture: scripts['check:runtime-architecture'],
        taskGate: scripts['check:task'],
        mainGate: scripts['check:main'],
        releaseGate: scripts['check:release'],
      },
    },
    interpretation: {
      measuredFacts: [
        'Production TypeScript source-file and static relative-import counts',
        'Resolved file dependency edges and strongly connected components',
        'Directory-derived module fan-in, fan-out and cross-module edge counts',
        'Static-graph propagation cost and transitive dependent counts',
        'Current Runtime Architecture checker helper-call inventory',
        'Current Module Boundaries checker roots and explicit debt-ledger paths',
        'Source-quality tools, changed-file scope and legacy formatting baselines',
        'Task/Main/Release step labels extracted from the current governed-gate implementation',
        'Extracted semantic checker modules and their exported AST-based contracts',
        'Declared durable mutation owner symbols and explicit dependency-debt ledgers',
        'Test manifest registration, module/resource classification and path-module rules',
        'Layer-direction candidates and Kernel cross-domain public API edges from the relative import graph',
        'AST-based function cyclomatic complexity and line-length distributions',
        'Exported symbol counts and re-exports per module (public API surface)',
        'Git cross-module change surface and commit sample window dates',
        'Swift Package and Rust Cargo manifest, target/dependency, and lexical source inventories',
      ],
      heuristicSignals: [
        'Directory-derived module grouping is only a navigation heuristic',
        'High fan-in/fan-out identifies review candidates, not defects',
        'Git co-change coupling may reflect normal feature/contract pairing rather than a defect',
        'Cross-module edge counts do not establish semantic coupling or poor cohesion',
        'Layer-direction candidates require ownership review; composition roots may legitimately depend on adapters',
        'Module-level and layer-level strongly connected components are coarse aggregations, not file-level import cycles',
        'High cyclomatic complexity, long functions, or large module export counts are diagnostic signals, not universal blocking defects',
      ],
      unknowns: [
        'Semantic cohesion and responsibility alignment',
        'TypeScript path aliases and package export-map resolution',
        'Business-rule duplication that is not exact source duplication',
        'Runtime-created dependencies, reflection and dynamic module wiring',
        'Swift, Rust, generated code and non-TypeScript production dependencies',
        'Change coupling and propagation cost from representative Git history',
        'Whether a particular abstraction is valuable for its domain',
        'Direct filesystem/database mutation calls outside named durable owner symbols',
        'Behavioral coverage and assertion quality beyond test-manifest registration',
      ],
    },
    policy: {
      blocking: false,
      statement: 'This report is diagnostic evidence only. It does not change Task, Main or Release gate outcomes.',
    },
  };

  return report;
}
