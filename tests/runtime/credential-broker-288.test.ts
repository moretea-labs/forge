import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  executeBrokeredHttpApiConnector,
  type HttpApiConnectorConfig,
} from '../../src/runtime/plugins/http-api-connector';
import { listUserRequests } from '../../packages/kernel/identity/api/index';
import {
  clearGoogleAuthCachesForTest,
  pluginStateFromGoogleAuth,
  resolveGoogleAuth,
  resolveGoogleReadinessMode,
} from '../../src/runtime/plugins/google-shared';
import {
  GoogleCredentialStoreError,
  isMacKeychainLockedError,
  readStoredGoogleCredentialWithStatus,
  readStoredGoogleRefreshToken,
  setGoogleCredentialStoreAdapterForTest,
} from '../../src/runtime/safe-tooling/google-credential-store';
import {
  buildUnattendedCredentialHandoff,
  enrollBrokeredCredentialConnection,
  executeWithBrokeredCredential,
  listBrokeredCredentialConnections,
  recordUnattendedCredentialHandoff,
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

  test('bridges HTTP API connector through brokered credential enforcement and secret-free receipts', async () => {
    const controllerHome = home();
    const apiToken = 'forge-secret-http-broker-token-9911';
    const connector: HttpApiConnectorConfig = {
      connectorId: 'vercel-ops',
      displayName: 'Vercel Ops Connector',
      kind: 'rest',
      allowedOrigins: ['https://api.vercel.com'],
      endpoints: {
        listDeployments: {
          id: 'listDeployments',
          method: 'GET',
          pathTemplate: '/v6/deployments',
          scope: 'read',
          idempotent: true,
        },
        promoteRelease: {
          id: 'promoteRelease',
          method: 'POST',
          pathTemplate: '/v10/deployments/{id}/promote',
          scope: 'publish',
          idempotent: false,
          requireIdempotencyKey: true,
        },
      },
    };

    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:vercel:prod-ops',
      endpoint: 'https://api.vercel.com',
      protocol: 'api_key',
      executionNodeId: 'mac-studio-primary',
      allowedBusinessScopes: ['read', 'publish'],
      confirmAuthorization: true,
      expiresInMinutes: 60,
    });

    let capturedAuthHeader = '';
    const okFetch = async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      capturedAuthHeader = headers.get('authorization') ?? '';
      return new Response(JSON.stringify({ deployments: [{ id: 'dpl_123' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const readRes = await executeBrokeredHttpApiConnector(connector, {
      controllerHome,
      credentialRef: 'cred:vercel:prod-ops',
      executionNodeId: 'mac-studio-primary',
      endpointId: 'listDeployments',
      baseOrigin: 'https://api.vercel.com',
      resolveSecret: () => apiToken,
      fetchImpl: okFetch,
    });

    expect(capturedAuthHeader).toBe(`Bearer ${apiToken}`);
    expect(readRes.result.status).toBe(200);
    expect(readRes.receipt.credentialMaterialReturned).toBe(false);
    expect(readRes.receipt.businessScope).toBe('read');
    expect(JSON.stringify(readRes)).not.toContain(apiToken);

    // High-risk publish scope requires explicit human approval even when authorized on the binding.
    await expect(
      executeBrokeredHttpApiConnector(connector, {
        controllerHome,
        credentialRef: 'cred:vercel:prod-ops',
        executionNodeId: 'mac-studio-primary',
        endpointId: 'promoteRelease',
        baseOrigin: 'https://api.vercel.com',
        pathParams: { id: 'dpl_123' },
        idempotencyKey: 'idem-promote-1',
        resolveSecret: () => apiToken,
        fetchImpl: okFetch,
      }),
    ).rejects.toThrow('CREDENTIAL_HUMAN_APPROVAL_REQUIRED');

    // Secret echoed back by upstream must be blocked before returning to caller/model.
    await expect(
      executeBrokeredHttpApiConnector(connector, {
        controllerHome,
        credentialRef: 'cred:vercel:prod-ops',
        executionNodeId: 'mac-studio-primary',
        endpointId: 'listDeployments',
        baseOrigin: 'https://api.vercel.com',
        resolveSecret: () => apiToken,
        fetchImpl: async () =>
          new Response(JSON.stringify({ echoed: apiToken }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      }),
    ).rejects.toThrow('Blocked response because raw secret material was echoed in response payload.');
  });
});

describe('Unattended credential resilience (#288)', () => {
  afterEach(() => {
    setGoogleCredentialStoreAdapterForTest(undefined);
  });

  test('auto-refreshes active grants approaching expiry during unattended execution without resurrecting revoked grants', async () => {
    const controllerHome = home();
    const secretToken = 'forge-secret-unattended-sliding-4455';

    const enrolled = enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:unattended:cron-sync',
      endpoint: 'https://api.github.com',
      protocol: 'api_key',
      executionNodeId: 'mac-studio-primary',
      allowedBusinessScopes: ['read'],
      confirmAuthorization: true,
      expiresInMinutes: 5,
      autoRefreshEnabled: true,
      autoRefreshWindowMinutes: 10,
      autoRefreshTtlMinutes: 90,
    });

    const run = await executeWithBrokeredCredential({
      controllerHome,
      credentialRef: 'cred:unattended:cron-sync',
      endpoint: 'https://api.github.com/repos/moretea-labs/forge',
      executionNodeId: 'mac-studio-primary',
      businessScope: 'read',
      resolveSecret: () => secretToken,
      execute: (_secret, binding) => ({ ok: true, refreshCount: binding.refreshCount }),
    });

    expect(run.receipt.grantRefreshed).toBe(true);
    expect(run.receipt.grantId).not.toBe(enrolled.value.grantId);
    expect(run.result.refreshCount).toBe(1);
    expect(readBrokeredCredentialBinding(controllerHome, 'cred:unattended:cron-sync')?.refreshCount).toBe(1);

    // Revoking immediately blocks unattended execution even when autoRefreshEnabled is true.
    revokeBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:unattended:cron-sync',
      reason: 'revoked by user',
    });
    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred:unattended:cron-sync',
        endpoint: 'https://api.github.com/repos/moretea-labs/forge',
        executionNodeId: 'mac-studio-primary',
        businessScope: 'read',
        resolveSecret: () => secretToken,
        execute: () => ({ ok: true }),
      }),
    ).rejects.toThrow('CREDENTIAL_USE_NOT_AUTHORIZED');
  });

  test('distinguishes macOS Keychain lock from missing token and builds secret-free inbox handoff signals', () => {
    expect(isMacKeychainLockedError({ status: 36 })).toBe(true);
    expect(
      isMacKeychainLockedError({ stderr: 'security: SecKeychainSearchCopyNext: User interaction is not allowed.' }),
    ).toBe(true);
    expect(
      isMacKeychainLockedError({ status: 44, stderr: 'The specified item could not be found in the keychain.' }),
    ).toBe(false);

    setGoogleCredentialStoreAdapterForTest({
      available: () => true,
      read: (service, kind = 'refresh-token') => {
        throw new GoogleCredentialStoreError(
          'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED',
          service,
          kind,
          'Keychain is locked while Mac is asleep.',
        );
      },
      write: () => {},
    });

    const status = readStoredGoogleCredentialWithStatus('gmail', 'refresh-token');
    expect(status).toEqual({
      status: 'keychain_locked',
      service: 'gmail',
      kind: 'refresh-token',
      errorCode: 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED',
    });

    let caught: unknown;
    try {
      readStoredGoogleRefreshToken('gmail');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GoogleCredentialStoreError);

    const keychainHandoff = buildUnattendedCredentialHandoff(caught, {
      credentialRef: 'cred:google:gmail-primary',
      origin: 'https://gmail.googleapis.com',
    });
    expect(keychainHandoff?.actionRequired).toBe('login');
    expect(keychainHandoff?.reason).toBe('GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED');

    const mfaHandoff = buildUnattendedCredentialHandoff(new Error('CREDENTIAL_CHALLENGE_HANDOFF_REQUIRED'), {
      credentialRef: 'cred:apple:asc',
    });
    expect(mfaHandoff?.actionRequired).toBe('login');
    expect(mfaHandoff?.requestKind).toBe('user_action_request');

    const approvalHandoff = buildUnattendedCredentialHandoff(new Error('CREDENTIAL_HUMAN_APPROVAL_REQUIRED'), {
      credentialRef: 'cred:vercel:prod',
      businessScope: 'publish',
    });
    expect(approvalHandoff?.actionRequired).toBe('grant_permission');
    expect(approvalHandoff?.requestKind).toBe('user_decision_request');
  });

  test('auto-records deduplicated secret-free rh_inbox UserRequests on unattended credential blocks', async () => {
    const controllerHome = home();
    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'google:gmail:autopilot',
      endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/messages',
      protocol: 'oauth2',
      executionNodeId: 'node-mac-1',
      allowedBusinessScopes: ['read', 'publish'],
      mfaOrHumanGateRequiredForHighRisk: true,
      confirmAuthorization: true,
      expiresInMinutes: 60,
    });

    const secret = 'oauth-super-secret-value-999';
    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'google:gmail:autopilot',
        endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/messages',
        executionNodeId: 'node-mac-1',
        businessScope: 'read',
        challengeState: 'mfa_required',
        recordInboxHandoffOnBlock: true,
        resolveSecret: () => secret,
        execute: () => 'never',
      }),
    ).rejects.toThrow('CREDENTIAL_CHALLENGE_HANDOFF_REQUIRED');

    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'google:gmail:autopilot',
        endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/messages',
        executionNodeId: 'node-mac-1',
        businessScope: 'read',
        challengeState: 'mfa_required',
        recordInboxHandoffOnBlock: true,
        resolveSecret: () => secret,
        execute: () => 'never',
      }),
    ).rejects.toThrow('CREDENTIAL_CHALLENGE_HANDOFF_REQUIRED');

    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'google:gmail:autopilot',
        endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/messages',
        executionNodeId: 'node-mac-1',
        businessScope: 'read',
        recordInboxHandoffOnBlock: true,
        resolveSecret: () => {
          throw new GoogleCredentialStoreError(
            'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED',
            'gmail',
            'refresh-token',
            'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED: User interaction is not allowed.',
          );
        },
        execute: () => 'never',
      }),
    ).rejects.toThrow('GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED');

    const requests = listUserRequests(controllerHome);
    expect(requests.length).toBe(2);
    expect(requests.some((req) => req.presentation?.reason === 'CREDENTIAL_CHALLENGE_HANDOFF_REQUIRED')).toBe(true);
    expect(requests.some((req) => req.presentation?.reason === 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED')).toBe(true);
    expect(JSON.stringify(requests)).not.toContain(secret);

    const direct = recordUnattendedCredentialHandoff(controllerHome, new Error('CREDENTIAL_HUMAN_APPROVAL_REQUIRED'), {
      credentialRef: 'google:gmail:autopilot',
      origin: 'https://gmail.googleapis.com',
      businessScope: 'publish',
    });
    expect(direct?.kind).toBe('user_decision_request');
    expect(direct?.actionRequired).toBe('grant_permission');
  });

  test('surfaces keychain_locked readiness in resolveGoogleAuth and records an inbox handoff request', () => {
    const controllerHome = home();
    clearGoogleAuthCachesForTest();
    const savedEnv = {
      FORGE_GMAIL_ACCESS_TOKEN: process.env.FORGE_GMAIL_ACCESS_TOKEN,
      FORGE_GOOGLE_WORKSPACE_ACCESS_TOKEN: process.env.FORGE_GOOGLE_WORKSPACE_ACCESS_TOKEN,
      FORGE_GOOGLE_ACCESS_TOKEN: process.env.FORGE_GOOGLE_ACCESS_TOKEN,
      FORGE_GMAIL_REFRESH_TOKEN: process.env.FORGE_GMAIL_REFRESH_TOKEN,
      FORGE_GOOGLE_WORKSPACE_REFRESH_TOKEN: process.env.FORGE_GOOGLE_WORKSPACE_REFRESH_TOKEN,
      FORGE_GOOGLE_REFRESH_TOKEN: process.env.FORGE_GOOGLE_REFRESH_TOKEN,
    };
    for (const key of Object.keys(savedEnv)) {
      delete process.env[key];
    }

    setGoogleCredentialStoreAdapterForTest({
      available: () => true,
      read: () => {
        throw new GoogleCredentialStoreError(
          'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED',
          'gmail',
          'refresh-token',
          'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED: macOS Login Keychain is locked.',
        );
      },
      write: () => {},
    });

    try {
      const config = { schemaVersion: 1 as const, enabled: true, provider: 'google-workspace' as const };
      const auth = resolveGoogleAuth('gmail', config, { controllerHome });
      expect(auth.ready).toBe(false);
      expect(auth.keychainLocked).toBe(true);
      expect(resolveGoogleReadinessMode(config, auth)).toBe('keychain_locked');
      const state = pluginStateFromGoogleAuth(config, auth);
      expect(state.health.details?.userFacingStatus).toBe('keychain locked');

      const requests = listUserRequests(controllerHome);
      expect(requests.length).toBe(1);
      expect(requests[0]?.actionRequired).toBe('login');
      expect(requests[0]?.presentation?.reason).toBe('GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED');
    } finally {
      setGoogleCredentialStoreAdapterForTest(undefined);
      clearGoogleAuthCachesForTest();
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
