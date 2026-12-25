import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { buildRecoveryGatewayHealthUrl } from '../../src/runtime/standalone-recovery/recovery-shared';

describe('standalone recovery gateway health and installer URL boundaries', () => {
  test('builds canonical health URLs for IPv4, localhost, and bracketed/bare IPv6 hosts', () => {
    expect(buildRecoveryGatewayHealthUrl('127.0.0.1', 8787)).toBe('http://127.0.0.1:8787/health');
    expect(buildRecoveryGatewayHealthUrl('localhost', 8787)).toBe('http://localhost:8787/health');
    expect(buildRecoveryGatewayHealthUrl('::1', 8787)).toBe('http://[::1]:8787/health');
    expect(buildRecoveryGatewayHealthUrl('[::1]', 8787)).toBe('http://[::1]:8787/health');
    expect(buildRecoveryGatewayHealthUrl(' 127.0.0.1 ', 43123)).toBe('http://127.0.0.1:43123/health');
  });

  test('rejects userinfo, path/query/fragment injection, whitespace, and malformed dot hostnames', () => {
    for (const badHost of [
      '',
      '   ',
      'evil.com@127.0.0.1',
      'user:pass@127.0.0.1',
      '127.0.0.1/evil',
      '127.0.0.1?foo=bar',
      '127.0.0.1#frag',
      '127.0.0.1 evil',
      '.localhost',
      'localhost.',
      'foo..bar',
      'not a host',
    ]) {
      expect(() => buildRecoveryGatewayHealthUrl(badHost, 8787)).toThrow('RECOVERY_GATEWAY_HEALTH_HOST_INVALID');
    }
  });

  test('rejects out-of-range or non-integer gateway ports', () => {
    for (const badPort of [0, -1, 65_536, 8787.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildRecoveryGatewayHealthUrl('127.0.0.1', badPort)).toThrow('RECOVERY_GATEWAY_HEALTH_PORT_INVALID');
    }
  });

  test('install-standalone-recovery rejects unsafe endpoint options before mutating state', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-install-url-boundary-'));
    try {
      const cases = [
        { flag: '--public-mcp-url', value: 'https://user:pass@forge.example.com/mcp', error: 'PUBLIC_MCP_URL_INVALID' },
        { flag: '--public-mcp-url', value: 'https://forge..example.com/mcp', error: 'PUBLIC_MCP_URL_INVALID' },
        { flag: '--public-mcp-url', value: 'https://.forge.example.com/mcp', error: 'PUBLIC_MCP_URL_INVALID' },
        { flag: '--recovery-public-url', value: 'https://forge.example.com./health', error: 'RECOVERY_PUBLIC_URL_INVALID' },
        { flag: '--recovery-public-url', value: 'javascript:alert(1)', error: 'RECOVERY_PUBLIC_URL_INVALID' },
      ];
      for (const testCase of cases) {
        const result = spawnSync(
          process.execPath,
          ['run', 'scripts/install-standalone-recovery.ts', '--controller-home', controllerHome, '--stage-only', testCase.flag, testCase.value],
          { encoding: 'utf8' },
        );
        expect(result.status).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain(testCase.error);
      }
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });
});
