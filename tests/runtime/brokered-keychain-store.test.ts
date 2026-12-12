import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BrokeredKeychainStoreError,
  createKeychainBrokeredSecretResolver,
  deleteBrokeredSecret,
  hasBrokeredSecret,
  readBrokeredSecretWithStatus,
  storeBrokeredSecretFromStdin,
  type KeychainSpawnRunner,
} from '../../src/runtime/safe-tooling/brokered-keychain-store';
import {
  enrollBrokeredCredentialConnection,
  executeWithBrokeredCredential,
} from '../../src/runtime/safe-tooling/brokered-connection-authorization';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-brokered-kc-'));
  dirs.push(dir);
  return dir;
}

describe('BrokeredKeychainStore (#288)', () => {
  test('writes strictly via security -i stdin (never argv) and verifies read-back', () => {
    const store = new Map<string, string>();
    const observedArgs: string[][] = [];

    const runner: KeychainSpawnRunner = (_file, args, options) => {
      observedArgs.push([...args]);
      if (args[0] === '-i') {
        const line = options.input ?? '';
        const match = /-s "([^"]+)" -a "([^"]+)" -w "([^"]+)"/.exec(line);
        if (match) store.set(`${match[1]}::${match[2]}`, match[3]!);
        return { status: 0, stdout: '', stderr: '', error: undefined, signal: null };
      }
      if (args[0] === 'find-generic-password') {
        const key = `${args[2]}::${args[4]}`;
        const val = store.get(key);
        if (!val) return { status: 44, stdout: '', stderr: '', error: undefined, signal: null };
        return { status: 0, stdout: `${val}\n`, stderr: '', error: undefined, signal: null };
      }
      if (args[0] === 'delete-generic-password') {
        const key = `${args[2]}::${args[4]}`;
        const existed = store.delete(key);
        return { status: existed ? 0 : 44, stdout: '', stderr: '', error: undefined, signal: null };
      }
      return { status: 1, stdout: '', stderr: 'unexpected', error: undefined, signal: null };
    };

    const secret = 'vercel_secret_991122';
    const stored = storeBrokeredSecretFromStdin({
      service: 'com.moretea.forge.vercel',
      account: 'moretea-studio',
      secret,
      platform: 'darwin',
      runner,
    });
    expect(stored).toEqual({ stored: true, secretMaterialReturned: false });
    // Ensure secret NEVER appeared in any subprocess argv
    expect(JSON.stringify(observedArgs)).not.toContain(secret);

    expect(
      hasBrokeredSecret({
        service: 'com.moretea.forge.vercel',
        account: 'moretea-studio',
        platform: 'darwin',
        runner,
      }),
    ).toEqual({ present: true, keychainLocked: false, secretMaterialReturned: false });

    expect(
      readBrokeredSecretWithStatus({
        service: 'com.moretea.forge.vercel',
        account: 'moretea-studio',
        platform: 'darwin',
        runner,
      }),
    ).toEqual({ status: 'ok', secret });

    expect(
      deleteBrokeredSecret({
        service: 'com.moretea.forge.vercel',
        account: 'moretea-studio',
        platform: 'darwin',
        runner,
      }),
    ).toEqual({ deleted: true, secretMaterialReturned: false });
  });

  test('detects locked Keychain (exit 36) and surfaces lock error to brokered execution', async () => {
    const lockedRunner: KeychainSpawnRunner = () => ({
      status: 36,
      stdout: '',
      stderr: 'security: SecKeychainSearchCopyNext: User interaction is not allowed.',
      error: undefined,
      signal: null,
    });

    expect(
      hasBrokeredSecret({
        service: 'com.moretea.forge.vercel',
        account: 'moretea-studio',
        platform: 'darwin',
        runner: lockedRunner,
      }),
    ).toEqual({ present: false, keychainLocked: true, secretMaterialReturned: false });

    const controllerHome = tempHome();
    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred_kc_locked',
      endpoint: 'https://api.vercel.com',
      protocol: 'api_key',
      provider: 'api',
      account: 'moretea-studio',
      executionNodeId: 'mac-local',
      allowedBusinessScopes: ['read'],
      confirmAuthorization: true,
      expiresInMinutes: 30,
    });

    const resolver = createKeychainBrokeredSecretResolver({
      service: 'com.moretea.forge.vercel',
      account: 'moretea-studio',
      platform: 'darwin',
      runner: lockedRunner,
    });

    await expect(
      executeWithBrokeredCredential({
        controllerHome,
        credentialRef: 'cred_kc_locked',
        endpoint: 'https://api.vercel.com',
        executionNodeId: 'mac-local',
        businessScope: 'read',
        account: 'moretea-studio',
        recordInboxHandoffOnBlock: true,
        resolveSecret: resolver,
        execute: () => ({ ok: true }),
      }),
    ).rejects.toThrow(BrokeredKeychainStoreError);
  });
});
