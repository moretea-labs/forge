import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const DURABLE_MUTATION_OWNER_PATHS = new Map([
  ['createRequirement', 'src/runtime/control-plane/persistence/requirement-store.ts'],
  ['updateRequirement', 'src/runtime/control-plane/persistence/requirement-store.ts'],
  ['saveSchedule', 'packages/kernel/scheduler/infrastructure/schedule-store.ts'],
  ['updateSchedule', 'packages/kernel/scheduler/infrastructure/schedule-store.ts'],
  ['persistScheduleRevision', 'packages/kernel/scheduler/infrastructure/schedule-store.ts'],
  ['ensureForgeInstanceIdentity', 'packages/kernel/identity/infrastructure/identity-store.ts'],
  ['recordCanonicalGrant', 'packages/kernel/identity/infrastructure/grant-store.ts'],
  ['revokeCanonicalGrant', 'packages/kernel/identity/infrastructure/grant-store.ts'],
  ['publishRuntimeRelease', 'src/runtime/root/release-store.ts'],
  ['rollbackRuntimeRelease', 'src/runtime/root/release-store.ts'],
  ['protectRuntimeReleaseAuthority', 'src/runtime/root/release-store.ts'],
  ['ensureActiveRuntimeRelease', 'src/runtime/root/release-store.ts'],
]);

const REQUIREMENT_WRITER_NAMES = new Set([
  'writeControlPlaneRecord',
  'writeControlPlaneRecordWithinTransaction',
  'mutateControlPlaneRecord',
]);

function unwrapExpression(expression) {
  let current = expression;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function propertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return undefined;
}

function bindingElementImportedName(element) {
  return element.propertyName ? propertyNameText(element.propertyName) : propertyNameText(element.name);
}

function writerAliasFromInitializer(initializer, scopeNode, aliasesByScope, seen = new Set()) {
  const current = unwrapExpression(initializer);
  const propertyName = ts.isPropertyAccessExpression(current)
    ? current.name.text
    : ts.isElementAccessExpression(current) &&
        current.argumentExpression &&
        ts.isStringLiteralLike(current.argumentExpression)
      ? current.argumentExpression.text
      : undefined;
  if (propertyName) return REQUIREMENT_WRITER_NAMES.has(propertyName);
  if (ts.isIdentifier(current) && !seen.has(current.text)) {
    seen.add(current.text);
    const binding = getScopedValue(aliasesByScope, scopeNode, current.text);
    if (binding !== undefined) return binding;
    return REQUIREMENT_WRITER_NAMES.has(current.text);
  }
  return false;
}

