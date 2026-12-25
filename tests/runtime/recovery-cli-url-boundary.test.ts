import { describe, expect, it } from 'bun:test';
import {
  normalizeRecoveryEndpointOption,
  parseRecoveryOAuthCallback,
} from '../../src/cli/commands/recovery-url-boundary';

describe('recovery CLI URL boundaries', () => {
  describe('normalizeRecoveryEndpointOption', () => {
    it('normalizes valid http/https endpoints and strips hash fragments', () => {
      expect(normalizeRecoveryEndpointOption(undefined, 'RECOVERY_PUBLIC_URL')).toBeUndefined();
      expect(
        normalizeRecoveryEndpointOption('https://forge.example.ts.net/recovery/mcp#frag', 'RECOVERY_PUBLIC_URL'),
      ).toBe('https://forge.example.ts.net/recovery/mcp');
      expect(normalizeRecoveryEndpointOption('http://127.0.0.1:43123/recovery', 'RECOVERY_PUBLIC_URL')).toBe(
        'http://127.0.0.1:43123/recovery',
      );
    });

    it('rejects malformed URLs, unsafe schemes, userinfo, and malformed dot hostnames', () => {
      expect(() => normalizeRecoveryEndpointOption('not-a-url', 'RECOVERY_PUBLIC_URL')).toThrow(
        'RECOVERY_PUBLIC_URL_INVALID',
      );
      expect(() => normalizeRecoveryEndpointOption('javascript:alert(1)', 'RECOVERY_PUBLIC_URL')).toThrow(
        'RECOVERY_PUBLIC_URL_INVALID',
      );
      expect(() => normalizeRecoveryEndpointOption('ftp://forge.example.com/recovery', 'RECOVERY_PUBLIC_URL')).toThrow(
        'RECOVERY_PUBLIC_URL_INVALID',
      );
      expect(() =>
        normalizeRecoveryEndpointOption('https://user:pass@forge.example.com/recovery', 'RECOVERY_PUBLIC_URL'),
      ).toThrow('RECOVERY_PUBLIC_URL_INVALID');
      expect(() =>
        normalizeRecoveryEndpointOption('https://forge.example.com./recovery', 'RECOVERY_PUBLIC_URL'),
      ).toThrow('RECOVERY_PUBLIC_URL_INVALID');
      expect(() =>
        normalizeRecoveryEndpointOption('https://forge..example.com/recovery', 'RECOVERY_PUBLIC_URL'),
      ).toThrow('RECOVERY_PUBLIC_URL_INVALID');
    });
  });

  describe('parseRecoveryOAuthCallback', () => {
    const expectedRedirectUri = 'http://127.0.0.1:43123/callback';

    it('accepts callback URLs matching the expected redirect origin and pathname', () => {
      const parsed = parseRecoveryOAuthCallback(
        'http://127.0.0.1:43123/callback?code=abc&state=123',
        expectedRedirectUri,
      );
      expect(parsed?.searchParams.get('code')).toBe('abc');
      expect(parsed?.searchParams.get('state')).toBe('123');
    });

    it('rejects missing, malformed, unsafe, userinfo, and cross-origin/cross-path callbacks', () => {
      expect(parseRecoveryOAuthCallback(null, expectedRedirectUri)).toBeUndefined();
      expect(parseRecoveryOAuthCallback('not-a-url', expectedRedirectUri)).toBeUndefined();
      expect(parseRecoveryOAuthCallback('javascript:alert(1)', expectedRedirectUri)).toBeUndefined();
      expect(
        parseRecoveryOAuthCallback('http://user:pass@127.0.0.1:43123/callback?code=abc', expectedRedirectUri),
      ).toBeUndefined();
      expect(
        parseRecoveryOAuthCallback('http://127.0.0.1:43123/other?code=abc', expectedRedirectUri),
      ).toBeUndefined();
      expect(
        parseRecoveryOAuthCallback('https://evil.example.com/callback?code=abc', expectedRedirectUri),
      ).toBeUndefined();
      expect(
        parseRecoveryOAuthCallback('http://127.0.0.1.:43123/callback?code=abc', expectedRedirectUri),
      ).toBeUndefined();
    });
  });
});
