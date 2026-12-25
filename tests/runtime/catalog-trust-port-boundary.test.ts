import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertFirstPartyPluginRepositoryTrusted,
  loadPackagedPluginTrustPolicy,
} from '../../src/runtime/plugins/catalog-trust';

describe('catalog-trust port boundary', () => {
  test('accepts canonical HTTPS repository URLs and policy prefixes without explicit non-default ports', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-catalog-trust-'));
    try {
      const policyPath = join(dir, 'policy.json');
      writeFileSync(
        policyPath,
        JSON.stringify({ schemaVersion: 1, firstPartyRepositoryPrefixes: ['https://github.com/moretea-labs/'] }),
      );
      expect(assertFirstPartyPluginRepositoryTrusted('https://github.com/moretea-labs/plugin.git', policyPath)).toBe(
        'https://github.com/moretea-labs/plugin.git',
      );
      expect(assertFirstPartyPluginRepositoryTrusted('https://github.com:443/moretea-labs/plugin.git', policyPath)).toBe(
        'https://github.com/moretea-labs/plugin.git',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects non-default ports in repository URLs and trust policy prefixes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-catalog-trust-'));
    try {
      const validPolicy = join(dir, 'valid.json');
      writeFileSync(
        validPolicy,
        JSON.stringify({ schemaVersion: 1, firstPartyRepositoryPrefixes: ['https://github.com/moretea-labs/'] }),
      );
      expect(() =>
        assertFirstPartyPluginRepositoryTrusted('https://github.com:8443/moretea-labs/plugin.git', validPolicy),
      ).toThrow(/PLUGIN_TRUST_REPOSITORY_URL_INVALID/);
      expect(() =>
        assertFirstPartyPluginRepositoryTrusted('https://github.com:80/moretea-labs/plugin.git', validPolicy),
      ).toThrow(/PLUGIN_TRUST_REPOSITORY_URL_INVALID/);

      const badPolicy = join(dir, 'bad-port.json');
      writeFileSync(
        badPolicy,
        JSON.stringify({ schemaVersion: 1, firstPartyRepositoryPrefixes: ['https://github.com:8443/moretea-labs/'] }),
      );
      expect(() => loadPackagedPluginTrustPolicy(badPolicy)).toThrow(/PLUGIN_TRUST_POLICY_INVALID/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
