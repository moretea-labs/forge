import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { executionIdentityForRepository } from '../../src/runtime/control-plane/execution/execution-identity';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { acquireExecutionLeases, listActiveLeases } from '../../src/runtime/resources/leases/store';
import { clearRuntimeWriteClaimForTests } from '../../src/runtime/root/write-fence';
import {
  __resetLiveMonitorsForTests,
  claimProcessRequest,
  getProcessRecord,
  listActiveProcessIds,
  processLogDir,
  recoverManagedProcesses,
  spawnManagedProcess,
} from '../../src/runtime/execution/process-runtime';
import { runPersistedCheckViaProcessRuntime } from '../../src/runtime/execution/process-runtime/persisted-check';
import { createProcessRecord, getProcessRequestBinding } from '../../src/runtime/execution/process-runtime/store';

const tempDirs: string[] = [];

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), 'forge-a03-crash-window-'));
  tempDirs.push(root);
  const controllerHome = join(root, 'controller-home');
  const repoRoot = join(root, 'repo');
  mkdirSync(controllerHome, { recursive: true });
  mkdirSync(repoRoot, { recursive: true });
  spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  spawnSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: repoRoot });
  spawnSync('git', ['config', 'user.name', 'Forge Test'], { cwd: repoRoot });
  writeFileSync(join(repoRoot, 'README.md'), '# test\n');
  spawnSync('git', ['add', '.'], { cwd: repoRoot });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: repoRoot });
  const repository = registerRepository({ path: repoRoot, controllerHome, displayName: 'a03-test-repo' });
  return { root, controllerHome, repoRoot, repository };
}

