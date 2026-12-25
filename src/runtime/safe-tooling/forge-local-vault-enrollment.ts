import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { BrokeredKeychainStoreError, storeBrokeredSecretFromStdin } from './brokered-keychain-store';
import {
  defaultForgeLocalVaultDirectory,
  defaultMacLoginKeychainPath,
  ForgeLocalVaultOwnerError,
  readForgeVaultKeychainMasterKey,
  type SecurityRunner,
  type VaultEntryKind,
  type VaultEntryMetadata,
} from './forge-local-vault-native-owner';

const RECORD_PATTERN = /^record-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const MAX_RECORD_BYTES = 48 * 1024;
const MAX_RECORDS = 256;
const MAX_SECRET_BYTES = 16 * 1024;
const KEYCHAIN_SERVICE = 'com.moretea.forge.credentials.local-vault.v1';
const KEYCHAIN_ACCOUNT = 'device-master-key';
const VALID_KINDS = new Set<VaultEntryKind>(['password', 'totp_seed', 'api_token']);
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export interface CommandRunnerInput {
  file: string;
  args: readonly string[];
  input?: string;
  timeout?: number;
}

export type GenericCommandRunner = (
  input: CommandRunnerInput,
) => Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error' | 'signal'>;

export interface VaultStorageOptions {
  vaultDir?: string;
  platform?: NodeJS.Platform;
  keychainPath?: string;
  masterKey?: Buffer;
  securityRunner?: SecurityRunner;
  commandRunner?: GenericCommandRunner;
  now?: () => Date;
}

export interface UpsertVaultEntryResult extends VaultEntryMetadata {
  updated: boolean;
  secretMaterialReturned: false;
}

function fail(code: string): never {
  throw new ForgeLocalVaultOwnerError(code);
}

export function defaultVaultCommandRunner(
  input: CommandRunnerInput,
): Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error' | 'signal'> {
  return spawnSync(input.file, [...input.args], {
    encoding: 'utf8',
    input: input.input,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: input.timeout ?? 5000,
  });
}

export function normalizeEnrollmentOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  if (!trimmed) fail('VAULT_ORIGIN_INVALID');
  let parsed: URL;
  try {
    parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
  } catch {
    fail('VAULT_ORIGIN_INVALID');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    !host ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    fail('VAULT_ORIGIN_INVALID');
  }
  return parsed.origin;
}

function normalizeAccount(rawAccount: string): string {
  const trimmed = rawAccount.trim();
  if (!trimmed || trimmed.length > 512) fail('VAULT_ACCOUNT_INVALID');
  return trimmed;
}

function normalizeKind(rawKind: unknown): VaultEntryKind {
  if (typeof rawKind === 'string' && VALID_KINDS.has(rawKind as VaultEntryKind)) {
    return rawKind as VaultEntryKind;
  }
  fail('VAULT_KIND_INVALID');
}

function normalizeSecret(rawSecret: string, kind: VaultEntryKind): string {
  if (!rawSecret || Buffer.byteLength(rawSecret, 'utf8') > MAX_SECRET_BYTES) {
    fail('VAULT_SECRET_INVALID');
  }
  if (kind === 'totp_seed') {
    const cleaned = rawSecret.toUpperCase().replace(/[\s=-]+/g, '');
    if (cleaned.length < 16) fail('VAULT_TOTP_SEED_INVALID');
    for (const char of cleaned) {
      if (!BASE32_ALPHABET.includes(char)) fail('VAULT_TOTP_SEED_INVALID');
    }
    return cleaned;
  }
  return rawSecret;
}

function ensurePrivateVaultDirectory(dirPath: string): string {
  const resolved = resolve(dirPath);
  if (!existsSync(resolved)) {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
    chmodSync(resolved, 0o700);
  }
  const st = lstatSync(resolved);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    (st.mode & 0o077) !== 0 ||
    (process.getuid && st.uid !== process.getuid())
  ) {
    fail('VAULT_DIRECTORY_UNSAFE');
  }
  return resolved;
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

function decodeVaultMetadata(dirPath: string, filePath: string, key: Buffer): VaultEntryMetadata {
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
    const kind = normalizeKind(parsed.kind);
    if (
      typeof parsed.origin !== 'string' ||
      typeof parsed.account !== 'string' ||
      typeof parsed.createdAt !== 'string' ||
      typeof parsed.updatedAt !== 'string'
    ) {
      fail('VAULT_RECORD_INVALID');
    }
    return {
      id,
      origin: normalizeEnrollmentOrigin(parsed.origin),
      account: normalizeAccount(parsed.account),
      kind,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
    };
  } finally {
    raw.fill(0);
  }
}

