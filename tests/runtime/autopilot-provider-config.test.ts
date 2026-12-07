import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readAutopilotProviderApiKey, readAutopilotProviderProfile } from '../../src/runtime/autopilot/provider-config';

function fixtureHome(): string {
  return mkdtempSync(join(tmpdir(), 'forge-autopilot-provider-v2-'));
}

test('reads the selected schema-v2 protocol profile used by the current Client', () => {
  const home = fixtureHome();
  try {
    const profileDir = join(home, 'Library', 'Application Support', 'com.moretea.forge.desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'local-api.json'), JSON.stringify({
      schemaVersion: 2,
      defaultProvider: 'api:primary',
      apiProfiles: [{
        id: 'primary', label: 'Primary', endpoint: 'https://api-one.example.invalid/v1',
        model: 'model-a', apiProtocol: 'openai', credentialRef: 'fixture-credential-ref',
      }],
    }));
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
    writeFileSync(join(profileDir, 'local-api.json'), JSON.stringify({
      schemaVersion: 2,
      defaultProvider: 'api:selected',
      apiProfiles: [
        { id: 'other', endpoint: 'https://api-one.example.invalid/v1', model: 'model-a', apiProtocol: 'responses' },
        { id: 'selected', endpoint: 'https://api-two.example.invalid/v1', model: 'model-b', apiProtocol: 'openai' },
      ],
    }));
    expect(readAutopilotProviderProfile(home, {})).toMatchObject({
      endpoint: 'https://api-two.example.invalid/v1', protocol: 'chat_completions', model: 'model-b', source: 'desktop-local-api',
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
      endpoint: 'https://runtime.example.invalid/v1', model: 'runtime-model', protocol: 'responses', source: 'runtime-environment',
    });
    expect(readAutopilotProviderApiKey('https://runtime.example.invalid/v1', env, home)).toBe(env.FORGE_AUTOPILOT_API_KEY);
    expect(readAutopilotProviderApiKey('https://other.example.invalid/v1', env, home)).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('invalid explicitly selected Runtime profile does not silently fall back to a model', () => {
  const home = fixtureHome();
  try {
    expect(() => readAutopilotProviderProfile(home, {
      FORGE_AUTOPILOT_API_ENDPOINT: 'https://runtime.example.invalid/v1',
    })).toThrow('AUTOPILOT_RUNTIME_API_PROFILE_INVALID');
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
