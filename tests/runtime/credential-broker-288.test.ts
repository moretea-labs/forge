import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enrollBrokeredCredentialConnection,
  executeWithBrokeredCredential,
  listBrokeredCredentialConnections,
  normalizeCredentialOrigin,
  readBrokeredCredentialBinding,
  refreshBrokeredCredentialConnection,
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

  test('supports multi-account metadata listing, direct-API preference, TOTP/MFA/CAPTCHA gates, and blocks result secret leaks (#744 P0-03)', async () => {
    const controllerHome = home();
    const apiSecret = 'sk_test_direct_api_secret_987654';
    const totpCode = '482910';

    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:resend:acct-a',
      endpoint: 'https://api.resend.com/v1',
      protocol: 'api_key',
      provider: 'api',
      account: 'a@moretea-lab.tech',
      executionNodeId: 'mac-node-1',
      allowedBusinessScopes: ['read', 'publish'],
      confirmAuthorization: true,
    });
    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:totp:apple-id',
      endpoint: 'https://appleid.apple.com',
      protocol: 'totp',
      provider: 'forge_local_vault',
      account: 'dev@moretea-lab.tech',
      executionNodeId: 'mac-node-1',
      allowedBusinessScopes: ['read'],
      confirmAuthorization: true,
    });

    const allActive = listBrokeredCredentialConnections(controllerHome);
    expect(allActive.map((item) => item.credentialRef)).toEqual(['cred:resend:acct-a', 'cred:totp:apple-id']);
    expect(allActive.every((item) => item.status === 'active')).toBe(true);
    expect(listBrokeredCredentialConnections(controllerHome, { protocol: 'totp' }).length).toBe(1);

    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred:resend:acct-a',
        endpoint: 'https://api.resend.com/domains',
        executionNodeId: 'mac-node-1',
        businessScope: 'read',
        executionChannel: 'browser_fallback',
        resolveSecret: () => apiSecret,
        execute: () => ({ ok: true }),
      }),
    ).rejects.toThrow('CREDENTIAL_DIRECT_API_PREFERRED');

    const justifiedFallback = await executeWithBrokeredCredential({
      controllerHome,
      credentialRef: 'cred:resend:acct-a',
      endpoint: 'https://api.resend.com/domains',
      executionNodeId: 'mac-node-1',
      businessScope: 'read',
      executionChannel: 'browser_fallback',
      browserFallbackReason: 'Domain verification UI flow has no REST endpoint',
      resolveSecret: () => apiSecret,
      execute: () => ({ ok: true }),
    });
    expect(justifiedFallback.receipt.executionChannel).toBe('browser_fallback');

    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred:resend:acct-a',
        endpoint: 'https://api.resend.com/emails',
        executionNodeId: 'mac-node-1',
        businessScope: 'publish',
        resolveSecret: () => apiSecret,
        execute: () => ({ sent: true }),
      }),
    ).rejects.toThrow('CREDENTIAL_HUMAN_APPROVAL_REQUIRED');

    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred:totp:apple-id',
        endpoint: 'https://appleid.apple.com/auth',
        executionNodeId: 'mac-node-1',
        businessScope: 'read',
        challengeState: 'captcha_required',
        resolveSecret: () => totpCode,
        execute: () => ({ filled: true }),
      }),
    ).rejects.toThrow('CREDENTIAL_CHALLENGE_HANDOFF_REQUIRED');

    const totpApproved = await executeWithBrokeredCredential({
      controllerHome,
      credentialRef: 'cred:totp:apple-id',
      endpoint: 'https://appleid.apple.com/auth',
      executionNodeId: 'mac-node-1',
      businessScope: 'read',
      challengeState: 'mfa_required',
      humanApprovalConfirmed: true,
      resolveSecret: () => totpCode,
      execute: (code) => ({ verified: code.length === 6 }),
    });
    expect(totpApproved.result.verified).toBe(true);
    expect(totpApproved.receipt.protocol).toBe('totp');

    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred:resend:acct-a',
        endpoint: 'https://api.resend.com/domains',
        executionNodeId: 'mac-node-1',
        businessScope: 'read',
        resolveSecret: () => apiSecret,
        execute: (secret) => ({ leakedHeader: `Bearer ${secret}` }),
      }),
    ).rejects.toThrow('CREDENTIAL_SECRET_LEAK_BLOCKED');

    revokeBrokeredCredentialConnection({ controllerHome, credentialRef: 'cred:resend:acct-a' });
    expect(listBrokeredCredentialConnections(controllerHome).map((i) => i.credentialRef)).toEqual([
      'cred:totp:apple-id',
    ]);
    const withInactive = listBrokeredCredentialConnections(controllerHome, { includeInactive: true });
    expect(withInactive.find((i) => i.credentialRef === 'cred:resend:acct-a')?.status).toBe('inactive');
  });

  test('verifies restart reuse, grant refresh/revocation, MFA handoff resume, and zero secret persistence (#288)', async () => {
    const controllerHome = home();
    const secretToken = 'sk_live_restart_refresh_99887766';

    const enrolled = enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:github:release-bot',
      endpoint: 'https://api.github.com/repos/moretea-labs/forge',
      protocol: 'oauth2',
      provider: 'api',
      account: 'release-bot@moretea-lab.tech',
      executionNodeId: 'mac-studio-primary',
      allowedBusinessScopes: ['read', 'write'],
      confirmAuthorization: true,
      expiresInMinutes: 30,
    });

    // Restart reuse: fresh read from persisted SQLite store reuses exact binding & grant without re-enrollment.
    const reloaded = readBrokeredCredentialBinding(controllerHome, 'cred:github:release-bot');
    expect(reloaded?.grantId).toBe(enrolled.value.grantId);
    expect(reloaded?.origin).toBe('https://api.github.com');

    const beforeRefresh = await executeWithBrokeredCredential({
      controllerHome,
      credentialRef: 'cred:github:release-bot',
      endpoint: 'https://api.github.com/user',
      executionNodeId: 'mac-studio-primary',
      businessScope: 'read',
      account: 'release-bot@moretea-lab.tech',
      resolveSecret: () => secretToken,
      execute: (secret) => ({ authenticated: secret.length > 0 }),
    });
    expect(beforeRefresh.receipt.grantId).toBe(enrolled.value.grantId);
    expect(beforeRefresh.receipt.credentialMaterialReturned).toBe(false);

    // Cross-node refresh fails closed.
    expect(() =>
      refreshBrokeredCredentialConnection({
        controllerHome,
        credentialRef: 'cred:github:release-bot',
        executionNodeId: 'linux-worker-2',
        expiresInMinutes: 60,
      }),
    ).toThrow('CREDENTIAL_EXECUTION_NODE_MISMATCH');

    // Authorized refresh rotates grantId, increments refreshCount, and preserves origin/account/scopes.
    const refreshed = refreshBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:github:release-bot',
      executionNodeId: 'mac-studio-primary',
      expiresInMinutes: 120,
      reason: 'scheduled token rotation',
    });
    expect(refreshed.previousGrantId).toBe(enrolled.value.grantId);
    expect(refreshed.grantId).not.toBe(enrolled.value.grantId);
    expect(refreshed.refreshCount).toBe(1);
    expect(refreshed.binding.origin).toBe('https://api.github.com');
    expect(refreshed.binding.allowedBusinessScopes).toEqual(['read', 'write']);

    // MFA handoff blocks without human approval, then resumes cleanly on the exact same binding once approved.
    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred:github:release-bot',
        endpoint: 'https://api.github.com/repos/moretea-labs/forge/releases',
        executionNodeId: 'mac-studio-primary',
        businessScope: 'write',
        account: 'release-bot@moretea-lab.tech',
        challengeState: 'mfa_required',
        resolveSecret: () => secretToken,
        execute: () => ({ created: true }),
      }),
    ).rejects.toThrow('CREDENTIAL_CHALLENGE_HANDOFF_REQUIRED');

    const resumed = await executeWithBrokeredCredential({
      controllerHome,
      credentialRef: 'cred:github:release-bot',
      endpoint: 'https://api.github.com/repos/moretea-labs/forge/releases',
      executionNodeId: 'mac-studio-primary',
      businessScope: 'write',
      account: 'release-bot@moretea-lab.tech',
      challengeState: 'mfa_required',
      humanApprovalConfirmed: true,
      resolveSecret: () => secretToken,
      execute: () => ({ created: true, releaseTag: 'v1.9.0' }),
    });
    expect(resumed.result.created).toBe(true);
    expect(resumed.receipt.grantId).toBe(refreshed.grantId);

    // Verify no secret material leaked into persisted binding, listing metadata, or receipts.
    const persisted = readBrokeredCredentialBinding(controllerHome, 'cred:github:release-bot');
    const listed = listBrokeredCredentialConnections(controllerHome, { includeInactive: true });
    expect(JSON.stringify({ persisted, listed, resumed })).not.toContain(secretToken);

    // Revocation blocks both subsequent execution and refresh (cannot resurrect via refresh).
    revokeBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:github:release-bot',
      reason: 'user revoked connection',
    });
    expect(() =>
      refreshBrokeredCredentialConnection({
        controllerHome,
        credentialRef: 'cred:github:release-bot',
        executionNodeId: 'mac-studio-primary',
        expiresInMinutes: 60,
      }),
    ).toThrow('CREDENTIAL_USE_NOT_AUTHORIZED');
  });
});
