import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  defaultVaultCommandRunner,
  normalizeEnrollmentOrigin,
  upsertForgeLocalVaultEntry,
  type UpsertVaultEntryResult,
  type VaultStorageOptions,
} from './forge-local-vault-enrollment';
import { defaultMacLoginKeychainPath, ForgeLocalVaultOwnerError } from './forge-local-vault-native-owner';

export type SupportedBrowserKind = 'chrome' | 'vivaldi' | 'edge' | 'brave' | 'arc' | 'auto';

export interface BrowserImportEntryResult extends UpsertVaultEntryResult {
  browser: Exclude<SupportedBrowserKind, 'auto'>;
}

export interface CsvImportSummary {
  imported: UpsertVaultEntryResult[];
  importedCount: number;
  skippedCount: number;
  deletedSourceFile: boolean;
  secretMaterialReturned: false;
}

interface BrowserProfileSpec {
  browser: Exclude<SupportedBrowserKind, 'auto'>;
  safeStorageService: string;
  defaultLoginDataPath: (home: string, profileName: string) => string;
}

const BROWSER_SPECS: Record<Exclude<SupportedBrowserKind, 'auto'>, BrowserProfileSpec> = {
  chrome: {
    browser: 'chrome',
    safeStorageService: 'Chrome Safe Storage',
    defaultLoginDataPath: (home, profile) =>
      join(home, 'Library', 'Application Support', 'Google', 'Chrome', profile, 'Login Data'),
  },
  vivaldi: {
    browser: 'vivaldi',
    safeStorageService: 'Vivaldi Safe Storage',
    defaultLoginDataPath: (home, profile) =>
      join(home, 'Library', 'Application Support', 'Vivaldi', profile, 'Login Data'),
  },
  edge: {
    browser: 'edge',
    safeStorageService: 'Microsoft Edge Safe Storage',
    defaultLoginDataPath: (home, profile) =>
      join(home, 'Library', 'Application Support', 'Microsoft Edge', profile, 'Login Data'),
  },
  brave: {
    browser: 'brave',
    safeStorageService: 'Brave Safe Storage',
    defaultLoginDataPath: (home, profile) =>
      join(home, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', profile, 'Login Data'),
  },
  arc: {
    browser: 'arc',
    safeStorageService: 'Arc Safe Storage',
    defaultLoginDataPath: (home, profile) =>
      join(home, 'Library', 'Application Support', 'Arc', 'User Data', profile, 'Login Data'),
  },
};

function fail(code: string): never {
  throw new ForgeLocalVaultOwnerError(code);
}

interface SqliteStatement {
  all: () => unknown[];
}

interface SqliteDb {
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

function openReadonlySqlite(dbPath: string): SqliteDb {
  const runtimeModule = process.versions.bun ? 'bun:sqlite' : 'node:sqlite';
  const req = createRequire(import.meta.url);
  const sqlite = req(runtimeModule) as {
    Database?: new (path: string, opts?: { readonly?: boolean }) => SqliteDb;
    DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => SqliteDb;
  };
  if (sqlite.Database) return new sqlite.Database(dbPath, { readonly: true });
  if (sqlite.DatabaseSync) return new sqlite.DatabaseSync(dbPath, { readOnly: true });
  fail('BROWSER_SQLITE_UNAVAILABLE');
}

export function decryptChromiumMacPasswordBlob(
  blob: Uint8Array,
  safeStoragePassword: string,
  originUrl?: string,
): string {
  const buf = Buffer.from(blob);
  if (buf.length <= 3) fail('BROWSER_PASSWORD_DECRYPT_FAILED');
  const prefix = buf.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    return buf.toString('utf8');
  }
  const derivedKey = pbkdf2Sync(safeStoragePassword, 'saltysalt', 1003, 16, 'sha1');
  const iv = Buffer.alloc(16, 0x20);
  try {
    const decipher = createDecipheriv('aes-128-cbc', derivedKey, iv);
    const decrypted = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
    try {
      if (decrypted.length > 32 && originUrl) {
        try {
          const host = new URL(originUrl).hostname;
          const hostDigest = createHash('sha256').update(host, 'utf8').digest();
          if (decrypted.subarray(0, 32).equals(hostDigest)) {
            return decrypted.subarray(32).toString('utf8');
          }
        } catch {
          // Fall through to generic check
        }
      }
      if (decrypted.length > 32) {
        const headHasBinary = decrypted.subarray(0, 32).some((b) => b < 0x20 || b > 0x7e);
        const tailText = decrypted.subarray(32).toString('utf8');
        const tailClean =
          tailText.length > 0 &&
          !Array.from(tailText).some((ch) => {
            const code = ch.charCodeAt(0);
            return (code >= 0 && code <= 8) || (code >= 14 && code <= 31) || code === 0xfffd;
          });
        if (headHasBinary && tailClean) {
          return tailText;
        }
      }
      return decrypted.toString('utf8');
    } finally {
      decrypted.fill(0);
    }
  } catch {
    fail('BROWSER_PASSWORD_DECRYPT_FAILED');
  } finally {
    derivedKey.fill(0);
  }
}

export function importVaultCredentialsFromBrowser(
  input: {
    origin: string;
    account?: string;
    browser?: SupportedBrowserKind;
    profileName?: string;
    loginDataPath?: string;
    safeStoragePassword?: string;
  },
  options?: VaultStorageOptions,
): {
  imported: BrowserImportEntryResult[];
  importedCount: number;
  browser: Exclude<SupportedBrowserKind, 'auto'>;
  secretMaterialReturned: false;
} {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') fail('BROWSER_IMPORT_UNAVAILABLE');
  const origin = normalizeEnrollmentOrigin(input.origin);
  const profileName = input.profileName?.trim() || 'Default';
  const requestedBrowser: SupportedBrowserKind = input.browser ?? 'auto';
  const home = homedir();

  const candidates: BrowserProfileSpec[] =
    requestedBrowser === 'auto'
      ? [BROWSER_SPECS.chrome, BROWSER_SPECS.vivaldi, BROWSER_SPECS.arc, BROWSER_SPECS.edge, BROWSER_SPECS.brave]
      : [BROWSER_SPECS[requestedBrowser]];

  let selectedSpec: BrowserProfileSpec | undefined;
  let dbPath: string | undefined;
  if (input.loginDataPath?.trim()) {
    const explicit = resolve(input.loginDataPath.trim());
    if (!existsSync(explicit)) fail('BROWSER_LOGIN_DATA_NOT_FOUND');
    selectedSpec = requestedBrowser === 'auto' ? BROWSER_SPECS.chrome : BROWSER_SPECS[requestedBrowser];
    dbPath = explicit;
  } else {
    for (const spec of candidates) {
      const candidatePath = spec.defaultLoginDataPath(home, profileName);
      if (existsSync(candidatePath)) {
        selectedSpec = spec;
        dbPath = candidatePath;
        break;
      }
    }
  }
  if (!selectedSpec || !dbPath) fail('BROWSER_LOGIN_DATA_NOT_FOUND');

  const runner = options?.commandRunner ?? defaultVaultCommandRunner;
  const keychainPath = options?.keychainPath ?? defaultMacLoginKeychainPath();
  let safeStoragePassword = input.safeStoragePassword;
  if (!safeStoragePassword) {
    const kcReply = runner({
      file: '/usr/bin/security',
      args: ['find-generic-password', '-s', selectedSpec.safeStorageService, '-w', keychainPath],
      timeout: 15000,
    });
    if (kcReply.error || kcReply.signal) fail('VAULT_KEYCHAIN_UNAVAILABLE');
    if (kcReply.status === 44) fail('BROWSER_SAFE_STORAGE_NOT_FOUND');
    const stderr = typeof kcReply.stderr === 'string' ? kcReply.stderr : '';
    if (kcReply.status === 36 || /errSecInteractionNotAllowed|User interaction is not allowed/i.test(stderr)) {
      fail('VAULT_KEYCHAIN_LOCKED');
    }
    if (kcReply.status !== 0) fail('BROWSER_SAFE_STORAGE_ACCESS_DENIED');
    safeStoragePassword = typeof kcReply.stdout === 'string' ? kcReply.stdout.replace(/[\r\n]+$/, '') : '';
    if (!safeStoragePassword) fail('BROWSER_SAFE_STORAGE_ACCESS_DENIED');
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'forge-browser-import-'));
  chmodSync(tempDir, 0o700);
  const tempDbPath = join(tempDir, 'Login Data');
  try {
    copyFileSync(dbPath, tempDbPath);
    chmodSync(tempDbPath, 0o600);
    const db = openReadonlySqlite(tempDbPath);
    let rows: Array<{ origin_url: string; username_value: string; password_value: Uint8Array }>;
    try {
      rows = db
        .prepare('SELECT origin_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0')
        .all() as Array<{ origin_url: string; username_value: string; password_value: Uint8Array }>;
    } finally {
      db.close();
    }

    const accountFilter = input.account?.trim();
    const matched = rows.filter((row) => {
      if (!row.origin_url || !row.username_value || !row.password_value || row.password_value.length === 0) {
        return false;
      }
      try {
        const rowUrl = new URL(row.origin_url);
        const rowHost = rowUrl.hostname.toLowerCase();
        if (
          rowUrl.protocol !== 'https:' ||
          rowUrl.username ||
          rowUrl.password ||
          !rowHost ||
          rowHost.startsWith('.') ||
          rowHost.endsWith('.') ||
          rowHost.split('.').some((label) => !label)
        ) {
          return false;
        }
        if (rowUrl.origin !== origin) return false;
        if (accountFilter && row.username_value.trim() !== accountFilter) return false;
        return true;
      } catch {
        return false;
      }
    });

    if (matched.length === 0) fail('BROWSER_CREDENTIAL_NOT_FOUND');

    const imported: BrowserImportEntryResult[] = [];
    for (const row of matched) {
      const plaintext = decryptChromiumMacPasswordBlob(row.password_value, safeStoragePassword, row.origin_url);
      if (!plaintext) continue;
      const rowOrigin = new URL(row.origin_url).origin;
      const enrolled = upsertForgeLocalVaultEntry(
        { origin: rowOrigin, account: row.username_value.trim(), kind: 'password', secret: plaintext },
        options,
      );
      imported.push({ ...enrolled, browser: selectedSpec.browser });
    }
    if (imported.length === 0) fail('BROWSER_CREDENTIAL_NOT_FOUND');
    return {
      imported,
      importedCount: imported.length,
      browser: selectedSpec.browser,
      secretMaterialReturned: false,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function parseCsvRows(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (content[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function extractTotpSecretFromOtpAuth(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase().startsWith('otpauth://')) {
    try {
      const parsed = new URL(trimmed);
      const secret = parsed.searchParams.get('secret')?.trim();
      return secret || undefined;
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

export function importVaultCredentialsFromCsv(
  input: {
    csvPath: string;
    originFilter?: string;
    deleteSourceFile?: boolean;
  },
  options?: VaultStorageOptions,
): CsvImportSummary {
  const resolvedCsv = resolve(input.csvPath.trim());
  if (!existsSync(resolvedCsv)) fail('CSV_FILE_NOT_FOUND');
  const st = lstatSync(resolvedCsv);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 5 * 1024 * 1024) {
    fail('CSV_FILE_UNSAFE');
  }

  const originFilter = input.originFilter ? normalizeEnrollmentOrigin(input.originFilter) : undefined;
  const content = readFileSync(resolvedCsv, 'utf8').replace(/^\uFEFF/, '');
  const rows = parseCsvRows(content);
  if (rows.length < 2) fail('CSV_FILE_EMPTY');

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const urlIdx = headers.findIndex((h) => h === 'url' || h === 'origin' || h === 'website' || h === 'login_uri');
  const userIdx = headers.findIndex((h) => h === 'username' || h === 'account' || h === 'login_username');
  const passIdx = headers.findIndex((h) => h === 'password' || h === 'login_password');
  const otpIdx = headers.findIndex((h) => h === 'otpauth' || h === 'totp' || h === 'login_totp');

  if (urlIdx === -1 || userIdx === -1 || passIdx === -1) {
    fail('CSV_HEADERS_UNSUPPORTED');
  }

  const imported: UpsertVaultEntryResult[] = [];
  let skippedCount = 0;

  for (let i = 1; i < rows.length; i += 1) {
    const cols = rows[i];
    const rawUrl = (cols[urlIdx] ?? '').trim();
    const rawUser = (cols[userIdx] ?? '').trim();
    const rawPass = cols[passIdx] ?? '';
    const rawOtp = otpIdx >= 0 ? (cols[otpIdx] ?? '').trim() : '';

    if (!rawUrl || !rawUser || (!rawPass && !rawOtp)) {
      skippedCount += 1;
      continue;
    }
    let normalizedOrigin: string;
    try {
      normalizedOrigin = normalizeEnrollmentOrigin(rawUrl);
    } catch {
      skippedCount += 1;
      continue;
    }
    if (originFilter && normalizedOrigin !== originFilter) {
      skippedCount += 1;
      continue;
    }
    if (rawPass) {
      imported.push(
        upsertForgeLocalVaultEntry(
          { origin: normalizedOrigin, account: rawUser, kind: 'password', secret: rawPass },
          options,
        ),
      );
    }
    if (rawOtp) {
      const totpSeed = extractTotpSecretFromOtpAuth(rawOtp);
      if (totpSeed) {
        try {
          imported.push(
            upsertForgeLocalVaultEntry(
              { origin: normalizedOrigin, account: rawUser, kind: 'totp_seed', secret: totpSeed },
              options,
            ),
          );
        } catch {
          skippedCount += 1;
        }
      }
    }
  }

  let deletedSourceFile = false;
  if (input.deleteSourceFile !== false) {
    unlinkSync(resolvedCsv);
    deletedSourceFile = true;
  }

  return {
    imported,
    importedCount: imported.length,
    skippedCount,
    deletedSourceFile,
    secretMaterialReturned: false,
  };
}
