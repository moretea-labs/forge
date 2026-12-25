import { createDecipheriv, createHmac } from 'node:crypto';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ForgeLocalVaultNativeOwner } from './forge-local-vault-computer';

const RECORD_PATTERN = /^record-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const MAX_RECORD_BYTES = 48 * 1024;
const MAX_RECORDS = 256;
const DEFAULT_UNLOCK_TTL_MS = 15 * 60 * 1000;
const MAX_UNLOCK_TTL_MS = 60 * 60 * 1000;
const KEYCHAIN_SERVICE = 'com.moretea.forge.credentials.local-vault.v1';
const KEYCHAIN_ACCOUNT = 'device-master-key';
const VALID_KINDS = new Set<VaultEntryKind>(['password', 'totp_seed', 'api_token']);

export type VaultEntryKind = 'password' | 'totp_seed' | 'api_token';

export interface VaultEntryMetadata {
  id: string;
  origin: string;
  account: string;
  kind: VaultEntryKind;
  createdAt: string;
  updatedAt: string;
}

interface DecryptedVaultEntry extends VaultEntryMetadata {
  secret: string;
}

export class ForgeLocalVaultOwnerError extends Error {
  constructor(readonly code: string) {
    super('Forge local vault native owner rejected operation.');
  }
}

function fail(code: string): never {
  throw new ForgeLocalVaultOwnerError(code);
}

export function defaultForgeLocalVaultDirectory(home = homedir()): string {
  return join(home, 'Library', 'Application Support', 'Forge', 'Credentials', 'vault-v1');
}

export function defaultMacLoginKeychainPath(home = homedir()): string {
  return join(home, 'Library', 'Keychains', 'login.keychain-db');
}

export type SecurityRunner = (
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; stdio: ['pipe', 'pipe', 'pipe']; timeout: number },
) => Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error' | 'signal'>;

function decodeMasterKey(rawValue: string): Buffer {
  const trimmed = rawValue.trim();
  if (!/^[a-zA-Z0-9_-]{43}$/.test(trimmed)) fail('VAULT_KEY_FORMAT_INVALID');
  const key = Buffer.from(trimmed, 'base64url');
  if (key.length !== 32) fail('VAULT_KEY_FORMAT_INVALID');
  return key;
}

export function readForgeVaultKeychainMasterKey(options?: {
  platform?: NodeJS.Platform;
  keychainPath?: string;
  runner?: SecurityRunner;
}): Buffer {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') fail('VAULT_KEYCHAIN_UNAVAILABLE');
  const keychainPath = options?.keychainPath ?? defaultMacLoginKeychainPath();
  const runner: SecurityRunner =
    options?.runner ??
    ((file, args, opts) =>
      spawnSync(file, args, {
        encoding: opts.encoding,
        stdio: opts.stdio,
        timeout: opts.timeout,
      }));
  const reply = runner(
    '/usr/bin/security',
    ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w', keychainPath],
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000 },
  );
  if (reply.error || reply.signal) fail('VAULT_KEYCHAIN_UNAVAILABLE');
  if (reply.status === 44) fail('VAULT_NOT_INITIALIZED');
  const stderr = typeof reply.stderr === 'string' ? reply.stderr : '';
  if (reply.status === 36 || /errSecInteractionNotAllowed|User interaction is not allowed/i.test(stderr)) {
    fail('VAULT_KEYCHAIN_LOCKED');
  }
  if (reply.status !== 0) fail('VAULT_KEYCHAIN_ACCESS_DENIED');
  return decodeMasterKey(typeof reply.stdout === 'string' ? reply.stdout : '');
}

function assertPrivateDirectory(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  const st = lstatSync(dirPath);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    (st.mode & 0o077) !== 0 ||
    (process.getuid && st.uid !== process.getuid())
  ) {
    fail('VAULT_DIRECTORY_UNSAFE');
  }
  return true;
}

