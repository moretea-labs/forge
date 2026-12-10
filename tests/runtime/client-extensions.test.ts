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
  validateComponentManifest,
  validateComponentPayload,
} from '../../packages/protocols/client/extensions-contract';
import {
  exportExtensionBackup,
  getBotToolDescriptors,
  getComponent,
  getSubsystem,
  getSubsystemUiFile,
  importExtensionBackup,
  invokeSubsystemAction,
  listExtensions,
  revokeSubsystemCapabilities,
  rollbackComponentVersion,
  rollbackSubsystemVersion,
  saveComponent,
  saveSubsystem,
  setExtensionEnabled,
  uninstallExtension,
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

  test('security & reliability: path prefix bypass rejection, migration rollback, named params, and UI loading', () => {
    const home = makeTempHome();
    const baseManifest: SubsystemManifest = {
      schemaVersion: 1,
      kind: 'subsystem',
      id: 'secure-tracker',
      version: 1,
      enabled: true,
      tier: 'tier1_hot',
      title: 'Secure Tracker',
      description: 'Validates path boundaries, transactions, and named SQL params',
      permissions: {
        storageScope: 'isolated_sqlite',
        allowedCapabilities: [],
        allowNetwork: false,
      },
      migrations: [
        {
          version: 1,
          description: 'Create items table',
          sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, score INTEGER NOT NULL);',
        },
      ],
      actions: [
        {
          name: 'add_item',
          description: 'Add named item',
          readOnly: false,
          inputSchema: { type: 'object', required: ['name', 'score'] },
          sqlTemplate: 'INSERT INTO items (name, score) VALUES (:name, :score)',
        },
        {
          name: 'find_item',
          description: 'Find by minimum score',
          readOnly: true,
          inputSchema: { type: 'object', required: ['minScore'] },
          sqlTemplate: 'SELECT name, score FROM items WHERE score >= :minScore ORDER BY score DESC',
        },
      ],
      ui: { mode: 'sandboxed_web', entry: 'index.html' },
      linkedComponentIds: [],
      updatedAt: '2026-12-10T00:00:00.000Z',
    };

    // Prefix-bypass path like ../ui-evil/pwn.html must be rejected
    expect(() => saveSubsystem(baseManifest, { '../ui-evil/pwn.html': '<script>alert(1)</script>' }, home)).toThrow(
      'INVALID_UI_RELATIVE_PATH',
    );

    // Valid save + named parameter binding + required param validation
    saveSubsystem(baseManifest, { 'index.html': '<div>Secure UI</div>' }, home);
    expect(() => invokeSubsystemAction('secure-tracker', 'add_item', { name: 'Alpha' }, home)).toThrow(
      'SUBSYSTEM_ACTION_MISSING_PARAM',
    );
    invokeSubsystemAction('secure-tracker', 'add_item', { name: 'Alpha', score: 95 }, home);
    const found = invokeSubsystemAction('secure-tracker', 'find_item', { minScore: 90 }, home) as Array<{
      name: string;
      score: number;
    }>;
    expect(found).toEqual([{ name: 'Alpha', score: 95 }]);

    // requireReadOnly blocks write actions
    expect(() =>
      invokeSubsystemAction('secure-tracker', 'add_item', { name: 'Beta', score: 10 }, home, {
        requireReadOnly: true,
      }),
    ).toThrow('SUBSYSTEM_ACTION_NOT_READONLY');

    // Transactional migration rollback: bad migration v3 must roll back v2 in the same batch
    const brokenUpgrade: SubsystemManifest = {
      ...baseManifest,
      version: 2,
      migrations: [
        ...baseManifest.migrations,
        {
          version: 2,
          description: 'Add valid column',
          sql: 'ALTER TABLE items ADD COLUMN tag TEXT DEFAULT "";',
        },
        {
          version: 3,
          description: 'Broken SQL',
          sql: 'ALTER TABLE non_existent_table ADD COLUMN oops TEXT;',
        },
      ],
    };
    expect(() => saveSubsystem(brokenUpgrade, undefined, home)).toThrow();
    // Existing data remains intact and v2 was rolled back
    const afterRollback = invokeSubsystemAction('secure-tracker', 'find_item', { minScore: 90 }, home) as Array<{
      name: string;
      score: number;
    }>;
    expect(afterRollback).toEqual([{ name: 'Alpha', score: 95 }]);
    expect(getSubsystem('secure-tracker', home)?.version).toBe(1);
  });

  test('enforces SQL/storage/capability boundaries, schema types, rollback, revocation, and uninstall (#751)', () => {
    const home = makeTempHome();

    // Wildcard capability forbidden
    expect(() =>
      saveSubsystem(
        {
          schemaVersion: 1,
          kind: 'subsystem',
          id: 'wildcard-sub',
          version: 1,
          enabled: true,
          tier: 'tier1_hot',
          title: 'Wildcard',
          description: 'Invalid capability',
          permissions: { storageScope: 'none', allowedCapabilities: ['*'], allowNetwork: false },
          migrations: [],
          actions: [],
          ui: { mode: 'sdui', entry: 'index.json' },
          linkedComponentIds: [],
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        undefined,
        home,
      ),
    ).toThrow('SUBSYSTEM_WILDCARD_CAPABILITY_FORBIDDEN');

    // Cross-DB ATTACH DATABASE forbidden in migrations and sqlTemplate
    expect(() =>
      saveSubsystem(
        {
          schemaVersion: 1,
          kind: 'subsystem',
          id: 'attach-sub',
          version: 1,
          enabled: true,
          tier: 'tier1_hot',
          title: 'Attach Sub',
          description: 'SQL escape attempt',
          permissions: { storageScope: 'isolated_sqlite', allowedCapabilities: [], allowNetwork: false },
          migrations: [{ version: 1, description: 'attach', sql: "ATTACH DATABASE '/tmp/other.sqlite' AS other;" }],
          actions: [],
          ui: { mode: 'sdui', entry: 'index.json' },
          linkedComponentIds: [],
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        undefined,
        home,
      ),
    ).toThrow('SUBSYSTEM_FORBIDDEN_SQL');

    // storageScope: 'none' blocks SQLite invocation
    saveSubsystem(
      {
        schemaVersion: 1,
        kind: 'subsystem',
        id: 'nostorage-sub',
        version: 1,
        enabled: true,
        tier: 'tier1_hot',
        title: 'No Storage',
        description: 'No storage allowed',
        permissions: { storageScope: 'none', allowedCapabilities: ['finance.quote'], allowNetwork: false },
        migrations: [],
        actions: [
          {
            name: 'read_it',
            description: 'Read',
            readOnly: true,
            inputSchema: { type: 'object' },
            sqlTemplate: 'SELECT 1',
          },
        ],
        ui: { mode: 'sdui', entry: 'index.json' },
        linkedComponentIds: [],
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      { 'index.json': '{}' },
      home,
    );
    expect(() => invokeSubsystemAction('nostorage-sub', 'read_it', {}, home)).toThrow(
      'SUBSYSTEM_STORAGE_PERMISSION_DENIED',
    );

    // Schema type + additionalProperties enforcement, version upgrade, rollback, capability revocation, uninstall
    const v1: SubsystemManifest = {
      schemaVersion: 1,
      kind: 'subsystem',
      id: 'typed-sub',
      version: 1,
      enabled: true,
      tier: 'tier1_hot',
      title: 'Typed Sub',
      description: 'Typed subsystem',
      permissions: {
        storageScope: 'isolated_sqlite',
        allowedCapabilities: ['finance.quote', 'gmail.read'],
        allowNetwork: false,
      },
      migrations: [{ version: 1, description: 'init', sql: 'CREATE TABLE logs (msg TEXT, count INTEGER);' }],
      actions: [
        {
          name: 'add_log',
          description: 'Add log',
          readOnly: false,
          inputSchema: {
            type: 'object',
            required: ['msg', 'count'],
            additionalProperties: false,
            properties: {
              msg: { type: 'string' },
              count: { type: 'integer' },
            },
          },
          sqlTemplate: 'INSERT INTO logs (msg, count) VALUES (:msg, :count)',
        },
      ],
      ui: { mode: 'sdui', entry: 'index.json' },
      linkedComponentIds: [],
      updatedAt: '2026-12-10T00:00:00.000Z',
    };
    saveSubsystem(v1, { 'index.json': '{"v":1}' }, home);

    expect(() => invokeSubsystemAction('typed-sub', 'add_log', { msg: 'ok', count: 'bad' }, home)).toThrow(
      'SUBSYSTEM_ACTION_INVALID_PARAM_TYPE',
    );
    expect(() => invokeSubsystemAction('typed-sub', 'add_log', { msg: 'ok', count: 1, extra: true }, home)).toThrow(
      'SUBSYSTEM_ACTION_UNEXPECTED_PARAM',
    );

    const v2: SubsystemManifest = { ...v1, version: 2, title: 'Typed Sub v2' };
    saveSubsystem(v2, { 'index.json': '{"v":2}' }, home);
    expect(getSubsystem('typed-sub', home)?.version).toBe(2);

    const rolled = rollbackSubsystemVersion('typed-sub', 1, home);
    expect(rolled.version).toBe(1);
    expect(rolled.title).toBe('Typed Sub');

    const revoked = revokeSubsystemCapabilities('typed-sub', ['gmail.read'], home);
    expect(revoked.permissions.allowedCapabilities).toEqual(['finance.quote']);

    expect(uninstallExtension('subsystem', 'typed-sub', home).removed).toBe(true);
    expect(getSubsystem('typed-sub', home)).toBeUndefined();
    expect(listExtensions(home).some((e) => e.id === 'typed-sub')).toBe(false);
  });

  test('validates component renderer/payload and preserves active version on failed staged upgrade', () => {
    const home = makeTempHome();
    const badRenderer = {
      schemaVersion: 1,
      kind: 'component',
      id: 'bad-renderer-comp',
      version: 1,
      enabled: true,
      tier: 'tier1_hot',
      title: 'Bad Renderer',
      description: 'Invalid renderer',
      renderer: 'arbitrary_host_exec',
      triggerHints: [],
      propsSchema: {},
      styleTokens: {},
      template: '',
      updatedAt: '2026-12-10T00:00:00.000Z',
    } as unknown as ComponentManifest;
    expect(() => validateComponentManifest(badRenderer)).toThrow('INVALID_COMPONENT_RENDERER');

    const cardManifest: Pick<ComponentManifest, 'id' | 'propsSchema'> = {
      id: 'portfolio-card',
      propsSchema: {
        type: 'object',
        required: ['ticker', 'shares'],
        additionalProperties: false,
        properties: {
          ticker: { type: 'string' },
          shares: { type: 'integer' },
        },
      },
    };
    expect(() => validateComponentPayload(cardManifest, { ticker: 'AAPL', shares: 10 })).not.toThrow();
    expect(() => validateComponentPayload(cardManifest, { ticker: 'AAPL' })).toThrow(
      'COMPONENT_PAYLOAD_MISSING_PROP',
    );
    expect(() => validateComponentPayload(cardManifest, { ticker: 'AAPL', shares: '10' })).toThrow(
      'COMPONENT_PAYLOAD_INVALID_TYPE',
    );
    expect(() => validateComponentPayload(cardManifest, { ticker: 'AAPL', shares: 10, extra: 1 })).toThrow(
      'COMPONENT_PAYLOAD_UNEXPECTED_PROP',
    );

    const v1: SubsystemManifest = {
      schemaVersion: 1,
      kind: 'subsystem',
      id: 'upgrade-safe-sub',
      version: 1,
      enabled: true,
      tier: 'tier1_hot',
      title: 'Upgrade Safe v1',
      description: 'Active v1',
      permissions: {
        storageScope: 'isolated_sqlite',
        allowedCapabilities: ['finance.quote'],
        allowNetwork: false,
      },
      migrations: [{ version: 1, description: 'init', sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);' }],
      actions: [
        {
          name: 'add_item',
          description: 'Add item',
          readOnly: false,
          inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
          sqlTemplate: 'INSERT INTO items (name) VALUES (:name)',
        },
        {
          name: 'list_items',
          description: 'List items',
          readOnly: true,
          inputSchema: { type: 'object', properties: {} },
          sqlTemplate: 'SELECT id, name FROM items ORDER BY id',
        },
      ],
      ui: { mode: 'sdui', entry: 'index.json' },
      linkedComponentIds: [],
      updatedAt: '2026-12-10T00:00:00.000Z',
    };
    saveSubsystem(v1, { 'index.json': '{"v":1}' }, home);
    invokeSubsystemAction('upgrade-safe-sub', 'add_item', { name: 'baseline' }, home);

    const failingV2: SubsystemManifest = {
      ...v1,
      version: 2,
      title: 'Broken v2',
      migrations: [
        ...v1.migrations,
        { version: 2, description: 'broken migration', sql: 'INSERT INTO non_existent_table VALUES (1);' },
      ],
    };
    expect(() => saveSubsystem(failingV2, { 'index.json': '{"v":2}' }, home)).toThrow();
    expect(getSubsystem('upgrade-safe-sub', home)?.version).toBe(1);
    expect(getSubsystemUiFile('upgrade-safe-sub', 'index.json', home).content).toBe('{"v":1}');
    const rows = invokeSubsystemAction('upgrade-safe-sub', 'list_items', {}, home) as Array<{ name: string }>;
    expect(rows.map((r) => r.name)).toEqual(['baseline']);
  });
});
