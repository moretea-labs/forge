import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assertCredentialUseAuthorized,
  authorizeCredentialUse,
  credentialUseStatus,
  listManagedCredentialAuthorizations,
  refreshCredentialUse,
  revokeCredentialUse,
} from '../../src/runtime/safe-tooling/managed-credential-authorization';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});
function home(): string {
  const value = mkdtempSync(join(tmpdir(), 'forge-credential-auth-'));
  roots.push(value);
  return value;
}

describe('credential use authorization', () => {
  test('requires explicit enrollment and reuses the exact active credential grant', () => {
    const controllerHome = home();
    expect(() =>
      authorizeCredentialUse({
        controllerHome,
        credentialRef: 'cred_alpha',
        endpoint: 'https://api.example.com/v1',
        confirmAuthorization: false,
      }),
    ).toThrow('CREDENTIAL_AUTHORIZATION_CONFIRMATION_REQUIRED');
    const first = authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_alpha',
      endpoint: 'https://api.example.com/v1',
      confirmAuthorization: true,
    });
    const second = authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_alpha',
      endpoint: 'https://api.example.com/v1',
      confirmAuthorization: true,
    });
    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.grant.grantId).toBe(first.grant.grantId);
  });

  test('fails closed for endpoint mismatch, expiry and revoke', () => {
    const controllerHome = home();
    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_alpha',
      endpoint: 'https://api.example.com/v1',
      confirmAuthorization: true,
      expiresInMinutes: 1,
    });
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: 'cred_alpha',
        endpoint: 'https://other.example.com/v1',
      }).authorized,
    ).toBe(false);
    expect(() =>
      assertCredentialUseAuthorized({
        controllerHome,
        credentialRef: 'cred_alpha',
        endpoint: 'https://other.example.com/v1',
      }),
    ).toThrow('CREDENTIAL_USE_NOT_AUTHORIZED');
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: 'cred_alpha',
        endpoint: 'https://api.example.com/v1',
        at: new Date(Date.now() + 120_000),
      }).authorized,
    ).toBe(false);
    expect(revokeCredentialUse({ controllerHome, credentialRef: 'cred_alpha' }).revoked).toBe(true);
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: 'cred_alpha',
        endpoint: 'https://api.example.com/v1',
      }).authorized,
    ).toBe(false);
  });

  test('binds browser password manager authorization to exact origin and account without secret material', () => {
    const controllerHome = home();
    const first = authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_browser_mail',
      endpoint: 'https://accounts.example.com',
      provider: 'browser_password_manager',
      account: 'user@example.com',
      confirmAuthorization: true,
    });
    expect(first.reused).toBe(false);
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: 'cred_browser_mail',
        endpoint: 'https://accounts.example.com',
        provider: 'browser_password_manager',
        account: 'user@example.com',
      }),
    ).toMatchObject({ authorized: true, provider: 'browser_password_manager', accountBound: true });
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: 'cred_browser_mail',
        endpoint: 'https://accounts.example.com',
        provider: 'browser_password_manager',
        account: 'other@example.com',
      }).authorized,
    ).toBe(false);
    const changed = authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_browser_mail',
      endpoint: 'https://accounts.example.com',
      provider: 'browser_password_manager',
      account: 'other@example.com',
      confirmAuthorization: true,
    });
    expect(changed.reused).toBe(false);
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: 'cred_browser_mail',
        endpoint: 'https://accounts.example.com',
        provider: 'browser_password_manager',
        account: 'user@example.com',
      }).authorized,
    ).toBe(false);
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: 'cred_browser_mail',
        endpoint: 'https://accounts.example.com',
        provider: 'browser_password_manager',
        account: 'other@example.com',
      }).authorized,
    ).toBe(true);
    const grant = assertCredentialUseAuthorized({
      controllerHome,
      credentialRef: 'cred_browser_mail',
      endpoint: 'https://accounts.example.com',
      provider: 'browser_password_manager',
    });
    expect(grant.constraints).toMatchObject({
      provider: 'browser_password_manager',
      endpoint: 'https://accounts.example.com',
      account: 'other@example.com',
    });
    expect(JSON.stringify(grant)).not.toContain('password-value');
    expect(revokeCredentialUse({ controllerHome, credentialRef: 'cred_browser_mail' }).revoked).toBe(true);
    expect(() =>
      assertCredentialUseAuthorized({
        controllerHome,
        credentialRef: 'cred_browser_mail',
        endpoint: 'https://accounts.example.com',
        provider: 'browser_password_manager',
      }),
    ).toThrow('CREDENTIAL_USE_NOT_AUTHORIZED');
  });

  test('Forge-owned vault grants are separate from Apple/browser password-manager grants', () => {
    const controllerHome = home();
    const origin = 'https://login.example.test';
    const account = 'owner@example.test';
    const ref = 'credref:v1:synthetic-forge-vault';
    const browser = authorizeCredentialUse({
      controllerHome,
      credentialRef: ref,
      endpoint: origin,
      provider: 'browser_password_manager',
      account,
      confirmAuthorization: true,
    });
    expect(browser.reused).toBe(false);
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: ref,
        endpoint: origin,
        provider: 'forge_local_vault',
        account,
      }).authorized,
    ).toBe(false);
    expect(() =>
      assertCredentialUseAuthorized({
        controllerHome,
        credentialRef: ref,
        endpoint: origin,
        provider: 'forge_local_vault',
        account,
      }),
    ).toThrow('CREDENTIAL_USE_NOT_AUTHORIZED');
    const vault = authorizeCredentialUse({
      controllerHome,
      credentialRef: ref,
      endpoint: origin,
      provider: 'forge_local_vault',
      account,
      confirmAuthorization: true,
    });
    expect(vault.reused).toBe(false);
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: ref,
        endpoint: origin,
        provider: 'forge_local_vault',
        account,
      }).authorized,
    ).toBe(true);
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: ref,
        endpoint: 'https://evil.example.test',
        provider: 'forge_local_vault',
        account,
      }).authorized,
    ).toBe(false);
    expect(
      credentialUseStatus({
        controllerHome,
        credentialRef: ref,
        endpoint: origin,
        provider: 'forge_local_vault',
        account: 'other@example.test',
      }).authorized,
    ).toBe(false);
    expect(() =>
      authorizeCredentialUse({
        controllerHome,
        credentialRef: ref,
        endpoint: origin,
        provider: 'forge_local_vault',
        confirmAuthorization: true,
      }),
    ).toThrow('CREDENTIAL_ACCOUNT_REQUIRED');
    revokeCredentialUse({ controllerHome, credentialRef: ref });
  });

  test('status is metadata-only', () => {
    const controllerHome = home();
    const status = credentialUseStatus({
      controllerHome,
      credentialRef: 'cred_alpha',
      endpoint: 'https://api.example.com/v1',
    });
    const serialized = JSON.stringify(status);
    expect(status.authorized).toBe(false);
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('token');
    expect(serialized).not.toContain('apiKey');
  });

  test('lists active and inactive credential authorizations with filters and no secret material', () => {
    const controllerHome = home();
    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred-list-api',
      endpoint: 'https://api.vercel.com',
      provider: 'api',
      confirmAuthorization: true,
      expiresInMinutes: 30,
    });
    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred-list-vault',
      endpoint: 'https://appstoreconnect.apple.com',
      provider: 'forge_local_vault',
      account: 'dev@example.com',
      confirmAuthorization: true,
      expiresInMinutes: 30,
    });
    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred-list-revoked',
      endpoint: 'https://revoked.example.com',
      provider: 'browser_password_manager',
      account: 'old@example.com',
      confirmAuthorization: true,
      expiresInMinutes: 30,
    });
    revokeCredentialUse({ controllerHome, credentialRef: 'cred-list-revoked' });

    const active = listManagedCredentialAuthorizations({ controllerHome });
    expect(active.map((row) => row.credentialRef)).toEqual(['cred-list-api', 'cred-list-vault']);
    expect(active.every((row) => row.status === 'active')).toBe(true);

    const vaultOnly = listManagedCredentialAuthorizations({
      controllerHome,
      provider: 'forge_local_vault',
      account: 'dev@example.com',
    });
    expect(vaultOnly).toHaveLength(1);
    expect(vaultOnly[0]).toMatchObject({
      credentialRef: 'cred-list-vault',
      provider: 'forge_local_vault',
      endpoint: 'https://appstoreconnect.apple.com',
      accountBound: true,
      account: 'dev@example.com',
      status: 'active',
    });

    const withInactive = listManagedCredentialAuthorizations({ controllerHome, includeInactive: true });
    expect(withInactive.some((row) => row.credentialRef === 'cred-list-revoked' && row.status === 'revoked')).toBe(
      true,
    );
  });

  test('refreshes an active credential grant and fails closed on revoked grants', () => {
    const controllerHome = home();
    const initial = authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred-refresh-1',
      endpoint: 'https://appstoreconnect.apple.com',
      provider: 'forge_local_vault',
      account: 'dev@example.com',
      confirmAuthorization: true,
      expiresInMinutes: 10,
    });

    const refreshed = refreshCredentialUse({
      controllerHome,
      credentialRef: 'cred-refresh-1',
      endpoint: 'https://appstoreconnect.apple.com',
      provider: 'forge_local_vault',
      account: 'dev@example.com',
      expiresInMinutes: 60,
    });
    expect(refreshed.refreshed).toBe(true);
    expect(refreshed.previousGrantId).toBe(initial.grant.grantId);
    expect(refreshed.grant.grantId).not.toBe(initial.grant.grantId);

    revokeCredentialUse({ controllerHome, credentialRef: 'cred-refresh-1' });
    expect(() =>
      refreshCredentialUse({
        controllerHome,
        credentialRef: 'cred-refresh-1',
        endpoint: 'https://appstoreconnect.apple.com',
        provider: 'forge_local_vault',
        account: 'dev@example.com',
        expiresInMinutes: 60,
      }),
    ).toThrow('CREDENTIAL_USE_NOT_AUTHORIZED');
  });
});
