import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertValidExternalMcpHttpUrl,
  validateExternalMcpServerConfig,
  type ExternalMcpServerConfig,
} from '../../packages/protocols/client/external-mcp-contract';
import { listExternalMcpTools } from '../../src/runtime/extensions/external-mcp-client';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function makeConfig(url: string): ExternalMcpServerConfig {
  return {
    schemaVersion: 1,
    id: 'boundary-check',
    title: 'Boundary Check',
    enabled: true,
    transport: 'http',
    url,
    requireHumanConfirmationForMutations: true,
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
}

describe('external MCP HTTP URL host/userinfo/scheme boundary', () => {
  test('accepts valid HTTPS and loopback HTTP endpoints', () => {
    expect(assertValidExternalMcpHttpUrl('https://mcp.vercel.com').origin).toBe('https://mcp.vercel.com');
    expect(assertValidExternalMcpHttpUrl('https://mcp.vercel.com/v1/mcp').pathname).toBe('/v1/mcp');
    expect(assertValidExternalMcpHttpUrl('http://127.0.0.1:8080/mcp').port).toBe('8080');
    expect(assertValidExternalMcpHttpUrl('http://localhost:3000').hostname).toBe('localhost');
    expect(assertValidExternalMcpHttpUrl('http://[::1]:8787/mcp').hostname).toBe('[::1]');
  });

  test('rejects embedded credentials and empty userinfo markers', () => {
    for (const url of [
      ['https://', 'user:pass@', 'mcp.vercel.com'].join(''),
      ['https://', 'token@', 'mcp.vercel.com'].join(''),
      ['https://', '@', 'mcp.vercel.com'].join(''),
      ['https://', ':@', 'mcp.vercel.com'].join(''),
      ['http://', '@', '127.0.0.1:8080/mcp'].join(''),
    ]) {
      expect(() => assertValidExternalMcpHttpUrl(url)).toThrow('EXTERNAL_MCP_URL_CREDENTIALS_FORBIDDEN');
      expect(() => validateExternalMcpServerConfig(makeConfig(url))).toThrow('EXTERNAL_MCP_URL_CREDENTIALS_FORBIDDEN');
    }
  });

  test('rejects malformed dot hostnames, backslash authority confusion, and internal whitespace', () => {
    for (const url of [
      'https://.mcp.vercel.com',
      'https://mcp..vercel.com',
      'https://mcp.vercel.com.',
      'http://localhost.:8080/mcp',
      'https://mcp.vercel.com\\@evil.example',
      'http://127.0.0.1\\@evil.example',
      'https://mcp.vercel.com/\tmcp',
      'https://mcp.ver cel.com',
      'https://mcp.vercel.com\n/mcp',
    ]) {
      expect(() => assertValidExternalMcpHttpUrl(url)).toThrow('EXTERNAL_MCP_INVALID_URL');
      expect(() => validateExternalMcpServerConfig(makeConfig(url))).toThrow('EXTERNAL_MCP_INVALID_URL');
    }
  });

  test('rejects non-loopback HTTP and non-HTTP schemes', () => {
    for (const url of [
      'http://mcp.vercel.com',
      'http://192.168.1.10:8080/mcp',
      'ftp://127.0.0.1:8080/mcp',
      'ws://127.0.0.1:8080/mcp',
      'file:///etc/passwd',
    ]) {
      expect(() => assertValidExternalMcpHttpUrl(url)).toThrow('EXTERNAL_MCP_INSECURE_URL');
      expect(() => validateExternalMcpServerConfig(makeConfig(url))).toThrow('EXTERNAL_MCP_INSECURE_URL');
    }
  });

  test('enforces URL boundary at client connect time even for tampered registry files', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-ext-mcp-boundary-'));
    roots.push(controllerHome);
    const extDir = join(controllerHome, 'extensions');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      join(extDir, 'mcp-servers.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          servers: [
            makeConfig(['https://', '@', 'mcp.vercel.com'].join('')),
            { ...makeConfig('http://evil.example/mcp'), id: 'insecure-runtime' },
            { ...makeConfig('https://mcp..vercel.com/mcp'), id: 'double-dot-runtime' },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    await expect(listExternalMcpTools('boundary-check', controllerHome)).rejects.toThrow(
      'EXTERNAL_MCP_URL_CREDENTIALS_FORBIDDEN',
    );
    await expect(listExternalMcpTools('insecure-runtime', controllerHome)).rejects.toThrow(
      'EXTERNAL_MCP_INSECURE_URL',
    );
    await expect(listExternalMcpTools('double-dot-runtime', controllerHome)).rejects.toThrow(
      'EXTERNAL_MCP_INVALID_URL',
    );
  });
});
