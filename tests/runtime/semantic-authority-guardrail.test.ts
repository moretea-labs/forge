import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { resolve } from 'path';
import {
  conditionalCallAssignmentViolationsFromSources,
  forbiddenIdentifierOrLiteralPatternViolationsFromSources,
  forbiddenIdentifierReferenceViolationsFromSources,
} from '../../scripts/lib/semantic-symbol-guard.mjs';

const root = resolve(import.meta.dir, '../..');
const script = resolve(root, 'scripts/check-runtime-architecture.mjs');

function runFixture(sources: Array<{ path: string; source: string }>, allowed: string[]) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    env: {
      ...process.env,
      FORGE_SEMANTIC_AUTHORITY_GUARDRAIL_FIXTURE: JSON.stringify({ sources, allowed }),
    },
    encoding: 'utf8',
  });
}

function runInteractionAuthorityFixture(sources: Array<{ path: string; source: string }>) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    env: {
      ...process.env,
      FORGE_INTERACTION_AUTHORITY_GUARDRAIL_FIXTURE: JSON.stringify({ sources }),
    },
    encoding: 'utf8',
  });
}

function runSupervisorComputerBoundaryFixture(sources: Array<{ path: string; source: string }>) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    env: {
      ...process.env,
      FORGE_SUPERVISOR_COMPUTER_BOUNDARY_FIXTURE: JSON.stringify({ sources }),
    },
    encoding: 'utf8',
  });
}

function ownerGraphFixture(sources: Array<{ path: string; source: string }>) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, FORGE_ARCHITECTURE_OWNER_GRAPH_FIXTURE: JSON.stringify({ sources }) },
    encoding: 'utf8',
  });
}