export function ensureForgeVaultKeychainMasterKey(options?: VaultStorageOptions): {
  masterKey: Buffer;
  initialized: boolean;
} {
  if (options?.masterKey) {
    if (options.masterKey.length !== 32) fail('VAULT_KEY_FORMAT_INVALID');
    return { masterKey: Buffer.from(options.masterKey), initialized: false };
  }
  try {
    const existing = readForgeVaultKeychainMasterKey({
      platform: options?.platform,
      keychainPath: options?.keychainPath,
      runner: options?.securityRunner,
    });
    return { masterKey: existing, initialized: false };
  } catch (error) {
    if (!(error instanceof ForgeLocalVaultOwnerError) || error.code !== 'VAULT_NOT_INITIALIZED') {
      throw error;
    }
  }

  const fresh = randomBytes(32);
  const encoded = fresh.toString('base64url');
  try {
    storeBrokeredSecretFromStdin({
      service: KEYCHAIN_SERVICE,
      account: KEYCHAIN_ACCOUNT,
      secret: encoded,
      platform: options?.platform,
      keychainPath: options?.keychainPath,
      runner: options?.commandRunner
        ? (file, args, opts) =>
            options.commandRunner!({
              file,
              args,
              input: opts.input,
              timeout: opts.timeout,
            })
        : undefined,
    });
    return { masterKey: fresh, initialized: true };
  } catch (error) {
    fresh.fill(0);
    if (error instanceof ForgeLocalVaultOwnerError) throw error;
    if (error instanceof BrokeredKeychainStoreError && error.code === 'BROKERED_KEYCHAIN_LOCKED') {
      fail('VAULT_KEYCHAIN_LOCKED');
    }
    fail('VAULT_KEYCHAIN_ACCESS_DENIED');
  }
}

function withMasterKey<T>(options: VaultStorageOptions | undefined, fn: (key: Buffer, vaultDir: string) => T): T {
  const vaultDir = ensurePrivateVaultDirectory(options?.vaultDir ?? defaultForgeLocalVaultDirectory());
  const { masterKey } = ensureForgeVaultKeychainMasterKey(options);
  try {
    return fn(masterKey, vaultDir);
  } finally {
    masterKey.fill(0);
  }
}

function readAllMetadataWithKey(vaultDir: string, key: Buffer): VaultEntryMetadata[] {
  if (!existsSync(vaultDir)) return [];
  const names = readdirSync(vaultDir).filter((name) => RECORD_PATTERN.test(name));
  if (names.length > MAX_RECORDS) fail('VAULT_RECORD_LIMIT_EXCEEDED');
  return names.map((name) => decodeVaultMetadata(vaultDir, join(vaultDir, name), key));
}

function writeEncryptedRecord(vaultDir: string, key: Buffer, entry: VaultEntryMetadata & { secret: string }): void {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`forge-local-vault-v1:${entry.id}`));
  const plaintext = Buffer.from(
    JSON.stringify({
      kind: entry.kind,
      origin: entry.origin,
      account: entry.account,
      secret: entry.secret,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    }),
    'utf8',
  );
  let ciphertext: Buffer;
  let tag: Buffer;
  try {
    ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    tag = cipher.getAuthTag();
  } finally {
    plaintext.fill(0);
  }
  const envelope = JSON.stringify({
    schemaVersion: 1,
    id: entry.id,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  });
  const targetPath = join(vaultDir, `record-${entry.id}.json`);
  const tempPath = join(vaultDir, `.tmp-${entry.id}-${randomBytes(4).toString('hex')}.json`);
  writeFileSync(tempPath, envelope, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, targetPath);
  chmodSync(targetPath, 0o600);
}

