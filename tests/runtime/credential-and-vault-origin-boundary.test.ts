import { describe, expect, it } from 'bun:test';
import { normalizeCredentialOrigin } from '../../src/runtime/safe-tooling/brokered-connection-authorization';
import { normalizeEnrollmentOrigin } from '../../src/runtime/safe-tooling/forge-local-vault-enrollment';

function expectVaultOriginInvalid(input: string): void {
  let caught: unknown;
  try {
    normalizeEnrollmentOrigin(input);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as { code?: string }).code).toBe('VAULT_ORIGIN_INVALID');
}

describe('credential and vault origin host boundaries', () => {
  it('normalizes valid credential origins and strips paths/queries', () => {
    expect(normalizeCredentialOrigin('https://api.resend.com/emails?dry_run=1')).toBe('https://api.resend.com');
    expect(normalizeCredentialOrigin('https://example.com:8443/v1')).toBe('https://example.com:8443');
    expect(normalizeCredentialOrigin('http://127.0.0.1:4310/mcp')).toBe('http://127.0.0.1:4310');
  });

  it('rejects userinfo and malformed dot hostnames in normalizeCredentialOrigin', () => {
    expect(() => normalizeCredentialOrigin('https://user:pass@api.resend.com/emails')).toThrow(
      'CREDENTIAL_ENDPOINT_INVALID',
    );
    expect(() => normalizeCredentialOrigin('https://user@api.resend.com/emails')).toThrow(
      'CREDENTIAL_ENDPOINT_INVALID',
    );
    expect(() => normalizeCredentialOrigin('https://.api.resend.com/emails')).toThrow('CREDENTIAL_ENDPOINT_INVALID');
    expect(() => normalizeCredentialOrigin('https://api.resend.com./emails')).toThrow('CREDENTIAL_ENDPOINT_INVALID');
    expect(() => normalizeCredentialOrigin('https://api..resend.com/emails')).toThrow('CREDENTIAL_ENDPOINT_INVALID');
    expect(() => normalizeCredentialOrigin('ftp://api.resend.com')).toThrow('CREDENTIAL_ENDPOINT_PROTOCOL_UNSUPPORTED');
    expect(() => normalizeCredentialOrigin('   ')).toThrow('CREDENTIAL_ENDPOINT_REQUIRED');
  });

  it('normalizes valid vault enrollment origins', () => {
    expect(normalizeEnrollmentOrigin('example.com')).toBe('https://example.com');
    expect(normalizeEnrollmentOrigin('https://app.example.com:8443/login')).toBe('https://app.example.com:8443');
  });

  it('rejects non-https, userinfo, and malformed dot hostnames in normalizeEnrollmentOrigin', () => {
    expectVaultOriginInvalid('http://example.com');
    expectVaultOriginInvalid('https://alice:secret@example.com');
    expectVaultOriginInvalid('https://.example.com');
    expectVaultOriginInvalid('https://example.com.');
    expectVaultOriginInvalid('https://a..example.com');
    expectVaultOriginInvalid('.example.com');
    expectVaultOriginInvalid('example.com.');
    expectVaultOriginInvalid('a..example.com');
    expectVaultOriginInvalid('   ');
  });
});
