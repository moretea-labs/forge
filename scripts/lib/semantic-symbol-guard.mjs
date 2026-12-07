import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

function sourceFileFor(path, source) {
  const scriptKind = path.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : /\.(?:js|mjs|cjs)$/.test(path)
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKind);
}

function isSemanticPropertyKey(node) {
  const parent = node.parent;
  return (
    (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
    (ts.isComputedPropertyName(parent) && parent.expression === node) ||
    ((ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent)) &&
      parent.name === node)
  );
}

function lineFor(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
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

function bindingIdentifiers(name) {
  if (ts.isIdentifier(name)) return [name.text];
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements.flatMap((element) =>
      ts.isOmittedExpression(element) ? [] : bindingIdentifiers(element.name),
    );
  }
  return [];
}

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

function collectStringBindings(sourceFile) {
  const bindings = new Map();

  function shadow(scopeNode, name) {
    for (const binding of bindingIdentifiers(name)) {
      setScopedValue(bindings, scopeNode, binding, undefined);
    }
  }

  function visit(node) {
    if (ts.isFunctionLike(node)) {
      for (const parameter of node.parameters) shadow(node, parameter.name);
    }

    if (ts.isCatchClause(node) && node.variableDeclaration) {
      shadow(node, node.variableDeclaration.name);
    }

    if (ts.isVariableDeclaration(node)) {
      shadow(node, node.name);
      if (ts.isIdentifier(node.name) && node.initializer) {
        setScopedValue(bindings, node, node.name.text, unwrapExpression(node.initializer));
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return bindings;
}

function resolveStringAlias(expression, bindings, seen = new Set()) {
  const current = unwrapExpression(expression);
  if (ts.isStringLiteralLike(current)) return current.text;
  if (!ts.isIdentifier(current) || seen.has(current.text)) return undefined;

  seen.add(current.text);
  const initializer = getScopedValue(bindings, current, current.text);
  return initializer ? resolveStringAlias(initializer, bindings, seen) : undefined;
}

export function forbiddenIdentifierReferenceViolationsFromSources(sources, symbols) {
  const forbidden = new Set(symbols);
  const violations = new Set();

  for (const { path, source } of sources) {
    const sourceFile = sourceFileFor(path, source);
    const stringBindings = collectStringBindings(sourceFile);

    function visit(node) {
      if (ts.isIdentifier(node) && forbidden.has(node.text)) {
        violations.add(path + ':' + lineFor(sourceFile, node) + '::identifier ' + node.text);
      } else if (
        (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        forbidden.has(node.text) &&
        isSemanticPropertyKey(node)
      ) {
        violations.add(path + ':' + lineFor(sourceFile, node) + '::property-key ' + node.text);
      } else if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isIdentifier(node.argumentExpression)
      ) {
        const value = resolveStringAlias(node.argumentExpression, stringBindings);
        if (value && forbidden.has(value)) {
          violations.add(
            path + ':' + lineFor(sourceFile, node.argumentExpression) + '::computed-property-alias ' + value,
          );
        }
      } else if (ts.isComputedPropertyName(node) && ts.isIdentifier(node.expression)) {
        const value = resolveStringAlias(node.expression, stringBindings);
        if (value && forbidden.has(value)) {
          violations.add(path + ':' + lineFor(sourceFile, node.expression) + '::computed-property-alias ' + value);
        }
      }

      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  return violations;
}

function callName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function propertyAccessPath(expression) {
  const current = unwrapExpression(expression);
  if (ts.isIdentifier(current)) return current.text;
  if (ts.isPropertyAccessExpression(current)) {
    const parent = propertyAccessPath(current.expression);
    return parent ? parent + '.' + current.name.text : undefined;
  }
  if (
    ts.isElementAccessExpression(current) &&
    current.argumentExpression &&
    ts.isStringLiteralLike(current.argumentExpression)
  ) {
    const parent = propertyAccessPath(current.expression);
    return parent ? parent + '.' + current.argumentExpression.text : undefined;
  }
  return undefined;
}

function collectConjunctFacts(expression, facts) {
  const current = unwrapExpression(expression);
  if (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    collectConjunctFacts(current.left, facts);
    collectConjunctFacts(current.right, facts);
    return;
  }
  if (
    ts.isPrefixUnaryExpression(current) &&
    current.operator === ts.SyntaxKind.ExclamationToken &&
    ts.isIdentifier(current.operand)
  ) {
    facts.add('!' + current.operand.text);
    return;
  }
  if (ts.isIdentifier(current)) facts.add(current.text);
}

export function conditionalCallAssignmentViolationsFromSources(sources, contract) {
  const violations = new Set();

  for (const { path, source } of sources) {
    const sourceFile = sourceFileFor(path, source);
    const declarations = [];

    function visit(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === contract.variableName) {
        declarations.push(node);
      }
      ts.forEachChild(node, visit);
    }

    visit(sourceFile);

    if (declarations.length !== 1) {
      violations.add(
        path +
          '::expected exactly one ' +
          contract.variableName +
          ' declaration for conditional ' +
          contract.calleeName +
          '; found ' +
          declarations.length,
      );
      continue;
    }

    const initializer = declarations[0].initializer && unwrapExpression(declarations[0].initializer);
    if (!initializer || !ts.isConditionalExpression(initializer)) {
      violations.add(
        path + '::' + contract.variableName + ' must be assigned through a guarded ' + contract.calleeName + ' call',
      );
      continue;
    }

    const facts = new Set();
    collectConjunctFacts(initializer.condition, facts);
    const conditionsSatisfied = contract.requiredConditionFacts.every((fact) => facts.has(fact));
    const whenTrue = unwrapExpression(initializer.whenTrue);
    const callSatisfied =
      ts.isCallExpression(whenTrue) &&
      callName(whenTrue.expression) === contract.calleeName &&
      contract.requiredArgumentPaths.every(
        (expectedPath, index) =>
          whenTrue.arguments[index] !== undefined && propertyAccessPath(whenTrue.arguments[index]) === expectedPath,
      );
    const whenFalse = unwrapExpression(initializer.whenFalse);
    const fallbackSatisfied =
      contract.fallbackIdentifier === undefined ||
      (ts.isIdentifier(whenFalse) && whenFalse.text === contract.fallbackIdentifier);

    if (!conditionsSatisfied || !callSatisfied || !fallbackSatisfied) {
      violations.add(
        path +
          ':' +
          lineFor(sourceFile, declarations[0]) +
          '::' +
          contract.variableName +
          ' must guard ' +
          contract.calleeName +
          ' with [' +
          contract.requiredConditionFacts.join(', ') +
          '], arguments [' +
          contract.requiredArgumentPaths.join(', ') +
          '] and fallback ' +
          (contract.fallbackIdentifier ?? 'any'),
      );
    }
  }

  return violations;
}

export function forbiddenIdentifierOrLiteralPatternViolationsFromSources(sources, expression) {
  const flags = expression.flags.replace(/[gy]/g, '');
  const pattern = new RegExp(expression.source, flags);
  const violations = new Set();

  for (const { path, source } of sources) {
    const sourceFile = sourceFileFor(path, source);

    function visit(node) {
      if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const value = node.text;
        if (pattern.test(value)) {
          violations.add(
            path +
              ':' +
              lineFor(sourceFile, node) +
              '::' +
              (ts.isIdentifier(node) ? 'identifier ' : 'literal ') +
              value,
          );
        }
      }

      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  return violations;
}
