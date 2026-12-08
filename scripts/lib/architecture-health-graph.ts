import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
export { analyzeSourceGraph, extractStaticImports } from './typescript-source-graph.mjs';

export const SOURCE_ROOTS = ['src', 'packages', 'adapters', 'apps', 'plugins'] as const;
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage', 'target', '.next']);

export interface SourceRecord {
  path: string;
  source: string;
}

export interface StaticImportRecord {
  from: string;
  specifier: string;
  line: number;
  kind: 'import' | 'export' | 'dynamic-import' | 'require' | 'import-equals';
}

export interface UnresolvedImport {
  from: string;
  specifier: string;
  line: number;
}

export interface ResolvedImportRecord extends StaticImportRecord {
  resolution: 'source' | 'asset' | 'unresolved' | 'non-relative';
  target?: string;
}

export interface SourceGraphAnalysis {
  graph: Map<string, Set<string>>;
  imports: StaticImportRecord[];
  resolvedImports: ResolvedImportRecord[];
  unresolvedRelativeImports: UnresolvedImport[];
  nonRelativeImportCount: number;
  nonLiteralImportCount: number;
  sourceFileCount: number;
}

export interface ModuleMetric {
  module: string;
  fileCount: number;
  outgoingFileEdges: number;
  incomingFileEdges: number;
  outgoingModuleCount: number;
  incomingModuleCount: number;
  crossModuleEdgeCount: number;
}

export interface FileMetric {
  path: string;
  fanOut: number;
  fanIn: number;
}

function posixPath(path: string): string {
  return path.split(sep).join('/');
}

export function collectProductionTypeScriptSources(root: string): SourceRecord[] {
  const sources: SourceRecord[] = [];

  function visit(directory: string): void {
    if (!existsSync(directory)) return;

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(join(directory, entry.name));
        continue;
      }

      if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name))) continue;
      const absolutePath = join(directory, entry.name);
      sources.push({
        path: posixPath(relative(root, absolutePath)),
        source: readFileSync(absolutePath, 'utf8'),
      });
    }
  }

  for (const sourceRoot of SOURCE_ROOTS) visit(join(root, sourceRoot));
  return sources.sort((left, right) => left.path.localeCompare(right.path));
}

export function stronglyConnectedComponents(graph: Map<string, Set<string>>): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  function visit(node: string): void {
    indices.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const target of [...(graph.get(node) ?? [])].sort()) {
      if (!indices.has(target)) {
        visit(target);
        lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(target)!));
      } else if (onStack.has(target)) {
        lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(target)!));
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return;

    const component: string[] = [];
    while (stack.length > 0) {
      const member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
      if (member === node) break;
    }
    components.push(component.sort());
  }

  for (const node of [...graph.keys()].sort()) {
    if (!indices.has(node)) visit(node);
  }

  return components.filter((component) => {
    if (component.length > 1) return true;
    return graph.get(component[0])?.has(component[0]) ?? false;
  });
}

/**
 * Directory-derived grouping is deliberately a heuristic. It is useful for
 * graph summaries but is not a declaration of domain ownership.
 */
export function moduleForPath(path: string): string {
  const parts = path.split('/');
  if (parts[0] === 'packages' && parts[1] === 'kernel') {
    return parts.length >= 4 ? parts.slice(0, 3).join('/') : 'packages/kernel';
  }
  if (['packages', 'adapters', 'apps', 'plugins'].includes(parts[0]) && parts.length >= 2) {
    return parts.slice(0, 2).join('/');
  }
  if (parts[0] === 'src') {
    if (parts.length >= 4) return parts.slice(0, 3).join('/');
    if (parts.length >= 3) return parts.slice(0, 2).join('/');
    return 'src';
  }
  return parts.slice(0, Math.min(2, parts.length)).join('/');
}

