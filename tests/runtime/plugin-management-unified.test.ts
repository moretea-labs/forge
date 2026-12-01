import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { registerRepository } from '../../src/runtime/repositories/registry';
import { installExternalPluginRegistration } from '../../src/runtime/plugins/external-registration';
import {
  clearAssistantPluginManifestCacheForTest,
  executeAssistantPluginAction,
  executeControllerScopedPluginAction,
  getAssistantPluginManifest,
} from '../../src/runtime/plugins/store';
import {
  resetIosDevelopmentHooksForTest,
  setIosDevelopmentHooksForTest,
} from '../../src/runtime/safe-tooling/ios-development';

const roots: string[] = [];

function setupFixture() {
  const controllerHome = mkdtempSync(join(tmpdir(), 'forge-plugin-mgmt-ctrl-'));
  const repoRoot = mkdtempSync(join(tmpdir(), 'forge-plugin-mgmt-repo-'));
  roots.push(controllerHome, repoRoot);
  ensureControllerHome(controllerHome);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoRoot });
  mkdirSync(join(repoRoot, '.forge'), { recursive: true });
  writeFileSync(
    join(repoRoot, '.forge', 'ios-workflow.json'),
    JSON.stringify({
      schemaVersion: 1,
      project: { scheme: 'UnifiedApp', bundleId: 'com.example.unified' },
      signing: { expectedTeamId: 'TEAMUNIFIED' },
    }),
    'utf8',
  );
  execFileSync('git', ['add', '.forge/ios-workflow.json'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot });
  const repo = registerRepository({
    controllerHome,
    path: repoRoot,
    defaultBranch: 'main',
  });
  return { controllerHome, repoRoot, repo };
}