function collectWriterAliases(sourceFile) {
  const aliasesByScope = new Map();

  function visit(node) {
    if (ts.isImportDeclaration(node) && node.importClause) {
      const bindings = node.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const importedName = element.propertyName?.text ?? element.name.text;
          setScopedValue(aliasesByScope, node, element.name.text, REQUIREMENT_WRITER_NAMES.has(importedName));
        }
      }
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const isWriterAlias = node.initializer
        ? writerAliasFromInitializer(node.initializer, node, aliasesByScope)
        : false;
      setScopedValue(aliasesByScope, node, node.name.text, isWriterAlias);
    }

    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const importedName = bindingElementImportedName(element);
        setScopedValue(
          aliasesByScope,
          node,
          element.name.text,
          Boolean(importedName && REQUIREMENT_WRITER_NAMES.has(importedName)),
        );
      }
    }

    if (ts.isFunctionDeclaration(node) && node.name) {
      setScopedValue(aliasesByScope, node.parent, node.name.text, REQUIREMENT_WRITER_NAMES.has(node.name.text));
    }

    if (ts.isFunctionLike(node)) {
      for (const parameter of node.parameters) {
        if (ts.isIdentifier(parameter.name)) {
          setScopedValue(aliasesByScope, node, parameter.name.text, false);
        } else if (ts.isObjectBindingPattern(parameter.name)) {
          for (const element of parameter.name.elements) {
            if (ts.isIdentifier(element.name)) {
              setScopedValue(aliasesByScope, node, element.name.text, false);
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return aliasesByScope;
}

function isRequirementWriterCall(node, callName, aliasesByScope) {
  const localBinding = getScopedValue(aliasesByScope, node, callName);
  return localBinding === undefined ? REQUIREMENT_WRITER_NAMES.has(callName) : localBinding;
}

function findReturnedRecordExpressions(body) {
  const expressionBody = unwrapExpression(body);
  if (!ts.isBlock(body)) return [expressionBody];

  const returned = [];
  function visit(node) {
    if (node !== body && ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) {
      returned.push(unwrapExpression(node.expression));
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(body);
  return returned;
}

function bindingIdentifiers(name) {
  if (ts.isIdentifier(name)) return [name.text];
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements.flatMap((element) =>
      ts.isOmittedExpression(element) ? [] : bindingIdentifiers(element.name),
    );
  }
  return [];
}

function isLexicalScope(node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isCatchClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isFunctionLike(node)
  );
}

function lexicalScopeFor(node) {
  let current = node;
  while (current && !isLexicalScope(current)) current = current.parent;
  return current;
}

function parentLexicalScope(scope) {
  let current = scope?.parent;
  while (current && !isLexicalScope(current)) current = current.parent;
  return current;
}

function setScopedValue(map, node, name, value) {
  const scope = lexicalScopeFor(node);
  if (!scope) return;
  let values = map.get(scope);
  if (!values) {
    values = new Map();
    map.set(scope, values);
  }
  values.set(name, value);
}

function getScopedValue(map, node, name) {
  let scope = lexicalScopeFor(node);
  while (scope) {
    const values = map.get(scope);
    if (values?.has(name)) return values.get(name);
    scope = parentLexicalScope(scope);
  }
  return undefined;
}

function collectLocalRecordExpressions(sourceFile) {
  const stringConstants = new Map();
  const objectRecords = new Map();
  const functionReturns = new Map();

  function shadowBindings(scopeNode, name) {
    for (const binding of bindingIdentifiers(name)) {
      setScopedValue(stringConstants, scopeNode, binding, undefined);
      setScopedValue(objectRecords, scopeNode, binding, undefined);
      setScopedValue(functionReturns, scopeNode, binding, undefined);
    }
  }

  function visit(node) {
    if (ts.isFunctionLike(node)) {
      for (const parameter of node.parameters) shadowBindings(node, parameter.name);
    }

    if (ts.isCatchClause(node) && node.variableDeclaration) {
      shadowBindings(node, node.variableDeclaration.name);
    }

    if (ts.isVariableDeclaration(node)) {
      shadowBindings(node, node.name);
      if (ts.isIdentifier(node.name)) {
        const initializer = node.initializer ? unwrapExpression(node.initializer) : undefined;
        if (initializer !== undefined) {
          setScopedValue(stringConstants, node, node.name.text, initializer);
          setScopedValue(objectRecords, node, node.name.text, initializer);
        }

        if (initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
          setScopedValue(functionReturns, node.parent, node.name.text, findReturnedRecordExpressions(initializer.body));
        }
      }
    }

    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const returns = findReturnedRecordExpressions(node.body);
      setScopedValue(functionReturns, node.parent, node.name.text, returns);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { stringConstants, objectRecords, functionReturns };
}

function resolveStringValue(expression, stringConstants, seen = new Set()) {
  const current = unwrapExpression(expression);
  if (ts.isStringLiteralLike(current)) return current.text;
  if (!ts.isIdentifier(current) || seen.has(current.text)) return undefined;

  const next = getScopedValue(stringConstants, current, current.text);
  if (!next) return undefined;
  seen.add(current.text);
  return resolveStringValue(next, stringConstants, seen);
}

function objectHasRequirementNamespace(object, localExpressions, seen = new Set()) {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property)) {
      if (propertyNameText(property.name) !== 'namespace') continue;
      if (resolveStringValue(property.initializer, localExpressions.stringConstants) === 'requirement') {
        return true;
      }
    }

    if (
      ts.isShorthandPropertyAssignment(property) &&
      property.name.text === 'namespace' &&
      resolveStringValue(property.name, localExpressions.stringConstants) === 'requirement'
    ) {
      return true;
    }

    if (
      ts.isSpreadAssignment(property) &&
      expressionHasRequirementNamespace(property.expression, localExpressions, seen)
    ) {
      return true;
    }
  }
  return false;
}

function expressionHasRequirementNamespace(expression, localExpressions, seen = new Set()) {
  const current = unwrapExpression(expression);
  if (ts.isObjectLiteralExpression(current)) {
    return objectHasRequirementNamespace(current, localExpressions, seen);
  }

  if (ts.isIdentifier(current) && !seen.has(current.text)) {
    seen.add(current.text);
    const initializer = getScopedValue(localExpressions.objectRecords, current, current.text);
    return initializer ? expressionHasRequirementNamespace(initializer, localExpressions, seen) : false;
  }

  if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && !seen.has(current.expression.text)) {
    seen.add(current.expression.text);
    const returned = getScopedValue(localExpressions.functionReturns, current, current.expression.text);
    return Array.isArray(returned)
      ? returned.some((item) => expressionHasRequirementNamespace(item, localExpressions, new Set(seen)))
      : false;
  }

  if (ts.isConditionalExpression(current)) {
    return (
      expressionHasRequirementNamespace(current.whenTrue, localExpressions, new Set(seen)) ||
      expressionHasRequirementNamespace(current.whenFalse, localExpressions, new Set(seen))
    );
  }

  return false;
}

function callNameFromExpression(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    expression.argumentExpression &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    return expression.argumentExpression.text;
  }
  return undefined;
}