export function upsertForgeLocalVaultEntry(
  input: {
    origin: string;
    account: string;
    kind: VaultEntryKind;
    secret: string;
  },
  options?: VaultStorageOptions,
): UpsertVaultEntryResult {
  const origin = normalizeEnrollmentOrigin(input.origin);
  const account = normalizeAccount(input.account);
  const kind = normalizeKind(input.kind);
  const secret = normalizeSecret(input.secret, kind);

  return withMasterKey(options, (key, vaultDir) => {
    const existing = readAllMetadataWithKey(vaultDir, key);
    const match = existing.find((item) => item.origin === origin && item.account === account && item.kind === kind);
    const nowIso = (options?.now?.() ?? new Date()).toISOString();
    const id = match?.id ?? randomUUID();
    const createdAt = match?.createdAt ?? nowIso;
    if (!match && existing.length >= MAX_RECORDS) {
      fail('VAULT_RECORD_LIMIT_EXCEEDED');
    }
    writeEncryptedRecord(vaultDir, key, {
      id,
      origin,
      account,
      kind,
      secret,
      createdAt,
      updatedAt: nowIso,
    });
    return {
      id,
      origin,
      account,
      kind,
      createdAt,
      updatedAt: nowIso,
      updated: Boolean(match),
      secretMaterialReturned: false,
    };
  });
}

export function listForgeLocalVaultEntries(
  filter?: { origin?: string; account?: string; kind?: VaultEntryKind },
  options?: VaultStorageOptions,
): VaultEntryMetadata[] {
  const vaultDir = resolve(options?.vaultDir ?? defaultForgeLocalVaultDirectory());
  if (!existsSync(vaultDir)) return [];
  const masterKey = options?.masterKey
    ? Buffer.from(options.masterKey)
    : readForgeVaultKeychainMasterKey({
        platform: options?.platform,
        keychainPath: options?.keychainPath,
        runner: options?.securityRunner,
      });
  try {
    const originFilter = filter?.origin ? normalizeEnrollmentOrigin(filter.origin) : undefined;
    const accountFilter = filter?.account?.trim() || undefined;
    const kindFilter = filter?.kind ? normalizeKind(filter.kind) : undefined;
    return readAllMetadataWithKey(vaultDir, masterKey)
      .filter((entry) => {
        if (originFilter && entry.origin !== originFilter) return false;
        if (accountFilter && entry.account !== accountFilter) return false;
        if (kindFilter && entry.kind !== kindFilter) return false;
        return true;
      })
      .sort((a, b) => a.origin.localeCompare(b.origin) || a.account.localeCompare(b.account));
  } finally {
    masterKey.fill(0);
  }
}

export function deleteForgeLocalVaultEntry(
  input: { id?: string; origin?: string; account?: string; kind?: VaultEntryKind },
  options?: VaultStorageOptions,
): { deleted: boolean; id?: string; origin?: string; account?: string; kind?: VaultEntryKind } {
  const vaultDir = resolve(options?.vaultDir ?? defaultForgeLocalVaultDirectory());
  if (!existsSync(vaultDir)) return { deleted: false };
  const entries = listForgeLocalVaultEntries(undefined, options);
  const originFilter = input.origin ? normalizeEnrollmentOrigin(input.origin) : undefined;
  const accountFilter = input.account?.trim() || undefined;
  const kindFilter = input.kind ? normalizeKind(input.kind) : undefined;
  const target = entries.find((entry) => {
    if (input.id && entry.id === input.id.trim()) return true;
    if (originFilter && accountFilter && kindFilter) {
      return entry.origin === originFilter && entry.account === accountFilter && entry.kind === kindFilter;
    }
    return false;
  });
  if (!target) return { deleted: false };
  const filePath = join(vaultDir, `record-${target.id}.json`);
  if (existsSync(filePath)) unlinkSync(filePath);
  return {
    deleted: true,
    id: target.id,
    origin: target.origin,
    account: target.account,
    kind: target.kind,
  };
}

export function enrollVaultCredentialFromClipboard(
  input: {
    origin: string;
    account: string;
    kind: VaultEntryKind;
    clearClipboard?: boolean;
  },
  options?: VaultStorageOptions,
): UpsertVaultEntryResult & { clipboardCleared: boolean } {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') fail('VAULT_CLIPBOARD_UNAVAILABLE');
  const runner = options?.commandRunner ?? defaultVaultCommandRunner;
  const readReply = runner({ file: '/usr/bin/pbpaste', args: [], timeout: 5000 });
  if (readReply.error || readReply.signal || readReply.status !== 0) {
    fail('VAULT_CLIPBOARD_READ_FAILED');
  }
  const raw = typeof readReply.stdout === 'string' ? readReply.stdout.replace(/[\r\n]+$/, '') : '';
  if (!raw) fail('VAULT_CLIPBOARD_EMPTY');

  let clipboardCleared = false;
  try {
    const enrolled = upsertForgeLocalVaultEntry(
      {
        origin: input.origin,
        account: input.account,
        kind: input.kind,
        secret: raw,
      },
      options,
    );
    if (input.clearClipboard !== false) {
      const clearReply = runner({ file: '/usr/bin/pbcopy', args: [], input: '', timeout: 5000 });
      clipboardCleared = !clearReply.error && !clearReply.signal && clearReply.status === 0;
    }
    return { ...enrolled, clipboardCleared };
  } catch (error) {
    if (input.clearClipboard !== false) {
      runner({ file: '/usr/bin/pbcopy', args: [], input: '', timeout: 5000 });
    }
    throw error;
  }
}

