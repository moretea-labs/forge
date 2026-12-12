import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  createRecoveryConfig,
  repairPublicTunnel,
  restartRecoveryGateway,
  type VerifyResult,
} from '../../src/runtime/standalone-recovery/core';
import { acquireRecoveryOperationLock } from '../../src/runtime/standalone-recovery/operation-lock';
import {
  observeOpenAiTunnelLocalHealthFallback,
  observeOpenAiTunnelRuntime,
} from '../../src/runtime/standalone-recovery/probe-observation';
import { isExternalTunnelFailure } from '../../src/runtime/standalone-recovery/tunnel-gateway-repair';

const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

function tunnelFixture() {
  const home = mkdtempSync(join(tmpdir(), 'forge-tunnel-observation-'));
  homes.push(home);
  const profileDir = join(home, 'profiles');
  mkdirSync(profileDir, { recursive: true });
  const healthUrlFile = join(home, 'health.url');
  const tunnelId = 'tunnel_abcdef0123456789abcdef0123456789';
  const endpoint = 'http://127.0.0.1:45613/mcp';
  writeFileSync(healthUrlFile, 'http://127.0.0.1:45613\n');
  writeFileSync(
    join(profileDir, 'forge-current.yaml'),
    JSON.stringify({
      control_plane: { tunnel_id: tunnelId },
      health: { url_file: healthUrlFile },
      mcp: { server_urls: [{ url: endpoint }] },
    }),
  );
  return {
    configured: {
      platform: 'openai-secure-tunnel' as const,
      alias: 'forge-current',
      tunnelId,
      mcpServerUrl: endpoint,
      profile: 'forge-current',
      profileDir,
    },
    healthUrlFile,
  };
}

function healthPayload(pollAtSeconds: number) {
  return JSON.stringify({
    healthz: { ok: true, status: 200 },
    readyz: { ok: true, status: 200 },
    control_plane_poll: { ok: true, value: pollAtSeconds },
    result: 'ok',
  });
}

test('Recovery accepts a fresh tunnel-client control-plane poll when runtimes status lookup times out', async () => {
  const { configured, healthUrlFile } = tunnelFixture();
  const calls: string[][] = [];
  const result = await observeOpenAiTunnelRuntime(configured, async (_name, args) => {
    calls.push(args);
    if (args[0] === 'runtimes') return { ok: false, status: null, stdout: '', stderr: 'status lookup timed out' };
    if (args[0] === 'health')
      return {
        ok: true,
        status: 0,
        stdout: healthPayload(Math.floor(Date.now() / 1_000)),
        stderr: '',
      };
    throw new Error('UNEXPECTED_TUNNEL_COMMAND');
  });
  expect(result).toMatchObject({
    ok: true,
    running: true,
    healthy: true,
    ready: true,
    tunnelMatches: true,
    endpointMatches: true,
    controlPlaneState: 'ready',
    observedTunnelId: configured.tunnelId,
  });
  expect(calls).toEqual([
    ['runtimes', 'status', 'forge-current', '--json'],
    ['health', '--json', '--url-file', healthUrlFile, '--require-control-plane-poll'],
  ]);
});

test('Recovery does not treat an old successful control-plane poll as healthy transport', async () => {
  const { configured } = tunnelFixture();
  const now = Date.now();
  const result = await observeOpenAiTunnelLocalHealthFallback(configured, {
    now: () => now,
    runCommand: async () => ({
      ok: true,
      status: 0,
      stdout: healthPayload(Math.floor(now / 1_000) - 240),
      stderr: '',
    }),
  });
  expect(result).toMatchObject({
    ok: false,
    running: true,
    healthy: true,
    ready: true,
    tunnelMatches: true,
    endpointMatches: true,
    controlPlaneState: 'degraded',
  });
  expect(result?.controlPlaneDetail).toContain('stale');
});

function verifyResult(overrides: Partial<VerifyResult> = {}): VerifyResult {
  return {
    ok: true,
    at: '2026-12-12T00:00:00.000Z',
    runtime: { ok: true, running: true, ready: true, stale: false, reasonCodes: [] },
    releases: { coherent: true },
    probes: {
      recovery_gateway: { ok: true, detail: 'healthy' },
      recovery_external_http: { ok: false, detail: '502 bad gateway' },
    },
    ...overrides,
  };
}

test('isExternalTunnelFailure distinguishes local gateway health from external tunnel failure', () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-tunnel-attr-'));
  homes.push(home);
  const config = createRecoveryConfig(home, {
    recoveryPublicUrl: 'https://recovery.example.com/mcp',
    recoveryTunnelService: { platform: 'launchd', label: 'com.example.recovery.tunnel' },
  });
  expect(
    isExternalTunnelFailure(
      config,
      verifyResult(),
      verifyResult({ ok: true, probes: { recovery_gateway: { ok: true, detail: 'ok' } } }),
    ),
  ).toBe(true);
  expect(
    isExternalTunnelFailure(
      config,
      verifyResult(),
      verifyResult({ ok: true, probes: { recovery_gateway: { ok: false, detail: 'down' } } }),
    ),
  ).toBe(false);
});

test('repairPublicTunnel fails closed as no-op when another writer holds the recovery lock', async () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-tunnel-lock-'));
  homes.push(home);
  const plistPath = join(home, 'com.example.recovery.tunnel.plist');
  writeFileSync(plistPath, '<plist/>');
  const config = createRecoveryConfig(home, {
    recoveryPublicUrl: 'https://recovery.example.com/mcp',
    recoveryTunnelService: { platform: 'launchd', label: 'com.example.recovery.tunnel', plistPath },
  });
  const lock = acquireRecoveryOperationLock({
    controllerHome: home,
    action: 'activate_runtime_release',
    requestId: 'writer-1',
  });
  expect(lock.acquired).toBe(true);
  try {
    const result = await repairPublicTunnel(config, {
      platform: 'darwin',
      currentUid: async () => 501,
      verify: async () => verifyResult(),
      verifyLocal: async () => verifyResult({ ok: true, probes: { recovery_gateway: { ok: true, detail: 'ok' } } }),
    });
    expect(result).toMatchObject({
      ok: false,
      attempted: false,
      noOp: true,
    });
    expect(result.detail).toContain('Recovery mutation already in progress');
  } finally {
    if (lock.acquired) lock.handle.close();
  }
});

test('restartRecoveryGateway returns timeout failure when daemon stays unhealthy and respects healthy no-op', async () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-gateway-restart-'));
  homes.push(home);
  const config = createRecoveryConfig(home, {
    gateway: { host: '127.0.0.1', port: 8787, bearerTokenFile: join(home, 'recovery-token') },
  });
  const healthy = await restartRecoveryGateway(config, {
    platform: 'darwin',
    probeGateway: async () => ({ ok: true, detail: 'ok' }),
  });
  expect(healthy).toMatchObject({ ok: true, attempted: false, noOp: true });

  const plistDir = join(home, 'recovery', 'launchd');
  mkdirSync(plistDir, { recursive: true });
  writeFileSync(join(plistDir, 'com.forge.recovery.plist'), '<plist/>');
  let clock = 1_000;
  const timedOut = await restartRecoveryGateway(config, {
    platform: 'darwin',
    currentUid: async () => 501,
    probeGateway: async () => ({ ok: false, detail: 'connection refused' }),
    runCommand: async () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    now: () => clock,
    sleep: async () => {
      clock += 25_000;
    },
  });
  expect(timedOut).toMatchObject({
    ok: false,
    attempted: true,
    detail: 'Recovery daemon restarted but did not pass local health verification before timeout',
  });
});
