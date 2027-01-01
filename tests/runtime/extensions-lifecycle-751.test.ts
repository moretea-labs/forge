import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { executeControllerExtensionsAction } from '../../adapters/mcp/runtime-gateway/controller-extensions';
import type { ComponentManifest, SubsystemManifest } from '../../packages/protocols/client/extensions-contract';
import {
  assertSubsystemCapabilityAllowed,
  assertSubsystemNetworkAllowed,
  exportExtensionBackup,
  getSubsystem,
  getSubsystemUiFile,
  importExtensionBackup,
  invokeSubsystemAction,
  invokeSubsystemActionAsync,
  pinComponentAsSubsystem,
  revokeSubsystemCapabilities,
  rollbackSubsystemVersion,
  saveComponent,
  saveSubsystem,
  subsystemDir,
  uninstallExtension,
} from '../../src/runtime/extensions';
import { installInvestmentTrackerPreset } from '../../src/runtime/extensions/presets/investment-tracker';

const roots: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-751-lifecycle-'));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseSubsystem(version = 1): SubsystemManifest {
  return {
    schemaVersion: 1,
    kind: 'subsystem',
    id: 'portfolio_pilot',
    version,
    enabled: true,
    tier: 'tier1_hot',
    title: `Portfolio Pilot v${version}`,
    description: 'Bounded subsystem pilot for #751 lifecycle verification',
    permissions: {
      storageScope: 'isolated_sqlite',
      allowedCapabilities: ['finance.quote', 'gmail.read'],
      allowNetwork: false,
    },
    migrations: [
      {
        version: 1,
        description: 'create positions table',
        sql: 'CREATE TABLE IF NOT EXISTS positions (symbol TEXT PRIMARY KEY, shares REAL NOT NULL)',
      },
    ],
    actions: [
      {
        name: 'upsert_position',
        description: 'Insert or update holding',
        readOnly: false,
        inputSchema: {
          type: 'object',
          required: ['symbol', 'shares'],
          additionalProperties: false,
          properties: {
            symbol: { type: 'string' },
            shares: { type: 'number' },
          },
        },
        sqlTemplate: 'INSERT OR REPLACE INTO positions (symbol, shares) VALUES (:symbol, :shares)',
      },
      {
        name: 'list_positions',
        description: 'List all holdings with output schema enforcement',
        readOnly: true,
        inputSchema: { type: 'object', properties: {} },
        outputSchema: {
          type: 'array',
          items: {
            type: 'object',
            required: ['symbol', 'shares'],
            properties: {
              symbol: { type: 'string' },
              shares: { type: 'number' },
            },
          },
        },
        sqlTemplate: 'SELECT symbol, shares FROM positions ORDER BY symbol ASC',
      },
    ],
    ui: {
      mode: 'sandboxed_web',
      entry: 'index.html',
    },
    linkedComponentIds: [],
    updatedAt: '2026-12-10T10:50:00.000Z',
  };
}

