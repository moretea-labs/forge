import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeControllerExtensionsAction } from '../../adapters/mcp/runtime-gateway/controller-extensions';
import { saveComponent } from '../../src/runtime/extensions/store';
import { pinComponentAsSubsystem } from '../../src/runtime/extensions/micro-app';
import { installInvestmentTrackerPreset } from '../../src/runtime/extensions/presets/investment-tracker';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-ext-gw-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('controller.extensions gateway & investment-tracker preset', () => {
  test('installs investment preset, records entries, queries 90-day summary, and exports/restores via gateway', () => {
    const home = makeTempHome();
    installInvestmentTrackerPreset(home);

    const catalogRes = executeControllerExtensionsAction(home, 'catalog', {});
    const catalog = JSON.parse((catalogRes.content[0] as { text: string }).text) as {
      entries: Array<{ id: string }>;
      botTools: Array<{ toolName: string }>;
    };
    expect(catalog.entries.map((e) => e.id)).toContain('investment-tracker');
    expect(catalog.entries.map((e) => e.id)).toContain('investment-daily-summary');
    expect(catalog.botTools.map((t) => t.toolName)).toContain('subsystem.investment-tracker.query_recent_summary');

    executeControllerExtensionsAction(home, 'invoke_subsystem', {
      id: 'investment-tracker',
      actionName: 'record_entry',
      params: ['AAPL', 'equity', 'buy', 2500, 'USD', '2026-11-15', 'Q4 add'],
    });
    executeControllerExtensionsAction(home, 'invoke_subsystem', {
      id: 'investment-tracker',
      actionName: 'record_entry',
      params: ['AAPL', 'equity', 'buy', 1500, 'USD', '2026-12-01', 'Rebalance'],
    });

    const summaryRes = executeControllerExtensionsAction(home, 'invoke_subsystem', {
      id: 'investment-tracker',
      actionName: 'query_recent_summary',
      params: ['2026-09-10'],
    });
    const summary = JSON.parse((summaryRes.content[0] as { text: string }).text) as {
      data: Array<{
        symbol: string;
        currency: string;
        entry_count: number;
        total_amount: number;
      }>;
    };
    expect(summary.data).toEqual([{ symbol: 'AAPL', currency: 'USD', entry_count: 2, total_amount: 4000 }]);

    const backupRes = executeControllerExtensionsAction(home, 'export_backup', {
      mode: 'full_backup',
    });
    const backup = JSON.parse((backupRes.content[0] as { text: string }).text) as {
      bundleDir: string;
    };

    const freshHome = makeTempHome();
    executeControllerExtensionsAction(freshHome, 'import_backup', {
      bundleDir: backup.bundleDir,
    });
    const restoredSummaryRes = executeControllerExtensionsAction(freshHome, 'query_subsystem', {
      id: 'investment-tracker',
      actionName: 'query_recent_summary',
      params: ['2026-09-10'],
    });
    const restoredSummary = JSON.parse((restoredSummaryRes.content[0] as { text: string }).text) as {
      data: Array<{ symbol: string; total_amount: number }>;
    };
    expect(restoredSummary.data[0]?.total_amount).toBe(4000);

    // Subsystem UI retrieval & install_preset via gateway
    const uiRes = executeControllerExtensionsAction(freshHome, 'get_subsystem_ui', {
      id: 'investment-tracker',
    });
    const ui = JSON.parse((uiRes.content[0] as { text: string }).text) as {
      entry: string;
      content: string;
    };
    expect(ui.entry).toBe('index.html');
    expect(ui.content).toContain('window.forge.invoke');

    const presetHome = makeTempHome();
    const presetRes = executeControllerExtensionsAction(presetHome, 'install_preset', {
      presetId: 'investment-tracker',
    });
    expect(presetRes.isError).toBe(true);
    const preset = JSON.parse((presetRes.content[0] as { text: string }).text) as {
      error: { code: string; message: string };
    };
    expect(preset.error.code).toBe('EXTENSION_PRESET_UNSUPPORTED');

    // query_subsystem enforces readOnly
    expect(() =>
      executeControllerExtensionsAction(home, 'query_subsystem', {
        id: 'investment-tracker',
        actionName: 'record_entry',
        params: ['MSFT', 'equity', 'buy', 100, 'USD', '2026-12-02', 'Should fail'],
      }),
    ).toThrow('SUBSYSTEM_ACTION_NOT_READONLY');

    // revoke_subsystem_capabilities & uninstall_extension via gateway
    const revokedRes = executeControllerExtensionsAction(home, 'revoke_subsystem_capabilities', {
      id: 'investment-tracker',
      capabilities: ['finance.quote'],
    });
    const revoked = JSON.parse((revokedRes.content[0] as { text: string }).text) as {
      manifest: { permissions: { allowedCapabilities: string[] } };
    };
    expect(revoked.manifest.permissions.allowedCapabilities).not.toContain('finance.quote');

    const uninstalledRes = executeControllerExtensionsAction(home, 'uninstall_extension', {
      kind: 'subsystem',
      id: 'investment-tracker',
    });
    const uninstalled = JSON.parse((uninstalledRes.content[0] as { text: string }).text) as { removed: boolean };
    expect(uninstalled.removed).toBe(true);
  });

  test('pinComponentAsSubsystem sanitizes unresolved template placeholders in view.json', () => {
    const home = makeTempHome();
    saveComponent(
      {
        schemaVersion: 1,
        kind: 'component',
        id: 'placeholder-card',
        version: 1,
        enabled: true,
        title: 'KPI Card',
        description: 'Daily KPI snapshot',
        renderer: 'declarative_json',
        template: JSON.stringify({
          title: '{{title}}',
          subtitle: '{{description}}',
          blocks: [{ type: 'text', text: 'Value: {{custom_missing}}' }],
        }),
        triggerHints: ['kpi'],
        tier: 'tier1_hot',
        propsSchema: {},
        styleTokens: {},
        updatedAt: new Date().toISOString(),
      },
      home,
    );
    const pinned = pinComponentAsSubsystem({ componentId: 'placeholder-card' }, home);
    const uiRes = executeControllerExtensionsAction(home, 'get_subsystem_ui', { id: pinned.entry.id });
    const ui = JSON.parse((uiRes.content[0] as { text: string }).text) as { content: string };
    expect(ui.content).not.toContain('{{');
    expect(ui.content).toContain('KPI Card');
    expect(ui.content).toContain('Daily KPI snapshot');
  });
});
