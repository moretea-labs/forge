import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  startLightweightInternalProcess,
  startLightweightRepositoryCommand,
  waitForLightweightProcess,
} from '../../src/runtime/execution/process-runtime/lightweight-managed';
import { processScopeRoot } from '../../src/runtime/execution/process-runtime/process-scope';
import { ProcessRequestConflictError } from '../../src/runtime/execution/process-runtime/types';
import type { RepositoryCommandScopeTarget } from '../../src/runtime/repositories/command-scope';

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function createRepoFixture(prefix: string): {
  controllerHome: string;
  repoRoot: string;
  repository: RepositoryCommandScopeTarget;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  const controllerHome = join(root, 'controller-home');
  const repoRoot = join(root, 'repo');
  mkdirSync(controllerHome, { recursive: true });
  mkdirSync(repoRoot, { recursive: true });
  return {
    controllerHome,
    repoRoot,
    repository: {
      repoId: 'repo_a09_dedup_test',
      canonicalRoot: repoRoot,
      activeCheckoutId: 'checkout_primary',
      enabled: true,
    },
  };
}

describe('process-runtime A09 lightweight deduplication (#754)', () => {
  test('reuseActiveEquivalent deduplicates identical active command and isolates across controllerHome, principalId, and checkoutId', async () => {
    const fxA = createRepoFixture('forge-a09-home-a-');
    const fxB = createRepoFixture('forge-a09-home-b-');

    const command = ['node', '-e', 'setTimeout(() => console.log("ok"), 350)'];
    const first = await startLightweightRepositoryCommand({
      controllerHome: fxA.controllerHome,
      repository: fxA.repository,
      execution: { command },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      principalId: 'principal-alpha',
      reuseActiveEquivalent: true,
    });
    expect(first.handle.deduplicated).toBeUndefined();

    // Exact match (same controllerHome, repoId, checkoutId, principalId, command) -> reused & deduplicated
    const sameCaller = await startLightweightRepositoryCommand({
      controllerHome: fxA.controllerHome,
      repository: fxA.repository,
      execution: { command },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      principalId: 'principal-alpha',
      reuseActiveEquivalent: true,
    });
    expect(sameCaller.handle.processId).toBe(first.handle.processId);
    expect(sameCaller.handle.deduplicated).toBe(true);

    // Different principalId -> must NOT reuse Principal A's active command
    const otherPrincipal = await startLightweightRepositoryCommand({
      controllerHome: fxA.controllerHome,
      repository: fxA.repository,
      execution: { command },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      principalId: 'principal-beta',
      reuseActiveEquivalent: true,
    });
    expect(otherPrincipal.handle.processId).not.toBe(first.handle.processId);
    expect(otherPrincipal.handle.deduplicated).toBeUndefined();

    // Different checkoutId on same repo -> must NOT reuse checkout_primary's active command
    const otherCheckout = await startLightweightRepositoryCommand({
      controllerHome: fxA.controllerHome,
      repository: { ...fxA.repository, activeCheckoutId: 'checkout_secondary' },
      execution: { command },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      principalId: 'principal-alpha',
      reuseActiveEquivalent: true,
    });
    expect(otherCheckout.handle.processId).not.toBe(first.handle.processId);

    // Different controllerHome with same repoId & command -> must NOT leak across controllerHomes
    const otherHome = await startLightweightRepositoryCommand({
      controllerHome: fxB.controllerHome,
      repository: { ...fxA.repository },
      execution: { command },
      interactiveWaitMs: 0,
      timeoutMs: 10_000,
      principalId: 'principal-alpha',
      reuseActiveEquivalent: true,
    });
    expect(otherHome.handle.processId).not.toBe(first.handle.processId);

    await Promise.all([
      waitForLightweightProcess(fxA.controllerHome, fxA.repository.repoId!, first.handle.processId),
      waitForLightweightProcess(fxA.controllerHome, fxA.repository.repoId!, otherPrincipal.handle.processId),
      waitForLightweightProcess(fxA.controllerHome, fxA.repository.repoId!, otherCheckout.handle.processId),
      waitForLightweightProcess(fxB.controllerHome, fxA.repository.repoId!, otherHome.handle.processId),
    ]);
  });

  test('commandId replay returns deduplicated=true on exact match and fails closed on principalId or checkoutId conflict', async () => {
    const fx = createRepoFixture('forge-a09-cmdid-');
    const command = ['node', '-e', 'console.log("done")'];

    const first = await startLightweightRepositoryCommand({
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      execution: { command },
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
      commandId: 'req-a09-stable-1',
      principalId: 'principal-alpha',
    });
    expect(first.handle.completed).toBe(true);
    expect(first.handle.deduplicated).toBeUndefined();

    const replay = await startLightweightRepositoryCommand({
      controllerHome: fx.controllerHome,
      repository: fx.repository,
      execution: { command },
      interactiveWaitMs: 5_000,
      timeoutMs: 10_000,
      commandId: 'req-a09-stable-1',
      principalId: 'principal-alpha',
    });
    expect(replay.handle.processId).toBe(first.handle.processId);
    expect(replay.handle.deduplicated).toBe(true);

    await expect(
      startLightweightRepositoryCommand({
        controllerHome: fx.controllerHome,
        repository: fx.repository,
        execution: { command },
        interactiveWaitMs: 5_000,
        timeoutMs: 10_000,
        commandId: 'req-a09-stable-1',
        principalId: 'principal-beta',
      }),
    ).rejects.toThrow(ProcessRequestConflictError);

    await expect(
      startLightweightRepositoryCommand({
        controllerHome: fx.controllerHome,
        repository: { ...fx.repository, activeCheckoutId: 'checkout_secondary' },
        execution: { command },
        interactiveWaitMs: 5_000,
        timeoutMs: 10_000,
        commandId: 'req-a09-stable-1',
        principalId: 'principal-alpha',
      }),
    ).rejects.toThrow(ProcessRequestConflictError);
  });

  test('persisted duplicate receipts for the same commandId fail closed with ProcessRequestConflictError', async () => {
    const fx = createRepoFixture('forge-a09-persisted-dup-');
    const scopeKey = fx.repository.repoId!;
    const commandId = 'req-a09-dup-persisted';
    const requestFingerprint = JSON.stringify({
      scopeKey,
      repoId: scopeKey,
      executable: 'node',
      args: ['-e', 'console.log("hi")'],
      cwd: fx.repoRoot,
      timeoutMs: 5_000,
    });
    const terminalRoot = join(processScopeRoot(fx.controllerHome, scopeKey), 'process-runtime', 'lightweight-terminal');
    mkdirSync(terminalRoot, { recursive: true });
    for (const processId of ['lightweight:dup-1', 'lightweight:dup-2']) {
      writeFileSync(
        join(terminalRoot, `${processId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`),
        JSON.stringify({
          schemaVersion: 1,
          scopeKey,
          repoId: scopeKey,
          processId,
          commandId,
          requestFingerprint,
          finishedAt: new Date().toISOString(),
          handle: {
            processId,
            commandId,
            status: 'succeeded',
            contractStatus: 'succeeded',
            route: 'direct',
            startedAt: new Date().toISOString(),
            interactiveWaitMs: 50,
            timeoutMs: 5_000,
            completed: true,
            ok: true,
            exitCode: 0,
            stdoutTail: 'hi\n',
            stderrTail: '',
            durableSideEffects: {
              executionJobCount: 0,
              localJobCount: 0,
              workerSpawnCount: 0,
              projectionUpdateCount: 0,
            },
          },
        }),
      );
    }

    await expect(
      startLightweightInternalProcess({
        controllerHome: fx.controllerHome,
        repoId: scopeKey,
        executable: 'node',
        args: ['-e', 'console.log("hi")'],
        cwd: fx.repoRoot,
        timeoutMs: 5_000,
        interactiveWaitMs: 50,
        commandId,
      }),
    ).rejects.toThrow(ProcessRequestConflictError);
  });
});
