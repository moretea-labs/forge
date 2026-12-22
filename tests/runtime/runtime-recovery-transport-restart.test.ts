import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
  beginFastRequest,
  completeFastRequest,
  hashRequestInput,
} from '../../src/runtime/execution/thin-harness/request-ledger';
import { forgeRuntimeServicePaths } from '../../src/runtime/root/service';
import {
  createRecoveryConfig,
  restartPrimaryRuntime,
  restartRecoveryGateway,
  type VerifyResult,
} from '../../src/runtime/standalone-recovery/core';
import { RECOVERY_DAEMON_LABEL } from '../../src/runtime/standalone-recovery/service-labels';

const roots: string[] = [];
const originalHome = process.env.HOME;

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeVerify(ok: boolean, reasonCodes: string[] = []): VerifyResult {
  return {
    ok,
    at: '2026-12-22T08:00:00.000Z',
    runtime: { ok, running: ok, ready: ok, stale: false, reasonCodes },
    releases: { coherent: ok },
    probes: {
      runtime_status: { ok, detail: ok ? 'live' : 'down' },
      active_gateway: { ok, detail: ok ? 'HTTP 200' : 'down' },
    },
  };
}

function setupHome() {
  const root = mkdtempSync(join(tmpdir(), 'forge-runtime-recovery-restart-'));
  roots.push(root);
  process.env.HOME = root;
  const home = join(root, 'controller');
  const servicePaths = forgeRuntimeServicePaths(home);
  const recoveryPlist = join(home, 'recovery', 'launchd', `${RECOVERY_DAEMON_LABEL}.plist`);
  const runtimeTokenFile = join(home, 'runtime', 'service', 'runtime-token.json');
  mkdirSync(dirname(servicePaths.installedPlistPath), { recursive: true });
  mkdirSync(dirname(servicePaths.configPath), { recursive: true });
  mkdirSync(dirname(recoveryPlist), { recursive: true });
  writeFileSync(runtimeTokenFile, '{"token":"test-token-placeholder"}\n');
  writeFileSync(
    servicePaths.configPath,
    JSON.stringify({
      schemaVersion: 1,
      controllerHome: home,
      host: '127.0.0.1',
      port: 49999,
      authTokenFile: runtimeTokenFile,
    }),
  );
  writeFileSync(servicePaths.installedPlistPath, '<plist/>');
  writeFileSync(recoveryPlist, '<plist/>');
  const config = createRecoveryConfig(home, {
    gateway: { host: '127.0.0.1', port: 48787, bearerTokenFile: join(home, 'gateway-token.json') },
    primaryRuntimeService: {
      platform: 'launchd',
      postRestartVerifyTimeoutMs: 5_000,
    },
  });
  return { root, home, config, servicePaths, recoveryPlist };
}

