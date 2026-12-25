import { afterEach, describe, expect, test } from 'bun:test';
import {
  getAllowedMcpOAuthRedirectOrigins,
  getConfiguredPublicOrigin,
  isAllowedMcpOAuthRedirectUri,
  isRegisteredExternalHttpsRedirectUri,
  isSafeOAuthFallbackRedirectUri,
} from '../../adapters/mcp/transports/oauth-http';
import { normalizeChatgptUrl } from '../../adapters/mcp/chatgpt-browser/binding';

const originalAllowedOrigins = process.env.FORGE_MCP_OAUTH_ALLOWED_ORIGINS;
const originalPublicOrigin = process.env.FORGE_MCP_PUBLIC_ORIGIN;

afterEach(() => {
  if (originalAllowedOrigins === undefined) {
    delete process.env.FORGE_MCP_OAUTH_ALLOWED_ORIGINS;
  } else {
    process.env.FORGE_MCP_OAUTH_ALLOWED_ORIGINS = originalAllowedOrigins;
  }
  if (originalPublicOrigin === undefined) {
    delete process.env.FORGE_MCP_PUBLIC_ORIGIN;
  } else {
    process.env.FORGE_MCP_PUBLIC_ORIGIN = originalPublicOrigin;
  }
});

describe('MCP OAuth redirect origin and URI host boundaries', () => {
  test('allows loopback HTTP redirects and rejects userinfo smuggling', () => {
    expect(isAllowedMcpOAuthRedirectUri('http://127.0.0.1:8765/callback')).toBe(true);
    expect(isAllowedMcpOAuthRedirectUri('http://localhost:3000/callback')).toBe(true);
    expect(isAllowedMcpOAuthRedirectUri('http://[::1]:8080/callback')).toBe(true);

    expect(isAllowedMcpOAuthRedirectUri('http://user:pass@localhost:3000/callback')).toBe(false);
    expect(isAllowedMcpOAuthRedirectUri('http://evil.com@127.0.0.1:8765/callback')).toBe(false);
    expect(isAllowedMcpOAuthRedirectUri('http://localhost.evil.com/callback')).toBe(false);
    expect(isAllowedMcpOAuthRedirectUri('http://127.0.0.1.evil.com/callback')).toBe(false);
  });

  test('enforces allowed HTTPS origins, oauth path prefix, and rejects userinfo/trailing-dot hosts', () => {
    delete process.env.FORGE_MCP_OAUTH_ALLOWED_ORIGINS;

    expect(isAllowedMcpOAuthRedirectUri('https://chatgpt.com/connector/oauth/callback')).toBe(true);
    expect(isAllowedMcpOAuthRedirectUri('https://chat.openai.com/connector/oauth/done')).toBe(true);

    expect(isAllowedMcpOAuthRedirectUri('https://evil.com@chatgpt.com/connector/oauth/callback')).toBe(false);
    expect(isAllowedMcpOAuthRedirectUri('https://chatgpt.com./connector/oauth/callback')).toBe(false);
    expect(isAllowedMcpOAuthRedirectUri('https://chatgpt.com.evil.com/connector/oauth/callback')).toBe(false);
    expect(isAllowedMcpOAuthRedirectUri('https://chatgpt.com/other/path')).toBe(false);
    expect(isAllowedMcpOAuthRedirectUri('http://chatgpt.com/connector/oauth/callback')).toBe(false);
    expect(isAllowedMcpOAuthRedirectUri('javascript:alert(1)')).toBe(false);
  });

  test('sanitizes FORGE_MCP_OAUTH_ALLOWED_ORIGINS against userinfo and malformed dot hostnames', () => {
    process.env.FORGE_MCP_OAUTH_ALLOWED_ORIGINS = [
      'http://insecure.example.com',
      'https://evil.com@chatgpt.com',
      'https://.example.com',
      'https://example.com.',
      'https://a..b.example.com',
      'https://oauth.example.com',
      'not-a-url',
    ].join(',');

    expect(getAllowedMcpOAuthRedirectOrigins()).toEqual(['https://oauth.example.com']);
  });

  test('rejects malformed dot hostnames in registered and fallback HTTPS redirect URIs', () => {
    const client = {
      redirect_uris: [
        'https://oauth.example.com/callback',
        'https://.example.com/callback',
        'https://example.com./callback',
        'https://a..b.example.com/callback',
      ],
    };

    expect(isRegisteredExternalHttpsRedirectUri('https://oauth.example.com/callback', client)).toBe(true);
    expect(isRegisteredExternalHttpsRedirectUri('https://.example.com/callback', client)).toBe(false);
    expect(isRegisteredExternalHttpsRedirectUri('https://example.com./callback', client)).toBe(false);
    expect(isRegisteredExternalHttpsRedirectUri('https://a..b.example.com/callback', client)).toBe(false);

    expect(isSafeOAuthFallbackRedirectUri('https://oauth.example.com/callback')).toBe(true);
    expect(isSafeOAuthFallbackRedirectUri('http://127.0.0.1:3000/callback')).toBe(true);
    expect(isSafeOAuthFallbackRedirectUri('https://.example.com/callback')).toBe(false);
    expect(isSafeOAuthFallbackRedirectUri('https://example.com./callback')).toBe(false);
    expect(isSafeOAuthFallbackRedirectUri('https://a..b.example.com/callback')).toBe(false);
  });

  test('rejects non-http(s), userinfo, and malformed dot hostnames in configured public origin', () => {
    process.env.FORGE_MCP_PUBLIC_ORIGIN = 'https://example.com.';
    expect(getConfiguredPublicOrigin({ chatgpt: { endpoint: 'https://valid.example.com/mcp' } } as never)).toBe(
      'https://valid.example.com',
    );

    process.env.FORGE_MCP_PUBLIC_ORIGIN = 'https://user@public.example.com';
    expect(getConfiguredPublicOrigin({ chatgpt: { endpoint: 'https://a..b.example.com/mcp' } } as never)).toBeUndefined();

    process.env.FORGE_MCP_PUBLIC_ORIGIN = 'javascript:alert(1)';
    expect(getConfiguredPublicOrigin(null)).toBeUndefined();

    process.env.FORGE_MCP_PUBLIC_ORIGIN = 'https://public.example.com/mcp';
    expect(getConfiguredPublicOrigin(null)).toBe('https://public.example.com');
  });
});

describe('ChatGPT browser binding URL boundary', () => {
  test('accepts official HTTPS hosts and rejects userinfo, trailing dots, and spoofed hosts', () => {
    expect(normalizeChatgptUrl(undefined)).toBe('https://chatgpt.com/');
    expect(normalizeChatgptUrl('https://chat.openai.com/c/abc')).toBe('https://chat.openai.com/c/abc');

    expect(() => normalizeChatgptUrl('https://user:pass@chatgpt.com/')).toThrow('invalid --chatgpt-url');
    expect(() => normalizeChatgptUrl('https://evil.com@chatgpt.com/')).toThrow('invalid --chatgpt-url');
    expect(() => normalizeChatgptUrl('https://chatgpt.com./')).toThrow('invalid --chatgpt-url');
    expect(() => normalizeChatgptUrl('https://chatgpt.com.evil.com/')).toThrow('invalid --chatgpt-url');
    expect(() => normalizeChatgptUrl('http://chatgpt.com/')).toThrow('invalid --chatgpt-url');
  });
});
