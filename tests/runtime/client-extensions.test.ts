import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertMobileReadyClientPayload,
  type ComponentManifest,
  type SubsystemManifest,
} from '../../packages/protocols/client';
import {
  exportExtensionBackup,
  getBotToolDescriptors,
  getComponent,
  getSubsystem,
  importExtensionBackup,
  invokeSubsystemAction,
  listExtensions,
  rollbackComponentVersion,
  saveComponent,
  saveSubsystem,
  setExtensionEnabled,
} from '../../src/runtime/extensions';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-ext-test-'));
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

describe('client extensions (components & subsystems)', () => {
  test('component lifecycle: mobile-ready contract, versioning, toggle, and rollback', () => {
    const home = makeTempHome();
    const v1: ComponentManifest = {
      schemaVersion: 1,
      kind: 'component',
      id: 'mail-summary-card',
      version: 1,
      enabled: true,
      tier: 'tier1_hot',
      title: 'Mail Summary Card',
      description: 'Structured summary for inbox digests',
      renderer: 'mermaid',
      triggerHints: ['邮件汇总', 'email summary'],
      propsSchema: { type: 'object', properties: { nodes: { type: 'array' } } },
      styleTokens: { accent: '#6366f1', density: 'compact' },
      template: 'flowchart LR\n  Inbox --> Summary',
      updatedAt: '2026-12-10T00:00:00.000Z',
    };
    assertMobileReadyClientPayload(v1);

    const entry1 = saveComponent(v1, home);
    expect(entry1.activeVersion).toBe(1);
    expect(entry1.pendingRestart).toBe(false);

    const v2: ComponentManifest = {
      ...v1,
      version: 2,
      styleTokens: { accent: '#22c55e', density: 'comfortable' },
      updatedAt: '2026-12-10T00:05:00.000Z',
    };
    saveComponent(v2, home);
    expect(getComponent('mail-summary-card', home)?.version).toBe(2);

    setExtensionEnabled('component', 'mail-summary-card', false, home);
    expect(getComponent('mail-summary-card', home)?.enabled).toBe(false);

    const rolledBack = rollbackComponentVersion('mail-summary-card', 1, home);
    expect(rolledBack.version).toBe(1);
    expect(rolledBack.styleTokens.accent).toBe('#6366f1');
  });

  test('subsystem lifecycle: isolated SQLite, pre-mutation snapshot, additive migration, and Bot tools', () => {
    const home = makeTempHome();
    const investV1: SubsystemManifest = {
      schemaVersion: 1,
      kind: 'subsystem',
      id: 'investment-tracker',
      version: 1,
      enabled: true,
      tier: 'tier1_hot',
      title: 'Investment Tracker',
      description: 'Track holdings, trades, and 90-day performance',
      permissions: {
        storageScope: 'isolated_sqlite',
        allowedCapabilities: ['finance.quote'],
        allowNetwork: false,
      },
      migrations: [
        {
          version: 1,
          description: 'Create holdings table',
          sql: 'CREATE TABLE holdings (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, amount REAL NOT NULL, recorded_at TEXT NOT NULL);',
        },
      ],
      actions: [
        {
          name: 'add_holding',
          description: 'Record an investment holding entry',
          readOnly: false,
          inputSchema: { type: 'object', required: ['symbol', 'amount', 'recorded_at'] },
          sqlTemplate: 'INSERT INTO holdings (symbol, amount, recorded_at) VALUES (?, ?, ?)',
        },
        {
          name: 'list_holdings',
          description: 'Query recorded holdings',
          readOnly: true,
          inputSchema: { type: 'object' },
          sqlTemplate: 'SELECT symbol, amount, recorded_at FROM holdings ORDER BY id ASC',
        },
      ],
      ui: {
        mode: 'sandboxed_web',
        entry: 'index.html',
      },
      linkedComponentIds: ['mail-summary-card'],
      updatedAt: '2026-12-10T00:00:00.000Z',
    };
    assertMobileReadyClientPayload(investV1);

    const first = saveSubsystem(investV1, { 'index.html': '<html><body>Investment Dashboard</body></html>' }, home);
    expect(first.snapshotPath).toBeUndefined();
    expect(first.appliedMigrations).toEqual([1]);

    invokeSubsystemAction('investment-tracker', 'add_holding', ['AAPL', 1500, '2026-12-01'], home);

    // Upgrade to v2 with additive migration & tier2_restart
    const investV2: SubsystemManifest = {
      ...investV1,
      version: 2,
      tier: 'tier2_restart',
      migrations: [
        ...investV1.migrations,
        {
          version: 2,
          description: 'Add currency column',
          sql: "ALTER TABLE holdings ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD';",
        },
      ],
      actions: [
        ...investV1.actions,
        {
          name: 'list_holdings_v2',
          description: 'Query holdings with currency',
          readOnly: true,
          inputSchema: { type: 'object' },
          sqlTemplate: 'SELECT symbol, amount, currency, recorded_at FROM holdings ORDER BY id ASC',
        },
      ],
      updatedAt: '2026-12-10T00:10:00.000Z',
    };

    const second = saveSubsystem(investV2, undefined, home);
    expect(second.snapshotPath).toBeDefined();
    expect(existsSync(second.snapshotPath!)).toBe(true);
    expect(second.appliedMigrations).toEqual([2]);
    expect(second.entry.pendingRestart).toBe(true);

    // Historical row preserved across migration
    const rows = invokeSubsystemAction('investment-tracker', 'list_holdings_v2', [], home) as Array<{
      symbol: string;
      amount: number;
      currency: string;
      recorded_at: string;
      recorded_at: string;
    }>;
    expect(rows).toEqual([{ symbol: 'AAPL', amount: 1500, currency: 'USD', recorded_at: '2026-12-01' }]);

    // Bot tools auto-exposed
    const botTools = getBotToolDescriptors(home);
    expect(botTools.map((t) => t.toolName)).toContain('subsystem.investment-tracker.list_holdings_v2');
  });

  test('backup & reinstall rehydration: design_only vs full_backup with checksum verification', () => {
    const sourceHome = makeTempHome();
    saveComponent(
      {
        schemaVersion: 1,
        kind: 'component',
        id: 'daily-brief',
        version: 1,
        enabled: true,
        tier: 'tier1_hot',
        title: 'Daily Brief',
        description: 'Morning summary',
        renderer: 'declarative_json',
        triggerHints: ['日报'],
        propsSchema: {},
        styleTokens: {},
        template: '{"type":"card"}',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      sourceHome,
    );
    saveSubsystem(
      {
        schemaVersion: 1,
        kind: 'subsystem',
        id: 'investment-tracker',
        version: 1,
        enabled: true,
        tier: 'tier1_hot',
        title: 'Investment Tracker',
        description: 'Track holdings',
        permissions: {
          storageScope: 'isolated_sqlite',
          allowedCapabilities: [],
          allowNetwork: false,
        },
        migrations: [
          {
            version: 1,
            description: 'Init',
            sql: 'CREATE TABLE holdings (id INTEGER PRIMARY KEY, symbol TEXT NOT NULL);',
          },
        ],
        actions: [
          {
            name: 'add',
            description: 'Add',
            readOnly: false,
            inputSchema: {},
            sqlTemplate: 'INSERT INTO holdings (symbol) VALUES (?)',
          },
          {
            name: 'list',
            description: 'List',
            readOnly: true,
            inputSchema: {},
            sqlTemplate: 'SELECT symbol FROM holdings',
          },
        ],
        ui: { mode: 'sdui', entry: 'view.json' },
        linkedComponentIds: ['daily-brief'],
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      { 'view.json': '{"screen":"main"}' },
      sourceHome,
    );
    invokeSubsystemAction('investment-tracker', 'add', ['NVDA'], sourceHome);

    // 1. Design-only backup omits data.sqlite
    const designBackup = exportExtensionBackup({ mode: 'design_only', controllerHome: sourceHome });
    assertMobileReadyClientPayload(designBackup.bundle);
    expect(designBackup.bundle.entries.some((e) => e.includesData)).toBe(false);

    // 2. Full backup includes data.sqlite and restores into a brand new Controller Home
    const fullBackup = exportExtensionBackup({ mode: 'full_backup', controllerHome: sourceHome });
    expect(fullBackup.bundle.entries.some((e) => e.includesData)).toBe(true);

    const freshHome = makeTempHome();
    const restored = importExtensionBackup({
      bundleDir: fullBackup.bundleDir,
      controllerHome: freshHome,
    });
    expect(restored.restoredIds).toContain('component:daily-brief');
    expect(restored.restoredIds).toContain('subsystem:investment-tracker');
    expect(listExtensions(freshHome)).toHaveLength(2);
    expect(getSubsystem('investment-tracker', freshHome)?.title).toBe('Investment Tracker');

    const restoredRows = invokeSubsystemAction('investment-tracker', 'list', [], freshHome) as Array<{
      symbol: string;
    }>;
    expect(restoredRows).toEqual([{ symbol: 'NVDA' }]);
  });
});
