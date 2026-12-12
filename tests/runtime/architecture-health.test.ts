import type { ArchitectureFitnessPolicy } from '../../scripts/lib/architecture-fitness-policy.ts';
import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { evaluateIncrementalWriteFeedback } from '../../src/runtime/control-plane/facade/architecture-write-feedback';
import { callRhProjectAdapter } from '../../adapters/mcp/runtime-gateway/rh-project-adapter';
import { allowedFacadeOperations } from '../../src/runtime/control-plane/facade';
import { uniqueExportedFunctionDeclarationViolationsFromSources } from '../../scripts/lib/durable-mutation-ownership.mjs';
import { dependencyBoundaryViolationsFromSources } from '../../scripts/lib/dependency-boundary-guard.mjs';
import {
  analyzeRustSources,
  analyzeSourceGraph,
  analyzeSwiftSources,
  buildArchitectureHealthReport,
  compareArchitectureHealthReports,
  evaluateArchitectureFitness,
  evaluateRepositoryArchitectureFitness,
  inventoryRuntimeArchitectureChecker,
  loadArchitectureFitnessPolicy,
  moduleForPath,
  stronglyConnectedComponents,
  summarizeChangeCouplingFromCommits,
  summarizeDependencyGraph,
  summarizeLayerDependencies,
  summarizePropagationCost,
  summarizeSourceComplexityAndApi,
} from '../../scripts/lib/architecture-health.ts';

describe('Durable mutation ownership AST contract', () => {
  test('counts exported function declarations while ignoring comments, strings and private functions', () => {
    const symbols = new Map([['ensureOwner', 'Owner creation']]);
    const violations = uniqueExportedFunctionDeclarationViolationsFromSources(
      [
        {
          path: 'src/owner.ts',
          source: [
            '// export function ensureOwner() {}',
            "const example = 'export function ensureOwner() {}';",
            'function ensureOwner() {}',
            'export',
            'async function ensureOwner',
            '  () {}',
            'export default function ensureOwner() {}',
            'export function* ensureOwner() {}',
            'export declare function ensureOwner(): void;',
          ].join('\n'),
        },
      ],
      symbols,
    );

    expect(violations.size).toBe(0);
  });

  test('rejects a second exported owner regardless of formatting', () => {
    const symbols = new Map([['ensureOwner', 'Owner creation']]);
    const violations = uniqueExportedFunctionDeclarationViolationsFromSources(
      [
        { path: 'src/owner.ts', source: 'export async function ensureOwner() {}' },
        { path: 'src/legacy.ts', source: 'export\nfunction ensureOwner\n() {}' },
      ],
      symbols,
    );

    expect([...violations]).toEqual([
      'Owner creation must have exactly one exported production owner; found 2 for ensureOwner',
    ]);
  });
});

describe('AST dependency contracts', () => {
  test('resolves TypeScript source imports including NodeNext JavaScript specifiers', () => {
    const result = analyzeSourceGraph([
      {
        path: 'src/a.ts',
        source: [
          "import { value } from './b.js';",
          "export { lazy } from './lazy';",
          "const required = require('./required');",
          "const dynamic = import('./dynamic.js');",
          'const unknown = import(moduleName);',
          "import requiredEquals = require('./required-equals');",
          "import settings from './settings.json';",
          "import external from 'some-package';",
        ].join('\n'),
      },
      { path: 'src/b.ts', source: 'export const value = 1;' },
      { path: 'src/lazy.ts', source: 'export const lazy = true;' },
      { path: 'src/required.ts', source: 'export const required = true;' },
      { path: 'src/dynamic.ts', source: 'export const dynamic = true;' },
      { path: 'src/required-equals.ts', source: 'export const requiredEquals = true;' },
    ]);

    expect([...(result.graph.get('src/a.ts') ?? [])].sort()).toEqual([
      'src/b.ts',
      'src/dynamic.ts',
      'src/lazy.ts',
      'src/required-equals.ts',
      'src/required.ts',
    ]);
    expect(result.unresolvedRelativeImports).toEqual([]);
    expect(result.nonRelativeImportCount).toBe(1);
    expect(result.nonLiteralImportCount).toBe(1);
    expect(result.imports.some((item) => item.kind === 'require')).toBe(true);
    expect(result.imports.some((item) => item.kind === 'import-equals')).toBe(true);
    expect(result.imports.some((item) => item.kind === 'dynamic-import')).toBe(true);
  });

  test('enforces dependency boundaries from AST imports, not comments or strings', () => {
    const violations = dependencyBoundaryViolationsFromSources(
      [
        {
          path: 'packages/kernel/scheduler/domain/rogue.ts',
          source: [
            "// import { fake } from '../../../../adapters/provider/comment.js';",
            'const documentation = "from \'../../../../adapters/provider/string.js\'";',
            "import { provider } from '../../../../adapters/provider/adapter.js';",
            "const lazy = import('../../../../adapters/provider/dynamic.js');",
            "const required = require('../../../../adapters/provider/required');",
            'const unknown = import(adapterPath);',
          ].join('\n'),
        },
        {
          path: 'packages/kernel/scheduler/domain/valid.ts',
          source: "import { schedule } from '../api/index.js';",
        },
        {
          path: 'packages/kernel/scheduler/domain/alias.ts',
          source: "import provider from '@forge/adapters/provider';",
        },
        { path: 'adapters/provider/adapter.ts', source: 'export const provider = true;' },
        { path: 'adapters/provider/dynamic.ts', source: 'export const dynamic = true;' },
        { path: 'adapters/provider/required.ts', source: 'export const required = true;' },
      ],
      [
        {
          id: 'kernel-scheduler-no-provider-adapters',
          fromPathPrefix: 'packages/kernel/scheduler/',
          specifierPattern: /adapters\//,
          targetPathPattern: /^adapters\//,
          description: 'Kernel Scheduler must not import provider adapters',
        },
      ],
    );

    expect(violations).toEqual([
      'dependency-boundary[kernel-scheduler-no-provider-adapters]: Kernel Scheduler must not import provider adapters: packages/kernel/scheduler/domain/alias.ts:1 -> @forge/adapters/provider',
      'dependency-boundary[kernel-scheduler-no-provider-adapters]: Kernel Scheduler must not import provider adapters: packages/kernel/scheduler/domain/rogue.ts:3 -> adapters/provider/adapter.ts',
      'dependency-boundary[kernel-scheduler-no-provider-adapters]: Kernel Scheduler must not import provider adapters: packages/kernel/scheduler/domain/rogue.ts:4 -> adapters/provider/dynamic.ts',
      'dependency-boundary[kernel-scheduler-no-provider-adapters]: Kernel Scheduler must not import provider adapters: packages/kernel/scheduler/domain/rogue.ts:5 -> adapters/provider/required.ts',
    ]);
  });

  test('distinguishes loop-bound path expressions from other dynamic checker targets', () => {
    const inventory = inventoryRuntimeArchitectureChecker(
      "for (const path of sourceFiles('src')) { forbid(path, /legacy/, 'legacy path remains absent'); }",
    );

    expect(inventory.dynamicTargetCallCount).toBe(1);
    expect(inventory.loopBoundTargetCallCount).toBe(1);
    expect(inventory.otherDynamicTargetCallCount).toBe(0);
    expect(inventory.callSites[0]).toMatchObject({
      targetExpression: 'path',
      iterationContext: "for-of: const path of sourceFiles('src')",
    });
  });
});