export function summarizeDependencyGraph(graph: Map<string, Set<string>>): {
  modules: ModuleMetric[];
  topFilesByFanOut: FileMetric[];
  topFilesByFanIn: FileMetric[];
  crossModuleEdgeCount: number;
} {
  const moduleRows = new Map<
    string,
    {
      files: Set<string>;
      outgoingFiles: number;
      incomingFiles: number;
      outgoingModules: Set<string>;
      incomingModules: Set<string>;
      crossModuleEdges: number;
    }
  >();
  const fileFanIn = new Map([...graph.keys()].map((path) => [path, 0]));
  const fileMetrics: FileMetric[] = [...graph.keys()].map((path) => ({
    path,
    fanOut: graph.get(path)?.size ?? 0,
    fanIn: 0,
  }));

  function rowFor(module: string) {
    let row = moduleRows.get(module);
    if (!row) {
      row = {
        files: new Set<string>(),
        outgoingFiles: 0,
        incomingFiles: 0,
        outgoingModules: new Set<string>(),
        incomingModules: new Set<string>(),
        crossModuleEdges: 0,
      };
      moduleRows.set(module, row);
    }
    return row;
  }

  for (const [from, targets] of graph) {
    const fromModule = moduleForPath(from);
    const fromRow = rowFor(fromModule);
    fromRow.files.add(from);
    fromRow.outgoingFiles += targets.size;

    for (const target of targets) {
      fileFanIn.set(target, (fileFanIn.get(target) ?? 0) + 1);
      const targetModule = moduleForPath(target);
      const targetRow = rowFor(targetModule);
      targetRow.files.add(target);
      targetRow.incomingFiles += 1;
      if (fromModule !== targetModule) {
        fromRow.outgoingModules.add(targetModule);
        targetRow.incomingModules.add(fromModule);
        fromRow.crossModuleEdges += 1;
      }
    }
  }

  for (const metric of fileMetrics) metric.fanIn = fileFanIn.get(metric.path) ?? 0;

  const modules = [...moduleRows.entries()]
    .map(([module, row]) => ({
      module,
      fileCount: row.files.size,
      outgoingFileEdges: row.outgoingFiles,
      incomingFileEdges: row.incomingFiles,
      outgoingModuleCount: row.outgoingModules.size,
      incomingModuleCount: row.incomingModules.size,
      crossModuleEdgeCount: row.crossModuleEdges,
    }))
    .sort(
      (left, right) =>
        right.outgoingModuleCount + right.incomingModuleCount - (left.outgoingModuleCount + left.incomingModuleCount) ||
        right.crossModuleEdgeCount - left.crossModuleEdgeCount ||
        left.module.localeCompare(right.module),
    );

  const byFanOut = [...fileMetrics].sort(
    (left, right) => right.fanOut - left.fanOut || left.path.localeCompare(right.path),
  );
  const byFanIn = [...fileMetrics].sort(
    (left, right) => right.fanIn - left.fanIn || left.path.localeCompare(right.path),
  );

  return {
    modules,
    topFilesByFanOut: byFanOut.slice(0, 20),
    topFilesByFanIn: byFanIn.slice(0, 20),
    crossModuleEdgeCount: modules.reduce((total, item) => total + item.crossModuleEdgeCount, 0),
  };
}

function architectureLayerForPath(path: string): string {
  if (path.startsWith('packages/kernel/')) return 'kernel';
  if (path.startsWith('src/runtime/')) return 'runtime';
  if (path.startsWith('src/cli/')) return 'cli';
  if (path.startsWith('src/core/')) return 'core';
  if (path.startsWith('src/effects/')) return 'effects';
  if (path.startsWith('adapters/')) return 'adapters';
  if (path.startsWith('apps/')) return 'apps';
  if (path.startsWith('plugins/')) return 'plugins';
  if (path.startsWith('packages/')) return 'packages';
  if (path.startsWith('src/')) return 'src';
  return path.split('/')[0] ?? 'root';
}