function readPrivateRecord(filePath: string): Record<string, unknown> {
  const opts = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, opts);
    const st = fstatSync(fd);
    if (
      !st.isFile() ||
      st.size < 50 ||
      st.size > MAX_RECORD_BYTES ||
      (st.mode & 0o077) !== 0 ||
      (process.getuid && st.uid !== process.getuid())
    ) {
      fail('VAULT_RECORD_UNSAFE');
    }
    return JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof ForgeLocalVaultOwnerError) throw error;
    return fail('VAULT_RECORD_UNREADABLE');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function normalizeOrigin(origin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    fail('VAULT_ORIGIN_INVALID');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.origin !== origin ||
    parsed.username ||
    parsed.password ||
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.split('.').some((label) => !label)
  ) {
    fail('VAULT_ORIGIN_INVALID');
  }
  return parsed.origin;
}

function decodeVaultRecord(dirPath: string, filePath: string, key: Buffer): DecryptedVaultEntry {
  try {
    const data = readPrivateRecord(filePath);
    const id = typeof data.id === 'string' ? data.id : '';
    if (
      data.schemaVersion !== 1 ||
      !RECORD_PATTERN.test(`record-${id}.json`) ||
      filePath !== join(dirPath, `record-${id}.json`) ||
      typeof data.iv !== 'string' ||
      typeof data.tag !== 'string' ||
      typeof data.ciphertext !== 'string'
    ) {
      fail('VAULT_RECORD_INVALID');
    }
    const iv = Buffer.from(data.iv, 'base64url');
    const tag = Buffer.from(data.tag, 'base64url');
    const ciphertext = Buffer.from(data.ciphertext, 'base64url');
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      fail('VAULT_RECORD_INVALID');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`forge-local-vault-v1:${id}`));
    decipher.setAuthTag(tag);
    const raw = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    try {
      const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      const kind = parsed.kind as VaultEntryKind;
      if (
        !VALID_KINDS.has(kind) ||
        typeof parsed.origin !== 'string' ||
        typeof parsed.account !== 'string' ||
        !parsed.account.trim() ||
        typeof parsed.secret !== 'string' ||
        !parsed.secret ||
        typeof parsed.createdAt !== 'string' ||
        typeof parsed.updatedAt !== 'string'
      ) {
        fail('VAULT_RECORD_INVALID');
      }
      const origin = normalizeOrigin(parsed.origin);
      return {
        id,
        kind,
        origin,
        account: parsed.account.trim(),
        secret: parsed.secret,
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
      };
    } finally {
      raw.fill(0);
    }
  } catch (error) {
    if (error instanceof ForgeLocalVaultOwnerError && error.code === 'VAULT_RECORD_UNSAFE') throw error;
    fail('VAULT_INTEGRITY_FAILED');
  }
}