function declaredDurableOwnerName(node) {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node)) return propertyNameText(node.name);
  if (
    (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    return propertyNameText(node.name);
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    return node.name.text;
  }
  return undefined;
}

function isSecondDurableMutationOwner(path, declaredName) {
  return DURABLE_MUTATION_OWNER_PATHS.has(declaredName) && path !== DURABLE_MUTATION_OWNER_PATHS.get(declaredName);
}

export function durableMutationOwnerViolationsFromSources(sources) {
  const violations = new Set();

  for (const { path, source } of sources) {
    const sourceFile = ts.createSourceFile(
      path,
      source,
      ts.ScriptTarget.Latest,
      true,
      path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const writerAliases = collectWriterAliases(sourceFile);
    const localExpressions = collectLocalRecordExpressions(sourceFile);

    function visit(node) {
      const declaredName = declaredDurableOwnerName(node);
      if (declaredName && isSecondDurableMutationOwner(path, declaredName)) {
        violations.add(path + '::second mutation owner ' + declaredName);
      }

      if (ts.isCallExpression(node)) {
        const callName = callNameFromExpression(node.expression);
        const isRequirementWriter = callName && isRequirementWriterCall(node, callName, writerAliases);
        const isCanonicalOwner = path === DURABLE_MUTATION_OWNER_PATHS.get('createRequirement');
        if (
          isRequirementWriter &&
          !isCanonicalOwner &&
          node.arguments.some((argument) => expressionHasRequirementNamespace(argument, localExpressions))
        ) {
          violations.add(path + '::direct requirement persistence writer');
        }
      }

      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  return violations;
}

export function uniqueExportedFunctionDeclarationViolationsFromSources(sources, symbols) {
  const counts = new Map([...symbols.keys()].map((symbol) => [symbol, 0]));

  for (const { path, source } of sources) {
    const sourceFile = ts.createSourceFile(
      path,
      source,
      ts.ScriptTarget.Latest,
      true,
      path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    function visit(node) {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        counts.has(node.name.text) &&
        !node.asteriskToken &&
        node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
        !node.modifiers?.some(
          (modifier) =>
            modifier.kind === ts.SyntaxKind.DefaultKeyword || modifier.kind === ts.SyntaxKind.DeclareKeyword,
        )
      ) {
        counts.set(node.name.text, counts.get(node.name.text) + 1);
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  const violations = new Set();
  for (const [symbol, label] of symbols) {
    const count = counts.get(symbol) ?? 0;
    if (count !== 1) {
      violations.add(label + ' must have exactly one exported production owner; found ' + count + ' for ' + symbol);
    }
  }
  return violations;
}
