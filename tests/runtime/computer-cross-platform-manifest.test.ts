import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildBrowserPluginManifest,
  resetBrowserPluginRuntimeHooksForTest,
  setBrowserPluginRuntimeHooksForTest,
} from '../../src/runtime/plugins/browser-adapter';
import { browserPluginAdapter } from '../../src/runtime/plugins/browser-registration';
import { computerPluginAdapter } from '../../src/runtime/plugins/computer-registration';
import { setComputerPlatformForTest } from '../../src/runtime/platform/computer-platform';
import {
  derivePluginReadiness,
  getCachedPluginReadiness,
  recordPluginProbeObservation,
  resetPluginReadinessStateForTests,
} from '../../src/runtime/plugins/readiness';

const roots: string[] = [];
afterEach(() => {
  setComputerPlatformForTest(undefined);
  resetPluginReadinessStateForTests();
  resetBrowserPluginRuntimeHooksForTest();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function manifestFor(platform: 'darwin' | 'linux' | 'win32') {
  const root = mkdtempSync(join(tmpdir(), 'forge-computer-platform-contract-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), '{"name":"forge-computer-platform-contract","private":true}');
  setComputerPlatformForTest(platform);
  return computerPluginAdapter.buildManifest(1, undefined, root);
}

describe('Computer cross-platform manifest contract', () => {
  test('all platforms advertise the same action IDs, schemas, permissions and confirmation fences', () => {
    const mac = manifestFor('darwin');
    const linux = manifestFor('linux');
    const windows = manifestFor('win32');
    const contract = (actions: typeof mac.actions) =>
      actions
        .map((action) => ({
          id: action.actionId,
          risk: action.risk,
          confirmation: action.confirmation,
          scopes: action.scopes,
          argumentsSchema: action.argumentsSchema,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));

    expect(contract(linux.actions)).toEqual(contract(mac.actions));
    expect(contract(windows.actions)).toEqual(contract(mac.actions));
    const actionIds = new Set(mac.actions.map((action) => action.actionId));
    expect(actionIds.has('autofill_saved_password')).toBe(true);
    expect(actionIds.has('desktop_element_action')).toBe(true);
    const desktopAction = mac.actions.find((action) => action.actionId === 'desktop_element_action');
    const actionEnum = (
      desktopAction?.argumentsSchema as {
        properties?: { action?: { enum?: string[] } };
      }
    )?.properties?.action?.enum;
    expect(actionEnum).toContain('click');
    const desktopActionSchema = desktopAction?.argumentsSchema as {
      properties?: { selector?: { properties?: Record<string, unknown> } };
      anyOf?: Array<{ required?: string[] }>;
    };
    expect(desktopActionSchema.properties?.selector?.properties).toHaveProperty('identifier');
    expect(desktopActionSchema.properties?.selector?.properties).not.toHaveProperty('ref');
    expect(desktopActionSchema.anyOf).toContainEqual({ required: ['selector'] });
  });

  test('platform-specific Computer execution readiness must not be mistaken for cross-host native support', () => {
    const mac = manifestFor('darwin');
    const linux = manifestFor('linux');
    expect(linux.health.details?.desktop).toMatchObject({
      supported: false,
      ready: false,
    });
    expect(linux.health.details?.iphone).toMatchObject({
      supported: false,
      ready: false,
    });
    expect(mac.health.details?.desktop).toHaveProperty('supported', true);
    expect(mac.health.details?.capabilityReadiness).toMatchObject({
      browser: { supported: true, transport: 'native-browser' },
      desktop: { supported: true, transport: 'macos-native-ax' },
      windowsRelay: { supported: false, observationOnly: true },
      iphone: { supported: true, transport: 'coredevice-remotexpc' },
    });
    expect(linux.health.details?.capabilityReadiness).toMatchObject({
      desktop: { supported: false, ready: false, state: 'unsupported', transport: 'none' },
      windowsRelay: { supported: true, observationOnly: true },
      iphone: { supported: false, ready: false, state: 'unsupported' },
    });
  });

  test('WSL native Computer Browser reports missing provider, not missing packaged Playwright', () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'forge-computer-linux-provider-'));
    roots.push(root);
    const release = join(root, 'release');
    const playwright = join(release, 'package', 'node_modules', 'playwright');
    mkdirSync(playwright, { recursive: true });
    writeFileSync(join(release, 'manifest.json'), '{"schemaVersion":1}');
    writeFileSync(join(release, 'package', 'package.json'), '{"name":"forge-release"}');
    writeFileSync(join(playwright, 'package.json'), '{"name":"playwright","main":"index.js"}');
    writeFileSync(join(playwright, 'index.js'), 'module.exports = {};');
    const old = process.env.FORGE_RELEASE_PATH;
    try {
      process.env.FORGE_RELEASE_PATH = release;
      const manifest = buildBrowserPluginManifest(1, undefined, root, undefined, true);
      expect(manifest.health.details?.dependencyReady).toBe(true);
      expect(manifest.health.details?.providerUnavailable).toBe(true);
      expect(manifest.health.errors[0]).toContain('no authorized native, CDP or managed provider');
    } finally {
      if (old === undefined) delete process.env.FORGE_RELEASE_PATH;
      else process.env.FORGE_RELEASE_PATH = old;
    }
  });
});

describe('Computer capability readiness derivation (#744 / #200)', () => {
  test('derivePluginReadiness consumes structured capabilityReadiness and routes physical_device_* to iPhone readiness', () => {
    const baseMac = manifestFor('darwin');
    const structuredOnly = {
      ...baseMac,
      health: {
        ...baseMac.health,
        state: 'ready' as const,
        ready: true,
        probed: true,
        details: {
          // Omit legacy details.desktop/windowsDesktop/iphone/browser keys to prove structured capabilityReadiness is authoritative.
          capabilityReadiness: {
            browser: { supported: true, ready: false, state: 'degraded', transport: 'native-browser' },
            desktop: { supported: true, ready: true, state: 'ready', transport: 'macos-native-ax' },
            windowsRelay: { supported: false, ready: false, state: 'unsupported', observationOnly: true },
            iphone: {
              supported: true,
              ready: false,
              observationReady: true,
              inputReady: false,
              state: 'degraded',
              transport: 'coredevice-remotexpc',
            },
          },
        },
      },
    };

    const observeReadiness = derivePluginReadiness(structuredOnly, {
      actionId: 'physical_device_observe',
      targetId: 'iphone-17',
    });
    expect(observeReadiness.actionReadiness?.physical_device_observe).toEqual({
      state: 'ready',
      reason: 'Computer physical iPhone capability is ready.',
      targetId: 'iphone-17',
    });

    const tapReadiness = derivePluginReadiness(structuredOnly, {
      actionId: 'physical_device_tap',
      targetId: 'iphone-17',
    });
    expect(tapReadiness.actionReadiness?.physical_device_tap).toEqual({
      state: 'degraded',
      reason: 'Computer physical iPhone capability is not ready.',
      targetId: 'iphone-17',
    });

    const desktopReadiness = derivePluginReadiness(structuredOnly, {
      actionId: 'desktop_screenshot',
    });
    expect(desktopReadiness.actionReadiness?.desktop_screenshot).toEqual({
      state: 'ready',
      reason: 'Computer native Desktop capability is ready.',
    });

    const browserReadiness = derivePluginReadiness(structuredOnly, {
      actionId: 'browser_observe',
    });
    expect(browserReadiness.actionReadiness?.browser_observe).toEqual({
      state: 'degraded',
      reason: 'Computer native Browser capability is not ready.',
    });

    const unsupportedIphone = {
      ...structuredOnly,
      health: {
        ...structuredOnly.health,
        details: {
          capabilityReadiness: {
            browser: { supported: true, ready: true, state: 'ready', transport: 'native-browser' },
            desktop: { supported: false, ready: false, state: 'unsupported', transport: 'none' },
            windowsRelay: {
              supported: true,
              ready: false,
              transportDetected: true,
              state: 'unprobed',
              observationOnly: true,
            },
            iphone: {
              supported: false,
              ready: false,
              observationReady: false,
              inputReady: false,
              state: 'unsupported',
            },
          },
        },
      },
    };
    const blockedTap = derivePluginReadiness(unsupportedIphone, { actionId: 'physical_device_tap' });
    expect(blockedTap.actionReadiness?.physical_device_tap).toEqual({
      state: 'blocked',
      reason: 'Computer physical iPhone capability is unsupported on this host platform.',
    });
    const relayRead = derivePluginReadiness(unsupportedIphone, { actionId: 'desktop_observe' });
    expect(relayRead.actionReadiness?.desktop_observe).toEqual({
      state: 'unprobed',
      reason: 'Windows UIA observation-only relay transport is detected; live target probe is required per target.',
    });
    const relayWrite = derivePluginReadiness(unsupportedIphone, { actionId: 'desktop_click' });
    expect(relayWrite.actionReadiness?.desktop_click).toEqual({
      state: 'blocked',
      reason:
        'Windows UIA relay is observation-only; native Desktop input and control actions are unsupported on this host platform.',
    });
  });

  test('getCachedPluginReadiness evicts expired cache entries on read', () => {
    const manifest = manifestFor('darwin');
    const t0 = Date.parse('2026-12-11T00:00:00.000Z');
    recordPluginProbeObservation({
      scopeKey: 'repo:computer-cache-evict',
      manifest,
      ttlMs: 1_000,
      nowMs: t0,
    });
    expect(
      getCachedPluginReadiness('repo:computer-cache-evict', 'computer', undefined, t0 + 500)?.freshness.source,
    ).toBe('cache');
    expect(getCachedPluginReadiness('repo:computer-cache-evict', 'computer', undefined, t0 + 1_500)).toBeUndefined();
    // Subsequent lookup at an earlier timestamp confirms the expired entry was actually evicted, not merely skipped.
    expect(getCachedPluginReadiness('repo:computer-cache-evict', 'computer', undefined, t0 + 500)).toBeUndefined();
  });

  test('Browser and Computer discovery manifests avoid live Playwright/session probes and keep platform capabilityReadiness truthful', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-discovery-no-probe-'));
    roots.push(root);
    writeFileSync(join(root, 'package.json'), '{"name":"forge-discovery-no-probe","private":true}');

    let moduleProbeCalls = 0;
    setBrowserPluginRuntimeHooksForTest({
      moduleAvailable: () => {
        moduleProbeCalls += 1;
        return false;
      },
    });

    const browserDiscovery = browserPluginAdapter.buildDiscoveryManifest?.(0, undefined, root);
    expect(browserDiscovery).toBeDefined();
    expect(browserDiscovery?.health.probed).toBe(false);
    expect(browserDiscovery?.health.details).toMatchObject({
      discoveryOnly: true,
      readinessDeferred: true,
    });
    expect(moduleProbeCalls).toBe(0);

    setComputerPlatformForTest('linux');
    const computerLinuxDiscovery = computerPluginAdapter.buildDiscoveryManifest?.(0, undefined, root);
    expect(computerLinuxDiscovery).toBeDefined();
    expect(computerLinuxDiscovery?.health.probed).toBe(false);
    expect(computerLinuxDiscovery?.health.details?.capabilityReadiness).toMatchObject({
      browser: { supported: true, ready: false, state: 'unprobed', auth: 'unverified' },
      desktop: { supported: false, ready: false, state: 'unsupported', transport: 'none' },
      iphone: { supported: false, ready: false, state: 'unsupported', transport: 'none' },
    });
    expect(moduleProbeCalls).toBe(0);
  });
});
