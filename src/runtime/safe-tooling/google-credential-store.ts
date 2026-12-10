import { execFileSync } from 'child_process';
import { writeMacKeychainGenericPassword } from './mac-keychain-write';

export type StoredGoogleService = 'gmail' | 'calendar' | 'tasks' | 'google-workspace';
export type StoredGoogleCredentialKind = 'refresh-token' | 'client-secret';
export type GoogleCredentialStoreErrorCode =
  | 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED'
  | 'GOOGLE_CREDENTIAL_STORE_UNAVAILABLE';

export class GoogleCredentialStoreError extends Error {
  readonly code: GoogleCredentialStoreErrorCode;
  readonly service: StoredGoogleService;
  readonly kind: StoredGoogleCredentialKind;

  constructor(
    code: GoogleCredentialStoreErrorCode,
    service: StoredGoogleService,
    kind: StoredGoogleCredentialKind,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'GoogleCredentialStoreError';
    this.code = code;
    this.service = service;
    this.kind = kind;
  }
}

export function isMacKeychainLockedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; stderr?: unknown; message?: unknown };
  if (err.status === 36) return true;
  const stderr = Buffer.isBuffer(err.stderr)
    ? err.stderr.toString('utf-8')
    : typeof err.stderr === 'string'
      ? err.stderr
      : '';
  const message = typeof err.message === 'string' ? err.message : '';
  return /user interaction is not allowed|keychain.*locked|errSecInteractionNotAllowed|errSecAuthFailed/i.test(
    `${stderr}\n${message}`,
  );
}

export interface GoogleCredentialStoreAdapter {
  available(): boolean;
  read(service: StoredGoogleService, kind?: StoredGoogleCredentialKind): string | undefined;
  write(service: StoredGoogleService, value: string, kind?: StoredGoogleCredentialKind): void;
}

const KEYCHAIN_SERVICE_PREFIX = 'forge.google-oauth';
const KEYCHAIN_ACCOUNT: Record<StoredGoogleCredentialKind, string> = {
  'refresh-token': 'refresh-token',
  'client-secret': 'client-secret',
};

function keychainService(service: StoredGoogleService): string {
  return `${KEYCHAIN_SERVICE_PREFIX}.${service}`;
}

const macKeychainAdapter: GoogleCredentialStoreAdapter = {
  available: () => process.platform === 'darwin',
  read(service, kind = 'refresh-token') {
    if (process.platform !== 'darwin') return undefined;
    try {
      const value = execFileSync(
        '/usr/bin/security',
        ['find-generic-password', '-s', keychainService(service), '-a', KEYCHAIN_ACCOUNT[kind], '-w'],
        {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 2_000,
        },
      ).trim();
      return value || undefined;
    } catch (error) {
      if (isMacKeychainLockedError(error)) {
        throw new GoogleCredentialStoreError(
          'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED',
          service,
          kind,
          'macOS Login Keychain is locked; unlock the Mac or login keychain to resume unattended OAuth refresh.',
        );
      }
      return undefined;
    }
  },
  write(service, value, kind = 'refresh-token') {
    if (process.platform !== 'darwin') {
      throw new Error(
        'GOOGLE_CREDENTIAL_STORE_UNAVAILABLE: macOS Keychain is required for local OAuth credential persistence',
      );
    }
    writeMacKeychainGenericPassword(keychainService(service), KEYCHAIN_ACCOUNT[kind], value);
  },
};

let adapter: GoogleCredentialStoreAdapter = macKeychainAdapter;

export function setGoogleCredentialStoreAdapterForTest(next?: GoogleCredentialStoreAdapter): void {
  adapter = next ?? macKeychainAdapter;
}

export function googleCredentialStoreStatus(): Record<string, unknown> {
  return {
    backend: process.platform === 'darwin' ? 'macos-keychain' : 'unavailable',
    available: adapter.available(),
    repositoryPersistence: false,
    controllerStatePersistence: false,
    credentialKinds: ['refresh-token', 'client-secret'],
  };
}

export type GoogleCredentialReadStatus =
  | { status: 'ok'; value: string; source: string }
  | {
      status: 'keychain_locked';
      service: StoredGoogleService;
      kind: StoredGoogleCredentialKind;
      errorCode: 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED';
    }
  | { status: 'unavailable' }
  | { status: 'not_found' };