describe('Forge Extensions lifecycle, CAS, permissions & output contract (#751)', () => {
  test('enforces CAS expectedActiveVersion and preserves active version when staged migration fails', () => {
    const home = tempHome();
    const v1 = baseSubsystem(1);
    const savedV1 = saveSubsystem(v1, { 'index.html': '<h1>v1</h1>' }, home, { expectedActiveVersion: 0 });
    expect(savedV1.entry.activeVersion).toBe(1);

    invokeSubsystemAction('portfolio_pilot', 'upsert_position', { symbol: 'AAPL', shares: 10 }, home);

    // CAS mismatch rejects stale concurrent writer
    expect(() =>
      saveSubsystem({ ...v1, version: 2 }, { 'index.html': '<h1>v2-stale</h1>' }, home, { expectedActiveVersion: 0 }),
    ).toThrow('EXTENSION_VERSION_CONFLICT');

    // Staged upgrade with failing migration rolls back cleanly and keeps v1 active and usable
    const brokenV2: SubsystemManifest = {
      ...v1,
      version: 2,
      title: 'Broken v2',
      migrations: [
        ...v1.migrations,
        { version: 2, description: 'invalid ddl', sql: 'ALTER TABLE non_existent_table ADD COLUMN x TEXT' },
      ],
    };
    expect(() =>
      saveSubsystem(brokenV2, { 'index.html': '<h1>broken-v2</h1>' }, home, { expectedActiveVersion: 1 }),
    ).toThrow();

    expect(getSubsystem('portfolio_pilot', home)?.version).toBe(1);
    expect(getSubsystemUiFile('portfolio_pilot', 'index.html', home).content).toBe('<h1>v1</h1>');
    const rows = invokeSubsystemAction('portfolio_pilot', 'list_positions', {}, home) as Array<{
      symbol: string;
      shares: number;
    }>;
    expect(rows).toEqual([{ symbol: 'AAPL', shares: 10 }]);
    expect(existsSync(join(subsystemDir('portfolio_pilot', home), 'staging'))).toBe(true);

    // Component CAS protection also works
    const compV1: ComponentManifest = {
      schemaVersion: 1,
      kind: 'component',
      id: 'pilot_card',
      version: 1,
      enabled: true,
      tier: 'tier1_hot',
      title: 'Pilot Card',
      description: 'Typed card',
      renderer: 'declarative_json',
      triggerHints: ['pilot'],
      propsSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } },
      styleTokens: {},
      template: '{}',
      updatedAt: '2026-12-10T10:50:00.000Z',
    };
    saveComponent(compV1, home, { expectedActiveVersion: 0 });
    expect(() => saveComponent({ ...compV1, version: 2 }, home, { expectedActiveVersion: 0 })).toThrow(
      'EXTENSION_VERSION_CONFLICT',
    );
  });

  test('enforces runtime capability/network permissions, revocation, and outputSchema validation', () => {
    const home = tempHome();
    saveSubsystem(baseSubsystem(1), { 'index.html': '<h1>v1</h1>' }, home);

    // Capability and network enforcement
    expect(() => assertSubsystemCapabilityAllowed('portfolio_pilot', 'finance.quote', home)).not.toThrow();
    expect(() => assertSubsystemCapabilityAllowed('portfolio_pilot', 'finance.quote.realtime', home)).not.toThrow();
    expect(() => assertSubsystemCapabilityAllowed('portfolio_pilot', 'shell.exec', home)).toThrow(
      'SUBSYSTEM_CAPABILITY_DENIED',
    );
    expect(() => assertSubsystemNetworkAllowed('portfolio_pilot', home)).toThrow('SUBSYSTEM_NETWORK_DENIED');

    // MCP Gateway check_subsystem_permission works and reflects immediate revocation
    const checkOk = executeControllerExtensionsAction(home, 'check_subsystem_permission', {
      id: 'portfolio_pilot',
      capabilityId: 'gmail.read',
    });
    expect(checkOk.isError).not.toBe(true);

    revokeSubsystemCapabilities('portfolio_pilot', ['gmail.read'], home);
    expect(() => assertSubsystemCapabilityAllowed('portfolio_pilot', 'gmail.read', home)).toThrow(
      'SUBSYSTEM_CAPABILITY_DENIED',
    );

    // Output schema mismatch fails closed
    const strictOutputSub: SubsystemManifest = {
      ...baseSubsystem(2),
      actions: [
        ...baseSubsystem(2).actions,
        {
          name: 'bad_output_shape',
          description: 'Returns string where outputSchema expects integer',
          readOnly: true,
          inputSchema: { type: 'object', properties: {} },
          outputSchema: {
            type: 'array',
            items: {
              type: 'object',
              required: ['symbol', 'shares'],
              properties: {
                symbol: { type: 'integer' },
                shares: { type: 'number' },
              },
            },
          },
          sqlTemplate: 'SELECT symbol, shares FROM positions',
        },
      ],
    };
    saveSubsystem(strictOutputSub, { 'index.html': '<h1>v2</h1>' }, home, { expectedActiveVersion: 1 });
    invokeSubsystemAction('portfolio_pilot', 'upsert_position', { symbol: 'MSFT', shares: 5 }, home);
    expect(() => invokeSubsystemAction('portfolio_pilot', 'bad_output_shape', {}, home)).toThrow(
      'SUBSYSTEM_ACTION_OUTPUT_INVALID',
    );
  });

  test('rejects retired native_bundle UI mode and executes capability/workflow-backed Micro-App actions under strict permissions', async () => {
    const home = tempHome();
    const retiredNative = {
      ...baseSubsystem(1),
      id: 'native_pilot',
      tier: 'tier2_restart',
      ui: {
        mode: 'native_bundle',
        entry: 'bundle.json',
      },
    } as unknown as SubsystemManifest;
    expect(() => saveSubsystem(retiredNative, { 'bundle.json': '{}' }, home)).toThrow('UNSUPPORTED_SUBSYSTEM_UI_MODE');

    const unauthorizedCapSub: SubsystemManifest = {
      ...baseSubsystem(1),
      id: 'cap_denied',
      permissions: { storageScope: 'none', allowedCapabilities: ['bot.control'], allowNetwork: false },
      actions: [
        {
          name: 'secret_probe',
          description: 'Attempt ungranted capability',
          readOnly: true,
          inputSchema: { type: 'object', properties: {} },
          capability: { capabilityId: 'controller.credentials', action: 'list_entries' },
        },
      ],
    };
    expect(() => saveSubsystem(unauthorizedCapSub, { 'index.html': '<h1>denied</h1>' }, home)).toThrow(
      'SUBSYSTEM_CAPABILITY_DENIED',
    );

    const selfCapSub: SubsystemManifest = {
      ...baseSubsystem(1),
      id: 'self_denied',
      permissions: { storageScope: 'none', allowedCapabilities: ['controller.extensions'], allowNetwork: false },
      actions: [
        {
          name: 'recurse',
          description: 'Must not recurse into controller.extensions',
          readOnly: true,
          inputSchema: { type: 'object', properties: {} },
          capability: { capabilityId: 'controller.extensions', action: 'catalog' },
        },
      ],
    };
    expect(() => saveSubsystem(selfCapSub, { 'index.html': '<h1>no</h1>' }, home)).toThrow(
      'SUBSYSTEM_SELF_CAPABILITY_FORBIDDEN',
    );

    const microApp: SubsystemManifest = {
      ...baseSubsystem(1),
      id: 'ops_microapp',
      permissions: {
        storageScope: 'isolated_sqlite',
        allowedCapabilities: ['bot.control', 'workflow.run'],
        allowNetwork: false,
      },
      actions: [
        {
          name: 'fetch_snapshot',
          description: 'Read orchestration snapshot via capability',
          readOnly: true,
          inputSchema: { type: 'object', properties: { repo_id: { type: 'string' } } },
          capability: {
            capabilityId: 'bot.control',
            action: 'orchestration_snapshot',
            staticArguments: { include_fallback: true },
          },
        },
        {
          name: 'run_release_check',
          description: 'Run governed workflow',
          readOnly: false,
          inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
          workflowId: 'wf.release.verify',
        },
      ],
    };
    saveSubsystem(microApp, { 'index.html': '<h1>Ops</h1>' }, home);

    const capCalls: Array<{ capabilityId: string; action: string; args: Record<string, unknown> }> = [];
    const wfCalls: Array<{ workflowId: string; args: Record<string, unknown> }> = [];
    const deps = {
      executeCapability: async (req: { capabilityId: string; action: string; arguments: Record<string, unknown> }) => {
        capCalls.push({ capabilityId: req.capabilityId, action: req.action, args: req.arguments });
        return { ok: true, mode: 'model_owned_auto' };
      },
      executeWorkflow: async (req: { workflowId: string; arguments: Record<string, unknown> }) => {
        wfCalls.push({ workflowId: req.workflowId, args: req.arguments });
        return { runId: 'wf_run_1', status: 'queued' };
      },
    };

    const snapOut = await invokeSubsystemActionAsync('ops_microapp', 'fetch_snapshot', { repo_id: 'repo-1' }, home, {
      requireReadOnly: true,
      deps,
    });
    expect(snapOut).toEqual({ ok: true, mode: 'model_owned_auto' });
    expect(capCalls).toEqual([
      {
        capabilityId: 'bot.control',
        action: 'orchestration_snapshot',
        args: { include_fallback: true, repo_id: 'repo-1' },
      },
    ]);

    await expect(
      invokeSubsystemActionAsync('ops_microapp', 'run_release_check', { target: 'ios' }, home, {
        requireReadOnly: true,
        deps,
      }),
    ).rejects.toThrow('SUBSYSTEM_ACTION_NOT_READONLY');

    const wfOut = await invokeSubsystemActionAsync('ops_microapp', 'run_release_check', { target: 'ios' }, home, {
      deps,
    });
    expect(wfOut).toEqual({ runId: 'wf_run_1', status: 'queued' });
    expect(wfCalls).toEqual([{ workflowId: 'wf.release.verify', args: { target: 'ios' } }]);

    // Generative UI component -> Pin as standalone Micro-App Subsystem
    saveComponent(
      {
        schemaVersion: 1,
        kind: 'component',
        id: 'growth_kpi_card',
        version: 1,
        enabled: true,
        tier: 'tier1_hot',
        title: 'Growth KPI Card',
        description: 'Live ASO and growth KPI summary',
        renderer: 'declarative_json',
        triggerHints: ['aso', 'growth'],
        propsSchema: { type: 'object', properties: {} },
        styleTokens: {},
        template: JSON.stringify({ title: 'Growth KPI', blocks: [{ type: 'text', text: 'Ready' }] }),
        updatedAt: new Date().toISOString(),
      },
      home,
    );
    const pinned = pinComponentAsSubsystem({ componentId: 'growth_kpi_card' }, home);
    expect(pinned.entry.id).toBe('growth_kpi_card-app');
    expect(pinned.manifest.ui.mode).toBe('sdui');
    expect(pinned.manifest.linkedComponentIds).toContain('growth_kpi_card');
    expect(getSubsystem('growth_kpi_card-app', home)?.enabled).toBe(true);
  });

  test('investment-tracker pilot supports synthetic data, full backup, uninstall, and exact restore', () => {
    const home = tempHome();
    const installed = installInvestmentTrackerPreset(home);
    expect(installed.subsystem.entry.id).toBe('investment-tracker');
    expect(getSubsystem('investment-tracker', home)?.id).toBe('investment-tracker');

    invokeSubsystemAction(
      'investment-tracker',
      'record_entry',
      ['NVDA', 'equity', 'buy', 1446, 'USD', '2026-12-10T00:00:00.000Z', 'pilot'],
      home,
    );
    const before = invokeSubsystemAction('investment-tracker', 'list_entries', [], home) as Array<{
      symbol: string;
      amount: number;
      currency: string;
    }>;
    expect(before.some((row) => row.symbol === 'NVDA' && row.amount === 1446 && row.currency === 'USD')).toBe(true);

    const backup = exportExtensionBackup({ mode: 'full_backup', controllerHome: home });
    expect(backup.bundle.entries.length).toBeGreaterThan(0);

    expect(uninstallExtension('subsystem', 'investment-tracker', home).removed).toBe(true);
    expect(getSubsystem('investment-tracker', home)).toBeUndefined();

    const imported = importExtensionBackup({ bundleDir: backup.bundleDir, controllerHome: home });
    expect(imported.restoredIds).toContain('subsystem:investment-tracker');

    const after = invokeSubsystemAction('investment-tracker', 'list_entries', [], home) as Array<{
      symbol: string;
      amount: number;
      currency: string;
    }>;
    expect(after.some((row) => row.symbol === 'NVDA' && row.amount === 1446 && row.currency === 'USD')).toBe(true);
  });

  test('revoked subsystem capabilities never resurrect across upgrade, rollback, or backup import, and uninstall supports retainData vs full delete', () => {
    const home = tempHome();
    const v1 = baseSubsystem(1);
    saveSubsystem(v1, { 'index.html': '<h1>v1</h1>' }, home, { expectedActiveVersion: 0 });
    invokeSubsystemAction('portfolio_pilot', 'upsert_position', { symbol: 'MSFT', shares: 42 }, home);

    // Export full backup before revoking so backup payload still lists gmail.read
    const fullBackup = exportExtensionBackup({
      mode: 'full_backup',
      controllerHome: home,
      filter: { kind: 'subsystem', id: 'portfolio_pilot' },
    });
    expect(fullBackup.bundle.bundleId.startsWith('backup-subsystem-portfolio_pilot-')).toBe(true);
    expect(fullBackup.bundle.entries.some((e) => e.includesData)).toBe(true);

    // Revoke gmail.read
    const afterRevoke = revokeSubsystemCapabilities('portfolio_pilot', ['gmail.read'], home);
    expect(afterRevoke.permissions.allowedCapabilities).toEqual(['finance.quote']);
    expect(() => assertSubsystemCapabilityAllowed('portfolio_pilot', 'gmail.read', home)).toThrow();

    // Upgrade to v2 requesting gmail.read again -> must NOT resurrect
    const v2 = baseSubsystem(2);
    saveSubsystem(v2, { 'index.html': '<h1>v2</h1>' }, home, { expectedActiveVersion: 1 });
    expect(getSubsystem('portfolio_pilot', home)?.permissions.allowedCapabilities).toEqual(['finance.quote']);

    // Rollback to archived v1 (which originally had gmail.read) -> must NOT resurrect
    const rolledBack = rollbackSubsystemVersion('portfolio_pilot', 1, home);
    expect(rolledBack.permissions.allowedCapabilities).toEqual(['finance.quote']);
    expect(() => assertSubsystemCapabilityAllowed('portfolio_pilot', 'gmail.read', home)).toThrow();

    // Uninstall with retainData=true removes manifest/UI/registry while preserving data.sqlite and revocation ledger
    const kept = uninstallExtension('subsystem', 'portfolio_pilot', home, { retainData: true });
    expect(kept.removed).toBe(true);
    expect(kept.dataRetained).toBe(true);
    expect(getSubsystem('portfolio_pilot', home)).toBeUndefined();
    expect(existsSync(join(subsystemDir('portfolio_pilot', home), 'data.sqlite'))).toBe(true);

    // Re-install directly with saveSubsystem -> preserves retained data.sqlite AND still enforces revocation ledger
    saveSubsystem(baseSubsystem(1), { 'index.html': '<h1>reinstalled</h1>' }, home, { expectedActiveVersion: 0 });
    expect(getSubsystem('portfolio_pilot', home)?.permissions.allowedCapabilities).toEqual(['finance.quote']);
    expect(() => assertSubsystemCapabilityAllowed('portfolio_pilot', 'gmail.read', home)).toThrow();
    const retainedRows = invokeSubsystemAction('portfolio_pilot', 'list_positions', {}, home) as Array<{
      symbol: string;
      shares: number;
    }>;
    expect(retainedRows).toEqual([{ symbol: 'MSFT', shares: 42 }]);

    // Uninstall again with retainData=true then re-import backup -> recovers MSFT row AND still enforces local revocation of gmail.read
    uninstallExtension('subsystem', 'portfolio_pilot', home, { retainData: true });
    importExtensionBackup({ bundleDir: fullBackup.bundleDir, controllerHome: home });
    expect(getSubsystem('portfolio_pilot', home)?.permissions.allowedCapabilities).toEqual(['finance.quote']);
    const restoredRows = invokeSubsystemAction('portfolio_pilot', 'list_positions', {}, home) as Array<{
      symbol: string;
      shares: number;
    }>;
    expect(restoredRows).toEqual([{ symbol: 'MSFT', shares: 42 }]);

    // Uninstall with retainData=false purges directory and isolated SQLite data completely
    const purged = uninstallExtension('subsystem', 'portfolio_pilot', home, { retainData: false });
    expect(purged.removed).toBe(true);
    expect(purged.dataRetained).toBe(false);
    expect(existsSync(subsystemDir('portfolio_pilot', home))).toBe(false);
  });
});
