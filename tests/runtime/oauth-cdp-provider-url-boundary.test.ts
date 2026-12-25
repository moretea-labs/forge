import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  cdpEndpointValidationError,
  isLoopbackHostname,
} from '../../src/runtime/plugins/browser-config-policy';
import { validateRedirectUri as validateGoogleOAuthRedirectUri } from '../../src/runtime/safe-tooling/google-oauth-broker';
import { validateRedirectUri as validateResendOAuthRedirectUri } from '../../src/runtime/safe-tooling/resend-oauth';
import {
  isLocalOrPrivateHost,
  readAutopilotProviderProfile,
} from '../../src/runtime/autopilot/provider-config';

describe('browser-config-policy CDP URL host boundary', () => {
  test('normalizes loopback hostname case while rejecting trailing-dot and spoofed hosts', () => {
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('LOCALHOST')).toBe(true);
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);
    expect(isLoopbackHostname('localhost.')).toBe(false);
    expect(isLoopbackHostname('127.0.0.1.evil.com')).toBe(false);
    expect(isLoopbackHostname('localhost.evil.com')).toBe(false);
  });

  test('rejects empty and non-empty userinfo in CDP endpoint authority', () => {
    expect(cdpEndpointValidationError('http://127.0.0.1:9222')).toBeUndefined();
    expect(cdpEndpointValidationError('ws://[::1]:9222/devtools/browser/abc')).toBeUndefined();
    expect(cdpEndpointValidationError('http://@127.0.0.1:9222')).toContain('userinfo');
    expect(cdpEndpointValidationError('http://:@localhost:9222')).toContain('userinfo');
    expect(cdpEndpointValidationError('http://user:pass@127.0.0.1:9222')).toContain('userinfo');
    expect(cdpEndpointValidationError('http://localhost.:9222')).toContain('loopback-only');
    expect(cdpEndpointValidationError('file://localhost/etc/passwd')).toContain('must use http');
  });
});

describe('OAuth broker loopback redirect URI boundaries', () => {
  test('google-oauth-broker allows clean loopback callbacks and rejects userinfo/trailing-dot/spoofed hosts', () => {
    expect(validateGoogleOAuthRedirectUri('http://127.0.0.1:4312/oauth/google/callback')).toBe(
      'http://127.0.0.1:4312/oauth/google/callback',
    );
    expect(validateGoogleOAuthRedirectUri('http://LOCALHOST:4312/oauth/google/callback')).toBe(
      'http://localhost:4312/oauth/google/callback',
    );
    expect(() => validateGoogleOAuthRedirectUri('http://@127.0.0.1:4312/oauth/google/callback')).toThrow(
      'GOOGLE_OAUTH_REDIRECT_INVALID',
    );
    expect(() => validateGoogleOAuthRedirectUri('http://user:pass@127.0.0.1:4312/oauth/google/callback')).toThrow(
      'GOOGLE_OAUTH_REDIRECT_INVALID',
    );
    expect(() => validateGoogleOAuthRedirectUri('http://localhost.:4312/oauth/google/callback')).toThrow(
      'GOOGLE_OAUTH_REDIRECT_NOT_LOCAL',
    );
    expect(() => validateGoogleOAuthRedirectUri('http://localhost.evil.com:4312/oauth/google/callback')).toThrow(
      'GOOGLE_OAUTH_REDIRECT_NOT_LOCAL',
    );
    expect(() => validateGoogleOAuthRedirectUri('https://127.0.0.1:4312/oauth/google/callback')).toThrow(
      'GOOGLE_OAUTH_REDIRECT_NOT_LOCAL',
    );
  });

  test('resend-oauth allows clean loopback callbacks and rejects userinfo/trailing-dot/spoofed hosts', () => {
    expect(validateResendOAuthRedirectUri('http://127.0.0.1:4313/oauth/resend/callback')).toBe(
      'http://127.0.0.1:4313/oauth/resend/callback',
    );
    expect(validateResendOAuthRedirectUri('http://LOCALHOST:4313/oauth/resend/callback')).toBe(
      'http://localhost:4313/oauth/resend/callback',
    );
    expect(() => validateResendOAuthRedirectUri('http://@127.0.0.1:4313/oauth/resend/callback')).toThrow(
      'RESEND_OAUTH_REDIRECT_INVALID',
    );
    expect(() => validateResendOAuthRedirectUri('http://:@localhost:4313/oauth/resend/callback')).toThrow(
      'RESEND_OAUTH_REDIRECT_INVALID',
    );
    expect(() => validateResendOAuthRedirectUri('http://localhost.:4313/oauth/resend/callback')).toThrow(
      'RESEND_OAUTH_REDIRECT_NOT_LOCAL',
    );
    expect(() => validateResendOAuthRedirectUri('http://127.0.0.1.evil.com:4313/oauth/resend/callback')).toThrow(
      'RESEND_OAUTH_REDIRECT_NOT_LOCAL',
    );
  });
});

describe('autopilot provider-config URL host boundary', () => {
  test('rejects trailing-dot hosts in isLocalOrPrivateHost', () => {
    expect(isLocalOrPrivateHost('localhost.')).toBe(false);
    expect(isLocalOrPrivateHost('127.0.0.1.')).toBe(false);
    expect(isLocalOrPrivateHost('box.local.')).toBe(false);
  });

  test('rejects empty userinfo and malformed dot hostnames in desktop API endpoint profiles', () => {
    const home = mkdtempSync(join(tmpdir(), 'forge-autopilot-url-boundary-'));
    try {
      const profileDir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
      mkdirSync(profileDir, { recursive: true });
      for (const badEndpoint of [
        'https://@api.example.invalid/v1',
        'https://api.example.invalid./v1',
        'https://a..b.example.invalid/v1',
        'http://@127.0.0.1:11434/v1',
      ]) {
        writeFileSync(
          join(profileDir, 'local-api.json'),
          JSON.stringify({
            schemaVersion: 2,
            defaultProvider: 'api:primary',
            apiProfiles: [
              { id: 'primary', endpoint: badEndpoint, model: 'model-a', apiProtocol: 'openai' },
            ],
          }),
        );
        expect(readAutopilotProviderProfile(home, {})).toBeUndefined();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
