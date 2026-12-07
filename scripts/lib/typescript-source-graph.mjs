import { createRequire } from 'node:module';
import { dirname, extname, join, normalize } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const IMPORTABLE_EXTENSIONS = new Set([...SOURCE_EXTENSIONS, '.js', '.mjs', '.cjs']);

function posixPath(path) {
  return path.split('\\').join('/');
}

function importDeclarationRecord(node) {
  if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return { specifier: node.moduleSpecifier.text, kind: 'import' };
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
    return { specifier: node.moduleSpecifier.text, kind: 'export' };
  }
  if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference) &&
    node.moduleReference.expression &&
    ts.isStringLiteralLike(node.moduleReference.expression)
  ) {
    return { specifier: node.moduleReference.expression.text, kind: 'import-equals' };
  }
  return undefined;
}

function callImportRecord(node) {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return undefined;

  const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
  if (!isDynamicImport && !isRequire) return undefined;

  const argument = node.arguments[0];
  if (!ts.isStringLiteralLike(argument)) return { nonLiteral: true };

  return {
    specifier: argument.text,
    kind: isDynamicImport ? 'dynamic-import' : 'require',
  };
}

function importRecordForNode(node) {
  return importDeclarationRecord(node) ?? callImportRecord(node);
}

export function extractStaticImports(sources) {
  const imports = [];
  let nonLiteralImportCount = 0;

  for (const { path, source } of [...sources].sort((a, b) => a.path.localeCompare(b.path))) {
    const scriptKind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKind);

    function visit(node) {
      const record = importRecordForNode(node);
      if (record?.nonLiteral) {
        nonLiteralImportCount += 1;
      } else if (record) {
        imports.push({
          from: path,
          specifier: record.specifier,
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
          kind: record.kind,
        });
      }

      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  return { imports, nonLiteralImportCount };
}

function resolveLocalImport(fromPath, specifier, knownFiles) {
  if (!specifier.startsWith('.')) return { kind: 'asset' };

  const requestedExtension = extname(specifier);
  if (requestedExtension && !IMPORTABLE_EXTENSIONS.has(requestedExtension)) {
    return { kind: 'asset' };
  }

  const base = posixPath(normalize(join(dirname(fromPath), specifier)));
  const extension = extname(base);
  const runtimeExtensionMap = {
    '.js': ['.ts', '.tsx'],
    '.mjs': ['.mts'],
    '.cjs': ['.cts'],
  };

  let candidates;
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

export function analyzeSourceGraph(sources) {
  const orderedSources = [...sources].sort((a, b) => a.path.localeCompare(b.path));
  const knownFiles = new Set(orderedSources.map(({ path }) => path));
  const graph = new Map(orderedSources.map(({ path }) => [path, new Set()]));
  const { imports, nonLiteralImportCount } = extractStaticImports(orderedSources);
  const unresolvedRelativeImports = [];
  const resolvedImports = [];
  let nonRelativeImportCount = 0;

  for (const item of imports) {
    if (!item.specifier.startsWith('.')) {
      nonRelativeImportCount += 1;
      resolvedImports.push({ ...item, resolution: 'non-relative' });
      continue;
    }

    const resolution = resolveLocalImport(item.from, item.specifier, knownFiles);
    if (resolution.kind === 'source') {
      graph.get(item.from)?.add(resolution.target);
      resolvedImports.push({ ...item, resolution: 'source', target: resolution.target });
    } else if (resolution.kind === 'unresolved') {
      unresolvedRelativeImports.push({
        from: item.from,
        specifier: item.specifier,
        line: item.line,
      });
      resolvedImports.push({ ...item, resolution: 'unresolved' });
    } else {
      resolvedImports.push({ ...item, resolution: 'asset' });
    }
  }

  return {
    graph,
    imports,
    resolvedImports,
    unresolvedRelativeImports,
    nonRelativeImportCount,
    nonLiteralImportCount,
    sourceFileCount: orderedSources.length,
  };
}