export function summarizeLayerDependencies(graph: Map<string, Set<string>>) {
  const layerGraph = new Map<string, Set<string>>();
  const edgeMetrics = new Map<string, { from: string; to: string; count: number; examples: string[] }>();
  const kernelCrossDomainExamples: string[] = [];
  let kernelCrossDomainTotal = 0;
  let kernelCrossDomainViaApi = 0;
  let kernelCrossDomainBypassingApi = 0;

  for (const [from, targets] of graph) {
    const fromLayer = architectureLayerForPath(from);
    if (!layerGraph.has(fromLayer)) layerGraph.set(fromLayer, new Set());

    for (const target of targets) {
      const toLayer = architectureLayerForPath(target);
      if (!layerGraph.has(toLayer)) layerGraph.set(toLayer, new Set());
      if (fromLayer !== toLayer) {
        layerGraph.get(fromLayer)?.add(toLayer);
        const key = fromLayer + ' -> ' + toLayer;
        const metric = edgeMetrics.get(key) ?? { from: fromLayer, to: toLayer, count: 0, examples: [] };
        metric.count += 1;
        if (metric.examples.length < 8) metric.examples.push(from + ' -> ' + target);
        edgeMetrics.set(key, metric);
      }

      const fromParts = from.split('/');
      const targetParts = target.split('/');
      if (
        fromParts[0] === 'packages' &&
        fromParts[1] === 'kernel' &&
        targetParts[0] === 'packages' &&
        targetParts[1] === 'kernel' &&
        fromParts[2] !== targetParts[2]
      ) {
        kernelCrossDomainTotal += 1;
        if (targetParts.includes('api')) kernelCrossDomainViaApi += 1;
        else kernelCrossDomainBypassingApi += 1;
        if (kernelCrossDomainExamples.length < 20) {
          kernelCrossDomainExamples.push(from + ' -> ' + target);
        }
      }
    }
  }

  const edges = [...edgeMetrics.values()].sort(
    (left, right) => right.count - left.count || left.from.localeCompare(right.from) || left.to.localeCompare(right.to),
  );
  const reviewPairs = [
    ['kernel', 'runtime'],
    ['adapters', 'cli'],
    ['runtime', 'adapters'],
    ['runtime', 'cli'],
    ['cli', 'adapters'],
  ];
  const reviewCandidates = reviewPairs.map(([from, to]) => {
    const metric = edgeMetrics.get(from + ' -> ' + to);
    return metric ?? { from, to, count: 0, examples: [] };
  });

  return {
    edges,
    cycles: stronglyConnectedComponents(layerGraph),
    reviewCandidates,
    kernelCrossDomainApiEdges: {
      total: kernelCrossDomainTotal,
      throughPublicApi: kernelCrossDomainViaApi,
      bypassingPublicApi: kernelCrossDomainBypassingApi,
      examples: kernelCrossDomainExamples,
    },
  };
}

export function summarizeModuleCycles(graph: Map<string, Set<string>>): string[][] {
  const moduleGraph = new Map<string, Set<string>>();
  for (const [from, targets] of graph) {
    const fromModule = moduleForPath(from);
    if (!moduleGraph.has(fromModule)) moduleGraph.set(fromModule, new Set());
    for (const target of targets) {
      const toModule = moduleForPath(target);
      if (fromModule === toModule) continue;
      if (!moduleGraph.has(toModule)) moduleGraph.set(toModule, new Set());
      moduleGraph.get(fromModule)?.add(toModule);
    }
  }
  return stronglyConnectedComponents(moduleGraph);
}

