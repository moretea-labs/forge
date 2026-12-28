import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  isLocalOrPrivateHost,
  readAutopilotProviderApiKey,
  readAutopilotProviderProfile,
  resolveAutopilotProviderSelection,
  autopilotProviderReadiness,
  autopilotProviderReadinessAsync,
  clearAutopilotProviderKeyCache,
} from '../../src/runtime/autopilot/provider-config';

function fixtureHome(): string {
  return mkdtempSync(join(tmpdir(), 'forge-autopilot-provider-v2-'));
}

test('reads the selected schema-v2 protocol profile used by the current Client', () => {
  const home = fixtureHome();
  try {
    const profileDir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(profileDir, 'local-api.json'),
      JSON.stringify({
        schemaVersion: 2,
        defaultProvider: 'api:primary',
        apiProfiles: [
          {
            id: 'primary',
            label: 'Primary',
            endpoint: 'https://api-one.example.invalid/v1',
            model: 'model-a',
            apiProtocol: 'openai',
            credentialRef: 'fixture-credential-ref',
          },
        ],
      }),
    );
    expect(readAutopilotProviderProfile(home, {})).toEqual({
      endpoint: 'https://api-one.example.invalid/v1',
      protocol: 'chat_completions',
      model: 'model-a',
      source: 'desktop-local-api',
    });
    expect(readAutopilotProviderApiKey('https://api-one.example.invalid/v1', {}, home)).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('uses the selected schema-v2 profile instead of the first profile', () => {
  const home = fixtureHome();
  try {
    const profileDir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(profileDir, 'local-api.json'),
      JSON.stringify({
        schemaVersion: 2,
        defaultProvider: 'api:selected',
        apiProfiles: [
          { id: 'other', endpoint: 'https://api-one.example.invalid/v1', model: 'model-a', apiProtocol: 'responses' },
          { id: 'selected', endpoint: 'https://api-two.example.invalid/v1', model: 'model-b', apiProtocol: 'openai' },
        ],
      }),
    );
    expect(readAutopilotProviderProfile(home, {})).toMatchObject({
      endpoint: 'https://api-two.example.invalid/v1',
      protocol: 'chat_completions',
      model: 'model-b',
      source: 'desktop-local-api',
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('headless Runtime selects an explicitly configured protocol profile without Desktop settings', () => {
  const home = fixtureHome();
  try {
    const env = {
      FORGE_AUTOPILOT_API_ENDPOINT: 'https://runtime.example.invalid/v1/',
      FORGE_AUTOPILOT_API_MODEL: 'runtime-model',
      FORGE_AUTOPILOT_API_PROTOCOL: 'responses',
      FORGE_AUTOPILOT_API_KEY: 'fixture-runtime-key',
    };
    expect(readAutopilotProviderProfile(home, env)).toMatchObject({
      endpoint: 'https://runtime.example.invalid/v1',
      model: 'runtime-model',
      protocol: 'responses',
      source: 'runtime-environment',
    });
    expect(readAutopilotProviderApiKey('https://runtime.example.invalid/v1', env, home)).toBe(
      env.FORGE_AUTOPILOT_API_KEY,
    );
    expect(readAutopilotProviderApiKey('https://other.example.invalid/v1', env, home)).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('invalid explicitly selected Runtime profile does not silently fall back to a model', () => {
  const home = fixtureHome();
  try {
    expect(() =>
      readAutopilotProviderProfile(home, {
        FORGE_AUTOPILOT_API_ENDPOINT: 'https://runtime.example.invalid/v1',
      }),
    ).toThrow('AUTOPILOT_RUNTIME_API_PROFILE_INVALID');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('missing protocol profile stays unavailable instead of selecting a vendor default', () => {
  const home = fixtureHome();
  try {
    expect(readAutopilotProviderProfile(home, {})).toBeUndefined();
    expect(readAutopilotProviderApiKey('https://unconfigured.example.invalid/v1', {}, home)).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('explicit Codex selection never silently becomes the first API profile', () => {
  const home = fixtureHome();
  try {
    const dir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'local-api.json'),
      JSON.stringify({
        schemaVersion: 2,
        defaultProvider: 'codex_chatgpt',
        apiProfiles: [{ id: 'old', endpoint: 'https://old.example.invalid/v1', model: 'old', apiProtocol: 'openai' }],
      }),
    );
    const selection = resolveAutopilotProviderSelection(home, {});
    expect(selection.blocker).toBeUndefined();
    expect(selection.profile).toEqual({
      endpoint: 'local:codex-chatgpt',
      protocol: 'responses',
      model: 'codex-chatgpt',
      authOptional: true,
      source: 'desktop-local-api',
    });
    const readiness = autopilotProviderReadiness(undefined, home, {});
    expect(readiness.ready).toBe(true);
    expect(readiness.credentialSource).toBe('optional-auth');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('managed credential selection resolves credentialRef instead of rejecting transport', () => {
  const home = fixtureHome();
  try {
    const dir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'local-api.json'),
      JSON.stringify({
        schemaVersion: 2,
        defaultProvider: 'api:selected',
        apiProfiles: [
          {
            id: 'selected',
            endpoint: 'https://selected.example.invalid/v1',
            model: 'model',
            apiProtocol: 'openai',
            credentialRef: 'cred_fixture',
          },
        ],
      }),
    );
    const result = autopilotProviderReadiness(undefined, home, {});
    expect(result.ready).toBe(false);
    expect(result.blocker).toBe('endpoint_credential_missing');
    expect(result.profile?.credentialRef).toBe('cred_fixture');
    expect(result.profile?.model).toBe('model');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('pinned Run readiness uses the original endpoint, not the current default', () => {
  const home = fixtureHome();
  try {
    const env = {
      FORGE_AUTOPILOT_API_ENDPOINT: 'https://current.example.invalid/v1',
      FORGE_AUTOPILOT_API_PROTOCOL: 'responses',
      FORGE_AUTOPILOT_API_MODEL: 'new',
      FORGE_AUTOPILOT_API_KEY: 'synthetic-test-key',
    };
    expect(autopilotProviderReadiness(undefined, home, env).ready).toBe(true);
    const result = autopilotProviderReadiness(
      {
        endpoint: 'https://original.example.invalid/v1',
        protocol: 'chat_completions',
        model: 'original',
      },
      home,
      env,
    );
    expect(result.ready).toBe(false);
    expect(result.profile?.model).toBe('original');
    expect(result.blocker).toBe('endpoint_credential_missing');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('authOptional and private LAN profiles are ready without mandatory API key', () => {
  const home = fixtureHome();
  try {
    const dir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    mkdirSync(dir, { recursive: true });
    const lanEndpoint = 'http://' + '192.168.1.20:11434/v1';
    writeFileSync(
      join(dir, 'local-api.json'),
      JSON.stringify({
        schemaVersion: 2,
        defaultProvider: 'api:lan',
        apiProfiles: [
          {
            id: 'lan',
            endpoint: lanEndpoint,
            model: 'qwen2.5-coder:14b',
            apiProtocol: 'openai',
            authOptional: true,
          },
        ],
      }),
    );
    const result = autopilotProviderReadiness(undefined, home, {});
    expect(result.ready).toBe(true);
    expect(result.credentialSource).toBe('optional-auth');
    expect(result.profile?.endpoint).toBe(lanEndpoint);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('isLocalOrPrivateHost enforces strict IPv4 octet and .local host boundaries', () => {
  expect(isLocalOrPrivateHost('localhost')).toBe(true);
  expect(isLocalOrPrivateHost('127.0.0.1')).toBe(true);
  expect(isLocalOrPrivateHost('::1')).toBe(true);
  expect(isLocalOrPrivateHost('[::1]')).toBe(true);
  expect(isLocalOrPrivateHost('mac-mini.local')).toBe(true);
  expect(isLocalOrPrivateHost('10.0.0.1')).toBe(true);
  expect(isLocalOrPrivateHost('192.168.1.20')).toBe(true);
  expect(isLocalOrPrivateHost('172.16.5.4')).toBe(true);
  expect(isLocalOrPrivateHost('100.88.1.2')).toBe(true);

  expect(isLocalOrPrivateHost('')).toBe(false);
  expect(isLocalOrPrivateHost('   ')).toBe(false);
  expect(isLocalOrPrivateHost('.local')).toBe(false);
  expect(isLocalOrPrivateHost('..local')).toBe(false);
  expect(isLocalOrPrivateHost('.mac.local')).toBe(false);
  expect(isLocalOrPrivateHost('mac..local')).toBe(false);
  expect(isLocalOrPrivateHost('a..b.local')).toBe(false);
  expect(isLocalOrPrivateHost('fe80::1')).toBe(false);
  expect(isLocalOrPrivateHost('ff02::1')).toBe(false);
  expect(isLocalOrPrivateHost('::')).toBe(false);
  expect(isLocalOrPrivateHost('0.0.0.0')).toBe(false);
  expect(isLocalOrPrivateHost('::ffff:127.0.0.1')).toBe(false);
  expect(isLocalOrPrivateHost('10.0.0.1.attacker.example')).toBe(false);
  expect(isLocalOrPrivateHost('192.168.1.1.nip.io')).toBe(false);
  expect(isLocalOrPrivateHost('172.16.0.1.evil.com')).toBe(false);
  expect(isLocalOrPrivateHost('10..0.0.1')).toBe(false);
  expect(isLocalOrPrivateHost('+10.0.0.1')).toBe(false);
  expect(isLocalOrPrivateHost('0x0a.0.0.1')).toBe(false);
  expect(isLocalOrPrivateHost('10. .0.1')).toBe(false);
  expect(isLocalOrPrivateHost('10.0.0.256')).toBe(false);
  expect(isLocalOrPrivateHost('api.example.com')).toBe(false);
});

test('resolves managed credential through trusted forge-desktop helper when present', async () => {
  if (process.platform !== 'darwin') return;
  const home = fixtureHome();
  try {
    clearAutopilotProviderKeyCache();
    const profileDir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    const helperDir = join(home, 'Applications', 'Forge.app', 'Contents', 'MacOS');
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(helperDir, { recursive: true });
    const helperPath = join(helperDir, 'forge-desktop');
    writeFileSync(
      helperPath,
      '#!/bin/sh\nif [ "$1" = "--resolve-managed-credential" ]; then\n  echo \'{"ok":true,"secret":"sk-trusted-helper"}\'\n  exit 0\nfi\nexit 1\n',
    );
    chmodSync(helperPath, 0o755);
    writeFileSync(
      join(profileDir, 'local-api.json'),
      JSON.stringify({
        schemaVersion: 2,
        defaultProvider: 'api:wokey',
        apiProfiles: [
          {
            id: 'wokey',
            endpoint: 'https://wokey.example.invalid/v1',
            model: 'deepseek-v4.1-flash',
            apiProtocol: 'openai',
            credentialRef: 'cred_wokeyfixture',
          },
        ],
      }),
    );
    const syncResult = autopilotProviderReadiness(undefined, home, {});
    expect(syncResult.ready).toBe(true);
    expect(syncResult.credentialSource).toBe('managed-credential');

    clearAutopilotProviderKeyCache();
    const asyncResult = await autopilotProviderReadinessAsync(undefined, home, {});
    expect(asyncResult.ready).toBe(true);
    expect(asyncResult.credentialSource).toBe('managed-credential');
  } finally {
    clearAutopilotProviderKeyCache();
    rmSync(home, { recursive: true, force: true });
  }
});

test('preserves structured keychain-blocked JSON from forge-desktop helper on non-zero exit', async () => {
  if (process.platform !== 'darwin') return;
  const home = fixtureHome();
  try {
    clearAutopilotProviderKeyCache();
    const profileDir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    const helperDir = join(home, 'Applications', 'Forge.app', 'Contents', 'MacOS');
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(helperDir, { recursive: true });
    const helperPath = join(helperDir, 'forge-desktop');
    writeFileSync(
      helperPath,
      '#!/bin/sh\nif [ "$1" = "--resolve-managed-credential" ]; then\n  echo "helper diagnostic line"\n  echo \'{"ok":false,"code":"FORGE_DESKTOP_CREDENTIAL_KEYCHAIN_ACCESS_NOT_TRUSTED"}\'\n  exit 1\nfi\nexit 1\n',
    );
    chmodSync(helperPath, 0o755);
    writeFileSync(
      join(profileDir, 'local-api.json'),
      JSON.stringify({
        schemaVersion: 2,
        defaultProvider: 'api:wokey',
        apiProfiles: [
          {
            id: 'wokey',
            endpoint: 'https://wokey.example.invalid/v1',
            model: 'deepseek-v4.1-flash',
            apiProtocol: 'openai',
            credentialRef: 'cred_trustedblocked1',
          },
        ],
      }),
    );
    const syncResult = autopilotProviderReadiness(undefined, home, {});
    expect(syncResult.ready).toBe(false);
    expect(syncResult.blocker).toBe('endpoint_credential_access_blocked');

    clearAutopilotProviderKeyCache();
    const asyncResult = await autopilotProviderReadinessAsync(undefined, home, {});
    expect(asyncResult.ready).toBe(false);
    expect(asyncResult.blocker).toBe('endpoint_credential_access_blocked');
  } finally {
    clearAutopilotProviderKeyCache();
    rmSync(home, { recursive: true, force: true });
  }
});
