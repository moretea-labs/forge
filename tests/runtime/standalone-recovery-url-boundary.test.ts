import { describe, expect, it } from 'bun:test';
import {
  RECOVERY_VERIFIER_OAUTH_REDIRECT_URI,
  isSafeRecoveryOAuthRedirectUri,
  parseRecoveryPublicOrigin,
  resolveRecoveryRequestProto,
} from '../../src/runtime/standalone-recovery/entry';

describe('standalone-recovery entry URL boundaries', () => {
  describe('isSafeRecoveryOAuthRedirectUri', () => {
    it('accepts clean https and loopback http redirect URIs', () => {
      expect(isSafeRecoveryOAuthRedirectUri(RECOVERY_VERIFIER_OAUTH_REDIRECT_URI)).toBe(true);
      expect(isSafeRecoveryOAuthRedirectUri('https://chat.openai.com/aip/callback')).toBe(true);
      expect(isSafeRecoveryOAuthRedirectUri('http://127.0.0.1:43123/callback')).toBe(true);
      expect(isSafeRecoveryOAuthRedirectUri('http://localhost:43123/callback')).toBe(true);
      expect(isSafeRecoveryOAuthRedirectUri('http://[::1]:43123/callback')).toBe(true);
    });

    it('rejects non-http schemes, non-loopback http, userinfo, malformed dot hosts, and invalid URLs', () => {
      expect(isSafeRecoveryOAuthRedirectUri('')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('not-a-url')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('javascript:alert(1)')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('data:text/html,hi')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('file:///etc/passwd')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('http://example.com/callback')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('https://user:pass@example.com/callback')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('http://user:pass@127.0.0.1:43123/callback')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('https://example.com./callback')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('https://..example.com/callback')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('https://example..com/callback')).toBe(false);
      expect(isSafeRecoveryOAuthRedirectUri('http://localhost.:43123/callback')).toBe(false);
    });
  });

  describe('parseRecoveryPublicOrigin', () => {
    it('returns canonical origin for valid http/https URLs', () => {
      expect(parseRecoveryPublicOrigin('https://forge.example.ts.net/recovery/mcp')).toBe(
        'https://forge.example.ts.net',
      );
      expect(parseRecoveryPublicOrigin('http://127.0.0.1:43123/recovery')).toBe('http://127.0.0.1:43123');
    });

    it('rejects unsafe schemes, userinfo, malformed dot hostnames, and invalid URLs', () => {
      expect(parseRecoveryPublicOrigin('not-a-url')).toBeUndefined();
      expect(parseRecoveryPublicOrigin('javascript:alert(1)')).toBeUndefined();
      expect(parseRecoveryPublicOrigin('ftp://forge.example.com')).toBeUndefined();
      expect(parseRecoveryPublicOrigin('https://user:pass@forge.example.com')).toBeUndefined();
      expect(parseRecoveryPublicOrigin('https://forge.example.com./recovery')).toBeUndefined();
      expect(parseRecoveryPublicOrigin('https://forge..example.com/recovery')).toBeUndefined();
    });
  });

  describe('resolveRecoveryRequestProto', () => {
    it('accepts only http or https forwarded proto and falls back by host loopback status', () => {
      expect(resolveRecoveryRequestProto('https', '127.0.0.1:43123')).toBe('https');
      expect(resolveRecoveryRequestProto('HTTP, https', 'forge.example.com')).toBe('http');
      expect(resolveRecoveryRequestProto('javascript', 'forge.example.com')).toBe('https');
      expect(resolveRecoveryRequestProto('ftp', '127.0.0.1:43123')).toBe('http');
      expect(resolveRecoveryRequestProto('', 'localhost:43123')).toBe('http');
      expect(resolveRecoveryRequestProto('', '[::1]:43123')).toBe('http');
      expect(resolveRecoveryRequestProto('', 'forge.example.ts.net')).toBe('https');
    });
  });
});