describe('Architecture Health diagnostics', () => {
  test('reports unresolved local source imports without treating assets as source files', () => {
    const result = analyzeSourceGraph([
      {
        path: 'src/a.ts',
        source: "import missing from './missing.js'; import settings from './settings.json';",
      },
    ]);

    expect(result.unresolvedRelativeImports).toEqual([{ from: 'src/a.ts', specifier: './missing.js', line: 1 }]);
  });

  test('finds strongly connected components and ignores acyclic dependencies', () => {
    const graph = new Map<string, Set<string>>([
      ['a.ts', new Set(['b.ts'])],
      ['b.ts', new Set(['a.ts', 'c.ts'])],
      ['c.ts', new Set()],
      ['d.ts', new Set(['d.ts'])],
    ]);

    expect(stronglyConnectedComponents(graph)).toEqual([['a.ts', 'b.ts'], ['d.ts']]);
  });

  test('uses path-derived module grouping only for diagnostic graph aggregation', () => {
    expect(moduleForPath('packages/kernel/scheduler/domain/schedule.ts')).toBe('packages/kernel/scheduler');
    expect(moduleForPath('src/runtime/plugins/gmail-adapter.ts')).toBe('src/runtime/plugins');
    expect(moduleForPath('adapters/mcp/server.ts')).toBe('adapters/mcp');
    expect(moduleForPath('src/effects/controller-home.ts')).toBe('src/effects');
    expect(moduleForPath('packages/kernel/index.ts')).toBe('packages/kernel');
  });

  test('summarizes layer direction and Kernel public API crossings', () => {
    const summary = summarizeLayerDependencies(
      new Map([
        [
          'packages/kernel/scheduler/domain/schedule.ts',
          new Set([
            'packages/kernel/identity/api/index.ts',
            'packages/kernel/identity/infrastructure/identity-store.ts',
            'src/runtime/evidence/event-ledger.ts',
          ]),
        ],
        ['adapters/mcp/runtime-gateway/controller.ts', new Set(['src/cli/commands/runtime.ts'])],
        ['src/runtime/execution/worker.ts', new Set(['adapters/mcp/tool-mapping/tools.ts'])],
      ]),
    );

    expect(summary.reviewCandidates.find((item) => item.from === 'kernel' && item.to === 'runtime')?.count).toBe(1);
    expect(summary.reviewCandidates.find((item) => item.from === 'adapters' && item.to === 'cli')?.count).toBe(1);
    expect(summary.reviewCandidates.find((item) => item.from === 'runtime' && item.to === 'adapters')?.count).toBe(1);
    expect(summary.kernelCrossDomainApiEdges).toMatchObject({
      total: 2,
      throughPublicApi: 1,
      bypassingPublicApi: 1,
    });
  });

  test('summarizes file and cross-module fan-in/fan-out', () => {
    const graph = new Map<string, Set<string>>([
      ['src/runtime/a/one.ts', new Set(['src/runtime/b/two.ts'])],
      ['src/runtime/b/two.ts', new Set(['src/runtime/a/one.ts'])],
      ['src/runtime/c/three.ts', new Set(['src/runtime/a/one.ts'])],
    ]);

    const summary = summarizeDependencyGraph(graph);
    const moduleA = summary.modules.find((item) => item.module === 'src/runtime/a');
    const moduleB = summary.modules.find((item) => item.module === 'src/runtime/b');

    expect(summary.crossModuleEdgeCount).toBe(3);
    expect(moduleA?.incomingModuleCount).toBe(2);
    expect(moduleA?.outgoingModuleCount).toBe(1);
    expect(moduleB?.incomingModuleCount).toBe(1);
  });

  test('classifies source-shape assertions separately from structural invariants', () => {
    const inventory = inventoryRuntimeArchitectureChecker(
      [
        "requireText('src/a.ts', 'stable marker');",
        "forbid('src/b.ts', /legacy/, 'legacy implementation remains absent');",
        'requireAcyclicProductionTypeScript();',
      ].join('\n'),
    );

    expect(inventory.helperCallCount).toBe(3);
    expect(inventory.callSites).toHaveLength(3);
    expect(inventory.callsByTarget['src/a.ts']).toBe(1);
    expect(inventory.callsByClassification['source-shape-assertion']).toBe(1);
    expect(inventory.callsByClassification['source-pattern-assertion']).toBe(1);
    expect(inventory.callsByClassification['structural-invariant']).toBe(1);
    expect(inventory.literalTargetCallCount).toBe(2);
  });

  test('builds a report-only baseline from the current repository', () => {
    const report = buildArchitectureHealthReport({
      root: process.cwd(),
      revision: 'fixture-revision',
      branch: 'fixture-branch',
      workingTree: { changedPathCount: 0 },
    });

    expect(report.schemaVersion).toBe('forge-architecture-health/v1');
    expect(report.reportOnly).toBe(true);
    expect(report.policy.blocking).toBe(false);
    expect(report.sourceCoverage.fileCount).toBeGreaterThan(0);
    expect(report.dependencyGraph.fileCount).toBe(report.sourceCoverage.fileCount);
    expect(report.checkerInventory.runtimeArchitecture?.helperCallCount).toBeGreaterThan(0);
    expect(report.checkerInventory.sourceQuality?.scope).toBe('changed source files');
    expect(report.checkerInventory.sourceQuality?.legacyBiomeFormatPathCount).toBeGreaterThan(0);
    expect(report.checkerInventory.governedGateSteps?.task).toContain('source quality (format, lint, complexity)');
    expect(report.checkerInventory.governedGateSteps?.main).toContain('task checks');
    expect(report.checkerInventory.semanticModules?.[0]?.exportedFunctions).toContain(
      'durableMutationOwnerViolationsFromSources',
    );
    expect(
      report.checkerInventory.semanticModules?.some(
        (item) =>
          item.path.endsWith('typescript-source-graph.mjs') && item.exportedFunctions.includes('analyzeSourceGraph'),
      ),
    ).toBe(true);
    expect(
      report.checkerInventory.semanticModules?.some(
        (item) =>
          item.path.endsWith('dependency-boundary-guard.mjs') &&
          item.exportedFunctions.includes('dependencyBoundaryViolationsFromSources'),
      ),
    ).toBe(true);
    expect(report.checkerInventory.runtimeArchitecture?.callsByClassification['dependency-graph-invariant']).toBe(10);
    expect(
      report.checkerInventory.runtimeArchitecture?.callSites
        .filter((item) => item.helper === 'requireImportBoundary')
        .map((item) => item.ruleId)
        .sort(),
    ).toEqual([
      'control-plane-no-gateway-transport',
      'kernel-scheduler-no-provider-adapters',
      'process-dispatch-no-mcp-transport',
      'production-no-retired-kernel-progression-imports',
      'protocol-neutral-tool-authority-no-transport-adapters',
      'repository-dispatch-no-mcp-transport',
      'runtime-no-controller-session-store',
      'runtime-no-kernel-internal-imports',
      'runtime-no-legacy-schedule-store',
      'workflow-runtime-no-runtime-or-adapter-imports',
    ]);
    const schedulerBoundary = report.checkerInventory.runtimeArchitecture?.callSites.find(
      (item) => item.ruleId === 'kernel-scheduler-no-provider-adapters',
    );
    expect(schedulerBoundary?.target).toBe('packages/kernel/scheduler/');
    expect(schedulerBoundary?.targetPathPattern).toContain('adapters');
    expect(schedulerBoundary?.detail).toBe('Kernel Scheduler must not import provider adapters');
    const planAuthority = report.checkerInventory.runtimeArchitecture?.callSites.find(
      (item) => item.helper === 'requireNoRetiredPlanExecutionAuthority',
    );
    expect(planAuthority?.classification).toBe('semantic-invariant');
    expect(planAuthority?.detail).toContain('retired PlanStep execution writers');
    const hidReadiness = report.checkerInventory.runtimeArchitecture?.callSites.find(
      (item) => item.helper === 'requireHidStatusPassiveReadContract',
    );
    expect(hidReadiness?.classification).toBe('semantic-invariant');
    expect(hidReadiness?.detail).toContain('passive Computer manifest reads');
    const thinProject = report.checkerInventory.runtimeArchitecture?.callSites.find(
      (item) => item.helper === 'requireThinRhProjectBoundary',
    );
    expect(thinProject?.classification).toBe('semantic-invariant');
    expect(thinProject?.detail).toContain('preserve semantic authority');
    expect(thinProject?.targetExpression).toBeUndefined();
    expect(
      report.checkerInventory.semanticModules?.some(
        (item) =>
          item.path.endsWith('semantic-symbol-guard.mjs') &&
          item.exportedFunctions.includes('forbiddenIdentifierReferenceViolationsFromSources'),
      ),
    ).toBe(true);
    expect(
      report.checkerInventory.runtimeArchitecture?.callSites.some(
        (item) => item.helper === 'requireImportBoundary' && item.ruleId === 'kernel-scheduler-no-provider-adapters',
      ),
    ).toBe(true);
    expect(report.dependencyGraph.layerEdges.length).toBeGreaterThan(0);
    expect(report.dependencyGraph.kernelCrossDomainApiEdges.total).toBeGreaterThan(0);
    expect(report.checkerInventory.mutationAuthority?.declaredOwnerCount).toBeGreaterThan(0);
    expect(report.checkerInventory.mutationAuthority?.guards.duplicateNamedOwnerDefinitions).toBe(true);
    expect(report.checkerInventory.mutationAuthority?.guards.requirementNamespaceDirectWriter).toBe(true);
    expect(report.checkerInventory.mutationAuthority?.guards.guardedRequirementNamespace).toEqual(['requirement']);
    expect(report.checkerInventory.mutationAuthority?.guards.uniqueExportedMutationOwner).toBe(true);
    expect(report.checkerInventory.mutationAuthority?.dependencyDebtLedgers.kernelLegacy.edgeCount).toBe(
      report.checkerInventory.mutationAuthority?.dependencyDebtLedgers.kernelLegacy.edges.length,
    );
    expect(report.checkerInventory.mutationAuthority?.dependencyDebtLedgers.runtimeToCli.edgeCount).toBe(
      report.checkerInventory.mutationAuthority?.dependencyDebtLedgers.runtimeToCli.edges.length,
    );
    expect(report.checkerInventory.mutationAuthority?.dependencyDebtLedgers.adapterToCli.edgeCount).toBe(6);
    expect(report.checkerInventory.moduleBoundaries?.debtLedgers).toContain(
      'scripts/testing/adapter-cli-edge-debt.json',
    );
    expect(report.checkerInventory.moduleBoundaries?.observedMechanisms).toContain(
      'Adapter-to-CLI exact shrinking-debt ledger',
    );
    expect(report.checkerInventory.testGovernance?.registeredTestCount).toBe(
      report.checkerInventory.testGovernance?.onDiskTestFileCount,
    );
    expect(report.checkerInventory.testGovernance?.unregisteredTestFileCount).toBe(0);
    expect(report.checkerInventory.testGovernance?.missingRegisteredTestFileCount).toBe(0);
    expect(report.interpretation.unknowns).toContain('Semantic cohesion and responsibility alignment');
    expect(report.interpretation.unknowns).toContain('TypeScript path aliases and package export-map resolution');
  });
});