describe('Thin rh_project authority boundary', () => {
  const path = 'adapters/mcp/runtime-gateway/rh-project-adapter.ts';
  function run(source: string, extraSources: Array<{ path: string; source: string }> = []) {
    return spawnSync(process.execPath, [script], {
      cwd: root,
      env: {
        ...process.env,
        FORGE_THIN_RH_PROJECT_BOUNDARY_FIXTURE: JSON.stringify({
          sources: [{ path, source }, ...extraSources],
        }),
      },
      encoding: 'utf8',
    });
  }

  test('allows documentation and canonical semantic API calls', () => {
    const result = run(
      [
        '// repositoryGitCommit() and executeWorkVerification are not owned here',
        "const explanation = 'recordWorkCheckEvidence is a retired API';",
        "const pathHint = 'kernel/work/infrastructure/store';",
        "import { readPlan } from './plan-api';",
        'readPlan();',
      ].join('\n'),
    );
    expect(result.status).toBe(0);
  });

  test('rejects mechanical authority including alias imports and computed property access', () => {
    for (const source of [
      "import { repositoryGitCommit as commit } from './git'; commit();",
      "const key = 'repositoryGitMergeBranch'; git[key]();",
      "execution['recordWorkCheckEvidence']();",
      'requestWorkImplementationReview();',
      'const verify = executeWorkVerification;',
    ]) {
      const result = run(source);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('thin rh_project must not own mechanical execution');
    }
  });

  test('rejects direct imports, re-exports and dynamic loads of retired persistence', () => {
    for (const source of [
      "import { store } from '../../../src/runtime/control-plane/facade/work-contract-store';",
      "export * from '../../../packages/kernel/work/infrastructure/store';",
      "const store = import('../../../packages/kernel/work/infrastructure/store');",
      "const store = require('../../../packages/kernel/work/infrastructure/store');",
    ]) {
      const result = run(source);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('thin-rh-project-no-work-persistence');
    }
  });

  test('checks normalized resolved dependencies and does not impose the adapter contract on other modules', () => {
    const result = run("import { store } from '../../../packages/kernel/work/other/../infrastructure/store.js';", [
      { path: 'packages/kernel/work/infrastructure/store.ts', source: 'export const store = 1;' },
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('thin-rh-project-no-work-persistence');
    const other = run('export const allowed = true;', [
      { path: 'src/runtime/repositories/git.ts', source: 'export function repositoryGitCommit() {}' },
    ]);
    expect(other.status).toBe(0);
  });
});

describe('Semantic symbol AST guard contract', () => {
  test('finds retired declarations and executable property keys but ignores comments and plain strings', () => {
    const violations = forbiddenIdentifierReferenceViolationsFromSources(
      [
        {
          path: 'src/runtime/retired-plan.ts',
          source: [
            '// claimPlanStepForWork is historical documentation only',
            "const note = 'claimPlanStepForWork';",
            'function claimPlanStepForWork() {}',
            'plan.claimPlanStepForWork();',
            "plan['completePlanStepForWork']();",
            "const handlers = { 'repairPlanStepForTechnicalRetry': retry };",
            "const retiredKey = 'claimPlanStepForWork';",
            'const aliasKey = retiredKey;',
            'plan[aliasKey]();',
            'const dynamicHandlers = { [aliasKey]: retry };',
            'function runWithShadowedKey(retiredKey) { plan[retiredKey](); }',
            'const claimPlanStepForWorkV2 = true;',
          ].join('\n'),
        },
      ],
      ['claimPlanStepForWork', 'completePlanStepForWork', 'repairPlanStepForTechnicalRetry'],
    );

    expect([...violations]).toHaveLength(6);
    expect([...violations].some((item) => item.includes('identifier claimPlanStepForWork'))).toBe(true);
    expect([...violations].some((item) => item.includes('property-key completePlanStepForWork'))).toBe(true);
    expect([...violations].some((item) => item.includes('property-key repairPlanStepForTechnicalRetry'))).toBe(true);
    expect(
      [...violations].filter((item) => item.includes('computed-property-alias claimPlanStepForWork')),
    ).toHaveLength(2);
  });

  test('finds retired gate identifiers and literals without matching comments', () => {
    const violations = forbiddenIdentifierOrLiteralPatternViolationsFromSources(
      [
        {
          path: 'src/runtime/retired-plan-gate.ts',
          source: [
            '// PLAN_STEP_SEMANTIC_ACCEPTANCE_REQUIRED',
            "const message = 'PLAN_STEP_SEMANTIC_ACCEPTANCE_REQUIRED';",
            'throw new Error(PLAN_STEP_TERMINAL_WORK_RECONCILIATION_REQUIRED);',
            'const unrelated = "CURRENT_PLAN_READY";',
          ].join('\n'),
        },
      ],
      /PLAN_STEP_(?:SEMANTIC_ACCEPTANCE_REQUIRED|TERMINAL_WORK_RECONCILIATION_REQUIRED)/,
    );

    expect([...violations]).toHaveLength(2);
    expect([...violations].some((item) => item.includes('literal PLAN_STEP_SEMANTIC_ACCEPTANCE_REQUIRED'))).toBe(true);
    expect(
      [...violations].some((item) => item.includes('identifier PLAN_STEP_TERMINAL_WORK_RECONCILIATION_REQUIRED')),
    ).toBe(true);
  });
});

describe('Conditional call semantic guard contract', () => {
  const contract = {
    variableName: 'hidStatus',
    calleeName: 'remoteXpcHidCachedStatus',
    requiredConditionFacts: ['!discoveryOnly', 'physicalReady', 'context'],
    requiredArgumentPaths: ['context.controllerHome'],
    fallbackIdentifier: 'undefined',
  };

  test('accepts equivalent guarded HID readiness expressions across formatting changes', () => {
    const violations = conditionalCallAssignmentViolationsFromSources(
      [
        {
          path: 'src/runtime/computer-registration.ts',
          source: [
            'const hidStatus = !discoveryOnly && physicalReady && context',
            '  ? remoteXpcHidCachedStatus(context.controllerHome)',
            '  : undefined;',
          ].join('\n'),
        },
        {
          path: 'src/runtime/computer-registration-secondary.ts',
          source: [
            'const hidStatus = (',
            '  !discoveryOnly &&',
            '  physicalReady &&',
            '  context',
            ') ? remoteXpcHidCachedStatus(context.controllerHome) : undefined;',
          ].join('\n'),
        },
      ],
      contract,
    );

    expect([...violations]).toHaveLength(0);
  });

  test('rejects missing guards, wrong target arguments, eager calls and unsafe fallbacks', () => {
    const invalidSources = [
      [
        'const hidStatus = !discoveryOnly && context',
        '  ? remoteXpcHidCachedStatus(context.controllerHome)',
        '  : undefined;',
      ].join('\n'),
      [
        'const hidStatus = !discoveryOnly && physicalReady && context',
        '  ? remoteXpcHidCachedStatus(context.home)',
        '  : undefined;',
      ].join('\n'),
      'const hidStatus = remoteXpcHidCachedStatus(context.controllerHome);',
      [
        'const hidStatus = !discoveryOnly && physicalReady && context',
        '  ? remoteXpcHidCachedStatus(context.controllerHome)',
        '  : null;',
      ].join('\n'),
    ];
    const violations = conditionalCallAssignmentViolationsFromSources(
      invalidSources.map((source, index) => ({
        path: 'src/runtime/invalid-computer-registration-' + index + '.ts',
        source,
      })),
      contract,
    );

    expect([...violations]).toHaveLength(4);
  });
});

describe('Semantic Authority Guardrail', () => {
  test('denies second durable mutation Owner declarations but permits callers', () => {
    for (const [path, source, symbol] of [
      ['src/runtime/rogue.ts', 'export function updateRequirement() {}', 'updateRequirement'],
      ['src/runtime/rogue.tsx', 'export const saveSchedule = () => null;', 'saveSchedule'],
      ['src/runtime/rogue.mts', 'export function recordCanonicalGrant() {}', 'recordCanonicalGrant'],
      ['src/runtime/rogue.cts', 'export function publishRuntimeRelease() {}', 'publishRuntimeRelease'],
      ['src/runtime/rogue.ts', 'class Rogue { updateRequirement() {} }', 'updateRequirement'],
      ['src/runtime/rogue.ts', 'const rogue = { saveSchedule() {} };', 'saveSchedule'],
      ['src/runtime/rogue.ts', 'class Rogue { updateSchedule = () => null; }', 'updateSchedule'],
    ]) {
      const result = ownerGraphFixture([{ path, source }]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`second mutation owner ${symbol}`);
    }
    expect(
      ownerGraphFixture([
        {
          path: 'src/runtime/consumer.ts',
          source: "import { updateSchedule } from '../../packages/kernel/scheduler/infrastructure/schedule-store';",
        },
      ]).status,
    ).toBe(0);
  });

  test('denies direct Requirement namespace writes but allows other namespace writes', () => {
    const invalid = ownerGraphFixture([
      {
        path: 'src/runtime/rogue.ts',
        source:
          "const NAMESPACE = 'requirement'; writeControlPlaneRecordWithinTransaction(db, { namespace: NAMESPACE, key: 'x' });",
      },
    ]);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain('direct requirement persistence writer');
    expect(
      ownerGraphFixture([
        {
          path: 'src/runtime/audit.ts',
          source: "writeControlPlaneRecordWithinTransaction(db, { namespace: 'audit' });",
        },
      ]).status,
    ).toBe(0);
  });

  test('rejects aliased Requirement writers with computed namespace and record aliases', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/runtime/rogue-requirement-writer.ts',
        source: [
          "import { writeControlPlaneRecordWithinTransaction as persist } from './writer';",
          "const baseNamespace = 'requirement';",
          'const namespace = baseNamespace;',
          "const record = { ['namespace']: namespace };",
          'function persistRequirement() { return persist(db, record); }',
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('direct requirement persistence writer');
  });

  test('rejects destructured writer aliases that receive a builder-produced Requirement record', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/runtime/rogue-requirement-wrapper.ts',
        source: [
          'const { writeControlPlaneRecord: persist } = writer;',
          'function buildRequirementRecord() { return { namespace: "requirement" }; }',
          'function persistRequirement() { return persist(db, buildRequirementRecord()); }',
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('direct requirement persistence writer');
  });

  test('rejects Requirement writes through chained local writer aliases', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/runtime/chained-writer-alias.ts',
        source: [
          "import { writeControlPlaneRecord as baseWriter } from './writer';",
          'const persist = baseWriter;',
          'const persistAgain = persist;',
          "persistAgain(db, { namespace: 'requirement' });",
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('direct requirement persistence writer');
  });

  test('allows imported writer aliases for non-Requirement namespaces', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/runtime/audit-writer.ts',
        source: [
          "import { writeControlPlaneRecord as persist } from './writer';",
          "persist(db, { namespace: 'audit' });",
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('direct requirement persistence writer');
  });

  test('does not confuse Requirement record locals across lexical scopes', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/runtime/audit-writer.ts',
        source: [
          'function persistAudit() {',
          "  const namespace = 'audit';",
          '  const record = { namespace };',
          '  writeControlPlaneRecord(db, record);',
          '}',
          'function buildRequirementOnly() {',
          "  const namespace = 'requirement';",
          '  const record = { namespace };',
          '  return record;',
          '}',
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('direct requirement persistence writer');
  });

  test('does not treat a shadowing non-writer parameter as an imported writer alias', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/runtime/alias-shadow.ts',
        source: [
          "import { writeControlPlaneRecord as persist } from './writer';",
          'function runAudit(persist) {',
          "  persist(db, { namespace: 'requirement' });",
          '}',
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('direct requirement persistence writer');
  });

  test('resolves Requirement records through object aliases, spreads and builder returns', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/runtime/rogue-requirement-builder.ts',
        source: [
          "const baseRecord = { namespace: 'requirement' };",
          'const record = { ...baseRecord };',
          'function buildRequirementRecord() {',
          "  const namespace = 'requirement';",
          '  const localRecord = { namespace };',
          '  return localRecord;',
          '}',
          'writeControlPlaneRecord(db, record);',
          'writeControlPlaneRecord(db, buildRequirementRecord());',
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('direct requirement persistence writer');
  });

  test('does not inherit outer Requirement values through shadowing parameters', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/runtime/shadowed-requirement.ts',
        source: [
          "const namespace = 'requirement';",
          'const record = { namespace };',
          'function persistAudit(namespace, record, buildRequirementRecord) {',
          '  writeControlPlaneRecord(db, { namespace });',
          '  writeControlPlaneRecord(db, record);',
          '  writeControlPlaneRecord(db, buildRequirementRecord());',
          '}',
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('direct requirement persistence writer');
  });

  test('resolves TSX JSX and MTS/CTS runtime-suffix dependencies', () => {
    const result = ownerGraphFixture([
      {
        path: 'src/graph/view.tsx',
        source:
          "import { a } from './a.mjs'; import { b } from './b.cjs'; import { C } from './c'; export const View = () => <C>{a + b}</C>;",
      },
      { path: 'src/graph/a.mts', source: 'export const a = 1;' },
      { path: 'src/graph/b.cts', source: 'export const b = 2;' },
      { path: 'src/graph/c.tsx', source: 'export const C = () => <div />;' },
    ]);
    expect(result.status).toBe(0);
    for (const suffix of ['a.mts', 'b.cts', 'c.tsx']) {
      expect(result.stdout).toContain(`src/graph/view.tsx -> src/graph/${suffix}`);
    }
  });

  test('rejects TSX kernel-domain import of src runtime through MJS-to-MTS edge', () => {
    const result = ownerGraphFixture([
      {
        path: 'packages/kernel/sample/domain/rogue.tsx',
        source: "import { x } from '../../../../src/runtime/sample/a.mjs'; export const A = () => <div>{x}</div>;",
      },
      { path: 'src/runtime/sample/a.mts', source: 'export const x = 1;' },
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Kernel domain/application must depend only on Kernel/protocol ports');
    expect(result.stderr).toContain('rogue.tsx -> src/runtime/sample/a.mts');
  });

  test('rejects a new human-readable string branch in an authority-critical shape', () => {
    const violation = `src/runtime/control-plane/fake.ts::message.includes('network')`;
    const result = runFixture(
      [
        {
          path: 'src/runtime/control-plane/fake.ts',
          source: `if (message.includes('network')) retry();`,
        },
      ],
      [],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('introduced forbidden entry');
    expect(result.stderr).toContain(violation);
  });

  test('allows an explicitly frozen debt entry but forces the ledger to shrink after retirement', () => {
    const debt = `src/runtime/execution/fake.ts::reason.startsWith('legacy:')`;
    const accepted = runFixture(
      [
        {
          path: 'src/runtime/execution/fake.ts',
          source: `if (reason.startsWith('legacy:')) reconcile();`,
        },
      ],
      [debt],
    );
    expect(accepted.status).toBe(0);

    const retired = runFixture([], [debt]);
    expect(retired.status).toBe(1);
    expect(retired.stderr).toContain('allowlist contains retired entry');
    expect(retired.stderr).toContain(debt);
  });

  test('does not confuse typed code decisions with human-readable string heuristics', () => {
    const result = runFixture(
      [
        {
          path: 'src/runtime/control-plane/fake.ts',
          source: `if (failure.code === 'ETIMEDOUT') retry();`,
        },
      ],
      [],
    );

    expect(result.status).toBe(0);
  });

  test('rejects Browser/Desktop durable interaction authority outside Computer target authority', () => {
    const result = runInteractionAuthorityFixture([
      {
        path: 'src/runtime/plugins/fake-browser-owner.ts',
        source: `export interface BrowserSurfacePersistence { save(): void }`,
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Browser/Desktop durable interaction authority must live only in Computer target authority',
    );
    expect(result.stderr).toContain('BrowserSurfacePersistence');
  });

  test('rejects Workflow Supervisor imports of concrete Browser transports', () => {
    const result = runSupervisorComputerBoundaryFixture([
      {
        path: 'supervisor/fake-consumer.ts',
        source: `import { listMacOsBrowserTabs } from '../src/runtime/plugins/browser-macos-bridge';\nexport function run() { return listMacOsBrowserTabs; }`,
      },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Workflow Supervisor semantic code must depend on Computer target ports');
    expect(result.stderr).toContain('browser-macos-bridge');
  });

  test('allows Workflow Supervisor to depend on the typed Computer target port', () => {
    const result = runSupervisorComputerBoundaryFixture([
      {
        path: 'supervisor/fake-consumer.ts',
        source: `import type { ComputerChatgptConversationTargetPort } from '../packages/plugin-runtime/computer';\nexport type Port = ComputerChatgptConversationTargetPort;`,
      },
    ]);

    expect(result.status).toBe(0);
  });

  test('catches regex tests against check ids so naming cannot silently become lifecycle authority again', () => {
    const violation = `src/runtime/execution/fake.ts::/(?:release|deploy)/i.test(checkId)`;
    const result = runFixture(
      [
        {
          path: 'src/runtime/execution/fake.ts',
          source: `if (/(?:release|deploy)/i.test(checkId)) requireDurable();`,
        },
      ],
      [],
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(violation);
  });
});

describe('Shared AST import graph contract', () => {
  test('rejects Kernel domain require() edges to legacy Runtime through the shared import graph', () => {
    const result = ownerGraphFixture([
      {
        path: 'packages/kernel/sample/domain/rogue.ts',
        source: "const legacy = require('../../../../src/runtime/sample/a');",
      },
      { path: 'src/runtime/sample/a.ts', source: 'export const value = 1;' },
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Kernel domain/application must depend only on Kernel/protocol ports');
    expect(result.stderr).toContain('rogue.ts -> src/runtime/sample/a.ts');
  });
});
