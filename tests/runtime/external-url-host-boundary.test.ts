import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { normalizeBrowserCdpEndpoint } from '../../adapters/mcp/chatgpt-browser/bridge-cdp';
import { chatgptBridgeTargetMatchesPage } from '../../adapters/mcp/chatgpt-browser/bridge-provider';
import { normalizeWslWindowsBridgeTargetUrl } from '../../adapters/mcp/chatgpt-browser/wsl-windows-bridge';
import { isLoopbackMcpEndpoint } from '../../adapters/mcp/setup-profile';
import { canonicalRuntimeEndpoint } from '../../adapters/mcp/server';
import { isAllowedDispatchOrigin } from '../../adapters/mcp/transports/dispatch-http';
import {
  assertFirstPartyPluginRepositoryTrusted,
  loadPackagedPluginTrustPolicy,
} from '../../src/runtime/plugins/catalog-trust';
import { classifyRepositoryCommand } from '../../src/core/repository-command/classification';
import { openAiSecureTunnelConnectArgs } from '../../src/runtime/standalone-recovery/openai-secure-tunnel';
import { observeOpenAiTunnelLocalHealthFallback } from '../../src/runtime/standalone-recovery/probe-observation';
import { parsedRequestHost } from '../../src/cli/local-bridge/server';
import { primaryConnectorHealthEndpoint } from '../../src/runtime/standalone-recovery/core';
import { probePrimaryConnectorOwnership } from '../../src/runtime/standalone-recovery/primary-connector-recovery';
import {
  createRecoveryHttpTransport,
  validateExternalRecoveryHttpsUrl,
  validateLocalRecoveryHttpUrl,
} from '../../src/runtime/standalone-recovery/http-transport';
import { assertHttpUrl } from '../../src/runtime/plugins/browser-handoff-host';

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

  describe('isAllowedDispatchOrigin loopback and extension boundary', () => {
    it('accepts omitted origin, loopback http/https including [::1], and clean chrome-extension origins', () => {
      expect(isAllowedDispatchOrigin(undefined)).toBe(true);
      expect(isAllowedDispatchOrigin('http://127.0.0.1:8765')).toBe(true);
      expect(isAllowedDispatchOrigin('https://localhost:8765')).toBe(true);
      expect(isAllowedDispatchOrigin('http://[::1]:8765')).toBe(true);
      expect(isAllowedDispatchOrigin('chrome-extension://abcdefghijklmnopabcdefghijklmnop')).toBe(true);
    });

    it('rejects malformed URLs, userinfo, trailing-dot lookalikes, path/query/hash, and invalid extension origins', () => {
      expect(isAllowedDispatchOrigin('not-a-url')).toBe(false);
      expect(isAllowedDispatchOrigin('http://user:pass@127.0.0.1:8765')).toBe(false);
      expect(isAllowedDispatchOrigin('http://user@[::1]:8765')).toBe(false);
      expect(isAllowedDispatchOrigin('http://localhost.:8765')).toBe(false);
      expect(isAllowedDispatchOrigin('http://127.0.0.1:99999')).toBe(false);
      expect(isAllowedDispatchOrigin('http://example.com:8765')).toBe(false);
      expect(isAllowedDispatchOrigin('chrome-extension://')).toBe(false);
      expect(isAllowedDispatchOrigin('chrome-extension://user@abcdefghijklmnop')).toBe(false);
      expect(isAllowedDispatchOrigin('chrome-extension://abcdefghijklmnop/evil')).toBe(false);
      expect(isAllowedDispatchOrigin('chrome-extension://abcdefghijklmnop?x=1')).toBe(false);
      expect(isAllowedDispatchOrigin('chrome-extension://abcdefghijklmnop#frag')).toBe(false);
    });
  });

  describe('canonicalRuntimeEndpoint loopback URL boundary', () => {
    it('accepts http and https canonical loopback endpoints', () => {
      expect(canonicalRuntimeEndpoint('http://127.0.0.1:8765/mcp').hostname).toBe('127.0.0.1');
      expect(canonicalRuntimeEndpoint('http://localhost:8765/mcp').hostname).toBe('localhost');
      expect(canonicalRuntimeEndpoint('https://[::1]:8765/mcp').hostname).toBe('[::1]');
    });

    it('rejects missing, malformed, non-http/https, userinfo, trailing-dot, and non-loopback endpoints', () => {
      expect(() => canonicalRuntimeEndpoint(undefined)).toThrow(/CANONICAL_RUNTIME_ENDPOINT_UNAVAILABLE/);
      expect(() => canonicalRuntimeEndpoint('not-a-url')).toThrow(/CANONICAL_RUNTIME_ENDPOINT_NOT_LOOPBACK/);
      expect(() => canonicalRuntimeEndpoint('file://localhost/etc/passwd')).toThrow(/CANONICAL_RUNTIME_ENDPOINT_NOT_LOOPBACK/);
      expect(() => canonicalRuntimeEndpoint('http://user:pass@127.0.0.1:8765/mcp')).toThrow(/CANONICAL_RUNTIME_ENDPOINT_NOT_LOOPBACK/);
      expect(() => canonicalRuntimeEndpoint('http://user@[::1]:8765/mcp')).toThrow(/CANONICAL_RUNTIME_ENDPOINT_NOT_LOOPBACK/);
      expect(() => canonicalRuntimeEndpoint('http://localhost.:8765/mcp')).toThrow(/CANONICAL_RUNTIME_ENDPOINT_NOT_LOOPBACK/);
      expect(() => canonicalRuntimeEndpoint('https://example.com:8765/mcp')).toThrow(/CANONICAL_RUNTIME_ENDPOINT_NOT_LOOPBACK/);
    });
  });

  describe('parsedRequestHost boundary', () => {
    it('accepts clean loopback host headers and rejects userinfo, path, query, hash, and whitespace', () => {
      expect(parsedRequestHost('127.0.0.1:4100')?.hostname).toBe('127.0.0.1');
      expect(parsedRequestHost('localhost:4100')?.hostname).toBe('localhost');
      expect(parsedRequestHost('[::1]:4100')?.hostname).toBe('[::1]');

      expect(parsedRequestHost('evil.com@127.0.0.1:4100')).toBeUndefined();
      expect(parsedRequestHost('127.0.0.1:4100/evil')).toBeUndefined();
      expect(parsedRequestHost('127.0.0.1:4100\\@evil.com')).toBeUndefined();
      expect(parsedRequestHost('127.0.0.1:4100?x=1')).toBeUndefined();
      expect(parsedRequestHost('127.0.0.1:4100#frag')).toBeUndefined();
      expect(parsedRequestHost('127.0.0.1:4100 evil')).toBeUndefined();
    });
  });

  describe('primaryConnectorHealthEndpoint boundary', () => {
    it('normalizes loopback http/https endpoints to /health and rejects unsafe/non-loopback URLs', () => {
      const mkConfig = (localMcpUrl: string) =>
        ({ primaryConnectorService: { localMcpUrl } }) as Parameters<typeof primaryConnectorHealthEndpoint>[0];

      expect(primaryConnectorHealthEndpoint(mkConfig('http://127.0.0.1:43123/mcp?a=1#h'))).toBe(
        'http://127.0.0.1:43123/health',
      );
      expect(primaryConnectorHealthEndpoint(mkConfig('https://localhost:43123/mcp'))).toBe(
        'https://localhost:43123/health',
      );
      expect(primaryConnectorHealthEndpoint(mkConfig('http://[::1]:43123/mcp'))).toBe(
        'http://[::1]:43123/health',
      );

      expect(primaryConnectorHealthEndpoint(mkConfig('ftp://127.0.0.1:43123/mcp'))).toBeUndefined();
      expect(primaryConnectorHealthEndpoint(mkConfig('http://user:pass@127.0.0.1:43123/mcp'))).toBeUndefined();
      expect(primaryConnectorHealthEndpoint(mkConfig('http://localhost.:43123/mcp'))).toBeUndefined();
      expect(primaryConnectorHealthEndpoint(mkConfig('http://example.com:43123/mcp'))).toBeUndefined();
    });
  });

  describe('probePrimaryConnectorOwnership boundary', () => {
    it('rejects non-http, userinfo, trailing-dot, and non-loopback endpoints before calling OS probes', async () => {
      const calls: string[] = [];
      const runCommand = async (bin: string) => {
        calls.push(bin);
        return { ok: false, status: 1, stdout: '', stderr: '' };
      };
      const service = {
        platform: 'launchd' as const,
        label: 'dev.forge.mcp',
        target: 'gui/501/dev.forge.mcp',
        uid: 501,
      };
      const mkConfig = (localMcpUrl: string) =>
        ({ primaryConnectorService: { localMcpUrl } }) as Parameters<typeof probePrimaryConnectorOwnership>[0];

      for (const bad of [
        'ftp://127.0.0.1:43123/mcp',
        'http://user:pass@127.0.0.1:43123/mcp',
        'http://localhost.:43123/mcp',
        'http://example.com:43123/mcp',
      ]) {
        const result = await probePrimaryConnectorOwnership(mkConfig(bad), service, runCommand);
        expect(result.ok).toBe(false);
        expect(result.detail).toContain('no verifiable TCP port');
      }
      expect(calls).toEqual([]);

      const okLoopback = await probePrimaryConnectorOwnership(
        mkConfig('http://[::1]:43123/mcp'),
        service,
        runCommand,
      );
      expect(okLoopback.ok).toBe(false);
      expect(calls).toEqual(['launchctl']);
    });
  });

  describe('recovery http-transport URL boundary', () => {
    it('accepts clean https external and http loopback URLs', () => {
      expect(validateExternalRecoveryHttpsUrl('https://api.example.com/health').hostname).toBe('api.example.com');
      expect(validateLocalRecoveryHttpUrl('http://127.0.0.1:43123/health').hostname).toBe('127.0.0.1');
      expect(validateLocalRecoveryHttpUrl('http://localhost:43123/health').hostname).toBe('localhost');
      expect(validateLocalRecoveryHttpUrl('http://[::1]:43123/health').hostname).toBe('[::1]');
    });

    it('rejects userinfo, malformed dot hostnames, wrong schemes, and non-loopback local URLs', async () => {
      expect(() => validateExternalRecoveryHttpsUrl('http://api.example.com/health')).toThrow('RECOVERY_HTTP_HTTPS_REQUIRED');
      expect(() => validateExternalRecoveryHttpsUrl(`https://${'user'}:pass@api.example.com/health`)).toThrow('RECOVERY_HTTP_USERINFO_REFUSED');
      expect(() => validateExternalRecoveryHttpsUrl('https://api.example.com./health')).toThrow('RECOVERY_HTTP_HOST_INVALID');
      expect(() => validateExternalRecoveryHttpsUrl('https://api..example.com/health')).toThrow('RECOVERY_HTTP_HOST_INVALID');

      expect(() => validateLocalRecoveryHttpUrl('https://127.0.0.1:43123/health')).toThrow('RECOVERY_HTTP_LOCAL_SCHEME_REFUSED');
      expect(() => validateLocalRecoveryHttpUrl(`http://${'user'}:pass@127.0.0.1:43123/health`)).toThrow('RECOVERY_HTTP_USERINFO_REFUSED');
      expect(() => validateLocalRecoveryHttpUrl('http://example.com:43123/health')).toThrow('RECOVERY_HTTP_LOCAL_LOOPBACK_REQUIRED');
      expect(() => validateLocalRecoveryHttpUrl('http://localhost.:43123/health')).toThrow('RECOVERY_HTTP_LOCAL_LOOPBACK_REQUIRED');

      const transport = createRecoveryHttpTransport(tmpdir());
      await expect(transport.request({ url: 'file:///etc/passwd' })).rejects.toThrow('RECOVERY_HTTP_SCHEME_REFUSED');
      await expect(transport.request({ url: 'http://example.com/health' })).rejects.toThrow('RECOVERY_HTTP_LOCAL_LOOPBACK_REQUIRED');
      await expect(transport.request({ url: `https://${'user'}:pass@example.com/health` })).rejects.toThrow('RECOVERY_HTTP_USERINFO_REFUSED');
    });
  });

  describe('browser handoff assertHttpUrl boundary', () => {
    it('accepts clean http/https URLs and rejects non-http, userinfo, and malformed dot hostnames', () => {
      expect(() => assertHttpUrl('https://example.com/login')).not.toThrow();
      expect(() => assertHttpUrl('http://127.0.0.1:3000/callback')).not.toThrow();

      expect(() => assertHttpUrl('javascript:alert(1)')).toThrow(/only supports HTTP\(S\)/);
      expect(() => assertHttpUrl(`https://${'user'}:pass@example.com/login`)).toThrow(/userinfo/);
      expect(() => assertHttpUrl('https://example.com./login')).toThrow(/malformed hostname/);
      expect(() => assertHttpUrl('https://..example.com/login')).toThrow(/malformed hostname/);
    });
  });
});