function decodeBase32(base32: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = base32.toUpperCase().replace(/[\s=-]+/g, '');
  if (!cleaned) fail('VAULT_TOTP_SEED_INVALID');
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const char of cleaned) {
    const idx = alphabet.indexOf(char);
    if (idx === -1) fail('VAULT_TOTP_SEED_INVALID');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

/** RFC 6238 SHA-1 TOTP code generator; strictly for local transient consumption. */
export function generateRfc6238Totp(
  base32Seed: string,
  options?: { timestampMs?: number; periodSeconds?: number; digits?: number },
): string {
  const period = options?.periodSeconds ?? 30;
  const digits = options?.digits ?? 6;
  const counter = Math.floor((options?.timestampMs ?? Date.now()) / 1000 / period);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const key = decodeBase32(base32Seed);
  try {
    const hmac = createHmac('sha1', key).update(counterBuf).digest();
    const offset = hmac[hmac.length - 1]! & 0x0f;
    const codeInt =
      (((hmac[offset]! & 0x7f) << 24) |
        ((hmac[offset + 1]! & 0xff) << 16) |
        ((hmac[offset + 2]! & 0xff) << 8) |
        (hmac[offset + 3]! & 0xff)) %
      10 ** digits;
    return String(codeInt).padStart(digits, '0');
  } finally {
    key.fill(0);
  }
}

interface InspectedFormField {
  count: number;
  kindValid: boolean;
  actionable: boolean;
  filled: boolean;
  matches: boolean;
}

function inspectTopLevelField(input: unknown): InspectedFormField {
  const params = input as {
    selector: string;
    kind: 'account' | 'password' | 'otp';
    account?: string;
    allowExplicitFrame?: boolean;
  };
  const result: InspectedFormField = {
    count: 0,
    kindValid: false,
    actionable: false,
    filled: false,
    matches: false,
  };
  if (typeof window === 'undefined' || (window.self !== window.top && params.allowExplicitFrame !== true))
    return result;
  let fields: Element[];
  try {
    fields = Array.from(document.querySelectorAll(params.selector));
  } catch {
    return result;
  }
  result.count = fields.length;
  if (fields.length !== 1) return result;
  const field = fields[0];
  if (!(field instanceof HTMLInputElement)) return result;
  const kindValid =
    params.kind === 'password'
      ? field.type === 'password'
      : params.kind === 'otp'
        ? ['text', 'tel', 'number'].includes(field.type)
        : ['text', 'email', 'tel'].includes(field.type);
  result.kindValid = kindValid;
  if (!kindValid) return result;
  result.filled = field.value.length > 0;
  result.matches = params.kind === 'account' && field.value.trim() === (params.account ?? '');
  if (!field.isConnected || field.disabled || field.readOnly || field.hidden) return result;
  const rect = field.getBoundingClientRect();
  result.actionable = rect.width > 0 && rect.height > 0;
  return result;
}

export interface ManagedForgeLocalVaultOwner extends ForgeLocalVaultNativeOwner {
  unlock(options?: { ttlMs?: number }): { unlocked: true; expiresAt: string; secretMaterialReturned: false };
  status(): {
    directoryPresent: boolean;
    unlocked: boolean;
    expiresAt?: string;
    secretMaterialReturned: false;
  };
  listMetadata(): VaultEntryMetadata[];
  fillAuthorizedTotpForm(input: {
    credentialRef: string;
    origin: string;
    account: string;
    otpSelector: string;
    page: {
      url(): string;
      evaluate<T>(fn: (...args: unknown[]) => unknown, input: unknown): Promise<T>;
      fill(selector: string, value: string): Promise<void>;
    };
    verifyCanonicalGrant(request: {
      credentialRef: string;
      endpoint: string;
      account: string;
      provider: 'forge_local_vault';
    }): { authorized: true };
    timestampMs?: number;
  }): Promise<{ fillDispatched: true; otpFieldFilled: true; formSubmitted: false; secretMaterialReturned: false }>;
  consumeAuthorizedApiToken<T>(
    input: { origin: string; account: string },
    consumer: (token: string) => Promise<T> | T,
  ): Promise<T>;
}

/**
 * Release-owned native vault owner for Forge Computer & Brokered API execution.
 * Unlock is strictly a local composition call (never exposed as an MCP tool).
 */
export function createForgeLocalVaultNativeOwner(options?: {
  vaultDirectory?: string;
  keyProvider?: () => Buffer;
  now?: () => number;
  defaultTtlMs?: number;
  autoRenewFromKeychain?: boolean;
}): ManagedForgeLocalVaultOwner {
  const vaultDirectory = resolve(options?.vaultDirectory ?? defaultForgeLocalVaultDirectory());
  const keyProvider = options?.keyProvider ?? (() => readForgeVaultKeychainMasterKey());
  const now = options?.now ?? (() => Date.now());
  const defaultTtlMs = Math.min(Math.max(1000, options?.defaultTtlMs ?? DEFAULT_UNLOCK_TTL_MS), MAX_UNLOCK_TTL_MS);
  const autoRenewFromKeychain = options?.autoRenewFromKeychain === true;

  let sessionKey: Buffer | null = null;
  let expiresAtMs = 0;
  let manuallyLocked = false;

  const clearSessionKey = (): void => {
    if (sessionKey) {
      sessionKey.fill(0);
      sessionKey = null;
    }
    expiresAtMs = 0;
  };

  const lock = (): void => {
    manuallyLocked = true;
    clearSessionKey();
  };

  const tryAutoRenewFromKeychain = (): boolean => {
    if (!autoRenewFromKeychain || manuallyLocked || !existsSync(vaultDirectory)) return false;
    try {
      const loaded = keyProvider();
      if (!Buffer.isBuffer(loaded) || loaded.length !== 32) return false;
      clearSessionKey();
      sessionKey = Buffer.from(loaded);
      loaded.fill(0);
      expiresAtMs = now() + defaultTtlMs;
      return true;
    } catch {
      return false;
    }
  };

  const isUnlocked = (): boolean => {
    if (sessionKey && now() < expiresAtMs) return true;
    if (sessionKey) clearSessionKey();
    return tryAutoRenewFromKeychain();
  };

  const requireSessionKey = (): Buffer => {
    if (!isUnlocked() || !sessionKey) fail('FORGE_VAULT_LOCAL_UNLOCK_REQUIRED');
    return Buffer.from(sessionKey);
  };

  const recordPaths = (): string[] => {
    if (!assertPrivateDirectory(vaultDirectory)) return [];
    const files = readdirSync(vaultDirectory);
    if (files.some((file) => file.endsWith('.tmp'))) fail('VAULT_INCOMPLETE_WRITE');
    const records = files.filter((file) => RECORD_PATTERN.test(file));
    if (records.length > MAX_RECORDS) fail('VAULT_CAPACITY_EXCEEDED');
    return records.sort().map((file) => join(vaultDirectory, file));
  };

  const readUniqueEntry = (origin: string, account: string, kind: VaultEntryKind): DecryptedVaultEntry => {
    const normalizedOrigin = normalizeOrigin(origin);
    const normalizedAccount = account.trim();
    if (!normalizedAccount) fail('VAULT_ACCOUNT_REQUIRED');
    const key = requireSessionKey();
    try {
      const matches: DecryptedVaultEntry[] = [];
      for (const filePath of recordPaths()) {
        const entry = decodeVaultRecord(vaultDirectory, filePath, key);
        if (entry.origin === normalizedOrigin && entry.account === normalizedAccount && entry.kind === kind) {
          matches.push(entry);
        }
      }
      if (matches.length === 0) fail('VAULT_BINDING_MISSING');
      if (matches.length > 1) fail('VAULT_BINDING_AMBIGUOUS');
      return matches[0]!;
    } finally {
      key.fill(0);
    }
  };

  return {
    unlock(unlockOptions) {
      const ttlMs = Math.min(Math.max(1000, unlockOptions?.ttlMs ?? defaultTtlMs), MAX_UNLOCK_TTL_MS);
      const loaded = keyProvider();
      if (!Buffer.isBuffer(loaded) || loaded.length !== 32) fail('VAULT_KEY_UNAVAILABLE');
      clearSessionKey();
      manuallyLocked = false;
      sessionKey = Buffer.from(loaded);
      loaded.fill(0);
      expiresAtMs = now() + ttlMs;
      return {
        unlocked: true,
        expiresAt: new Date(expiresAtMs).toISOString(),
        secretMaterialReturned: false,
      };
    },

    lock,
    isUnlocked,

    status() {
      const unlocked = isUnlocked();
      return {
        directoryPresent: existsSync(vaultDirectory),
        unlocked,
        ...(unlocked ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
        secretMaterialReturned: false,
      };
    },

    listMetadata() {
      const key = requireSessionKey();
      try {
        return recordPaths().map((filePath) => {
          const entry = decodeVaultRecord(vaultDirectory, filePath, key);
          return {
            id: entry.id,
            origin: entry.origin,
            account: entry.account,
            kind: entry.kind,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
          };
        });
      } finally {
        key.fill(0);
      }
    },

    async fillAuthorizedForm(input) {
      const grant = input.verifyCanonicalGrant({
        credentialRef: input.credentialRef,
        endpoint: input.origin,
        account: input.account,
        provider: 'forge_local_vault',
      });
      if (grant?.authorized !== true) fail('FORGE_VAULT_CREDENTIAL_NOT_AUTHORIZED');
      if (new URL(input.page.url()).origin !== input.origin) fail('FORGE_VAULT_BROWSER_ORIGIN_MISMATCH');

      const inspect = (kind: 'account' | 'password', selector: string) =>
        input.page.evaluate<InspectedFormField>(inspectTopLevelField, {
          kind,
          selector,
          account: input.account,
          ...(input.allowExplicitFrame === true ? { allowExplicitFrame: true } : {}),
        });

      const usernameSelector = typeof input.usernameSelector === 'string' ? input.usernameSelector.trim() : '';
      let accountBefore: InspectedFormField | undefined;
      if (usernameSelector) {
        accountBefore = await inspect('account', usernameSelector);
        if (accountBefore.count !== 1 || !accountBefore.kindValid || !accountBefore.actionable) {
          fail('VAULT_BROWSER_ACCOUNT_MISMATCH');
        }
      }
      const replaceExisting = input.replaceExisting === true;
      const passwordBefore = await inspect('password', input.selector);
      if (
        passwordBefore.count !== 1 ||
        !passwordBefore.kindValid ||
        !passwordBefore.actionable ||
        (passwordBefore.filled && !replaceExisting)
      ) {
        fail('VAULT_BROWSER_PASSWORD_NOT_ACTIONABLE');
      }

      let accountFieldFilled = false;
      if (usernameSelector && accountBefore && !accountBefore.matches) {
        if (accountBefore.filled && !replaceExisting) fail('VAULT_BROWSER_ACCOUNT_MISMATCH');
        await input.page.fill(usernameSelector, input.account);
        accountFieldFilled = true;
        if (new URL(input.page.url()).origin !== input.origin) fail('FORGE_VAULT_BROWSER_ORIGIN_MISMATCH');
        const accountAfter = await inspect('account', usernameSelector);
        if (!accountAfter.actionable || !accountAfter.matches) fail('VAULT_BROWSER_ACCOUNT_MISMATCH');
      }

      const entry = readUniqueEntry(input.origin, input.account, 'password');
      const secretBuf = Buffer.from(entry.secret, 'utf8');
      try {
        if (new URL(input.page.url()).origin !== input.origin) fail('FORGE_VAULT_BROWSER_ORIGIN_MISMATCH');
        await input.page.fill(input.selector, secretBuf.toString('utf8'));
      } finally {
        secretBuf.fill(0);
      }

      if (new URL(input.page.url()).origin !== input.origin) fail('FORGE_VAULT_BROWSER_ORIGIN_MISMATCH');
      const passwordAfter = await inspect('password', input.selector);
      if (!passwordAfter.actionable || !passwordAfter.kindValid || !passwordAfter.filled) {
        fail('FORGE_VAULT_FILL_REJECTED_OR_UNKNOWN');
      }
      return {
        fillDispatched: true,
        accountFieldFilled,
        passwordFieldFilled: true,
        formSubmitted: false,
      };
    },

    async fillAuthorizedTotpForm(input) {
      const grant = input.verifyCanonicalGrant({
        credentialRef: input.credentialRef,
        endpoint: input.origin,
        account: input.account,
        provider: 'forge_local_vault',
      });
      if (grant?.authorized !== true) fail('FORGE_VAULT_CREDENTIAL_NOT_AUTHORIZED');
      if (new URL(input.page.url()).origin !== input.origin) fail('FORGE_VAULT_BROWSER_ORIGIN_MISMATCH');

      const otpBefore = await input.page.evaluate<InspectedFormField>(inspectTopLevelField, {
        kind: 'otp',
        selector: input.otpSelector,
      });
      if (otpBefore.count !== 1 || !otpBefore.kindValid || !otpBefore.actionable || otpBefore.filled) {
        fail('VAULT_BROWSER_OTP_NOT_ACTIONABLE');
      }

      const entry = readUniqueEntry(input.origin, input.account, 'totp_seed');
      const code = generateRfc6238Totp(entry.secret, { timestampMs: input.timestampMs });
      if (new URL(input.page.url()).origin !== input.origin) fail('FORGE_VAULT_BROWSER_ORIGIN_MISMATCH');
      await input.page.fill(input.otpSelector, code);

      const otpAfter = await input.page.evaluate<InspectedFormField>(inspectTopLevelField, {
        kind: 'otp',
        selector: input.otpSelector,
      });
      if (!otpAfter.actionable || !otpAfter.kindValid || !otpAfter.filled) {
        fail('FORGE_VAULT_FILL_REJECTED_OR_UNKNOWN');
      }
      return {
        fillDispatched: true,
        otpFieldFilled: true,
        formSubmitted: false,
        secretMaterialReturned: false,
      };
    },

    async consumeAuthorizedApiToken<T>(
      input: { origin: string; account: string },
      consumer: (token: string) => Promise<T> | T,
    ): Promise<T> {
      const entry = readUniqueEntry(input.origin, input.account, 'api_token');
      const secretBuf = Buffer.from(entry.secret, 'utf8');
      try {
        return await consumer(secretBuf.toString('utf8'));
      } finally {
        secretBuf.fill(0);
      }
    },
  };
}