export function summarizePropagationCost(graph: Map<string, Set<string>>) {
  const nodes = [...graph.keys()].sort();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) dependents.set(node, []);
  for (const [from, targets] of graph) {
    for (const target of targets) {
      dependents.get(target)?.push(from);
    }
  }

  let totalReachWithSelf = 0;
  let totalTransitiveDependents = 0;
  const impactRows: Array<{ path: string; directFanIn: number; transitiveDependents: number }> = [];

  for (const node of nodes) {
    const visited = new Set<string>([node]);
    const queue = [node];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const dependent of dependents.get(current) ?? []) {
        if (visited.has(dependent)) continue;
        visited.add(dependent);
        queue.push(dependent);
      }
    }
    const transitiveDependents = visited.size - 1;
    totalReachWithSelf += visited.size;
    totalTransitiveDependents += transitiveDependents;
    impactRows.push({
      path: node,
      directFanIn: dependents.get(node)?.length ?? 0,
      transitiveDependents,
    });
  }

  const nodeCount = nodes.length;
  const propagationCost = nodeCount > 0 ? Number((totalReachWithSelf / (nodeCount * nodeCount)).toFixed(4)) : 0;
  const averageTransitiveDependents = nodeCount > 0 ? Number((totalTransitiveDependents / nodeCount).toFixed(2)) : 0;

  return {
    nodeCount,
    propagationCost,
    averageTransitiveDependents,
    topFilesByTransitiveImpact: impactRows
      .sort(
        (left, right) =>
          right.transitiveDependents - left.transitiveDependents ||
          right.directFanIn - left.directFanIn ||
          left.path.localeCompare(right.path),
      )
      .slice(0, 15),
  };
}

export function summarizeChangeCouplingFromCommits(
  commits: string[][],
  options: { maxFilesPerCommit?: number; minCoChanges?: number; limit?: number } = {},
) {
  const maxFilesPerCommit = options.maxFilesPerCommit ?? 40;
  const minCoChanges = options.minCoChanges ?? 4;
  const limit = options.limit ?? 15;
  const fileCommitCounts = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  const moduleCommitCounts = new Map<string, number>();
  const modulePairCounts = new Map<string, number>();
  const modulesPerCommit: number[] = [];
  let analyzedCommitCount = 0;
  let ignoredBulkCommitCount = 0;
  let multiModuleCommitCount = 0;

  for (const rawFiles of commits) {
    const files = [...new Set(rawFiles)].sort();
    if (files.length > maxFilesPerCommit) {
      ignoredBulkCommitCount += 1;
      continue;
    }
    if (files.length === 0) continue;
    analyzedCommitCount += 1;
    for (const file of files) {
      fileCommitCounts.set(file, (fileCommitCounts.get(file) ?? 0) + 1);
    }
    for (let i = 0; i < files.length; i += 1) {
      for (let j = i + 1; j < files.length; j += 1) {
        const key = files[i]! + '|' + files[j]!;
        pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      }
    }
    const touchedModules = [...new Set(files.map((file) => moduleForPath(file)))].sort();
    modulesPerCommit.push(touchedModules.length);
    if (touchedModules.length >= 2) {
      multiModuleCommitCount += 1;
    }
    for (const moduleName of touchedModules) {
      moduleCommitCounts.set(moduleName, (moduleCommitCounts.get(moduleName) ?? 0) + 1);
    }
    for (let i = 0; i < touchedModules.length; i += 1) {
      for (let j = i + 1; j < touchedModules.length; j += 1) {
        const key = touchedModules[i]! + '|' + touchedModules[j]!;
        modulePairCounts.set(key, (modulePairCounts.get(key) ?? 0) + 1);
      }
    }
  }

  const pairs = [...pairCounts.entries()]
    .filter(([, count]) => count >= minCoChanges)
    .map(([key, coChangeCount]) => {
      const [fileA, fileB] = key.split('|') as [string, string];
      const countA = fileCommitCounts.get(fileA) ?? coChangeCount;
      const countB = fileCommitCounts.get(fileB) ?? coChangeCount;
      const union = countA + countB - coChangeCount;
      const jaccard = union > 0 ? Number((coChangeCount / union).toFixed(3)) : 0;
      return { fileA, fileB, coChangeCount, commitsA: countA, commitsB: countB, jaccard };
    })
    .sort(
      (left, right) =>
        right.coChangeCount - left.coChangeCount ||
        right.jaccard - left.jaccard ||
        left.fileA.localeCompare(right.fileA) ||
        left.fileB.localeCompare(right.fileB),
    )
    .slice(0, limit);

  const sortedModulesPerCommit = [...modulesPerCommit].sort((left, right) => left - right);
  const totalModulesTouched = sortedModulesPerCommit.reduce((acc, value) => acc + value, 0);
  const p95Index =
    sortedModulesPerCommit.length > 0
      ? Math.min(sortedModulesPerCommit.length - 1, Math.max(0, Math.ceil(sortedModulesPerCommit.length * 0.95) - 1))
      : 0;
  const topModulePairs = [...modulePairCounts.entries()]
    .filter(([, count]) => count >= minCoChanges)
    .map(([key, coChangeCount]) => {
      const [moduleA, moduleB] = key.split('|') as [string, string];
      const countA = moduleCommitCounts.get(moduleA) ?? coChangeCount;
      const countB = moduleCommitCounts.get(moduleB) ?? coChangeCount;
      const union = countA + countB - coChangeCount;
      const jaccard = union > 0 ? Number((coChangeCount / union).toFixed(3)) : 0;
      return { moduleA, moduleB, coChangeCount, commitsA: countA, commitsB: countB, jaccard };
    })
    .sort(
      (left, right) =>
        right.coChangeCount - left.coChangeCount ||
        right.jaccard - left.jaccard ||
        left.moduleA.localeCompare(right.moduleA) ||
        left.moduleB.localeCompare(right.moduleB),
    )
    .slice(0, limit);

  return {
    analyzedCommitCount,
    ignoredBulkCommitCount,
    minCoChanges,
    maxFilesPerCommit,
    pairs,
    crossModuleChangeSurface: {
      multiModuleCommitCount,
      multiModuleCommitRatio:
        analyzedCommitCount > 0 ? Number((multiModuleCommitCount / analyzedCommitCount).toFixed(4)) : 0,
      averageModulesPerCommit:
        analyzedCommitCount > 0 ? Number((totalModulesTouched / analyzedCommitCount).toFixed(2)) : 0,
      p95ModulesPerCommit: sortedModulesPerCommit[p95Index] ?? 0,
      maxModulesPerCommit: sortedModulesPerCommit[sortedModulesPerCommit.length - 1] ?? 0,
      topModulePairs,
    },
  };
}

