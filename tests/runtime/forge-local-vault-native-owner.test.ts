import { afterEach, describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attachForgeLocalVaultNativeOwner,
  fillForgeVaultPasswordInComputer,
  inspectForgeLocalVaultOwnerStatus,
  lockAllForgeVaultComputerSessions,
} from '../../src/runtime/safe-tooling/forge-local-vault-computer';
import {
  createForgeLocalVaultNativeOwner,
  ForgeLocalVaultOwnerError,
  generateRfc6238Totp,
  readForgeVaultKeychainMasterKey,
} from '../../src/runtime/safe-tooling/forge-local-vault-native-owner';
import {
  authorizeCredentialUse,
  revokeCredentialUse,
} from '../../src/runtime/safe-tooling/managed-credential-authorization';
import {
  enrollBrokeredCredentialConnection,
  executeWithBrokeredCredential,
} from '../../src/runtime/safe-tooling/brokered-connection-authorization';

const dirs: string[] = [];
afterEach(() => {
  lockAllForgeVaultComputerSessions();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

function writeEncryptedVaultRecord(
  vaultDir: string,
  key: Buffer,
  entry: { kind: 'password' | 'totp_seed' | 'api_token'; origin: string; account: string; secret: string },
): string {
  const id = randomUUID();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`forge-local-vault-v1:${id}`));
  const now = new Date().toISOString();
  const plaintext = Buffer.from(JSON.stringify({ ...entry, id, createdAt: now, updatedAt: now }), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const envelope = {
    schemaVersion: 1,
    id,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  };
  const filePath = join(vaultDir, `record-${id}.json`);
  writeFileSync(filePath, JSON.stringify(envelope), { mode: 0o600 });
  return id;
}

function makeMockPage(origin: string, initialAccount = '') {
  const values: Record<string, string> = {
    '#account': initialAccount,
    '#password': '',
    '#otp': '',
  };
  const fills: Array<{ selector: string; value: string }> = [];
  return {
    values,
    fills,
    page: {
      url: () => `${origin}/login`,
      async evaluate<T>(_fn: (...args: unknown[]) => unknown, input: unknown): Promise<T> {
        const params = input as { selector: string; kind: 'account' | 'password' | 'otp'; account?: string };
        const value = values[params.selector] ?? '';
        const exists = Object.hasOwn(values, params.selector);
        return {
          count: exists ? 1 : 0,
          kindValid: exists,
          actionable: exists,
          filled: value.length > 0,
          matches: params.kind === 'account' && value.trim() === (params.account ?? ''),
        } as T;
      },
      async fill(selector: string, value: string): Promise<void> {
        fills.push({ selector, value });
        values[selector] = value;
      },
    },
  };
}

describe('ForgeLocalVaultNativeOwner (#288)', () => {
  test('generates standard RFC 6238 SHA-1 6-digit TOTP codes', () => {
    // Official RFC 6238 SHA-1 test vector: ASCII "12345678901234567890" -> base32 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
    const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    // At t = 59s, RFC 6238 8-digit vector is 94287082 -> 6-digit is 287082
    expect(generateRfc6238Totp(seed, { timestampMs: 59 * 1000, digits: 6 })).toBe('287082');
    expect(generateRfc6238Totp(seed, { timestampMs: 59 * 1000, digits: 8 })).toBe('94287082');
  });

  test('distinguishes macOS Keychain locked (exit 36) from uninitialized (exit 44)', () => {
    expect(() =>
      readForgeVaultKeychainMasterKey({
        platform: 'darwin',
        runner: () => ({
          status: 36,
          stdout: '',
          stderr: 'User interaction is not allowed.',
          error: undefined,
          signal: null,
        }),
      }),
    ).toThrow(ForgeLocalVaultOwnerError);
    try {
      readForgeVaultKeychainMasterKey({
        platform: 'darwin',
        runner: () => ({
          status: 36,
          stdout: '',
          stderr: 'errSecInteractionNotAllowed',
          error: undefined,
          signal: null,
        }),
      });
    } catch (err) {
      expect((err as ForgeLocalVaultOwnerError).code).toBe('VAULT_KEYCHAIN_LOCKED');
    }
    try {
      readForgeVaultKeychainMasterKey({
        platform: 'darwin',
        runner: () => ({ status: 44, stdout: '', stderr: '', error: undefined, signal: null }),
      });
    } catch (err) {
      expect((err as ForgeLocalVaultOwnerError).code).toBe('VAULT_NOT_INITIALIZED');
    }
  });

  test('unlocks with bounded TTL, fills authorized password via Computer bridge, and returns zero secrets', async () => {
    if (process.platform !== 'darwin') return;
    const controllerHome = tempDir('forge-vault-ctrl-');
    const vaultDir = tempDir('forge-vault-dir-');
    const masterKey = randomBytes(32);
    const origin = 'https://appstoreconnect.apple.com';
    const account = 'dev@moretea.test';
    const secretPassword = 'ultra-secret-password-9988';
    const secretTotp = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    writeEncryptedVaultRecord(vaultDir, masterKey, { kind: 'password', origin, account, secret: secretPassword });
    writeEncryptedVaultRecord(vaultDir, masterKey, { kind: 'totp_seed', origin, account, secret: secretTotp });

    let clock = 1_700_000_000_000;
    const owner = createForgeLocalVaultNativeOwner({
      vaultDirectory: vaultDir,
      keyProvider: () => Buffer.from(masterKey),
      now: () => clock,
      defaultTtlMs: 60_000,
    });
    const detach = attachForgeLocalVaultNativeOwner(controllerHome, owner);
    expect(inspectForgeLocalVaultOwnerStatus(controllerHome)).toEqual({
      nativeOwnerAttached: true,
      unlocked: false,
      secretMaterialReturned: false,
    });

    owner.unlock({ ttlMs: 60_000 });
    expect(inspectForgeLocalVaultOwnerStatus(controllerHome).unlocked).toBe(true);
    expect(owner.listMetadata()).toHaveLength(2);
    expect(JSON.stringify(owner.listMetadata())).not.toContain(secretPassword);

    authorizeCredentialUse({
      controllerHome,
      credentialRef: 'cred_vault_asc',
      endpoint: origin,
      provider: 'forge_local_vault',
      account,
      confirmAuthorization: true,
      expiresInMinutes: 30,
    });

    const mock = makeMockPage(origin);
    const receipt = await fillForgeVaultPasswordInComputer({
      controllerHome,
      credentialRef: 'cred_vault_asc',
      origin,
      account,
      selector: '#password',
      usernameSelector: '#account',
      page: mock.page,
      browserProvider: 'playwright',
    });

    expect(receipt).toMatchObject({
      fillDispatched: true,
      accountFieldFilled: true,
      passwordFieldFilled: true,
      formSubmitted: false,
      loginVerified: false,
      credentialMaterialReturned: false,
    });
    expect(JSON.stringify(receipt)).not.toContain(secretPassword);
    expect(mock.values['#account']).toBe(account);
    expect(mock.values['#password']).toBe(secretPassword);

    // TOTP local fill
    const otpReceipt = await owner.fillAuthorizedTotpForm({
      credentialRef: 'cred_vault_asc',
      origin,
      account,
      otpSelector: '#otp',
      page: mock.page,
      verifyCanonicalGrant: () => ({ authorized: true }),
      timestampMs: 59 * 1000,
    });
    expect(otpReceipt).toEqual({
      fillDispatched: true,
      otpFieldFilled: true,
      formSubmitted: false,
      secretMaterialReturned: false,
    });
    expect(mock.values['#otp']).toBe('287082');

    // TTL expiry automatically locks the session
    clock += 61_000;
    expect(owner.isUnlocked()).toBe(false);
    expect(inspectForgeLocalVaultOwnerStatus(controllerHome).unlocked).toBe(false);

    revokeCredentialUse({ controllerHome, credentialRef: 'cred_vault_asc' });
    detach();
  });

  test('consumes api_token locally through executeWithBrokeredCredential with secret-free receipt', async () => {
    const controllerHome = tempDir('forge-vault-api-ctrl-');
    const vaultDir = tempDir('forge-vault-api-dir-');
    const masterKey = randomBytes(32);
    const origin = 'https://api.vercel.com';
    const account = 'moretea-studio';
    const vercelToken = 'vercel_live_secret_token_xyz';
    writeEncryptedVaultRecord(vaultDir, masterKey, { kind: 'api_token', origin, account, secret: vercelToken });

    const owner = createForgeLocalVaultNativeOwner({
      vaultDirectory: vaultDir,
      keyProvider: () => Buffer.from(masterKey),
    });
    owner.unlock();

    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred_vercel_api',
      endpoint: origin,
      protocol: 'api_key',
      provider: 'api',
      account,
      executionNodeId: 'mac-local',
      allowedBusinessScopes: ['read', 'write'],
      confirmAuthorization: true,
      expiresInMinutes: 60,
    });

    let seenHeader = '';
    const outcome = await executeWithBrokeredCredential({
      controllerHome,
      credentialRef: 'cred_vercel_api',
      endpoint: origin,
      executionNodeId: 'mac-local',
      businessScope: 'write',
      account,
      resolveSecret: () => owner.consumeAuthorizedApiToken({ origin, account }, (token) => token),
      execute: (secret) => {
        seenHeader = `Bearer ${secret}`;
        return { deployed: true };
      },
    });

    expect(seenHeader).toBe(`Bearer ${vercelToken}`);
    expect(outcome.result).toEqual({ deployed: true });
    expect(outcome.receipt.credentialMaterialReturned).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain(vercelToken);
    owner.lock();
  });

  test('autoRenewFromKeychain recovers unlock across startup and TTL expiry while honoring manual lock and Keychain lock', async () => {
    const vaultDir = tempDir('forge-vault-autorenew-dir-');
    const masterKey = randomBytes(32);
    let clock = 1_700_000_000_000;
    let keychainLocked = false;
    let keyReads = 0;

    const owner = createForgeLocalVaultNativeOwner({
      vaultDirectory: vaultDir,
      keyProvider: () => {
        keyReads++;
        if (keychainLocked) throw new ForgeLocalVaultOwnerError('VAULT_KEYCHAIN_LOCKED');
        return Buffer.from(masterKey);
      },
      now: () => clock,
      defaultTtlMs: 60_000,
      autoRenewFromKeychain: true,
    });

    // Initial check auto-unlocks from macOS Keychain when unlocked
    expect(owner.isUnlocked()).toBe(true);
    expect(keyReads).toBe(1);

    // TTL expiry auto-renews seamlessly from Keychain
    clock += 61_000;
    expect(owner.isUnlocked()).toBe(true);
    expect(keyReads).toBe(2);

    // If Keychain locks (e.g. screen lock), auto-renew fails closed
    keychainLocked = true;
    clock += 61_000;
    expect(owner.isUnlocked()).toBe(false);

    // Once Keychain unlocks again, auto-renew resumes
    keychainLocked = false;
    expect(owner.isUnlocked()).toBe(true);

    // Explicit manual lock prevents auto-renew until explicit unlock()
    owner.lock();
    expect(owner.isUnlocked()).toBe(false);
    owner.unlock({ ttlMs: 60_000 });
    expect(owner.isUnlocked()).toBe(true);
    owner.lock();
  });

  test('replaceExisting allows overwriting an already-filled password field while default remains fail-closed', async () => {
    if (process.platform !== 'darwin') return;
    const controllerHome = tempDir('forge-vault-replace-ctrl-');
    const vaultDir = tempDir('forge-vault-replace-dir-');
    const masterKey = randomBytes(32);
    const origin = 'https://graph.qq.com';
    const account = 'user@qq.test';
    const updatedValue = 'new-valid-secret-999';
    writeEncryptedVaultRecord(vaultDir, masterKey, {
      kind: 'password',
      origin,
      account,
      secret: updatedValue,
    });

    const owner = createForgeLocalVaultNativeOwner({
      vaultDirectory: vaultDir,
      keyProvider: () => Buffer.from(masterKey),
      autoRenewFromKeychain: true,
    });
    const detach = attachForgeLocalVaultNativeOwner(controllerHome, owner);
    const ref = 'vault_replace_test';
    authorizeCredentialUse({
      controllerHome,
      credentialRef: ref,
      endpoint: origin,
      provider: 'forge_local_vault',
      account,
      confirmAuthorization: true,
      expiresInMinutes: 30,
    });

    const mock = makeMockPage(origin, account);
    mock.values['#password'] = 'stale-wrong-password';

    await expect(
      fillForgeVaultPasswordInComputer({
        controllerHome,
        credentialRef: ref,
        origin,
        account,
        selector: '#password',
        usernameSelector: '#account',
        page: mock.page,
        browserProvider: 'macos-apple-events',
      }),
    ).rejects.toMatchObject({ code: 'FORGE_VAULT_FILL_REJECTED_OR_UNKNOWN' });

    const receipt = await fillForgeVaultPasswordInComputer({
      controllerHome,
      credentialRef: ref,
      origin,
      account,
      selector: '#password',
      usernameSelector: '#account',
      replaceExisting: true,
      page: mock.page,
      browserProvider: 'macos-apple-events',
    });
    expect(receipt).toMatchObject({
      fillDispatched: true,
      passwordFieldFilled: true,
      formSubmitted: false,
    });
    expect(mock.values['#password']).toBe(updatedValue);
    detach();
  });
});