export function readStoredGoogleCredentialWithStatus(
  service: StoredGoogleService,
  kind: StoredGoogleCredentialKind,
): GoogleCredentialReadStatus {
  if (!adapter.available()) return { status: 'unavailable' };
  const candidates: StoredGoogleService[] =
    service === 'google-workspace' ? ['google-workspace'] : [service, 'google-workspace'];
  for (const candidate of candidates) {
    try {
      // Keychain is the authority: another Forge process may have rotated this credential.
      const value = adapter.read(candidate, kind)?.trim();
      if (!value) continue;
      return { status: 'ok', value, source: `keychain:${candidate}:${kind}` };
    } catch (error) {
      if (error instanceof GoogleCredentialStoreError && error.code === 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED') {
        return {
          status: 'keychain_locked',
          service: candidate,
          kind,
          errorCode: 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED',
        };
      }
      if (isMacKeychainLockedError(error)) {
        return {
          status: 'keychain_locked',
          service: candidate,
          kind,
          errorCode: 'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED',
        };
      }
      throw error;
    }
  }
  return { status: 'not_found' };
}

function readStoredGoogleCredential(
  service: StoredGoogleService,
  kind: StoredGoogleCredentialKind,
): { value: string; source: string } | undefined {
  const result = readStoredGoogleCredentialWithStatus(service, kind);
  if (result.status === 'ok') return { value: result.value, source: result.source };
  if (result.status === 'keychain_locked') {
    throw new GoogleCredentialStoreError(
      'GOOGLE_CREDENTIAL_KEYCHAIN_LOCKED',
      result.service,
      result.kind,
      'macOS Login Keychain is locked; unlock the Mac or login keychain to resume unattended OAuth refresh.',
    );
  }
  return undefined;
}

function writeStoredGoogleCredential(
  service: StoredGoogleService,
  kind: StoredGoogleCredentialKind,
  value: string,
): void {
  const normalized = value.trim();
  if (!normalized)
    throw new Error(kind === 'refresh-token' ? 'GOOGLE_REFRESH_TOKEN_REQUIRED' : 'GOOGLE_CLIENT_SECRET_REQUIRED');
  if (!adapter.available()) throw new Error('GOOGLE_CREDENTIAL_STORE_UNAVAILABLE');
  adapter.write(service, normalized, kind);
}

export function readStoredGoogleRefreshToken(
  service: StoredGoogleService,
): { token: string; source: string } | undefined {
  const stored = readStoredGoogleCredential(service, 'refresh-token');
  return stored ? { token: stored.value, source: stored.source } : undefined;
}

export function writeStoredGoogleRefreshToken(service: StoredGoogleService, refreshToken: string): void {
  writeStoredGoogleCredential(service, 'refresh-token', refreshToken);
}

export function readStoredGoogleClientSecret(
  service: StoredGoogleService,
): { secret: string; source: string } | undefined {
  const stored = readStoredGoogleCredential(service, 'client-secret');
  return stored ? { secret: stored.value, source: stored.source } : undefined;
}

export function writeStoredGoogleClientSecret(service: StoredGoogleService, clientSecret: string): void {
  writeStoredGoogleCredential(service, 'client-secret', clientSecret);
}

export function importStoredGoogleClientSecretFromClipboard(service: StoredGoogleService): Record<string, unknown> {
  if (process.platform !== 'darwin' || !adapter.available()) throw new Error('GOOGLE_CREDENTIAL_STORE_UNAVAILABLE');
  const secret = execFileSync('/usr/bin/pbpaste', [], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 2_000,
  }).trim();
  if (!secret || secret.length > 1024 || /\s/.test(secret)) throw new Error('GOOGLE_CLIENT_SECRET_CLIPBOARD_INVALID');
  writeStoredGoogleClientSecret(service, secret);
  execFileSync('/usr/bin/pbcopy', [], {
    encoding: 'utf-8',
    input: '',
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 2_000,
  });
  return {
    stored: true,
    service,
    backend: 'macos-keychain',
    clipboardCleared: true,
    credentialMaterialReturned: false,
  };
}
