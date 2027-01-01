import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  assertNoRetiredSafePatchValidationFlags,
  DEFAULT_SAFE_PATCH_LEASE_WAIT_MS,
  hasRetiredSafePatchValidationFlags,
  MAX_SAFE_PATCH_LEASE_WAIT_MS,
  resolveSafePatchLeaseWaitMs,
} from '../../src/runtime/repositories/safe-patch-contract';
import { applyConsoleSafePatch } from '../../src/cli/local-bridge/facade-api';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { getCoreCapabilityExecutionSchema } from '../../src/runtime/control-plane/facade/capability-registry';
import { executeFast } from '../../src/runtime/execution/thin-harness/fast-executor';
import { loadTestManifest, selectTests } from '../../scripts/testing/test-governance';
import { loadSqliteRuntime, SqliteRuntimeUnavailableError } from '../../src/runtime/shared/sqlite-runtime';
import { resolve } from 'path';

function initTempRepo(): { workspace: string; controllerHome: string; repoRoot: string; cleanup: () => void } {
  const workspace = mkdtempSync(join(tmpdir(), 'forge-754-direct-edit-'));
  const controllerHome = join(workspace, 'controller-home');
  const repoRoot = join(workspace, 'repo');
  mkdirSync(controllerHome, { recursive: true });
  mkdirSync(repoRoot, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot, stdio: 'pipe' });
  writeFileSync(join(repoRoot, 'a.txt'), 'alpha\n');
  writeFileSync(join(repoRoot, 'b.txt'), 'beta\n');
  execFileSync('git', ['add', 'a.txt', 'b.txt'], { cwd: repoRoot, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'pipe' });
  return {
    workspace,
    controllerHome,
    repoRoot,
    cleanup: () => rmSync(workspace, { recursive: true, force: true }),
  };
}

