import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type KeychainSpawnRunner = (
  file: string,
  args: readonly string[],
  options: {
    encoding: 'utf8';
    input?: string;
    stdio: ['pipe', 'pipe', 'pipe'] | ['pipe', 'ignore', 'ignore'];
    timeout: number;
  },
) => Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error' | 'signal'>;

export class BrokeredKeychainStoreError extends Error {
  constructor(
    readonly code:
      | 'BROKERED_KEYCHAIN_LOCKED'
      | 'BROKERED_KEYCHAIN_NOT_FOUND'
      | 'BROKERED_KEYCHAIN_UNAVAILABLE'
      | 'BROKERED_KEYCHAIN_ARGUMENT_INVALID'
      | 'BROKERED_KEYCHAIN_WRITE_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'BrokeredKeychainStoreError';
  }
}

export type BrokeredSecretReadResult =
  | { status: 'ok'; secret: string }
  | { status: 'not_found' }
  | { status: 'keychain_locked' }
  | { status: 'unavailable' };

const SAFE_KEYCHAIN_TOKEN = /^[A-Za-z0-9._:@/-]{1,256}$/;

function validateIdentifier(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed || !SAFE_KEYCHAIN_TOKEN.test(trimmed)) {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_ARGUMENT_INVALID', `Invalid Keychain ${field} identifier.`);
  }
  return trimmed;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function quoteSecurityPath(value: string): string {
  if (!value || hasControlChar(value)) {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_ARGUMENT_INVALID', 'Invalid Keychain path.');
  }
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function defaultKeychainPath(home = homedir()): string {
  return join(home, 'Library', 'Keychains', 'login.keychain-db');
}

function defaultRunner(): KeychainSpawnRunner {
  return (file, args, options) =>
    spawnSync(file, args, {
      encoding: options.encoding,
      input: options.input,
      stdio: options.stdio,
      timeout: options.timeout,
    });
}

export function isMacKeychainLockedReply(status: number | null, stderr?: string): boolean {
  if (status === 36) return true;
  return Boolean(stderr && /errSecInteractionNotAllowed|User interaction is not allowed/i.test(stderr));
}

export function readBrokeredSecretWithStatus(input: {
  service: string;
  account: string;
  keychainPath?: string;
  platform?: NodeJS.Platform;
  runner?: KeychainSpawnRunner;
}): BrokeredSecretReadResult {
  if ((input.platform ?? process.platform) !== 'darwin') return { status: 'unavailable' };
  const service = validateIdentifier(input.service, 'service');
  const account = validateIdentifier(input.account, 'account');
  const keychainPath = input.keychainPath ?? defaultKeychainPath();
  const runner = input.runner ?? defaultRunner();

  const reply = runner(
    '/usr/bin/security',
    ['find-generic-password', '-s', service, '-a', account, '-w', keychainPath],
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000 },
  );
  if (reply.error || reply.signal) return { status: 'unavailable' };
  if (reply.status === 44) return { status: 'not_found' };
  if (isMacKeychainLockedReply(reply.status, typeof reply.stderr === 'string' ? reply.stderr : undefined)) {
    return { status: 'keychain_locked' };
  }
  if (reply.status !== 0) return { status: 'unavailable' };
  const secret = typeof reply.stdout === 'string' ? reply.stdout.trim() : '';
  if (!secret) return { status: 'not_found' };
  return { status: 'ok', secret };
}

export function hasBrokeredSecret(input: {
  service: string;
  account: string;
  keychainPath?: string;
  platform?: NodeJS.Platform;
  runner?: KeychainSpawnRunner;
}): { present: boolean; keychainLocked: boolean; secretMaterialReturned: false } {
  const result = readBrokeredSecretWithStatus(input);
  return {
    present: result.status === 'ok',
    keychainLocked: result.status === 'keychain_locked',
    secretMaterialReturned: false,
  };
}

/**
 * Writes a brokered credential to macOS Login Keychain strictly via `security -i` stdin
 * (never subprocess argv) and verifies read-back before reporting success.
 */
