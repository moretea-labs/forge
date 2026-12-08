#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildArchitectureHealthReport, compareArchitectureHealthReports } from './lib/architecture-health.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function git(args: string[]): string {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

const status = git(['status', '--porcelain', '--untracked-files=all']);
const changedPaths = status ? status.split(/\r?\n/).filter(Boolean) : [];
const report = buildArchitectureHealthReport({
  root,
  revision: git(['rev-parse', '--short', 'HEAD']),
  branch: git(['branch', '--show-current']),
  workingTree: {
    changedPathCount: changedPaths.length,
    paths: changedPaths.slice(0, 50),
  },
});

const baselineArgIndex = process.argv.indexOf('--baseline');
const baselinePath =
  baselineArgIndex >= 0 && process.argv[baselineArgIndex + 1]
    ? resolve(process.argv[baselineArgIndex + 1]!)
    : undefined;
const baselineSnapshot = baselinePath ? JSON.parse(readFileSync(baselinePath, 'utf8')) : undefined;
const trend = baselineSnapshot ? compareArchitectureHealthReports(baselineSnapshot, report) : undefined;

if (process.argv.includes('--json')) {
  const output = trend ? { ...report, trend } : report;
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
} else {
  const graph = report.dependencyGraph;
  const checker = report.checkerInventory.runtimeArchitecture;
  const mutationAuthority = report.checkerInventory.mutationAuthority;
  const testGovernance = report.checkerInventory.testGovernance;
  process.stdout.write(
    [
      'Forge Architecture Health — diagnostic baseline',
      'Report-only: no CI gate or source file is modified.',
      '',
      'Repository',
      '  Branch: ' + report.repository.branch,
      '  Revision: ' + report.repository.revision,
      '  Dirty paths: ' + report.repository.workingTree.changedPathCount,
      '',
      'TypeScript source coverage',
      '  Files: ' + report.sourceCoverage.fileCount,
      '  By root: ' + JSON.stringify(report.sourceCoverage.filesByRoot),
      '',
      'Static dependency graph',
      '  Files: ' + graph.fileCount,
      '  Resolved relative edges: ' + graph.resolvedFileEdges,
      '  Unresolved relative source imports: ' + graph.unresolvedRelativeSourceImports,
      '  Non-relative imports: ' + graph.nonRelativeImportCount,
      '  Non-literal imports: ' + graph.nonLiteralImportCount,
      '  Cycles: ' + graph.cycleCount,
      '  Cross-module edges (directory heuristic): ' + graph.crossModuleEdgeCount,
      '  Module-level cycles (directory heuristic): ' + graph.moduleCycleCount,
      '  Layer-level cycles (source-root heuristic): ' + graph.layerCycleCount,
      '  Kernel cross-domain API edges: ' + JSON.stringify(graph.kernelCrossDomainApiEdges),
      '  Propagation cost: ' +
        graph.propagationCost.propagationCost +
        ' (avg transitive dependents=' +
        graph.propagationCost.averageTransitiveDependents +
        ')',
      '  Layer review candidates: ' + JSON.stringify(graph.layerReviewCandidates.filter((item) => item.count > 0)),
      '',
      'Top module coupling candidates',
      ...graph.modules
        .slice(0, 12)
        .map(
          (item) =>
            '  ' +
            item.module +
            ' — files=' +
            item.fileCount +
            ', outgoingModules=' +
            item.outgoingModuleCount +
            ', incomingModules=' +
            item.incomingModuleCount +
            ', crossEdges=' +
            item.crossModuleEdgeCount,
        ),
      '',
      'Runtime Architecture checker inventory',
      '  Lines: ' + (checker?.lineCount ?? 'unavailable'),
      '  Helper call sites: ' + (checker?.helperCallCount ?? 'unavailable'),
      '  By helper: ' + JSON.stringify(checker?.callsByHelper ?? {}),
      '  By classification: ' + JSON.stringify(checker?.callsByClassification ?? {}),
      '  Literal target arguments: ' + (checker?.literalTargetCallCount ?? 'unavailable'),
      '  Non-literal target arguments: ' + (checker?.dynamicTargetCallCount ?? 'unavailable'),
      '  Loop-bound target arguments: ' + (checker?.loopBoundTargetCallCount ?? 'unavailable'),
      '  Other dynamic target arguments: ' + (checker?.otherDynamicTargetCallCount ?? 'unavailable'),
      '',
      'Dependency graph contracts',
      ...(checker?.callSites ?? [])
        .filter((item) => item.helper === 'requireImportBoundary')
        .map(
          (item) =>
            '  ' +
            (item.ruleId ?? 'unnamed') +
            ': ' +
            (item.target ?? 'all sources') +
            ' target=' +
            (item.targetPathPattern ?? 'unresolved') +
            ' specifier=' +
            (item.pattern ?? 'none') +
            ' — ' +
            (item.detail ?? 'no description'),
        ),
      '',
      'Semantic invariants',
      ...(checker?.callSites ?? [])
        .filter((item) => item.classification === 'semantic-invariant')
        .map((item) => '  ' + (item.detail ?? item.helper)),
      '',
      'Source Quality classification',
      '  Scope: ' + (report.checkerInventory.sourceQuality?.scope ?? 'unavailable'),
      '  Classification: ' + (report.checkerInventory.sourceQuality?.classification ?? 'unavailable'),
      '  Tools: ' + JSON.stringify(report.checkerInventory.sourceQuality?.tools ?? []),
      '  Legacy Biome format paths: ' +
        (report.checkerInventory.sourceQuality?.legacyBiomeFormatPathCount ?? 'unavailable'),
      '  Legacy Swift parse-only paths: ' +
        (report.checkerInventory.sourceQuality?.legacySwiftParseOnlyPathCount ?? 'unavailable'),
      '',
      'Governed gate steps',
      ...(['task', 'main', 'release'] as const).flatMap((gate) => [
        '  ' + gate.toUpperCase() + ':',
        ...(report.checkerInventory.governedGateSteps?.[gate] ?? []).map((label) => '    - ' + label),
      ]),
      '',
      'Extracted semantic checker modules',
      ...(report.checkerInventory.semanticModules ?? []).map(
        (item) => '  ' + item.path + ' — ' + item.exportedFunctions.join(', '),
      ),
      '',
      'Durable mutation authority',
      '  Declared owner symbols: ' + (mutationAuthority?.declaredOwnerCount ?? 'unavailable'),
      '  Owner files: ' + (mutationAuthority?.ownerFileCount ?? 'unavailable'),
      '  Requirement namespace direct-writer guard: ' +
        (mutationAuthority?.guards.requirementNamespaceDirectWriter ?? 'unavailable'),
      '  Kernel legacy dependency debt edges: ' +
        (mutationAuthority?.dependencyDebtLedgers.kernelLegacy.edgeCount ?? 'unavailable'),
      '  Runtime-to-CLI debt edges: ' +
        (mutationAuthority?.dependencyDebtLedgers.runtimeToCli.edgeCount ?? 'unavailable'),
      '  Adapter-to-CLI debt edges: ' +
        (mutationAuthority?.dependencyDebtLedgers.adapterToCli.edgeCount ?? 'unavailable'),
      '  Coverage: ' + (mutationAuthority?.coverage ?? 'unavailable'),
      '',
      'Test governance',
      '  Registered/on-disk tests: ' +
        (testGovernance?.registeredTestCount ?? 'unavailable') +
        '/' +
        (testGovernance?.onDiskTestFileCount ?? 'unavailable'),
      '  Unregistered/missing tests: ' +
        (testGovernance?.unregisteredTestFileCount ?? 'unavailable') +
        '/' +
        (testGovernance?.missingRegisteredTestFileCount ?? 'unavailable'),
      '  Modules: ' + JSON.stringify(testGovernance?.moduleCounts ?? {}),
      '  Resources: ' + JSON.stringify(testGovernance?.resourceCounts ?? {}),
      '  Path module rules: ' + (testGovernance?.pathModuleRuleCount ?? 'unavailable'),
      '',
      'Change coupling (last ' + report.changeCoupling.maxCommits + ' commits, diagnostic)',
      '  Sample window: ' +
        (report.changeCoupling.sampleWindow.oldestCommitDate ?? 'unknown') +
        ' .. ' +
        (report.changeCoupling.sampleWindow.newestCommitDate ?? 'unknown'),
      '  Analyzed commits: ' +
        report.changeCoupling.analyzedCommitCount +
        ' (ignored bulk commits=' +
        report.changeCoupling.ignoredBulkCommitCount +
        ')',
      '  Cross-module change surface: multiModuleCommits=' +
        report.changeCoupling.crossModuleChangeSurface.multiModuleCommitCount +
        ' (' +
        Math.round(report.changeCoupling.crossModuleChangeSurface.multiModuleCommitRatio * 1000) / 10 +
        '%), avgModules=' +
        report.changeCoupling.crossModuleChangeSurface.averageModulesPerCommit +
        ', p95=' +
        report.changeCoupling.crossModuleChangeSurface.p95ModulesPerCommit +
        ', max=' +
        report.changeCoupling.crossModuleChangeSurface.maxModulesPerCommit,
      ...report.changeCoupling.pairs
        .slice(0, 8)
        .map(
          (pair) =>
            '  ' +
            pair.fileA +
            ' <-> ' +
            pair.fileB +
            ' (coChanges=' +
            pair.coChangeCount +
            ', jaccard=' +
            pair.jaccard +
            ')',
        ),
      '',
      'Complexity distribution (diagnostic)',
      '  Functions: ' +
        report.complexityDistribution.functionCount +
        ' across ' +
        report.complexityDistribution.fileCount +
        ' files',
      '  Cyclomatic: ' + JSON.stringify(report.complexityDistribution.cyclomatic),
      '  Function lines: ' + JSON.stringify(report.complexityDistribution.functionLines),
      ...report.complexityDistribution.topComplexFunctions
        .slice(0, 6)
        .map(
          (fn) =>
            '  ' +
            fn.path +
            ':' +
            fn.line +
            ' ' +
            fn.name +
            ' (cyclomatic=' +
            fn.cyclomatic +
            ', lines=' +
            fn.lines +
            ')',
        ),
      '',
      'Public API surface (diagnostic)',
      '  Exported symbols: ' +
        report.publicApiSurface.totalExportedSymbols +
        ' (re-exports=' +
        report.publicApiSurface.exportedReExports +
        ')',
      '  By root: ' + JSON.stringify(report.publicApiSurface.byRoot),
      ...report.publicApiSurface.topModulesByExports
        .slice(0, 8)
        .map(
          (item) =>
            '  ' +
            item.module +
            ' — exports=' +
            item.exportedSymbols +
            ', reExports=' +
            item.reExports +
            ', files=' +
            item.fileCount,
        ),
      '',
      'Multi-language coverage (Swift & Rust, diagnostic)',
      '  Swift: manifests=' +
        report.multiLanguageCoverage.swift.manifests.length +
        ', productionFiles=' +
        report.multiLanguageCoverage.swift.productionFileCount +
        ', testFiles=' +
        report.multiLanguageCoverage.swift.testFileCount +
        ', lines=' +
        report.multiLanguageCoverage.swift.totalLines,
      '  Swift declarations: ' + JSON.stringify(report.multiLanguageCoverage.swift.declarations),
      '  Rust: manifests=' +
        report.multiLanguageCoverage.rust.manifests.length +
        ', files=' +
        report.multiLanguageCoverage.rust.fileCount +
        ', lines=' +
        report.multiLanguageCoverage.rust.totalLines +
        ', publicItems=' +
        report.multiLanguageCoverage.rust.publicItems +
        ', tauriCommands=' +
        report.multiLanguageCoverage.rust.tauriCommands,
      ...report.multiLanguageCoverage.rust.manifests.map(
        (crate) =>
          '  Rust crate: ' + (crate.name ?? 'unnamed') + ' (' + crate.path + ', deps=' + crate.dependencyCount + ')',
      ),
      ...(trend
        ? [
            '',
            'Trend vs baseline (' + trend.baselineRevision + ' -> ' + trend.currentRevision + ', diagnostic)',
            '  Deltas: ' + JSON.stringify(trend.deltas),
            ...trend.topModuleExportGrowth
              .slice(0, 5)
              .map(
                (item) =>
                  '  Export delta: ' +
                  item.module +
                  ' (' +
                  item.baseline +
                  ' -> ' +
                  item.current +
                  ', ' +
                  (item.delta > 0 ? '+' : '') +
                  item.delta +
                  ')',
              ),
          ]
        : []),
      '',
      'Limitations',
      ...report.interpretation.unknowns.map((item) => '  - ' + item),
      '',
      'Run with --json for the complete machine-readable report.',
    ].join('\n') + '\n',
  );
}