describe('Forge #754 A28/A20/A19/A18 direct_edit upstream parity, schema, test-governance, and sqlite diagnostics', () => {
  test('resolveSafePatchLeaseWaitMs bounds values and defaults cleanly', () => {
    expect(resolveSafePatchLeaseWaitMs(undefined)).toBe(DEFAULT_SAFE_PATCH_LEASE_WAIT_MS);
    expect(resolveSafePatchLeaseWaitMs(-10)).toBe(DEFAULT_SAFE_PATCH_LEASE_WAIT_MS);
    expect(resolveSafePatchLeaseWaitMs(Number.NaN)).toBe(DEFAULT_SAFE_PATCH_LEASE_WAIT_MS);
    expect(resolveSafePatchLeaseWaitMs(0)).toBe(0);
    expect(resolveSafePatchLeaseWaitMs(12_345.9)).toBe(12_345);
    expect(resolveSafePatchLeaseWaitMs(999_999)).toBe(MAX_SAFE_PATCH_LEASE_WAIT_MS);
  });

  test('retired safe-patch validation flags are detected across snake_case and camelCase', () => {
    expect(hasRetiredSafePatchValidationFlags(undefined)).toBe(false);
    expect(hasRetiredSafePatchValidationFlags({ operations: [] })).toBe(false);
    for (const payload of [
      { validation_only: true },
      { validationOnly: true },
      { check_ids: ['unit'] },
      { checkIds: ['unit'] },
      { validation_request_id: 'req-1' },
      { validationRequestId: 'req-1' },
      { continue_on_error: true },
      { continueOnError: true },
    ]) {
      expect(hasRetiredSafePatchValidationFlags(payload)).toBe(true);
      expect(() => assertNoRetiredSafePatchValidationFlags(payload)).toThrow('SAFE_PATCH_LEGACY_SESSION_RETIRED');
    }
  });

  test('repository.direct_edit.apply schema requires operations (A20 parity)', () => {
    const schema = getCoreCapabilityExecutionSchema('repository.direct_edit') as {
      actions?: { apply?: { argumentsSchema?: { required?: string[] } } };
    };
    expect(schema.actions?.apply?.argumentsSchema?.required).toEqual(['operations']);
  });

  test('applyConsoleSafePatch rejects retired flags and reports partial apply with reviewEvidence (A28)', () => {
    const fx = initTempRepo();
    try {
      const repository = registerRepository({ path: fx.repoRoot, controllerHome: fx.controllerHome });
      expect(() =>
        applyConsoleSafePatch(
          { repository, controllerHome: fx.controllerHome },
          { operations: [{ type: 'replace', path: 'a.txt', old_text: 'alpha', new_text: 'ALPHA' }], checkIds: ['x'] } as never,
        ),
      ).toThrow('SAFE_PATCH_LEGACY_SESSION_RETIRED');

      const partial = applyConsoleSafePatch(
        { repository, controllerHome: fx.controllerHome },
        {
          operations: [
            { type: 'replace', path: 'a.txt', old_text: 'alpha', new_text: 'ALPHA' },
            { type: 'replace', path: 'b.txt', old_text: 'NON_EXISTENT', new_text: 'BETA' },
          ],
          leaseWaitMs: 5_000,
        },
      );
      expect(partial.status).toBe('partial');
      expect(partial.partial).toBe(true);
      expect(partial.changedFiles).toEqual(['a.txt']);
      expect(String(partial.summary)).toContain('局部修改已应用');
      expect(partial.reviewEvidence).toBeDefined();
      expect(readFileSync(join(fx.repoRoot, 'a.txt'), 'utf8')).toBe('ALPHA\n');
      expect(readFileSync(join(fx.repoRoot, 'b.txt'), 'utf8')).toBe('beta\n');
    } finally {
      fx.cleanup();
    }
  });

  test('thin-harness fast-executor surfaces partial status and repositoryChanged parity (A28)', async () => {
    const fx = initTempRepo();
    try {
      const repository = registerRepository({ path: fx.repoRoot, controllerHome: fx.controllerHome });
      const run = await executeFast(
        {
          controllerHome: fx.controllerHome,
          repository,
          principalId: 'test-principal',
        },
        {
          operation: 'repository_safe_patch_apply',
          input: {
            operations: [
              { type: 'replace', path: 'a.txt', old_text: 'alpha', new_text: 'ALPHA2' },
              { type: 'replace', path: 'b.txt', old_text: 'MISSING', new_text: 'BETA2' },
            ],
            refresh_fingerprints: true,
          },
          requestId: 'fast-partial-754',
        },
      );
      expect(run.ok).toBe(false);
      expect(run.repositoryChanged).toBe(true);
      const payload = run.result as Record<string, unknown>;
      expect(payload.status).toBe('partial');
      expect(payload.partial).toBe(true);
      expect(payload.changedPaths).toEqual(['a.txt']);
      expect((payload.error as Record<string, unknown>)?.partial).toBe(true);
      expect(readFileSync(join(fx.repoRoot, 'a.txt'), 'utf8')).toBe('ALPHA2\n');
    } finally {
      fx.cleanup();
    }
  });

  test('test-governance selectTests fails closed on unregistered explicit test paths (A19)', () => {
    const manifest = loadTestManifest(resolve(import.meta.dir, '../..'));
    expect(() => selectTests(manifest, 'affected', [], ['tests/runtime/nonexistent-typo-754.test.ts'])).toThrow(
      'UNKNOWN_EXPLICIT_TEST_PATHS',
    );
    const valid = selectTests(manifest, 'affected', [], ['tests/unit/test-governance.test.ts']);
    expect(valid.files).toEqual(['tests/unit/test-governance.test.ts']);
  });

  test('loadSqliteRuntime reports Bun >= 1.0 or Node.js >= 22.5.0 with current runtime on failure (A18)', () => {
    let caught: unknown;
    try {
      loadSqliteRuntime({
        versions: {},
        requireModule: () => {
          throw new Error('Cannot find module node:sqlite');
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SqliteRuntimeUnavailableError);
    expect((caught as Error).message).toContain('Node.js >= 22.5.0');
    expect((caught as Error).message).toContain('current: Node.js');
  });
});
