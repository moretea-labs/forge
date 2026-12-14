import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeControllerCredentialsAction } from '../../adapters/mcp/runtime-gateway/controller-credentials';
import {
  attachForgeLocalVaultNativeOwner,
  lockAllForgeVaultComputerSessions,
} from '../../src/runtime/safe-tooling/forge-local-vault-computer';
import type { MultiRepositoryMcpToolContext } from '../../adapters/mcp/multi-repository';
import { controllerCapabilitySchemaFor } from '../../src/runtime/control-plane/facade/controller-capability-schemas';
import {
  deleteForgeLocalVaultEntry,
  enrollVaultCredentialFromClipboard,
  ensureForgeVaultKeychainMasterKey,
  importVaultCredentialFromAppleKeychain,
  listForgeLocalVaultEntries,
  upsertForgeLocalVaultEntry,
} from '../../src/runtime/safe-tooling/forge-local-vault-enrollment';
import {
  decryptChromiumMacPasswordBlob,
  importVaultCredentialsFromBrowser,
  importVaultCredentialsFromCsv,
} from '../../src/runtime/safe-tooling/forge-local-vault-importers';
import {
  createForgeLocalVaultNativeOwner,
  ForgeLocalVaultOwnerError,
} from '../../src/runtime/safe-tooling/forge-local-vault-native-owner';
import { listManagedCredentialAuthorizations } from '../../src/runtime/safe-tooling/managed-credential-authorization';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encryptChromiumV10(plaintext: string, safeStoragePassword: string, hostPrefix?: string): Buffer {
  const derivedKey = pbkdf2Sync(safeStoragePassword, 'saltysalt', 1003, 16, 'sha1');
  const iv = Buffer.alloc(16, 0x20);
  const cipher = createCipheriv('aes-128-cbc', derivedKey, iv);
  const payload = hostPrefix
    ? Buffer.concat([createHash('sha256').update(hostPrefix, 'utf8').digest(), Buffer.from(plaintext, 'utf8')])
    : Buffer.from(plaintext, 'utf8');
  return Buffer.concat([Buffer.from('v10', 'ascii'), cipher.update(payload), cipher.final()]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('forge local vault enrollment & importers', () => {
  test('preserves locked Keychain failures during first master-key enrollment without returning secrets', () => {
    let failure: unknown;
    try {
      ensureForgeVaultKeychainMasterKey({
        platform: 'darwin',
        securityRunner: () => ({ status: 44, stdout: '', stderr: '', error: undefined, signal: null }),
        commandRunner: (command) => ({
          status: 36,
          stdout: '',
          stderr: command.args.includes('-i') ? '' : 'User interaction is not allowed.',
          error: undefined,
          signal: null,
        }),
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ForgeLocalVaultOwnerError);
    expect((failure as ForgeLocalVaultOwnerError).code).toBe('VAULT_KEYCHAIN_LOCKED');
    expect((failure as Error).message).toBe('Forge local vault native owner rejected operation.');
  });

  test('upserts, lists, deduplicates, deletes, and round-trips with native owner', async () => {
    const vaultDir = join(makeTempDir('forge-vault-enroll-'), 'vault-v1');
    const masterKey = randomBytes(32);

    const first = upsertForgeLocalVaultEntry(
      {
        origin: 'https://vercel.com/login',
        account: 'greyson@example.com',
        kind: 'password',
        secret: 'initial-pass-123',
      },
      { vaultDir, masterKey },
    );
    expect(first.origin).toBe('https://vercel.com');
    expect(first.updated).toBe(false);
    expect(first.secretMaterialReturned).toBe(false);

    const updated = upsertForgeLocalVaultEntry(
      {
        origin: 'https://vercel.com',
        account: 'greyson@example.com',
        kind: 'password',
        secret: 'rotated-pass-456',
      },
      { vaultDir, masterKey },
    );
    expect(updated.id).toBe(first.id);
    expect(updated.updated).toBe(true);

    upsertForgeLocalVaultEntry(
      {
        origin: 'https://api.vercel.com',
        account: 'deploy-bot',
        kind: 'api_token',
        secret: 'vcp_test_token_999',
      },
      { vaultDir, masterKey },
    );

    const entries = listForgeLocalVaultEntries(undefined, { vaultDir, masterKey });
    expect(entries).toHaveLength(2);

    // Verify native owner can decrypt the exact record written by enrollment
    const owner = createForgeLocalVaultNativeOwner({
      vaultDirectory: vaultDir,
      keyProvider: () => Buffer.from(masterKey),
    });
    owner.unlock();
    const consumed = await owner.consumeAuthorizedApiToken(
      { origin: 'https://api.vercel.com', account: 'deploy-bot' },
      (token) => token.length,
    );
    expect(consumed).toBe('vcp_test_token_999'.length);
    owner.lock();

    const deleted = deleteForgeLocalVaultEntry({ id: first.id }, { vaultDir, masterKey });
    expect(deleted.deleted).toBe(true);
    expect(listForgeLocalVaultEntries(undefined, { vaultDir, masterKey })).toHaveLength(1);
  });

  test('enrolls from macOS clipboard and clears clipboard immediately', () => {
    const vaultDir = join(makeTempDir('forge-vault-clip-'), 'vault-v1');
    const masterKey = randomBytes(32);
    const calls: Array<{ file: string; input?: string }> = [];

    const result = enrollVaultCredentialFromClipboard(
      {
        origin: 'https://appstoreconnect.apple.com',
        account: 'dev@moretea.com',
        kind: 'password',
      },
      {
        vaultDir,
        masterKey,
        platform: 'darwin',
        commandRunner: (cmd) => {
          calls.push({ file: cmd.file, input: cmd.input });
          if (cmd.file === '/usr/bin/pbpaste') {
            return { status: 0, stdout: 'clipboard-secret-xyz\n', stderr: '', error: undefined, signal: null };
          }
          return { status: 0, stdout: '', stderr: '', error: undefined, signal: null };
        },
      },
    );

    expect(result.clipboardCleared).toBe(true);
    expect(result.secretMaterialReturned).toBe(false);
    expect(calls).toEqual([
      { file: '/usr/bin/pbpaste', input: undefined },
      { file: '/usr/bin/pbcopy', input: '' },
    ]);
  });

  test('imports from Apple Login Keychain (internet password with auto-discovered account & generic token)', () => {
    const vaultDir = join(makeTempDir('forge-vault-apple-'), 'vault-v1');
    const masterKey = randomBytes(32);

    const internetResult = importVaultCredentialFromAppleKeychain(
      {
        origin: 'https://github.com',
        keychainKind: 'internet',
      },
      {
        vaultDir,
        masterKey,
        platform: 'darwin',
        commandRunner: (cmd) => {
          if (cmd.args.includes('-w')) {
            return { status: 0, stdout: 'gh-keychain-secret\n', stderr: '', error: undefined, signal: null };
          }
          return {
            status: 0,
            stdout: 'keychain: "/Users/test/Library/Keychains/login.keychain-db"\n    "acct"<blob>="greyson-dev"\n',
            stderr: '',
            error: undefined,
            signal: null,
          };
        },
      },
    );
    expect(internetResult.account).toBe('greyson-dev');
    expect(internetResult.kind).toBe('password');
    expect(internetResult.keychainKind).toBe('internet');

    const genericResult = importVaultCredentialFromAppleKeychain(
      {
        origin: 'https://api.openai.com',
        account: 'default',
        service: 'openai-api',
        keychainKind: 'generic',
      },
      {
        vaultDir,
        masterKey,
        platform: 'darwin',
        commandRunner: () => ({ status: 0, stdout: 'sk-test-token\n', stderr: '', error: undefined, signal: null }),
      },
    );
    expect(genericResult.kind).toBe('api_token');
    expect(genericResult.keychainKind).toBe('generic');
  });

  test('extracts and decrypts Chromium macOS Login Data SQLite (both legacy v10 and v130+ host-hash prefix)', () => {
    const workDir = makeTempDir('forge-vault-browser-');
    const vaultDir = join(workDir, 'vault-v1');
    const dbPath = join(workDir, 'Login Data');
    const masterKey = randomBytes(32);
    const safeStoragePassword = 'mock-chrome-safe-storage-pass';

    const db = new Database(dbPath);
    db.run(
      'CREATE TABLE logins (origin_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)',
    );
    const legacyBlob = encryptChromiumV10('legacy-browser-pass', safeStoragePassword);
    const modernBlob = encryptChromiumV10('modern-v130-pass', safeStoragePassword, 'vercel.com');
    db.run('INSERT INTO logins VALUES (?, ?, ?, 0)', ['https://vercel.com/login', 'legacy@test.com', legacyBlob]);
    db.run('INSERT INTO logins VALUES (?, ?, ?, 0)', ['https://vercel.com/dashboard', 'modern@test.com', modernBlob]);
    db.run('INSERT INTO logins VALUES (?, ?, ?, 0)', ['https://other.example.com', 'ignored@test.com', legacyBlob]);
    db.close();

    expect(decryptChromiumMacPasswordBlob(legacyBlob, safeStoragePassword, 'https://vercel.com/login')).toBe(
      'legacy-browser-pass',
    );
    expect(decryptChromiumMacPasswordBlob(modernBlob, safeStoragePassword, 'https://vercel.com/dashboard')).toBe(
      'modern-v130-pass',
    );

    const imported = importVaultCredentialsFromBrowser(
      {
        origin: 'https://vercel.com',
        browser: 'chrome',
        loginDataPath: dbPath,
      },
      {
        vaultDir,
        masterKey,
        platform: 'darwin',
        commandRunner: () => ({
          status: 0,
          stdout: `${safeStoragePassword}\n`,
          stderr: '',
          error: undefined,
          signal: null,
        }),
      },
    );

    expect(imported.importedCount).toBe(2);
    expect(imported.browser).toBe('chrome');
    expect(imported.secretMaterialReturned).toBe(false);
    expect(listForgeLocalVaultEntries({ origin: 'https://vercel.com' }, { vaultDir, masterKey })).toHaveLength(2);
  });

  test('imports Chrome/Apple Passwords CSV with OTPAuth TOTP extraction and deletes source CSV', () => {
    const workDir = makeTempDir('forge-vault-csv-');
    const vaultDir = join(workDir, 'vault-v1');
    const csvPath = join(workDir, 'passwords.csv');
    const masterKey = randomBytes(32);

    writeFileSync(
      csvPath,
      [
        'Title,URL,Username,Password,OTPAuth',
        'Vercel,https://vercel.com/login,greyson@moretea.com,"p@ss,word",otpauth://totp/Vercel?secret=JBSWY3DPEHPK3PXP&issuer=Vercel',
        'Skipped,http://insecure.local,user,pass,',
      ].join('\n'),
      'utf8',
    );

    const summary = importVaultCredentialsFromCsv({ csvPath }, { vaultDir, masterKey });
    expect(summary.importedCount).toBe(2);
    expect(summary.skippedCount).toBe(1);
    expect(summary.deletedSourceFile).toBe(true);
    expect(existsSync(csvPath)).toBe(false);

    const entries = listForgeLocalVaultEntries({ origin: 'https://vercel.com' }, { vaultDir, masterKey });
    expect(entries.map((e) => e.kind).sort()).toEqual(['password', 'totp_seed']);
  });

  test('controller.credentials capability enrolls, auto-authorizes grant, and never leaks secrets', () => {
    const workDir = makeTempDir('forge-ctrl-creds-');
    const controllerHome = join(workDir, 'controller');
    const vaultDir = join(workDir, 'vault-v1');
    const masterKey = randomBytes(32);
    const ctx = { controllerHome, principalId: 'user:greyson' } as MultiRepositoryMcpToolContext;

    expect(controllerCapabilitySchemaFor('controller.credentials')?.executeWith).toBe('capability_execute');

    const enrollRes = executeControllerCredentialsAction(
      ctx,
      'enroll',
      {
        source: 'direct',
        origin: 'https://vercel.com',
        account: 'greyson@moretea.com',
        kind: 'password',
        value: 'super-secret-never-echo-777',
      },
      { vaultDir, masterKey },
    );
    expect(enrollRes.isError).toBeUndefined();
    const rawText = JSON.stringify(enrollRes);
    expect(rawText).not.toContain('super-secret-never-echo-777');
    const payload = JSON.parse(enrollRes.content[0]?.text ?? '{}') as {
      grants: Array<{ credentialRef: string; grantId: string }>;
      credentialMaterialReturned: boolean;
    };
    expect(payload.credentialMaterialReturned).toBe(false);
    expect(payload.grants).toHaveLength(1);

    const grants = listManagedCredentialAuthorizations({
      controllerHome,
      provider: 'forge_local_vault',
      endpoint: 'https://vercel.com',
    });
    expect(grants).toHaveLength(1);
    expect(grants[0]?.credentialRef).toBe(payload.grants[0]?.credentialRef);

    const listRes = executeControllerCredentialsAction(ctx, 'list_entries', {}, { vaultDir, masterKey });
    const listPayload = JSON.parse(listRes.content[0]?.text ?? '{}') as { entryCount: number };
    expect(listPayload.entryCount).toBe(1);
  });

  test('controller.credentials unlock and lock manage attached native owner lifecycle without leaking secrets', () => {
    const workDir = makeTempDir('forge-ctrl-creds-unlock-');
    const controllerHome = join(workDir, 'controller');
    const vaultDir = join(workDir, 'vault-v1');
    const masterKey = randomBytes(32);
    const ctx = { controllerHome, principalId: 'user:greyson' } as MultiRepositoryMcpToolContext;

    try {
      const schema = controllerCapabilitySchemaFor('controller.credentials');
      const actions = schema?.actions as Record<string, unknown> | undefined;
      expect(actions?.unlock).toBeDefined();
      expect(actions?.lock).toBeDefined();

      // Without an attached owner, unlock fails closed with FORGE_VAULT_LOCAL_OWNER_UNAVAILABLE.
      const missingOwnerRes = executeControllerCredentialsAction(ctx, 'unlock', { ttl_minutes: 10 });
      expect(missingOwnerRes.isError).toBe(true);
      const missingPayload = JSON.parse(missingOwnerRes.content[0]?.text ?? '{}') as {
        error?: { code?: string };
      };
      expect(missingPayload.error?.code).toBe('FORGE_VAULT_LOCAL_OWNER_UNAVAILABLE');

      let nowMs = 1_700_000_000_000;
      const owner = createForgeLocalVaultNativeOwner({
        vaultDirectory: vaultDir,
        keyProvider: () => Buffer.from(masterKey),
        now: () => nowMs,
      });
      const detach = attachForgeLocalVaultNativeOwner(controllerHome, owner);

      const statusLocked = JSON.parse(
        executeControllerCredentialsAction(ctx, 'status', {}, { vaultDir, masterKey }).content[0]?.text ?? '{}',
      ) as { localVault: { nativeOwnerAttached: boolean; unlocked: boolean; expiresAt?: string } };
      expect(statusLocked.localVault.nativeOwnerAttached).toBe(true);
      expect(statusLocked.localVault.unlocked).toBe(false);
      expect(statusLocked.localVault.expiresAt).toBeUndefined();

      const unlockRes = executeControllerCredentialsAction(ctx, 'unlock', { ttl_minutes: 5 });
      expect(unlockRes.isError).toBeUndefined();
      const unlockPayload = JSON.parse(unlockRes.content[0]?.text ?? '{}') as {
        unlocked: boolean;
        expiresAt: string;
        credentialMaterialReturned: boolean;
      };
      expect(unlockPayload.unlocked).toBe(true);
      expect(unlockPayload.credentialMaterialReturned).toBe(false);
      expect(unlockPayload.expiresAt).toBe(new Date(nowMs + 5 * 60_000).toISOString());
      expect(JSON.stringify(unlockRes)).not.toContain(masterKey.toString('base64url'));

      const statusUnlocked = JSON.parse(
        executeControllerCredentialsAction(ctx, 'status', {}, { vaultDir, masterKey }).content[0]?.text ?? '{}',
      ) as { localVault: { nativeOwnerAttached: boolean; unlocked: boolean; expiresAt?: string } };
      expect(statusUnlocked.localVault.nativeOwnerAttached).toBe(true);
      expect(statusUnlocked.localVault.unlocked).toBe(true);
      expect(statusUnlocked.localVault.expiresAt).toBe(unlockPayload.expiresAt);

      // Advance clock past TTL: vault auto-locks.
      nowMs += 6 * 60_000;
      const statusExpired = JSON.parse(
        executeControllerCredentialsAction(ctx, 'status', {}, { vaultDir, masterKey }).content[0]?.text ?? '{}',
      ) as { localVault: { unlocked: boolean } };
      expect(statusExpired.localVault.unlocked).toBe(false);

      // Re-unlock and explicitly lock.
      executeControllerCredentialsAction(ctx, 'unlock', { ttl_minutes: 15 });
      expect(owner.isUnlocked()).toBe(true);
      const lockRes = executeControllerCredentialsAction(ctx, 'lock', {});
      expect(lockRes.isError).toBeUndefined();
      const lockPayload = JSON.parse(lockRes.content[0]?.text ?? '{}') as {
        nativeOwnerAttached: boolean;
        unlocked: boolean;
        credentialMaterialReturned: boolean;
      };
      expect(lockPayload).toEqual({
        nativeOwnerAttached: true,
        unlocked: false,
        credentialMaterialReturned: false,
      });
      expect(owner.isUnlocked()).toBe(false);

      detach();
    } finally {
      lockAllForgeVaultComputerSessions();
    }
  });
});