function parseKeychainAccountAttribute(output: string): string | undefined {
  const quoted = /"acct"<blob>="([^"\r\n]+)"/.exec(output);
  return quoted?.[1] ? quoted[1].trim() : undefined;
}

export function importVaultCredentialFromAppleKeychain(
  input: {
    origin: string;
    account?: string;
    kind?: VaultEntryKind;
    keychainKind?: 'internet' | 'generic';
    service?: string;
    server?: string;
  },
  options?: VaultStorageOptions,
): UpsertVaultEntryResult & { keychainKind: 'internet' | 'generic' } {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') fail('VAULT_KEYCHAIN_UNAVAILABLE');
  const origin = normalizeEnrollmentOrigin(input.origin);
  const parsedUrl = new URL(origin);
  const keychainKind = input.keychainKind ?? (input.service ? 'generic' : 'internet');
  const kind = input.kind ?? (keychainKind === 'generic' ? 'api_token' : 'password');
  const runner = options?.commandRunner ?? defaultVaultCommandRunner;
  const keychainPath = options?.keychainPath ?? defaultMacLoginKeychainPath();

  const baseArgs =
    keychainKind === 'internet'
      ? ['find-internet-password', '-s', input.server?.trim() || parsedUrl.hostname]
      : ['find-generic-password', '-s', input.service?.trim() || parsedUrl.hostname];

  let account = input.account?.trim() || '';
  if (!account) {
    const metaReply = runner({
      file: '/usr/bin/security',
      args: [...baseArgs, keychainPath],
      timeout: 5000,
    });
    if (metaReply.error || metaReply.signal) fail('VAULT_KEYCHAIN_UNAVAILABLE');
    if (metaReply.status === 44) fail('APPLE_KEYCHAIN_ITEM_NOT_FOUND');
    const metaStderr = typeof metaReply.stderr === 'string' ? metaReply.stderr : '';
    if (metaReply.status === 36 || /errSecInteractionNotAllowed|User interaction is not allowed/i.test(metaStderr)) {
      fail('VAULT_KEYCHAIN_LOCKED');
    }
    if (metaReply.status !== 0) fail('APPLE_KEYCHAIN_ACCESS_DENIED');
    account =
      parseKeychainAccountAttribute(typeof metaReply.stdout === 'string' ? metaReply.stdout : '') ??
      parseKeychainAccountAttribute(metaStderr) ??
      '';
    if (!account) fail('APPLE_KEYCHAIN_ACCOUNT_UNKNOWN');
  }

  const secretReply = runner({
    file: '/usr/bin/security',
    args: [...baseArgs, '-a', account, '-w', keychainPath],
    timeout: 15000,
  });
  if (secretReply.error || secretReply.signal) fail('VAULT_KEYCHAIN_UNAVAILABLE');
  if (secretReply.status === 44) fail('APPLE_KEYCHAIN_ITEM_NOT_FOUND');
  const stderr = typeof secretReply.stderr === 'string' ? secretReply.stderr : '';
  if (secretReply.status === 36 || /errSecInteractionNotAllowed|User interaction is not allowed/i.test(stderr)) {
    fail('VAULT_KEYCHAIN_LOCKED');
  }
  if (secretReply.status !== 0) fail('APPLE_KEYCHAIN_ACCESS_DENIED');
  const secret = typeof secretReply.stdout === 'string' ? secretReply.stdout.replace(/[\r\n]+$/, '') : '';
  if (!secret) fail('APPLE_KEYCHAIN_SECRET_EMPTY');

  const enrolled = upsertForgeLocalVaultEntry({ origin, account, kind, secret }, options);
  return { ...enrolled, keychainKind };
}