describe('Runtime and Recovery transport restart reconciliation', () => {
  test('restartPrimaryRuntime refuses stale authority without disturbing an in-flight durable ledger entry', async () => {
    const { home, config } = setupHome();
    const requestId = 'req-stale-auth-1';
    const inputHash = hashRequestInput({ op: 'apply', path: 'src/index.ts' });
    const acquired = beginFastRequest({
      controllerHome: home,
      repoId: 'repo-reconcile',
      checkoutId: 'checkout-main',
      requestId,
      inputHash,
      operation: 'edit',
      owner: 'owner-1',
    });
    expect(acquired.kind).toBe('acquired');

    let commandCount = 0;
    const result = await restartPrimaryRuntime(config, {
      requestId: 'restart-stale-auth',
      platform: 'darwin',
      currentUid: async () => 501,
      expectedAuthorityRevision: 99,
      expectedActiveReleaseId: 'rel-expected',
      verifyLocal: async () => makeVerify(false, ['transport_down']),
      runCommand: async () => {
        commandCount += 1;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });

    expect(result.ok).toBe(false);
    expect(result.attempted).toBe(false);
    expect(result.noOp).toBe(true);
    expect(result.detail).toContain('RECOVERY_RUNTIME_RESTART_STALE_AUTHORITY');
    expect(commandCount).toBe(0);

    const retry = beginFastRequest({
      controllerHome: home,
      repoId: 'repo-reconcile',
      checkoutId: 'checkout-main',
      requestId,
      inputHash,
      operation: 'edit',
      owner: 'owner-2',
    });
    expect(retry.kind).toBe('in_progress');
    expect(retry.entry.entryId).toBe(acquired.entry.entryId);
  });

  test('reconciles the same durable execution identity across primary Runtime transport restart', async () => {
    const { home, config } = setupHome();
    const requestId = 'req-runtime-restart-1';
    const inputHash = hashRequestInput({ op: 'commit', path: 'README.md' });
    const acquired = beginFastRequest({
      controllerHome: home,
      repoId: 'repo-reconcile',
      checkoutId: 'checkout-main',
      requestId,
      inputHash,
      operation: 'commit',
      owner: 'writer-1',
    });
    expect(acquired.kind).toBe('acquired');

    let bootedOut = false;
    let restarted = false;
    let tick = 0;
    const result = await restartPrimaryRuntime(config, {
      requestId: 'restart-runtime-1',
      platform: 'darwin',
      currentUid: async () => 501,
      runtimeRunning: () => restarted,
      verifyLocal: async () => (restarted ? makeVerify(true) : makeVerify(false, ['transport_reset'])),
      now: () => (tick += 500),
      sleep: async () => undefined,
      runCommand: async (name, args) => {
        if (name === 'launchctl' && args[0] === 'bootout') {
          bootedOut = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (name === 'launchctl' && args[0] === 'print') {
          if (restarted) return { ok: true, status: 0, stdout: 'state = running\npid = 70001\n', stderr: '' };
          if (bootedOut) return { ok: false, status: 113, stdout: '', stderr: 'Could not find service' };
          return { ok: true, status: 0, stdout: 'state = not running\nlast exit code = 0\n', stderr: '' };
        }
        if (name === 'launchctl' && (args[0] === 'kickstart' || args[0] === 'bootstrap')) {
          restarted = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });

    expect(result.ok).toBe(true);
    expect(result.attempted).toBe(true);
    expect(restarted).toBe(true);

    const done = completeFastRequest(home, acquired.entry, {
      status: 'succeeded',
      resultSummary: 'committed:runtime-restarted',
    });
    expect(done.ok).toBe(true);

    const replayed = beginFastRequest({
      controllerHome: home,
      repoId: 'repo-reconcile',
      checkoutId: 'checkout-main',
      requestId,
      inputHash,
      operation: 'commit',
      owner: 'writer-reconnect',
    });
    expect(replayed.kind).toBe('replay');
    expect(replayed.entry.entryId).toBe(acquired.entry.entryId);
    expect(replayed.entry.resultSummary).toBe('committed:runtime-restarted');
  });

  test('restartRecoveryGateway restarts on transport drop and avoids duplicate restart if already recovered', async () => {
    const { config } = setupHome();

    let probeCount = 0;
    let started = false;
    const recoveredEarly = await restartRecoveryGateway(config, {
      platform: 'darwin',
      currentUid: async () => 501,
      probeGateway: async () => {
        probeCount += 1;
        return probeCount === 1 ? { ok: false, detail: 'ECONNRESET' } : { ok: true, detail: 'healthy' };
      },
      runCommand: async () => {
        started = true;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });
    expect(recoveredEarly.ok).toBe(true);
    expect(recoveredEarly.attempted).toBe(false);
    expect(recoveredEarly.noOp).toBe(true);
    expect(started).toBe(false);

    let gatewayHealthy = false;
    let tick = 0;
    const restarted = await restartRecoveryGateway(config, {
      platform: 'darwin',
      currentUid: async () => 501,
      probeGateway: async () =>
        gatewayHealthy ? { ok: true, detail: 'healthy' } : { ok: false, detail: 'ECONNREFUSED' },
      now: () => (tick += 500),
      sleep: async () => undefined,
      runCommand: async (name, args) => {
        if (name === 'launchctl' && args[0] === 'print') {
          return gatewayHealthy
            ? { ok: true, status: 0, stdout: 'state = running\npid = 70002\n', stderr: '' }
            : { ok: true, status: 0, stdout: 'state = not running\nlast exit code = 0\n', stderr: '' };
        }
        if (name === 'launchctl' && (args[0] === 'kickstart' || args[0] === 'bootstrap')) {
          gatewayHealthy = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });
    expect(restarted.ok).toBe(true);
    expect(restarted.attempted).toBe(true);
    expect(gatewayHealthy).toBe(true);
  });
});
