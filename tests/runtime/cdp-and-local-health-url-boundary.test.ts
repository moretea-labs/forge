import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import {
  normalizeBrowserCdpEndpoint,
  validateBrowserCdpWebSocketUrl,
} from '../../adapters/mcp/chatgpt-browser/bridge-cdp';
import {
  probeLocalControllerHealth,
  validateLocalControllerHealthUrl,
} from '../../adapters/mcp/runtime-gateway/runtime-readiness-observation';

describe('CDP and local health URL boundary hardening', () => {
  const spies: Array<{ mockRestore(): void }> = [];

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()?.mockRestore();
    }
  });

  describe('normalizeBrowserCdpEndpoint', () => {
    it('accepts clean loopback HTTP base origins', () => {
      expect(normalizeBrowserCdpEndpoint('http://127.0.0.1:9222')).toBe('http://127.0.0.1:9222');
      expect(normalizeBrowserCdpEndpoint('http://localhost:9222/')).toBe('http://localhost:9222');
      expect(normalizeBrowserCdpEndpoint('http://[::1]:9222/')).toBe('http://[::1]:9222');
    });

    it('rejects query, hash, non-root paths, userinfo, non-http, and non-loopback hosts', () => {
      expect(() => normalizeBrowserCdpEndpoint('http://127.0.0.1:9222?foo=1')).toThrow(
        /CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/,
      );
      expect(() => normalizeBrowserCdpEndpoint('http://127.0.0.1:9222#frag')).toThrow(
        /CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/,
      );
      expect(() => normalizeBrowserCdpEndpoint('http://127.0.0.1:9222/json/version')).toThrow(
        /CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/,
      );
      expect(() => normalizeBrowserCdpEndpoint('http://user:pass@127.0.0.1:9222')).toThrow(
        /CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/,
      );
      expect(() => normalizeBrowserCdpEndpoint('https://127.0.0.1:9222')).toThrow(
        /CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/,
      );
      expect(() => normalizeBrowserCdpEndpoint('http://example.com:9222')).toThrow(
        /CHATGPT_BRIDGE_BROWSER_CDP_ENDPOINT_INVALID/,
      );
    });
  });

  describe('validateBrowserCdpWebSocketUrl', () => {
    it('accepts loopback ws URLs matching the configured endpoint host and port', () => {
      expect(
        validateBrowserCdpWebSocketUrl(
          'ws://127.0.0.1:9222/devtools/browser/abc',
          'http://127.0.0.1:9222',
        ),
      ).toBe('ws://127.0.0.1:9222/devtools/browser/abc');
      expect(
        validateBrowserCdpWebSocketUrl(
          'ws://[::1]:9222/devtools/browser/abc',
          'http://[::1]:9222',
        ),
      ).toBe('ws://[::1]:9222/devtools/browser/abc');
    });

    it('rejects malformed, non-ws, userinfo, non-loopback, and cross-origin ws URLs', () => {
      expect(() => validateBrowserCdpWebSocketUrl('not-a-url')).toThrow(
        /CHATGPT_BRIDGE_CDP_WEBSOCKET_INVALID/,
      );
      expect(() =>
        validateBrowserCdpWebSocketUrl('wss://127.0.0.1:9222/devtools/browser/abc'),
      ).toThrow(/CHATGPT_BRIDGE_CDP_WEBSOCKET_INVALID/);
      expect(() =>
        validateBrowserCdpWebSocketUrl('ws://user:pass@127.0.0.1:9222/devtools/browser/abc'),
      ).toThrow(/CHATGPT_BRIDGE_CDP_WEBSOCKET_INVALID/);
      expect(() =>
        validateBrowserCdpWebSocketUrl('ws://evil.example:9222/devtools/browser/abc'),
      ).toThrow(/CHATGPT_BRIDGE_CDP_WEBSOCKET_INVALID/);
      expect(() =>
        validateBrowserCdpWebSocketUrl(
          'ws://127.0.0.1:9333/devtools/browser/abc',
          'http://127.0.0.1:9222',
        ),
      ).toThrow(/CHATGPT_BRIDGE_CDP_WEBSOCKET_ORIGIN_MISMATCH/);
    });
  });

  describe('validateLocalControllerHealthUrl', () => {
    it('normalizes loopback HTTP endpoints to /health', () => {
      expect(validateLocalControllerHealthUrl('http://127.0.0.1:4100/mcp?x=1#y')?.toString()).toBe(
        'http://127.0.0.1:4100/health',
      );
      expect(validateLocalControllerHealthUrl('http://localhost:4100')?.toString()).toBe(
        'http://localhost:4100/health',
      );
      expect(validateLocalControllerHealthUrl('http://[::1]:4100/')?.toString()).toBe(
        'http://[::1]:4100/health',
      );
    });

    it('rejects missing, malformed, non-http, userinfo, and non-loopback endpoints', () => {
      expect(validateLocalControllerHealthUrl(undefined)).toBeNull();
      expect(validateLocalControllerHealthUrl('not-a-url')).toBeNull();
      expect(validateLocalControllerHealthUrl('https://127.0.0.1:4100')).toBeNull();
      expect(validateLocalControllerHealthUrl('http://user:pass@127.0.0.1:4100')).toBeNull();
      expect(validateLocalControllerHealthUrl('http://example.com:4100')).toBeNull();
      expect(validateLocalControllerHealthUrl('http://localhost.:4100')).toBeNull();
    });
  });

  describe('probeLocalControllerHealth', () => {
    it('refuses non-loopback endpoints without calling fetch', async () => {
      const fetchSpy = spyOn(globalThis, 'fetch');
      spies.push(fetchSpy);
      await expect(probeLocalControllerHealth('https://example.com:4100')).resolves.toBeNull();
      await expect(probeLocalControllerHealth('http://user:pass@127.0.0.1:4100')).resolves.toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('uses manual redirect mode and rejects 3xx responses', async () => {
      const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/health' },
        }),
      );
      spies.push(fetchSpy);
      await expect(probeLocalControllerHealth('http://127.0.0.1:4100')).resolves.toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, init] = fetchSpy.mock.calls[0]!;
      expect(String(calledUrl)).toBe('http://127.0.0.1:4100/health');
      expect(init?.redirect).toBe('manual');
    });
  });
});
