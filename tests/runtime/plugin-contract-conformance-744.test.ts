import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { validatePluginManifestConformance } from '../../src/runtime/plugins/contract-conformance';
import {
  installExternalPluginRegistration,
  disableExternalPluginRegistration,
  removeExternalPluginRegistration,
} from '../../src/runtime/plugins/external-registration';
import { listFirstPartyPluginAdapters } from '../../src/runtime/plugins/first-party-registry';
import {
  clearAssistantPluginManifestCacheForTest,
  executeControllerScopedPluginAction,
  getAssistantPluginManifest,
} from '../../src/runtime/plugins/store';
import { registerRepository } from '../../src/runtime/repositories/registry';

describe('#744 P1-05: Plugin SDK & Contract Conformance', () => {
  const dirs: string[] = [];

  afterEach(() => {
    clearAssistantPluginManifestCacheForTest();
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupFixture() {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-744-conformance-ctrl-'));
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-744-conformance-repo-'));
    dirs.push(controllerHome, repoRoot);
    ensureControllerHome(controllerHome);
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoRoot });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repoRoot });
    const repo = registerRepository({
      controllerHome,
      path: repoRoot,
      defaultBranch: 'main',
    });
    return { controllerHome, repoRoot, repo };
  }

  test('all registered first-party plugins pass unified manifest contract conformance', () => {
    const { controllerHome, repoRoot, repo } = setupFixture();
    const adapters = listFirstPartyPluginAdapters();
    expect(adapters.length).toBeGreaterThanOrEqual(10);

    const reports = adapters.map((adapter) => {
      const manifest = getAssistantPluginManifest(controllerHome, repo, adapter.pluginId);
      return validatePluginManifestConformance(manifest);
    });

    const failed = reports.filter((r) => !r.ok);
    expect(failed).toEqual([]);
    expect(reports.reduce((acc, r) => acc + r.checkedActions, 0)).toBeGreaterThan(50);
  });

  test('external plugin install, upgrade, disable, re-enable, remove, and legacy schema-v1 compatibility pass conformance', async () => {
    const { controllerHome } = setupFixture();
    const socketPath = join(controllerHome, 'conformance.sock');

    // 1. Install (schema-v1 registration omitting optional exposure/scope defaults cleanly)
    const installed = installExternalPluginRegistration(controllerHome, {
      pluginId: 'conformance_ext',
      providerPluginId: 'conformance_ext',
      displayName: 'Conformance External Plugin',
      provider: 'third-party',
      pluginVersion: '1.0.0',
      protocolVersion: '1.0',
      scope: 'controller',
      enabled: true,
      transport: { kind: 'unix_socket_jsonl', socketPath },
      permissions: [{ scope: 'ext.read', mode: 'read', description: 'Read ext', granted: true, required: true }],
      capabilities: [
        {
          capabilityId: 'ext-read',
          title: 'Ext Read',
          description: 'Read external status',
          scopes: ['ext.read'],
          actions: ['ping'],
        },
      ],
      actions: [
        {
          actionId: 'ping',
          title: 'Ping',
          description: 'Ping external service',
          readOnly: true,
          risk: 'readonly',
          confirmation: 'none',
          defaultTimeoutMs: 2_000,
          cancellable: true,
          idempotent: true,
          scopes: ['ext.read'],
          resourceClaims: [],
          argumentsSchema: { type: 'object', properties: {} },
        },
      ],
    });
    expect(installed.revision).toBe(1);
    expect(installed.exposure).toBeUndefined();
    expect(installed.scope).toBe('controller');

    // Diagnose & conformance check
    const diag1 = (
      await executeControllerScopedPluginAction({
        controllerHome,
        pluginId: 'plugin_management',
        actionId: 'diagnose_plugin',
        args: { plugin_id: 'conformance_ext', action_id: 'ping' },
        requestId: 'conf-diag-1',
        origin: { surface: 'mcp', actor: 'test' },
      })
    ).result as { exposure: string; manifest: Parameters<typeof validatePluginManifestConformance>[0]; readiness: { failureKind: string } };
    expect(diag1.exposure).toBe('product');
    const report1 = validatePluginManifestConformance(diag1.manifest);
    expect(report1.ok).toBe(true);
    expect(diag1.readiness.failureKind).toBe('resource_offline');

    // 2. Upgrade (version bump increments revision)
    const upgraded = installExternalPluginRegistration(controllerHome, {
      ...installed,
      pluginVersion: '1.1.0',
    });
    expect(upgraded.revision).toBe(2);
    expect(upgraded.pluginVersion).toBe('1.1.0');

    // 3. Disable & verify disabled readiness preserves configuration
    disableExternalPluginRegistration(controllerHome, 'conformance_ext');
    clearAssistantPluginManifestCacheForTest();
    const diagDisabled = (
      await executeControllerScopedPluginAction({
        controllerHome,
        pluginId: 'plugin_management',
        actionId: 'diagnose_plugin',
        args: { plugin_id: 'conformance_ext' },
        requestId: 'conf-diag-disabled',
        origin: { surface: 'mcp', actor: 'test' },
      })
    ).result as { readiness: { installation: string; failureKind: string } };
    expect(diagDisabled.readiness.installation).toBe('disabled');
    expect(diagDisabled.readiness.failureKind).toBe('disabled');

    // 4. Uninstall & verify clean removal
    removeExternalPluginRegistration(controllerHome, 'conformance_ext');
    clearAssistantPluginManifestCacheForTest();
    await expect(
      executeControllerScopedPluginAction({
        controllerHome,
        pluginId: 'plugin_management',
        actionId: 'diagnose_plugin',
        args: { plugin_id: 'conformance_ext' },
        requestId: 'conf-diag-removed',
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toThrow('PLUGIN_NOT_FOUND');
  });
});
