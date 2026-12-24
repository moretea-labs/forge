import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { normalizeBrowserCdpEndpoint } from '../../adapters/mcp/chatgpt-browser/bridge-cdp';
import { chatgptBridgeTargetMatchesPage } from '../../adapters/mcp/chatgpt-browser/bridge-provider';
import { normalizeWslWindowsBridgeTargetUrl } from '../../adapters/mcp/chatgpt-browser/wsl-windows-bridge';
import { isLoopbackMcpEndpoint } from '../../adapters/mcp/setup-profile';
import {
  assertFirstPartyPluginRepositoryTrusted,
  loadPackagedPluginTrustPolicy,
} from '../../src/runtime/plugins/catalog-trust';
import { classifyRepositoryCommand } from '../../src/core/repository-command/classification';
import { openAiSecureTunnelConnectArgs } from '../../src/runtime/standalone-recovery/openai-secure-tunnel';
import { observeOpenAiTunnelLocalHealthFallback } from '../../src/runtime/standalone-recovery/probe-observation';

describe('external URL host boundary hardening', () => {
  describe('chatgptBridgeTargetMatchesPage', () => {
    it('matches canonical https ChatGPT conversation URLs', () => {
      expect(
        chatgptBridgeTargetMatchesPage(
          'https://chatgpt.com/c/abc-123',
          'https://www.chatgpt.com/c/abc-123',
        ),
      ).toBe(true);
      expect(
        chatgptBridgeTargetMatchesPage(
          'https://chat.openai.com/c/abc-123',
          'https://chatgpt.com/c/abc-123',
        ),
      ).toBe(true);
    });

    it('rejects non-https, userinfo, non-default port, and trailing-dot lookalikes', () => {
      expect(
        chatgptBridgeTargetMatchesPage(
          'https://chatgpt.com/c/abc-123',
          'http://chatgpt.com/c/abc-123',
        ),
      ).toBe(false);
      expect(
        chatgptBridgeTargetMatchesPage(
          'https://chatgpt.com/c/abc-123',
          'https://user:pass@chatgpt.com/c/abc-123',
        ),
      ).toBe(false);
      expect(
        chatgptBridgeTargetMatchesPage(
          'https://chatgpt.com/c/abc-123',
          'https://chatgpt.com:8443/c/abc-123',
        ),
      ).toBe(false);
      expect(
        chatgptBridgeTargetMatchesPage(
          'https://chatgpt.com/c/abc-123',
          'https://chatgpt.com./c/abc-123',
        ),
      ).toBe(false);
      expect(
        chatgptBridgeTargetMatchesPage(
          'http://chatgpt.com/c/abc-123',
          'https://chatgpt.com/c/abc-123',
        ),
      ).toBe(false);
    });
  });

  describe('isLoopbackMcpEndpoint', () => {
    it('accepts canonical IPv4, localhost, and bracketed IPv6 loopback /mcp endpoints', () => {
      expect(isLoopbackMcpEndpoint('http://127.0.0.1:43123/mcp')).toBe(true);
      expect(isLoopbackMcpEndpoint('http://localhost:43123/mcp')).toBe(true);
      expect(isLoopbackMcpEndpoint('http://[::1]:43123/mcp')).toBe(true);
    });

    it('rejects userinfo, non-http, query/hash, wrong path, and non-loopback hosts', () => {
      expect(isLoopbackMcpEndpoint('http://user:pass@127.0.0.1:43123/mcp')).toBe(false);
      expect(isLoopbackMcpEndpoint('http://token@[::1]:43123/mcp')).toBe(false);
      expect(isLoopbackMcpEndpoint('https://127.0.0.1:43123/mcp')).toBe(false);
      expect(isLoopbackMcpEndpoint('http://127.0.0.1:43123/mcp?debug=1')).toBe(false);
      expect(isLoopbackMcpEndpoint('http://127.0.0.1:43123/mcp#frag')).toBe(false);
      expect(isLoopbackMcpEndpoint('http://127.0.0.1:43123/api')).toBe(false);
      expect(isLoopbackMcpEndpoint('http://example.com:43123/mcp')).toBe(false);
    });
  });

  describe('normalizeBrowserCdpEndpoint', () => {
    it('accepts canonical http loopback CDP endpoints', () => {
      expect(normalizeBrowserCdpEndpoint('http://127.0.0.1:9222/')).toBe('http://127.0.0.1:9222');
      expect(normalizeBrowserCdpEndpoint('http://localhost:9222')).toBe('http://localhost:9222');
      expect(normalizeBrowserCdpEndpoint('http://[::1]:9222/')).toBe('http://[::1]:9222');
    });

    it('rejects malformed URLs, userinfo, non-http schemes, and non-loopback hosts', () => {
      expect(() => normalizeBrowserCdpEndpoint('not-a-url')).toThrow(/CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/);
      expect(() => normalizeBrowserCdpEndpoint('https://127.0.0.1:9222')).toThrow(/CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/);
      expect(() => normalizeBrowserCdpEndpoint('http://user:pass@127.0.0.1:9222')).toThrow(/CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/);
      expect(() => normalizeBrowserCdpEndpoint('http://user@[::1]:9222')).toThrow(/CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/);
      expect(() => normalizeBrowserCdpEndpoint('http://localhost.:9222')).toThrow(/CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/);
      expect(() => normalizeBrowserCdpEndpoint('http://example.com:9222')).toThrow(/CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/);
    });
  });

  describe('normalizeWslWindowsBridgeTargetUrl', () => {
    it('accepts canonical https ChatGPT URLs without userinfo or custom port', () => {
      expect(normalizeWslWindowsBridgeTargetUrl('https://chatgpt.com/c/abc-123').hostname).toBe('chatgpt.com');
      expect(normalizeWslWindowsBridgeTargetUrl('https://www.chatgpt.com/c/abc-123').hostname).toBe('www.chatgpt.com');
      expect(normalizeWslWindowsBridgeTargetUrl('https://chat.openai.com/c/abc-123').hostname).toBe('chat.openai.com');
    });

    it('rejects malformed URLs, http, userinfo, non-default port, and trailing-dot hosts', () => {
      expect(() => normalizeWslWindowsBridgeTargetUrl('not-a-url')).toThrow(/CHATGPT_BRIDGE_TARGET_INVALID/);
      expect(() => normalizeWslWindowsBridgeTargetUrl('http://chatgpt.com/c/abc-123')).toThrow(/CHATGPT_BRIDGE_TARGET_INVALID/);
      expect(() => normalizeWslWindowsBridgeTargetUrl('https://user:pass@chatgpt.com/c/abc-123')).toThrow(/CHATGPT_BRIDGE_TARGET_INVALID/);
      expect(() => normalizeWslWindowsBridgeTargetUrl('https://chatgpt.com:8443/c/abc-123')).toThrow(/CHATGPT_BRIDGE_TARGET_INVALID/);
      expect(() => normalizeWslWindowsBridgeTargetUrl('https://chatgpt.com./c/abc-123')).toThrow(/CHATGPT_BRIDGE_TARGET_INVALID/);
    });
  });

  describe('catalog-trust malformed hostname boundaries', () => {
    it('rejects leading-dot, trailing-dot, and double-dot hostnames in repository URLs and policy prefixes', () => {
      const root = mkdtempSync(join(tmpdir(), 'forge-catalog-trust-boundary-'));
      try {
        const validPolicy = join(root, 'valid.json');
        writeFileSync(
          validPolicy,
          JSON.stringify({ schemaVersion: 1, firstPartyRepositoryPrefixes: ['https://github.com/moretea-labs/'] }),
        );
        expect(() => assertFirstPartyPluginRepositoryTrusted('https://github.com./moretea-labs/plugin.git', validPolicy)).toThrow(/PLUGIN_TRUST_REPOSITORY_URL_INVALID/);
        expect(() => assertFirstPartyPluginRepositoryTrusted('https://.github.com/moretea-labs/plugin.git', validPolicy)).toThrow(/PLUGIN_TRUST_REPOSITORY_URL_INVALID/);
        expect(() => assertFirstPartyPluginRepositoryTrusted('https://github..com/moretea-labs/plugin.git', validPolicy)).toThrow(/PLUGIN_TRUST_REPOSITORY_URL_INVALID/);

        const badPolicy = join(root, 'bad.json');
        writeFileSync(
          badPolicy,
          JSON.stringify({ schemaVersion: 1, firstPartyRepositoryPrefixes: ['https://github.com./moretea-labs/'] }),
        );
        expect(() => loadPackagedPluginTrustPolicy(badPolicy)).toThrow(/PLUGIN_TRUST_POLICY_INVALID/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('openAiSecureTunnelConnectArgs', () => {
    const baseConfig = {
      alias: 'forge-current',
      tunnelId: 'tunnel_abcdef0123456789abcdef0123456789',
      runtimeApiKeyRef: 'env:OPENAI_TUNNEL_API_KEY',
    };

    it('accepts canonical IPv4, localhost, and bracketed IPv6 loopback URLs', () => {
      expect(() =>
        openAiSecureTunnelConnectArgs({ ...baseConfig, mcpServerUrl: 'http://127.0.0.1:43123/mcp' }),
      ).not.toThrow();
      expect(() =>
        openAiSecureTunnelConnectArgs({ ...baseConfig, mcpServerUrl: 'http://localhost:43123/mcp' }),
      ).not.toThrow();
      expect(() =>
        openAiSecureTunnelConnectArgs({ ...baseConfig, mcpServerUrl: 'http://[::1]:43123/mcp' }),
      ).not.toThrow();
    });

    it('rejects malformed URLs, https, userinfo, and trailing-dot lookalikes', () => {
      expect(() =>
        openAiSecureTunnelConnectArgs({ ...baseConfig, mcpServerUrl: 'not-a-url' }),
      ).toThrow(/OPENAI_TUNNEL_MCP_SERVER_LOOPBACK_REQUIRED/);
      expect(() =>
        openAiSecureTunnelConnectArgs({ ...baseConfig, mcpServerUrl: 'https://127.0.0.1:43123/mcp' }),
      ).toThrow(/OPENAI_TUNNEL_MCP_SERVER_LOOPBACK_REQUIRED/);
      expect(() =>
        openAiSecureTunnelConnectArgs({ ...baseConfig, mcpServerUrl: 'http://u:p@127.0.0.1:43123/mcp' }),
      ).toThrow(/OPENAI_TUNNEL_MCP_SERVER_LOOPBACK_REQUIRED/);
      expect(() =>
        openAiSecureTunnelConnectArgs({ ...baseConfig, mcpServerUrl: 'http://u:p@[::1]:43123/mcp' }),
      ).toThrow(/OPENAI_TUNNEL_MCP_SERVER_LOOPBACK_REQUIRED/);
      expect(() =>
        openAiSecureTunnelConnectArgs({ ...baseConfig, mcpServerUrl: 'http://localhost.:43123/mcp' }),
      ).toThrow(/OPENAI_TUNNEL_MCP_SERVER_LOOPBACK_REQUIRED/);
    });
  });

  describe('observeOpenAiTunnelLocalHealthFallback loopback URL boundary', () => {
    it('accepts bracketed IPv6 loopback health URL and rejects userinfo/trailing-dot hosts', async () => {
      const root = mkdtempSync(join(tmpdir(), 'forge-tunnel-health-boundary-'));
      try {
        const healthUrlFile = join(root, 'health.url');
        const tunnelId = 'tunnel_abcdef0123456789abcdef0123456789';
        const endpoint = 'http://127.0.0.1:45613/mcp';
        writeFileSync(
          join(root, 'forge-current.yaml'),
          JSON.stringify({
            control_plane: { tunnel_id: tunnelId },
            health: { url_file: healthUrlFile },
            mcp: { server_urls: [{ url: endpoint }] },
          }),
        );
        const configured = {
          platform: 'openai-secure-tunnel' as const,
          alias: 'forge-current',
          tunnelId,
          mcpServerUrl: endpoint,
          profile: 'forge-current',
          profileDir: root,
        };
        const now = Date.now();
        const runCommand = async () => ({
          ok: true,
          status: 0,
          stdout: JSON.stringify({
            healthz: { ok: true, status: 200 },
            readyz: { ok: true, status: 200 },
            control_plane_poll: { ok: true, value: Math.floor(now / 1_000) },
            result: 'ok',
          }),
          stderr: '',
        });

        writeFileSync(healthUrlFile, 'http://[::1]:45613\n');
        const okObs = await observeOpenAiTunnelLocalHealthFallback(configured, { now: () => now, runCommand });
        expect(okObs?.ok).toBe(true);

        writeFileSync(healthUrlFile, 'http://u:p@127.0.0.1:45613\n');
        expect(await observeOpenAiTunnelLocalHealthFallback(configured, { now: () => now, runCommand })).toBeUndefined();

        writeFileSync(healthUrlFile, 'http://localhost.:45613\n');
        expect(await observeOpenAiTunnelLocalHealthFallback(configured, { now: () => now, runCommand })).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('classifyRepositoryCommand loopback curl boundary', () => {
    it('allows bracketed IPv6 loopback and rejects userinfo or non-http schemes', () => {
      expect(classifyRepositoryCommand(['curl', '-fsS', 'http://[::1]:3000/health']).risk).toBe('readonly');
      expect(classifyRepositoryCommand(['curl', '-fsS', 'http://u:p@127.0.0.1:3000/health']).risk).not.toBe('readonly');
      expect(classifyRepositoryCommand(['curl', '-fsS', 'file://localhost/etc/passwd']).risk).not.toBe('readonly');
    });
  });
});
