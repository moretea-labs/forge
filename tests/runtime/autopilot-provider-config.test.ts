import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readAutopilotProviderApiKey, readAutopilotProviderProfile } from '../../src/runtime/autopilot/provider-config';

function fixtureHome(): string {
  return mkdtempSync(join(tmpdir(), 'forge-autopilot-provider-v2-'));
}

test('reads the schema-v2 Desktop default API profile used by the current Client', () => {
  const home = fixtureHome();
  try {
    const profileDir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(profileDir, 'local-api.json'),
      JSON.stringify({
        schemaVersion: 2,
        defaultProvider: 'api:deepseek-zro',
        apiProfiles: [
          {
            id: 'deepseek-zro',
            label: 'DeepSeek · Zro',
            endpoint: 'https://zro.moonmath.ai/v1',
            model: 'deepseek-v4.1-flash',
            apiProtocol: 'openai',
            credentialRef: 'managed-fixture-ref',
          },
        ],
        joyCodeModel: 'JoyAI-Code-1.6',
      }),
    );

    expect(readAutopilotProviderProfile(home, {})).toEqual({
      provider: 'deepseek',
      endpoint: 'https://zro.moonmath.ai/v1',
      protocol: 'chat_completions',
      model: 'deepseek-v4.1-flash',
      source: 'desktop-local-api',
    });

    const zroDir = join(home, '.config', 'zro');
    mkdirSync(zroDir, { recursive: true });
    const fixtureKey = ['fixture', 'zro', 'v2', 'key'].join('-');
    writeFileSync(join(zroDir, 'credentials.json'), JSON.stringify({ apiKey: fixtureKey }));
    expect(readAutopilotProviderApiKey('https://zro.moonmath.ai/v1', {}, home)).toBe(fixtureKey);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('uses the selected schema-v2 profile instead of the first API profile', () => {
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
          {
            id: 'other',
            endpoint: 'https://example.invalid/v1',
            model: 'other-model',
            apiProtocol: 'responses',
          },
          {
            id: 'selected',
            endpoint: 'https://zro.moonmath.ai/v1',
            model: 'selected-model',
            apiProtocol: 'openai',
          },
        ],
      }),
    );

    expect(readAutopilotProviderProfile(home, {})).toMatchObject({
      endpoint: 'https://zro.moonmath.ai/v1',
      protocol: 'chat_completions',
      model: 'selected-model',
      source: 'desktop-local-api',
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('headless Runtime selects an explicitly configured provider without Desktop settings', () => {
  const home = fixtureHome();
  try {
    const env = {
      FORGE_AUTOPILOT_API_ENDPOINT: 'https://example.invalid/v1/',
      FORGE_AUTOPILOT_API_MODEL: 'fixture-model',
      FORGE_AUTOPILOT_API_PROTOCOL: 'responses',
      FORGE_AUTOPILOT_API_KEY: 'fixture-runtime-key',
    };
    expect(readAutopilotProviderProfile(home, env)).toMatchObject({
      endpoint: 'https://example.invalid/v1',
      model: 'fixture-model',
      protocol: 'responses',
      source: 'runtime-environment',
    });
    expect(readAutopilotProviderApiKey('https://example.invalid/v1', env, home)).toBe(env.FORGE_AUTOPILOT_API_KEY);
    expect(readAutopilotProviderApiKey('https://other.invalid/v1', env, home)).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('invalid explicitly selected Runtime profile does not silently fall back to a model', () => {
  const home = fixtureHome();
  try {
    expect(() =>
      readAutopilotProviderProfile(home, {
        FORGE_AUTOPILOT_API_ENDPOINT: 'https://example.invalid/v1',
      }),
    ).toThrow('AUTOPILOT_RUNTIME_API_PROFILE_INVALID');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('legacy model credentials cannot fall through to an unrelated endpoint', () => {
  const home = fixtureHome();
  try {
    const env = { FORGE_DEEPSEEK_API_KEY: 'fixture-legacy-key' };
    expect(readAutopilotProviderApiKey('https://unrelated.invalid/v1', env, home)).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
