import { spawnSync } from 'node:child_process';
import { writeMacKeychainGenericPassword } from '../../safe-tooling/mac-keychain-write';

export const MAIL_KEYCHAIN_SERVICE = 'forge.mail.imap_smtp';

export interface MailCredentialStore {
  readSecret(account: string): string | undefined;
  writeSecret(account: string, secret: string): void;
  hasSecret(account: string): boolean;
}

const inMemoryOverrides = new Map<string, string>();

/** Test-only helper to avoid mutating the host macOS Keychain during unit tests. */
export function setMailCredentialTestOverride(account: string, secret: string | undefined): void {
  const key = account.trim().toLowerCase();
  if (secret === undefined) {
    inMemoryOverrides.delete(key);
  } else {
    inMemoryOverrides.set(key, secret);
  }
}

export function clearMailCredentialTestOverrides(): void {
  inMemoryOverrides.clear();
}

export function readMailKeychainSecret(account: string): string | undefined {
  const normalized = account.trim().toLowerCase();
  if (!normalized) return undefined;
  if (inMemoryOverrides.has(normalized)) {
    return inMemoryOverrides.get(normalized);
  }
  if (process.platform !== 'darwin') return undefined;
  const result = spawnSync(
    '/usr/bin/security',
    ['find-generic-password', '-s', MAIL_KEYCHAIN_SERVICE, '-a', normalized, '-w'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    },
  );
  if (result.error || result.signal || result.status !== 0 || typeof result.stdout !== 'string') {
    return undefined;
  }
  const secret = result.stdout.replace(/\r?\n$/, '');
  return secret.length > 0 ? secret : undefined;
}

export function writeMailKeychainSecret(account: string, secret: string): void {
  const normalized = account.trim().toLowerCase();
  const trimmed = secret.trim();
  if (!normalized || !trimmed) {
    throw new Error('MAIL_CREDENTIAL_INVALID: account and authorization code are required.');
  }
  if (inMemoryOverrides.has(normalized) || process.env.FORGE_MAIL_TEST_IN_MEMORY_KEYCHAIN === '1') {
    inMemoryOverrides.set(normalized, trimmed);
    return;
  }
  writeMacKeychainGenericPassword(MAIL_KEYCHAIN_SERVICE, normalized, trimmed);
}

export function hasMailKeychainSecret(account: string): boolean {
  return Boolean(readMailKeychainSecret(account));
}