describe('rh_project operation routing & retired lifecycle contracts (#745)', () => {
  test('rejects retired lifecycle, controller-claim, and plan-approval operations at runtime', async () => {
    const retiredOperations = [
      'continue',
      'verify',
      'review',
      'finalize',
      'stop',
      'delegate',
      'controller_get_owner',
      'controller_claim',
      'controller_disposition',
      'controller_release',
      'plan_approve',
      'plan_accept_step',
      'plan_supersede',
    ];
    for (const operation of retiredOperations) {
      expect(allowedFacadeOperations('rh_project')).not.toContain(operation);
      const response = await callRhProjectAdapter({} as never, { operation });
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response)).toContain(`Invalid rh_project operation: ${operation}`);
    }
  });

  test('exposes launcher_start, requirement, plan, and repair operations in the canonical rh_project ABI', () => {
    const allowed = allowedFacadeOperations('rh_project');
    expect(allowed).toContain('launcher_start');
    expect(allowed).toContain('repair');
    expect(allowed).toContain('requirement_create');
    expect(allowed).toContain('requirement_get');
    expect(allowed).toContain('plan_create');
    expect(allowed).toContain('plan_get');
  });
});

describe('Propagation cost and change coupling diagnostics (#745)', () => {
  test('computes transitive propagation cost and impact ranking on a directed graph', () => {
    const graph = new Map<string, Set<string>>([
      ['src/a.ts', new Set(['src/b.ts'])],
      ['src/b.ts', new Set(['src/c.ts'])],
      ['src/c.ts', new Set()],
    ]);
    const summary = summarizePropagationCost(graph);
    expect(summary.nodeCount).toBe(3);
    // Reach with self: c=3 (a,b,c), b=2 (a,b), a=1 (a) => 6 / 9 = 0.6667
    expect(summary.propagationCost).toBe(0.6667);
    expect(summary.averageTransitiveDependents).toBe(1);
    expect(summary.topFilesByTransitiveImpact[0]).toEqual({
      path: 'src/c.ts',
      directFanIn: 1,
      transitiveDependents: 2,
    });
  });

  test('computes co-change coupling while ignoring bulk commits', () => {
    const commits = [
      ['src/a.ts', 'src/b.ts'],
      ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      ['src/a.ts', 'src/b.ts'],
      ['src/a.ts', 'src/b.ts'],
      ['src/a.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'],
    ];
    const summary = summarizeChangeCouplingFromCommits(commits, { maxFilesPerCommit: 4, minCoChanges: 4 });
    expect(summary.analyzedCommitCount).toBe(4);
    expect(summary.ignoredBulkCommitCount).toBe(1);
    expect(summary.pairs).toEqual([
      {
        fileA: 'src/a.ts',
        fileB: 'src/b.ts',
        coChangeCount: 4,
        commitsA: 4,
        commitsB: 4,
        jaccard: 1,
      },
    ]);
  });

  test('includes propagation cost and change coupling in the repository baseline report', () => {
    const repo = mkdtempSync(join(tmpdir(), 'forge-architecture-history-'));
    let report: ReturnType<typeof buildArchitectureHealthReport>;
    try {
      gitFixture(repo, ['init', '-q', '-b', 'main']);
      writeFixtureFile(
        repo,
        'src/runtime/a/service.ts',
        "import { helper } from '../b/helper';\nexport function service() { return helper(); }\n",
      );
      writeFixtureFile(repo, 'src/runtime/b/helper.ts', 'export function helper() { return 1; }\n');
      gitFixture(repo, ['add', '.']);
      gitFixture(repo, ['commit', '-q', '-m', 'initial modules']);
      writeFixtureFile(
        repo,
        'src/runtime/a/service.ts',
        "import { helper } from '../b/helper';\nexport function service() { return helper() + 1; }\n",
      );
      writeFixtureFile(repo, 'src/runtime/b/helper.ts', 'export function helper() { return 2; }\n');
      gitFixture(repo, ['add', '.']);
      gitFixture(repo, ['commit', '-q', '-m', 'coupled module change']);
      report = buildArchitectureHealthReport({ root: repo });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
    expect(report.dependencyGraph.propagationCost.nodeCount).toBe(report.dependencyGraph.fileCount);
    expect(report.dependencyGraph.propagationCost.propagationCost).toBeGreaterThan(0);
    expect(report.dependencyGraph.propagationCost.propagationCost).toBeLessThanOrEqual(1);
    expect(report.changeCoupling.available).toBe(true);
    expect(report.changeCoupling.analyzedCommitCount).toBeGreaterThan(0);
    expect(report.changeCoupling.sampleWindow.newestCommitDate).toBeTruthy();
    expect(report.changeCoupling.sampleWindow.oldestCommitDate).toBeTruthy();
    expect(report.changeCoupling.crossModuleChangeSurface.averageModulesPerCommit).toBeGreaterThan(0);
    expect(report.complexityDistribution.functionCount).toBeGreaterThan(0);
    expect(report.complexityDistribution.cyclomatic.max).toBeGreaterThanOrEqual(
      report.complexityDistribution.cyclomatic.p95,
    );
    expect(report.publicApiSurface.totalExportedSymbols).toBeGreaterThan(0);
    expect(report.publicApiSurface.topModulesByExports.length).toBeGreaterThan(0);
  });
});

describe('P1 architecture evolution signals (#745)', () => {
  test('computes cross-module change surface and module-pair co-change coupling', () => {
    const commits = [
      ['src/runtime/a/one.ts', 'src/runtime/b/two.ts'],
      ['src/runtime/a/one.ts', 'src/runtime/b/two.ts'],
      ['src/runtime/a/one.ts', 'src/runtime/a/other.ts'],
      ['src/runtime/a/one.ts', 'src/runtime/b/two.ts', 'src/runtime/c/three.ts'],
    ];
    const summary = summarizeChangeCouplingFromCommits(commits, { minCoChanges: 3 });
    expect(summary.crossModuleChangeSurface.multiModuleCommitCount).toBe(3);
    expect(summary.crossModuleChangeSurface.multiModuleCommitRatio).toBe(0.75);
    expect(summary.crossModuleChangeSurface.averageModulesPerCommit).toBe(2);
    expect(summary.crossModuleChangeSurface.maxModulesPerCommit).toBe(3);
    expect(summary.crossModuleChangeSurface.topModulePairs).toEqual([
      {
        moduleA: 'src/runtime/a',
        moduleB: 'src/runtime/b',
        coChangeCount: 3,
        commitsA: 4,
        commitsB: 3,
        jaccard: 0.75,
      },
    ]);
  });

  test('computes AST cyclomatic complexity distribution and public API surface without counting comments or strings', () => {
    const result = summarizeSourceComplexityAndApi([
      {
        path: 'src/runtime/alpha/service.ts',
        source: [
          '// if (a && b || c) export function fake() {}',
          "const text = 'if (x) { return y ? 1 : 2; }';",
          'export const A = 1, B = 2;',
          'export interface AlphaConfig { enabled: boolean }',
          'export function evaluate(x: number, y?: number): number {',
          '  const helper = (v: number) => (v > 0 ? v : 0);',
          '  if (x > 0 && (y ?? 0) > 0) {',
          '    return helper(x);',
          '  }',
          '  return x || 0;',
          '}',
        ].join('\n'),
      },
      {
        path: 'src/runtime/alpha/index.ts',
        source: ["export { evaluate, A } from './service.js';", "export * from './types.js';"].join('\n'),
      },
    ]);

    expect(result.complexityDistribution.fileCount).toBe(2);
    expect(result.complexityDistribution.functionCount).toBe(2);
    const evaluateFn = result.complexityDistribution.topComplexFunctions.find((fn) => fn.name === 'evaluate');
    const helperFn = result.complexityDistribution.topComplexFunctions.find((fn) => fn.name === 'helper');
    // evaluate: base 1 + if + && + ?? + || = 5 (nested arrow's ?: belongs to helper)
    expect(evaluateFn?.cyclomatic).toBe(5);
    // helper: base 1 + ?: = 2
    expect(helperFn?.cyclomatic).toBe(2);
    // exports: service.ts has A, B, AlphaConfig, evaluate (4); index.ts has re-exports evaluate, A, * (3)
    expect(result.publicApiSurface.totalExportedSymbols).toBe(7);
    expect(result.publicApiSurface.exportedReExports).toBe(3);
    expect(result.publicApiSurface.byRoot).toEqual({ src: 7 });
    expect(result.publicApiSurface.topModulesByExports[0]).toEqual({
      module: 'src/runtime/alpha',
      fileCount: 2,
      exportedSymbols: 7,
      reExports: 3,
    });
  });

  test('compares architecture health snapshots as non-blocking evolution trend deltas', () => {
    const trend = compareArchitectureHealthReports(
      {
        repository: { revision: 'base123' },
        sourceCoverage: { fileCount: 740 },
        dependencyGraph: {
          resolvedFileEdges: 2900,
          cycleCount: 0,
          crossModuleEdgeCount: 1700,
          moduleCycleCount: 1,
          layerCycleCount: 1,
          kernelCrossDomainApiEdges: { bypassingPublicApi: 0 },
          propagationCost: { propagationCost: 0.085, averageTransitiveDependents: 62.5 },
          modules: [{ module: 'src/runtime/control-plane', crossModuleEdgeCount: 170 }],
        },
        changeCoupling: { crossModuleChangeSurface: { multiModuleCommitRatio: 0.4 } },
        complexityDistribution: { cyclomatic: { p95: 12, max: 40 } },
        publicApiSurface: {
          totalExportedSymbols: 1000,
          modules: [{ module: 'src/runtime/control-plane', exportedSymbols: 200 }],
        },
        checkerInventory: { runtimeArchitecture: { helperCallCount: 500 } },
      },
      {
        repository: { revision: 'curr456' },
        sourceCoverage: { fileCount: 751 },
        dependencyGraph: {
          resolvedFileEdges: 2976,
          cycleCount: 0,
          crossModuleEdgeCount: 1784,
          moduleCycleCount: 1,
          layerCycleCount: 1,
          kernelCrossDomainApiEdges: { bypassingPublicApi: 0 },
          propagationCost: { propagationCost: 0.0854, averageTransitiveDependents: 63.11 },
          modules: [{ module: 'src/runtime/control-plane', crossModuleEdgeCount: 177 }],
        },
        changeCoupling: { crossModuleChangeSurface: { multiModuleCommitRatio: 0.35 } },
        complexityDistribution: { cyclomatic: { p95: 11, max: 38 } },
        publicApiSurface: {
          totalExportedSymbols: 1025,
          modules: [{ module: 'src/runtime/control-plane', exportedSymbols: 215 }],
        },
        checkerInventory: { runtimeArchitecture: { helperCallCount: 485 } },
      },
    );

    expect(trend.baselineRevision).toBe('base123');
    expect(trend.currentRevision).toBe('curr456');
    expect(trend.policy.blocking).toBe(false);
    expect(trend.deltas).toEqual({
      fileCount: 11,
      resolvedFileEdges: 76,
      cycleCount: 0,
      crossModuleEdgeCount: 84,
      moduleCycleCount: 0,
      layerCycleCount: 0,
      propagationCost: 0.0004,
      averageTransitiveDependents: 0.61,
      kernelBypassingPublicApi: 0,
      runtimeArchitectureHelperCalls: -15,
      multiModuleCommitRatio: -0.05,
      totalExportedSymbols: 25,
      cyclomaticP95: -1,
      cyclomaticMax: -2,
    });
    expect(trend.topModuleExportGrowth).toEqual([
      { module: 'src/runtime/control-plane', baseline: 200, current: 215, delta: 15 },
    ]);
    expect(trend.topModuleCouplingShifts).toEqual([
      { module: 'src/runtime/control-plane', baseline: 170, current: 177, delta: 7 },
    ]);
  });
});

describe('P2 multi-language architecture coverage (#745)', () => {
  test('inventories Swift package manifests, declarations, and imports while ignoring comments', () => {
    const summary = analyzeSwiftSources(
      [
        {
          path: 'apps/desktop-native/Sources/ForgeNative/Sample.swift',
          source: [
            '// import FakeFramework',
            '/* struct Ignored {} */',
            'import SwiftUI',
            'import Foundation',
            'struct SampleView: View {}',
            'final class Store {}',
            'actor Coordinator {}',
            'extension SampleView {}',
          ].join('\n'),
        },
        {
          path: 'apps/desktop-native/Tests/ForgeNativeTests/SampleTests.swift',
          source: 'import XCTest\nfinal class SampleTests: XCTestCase {}',
        },
      ],
      [
        {
          path: 'apps/desktop-native/Package.swift',
          source: [
            'let package = Package(',
            '  name: "ForgeNative",',
            '  targets: [',
            '    .executableTarget(name: "ForgeNative"),',
            '    .testTarget(name: "ForgeNativeTests", dependencies: ["ForgeNative"])',
            '  ]',
            ')',
          ].join('\n'),
        },
      ],
    );

    expect(summary.manifests).toEqual([
      {
        path: 'apps/desktop-native/Package.swift',
        name: 'ForgeNative',
        targets: [
          { kind: 'executableTarget', name: 'ForgeNative' },
          { kind: 'testTarget', name: 'ForgeNativeTests' },
        ],
      },
    ]);
    expect(summary.productionFileCount).toBe(1);
    expect(summary.testFileCount).toBe(1);
    expect(summary.imports).toEqual({ Foundation: 1, SwiftUI: 1 });
    expect(summary.declarations).toEqual({
      structs: 1,
      classes: 1,
      enums: 0,
      actors: 1,
      protocols: 0,
      extensions: 1,
    });
  });

  test('inventories Rust Cargo manifests, internal modules, public items, and tauri commands', () => {
    const summary = analyzeRustSources(
      [
        {
          path: 'apps/desktop-native/bridge/src/main.rs',
          source: [
            '// mod commented_out;',
            'mod native_bridge;',
            '#[tauri::command]',
            'pub async fn ping() -> String { "ok".into() }',
            'pub struct BridgeState {}',
          ].join('\n'),
        },
      ],
      [
        {
          path: 'apps/desktop-native/bridge/Cargo.toml',
          source: [
            '[package]',
            'name = "forge-desktop"',
            'version = "0.1.0"',
            'edition = "2021"',
            '[dependencies]',
            'tauri = { version = "2" }',
            'serde = { version = "1", features = ["derive"] }',
          ].join('\n'),
        },
      ],
    );

    expect(summary.manifests).toEqual([
      {
        path: 'apps/desktop-native/bridge/Cargo.toml',
        name: 'forge-desktop',
        version: '0.1.0',
        edition: '2021',
        dependencyCount: 2,
        dependencies: ['serde', 'tauri'],
      },
    ]);
    expect(summary.fileCount).toBe(1);
    expect(summary.internalModules).toEqual(['native_bridge']);
    expect(summary.publicItems).toBe(2);
    expect(summary.tauriCommands).toBe(1);
  });

  test('includes Swift and Rust multi-language coverage in the repository baseline report', () => {
    const report = buildArchitectureHealthReport({ root: process.cwd() });
    expect(report.multiLanguageCoverage.swift.manifests.some((m) => m.name === 'ForgeNative')).toBe(true);
    expect(report.multiLanguageCoverage.swift.productionFileCount).toBeGreaterThan(0);
    expect(report.multiLanguageCoverage.rust.manifests.some((m) => m.name === 'forge-desktop')).toBe(true);
    expect(report.multiLanguageCoverage.rust.fileCount).toBeGreaterThan(0);
    expect(report.multiLanguageCoverage.limitations.length).toBeGreaterThan(0);
  });
});

function makeLines(count: number, body = 'export const v = 1;'): string {
  return Array.from({ length: count }, (_, idx) => (idx === 0 ? body : `// line ${idx + 1}`)).join('\n') + '\n';
}

describe('Architecture Fitness structural ratchet (#755 P0.1/P0.2)', () => {
  const policy = loadArchitectureFitnessPolicy(process.cwd());

  test('blocks 750->850 and 5000->5100 growth while accepting 5000->5000 and 5000->4800', () => {
    const baseSources = [
      { path: 'src/runtime/foo.ts', source: makeLines(750) },
      { path: 'src/runtime/hotspot.ts', source: makeLines(5000) },
    ];

    const blockedCrossLimit = evaluateArchitectureFitness({
      baseSources,
      candidateSources: [
        { path: 'src/runtime/foo.ts', source: makeLines(850) },
        { path: 'src/runtime/hotspot.ts', source: makeLines(5000) },
      ],
      trustedPolicy: policy,
    });
    expect(blockedCrossLimit.passed).toBe(false);
    expect(
      blockedCrossLimit.findings.some(
        (f) => f.ruleId === 'arch.file-budget.ratchet-growth' && f.path === 'src/runtime/foo.ts',
      ),
    ).toBe(true);

    const blockedHotspotGrowth = evaluateArchitectureFitness({
      baseSources,
      candidateSources: [
        { path: 'src/runtime/foo.ts', source: makeLines(750) },
        { path: 'src/runtime/hotspot.ts', source: makeLines(5100) },
      ],
      trustedPolicy: policy,
    });
    expect(blockedHotspotGrowth.passed).toBe(false);
    expect(
      blockedHotspotGrowth.findings.some(
        (f) => f.ruleId === 'arch.file-budget.ratchet-growth' && f.path === 'src/runtime/hotspot.ts',
      ),
    ).toBe(true);

    const acceptedFlatAndShrink = evaluateArchitectureFitness({
      baseSources,
      candidateSources: [
        { path: 'src/runtime/foo.ts', source: makeLines(750) },
        { path: 'src/runtime/hotspot.ts', source: makeLines(4800) },
      ],
      trustedPolicy: policy,
    });
    expect(acceptedFlatAndShrink.passed).toBe(true);
    expect(acceptedFlatAndShrink.summary.blockingCount).toBe(0);
  });

  test('enforces role budgets, advisory test classification, exclusions, and valid multi-file refactors', () => {
    const result = evaluateArchitectureFitness({
      baseSources: [{ path: 'src/runtime/big.ts', source: makeLines(1000) }],
      candidateSources: [
        { path: 'src/runtime/big.ts', source: makeLines(600) },
        { path: 'src/runtime/big-helper.ts', source: makeLines(450) },
        {
          path: 'apps/desktop-native/Sources/ForgeNative/UI/NewPanel.swift',
          source: makeLines(720, 'struct NewPanel {}'),
        },
        { path: 'tests/runtime/big.test.ts', source: makeLines(950) },
        { path: 'src/runtime/schema.generated.ts', source: makeLines(2000) },
      ],
      trustedPolicy: policy,
    });
    expect(result.passed).toBe(false);
    expect(result.findings.filter((f) => f.severity === 'blocking').map((f) => f.path)).toEqual([
      'apps/desktop-native/Sources/ForgeNative/UI/NewPanel.swift',
    ]);
    expect(
      result.findings.some((f) => f.ruleId === 'arch.file-budget.advisory' && f.path === 'src/runtime/big-helper.ts'),
    ).toBe(true);
    expect(
      result.findings.some((f) => f.ruleId === 'arch.file-budget.advisory' && f.path === 'tests/runtime/big.test.ts'),
    ).toBe(true);
    expect(result.findings.some((f) => f.path === 'src/runtime/schema.generated.ts')).toBe(false);
  });

  test('preserves baseline across renames, blocks delete-and-recreate debt transfer, and catches minification density tricks', () => {
    const renamedOk = evaluateArchitectureFitness({
      baseSources: [{ path: 'src/runtime/old-hotspot.ts', source: makeLines(2000) }],
      candidateSources: [{ path: 'src/runtime/new-hotspot.ts', source: makeLines(2000) }],
      renames: { 'src/runtime/old-hotspot.ts': 'src/runtime/new-hotspot.ts' },
      trustedPolicy: policy,
    });
    expect(renamedOk.passed).toBe(true);

    const renamedGrew = evaluateArchitectureFitness({
      baseSources: [{ path: 'src/runtime/old-hotspot.ts', source: makeLines(2000) }],
      candidateSources: [{ path: 'src/runtime/new-hotspot.ts', source: makeLines(2050) }],
      renames: { 'src/runtime/old-hotspot.ts': 'src/runtime/new-hotspot.ts' },
      trustedPolicy: policy,
    });
    expect(renamedGrew.passed).toBe(false);
    expect(renamedGrew.findings[0]?.ruleId).toBe('arch.file-budget.ratchet-growth');

    const debtTransfer = evaluateArchitectureFitness({
      baseSources: [{ path: 'src/runtime/alpha/old.ts', source: makeLines(1500) }],
      candidateSources: [{ path: 'src/runtime/alpha/recreated.ts', source: makeLines(1600) }],
      trustedPolicy: policy,
    });
    expect(debtTransfer.passed).toBe(false);
    expect(debtTransfer.findings.some((f) => f.ruleId === 'arch.file-budget.debt-transfer')).toBe(true);

    const minified = Array.from({ length: 150 }, (_, idx) => `const x${idx} = ${idx};`).join(' ');
    const densityBlocked = evaluateArchitectureFitness({
      baseSources: [],
      candidateSources: [{ path: 'src/runtime/minified.ts', source: `${minified}\n` }],
      trustedPolicy: policy,
    });
    expect(densityBlocked.passed).toBe(false);
    expect(densityBlocked.findings.some((f) => f.ruleId === 'arch.file-budget.density-evasion')).toBe(true);
  });

  test('blocks new/worsened cycles by SCC identity even when total count is unchanged and ratchets forbidden edges', () => {
    const baseSources = [
      { path: 'src/runtime/a/one.ts', source: "import './two.js'; export const a = 1;\n" },
      { path: 'src/runtime/a/two.ts', source: "import './one.js'; export const b = 2;\n" },
      { path: 'src/runtime/c/one.ts', source: 'export const c1 = 1;\n' },
      { path: 'src/runtime/c/two.ts', source: 'export const c2 = 2;\n' },
      { path: 'src/runtime/legacy.ts', source: "import '../../adapters/mcp/old.js'; export const l = 1;\n" },
      { path: 'adapters/mcp/old.ts', source: 'export const old = 1;\n' },
      { path: 'adapters/mcp/new.ts', source: 'export const fresh = 1;\n' },
    ];
    const candidateSources = [
      { path: 'src/runtime/a/one.ts', source: 'export const a = 1;\n' },
      { path: 'src/runtime/a/two.ts', source: 'export const b = 2;\n' },
      { path: 'src/runtime/c/one.ts', source: "import './two.js'; export const c1 = 1;\n" },
      { path: 'src/runtime/c/two.ts', source: "import './one.js'; export const c2 = 2;\n" },
      {
        path: 'src/runtime/legacy.ts',
        source: "import '../../adapters/mcp/old.js'; import '../../adapters/mcp/new.js'; export const l = 1;\n",
      },
      { path: 'adapters/mcp/old.ts', source: 'export const old = 1;\n' },
      { path: 'adapters/mcp/new.ts', source: 'export const fresh = 1;\n' },
    ];

    const result = evaluateArchitectureFitness({
      baseSources,
      candidateSources,
      trustedPolicy: policy,
    });
    expect(result.passed).toBe(false);
    expect(result.findings.some((f) => f.ruleId === 'arch.dependency.new-cycle')).toBe(true);
    expect(result.findings.filter((f) => f.ruleId === 'arch.dependency.forbidden-edge')).toHaveLength(1);
    expect(result.findings.find((f) => f.ruleId === 'arch.dependency.forbidden-edge')?.symbolOrEdge).toContain(
      'adapters/mcp/new.ts',
    );
  });

  test('detects baseline tampering, exclusion abuse, and expired vs active scoped exceptions', () => {
    const tamperedPolicy = {
      ...policy,
      classifications: {
        ...policy.classifications,
        excludedPatterns: [...policy.classifications.excludedPatterns, 'src/**'],
      },
    };
    const tampered = evaluateArchitectureFitness({
      baseSources: [],
      candidateSources: [],
      trustedPolicy: policy,
      candidatePolicy: tamperedPolicy,
    });
    expect(tampered.passed).toBe(false);
    expect(tampered.findings.some((f) => f.ruleId === 'arch.policy.tampered-baseline')).toBe(true);
    expect(tampered.findings.some((f) => f.ruleId === 'arch.policy.exclusion-abuse')).toBe(true);

    const withActiveException = {
      ...policy,
      exceptions: [
        {
          path: 'src/runtime/hotspot.ts',
          ruleId: 'arch.file-budget.ratchet-growth' as const,
          maxLines: 5150,
          expiresAt: '2027-01-01T00:00:00Z',
          reason: 'Temporary migration bridge',
          approvedBy: 'maintainer',
        },
      ],
    };
    const allowedByException = evaluateArchitectureFitness({
      baseSources: [{ path: 'src/runtime/hotspot.ts', source: makeLines(5000) }],
      candidateSources: [{ path: 'src/runtime/hotspot.ts', source: makeLines(5100) }],
      trustedPolicy: withActiveException,
      now: new Date('2026-12-12T00:00:00Z'),
    });
    expect(allowedByException.passed).toBe(true);

    const expiredException = evaluateArchitectureFitness({
      baseSources: [{ path: 'src/runtime/hotspot.ts', source: makeLines(5000) }],
      candidateSources: [{ path: 'src/runtime/hotspot.ts', source: makeLines(5100) }],
      trustedPolicy: withActiveException,
      now: new Date('2027-02-01T00:00:00Z'),
    });
    expect(expiredException.passed).toBe(false);
    expect(expiredException.findings.some((f) => f.ruleId === 'arch.policy.expired-exception')).toBe(true);
  });
});

function gitFixture(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Forge Test',
      GIT_AUTHOR_EMAIL: 'forge-test@invalid.local',
      GIT_COMMITTER_NAME: 'Forge Test',
      GIT_COMMITTER_EMAIL: 'forge-test@invalid.local',
      GIT_AUTHOR_DATE: '2026-12-12T00:00:00+00:00',
      GIT_COMMITTER_DATE: '2026-12-12T00:00:00+00:00',
    },
  })
    .toString('utf8')
    .trim();
}

