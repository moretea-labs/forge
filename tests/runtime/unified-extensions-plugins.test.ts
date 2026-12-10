import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeControllerExtensionsAction } from '../../adapters/mcp/runtime-gateway/controller-extensions';
import {
  createUserPluginScaffold,
  type UserPluginManifest,
} from '../../packages/protocols/client/extensions-contract';
import {
  exportExtensionBackup,
  getUserPlugin,
  importExtensionBackup,
  rollbackUserPluginVersion,
  saveUserPlugin,
  setExtensionEnabled,
  uninstallExtension,
} from '../../src/runtime/extensions';
import { installInvestmentTrackerPreset } from '../../src/runtime/extensions/presets/investment-tracker';

const dirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-unified-ext-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Unified Extensions entrypoint: Components + Subsystems + User-Authored Plugins (#744 / #751)', () => {
  test('scaffolds, saves with CAS, upgrades, rolls back, toggles, and exposes Bot tools for user-authored plugins', () => {
    const home = tempHome();

    const scaffoldRes = executeControllerExtensionsAction(home, 'scaffold_plugin', {
      id: 'gitlab-ci-helper',
      title: 'GitLab CI Helper',
      allowedOrigins: ['https://gitlab.example.com'],
      credentialRef: 'cred:gitlab:api',
    });
    const scaffolded = JSON.parse((scaffoldRes.content[0] as { text: string }).text) as {
      manifest: UserPluginManifest;
    };
    expect(scaffolded.manifest.kind).toBe('plugin');
    expect(scaffolded.manifest.tier).toBe('tier1_hot');
    expect(scaffolded.manifest.allowedOrigins).toEqual(['https://gitlab.example.com']);

    const v1Res = executeControllerExtensionsAction(home, 'save_plugin', {
      manifest: scaffolded.manifest,
      expectedActiveVersion: 0,
    });
    const v1 = JSON.parse((v1Res.content[0] as { text: string }).text) as { entry: { activeVersion: number } };
    expect(v1.entry.activeVersion).toBe(1);

    // CAS mismatch fails closed
    expect(() =>
      saveUserPlugin({ ...scaffolded.manifest, version: 2 }, home, { expectedActiveVersion: 0 }),
    ).toThrow('EXTENSION_VERSION_CONFLICT');

    // Upgrade to v2 with an additional action
    const v2Manifest: UserPluginManifest = {
      ...scaffolded.manifest,
      version: 2,
      actions: [
        ...scaffolded.manifest.actions,
        {
          name: 'list_pipelines',
          description: 'List recent CI pipelines',
          readOnly: true,
          inputSchema: { type: 'object', properties: { project: { type: 'string' } } },
          httpEndpoint: {
            method: 'GET',
            pathTemplate: '/api/v4/projects/{project}/pipelines',
            scope: 'read',
            idempotent: true,
          },
        },
      ],
    };
    saveUserPlugin(v2Manifest, home, { expectedActiveVersion: 1 });
    expect(getUserPlugin('gitlab-ci-helper', home)?.version).toBe(2);

    // Unified catalog returns components, subsystems, userPlugins, installedPlugins, and Bot tools together
    installInvestmentTrackerPreset(home);
    const catalogRes = executeControllerExtensionsAction(home, 'catalog', {});
    const catalog = JSON.parse((catalogRes.content[0] as { text: string }).text) as {
      entries: Array<{ kind: string; id: string }>;
      components: Array<{ id: string }>;
      subsystems: Array<{ id: string }>;
      userPlugins: Array<{ id: string; version: number }>;
      installedPlugins: Array<{ pluginId: string }>;
      botTools: Array<{ toolName: string }>;
    };
    expect(catalog.components.some((c) => c.id === 'investment-daily-summary')).toBe(true);
    expect(catalog.subsystems.some((s) => s.id === 'investment-tracker')).toBe(true);
    expect(catalog.userPlugins.some((p) => p.id === 'gitlab-ci-helper' && p.version === 2)).toBe(true);
    expect(Array.isArray(catalog.installedPlugins)).toBe(true);
    expect(catalog.botTools.map((t) => t.toolName)).toContain('plugin.gitlab-ci-helper.list_pipelines');

    // Rollback to v1 & toggle disabled removes Bot tools
    const rolled = rollbackUserPluginVersion('gitlab-ci-helper', 1, home);
    expect(rolled.version).toBe(1);
    setExtensionEnabled('plugin', 'gitlab-ci-helper', false, home);
    expect(getUserPlugin('gitlab-ci-helper', home)?.enabled).toBe(false);

    // Backup, uninstall, and exact restore of user plugin
    const backup = exportExtensionBackup({
      mode: 'design_only',
      controllerHome: home,
      filter: { kind: 'plugin', id: 'gitlab-ci-helper' },
    });
    expect(backup.bundle.entries.length).toBeGreaterThan(0);
    expect(uninstallExtension('plugin', 'gitlab-ci-helper', home).removed).toBe(true);
    expect(getUserPlugin('gitlab-ci-helper', home)).toBeUndefined();

    const restored = importExtensionBackup({ bundleDir: backup.bundleDir, controllerHome: home });
    expect(restored.restoredIds).toContain('plugin:gitlab-ci-helper');
    expect(getUserPlugin('gitlab-ci-helper', home)?.id).toBe('gitlab-ci-helper');
  });

  test('enforces SSRF-safe HTTPS origins for http_connector and tier2_restart for socket/script plugins', () => {
    const home = tempHome();
    const insecureHttp = createUserPluginScaffold({
      id: 'insecure-plugin',
      title: 'Insecure Plugin',
      allowedOrigins: ['https://safe.example.com'],
    });
    expect(() =>
      saveUserPlugin({ ...insecureHttp, allowedOrigins: ['http://127.0.0.1:8080'] }, home),
    ).toThrow('USER_PLUGIN_INSECURE_OR_INVALID_ORIGIN');

    const socketPlugin = createUserPluginScaffold({
      id: 'local-socket-plugin',
      title: 'Local Socket Plugin',
      pluginRuntime: 'external_socket',
    });
    expect(socketPlugin.tier).toBe('tier2_restart');
    expect(() =>
      saveUserPlugin({ ...socketPlugin, tier: 'tier1_hot' }, home),
    ).toThrow('USER_PLUGIN_RUNTIME_REQUIRES_TIER2_RESTART');

    const saved = saveUserPlugin(socketPlugin, home);
    expect(saved.pendingRestart).toBe(true);
  });
});