export function storeBrokeredSecretFromStdin(input: {
  service: string;
  account: string;
  secret: string;
  keychainPath?: string;
  platform?: NodeJS.Platform;
  runner?: KeychainSpawnRunner;
}): { stored: true; secretMaterialReturned: false } {
  if ((input.platform ?? process.platform) !== 'darwin') {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_UNAVAILABLE', 'macOS Keychain is unavailable.');
  }
  const service = validateIdentifier(input.service, 'service');
  const account = validateIdentifier(input.account, 'account');
  const secret = input.secret.trim();
  if (!secret || secret.includes('\r') || secret.includes('\n') || secret.includes('\0')) {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_ARGUMENT_INVALID', 'Secret value is invalid.');
  }
  const keychainPath = input.keychainPath ?? defaultKeychainPath();
  const runner = input.runner ?? defaultRunner();
  const escapedSecret = secret.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const command = `add-generic-password -U -s "${service}" -a "${account}" -w "${escapedSecret}" ${quoteSecurityPath(keychainPath)}\n`;

  const write = runner('/usr/bin/security', ['-i'], {
    encoding: 'utf8',
    input: command,
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 5000,
  });
  if (write.error || write.signal) {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_UNAVAILABLE', 'Keychain write failed.');
  }
  const verified = readBrokeredSecretWithStatus({
    service,
    account,
    keychainPath,
    platform: input.platform,
    runner,
  });
  if (verified.status === 'keychain_locked') {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_LOCKED', 'macOS Login Keychain is locked.');
  }
  if (verified.status !== 'ok' || verified.secret !== secret) {
    throw new BrokeredKeychainStoreError(
      'BROKERED_KEYCHAIN_WRITE_FAILED',
      'Keychain write verification failed: stored value could not be confirmed.',
    );
  }
  return { stored: true, secretMaterialReturned: false };
}

export function deleteBrokeredSecret(input: {
  service: string;
  account: string;
  keychainPath?: string;
  platform?: NodeJS.Platform;
  runner?: KeychainSpawnRunner;
}): { deleted: boolean; secretMaterialReturned: false } {
  if ((input.platform ?? process.platform) !== 'darwin') {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_UNAVAILABLE', 'macOS Keychain is unavailable.');
  }
  const service = validateIdentifier(input.service, 'service');
  const account = validateIdentifier(input.account, 'account');
  const keychainPath = input.keychainPath ?? defaultKeychainPath();
  const runner = input.runner ?? defaultRunner();
  const reply = runner('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account, keychainPath], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 5000,
  });
  if (reply.error || reply.signal) {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_UNAVAILABLE', 'Keychain delete failed.');
  }
  if (reply.status === 44) return { deleted: false, secretMaterialReturned: false };
  if (isMacKeychainLockedReply(reply.status, typeof reply.stderr === 'string' ? reply.stderr : undefined)) {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_LOCKED', 'macOS Login Keychain is locked.');
  }
  if (reply.status !== 0) {
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_UNAVAILABLE', 'Keychain delete failed.');
  }
  return { deleted: true, secretMaterialReturned: false };
}

/**
 * Returns a `resolveSecret` callback compatible with `executeWithBrokeredCredential()`.
 * Surfaces `GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED` on locked Keychain so unattended execution
 * automatically coalesces a secret-free `rh_inbox` unlock handoff.
 */
export function createKeychainBrokeredSecretResolver(input: {
  service: string;
  account: string;
  keychainPath?: string;
  platform?: NodeJS.Platform;
  runner?: KeychainSpawnRunner;
}): () => string {
  return () => {
    const result = readBrokeredSecretWithStatus(input);
    if (result.status === 'ok') return result.secret;
    if (result.status === 'keychain_locked') {
      const error = new BrokeredKeychainStoreError(
        'BROKERED_KEYCHAIN_LOCKED',
        'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED: macOS Login Keychain is locked.',
      );
      throw error;
    }
    if (result.status === 'not_found') {
      throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_NOT_FOUND', 'Brokered credential not found in Keychain.');
    }
    throw new BrokeredKeychainStoreError('BROKERED_KEYCHAIN_UNAVAILABLE', 'macOS Login Keychain is unavailable.');
  };
}