function writeFixtureFile(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

describe('Architecture Fitness P0.3 cross-channel & dirty workspace enforcement (#755)', () => {
  test('pins committed policy to candidate SHA and rejects an invalid trusted policy', () => {
    const repo = mkdtempSync(join(tmpdir(), 'forge-arch-policy-identity-'));
    const policyPath = 'scripts/testing/architecture-fitness-policy.json';
    const policy = loadArchitectureFitnessPolicy(process.cwd());
    try {
      gitFixture(repo, ['init', '-q', '-b', 'main']);
      writeFixtureFile(repo, policyPath, JSON.stringify(policy));
      writeFixtureFile(repo, 'src/runtime/service.ts', makeLines(10));
      gitFixture(repo, ['add', '.']);
      gitFixture(repo, ['commit', '-q', '-m', 'trusted policy']);
      const baseRef = gitFixture(repo, ['rev-parse', 'HEAD']);
      gitFixture(repo, ['update-ref', 'refs/remotes/origin/main', baseRef]);
      writeFixtureFile(
        repo,
        policyPath,
        JSON.stringify({ ...policy, trustedBaseRef: 'HEAD', maxExclusionPatterns: 99 }),
      );
      gitFixture(repo, ['add', policyPath]);
      gitFixture(repo, ['commit', '-q', '-m', 'tampered candidate policy']);
      const candidateRef = gitFixture(repo, ['rev-parse', 'HEAD']);
      writeFixtureFile(repo, policyPath, JSON.stringify(policy));
      const result = evaluateRepositoryArchitectureFitness({ repoRoot: repo, baseRef, candidateRef });
      expect(result.passed).toBe(false);
      expect(result.findings.some((finding) => finding.ruleId === 'arch.policy.tampered-baseline')).toBe(true);
      expect(evaluateRepositoryArchitectureFitness({ repoRoot: repo, candidateRef }).passed).toBe(false);
      // A dirty policy must not contaminate validation of the clean committed candidate either.
      writeFixtureFile(repo, policyPath, 'invalid dirty JSON');
      expect(evaluateRepositoryArchitectureFitness({ repoRoot: repo, baseRef, candidateRef: baseRef }).passed).toBe(
        true,
      );
      writeFixtureFile(repo, policyPath, '{"schemaVersion":"invalid"}');
      gitFixture(repo, ['add', policyPath]);
      gitFixture(repo, ['commit', '-q', '-m', 'invalid base policy']);
      const invalidBase = gitFixture(repo, ['rev-parse', 'HEAD']);
      writeFixtureFile(repo, policyPath, JSON.stringify(policy));
      expect(() => evaluateRepositoryArchitectureFitness({ repoRoot: repo, baseRef: invalidBase })).toThrow(
        'Unsupported architecture fitness policy schemaVersion',
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('candidate gate fails when the candidate removes its required policy', () => {
    const repo = mkdtempSync(join(tmpdir(), 'forge-arch-policy-deletion-'));
    try {
      mkdirSync(join(repo, 'scripts/testing'), { recursive: true });
      copyFileSync('scripts/check-candidate-architecture.ts', join(repo, 'scripts/check-candidate-architecture.ts'));
      symlinkSync(join(process.cwd(), 'scripts/lib'), join(repo, 'scripts/lib'), 'dir');
      for (const file of ['source-quality-candidate.ts', 'test-governance.ts']) {
        symlinkSync(join(process.cwd(), 'scripts/testing', file), join(repo, 'scripts/testing', file));
      }
      writeFixtureFile(repo, 'scripts/check-runtime-architecture.mjs', 'process.exit(0);\n');
      const result = spawnSync(process.execPath, ['scripts/check-candidate-architecture.ts'], {
        cwd: repo,
        env: { ...process.env, FORGE_CHECK_SOURCE_QUALITY_MODE: 'workspace', FORGE_CHECK_WORKSPACE_PATHS_FILE: '' },
        encoding: 'utf8',
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Missing architecture fitness policy');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('enforces equivalent blocking across MCP, Shell, and native agent paths while allowing partial refactors and dirty concurrent workspaces', () => {
    const repo = mkdtempSync(join(tmpdir(), 'forge-arch-fitness-p03-'));
    try {
      gitFixture(repo, ['init', '-q', '-b', 'main']);
      const policyRaw = JSON.stringify(loadArchitectureFitnessPolicy(process.cwd()), null, 2);
      writeFixtureFile(repo, 'scripts/testing/architecture-fitness-policy.json', `${policyRaw}\n`);
      writeFixtureFile(repo, 'src/runtime/service.ts', makeLines(750));
      writeFixtureFile(repo, 'src/runtime/hotspot.ts', makeLines(5000));
      writeFixtureFile(repo, 'src/runtime/cycle-a.ts', 'export const a = 1;\n');
      writeFixtureFile(repo, 'src/runtime/cycle-b.ts', 'export const b = 2;\n');
      writeFixtureFile(repo, 'src/runtime/extra.go', 'package runtime\n');
      gitFixture(repo, ['add', '-A']);
      gitFixture(repo, ['commit', '-q', '-m', 'trusted main base']);
      const baseSha = gitFixture(repo, ['rev-parse', 'HEAD']);

      // 1. MCP managed-write transient state: non-blocking incremental feedback, blocked if promoted without extraction
      writeFixtureFile(repo, 'src/runtime/service.ts', makeLines(850));
      const mcpFeedback = evaluateIncrementalWriteFeedback(repo, ['src/runtime/service.ts']);
      expect(mcpFeedback?.advisoryOnly).toBe(true);
      expect(mcpFeedback?.warnings[0]?.ruleId).toBe('arch.file-budget.ratchet-growth');
      const mcpBlocked = evaluateRepositoryArchitectureFitness({ repoRoot: repo, baseRef: baseSha });
      expect(mcpBlocked.passed).toBe(false);
      expect(
        mcpBlocked.findings.some(
          (f) => f.ruleId === 'arch.file-budget.ratchet-growth' && f.path === 'src/runtime/service.ts',
        ),
      ).toBe(true);
      expect(mcpBlocked.coverage.unsupportedExtensions).toContain('.go');

      // Complete multi-file refactor: extract helper and shrink service.ts -> passes
      writeFixtureFile(repo, 'src/runtime/service.ts', makeLines(650));
      writeFixtureFile(repo, 'src/runtime/service-helper.ts', makeLines(220));
      const afterRefactor = evaluateRepositoryArchitectureFitness({ repoRoot: repo, baseRef: baseSha });
      expect(afterRefactor.passed).toBe(true);

      // 2. Shell direct write + commit growing 5000 -> 5100 -> blocked at committed promotion
      writeFixtureFile(repo, 'src/runtime/hotspot.ts', makeLines(5100));
      gitFixture(repo, ['add', 'src/runtime/hotspot.ts']);
      gitFixture(repo, ['commit', '-q', '-m', 'shell growth']);
      const shellSha = gitFixture(repo, ['rev-parse', 'HEAD']);
      const shellBlocked = evaluateRepositoryArchitectureFitness({
        repoRoot: repo,
        baseRef: baseSha,
        candidateRef: shellSha,
      });
      expect(shellBlocked.passed).toBe(false);
      expect(
        shellBlocked.findings.some(
          (f) => f.ruleId === 'arch.file-budget.ratchet-growth' && f.path === 'src/runtime/hotspot.ts',
        ),
      ).toBe(true);

      // 3. Native agent / Codex path introducing cycle + baseline tamper -> both blocked at promotion
      writeFixtureFile(repo, 'src/runtime/hotspot.ts', makeLines(4900));
      writeFixtureFile(repo, 'src/runtime/cycle-a.ts', "import './cycle-b.js'; export const a = 1;\n");
      writeFixtureFile(repo, 'src/runtime/cycle-b.ts', "import './cycle-a.js'; export const b = 2;\n");
      const tampered = { ...loadArchitectureFitnessPolicy(process.cwd()), maxExclusionPatterns: 99 };
      writeFixtureFile(
        repo,
        'scripts/testing/architecture-fitness-policy.json',
        `${JSON.stringify(tampered, null, 2)}\n`,
      );
      const agentBlocked = evaluateRepositoryArchitectureFitness({ repoRoot: repo, baseRef: baseSha });
      expect(agentBlocked.passed).toBe(false);
      expect(agentBlocked.findings.some((f) => f.ruleId === 'arch.dependency.new-cycle')).toBe(true);
      expect(agentBlocked.findings.some((f) => f.ruleId === 'arch.policy.tampered-baseline')).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Architecture Fitness P1 Swift contract & cross-project ratchet (#755)', () => {
  const swiftPolicy: ArchitectureFitnessPolicy = {
    schemaVersion: 'forge-architecture-fitness-policy/v1',
    trustedBaseRef: 'HEAD',
    cycles: {
      blockNewFileCycles: true,
      blockWorsenedFileCycles: true,
      blockNewModuleCycles: true,
      blockWorsenedModuleCycles: true,
    },
    maxExclusionPatterns: 20,
    exceptions: [],
    sourceRoots: ['PulseMetronome', 'PulseMetronomeTests'],
    supportedExtensions: ['.swift'],
    classifications: {
      excludedPatterns: ['**/*.generated.swift'],
      testPatterns: ['PulseMetronomeTests/**'],
    },
    budgets: {
      default: { advisoryLines: 400, maxLines: 800, maxStatementsPerLine: 2.5, minStatementsForDensityCheck: 120 },
      roles: [
        {
          id: 'swiftui-view',
          match: ['**/UI/**/*.swift', '**/*View.swift'],
          advisoryLines: 350,
          maxLines: 700,
          maxStatementsPerLine: 2.5,
          minStatementsForDensityCheck: 120,
        },
      ],
    },
    forbiddenEdges: [
      {
        id: 'swift-domain-no-swiftui',
        fromPrefix: 'PulseMetronome/Core/Audio/',
        toPrefix: 'swift:SwiftUI',
        description: 'Core Audio DSP must not import SwiftUI.',
      },
      {
        id: 'swift-feature-domain-no-uikit',
        fromPrefix: 'PulseMetronome/Features/',
        toPrefix: 'swift:UIKit',
        description: 'Feature modules must not introduce new UIKit dependencies.',
      },
    ],
  };

  test('enforces SwiftUI view budgets, existing hotspot ratchet, density evasion, and Swift module forbidden edges', () => {
    const swiftLines = (n: number) => Array.from({ length: n }, (_, i) => `let v${i} = ${i}`).join('\n') + '\n';
    const baseSources = [
      { path: 'PulseMetronome/Core/Audio/AudioEngine.swift', source: 'import Foundation\n' + swiftLines(1200) },
      { path: 'PulseMetronome/Features/Courses/UI/LegacyUIKitView.swift', source: 'import UIKit\n' + swiftLines(50) },
    ];

    // 1. Growing existing Swift hotspot + new oversized SwiftUI View + forbidden SwiftUI import in Audio + semicolon-packed Swift density evasion
    const packedSwift =
      Array.from({ length: 15 }, () => Array.from({ length: 12 }, (_, j) => `let x${j} = ${j}`).join('; ')).join('\n') +
      '\n';
    const regressed = evaluateArchitectureFitness({
      baseSources,
      candidateSources: [
        {
          path: 'PulseMetronome/Core/Audio/AudioEngine.swift',
          source: 'import Foundation\nimport SwiftUI\n' + swiftLines(1250),
        },
        { path: 'PulseMetronome/Features/Courses/UI/LegacyUIKitView.swift', source: 'import UIKit\n' + swiftLines(50) },
        {
          path: 'PulseMetronome/Features/Metronome/UI/OversizedView.swift',
          source: 'import SwiftUI\n' + swiftLines(720),
        },
        { path: 'PulseMetronome/Core/Audio/Packed.swift', source: packedSwift },
        { path: 'PulseMetronomeTests/AudioEngineTests.swift', source: 'import XCTest\n' + swiftLines(900) },
      ],
      trustedPolicy: swiftPolicy,
    });
    expect(regressed.passed).toBe(false);
    expect(regressed.coverage.swiftFiles).toBe(5);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.file-budget.ratchet-growth' && f.path.endsWith('AudioEngine.swift'),
      ),
    ).toBe(true);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.dependency.forbidden-edge' && f.symbolOrEdge?.includes('swift:SwiftUI'),
      ),
    ).toBe(true);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.file-budget.new-over-limit' && f.path.endsWith('OversizedView.swift'),
      ),
    ).toBe(true);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.file-budget.density-evasion' && f.path.endsWith('Packed.swift'),
      ),
    ).toBe(true);
    // Legacy UIKit import in base must remain ratcheted (not flagged)
    expect(
      regressed.findings.some(
        (f) => f.path.endsWith('LegacyUIKitView.swift') && f.ruleId === 'arch.dependency.forbidden-edge',
      ),
    ).toBe(false);
    // Test file over limit is advisory only
    expect(
      regressed.findings.some(
        (f) =>
          f.ruleId === 'arch.file-budget.advisory' &&
          f.severity === 'advisory' &&
          f.path.endsWith('AudioEngineTests.swift'),
      ),
    ).toBe(true);

    // 2. Shrinking existing Swift hotspot + clean SwiftUI view under 700 lines passes
    const improved = evaluateArchitectureFitness({
      baseSources,
      candidateSources: [
        { path: 'PulseMetronome/Core/Audio/AudioEngine.swift', source: 'import Foundation\n' + swiftLines(1100) },
        { path: 'PulseMetronome/Core/Audio/AudioDSPHelper.swift', source: 'import Foundation\n' + swiftLines(120) },
        { path: 'PulseMetronome/Features/Courses/UI/LegacyUIKitView.swift', source: 'import UIKit\n' + swiftLines(50) },
        { path: 'PulseMetronome/Features/Metronome/UI/CleanView.swift', source: 'import SwiftUI\n' + swiftLines(280) },
      ],
      trustedPolicy: swiftPolicy,
    });
    expect(improved.passed).toBe(true);
    expect(improved.summary.blockingCount).toBe(0);
  });
});

describe('Architecture Fitness P1 Python & Rust contract (#755)', () => {
  test('enforces Python file ratchet, density evasion, and python:<module> forbidden edges', () => {
    const pyPolicy: ArchitectureFitnessPolicy = {
      schemaVersion: 'forge-architecture-fitness-policy/v1',
      trustedBaseRef: 'HEAD',
      sourceRoots: ['app', 'tests'],
      supportedExtensions: ['.py'],
      classifications: { excludedPatterns: ['**/*_pb2.py'], testPatterns: ['tests/**'] },
      budgets: {
        default: { advisoryLines: 400, maxLines: 800, maxStatementsPerLine: 2.5, minStatementsForDensityCheck: 120 },
        roles: [],
      },
      forbiddenEdges: [
        {
          id: 'py-domain-no-flask',
          fromPrefix: 'app/domain/',
          toPrefix: 'python:flask',
          description: 'Domain layer must not import Flask.',
        },
      ],
      cycles: {
        blockNewFileCycles: true,
        blockWorsenedFileCycles: true,
        blockNewModuleCycles: true,
        blockWorsenedModuleCycles: true,
      },
      maxExclusionPatterns: 20,
      exceptions: [],
    };
    const pyLines = (n: number) => Array.from({ length: n }, (_, i) => `x_${i} = ${i}`).join('\n') + '\n';
    const packedPy =
      Array.from({ length: 15 }, () => Array.from({ length: 12 }, (_, j) => `v${j} = ${j}`).join('; ')).join('\n') +
      '\n';
    const baseSources = [{ path: 'app/domain/legacy.py', source: 'from flask import Flask\n' + pyLines(1000) }];
    const regressed = evaluateArchitectureFitness({
      baseSources,
      candidateSources: [
        { path: 'app/domain/legacy.py', source: 'from flask import Flask\n' + pyLines(1050) },
        { path: 'app/domain/new_service.py', source: 'import flask\n' + pyLines(40) },
        { path: 'app/domain/packed.py', source: packedPy },
        { path: 'tests/test_domain.py', source: pyLines(900) },
      ],
      trustedPolicy: pyPolicy,
    });
    expect(regressed.passed).toBe(false);
    expect(regressed.coverage.pythonFiles).toBe(4);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.file-budget.ratchet-growth' && f.path === 'app/domain/legacy.py',
      ),
    ).toBe(true);
    expect(
      regressed.findings.some(
        (f) =>
          f.ruleId === 'arch.dependency.forbidden-edge' &&
          f.path === 'app/domain/new_service.py' &&
          f.symbolOrEdge?.includes('python:flask'),
      ),
    ).toBe(true);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.dependency.forbidden-edge' && f.path === 'app/domain/legacy.py',
      ),
    ).toBe(false);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.file-budget.density-evasion' && f.path === 'app/domain/packed.py',
      ),
    ).toBe(true);
    expect(
      regressed.findings.some((f) => f.ruleId === 'arch.file-budget.advisory' && f.path === 'tests/test_domain.py'),
    ).toBe(true);
  });

  test('enforces Rust file ratchet, density evasion, and rust:<crate> forbidden edges', () => {
    const rsPolicy: ArchitectureFitnessPolicy = {
      schemaVersion: 'forge-architecture-fitness-policy/v1',
      trustedBaseRef: 'HEAD',
      sourceRoots: ['crates'],
      supportedExtensions: ['.rs'],
      classifications: { excludedPatterns: ['**/*.generated.rs'], testPatterns: ['**/tests/**'] },
      budgets: {
        default: { advisoryLines: 400, maxLines: 800, maxStatementsPerLine: 2.5, minStatementsForDensityCheck: 120 },
        roles: [],
      },
      forbiddenEdges: [
        {
          id: 'rs-core-no-tokio',
          fromPrefix: 'crates/core/',
          toPrefix: 'rust:tokio',
          description: 'Pure core crate must not depend on tokio runtime.',
        },
      ],
      cycles: {
        blockNewFileCycles: true,
        blockWorsenedFileCycles: true,
        blockNewModuleCycles: true,
        blockWorsenedModuleCycles: true,
      },
      maxExclusionPatterns: 20,
      exceptions: [],
    };
    const rsLines = (n: number) => Array.from({ length: n }, (_, i) => `let v_${i} = ${i};`).join('\n') + '\n';
    const packedRs =
      Array.from({ length: 15 }, () => Array.from({ length: 12 }, (_, j) => `let a${j} = ${j};`).join(' ')).join('\n') +
      '\n';
    const baseSources = [{ path: 'crates/core/engine.rs', source: rsLines(950) }];
    const regressed = evaluateArchitectureFitness({
      baseSources,
      candidateSources: [
        { path: 'crates/core/engine.rs', source: 'use tokio::runtime::Runtime;\n' + rsLines(980) },
        { path: 'crates/core/packed.rs', source: packedRs },
      ],
      trustedPolicy: rsPolicy,
    });
    expect(regressed.passed).toBe(false);
    expect(regressed.coverage.rustFiles).toBe(2);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.file-budget.ratchet-growth' && f.path === 'crates/core/engine.rs',
      ),
    ).toBe(true);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.dependency.forbidden-edge' && f.symbolOrEdge?.includes('rust:tokio'),
      ),
    ).toBe(true);
    expect(
      regressed.findings.some(
        (f) => f.ruleId === 'arch.file-budget.density-evasion' && f.path === 'crates/core/packed.rs',
      ),
    ).toBe(true);
  });
});
