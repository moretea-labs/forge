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
    const localStringConstants = new Map();

    function visit(node) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isStringLiteralLike(node.initializer)
      ) {
        localStringConstants.set(node.name.text, node.initializer.text);
      }

      const declaredName =
        ts.isFunctionDeclaration(node) && node.name
          ? node.name.text
          : ts.isVariableDeclaration(node) &&
              ts.isIdentifier(node.name) &&
              node.initializer &&
              (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
            ? node.name.text
            : undefined;

      if (
        declaredName &&
        DURABLE_MUTATION_OWNER_PATHS.has(declaredName) &&
        path !== DURABLE_MUTATION_OWNER_PATHS.get(declaredName)
      ) {
        violations.add(path + '::second mutation owner ' + declaredName);
      }

      if (ts.isCallExpression(node)) {
        const callName = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : undefined;

        if (
          /^(?:writeControlPlaneRecord|writeControlPlaneRecordWithinTransaction|mutateControlPlaneRecord)$/.test(
            callName ?? '',
          ) &&
          path !== DURABLE_MUTATION_OWNER_PATHS.get('createRequirement')
        ) {
          const record = node.arguments.find((argument) => ts.isObjectLiteralExpression(argument));
          if (record) {
            const namespace = record.properties.find(
              (property) =>
                ts.isPropertyAssignment(property) &&
                (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
                property.name.text === 'namespace',
            );
            if (namespace && ts.isPropertyAssignment(namespace)) {
              const value = namespace.initializer;
              const literal = ts.isStringLiteralLike(value)
                ? value.text
                : ts.isIdentifier(value)
                  ? localStringConstants.get(value.text)
                  : undefined;
              if (literal === 'requirement') {
                violations.add(path + '::direct requirement persistence writer');
              }
            }
          }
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
