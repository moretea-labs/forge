import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeControllerExtensionsAction } from '../../adapters/mcp/runtime-gateway/controller-extensions';
import { projectClientSettingsServiceGroups } from '../../src/runtime/control-plane/facade';
import { getUserPlugin, saveComponent, saveSubsystem, setExtensionEnabled } from '../../src/runtime/extensions';
import {
  installGitLabCiPluginPreset,
  installVercelDeployPluginPreset,
} from '../../src/runtime/extensions/presets/http-connector-presets';
import { enrollBrokeredCredentialConnection } from '../../src/runtime/safe-tooling/brokered-connection-authorization';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Client Settings Service Groups & Actionable Readiness (#744 item 13)', () => {
  test('groups connected services, embedded subsystems, and presentation with actionable repair hints', () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-settings-744-'));
    tempDirs.push(controllerHome);

    installGitLabCiPluginPreset(controllerHome);
    installVercelDeployPluginPreset(controllerHome);

    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: getUserPlugin('gitlab-ci', controllerHome)?.credentialRef ?? 'gitlab-ci',
      endpoint: 'https://gitlab.com',
      protocol: 'api_key',
      executionNodeId: 'controller-local',
      allowedBusinessScopes: ['read', 'write'],
      confirmAuthorization: true,
    });

    saveSubsystem(
      {
        schemaVersion: 1,
        kind: 'subsystem',
        id: 'pks-knowledge',
        version: 1,
        enabled: true,
        tier: 'tier2_restart',
        title: 'PKS Knowledge',
        description: 'Local knowledge index adapter',
        permissions: {
          storageScope: 'isolated_sqlite',
          allowedCapabilities: ['knowledge.query'],
          allowNetwork: false,
        },
        migrations: [
          {
            version: 1,
            description: 'Create index table',
            sql: 'CREATE TABLE idx_meta (id TEXT PRIMARY KEY);',
          },
        ],
        actions: [
          {
            name: 'query_index',
            description: 'Query local index',
            inputSchema: { type: 'object' },
            sqlTemplate: 'SELECT id FROM idx_meta LIMIT 10',
            readOnly: true,
          },
        ],
        ui: {
          mode: 'sandboxed_web',
          entry: 'index.html',
        },
        linkedComponentIds: [],
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      { 'index.html': '<html><body>PKS</body></html>' },
      controllerHome,
    );

    saveComponent(
      {
        schemaVersion: 1,
        kind: 'component',
        id: 'chart-card',
        version: 1,
        enabled: true,
        tier: 'tier1_hot',
        title: 'Chart Card',
        description: 'Structured summary card',
        renderer: 'mermaid',
        triggerHints: ['chart'],
        propsSchema: { type: 'object', properties: {} },
        styleTokens: { accent: '#6366f1' },
        template: 'flowchart LR\n  A --> B',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      controllerHome,
    );
    setExtensionEnabled('component', 'chart-card', false, controllerHome);

    const view = projectClientSettingsServiceGroups(controllerHome);
    expect(view.counts.total).toBe(4);
    expect(view.counts.ready).toBe(1);
    expect(view.counts.disabled).toBe(1);
    expect(view.counts.credentialMissing).toBe(1);
    expect(view.counts.pendingRestart).toBe(1);
    expect(view.counts.needsAttention).toBe(2);

    expect(view.groups.connectedServices.map((s) => s.id)).toEqual(['gitlab-ci', 'vercel-deploy']);
    expect(view.groups.embeddedSubsystems.map((s) => s.id)).toEqual(['pks-knowledge']);
    expect(view.groups.presentation.map((s) => s.id)).toEqual(['chart-card']);
    expect(view.actionableRepairs.length).toBe(2);
    expect(view.actionableRepairs.map((r) => r.id)).toEqual(['vercel-deploy', 'pks-knowledge']);

    const mcpGroupsRes = executeControllerExtensionsAction(controllerHome, 'service_groups', {});
    expect(mcpGroupsRes.isError).not.toBe(true);
    const mcpGroups = JSON.parse((mcpGroupsRes.content[0] as { text: string }).text) as ReturnType<
      typeof projectClientSettingsServiceGroups
    >;
    expect(mcpGroups.counts.needsAttention).toBe(2);
    expect(mcpGroups.actionableRepairs.map((r) => r.id)).toEqual(['vercel-deploy', 'pks-knowledge']);

    const catalogRes = executeControllerExtensionsAction(controllerHome, 'catalog', {});
    const catalog = JSON.parse((catalogRes.content[0] as { text: string }).text) as {
      serviceGroups: ReturnType<typeof projectClientSettingsServiceGroups>;
    };
    expect(catalog.serviceGroups.counts.total).toBe(4);
  });
});
