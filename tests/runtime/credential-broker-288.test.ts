import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enrollBrokeredCredentialConnection,
  executeWithBrokeredCredential,
  normalizeCredentialOrigin,
  revokeBrokeredCredentialConnection,
} from '../../src/runtime/safe-tooling/brokered-connection-authorization';

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-288-broker-'));
  roots.push(dir);
  return dir;
}

describe('Forge Credentials & Connections broker (#288)', () => {
  test('enforces origin, node isolation, business scope separation, and secret-free errors', async () => {
    const controllerHome = home();
    const secretValue = 'sk_live_very_secret_token_value_12345';

    expect(normalizeCredentialOrigin('https://api.resend.com/emails')).toBe('https://api.resend.com');

    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred_resend_main',
      endpoint: 'https://api.resend.com/v1',
      protocol: 'api_key',
      provider: 'api',
      account: 'ops@moretea-lab.tech',
      executionNodeId: 'mac-node-1',
      allowedBusinessScopes: ['read', 'draft'],
      confirmAuthorization: true,
    });

    // Authorized read succeeds and never returns secret material.
    const readRes = await executeWithBrokeredCredential({
      controllerHome,
      credentialRef: 'cred_resend_main',
      endpoint: 'https://api.resend.com/domains',
      executionNodeId: 'mac-node-1',
      businessScope: 'read',
      account: 'ops@moretea-lab.tech',
      resolveSecret: () => secretValue,
      execute: (secret, binding) => ({
        headerInjected: secret.startsWith('sk_live_'),
        origin: binding.origin,
      }),
    });
    expect(readRes.result.headerInjected).toBe(true);
    expect(readRes.receipt.credentialMaterialReturned).toBe(false);
    expect(JSON.stringify(readRes)).not.toContain(secretValue);

    // Wrong target origin fails closed.
    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred_resend_main',
        endpoint: 'https://evil.example.com/domains',
        executionNodeId: 'mac-node-1',
        businessScope: 'read',
        resolveSecret: () => secretValue,
        execute: () => 'never',
      }),
    ).rejects.toThrow('CREDENTIAL_TARGET_ORIGIN_MISMATCH');

    // Cross-device execution node fails closed.
    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred_resend_main',
        endpoint: 'https://api.resend.com/domains',
        executionNodeId: 'ios-node-2',
        businessScope: 'read',
        resolveSecret: () => secretValue,
        execute: () => 'never',
      }),
    ).rejects.toThrow('CREDENTIAL_EXECUTION_NODE_MISMATCH');

    // Authentication does not grant unapproved business scopes (e.g. publish/payment).
    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred_resend_main',
        endpoint: 'https://api.resend.com/emails',
        executionNodeId: 'mac-node-1',
        businessScope: 'publish',
        resolveSecret: () => secretValue,
        execute: () => 'never',
      }),
    ).rejects.toThrow('CREDENTIAL_BUSINESS_SCOPE_DENIED');

    // Errors thrown by downstream execution are scrubbed of raw secret material.
    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred_resend_main',
        endpoint: 'https://api.resend.com/emails',
        executionNodeId: 'mac-node-1',
        businessScope: 'draft',
        resolveSecret: () => secretValue,
        execute: (secret) => {
          throw new Error(`HTTP 500 with auth=${secret}`);
        },
      }),
    ).rejects.toThrow('HTTP 500 with auth=[REDACTED_SECRET]');

    // Revocation immediately blocks subsequent use.
    revokeBrokeredCredentialConnection({ controllerHome, credentialRef: 'cred_resend_main' });
    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred_resend_main',
        endpoint: 'https://api.resend.com/domains',
        executionNodeId: 'mac-node-1',
        businessScope: 'read',
        resolveSecret: () => secretValue,
        execute: () => 'never',
      }),
    ).rejects.toThrow('CREDENTIAL_USE_NOT_AUTHORIZED');
  });
});
