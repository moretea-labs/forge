import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
  createRecoveryConfig,
  restartPrimaryConnector,
  type VerifyResult,
} from '../../src/runtime/standalone-recovery/core';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function healthyLocalVerify(): VerifyResult {
  return {
    ok: true,
    at: '2026-12-10T10:24:00.000Z',
    runtime: { ok: true, running: true, ready: true, stale: false, reasonCodes: [] },
    releases: { coherent: true },
    probes: {
      runtime_status: { ok: true, detail: 'live' },
      active_gateway: { ok: true, detail: 'HTTP 200' },
      mcp_initialize: { ok: true, detail: 'HTTP 200' },
    },
  };
}

function setupConnectorHome() {
  const root = mkdtempSync(join(tmpdir(), 'forge-752-connector-'));
  roots.push(root);
  const home = join(root, 'controller');
  const plistPath = join(root, 'LaunchAgents', 'com.moretea.forge.mcp-gateway.0eb21203824c.plist');
  mkdirSync(home, { recursive: true });
  mkdirSync(dirname(plistPath), { recursive: true });
  writeFileSync(plistPath, '<plist/>');
  const config = createRecoveryConfig(home, {
    primaryConnectorService: {
      platform: 'launchd',
      label: 'com.moretea.forge.mcp-gateway.0eb21203824c',
      plistPath,
      localMcpUrl: 'http://127.0.0.1:43121/mcp',
      postRestartVerifyTimeoutMs: 5_000,
    },
  });
  return { home, config, plistPath };
}

describe('Recovery connector restart timeout reconciliation (#752)', () => {
  test('reconciles kickstart timeout (status=null) when draining exits to not running and starts the exact service', async () => {
    const { config } = setupConnectorHome();
    const target = 'gui/501/com.moretea.forge.mcp-gateway.0eb21203824c';
    const commands: Array<{ args: string[]; timeoutMs?: number }> = [];
    let printPhase = 0;
    let restartedPlain = false;
    let tick = 0;

    const result = await restartPrimaryConnector(config, {
      forceHealthyRestart: true,
      requestId: 'req-752-timeout-drain',
      platform: 'darwin',
      currentUid: async () => 501,
      verifyLocal: async () => healthyLocalVerify(),
      repairConnectorBinding: async () => ({ ok: true, attempted: false, noOp: true, detail: 'ok' }),
      probeConnectorLocal: async () =>
        restartedPlain ? { ok: true, detail: 'healthy', status: 200 } : { ok: false, detail: 'draining' },
      probeConnectorOwnership: async () => ({ ok: true, detail: 'owned' }),
      reconnect: async () => ({ ok: true, detail: 'ok', verify: healthyLocalVerify() }),
      now: () => (tick += 500),
      sleep: async () => undefined,
      runCommand: async (name, args, timeoutMs) => {
        commands.push({ args, timeoutMs });
        if (name === 'launchctl' && args[0] === 'print') {
          printPhase += 1;
          if (printPhase === 1) {
            return { ok: true, status: 0, stdout: 'state = running\npid = 14147\n', stderr: '' };
          }
          if (printPhase === 2) {
            return { ok: true, status: 0, stdout: 'state = running\npid = 14147\n', stderr: '' };
          }
          if (!restartedPlain) {
            return { ok: true, status: 0, stdout: 'state = not running\nlast exit code = 0\n', stderr: '' };
          }
          return { ok: true, status: 0, stdout: 'state = running\npid = 60774\n', stderr: '' };
        }
        if (name === 'launchctl' && args[0] === 'kickstart' && args[1] === '-k') {
          expect(timeoutMs).toBeGreaterThanOrEqual(45_000);
          return { ok: false, status: null, stdout: '', stderr: '' };
        }
        if (name === 'launchctl' && args[0] === 'kickstart' && args[1] === target) {
          restartedPlain = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });

    expect(result.ok).toBe(true);
    expect(restartedPlain).toBe(true);
    expect(commands.some((c) => c.args[0] === 'kickstart' && c.args[1] === target)).toBe(true);
  });

  test('reconciles exit-37 (in progress) when draining finishes in not running instead of leaving Connector stopped', async () => {
    const { config } = setupConnectorHome();
    const target = 'gui/501/com.moretea.forge.mcp-gateway.0eb21203824c';
    let printPhase = 0;
    let restartedPlain = false;
    let tick = 0;

    const result = await restartPrimaryConnector(config, {
      forceHealthyRestart: true,
      requestId: 'req-752-exit-37',
      platform: 'darwin',
      currentUid: async () => 501,
      verifyLocal: async () => healthyLocalVerify(),
      repairConnectorBinding: async () => ({ ok: true, attempted: false, noOp: true, detail: 'ok' }),
      probeConnectorLocal: async () =>
        restartedPlain ? { ok: true, detail: 'healthy', status: 200 } : { ok: false, detail: 'draining' },
      probeConnectorOwnership: async () => ({ ok: true, detail: 'owned' }),
      reconnect: async () => ({ ok: true, detail: 'ok', verify: healthyLocalVerify() }),
      now: () => (tick += 500),
      sleep: async () => undefined,
      runCommand: async (name, args) => {
        if (name === 'launchctl' && args[0] === 'print') {
          printPhase += 1;
          if (printPhase === 1) {
            return { ok: true, status: 0, stdout: 'state = running\npid = 14147\n', stderr: '' };
          }
          if (!restartedPlain) {
            return { ok: true, status: 0, stdout: 'state = not running\nlast exit code = 0\n', stderr: '' };
          }
          return { ok: true, status: 0, stdout: 'state = running\npid = 60775\n', stderr: '' };
        }
        if (name === 'launchctl' && args[0] === 'kickstart' && args[1] === '-k') {
          return { ok: false, status: 37, stdout: '', stderr: '' };
        }
        if (name === 'launchctl' && args[0] === 'kickstart' && args[1] === target) {
          restartedPlain = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });

    expect(result.ok).toBe(true);
    expect(restartedPlain).toBe(true);
  });

  test('reports reconciled timeout state instead of raw null when old pid remains stuck draining', async () => {
    const { config } = setupConnectorHome();
    let tick = 0;

    const result = await restartPrimaryConnector(config, {
      forceHealthyRestart: true,
      requestId: 'req-752-stuck-drain',
      platform: 'darwin',
      currentUid: async () => 501,
      verifyLocal: async () => healthyLocalVerify(),
      repairConnectorBinding: async () => ({ ok: true, attempted: false, noOp: true, detail: 'ok' }),
      probeConnectorLocal: async () => ({ ok: false, detail: 'down' }),
      probeConnectorOwnership: async () => ({ ok: false, detail: 'down' }),
      reconnect: async () => ({ ok: false, detail: 'down', verify: healthyLocalVerify() }),
      now: () => (tick += 5_000),
      sleep: async () => undefined,
      runCommand: async (name, args) => {
        if (name === 'launchctl' && args[0] === 'print') {
          return { ok: true, status: 0, stdout: 'state = running\npid = 14147\n', stderr: '' };
        }
        if (name === 'launchctl' && args[0] === 'kickstart' && args[1] === '-k') {
          return { ok: false, status: null, stdout: '', stderr: '' };
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });

    expect(result.ok).toBe(false);
    expect(result.detail).toContain('timed out after 45000ms');
    expect(result.detail).not.toContain('failed: null');
  });
});