afterEach(() => {
  clearAssistantPluginManifestCacheForTest();
  resetIosDevelopmentHooksForTest();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('Unified plugin management & Apple capability aggregation', () => {
  test('lists first-party and external plugins in one unified inventory', async () => {
    const { controllerHome, repoRoot } = setupFixture();
    installExternalPluginRegistration(controllerHome, {
      pluginId: 'custom_apple_helper',
      providerPluginId: 'custom_apple_helper',
      displayName: 'Custom Apple Helper',
      provider: 'third-party',
      pluginVersion: '0.1.0',
      protocolVersion: '1.0',
      scope: 'controller',
      enabled: true,
      transport: { kind: 'unix_socket_jsonl', socketPath: join(controllerHome, 'helper.sock') },
      permissions: [{ scope: 'helper.read', mode: 'read', description: 'Read helper', granted: true, required: true }],
      capabilities: [
        {
          capabilityId: 'helper-read',
          title: 'Helper read',
          description: 'Read helper state',
          scopes: ['helper.read'],
          actions: ['status'],
        },
      ],
      actions: [
        {
          actionId: 'status',
          title: 'Status',
          description: 'Get status',
          readOnly: true,
          risk: 'readonly',
          confirmation: 'none',
          defaultTimeoutMs: 1_000,
          cancellable: true,
          idempotent: true,
          scopes: ['helper.read'],
          resourceClaims: [],
          argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
      ],
    });

    const listed = await executeControllerScopedPluginAction({
      controllerHome,
      pluginId: 'plugin_management',
      actionId: 'list_plugins',
      requestId: 'pm-list-1',
      args: { repo_root: repoRoot },
      origin: { surface: 'mcp', actor: 'test' },
    });

    const result = listed.result as {
      plugins: Array<{ pluginId: string; kind: string; enabled: boolean }>;
      counts: { total: number; firstParty: number; external: number };
    };
    expect(result.counts.firstParty).toBeGreaterThanOrEqual(10);
    expect(result.counts.external).toBe(1);
    expect(result.counts.total).toBe(result.counts.firstParty + result.counts.external);
    expect(result.plugins.some((p) => p.pluginId === 'ios' && p.kind === 'first_party')).toBe(true);
    expect(result.plugins.some((p) => p.pluginId === 'plugin_management' && p.kind === 'first_party')).toBe(true);
    expect(result.plugins.some((p) => p.pluginId === 'custom_apple_helper' && p.kind === 'external')).toBe(true);
  });

  test('diagnoses first-party iOS plugin with Apple telemetry and .forge Git policy', async () => {
    const { controllerHome, repoRoot } = setupFixture();

    const diagnosed = await executeControllerScopedPluginAction({
      controllerHome,
      pluginId: 'plugin_management',
      actionId: 'diagnose_plugin',
      requestId: 'pm-diag-ios',
      args: { plugin_id: 'ios', repo_root: repoRoot },
      origin: { surface: 'mcp', actor: 'test' },
    });

    const payload = diagnosed.result as {
      pluginId: string;
      kind: string;
      found: boolean;
      manifest: { pluginId: string; actions: Array<{ actionId: string }> };
      appleDiagnostics?: {
        workflowConfig: { configured: boolean; config: { project?: { scheme?: string } } };
        gitConfigPolicy: { gitCommitReminder: string[] };
        resourceScheduler: { hostBuildParallelism: number };
      };
    };
    expect(payload.found).toBe(true);
    expect(payload.kind).toBe('first_party');
    expect(payload.manifest.actions.some((a) => a.actionId === 'preflight_app')).toBe(true);
    expect(payload.manifest.actions.some((a) => a.actionId === 'workflow_config')).toBe(true);
    expect(payload.appleDiagnostics?.workflowConfig.configured).toBe(true);
    expect(payload.appleDiagnostics?.workflowConfig.config.project?.scheme).toBe('UnifiedApp');
    expect(
      payload.appleDiagnostics?.gitConfigPolicy.gitCommitReminder.some((line) =>
        line.includes('.forge/ios-workflow.json'),
      ),
    ).toBe(true);
    expect(payload.appleDiagnostics?.resourceScheduler.hostBuildParallelism).toBeGreaterThanOrEqual(1);
  });

  test('disables and re-enables first-party plugins with lockout protection and execution enforcement', async () => {
    const { controllerHome, repoRoot, repo } = setupFixture();
    setIosDevelopmentHooksForTest({ platform: () => 'darwin' });

    // Lockout protection for plugin_management itself
    await expect(
      executeControllerScopedPluginAction({
        controllerHome,
        pluginId: 'plugin_management',
        actionId: 'set_first_party_plugin_enabled',
        requestId: 'pm-lockout-self',
        args: { plugin_id: 'plugin_management', enabled: false },
        origin: { surface: 'mcp', actor: 'test' },
        confirmAuthorization: true,
      }),
    ).rejects.toThrow('PLUGIN_MANAGEMENT_LOCKOUT_FORBIDDEN');

    // Disable ios
    const disabled = await executeControllerScopedPluginAction({
      controllerHome,
      pluginId: 'plugin_management',
      actionId: 'set_first_party_plugin_enabled',
      requestId: 'pm-disable-ios',
      args: { plugin_id: 'ios', enabled: false, reason: 'Maintenance window' },
      origin: { surface: 'mcp', actor: 'test' },
      confirmAuthorization: true,
    });
    expect(disabled.result).toMatchObject({ pluginId: 'ios', enabled: false, revision: 1 });

    // Manifest in repository scope immediately reflects disabled state
    const disabledManifest = getAssistantPluginManifest(controllerHome, repo, 'ios');
    expect(disabledManifest.enabled).toBe(false);
    expect(disabledManifest.lifecycle.state).toBe('disabled');
    expect(disabledManifest.lifecycle.reason).toBe('Maintenance window');

    // Execution of disabled first-party plugin is blocked
    await expect(
      executeAssistantPluginAction({
        controllerHome,
        repoId: repo.repoId,
        repoRoot: repo.canonicalRoot,
        pluginId: 'ios',
        actionId: 'discover_project',
        requestId: 'ios-while-disabled',
        args: {},
        origin: { surface: 'mcp', actor: 'test' },
      }),
    ).rejects.toThrow('PLUGIN_DISABLED');

    // Re-enable ios with revision guard
    const reenabled = await executeControllerScopedPluginAction({
      controllerHome,
      pluginId: 'plugin_management',
      actionId: 'set_first_party_plugin_enabled',
      requestId: 'pm-enable-ios',
      args: { plugin_id: 'ios', enabled: true, expected_revision: 1 },
      origin: { surface: 'mcp', actor: 'test' },
      confirmAuthorization: true,
    });
    expect(reenabled.result).toMatchObject({ pluginId: 'ios', enabled: true, revision: 2 });

    const enabledManifest = getAssistantPluginManifest(controllerHome, repo, 'ios');
    expect(enabledManifest.enabled).toBe(true);
    const discovered = await executeAssistantPluginAction({
      controllerHome,
      repoId: repo.repoId,
      repoRoot: repo.canonicalRoot,
      pluginId: 'ios',
      actionId: 'discover_project',
      requestId: 'ios-after-reenable',
      args: {},
      origin: { surface: 'mcp', actor: 'test' },
    });
    expect((discovered.result as { ready: boolean }).ready).toBe(false);
    expect(repoRoot.length).toBeGreaterThan(0);
  });

  test('aggregates Apple development overview across plugins, scheduler, and Git policy', async () => {
    const { controllerHome, repoRoot } = setupFixture();
    const overview = await executeControllerScopedPluginAction({
      controllerHome,
      pluginId: 'plugin_management',
      actionId: 'apple_development_overview',
      requestId: 'pm-apple-overview',
      args: { repo_root: repoRoot },
      origin: { surface: 'mcp', actor: 'test' },
    });
    const payload = overview.result as {
      ios: { actions: string[] } | null;
      appStoreConnect: { enabled: boolean } | null;
      physicalDevice: { platform: string };
      agentDevice: { platform: string };
      resourceScheduler: { counts: { totalTracked: number } };
      workflowConfig: { configured: boolean };
      gitConfigPolicy: { trackedRecommended: Array<{ path: string; exists: boolean }> };
    };
    expect(payload.ios?.actions).toContain('preflight_app');
    expect(payload.ios?.actions).toContain('workflow_config');
    expect(payload.appStoreConnect).not.toBeNull();
    expect(payload.physicalDevice).toBeDefined();
    expect(payload.agentDevice).toBeDefined();
    expect(payload.resourceScheduler.counts).toBeDefined();
    expect(payload.workflowConfig.configured).toBe(true);
    expect(payload.gitConfigPolicy.trackedRecommended.find((e) => e.path === '.forge/ios-workflow.json')?.exists).toBe(
      true,
    );
  });
});
