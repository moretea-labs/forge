import { describe, expect, it } from 'bun:test';
import { chatgptBridgeTargetMatchesPage } from '../../adapters/mcp/chatgpt-browser/bridge-provider';
import { isLoopbackMcpEndpoint } from '../../adapters/mcp/setup-profile';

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
});
