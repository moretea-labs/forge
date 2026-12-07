import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript') as typeof import('typescript');

const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'coverage', 'target', '.next']);

function posixPath(path: string): string {
  return path.split(sep).join('/');
}

const CHECK_HELPER_CLASSIFICATION: Record<string, string> = {
  requireAcyclicProductionTypeScript: 'structural-invariant',
  requireExactShrinkingDebt: 'structural-invariant',
  requireExactShrinkingInventory: 'structural-invariant',
  requireImportBoundary: 'dependency-graph-invariant',
  requireNoRetiredPlanExecutionAuthority: 'semantic-invariant',
  requireThinRhProjectBoundary: 'semantic-invariant',
  requireHidStatusPassiveReadContract: 'semantic-invariant',
  requireText: 'source-shape-assertion',
  requireTextIgnoringWhitespace: 'source-shape-assertion',
  requireMatch: 'source-pattern-assertion',
  forbid: 'source-pattern-assertion',
  forbidBetween: 'source-region-pattern-assertion',
  requireMissing: 'absence-assertion',
};

function stringMapEntries(source: string | undefined, variableName: string): Array<{ key: string; value: string }> {
  if (source === undefined) return [];
  const sourceFile = ts.createSourceFile(
    'architecture-health-map.mjs',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const entries: Array<{ key: string; value: string }> = [];

  function visit(node: import('typescript').Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === variableName &&
      node.initializer &&
      ts.isNewExpression(node.initializer) &&
      ts.isIdentifier(node.initializer.expression) &&
      node.initializer.expression.text === 'Map'
    ) {
      const firstArgument = node.initializer.arguments?.[0];
      if (firstArgument && ts.isArrayLiteralExpression(firstArgument)) {
        for (const element of firstArgument.elements) {
          if (!ts.isArrayLiteralExpression(element) || element.elements.length < 2) continue;
          const key = element.elements[0];
          const value = element.elements[1];
          if (ts.isStringLiteralLike(key) && ts.isStringLiteralLike(value)) {
            entries.push({ key: key.text, value: value.text });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return entries.sort((left, right) => left.key.localeCompare(right.key));
}

function functionBodyEvidence(
  source: string | undefined,
  fileName: string,
  functionName: string,
): { identifiers: Set<string>; stringLiterals: Set<string> } {
  const identifiers = new Set<string>();
  const stringLiterals = new Set<string>();
  if (source === undefined) return { identifiers, stringLiterals };

  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let body: import('typescript').Node | undefined;

  function findFunction(node: import('typescript').Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === functionName && node.body) {
      body = node.body;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === functionName &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      body = node.initializer.body;
    }
    ts.forEachChild(node, findFunction);
  }

  findFunction(sourceFile);
  if (body === undefined) return { identifiers, stringLiterals };

  function collect(node: import('typescript').Node): void {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      stringLiterals.add(node.text);
    }
    ts.forEachChild(node, collect);
  }

  collect(body);
  return { identifiers, stringLiterals };
}

function readJsonOptional(
  root: string,
  path: string,
): { version?: number; note?: string; edges?: unknown[] } | undefined {
  const source = readOptional(root, path);
  if (source === undefined) return undefined;
  try {
    return JSON.parse(source) as { version?: number; note?: string; edges?: unknown[] };
  } catch {
    return undefined;
  }
}

export function inventoryDurableMutationAuthority(root: string) {
  const ownerPath = 'scripts/lib/durable-mutation-ownership.mjs';
  const checkerPath = 'scripts/check-runtime-architecture.mjs';
  const ownerSource = readOptional(root, ownerPath);
  const checkerSource = readOptional(root, checkerPath);
  if (ownerSource === undefined) return undefined;

  const owners = stringMapEntries(ownerSource, 'DURABLE_MUTATION_OWNER_PATHS').map((entry) => ({
    symbol: entry.key,
    path: entry.value,
  }));
  const uniqueSymbols = stringMapEntries(checkerSource, 'b7UniqueMutationSymbols').map((entry) => ({
    symbol: entry.key,
    purpose: entry.value,
  }));
  const ownerGuard = functionBodyEvidence(ownerSource, ownerPath, 'durableMutationOwnerViolationsFromSources');
  const namespaceResolver = functionBodyEvidence(ownerSource, ownerPath, 'objectHasRequirementNamespace');
  const duplicateNamedOwnerGuard =
    ownerGuard.identifiers.has('isSecondDurableMutationOwner') &&
    [...ownerGuard.stringLiterals].some((value) => value.includes('second mutation owner'));
  const requirementNamespaceDirectWriter =
    ownerGuard.identifiers.has('isRequirementWriterCall') &&
    ownerGuard.identifiers.has('expressionHasRequirementNamespace') &&
    ownerGuard.identifiers.has('DURABLE_MUTATION_OWNER_PATHS') &&
    [...ownerGuard.stringLiterals].some((value) => value.includes('direct requirement persistence writer')) &&
    namespaceResolver.identifiers.has('resolveStringValue') &&
    namespaceResolver.stringLiterals.has('namespace') &&
    namespaceResolver.stringLiterals.has('requirement');

  const ownersByFile = new Map<string, string[]>();
  for (const owner of owners) {
    const symbols = ownersByFile.get(owner.path) ?? [];
    symbols.push(owner.symbol);
    ownersByFile.set(owner.path, symbols);
  }

  const kernelDebtPath = 'scripts/testing/kernel-legacy-edge-debt.json';
  const runtimeCliDebtPath = 'scripts/testing/runtime-cli-edge-debt.json';
  const adapterCliDebtPath = 'scripts/testing/adapter-cli-edge-debt.json';
  const kernelDebt = readJsonOptional(root, kernelDebtPath);
  const runtimeCliDebt = readJsonOptional(root, runtimeCliDebtPath);
  const adapterCliDebt = readJsonOptional(root, adapterCliDebtPath);

  return {
    path: ownerPath,
    lineCount: lineCount(ownerSource),
    parser: 'TypeScript AST',
    declaredOwnerCount: owners.length,
    declaredOwners: owners,
    ownerFileCount: ownersByFile.size,
    ownersByFile: Object.fromEntries(
      [...ownersByFile.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([path, symbols]) => [path, symbols.sort()]),
    ),
    guards: {
      duplicateNamedOwnerDefinitions: duplicateNamedOwnerGuard,
      requirementNamespaceDirectWriter,
      uniqueExportedMutationOwner: Boolean(
        checkerSource?.includes('uniqueExportedFunctionDeclarationViolationsFromSources') &&
          checkerSource.includes('b7UniqueMutationSymbols'),
      ),
      guardedRequirementNamespace: requirementNamespaceDirectWriter ? ['requirement'] : [],
    },
    uniqueExportedMutationSymbols: uniqueSymbols,
    dependencyDebtLedgers: {
      kernelLegacy: {
        path: kernelDebtPath,
        edgeCount: kernelDebt?.edges?.length ?? 0,
        edges: kernelDebt?.edges ?? [],
      },
      runtimeToCli: {
        path: runtimeCliDebtPath,
        edgeCount: runtimeCliDebt?.edges?.length ?? 0,
        edges: runtimeCliDebt?.edges ?? [],
      },
      adapterToCli: {
        path: adapterCliDebtPath,
        edgeCount: adapterCliDebt?.edges?.length ?? 0,
        edges: adapterCliDebt?.edges ?? [],
      },
    },
    coverage:
      'AST-backed owner declaration checks and bounded intra-file Requirement write-flow checks: named/imported/destructured writer aliases, constant namespace values, object aliases/spreads, direct builder returns and lexical shadowing. This is not an exhaustive mutation inventory or whole-program dataflow analysis.',
    limitations: [
      'Assignment-based aliasing, dynamic property names, cross-file builder/wrapper flow and indirect call/apply/Reflect invocations are not fully resolved.',
      'Generic filesystem, SQLite and external-service writes are not comprehensively enumerated by this owner map.',
      'A declared owner path does not by itself prove transaction isolation, idempotency or runtime authorization.',
    ],
  };
}

function collectTestFiles(root: string): string[] {
  const testRoot = join(root, 'tests');
  if (!existsSync(testRoot)) return [];
  const testFiles: string[] = [];
  const testPattern = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;

  function visit(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visit(join(directory, entry.name));
      } else if (entry.isFile() && testPattern.test(entry.name)) {
        testFiles.push(posixPath(relative(root, join(directory, entry.name))));
      }
    }
  }

  visit(testRoot);
  return testFiles.sort();
}

export function inventoryTestGovernance(root: string) {
  const manifestSource = readOptional(root, 'tests/test-manifest.v1.json');
  if (manifestSource === undefined) return undefined;
  let manifest: {
    version?: number;
    tests?: Record<string, { module?: string; resource?: string }>;
    pathModuleRules?: Array<{ prefix?: string; modules?: string[] }>;
  };
  try {
    manifest = JSON.parse(manifestSource) as typeof manifest;
  } catch {
    return { path: 'tests/test-manifest.v1.json', parseError: true };
  }

  const tests = manifest.tests ?? {};
  const registeredPaths = Object.keys(tests).sort();
  const onDiskPaths = collectTestFiles(root);
  const onDiskSet = new Set(onDiskPaths);
  const registeredSet = new Set(registeredPaths);
  const moduleCounts: Record<string, number> = {};
  const resourceCounts: Record<string, number> = {};
  const pathRuleModuleCounts: Record<string, number> = {};

  for (const entry of Object.values(tests)) {
    if (entry.module) moduleCounts[entry.module] = (moduleCounts[entry.module] ?? 0) + 1;
    if (entry.resource) resourceCounts[entry.resource] = (resourceCounts[entry.resource] ?? 0) + 1;
  }
  for (const rule of manifest.pathModuleRules ?? []) {
    for (const module of rule.modules ?? []) {
      pathRuleModuleCounts[module] = (pathRuleModuleCounts[module] ?? 0) + 1;
    }
  }

  const unregisteredTestFiles = onDiskPaths.filter((path) => !registeredSet.has(path));
  const missingRegisteredTestFiles = registeredPaths.filter((path) => !onDiskSet.has(path));

  return {
    path: 'tests/test-manifest.v1.json',
    manifestVersion: manifest.version ?? null,
    registeredTestCount: registeredPaths.length,
    onDiskTestFileCount: onDiskPaths.length,
    unregisteredTestFileCount: unregisteredTestFiles.length,
    missingRegisteredTestFileCount: missingRegisteredTestFiles.length,
    unregisteredTestFiles: unregisteredTestFiles.slice(0, 20),
    missingRegisteredTestFiles: missingRegisteredTestFiles.slice(0, 20),
    moduleCounts: Object.fromEntries(Object.entries(moduleCounts).sort(([left], [right]) => left.localeCompare(right))),
    resourceCounts: Object.fromEntries(
      Object.entries(resourceCounts).sort(([left], [right]) => left.localeCompare(right)),
    ),
    pathModuleRuleCount: manifest.pathModuleRules?.length ?? 0,
    pathRuleModuleCounts: Object.fromEntries(
      Object.entries(pathRuleModuleCounts).sort(([left], [right]) => left.localeCompare(right)),
    ),
    coverage:
      'Registration and resource classification only; does not measure behavioral assertion quality or runtime scenario coverage.',
  };
}

function stringArgument(node: import('typescript').Expression | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function enclosingIterationContext(node: import('typescript').Node, sourceFile: import('typescript').SourceFile) {
  let current = node.parent;
  while (current) {
    if (ts.isForOfStatement(current)) {
      return 'for-of: ' + current.initializer.getText(sourceFile) + ' of ' + current.expression.getText(sourceFile);
    }
    if (ts.isForInStatement(current)) {
      return 'for-in: ' + current.initializer.getText(sourceFile) + ' in ' + current.expression.getText(sourceFile);
    }
    if (ts.isForStatement(current)) {
      return (
        'for: ' +
        (current.initializer?.getText(sourceFile) ?? '') +
        '; ' +
        (current.condition?.getText(sourceFile) ?? '') +
        '; ' +
        (current.incrementor?.getText(sourceFile) ?? '')
      );
    }
    current = current.parent;
  }
  return undefined;
}

function runtimeArchitectureCallSite(node: import('typescript').Node, sourceFile: import('typescript').SourceFile) {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return undefined;

  const helper = node.expression.text;
  const classification = CHECK_HELPER_CLASSIFICATION[helper];
  if (!classification) return undefined;

  const importBoundary = helper === 'requireImportBoundary';
  const semanticContract = classification === 'semantic-invariant';
  const ruleId = importBoundary ? stringArgument(node.arguments[0]) : undefined;
  const targetNode = semanticContract ? undefined : node.arguments[importBoundary ? 1 : 0];
  const target = stringArgument(targetNode);
  const targetExpression = targetNode && target === undefined ? targetNode.getText(sourceFile) : undefined;
  const iterationContext = targetExpression ? enclosingIterationContext(node, sourceFile) : undefined;
  const patternNode = semanticContract ? undefined : node.arguments[importBoundary ? 2 : 1];
  const pattern = patternNode && ts.isRegularExpressionLiteral(patternNode) ? patternNode.text : undefined;
  const targetPathPatternNode = importBoundary ? node.arguments[3] : undefined;
  const targetPathPattern =
    targetPathPatternNode && ts.isRegularExpressionLiteral(targetPathPatternNode)
      ? targetPathPatternNode.text
      : undefined;
  const detail = stringArgument(node.arguments[semanticContract ? 0 : importBoundary ? 4 : node.arguments.length - 1]);

  return {
    callSite: {
      helper,
      classification,
      line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
      ...(target === undefined ? {} : { target }),
      ...(pattern === undefined ? {} : { pattern }),
      ...(detail === undefined ? {} : { detail }),
      ...(ruleId === undefined ? {} : { ruleId }),
      ...(targetPathPattern === undefined ? {} : { targetPathPattern }),
      ...(targetExpression === undefined ? {} : { targetExpression }),
      ...(iterationContext === undefined ? {} : { iterationContext }),
    },
    hasTarget: !semanticContract && node.arguments.length > 0,
    isLiteralTarget: target !== undefined,
    isLoopBoundTarget:
      iterationContext?.startsWith('for-of:') === true || iterationContext?.startsWith('for-in:') === true,
  };
}

export function inventoryRuntimeArchitectureChecker(
  source: string,
  path = 'scripts/check-runtime-architecture.mjs',
): {
  path: string;
  lineCount: number;
  helperCallCount: number;
  callsByHelper: Record<string, number>;
  callsByClassification: Record<string, number>;
  callsByTarget: Record<string, number>;
  literalTargetCallCount: number;
  dynamicTargetCallCount: number;
  loopBoundTargetCallCount: number;
  otherDynamicTargetCallCount: number;
  callSites: Array<{
    helper: string;
    classification: string;
    line: number;
    target?: string;
    pattern?: string;
    detail?: string;
    ruleId?: string;
    targetPathPattern?: string;
    targetExpression?: string;
    iterationContext?: string;
  }>;
  examples: Array<{
    helper: string;
    classification: string;
    line: number;
    target?: string;
    pattern?: string;
    detail?: string;
    ruleId?: string;
    targetPathPattern?: string;
    targetExpression?: string;
    iterationContext?: string;
  }>;
} {
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const callsByHelper: Record<string, number> = {};
  const callsByClassification: Record<string, number> = {};
  const callsByTarget: Record<string, number> = {};
  const callSites: Array<{
    helper: string;
    classification: string;
    line: number;
    target?: string;
    pattern?: string;
    detail?: string;
    ruleId?: string;
    targetPathPattern?: string;
    targetExpression?: string;
    iterationContext?: string;
  }> = [];
  let helperCallCount = 0;
  let literalTargetCallCount = 0;
  let dynamicTargetCallCount = 0;
  let loopBoundTargetCallCount = 0;
  let otherDynamicTargetCallCount = 0;

  function visit(node: import('typescript').Node): void {
    const parsed = runtimeArchitectureCallSite(node, sourceFile);
    if (parsed) {
      const { callSite, hasTarget, isLiteralTarget, isLoopBoundTarget } = parsed;
      helperCallCount += 1;
      callsByHelper[callSite.helper] = (callsByHelper[callSite.helper] ?? 0) + 1;
      callsByClassification[callSite.classification] = (callsByClassification[callSite.classification] ?? 0) + 1;

      if (hasTarget && isLiteralTarget && callSite.target !== undefined) {
        literalTargetCallCount += 1;
        callsByTarget[callSite.target] = (callsByTarget[callSite.target] ?? 0) + 1;
      } else if (hasTarget) {
        dynamicTargetCallCount += 1;
        if (isLoopBoundTarget) loopBoundTargetCallCount += 1;
        else otherDynamicTargetCallCount += 1;
      }

      callSites.push(callSite);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return {
    path,
    lineCount: source.split(/\r?\n/).length,
    helperCallCount,
    callsByHelper: Object.fromEntries(
      Object.entries(callsByHelper).sort(([left], [right]) => left.localeCompare(right)),
    ),
    callsByClassification: Object.fromEntries(
      Object.entries(callsByClassification).sort(([left], [right]) => left.localeCompare(right)),
    ),
    callsByTarget: Object.fromEntries(
      Object.entries(callsByTarget).sort(([left], [right]) => left.localeCompare(right)),
    ),
    literalTargetCallCount,
    dynamicTargetCallCount,
    loopBoundTargetCallCount,
    otherDynamicTargetCallCount,
    callSites,
    examples: callSites.slice(0, 40),
  };
}

export function readOptional(root: string, path: string): string | undefined {
  const absolute = join(root, path);
  return existsSync(absolute) ? readFileSync(absolute, 'utf8') : undefined;
}

function lineCount(source: string | undefined): number | undefined {
  return source === undefined ? undefined : source.split(/\r?\n/).length;
}

export function inventoryModuleBoundaryChecker(source: string | undefined) {
  if (source === undefined) return undefined;
  const roots = [...source.matchAll(/filesWithin\(join\(root,\s*["']([^"']+)["']\)\)/g)].map((match) => match[1]);
  const debtLedgers = [...source.matchAll(/const\s+\w+DebtFile\s*=\s*["']([^"']+)["']/g)].map((match) => match[1]);
  const mechanisms = [
    source.includes('ts.createSourceFile') && 'TypeScript AST import parsing',
    source.includes('kernel domain dependency cycle') && 'Kernel domain cycle detection',
    source.includes('runtimeCliDebtFile') && 'Runtime-to-CLI exact shrinking-debt ledger',
    source.includes('adapterCliDebtFile') && 'Adapter-to-CLI exact shrinking-debt ledger',
    source.includes('allowedDebt') && 'Kernel legacy-edge exact shrinking-debt ledger',
  ].filter((value): value is string => Boolean(value));

  return {
    path: 'scripts/check-module-boundaries.mjs',
    lineCount: lineCount(source),
    scannedRoots: [...new Set(roots)].sort(),
    debtLedgers: [...new Set(debtLedgers)].sort(),
    observedMechanisms: mechanisms,
  };
}

export function inventorySourceDuplicationChecker(source: string | undefined) {
  if (source === undefined) return undefined;
  return {
    path: 'scripts/check-source-duplication.mjs',
    lineCount: lineCount(source),
    exactContentHashGrouping: source.includes('createHash') && source.includes('byHash'),
    committedTreeMode: source.includes('git ls-tree') && source.includes('FORGE_CHECK_SOURCE_QUALITY_MODE'),
    semanticDuplicationMeasured: false,
  };
}

function countSetEntries(source: string, name: string): number {
  const expression = new RegExp('const\\s+' + name + '\\s*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\);');
  const match = expression.exec(source);
  return match ? [...match[1].matchAll(/["']([^"']+)["']/g)].length : 0;
}

export function inventorySourceQualityChecker(source: string | undefined) {
  if (source === undefined) return undefined;
  const tools = [
    source.includes('Biome format/lint/complexity') && 'Biome format, lint and complexity',
    source.includes('Swift formatting') && 'Swift formatting (legacy paths parse-only)',
    source.includes('Rust formatting') && 'Rust formatting (legacy path parse-only)',
    source.includes('Shell formatting') && 'Shell formatting and ShellCheck',
  ].filter((value): value is string => Boolean(value));

  return {
    path: 'scripts/check-source-quality.mjs',
    lineCount: lineCount(source),
    scope: 'changed source files',
    classification: 'source hygiene; not a design or architecture-quality assessment',
    tools,
    legacyBiomeFormatPathCount: countSetEntries(source, 'legacyBiomeFormatPaths'),
    legacySwiftParseOnlyPathCount: countSetEntries(source, 'legacySwiftPaths'),
  };
}

export function extractGateStepLabels(source: string | undefined) {
  if (source === undefined) return undefined;
  const sourceFile = ts.createSourceFile(
    'scripts/run-governed-gate.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const functionNode = sourceFile.statements.find(
    (statement): statement is import('typescript').FunctionDeclaration =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === 'stepsFor',
  );
  if (!functionNode?.body) return undefined;

  function gateCondition(node: import('typescript').Expression): string | undefined {
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken) &&
      ts.isIdentifier(node.left) &&
      node.left.text === 'gate' &&
      ts.isStringLiteralLike(node.right)
    ) {
      return node.right.text;
    }
    return undefined;
  }

  function arrayReturn(node: import('typescript').Statement): import('typescript').ArrayLiteralExpression | undefined {
    if (ts.isReturnStatement(node) && node.expression && ts.isArrayLiteralExpression(node.expression)) {
      return node.expression;
    }
    if (ts.isBlock(node)) {
      for (const statement of node.statements) {
        const found = arrayReturn(statement);
        if (found) return found;
      }
    }
    return undefined;
  }

  function propertyString(node: import('typescript').ObjectLiteralExpression, name: string): string | undefined {
    for (const property of node.properties) {
      if (
        ts.isPropertyAssignment(property) &&
        ((ts.isIdentifier(property.name) && property.name.text === name) ||
          (ts.isStringLiteralLike(property.name) && property.name.text === name)) &&
        ts.isStringLiteralLike(property.initializer)
      ) {
        return property.initializer.text;
      }
    }
    return undefined;
  }

  function labels(array: import('typescript').ArrayLiteralExpression): string[] {
    return array.elements
      .filter(ts.isObjectLiteralExpression)
      .map((item) => propertyString(item, 'label'))
      .filter((label): label is string => Boolean(label));
  }

  const result: Record<string, string[]> = {};
  for (const statement of functionNode.body.statements) {
    if (ts.isIfStatement(statement)) {
      const gate = gateCondition(statement.expression);
      const returned = arrayReturn(statement.thenStatement);
      if (gate && returned) result[gate] = labels(returned);
    } else if (
      ts.isReturnStatement(statement) &&
      statement.expression &&
      ts.isArrayLiteralExpression(statement.expression)
    ) {
      result.release = labels(statement.expression);
    }
  }

  return {
    task: result.task ?? [],
    main: result.main ?? [],
    release: result.release ?? [],
  };
}

export function inventorySemanticCheckerModule(root: string, path: string) {
  const source = readOptional(root, path);
  if (source === undefined) return undefined;
  const sourceFile = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const exportedFunctions: string[] = [];

  function visit(node: import('typescript').Node): void {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name &&
      node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      exportedFunctions.push(node.name.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return {
    path,
    lineCount: lineCount(source),
    parser: 'TypeScript AST',
    exportedFunctions: exportedFunctions.sort(),
  };
}
