import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeProviderEndpoint } from '../../src/runtime/execution/native-agent-runtime';
import {
  createForgeLocalVaultNativeOwner,
  ForgeLocalVaultOwnerError,
} from '../../src/runtime/safe-tooling/forge-local-vault-native-owner';

describe('vault and provider external URL boundaries', () => {
  test('normalizeProviderEndpoint accepts valid HTTPS endpoints and rejects malformed hostnames', () => {
    expect(normalizeProviderEndpoint('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1');
    expect(normalizeProviderEndpoint('https://gateway.example.com:8443/v1')).toBe('https://gateway.example.com:8443/v1');

    expect(normalizeProviderEndpoint('http://api.openai.com/v1')).toBeUndefined();
    expect(normalizeProviderEndpoint('https://api.openai.com./v1')).toBeUndefined();
    expect(normalizeProviderEndpoint('https://.openai.com/v1')).toBeUndefined();
    expect(normalizeProviderEndpoint('https://api..openai.com/v1')).toBeUndefined();
    expect(normalizeProviderEndpoint('https://api.openai.com/v1?x=1')).toBeUndefined();
    expect(normalizeProviderEndpoint('https://api.openai.com/v1#frag')).toBeUndefined();
    expect(normalizeProviderEndpoint('https://user:pass@api.openai.com/v1')).toBeUndefined();
  });

  test('forge-local-vault-native-owner rejects malformed dot hostnames in origin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-vault-url-boundary-'));
    chmodSync(dir, 0o700);
    try {
      const owner = createForgeLocalVaultNativeOwner({
        vaultDirectory: dir,
        keyProvider: () => randomBytes(32),
      });
      owner.unlock({ ttlMs: 5 * 60 * 1000 });
      for (const badOrigin of [
        'https://example.com.',
        'https://.example.com',
        'https://a..example.com',
        'http://example.com',
      ]) {
        let caught: unknown;
        try {
          await owner.fillAuthorizedForm({
            credentialRef: 'cred_test',
            origin: badOrigin,
            account: 'alice@example.com',
            selector: 'input[type="password"]',
            page: {
              url: () => badOrigin,
              evaluate: async () => ({ count: 1, kindValid: true, actionable: true, filled: false }),
            } as unknown as Parameters<typeof owner.fillAuthorizedForm>[0]['page'],
            verifyCanonicalGrant: (request) => ({ ...request, authorized: true }),
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ForgeLocalVaultOwnerError);
        expect((caught as ForgeLocalVaultOwnerError).code).toBe('VAULT_ORIGIN_INVALID');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
