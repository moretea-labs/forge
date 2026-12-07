import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, relative, sep } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript') as typeof import('typescript');

export const SOURCE_ROOTS = ['src', 'packages', 'adapters', 'apps', 'plugins'] as const;
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const IMPORTABLE_EXTENSIONS = new Set([...SOURCE_EXTENSIONS, '.js', '.mjs', '.cjs']);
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

export interface SourceGraphAnalysis {
  graph: Map<string, Set<string>>;
  imports: StaticImportRecord[];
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

export function extractStaticImports(sources: SourceRecord[]): {
  imports: StaticImportRecord[];
  nonLiteralImportCount: number;
} {
  const imports: StaticImportRecord[] = [];
  let nonLiteralImportCount = 0;

  for (const { path, source } of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    const scriptKind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKind);

    function visit(node: import('typescript').Node): void {
      let specifier: string | undefined;
      let kind: StaticImportRecord['kind'] | undefined;

      if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        specifier = node.moduleSpecifier.text;
        kind = 'import';
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        specifier = node.moduleSpecifier.text;
        kind = 'export';
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        specifier = node.moduleReference.expression.text;
        kind = 'import-equals';
      } else if (
        ts.isCallExpression(node) &&
        node.arguments.length > 0 &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        const argument = node.arguments[0];
        if (ts.isStringLiteralLike(argument)) {
          specifier = argument.text;
          kind = node.expression.kind === ts.SyntaxKind.ImportKeyword ? 'dynamic-import' : 'require';
        } else {
          nonLiteralImportCount += 1;
        }
      }

      if (specifier !== undefined && kind !== undefined) {
        imports.push({
          from: path,
          specifier,
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
          kind,
        });
      }

      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  return { imports, nonLiteralImportCount };
}

type ImportResolution = { kind: 'source'; target: string } | { kind: 'asset' } | { kind: 'unresolved' };

function resolveLocalImport(fromPath: string, specifier: string, knownFiles: Set<string>): ImportResolution {
  if (!specifier.startsWith('.')) return { kind: 'asset' };

  const requestedExtension = extname(specifier);
  if (requestedExtension && !IMPORTABLE_EXTENSIONS.has(requestedExtension)) {
    return { kind: 'asset' };
  }

  const base = posixPath(normalize(join(dirname(fromPath), specifier)));
  const extension = extname(base);
  const runtimeExtensionMap: Record<string, string[]> = {
    '.js': ['.ts', '.tsx'],
    '.mjs': ['.mts'],
    '.cjs': ['.cts'],
  };

  let candidates: string[];
  if (SOURCE_EXTENSIONS.has(extension)) {
    candidates = [base];
  } else if (runtimeExtensionMap[extension]) {
    const stem = base.slice(0, -extension.length);
    candidates = runtimeExtensionMap[extension].map((suffix) => stem + suffix);
  } else {
    candidates = [
      base,
      ...[...SOURCE_EXTENSIONS].map((suffix) => base + suffix),
      ...[...SOURCE_EXTENSIONS].map((suffix) => base + '/index' + suffix),
    ];
  }

  const target = candidates.find((candidate) => knownFiles.has(candidate));
  return target ? { kind: 'source', target } : { kind: 'unresolved' };
}

export function analyzeSourceGraph(sources: SourceRecord[]): SourceGraphAnalysis {
  const orderedSources = [...sources].sort((a, b) => a.path.localeCompare(b.path));
  const knownFiles = new Set(orderedSources.map(({ path }) => path));
  const graph = new Map(orderedSources.map(({ path }) => [path, new Set<string>()]));
  const { imports, nonLiteralImportCount } = extractStaticImports(orderedSources);
  const unresolvedRelativeImports: UnresolvedImport[] = [];
  let nonRelativeImportCount = 0;

  for (const item of imports) {
    if (!item.specifier.startsWith('.')) {
      nonRelativeImportCount += 1;
      continue;
    }

    const resolution = resolveLocalImport(item.from, item.specifier, knownFiles);
    if (resolution.kind === 'source') {
      graph.get(item.from)?.add(resolution.target);
    } else if (resolution.kind === 'unresolved') {
      unresolvedRelativeImports.push({
        from: item.from,
        specifier: item.specifier,
        line: item.line,
      });
    }
  }

  return {
    graph,
    imports,
    unresolvedRelativeImports,
    nonRelativeImportCount,
    nonLiteralImportCount,
    sourceFileCount: orderedSources.length,
  };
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