export function collectChangeCoupling(
  root: string,
  allowedPaths: Set<string>,
  options: { maxCommits?: number; maxFilesPerCommit?: number; minCoChanges?: number; limit?: number } = {},
) {
  const maxCommits = options.maxCommits ?? 200;
  try {
    const raw = execFileSync(
      'git',
      ['log', '-n', String(maxCommits), '--name-only', '--pretty=format:---COMMIT---%cI'],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );
    const dates: string[] = [];
    const commits = raw
      .split('---COMMIT---')
      .map((block) => {
        const lines = block
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const [commitDate, ...fileLines] = lines;
        const matchedFiles = fileLines.filter((line) => allowedPaths.has(line));
        if (matchedFiles.length > 0 && commitDate) {
          dates.push(commitDate);
        }
        return matchedFiles;
      })
      .filter((files) => files.length > 0);
    return {
      available: true,
      maxCommits,
      sampleWindow: {
        newestCommitDate: dates[0] ?? null,
        oldestCommitDate: dates[dates.length - 1] ?? null,
      },
      ...summarizeChangeCouplingFromCommits(commits, options),
    };
  } catch {
    return {
      available: false,
      maxCommits,
      sampleWindow: {
        newestCommitDate: null,
        oldestCommitDate: null,
      },
      ...summarizeChangeCouplingFromCommits([], options),
    };
  }
}
