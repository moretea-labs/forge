import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callCoreCapabilityAdapter } from '../../adapters/mcp/runtime-gateway/core-capability-adapter';
import {
  getCoreCapabilityExecutionSchema,
  listCapabilityDescriptors,
} from '../../src/runtime/control-plane/facade/capability-registry';
import { ensureForgeInstanceIdentity } from '../../packages/kernel/identity/api/index';
import { registerRepository } from '../../src/runtime/repositories/registry';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string) {
  const value = mkdtempSync(join(tmpdir(), prefix));
  roots.push(value);
  return value;
}

function initGitRepo() {
  const repoDir = tempDir('forge-source-policy-repo-');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Forge Test'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# test\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function ctx(controllerHome: string) {
  return {
    controllerHome,
    sessionId: 'test',
    principalId: 'test',
    controllerInstanceId: 'test',
    repositories: [],
  } as never;
}

function content(result: Awaited<ReturnType<typeof callCoreCapabilityAdapter>>) {
  const item = result?.content?.[0];
  if (item?.type !== 'text') throw new Error('SOURCE_POLICY_CAPABILITY_TEXT_RESULT_REQUIRED');
  return JSON.parse(item.text);
}

describe('repository.source_policy core capability', () => {
  test('is discoverable through capability_execute without widening top-level MCP tools', () => {
    const descriptor = listCapabilityDescriptors().find((item) => item.capabilityId === 'repository.source_policy');
    expect(descriptor).toMatchObject({
      domain: 'repository',
      group: 'repository-core',
      exposedVia: 'capability_execute',
    });
    expect(getCoreCapabilityExecutionSchema('repository.source_policy')).toMatchObject({
      executeWith: 'capability_execute',
      actions: {
        get: { readOnly: true },
        set: { readOnly: false },
      },
    });
  });

  test('round-trips sourcePolicy get and set through capability_execute against a real repository', async () => {
    const controllerHome = tempDir('forge-source-policy-home-');
    ensureForgeInstanceIdentity({ controllerHome });
    const repoPath = initGitRepo();
    const registered = registerRepository({ path: repoPath, controllerHome });

    const setAdaptive = content(
      await callCoreCapabilityAdapter(ctx(controllerHome), 'capability_execute', {
        capability_id: 'repository.source_policy',
        action: 'set',
        repo_id: registered.repoId,
        checkout_id: registered.activeCheckoutId,
        request_id: 'source-policy-set-adaptive',
        arguments: {
          checkout_id: registered.activeCheckoutId,
          checkout_policy: 'adaptive',
        },
      }),
    );
    expect(setAdaptive.sourcePolicy?.value?.checkoutPolicy?.mode).toBe('adaptive');
    const rev1 = setAdaptive.sourcePolicy.revision as number;
    expect(rev1).toBeGreaterThanOrEqual(1);

    const readBack = content(
      await callCoreCapabilityAdapter(ctx(controllerHome), 'capability_execute', {
        capability_id: 'repository.source_policy',
        action: 'get',
        repo_id: registered.repoId,
        request_id: 'source-policy-get-after-set',
        arguments: {},
      }),
    );
    expect(readBack.sourcePolicy).toMatchObject({
      mode: 'adaptive',
      persisted: true,
      revision: rev1,
    });

    const setIsolated = content(
      await callCoreCapabilityAdapter(ctx(controllerHome), 'capability_execute', {
        capability_id: 'repository.source_policy',
        action: 'set',
        repo_id: registered.repoId,
        checkout_id: registered.activeCheckoutId,
        request_id: 'source-policy-set-isolated',
        arguments: {
          checkout_id: registered.activeCheckoutId,
          checkout_policy: 'isolated',
        },
      }),
    );
    expect(setIsolated.sourcePolicy?.value?.checkoutPolicy?.mode).toBe('isolated');
    expect(setIsolated.sourcePolicy.revision).toBe(rev1 + 1);
  });

  test('rejects unsupported actions cleanly', async () => {
    const controllerHome = tempDir('forge-source-policy-err-');
    const rejected = await callCoreCapabilityAdapter(ctx(controllerHome), 'capability_execute', {
      capability_id: 'repository.source_policy',
      action: 'delete_all',
      request_id: 'source-policy-invalid-action',
      arguments: {},
    });
    expect(rejected?.isError).toBe(true);
    expect(content(rejected).error.code).toBe('CORE_CAPABILITY_ACTION_UNSUPPORTED');
  });
});