afterEach(() => {
  __resetLiveMonitorsForTests();
  clearRuntimeWriteClaimForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('A03 process request claim/record/spawn crash-window recovery', () => {
  test('persisted-check fails closed with PROCESS_REQUEST_INCOMPLETE (not CONFLICT) when claim exists without record', async () => {
    const fx = createFixture();
    const requestId = 'req-check-crash-before-record';
    claimProcessRequest({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      requestId,
      commandFingerprint: 'fp-check-crash',
      processId: 'proc_missing_check_record',
    });

    await expect(
      runPersistedCheckViaProcessRuntime({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        repoRoot: fx.repoRoot,
        checkId: 'check:type',
        requestId,
        requestSemanticFingerprint: 'sem-fp-1',
        executionIdentity: executionIdentityForRepository(fx.repository),
      }),
    ).rejects.toThrow('PROCESS_REQUEST_INCOMPLETE');

    expect(getProcessRecord(fx.controllerHome, fx.repository.repoId, 'proc_missing_check_record')).toBeUndefined();
  });

  test('recoverManagedProcesses surfaces orphaned pre-record bindings without deleting them or allowing blind replay', async () => {
    const fx = createFixture();
    const requestId = 'req-cmd-crash-before-record';
    const command = { kind: 'argv' as const, executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot };
    claimProcessRequest({
      controllerHome: fx.controllerHome,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      requestId,
      commandFingerprint: 'fp-orphan-cmd',
      processId: 'proc_orphan_binding_only',
    });

    const recovery = recoverManagedProcesses(fx.controllerHome, fx.repository.repoId);
    expect(recovery.orphanedRequestBindings).toContain(requestId);
    // Binding remains authoritative (fail-closed) so retry cannot blindly replay.
    expect(
      getProcessRequestBinding(fx.controllerHome, fx.repository.repoId, fx.repository.activeCheckoutId, requestId),
    ).toBeDefined();

    await expect(
      spawnManagedProcess({
        controllerHome: fx.controllerHome,
        repoId: fx.repository.repoId,
        checkoutId: fx.repository.activeCheckoutId,
        executionIdentity: executionIdentityForRepository(fx.repository),
        command,
        origin: { surface: 'command', requestId },
      }),
    ).rejects.toThrow('PROCESS_REQUEST_ID_CONFLICT');
  });

  test('recoverManagedProcesses reconciles pre-spawn starting record (no descriptor/receipt/PID) to failed in orphaned[] and releases leases', () => {
    const fx = createFixture();
    const processId = 'proc_restart_prespawn_with_lease';
    const startedAt = new Date().toISOString();
    const resourceKey = `workspace:${fx.repository.activeCheckoutId}`;
    const acquired = acquireExecutionLeases(
      fx.controllerHome,
      fx.repository.repoId,
      `process:${processId}`,
      [{ resourceKey, mode: 'exclusive', repoId: fx.repository.repoId, checkoutId: fx.repository.activeCheckoutId }],
      { ttlMs: 60_000, visibility: 'ephemeral', notifyScheduler: false, invalidateProjection: false, emitRuntimeEvent: false },
    );
    expect(acquired.acquired).toBe(true);
    const leaseRefs = acquired.leases.map((lease) => ({
      leaseId: lease.leaseId,
      resourceKey: lease.resourceKey,
      fencingToken: lease.fencingToken,
      expiresAt: lease.expiresAt,
      repoId: lease.repoId,
      checkoutId: lease.checkoutId,
    }));

    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'starting',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [{ resourceKey, mode: 'exclusive' }],
      leaseRefs,
      interactiveWaitMs: 800,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt,
      updatedAt: startedAt,
      terminalFenceToken: 1,
      exitReceiptPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.exit.json`),
      commandDescriptorPath: join(processLogDir(fx.controllerHome, fx.repository.repoId), `${processId}.command.json`),
    });

    const recovery = recoverManagedProcesses(fx.controllerHome, fx.repository.repoId);
    expect(recovery.orphaned).toContain(processId);
    expect(recovery.completedUnknown).not.toContain(processId);
    expect(recovery.leasesReleased).toContain(processId);

    const reconciled = getProcessRecord(fx.controllerHome, fx.repository.repoId, processId);
    expect(reconciled).toMatchObject({ status: 'failed', exitCode: 1, terminalWritten: true, leasesReleased: true });
    expect(reconciled?.error?.message).toContain('PROCESS_PRESPAWN_ABANDONED');
    expect(listActiveProcessIds(fx.controllerHome, fx.repository.repoId)).not.toContain(processId);
    expect(listActiveLeases(fx.controllerHome, fx.repository.repoId)).toHaveLength(0);
  });

  test('recoverManagedProcesses keeps post-descriptor starting record as completed_unknown when spawn may have occurred', () => {
    const fx = createFixture();
    const processId = 'proc_restart_post_descriptor';
    const startedAt = new Date().toISOString();
    const logDir = processLogDir(fx.controllerHome, fx.repository.repoId);
    mkdirSync(logDir, { recursive: true });
    const descriptorPath = join(logDir, `${processId}.command.json`);
    writeFileSync(descriptorPath, JSON.stringify({ schemaVersion: 1, processId }));

    createProcessRecord({
      schemaVersion: 1,
      processId,
      repoId: fx.repository.repoId,
      checkoutId: fx.repository.activeCheckoutId,
      controllerHome: fx.controllerHome,
      status: 'starting',
      route: 'managed',
      command: { kind: 'argv', executable: 'node', args: ['-e', 'process.exit(0)'], cwd: fx.repoRoot },
      resourceClaims: [],
      interactiveWaitMs: 800,
      timeoutMs: 30_000,
      maxOutputBytes: 1_024,
      startedAt,
      updatedAt: startedAt,
      terminalFenceToken: 1,
      exitReceiptPath: join(logDir, `${processId}.exit.json`),
      commandDescriptorPath: descriptorPath,
    });

    const recovery = recoverManagedProcesses(fx.controllerHome, fx.repository.repoId);
    expect(recovery.completedUnknown).toContain(processId);
    expect(recovery.orphaned).not.toContain(processId);

    const reconciled = getProcessRecord(fx.controllerHome, fx.repository.repoId, processId);
    expect(reconciled).toMatchObject({ status: 'completed_unknown', terminalWritten: true });
  });
});
