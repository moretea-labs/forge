import { describe, expect, it } from 'bun:test';
import { normalizeChatgptUrl } from '../../adapters/mcp/chatgpt-browser/binding';
import { normalizeEndpoint } from '../../adapters/mcp/setup-profile';

describe('external URL port and setup endpoint host boundaries', () => {
  describe('normalizeChatgptUrl', () => {
    it('accepts default-port https ChatGPT URLs', () => {
      expect(normalizeChatgptUrl('https://chatgpt.com/')).toBe('https://chatgpt.com/');
      expect(normalizeChatgptUrl('https://chatgpt.com:443/c/abc')).toBe('https://chatgpt.com/c/abc');
      expect(normalizeChatgptUrl('https://chat.openai.com/c/abc')).toBe('https://chat.openai.com/c/abc');
    });

    it('rejects non-default ports', () => {
      expect(() => normalizeChatgptUrl('https://chatgpt.com:8443/')).toThrow('invalid --chatgpt-url');
      expect(() => normalizeChatgptUrl('https://chat.openai.com:9443/c/abc')).toThrow('invalid --chatgpt-url');
    });
  });

  describe('normalizeEndpoint', () => {
    it('accepts canonical https /mcp endpoints and ignores blank input', () => {
      expect(normalizeEndpoint(undefined)).toBeUndefined();
      expect(normalizeEndpoint('   ')).toBeUndefined();
      expect(normalizeEndpoint('https://mcp.example.com/mcp')).toBe('https://mcp.example.com/mcp');
      expect(normalizeEndpoint('https://mcp.example.com:8443/mcp')).toBe('https://mcp.example.com:8443/mcp');
    });

    it('rejects trailing-dot, leading-dot, and double-dot malformed hostnames', () => {
      expect(() => normalizeEndpoint('https://mcp.example.com./mcp')).toThrow('invalid setup endpoint');
      expect(() => normalizeEndpoint('https://.example.com/mcp')).toThrow('invalid setup endpoint');
      expect(() => normalizeEndpoint('https://mcp..example.com/mcp')).toThrow('invalid setup endpoint');
    });
  });
});
