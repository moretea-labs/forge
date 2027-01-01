import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeControllerBackupAction } from '../../adapters/mcp/runtime-gateway/controller-backup';
import {
  backupMutationLockPath,
  BackupRestorePartialError,
  exportGlobalBackup,
  inspectBackupDomains,
  previewGlobalBackupRestore,
  restoreGlobalBackup,
} from '../../src/runtime/backup';
import { createEventRule, listEventRules } from '../../src/runtime/events/event-rule-store';
import { controlPlaneDatabasePath } from '../../src/runtime/control-plane/persistence/sqlite-store';
import {
  exportExtensionBackup,
  importExtensionBackup,
  invokeSubsystemAction,
  listExtensions,
  listExternalMcpServers,
  previewExtensionBackup,
  upsertExternalMcpServer,
} from '../../src/runtime/extensions';
import { installInvestmentTrackerPreset } from '../../src/runtime/extensions/presets/investment-tracker';

function createTempHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('controller.backup global backup architecture', () => {
  test('inspects domains, exports global backup, previews diff, detects tampering, and restores with pre-restore snapshot', () => {
    const sourceHome = createTempHome('forge-backup-src-');
    const targetHome = createTempHome('forge-backup-dst-');
    try {
      installInvestmentTrackerPreset(sourceHome);
      invokeSubsystemAction(
        'investment-tracker',
        'record_entry',
        ['NVDA', 'equity', 'buy', 1200, 'USD', '2026-12-01', 'AI position'],
        sourceHome,
      );

      const inspected = inspectBackupDomains(sourceHome);
      expect(inspected.domains.length).toBe(5);
      const extDomain = inspected.domains.find((d) => d.id === 'extensions');
      expect(extDomain?.supported).toBe(true);
      expect(extDomain?.itemCount).toBe(2);
      expect((extDomain?.totalBytes ?? 0) > 0).toBe(true);

      const exported = exportGlobalBackup({
        controllerHome: sourceHome,
        mode: 'full_backup',
        domains: ['extensions'],
      });
      expect(existsSync(join(exported.bundleDir, 'manifest.json'))).toBe(true);
      expect(exported.manifest.domains.length).toBe(1);
      expect(exported.manifest.domains[0]?.domain).toBe('extensions');

      // Preview against fresh target home
      const preview = previewGlobalBackupRestore({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });
      expect(preview.valid).toBe(true);
      expect(preview.sourceKind).toBe('global_manifest');
      expect(preview.domains[0]?.willAddCount).toBe(2);
      expect(preview.domains[0]?.willOverwriteCount).toBe(0);

      // Restore into target home and verify pre-restore safety snapshot + SQLite data integrity
      const restored = restoreGlobalBackup({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });
      expect(existsSync(join(restored.preRestoreSnapshotDir, 'manifest.json'))).toBe(true);
      expect(listExtensions(targetHome).length).toBe(2);
      const summary = invokeSubsystemAction(
        'investment-tracker',
        'query_recent_summary',
        ['2026-09-10'],
        targetHome,
      ) as Array<{
        symbol: string;
        total_amount: number;
      }>;
      expect(summary.length).toBe(1);
      expect(summary[0]?.symbol).toBe('NVDA');
      expect(summary[0]?.total_amount).toBe(1200);

      // Tamper with a file inside the bundle and ensure preview detects checksum mismatch
      const manifestPath = join(exported.bundleDir, 'domains', 'extensions', 'bundle.json');
      writeFileSync(manifestPath, '{"tampered":true}\n', 'utf8');
      const tamperedPreview = previewGlobalBackupRestore({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });
      expect(tamperedPreview.valid).toBe(false);
      expect(tamperedPreview.errors.some((e) => e.includes('BACKUP_CHECKSUM_MISMATCH'))).toBe(true);
    } finally {
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(targetHome, { recursive: true, force: true });
    }
  });

  test('supports single-item blueprint export and legacy bundle preview via MCP gateway action', () => {
    const home = createTempHome('forge-backup-blueprint-');
    try {
      installInvestmentTrackerPreset(home);
      const blueprint = exportExtensionBackup({
        mode: 'design_only',
        controllerHome: home,
        filter: { kind: 'subsystem', id: 'investment-tracker' },
      });
      expect(blueprint.bundle.entries.every((e) => e.id === 'investment-tracker' && !e.includesData)).toBe(true);

      const gatewayInspect = executeControllerBackupAction(home, 'inspect', {});
      expect(gatewayInspect.isError).not.toBe(true);

      const legacyPreview = previewGlobalBackupRestore({
        controllerHome: home,
        bundleDir: blueprint.bundleDir,
      });
      expect(legacyPreview.valid).toBe(true);
      expect(legacyPreview.sourceKind).toBe('legacy_extensions_bundle');
      expect(legacyPreview.domains[0]?.willOverwriteCount).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('exports, strips secrets from, previews, and restores settings and workflows domains', () => {
    const sourceHome = createTempHome('forge-backup-sw-src-');
    const targetHome = createTempHome('forge-backup-sw-dst-');
    try {
      // Seed settings (including a secret file and a secret field that must be stripped)
      const configDir = join(sourceHome, 'config');
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        join(configDir, 'routing.json'),
        JSON.stringify({ mode: 'auto', preferredModelId: 'gpt-5', apiKey: 'sk-should-be-stripped' }),
        'utf8',
      );
      writeFileSync(join(configDir, 'secrets-token.json'), JSON.stringify({ token: 'secret' }), 'utf8');

      // Seed workflows content + event rule
      const wfDir = join(sourceHome, 'workflows', 'daily-brief', '1.0.0');
      mkdirSync(wfDir, { recursive: true });
      writeFileSync(join(wfDir, 'workflow.json'), JSON.stringify({ id: 'daily-brief', version: '1.0.0' }), 'utf8');
      createEventRule(sourceHome, {
        schemaVersion: 1,
        ruleId: 'rule-daily-brief',
        revision: 1,
        enabled: true,
        trigger: { sources: ['schedule'], eventTypes: ['schedule.daily'] },
        routing: 'first_matching',
        routes: [
          {
            routeId: 'notify-inbox',
            action: { actionRef: 'inbox.notify' },
          },
        ],
        failure: {
          onConditionError: 'skip',
          onRouteError: 'hold',
        },
      });

      const inspected = inspectBackupDomains(sourceHome);
      const settingsDomain = inspected.domains.find((d) => d.id === 'settings');
      const workflowsDomain = inspected.domains.find((d) => d.id === 'workflows');
      expect(settingsDomain?.supported).toBe(true);
      expect(settingsDomain?.itemCount).toBe(1); // secrets-token.json excluded
      expect(workflowsDomain?.supported).toBe(true);
      expect(workflowsDomain?.itemCount).toBe(1); // 1 event rule

      const exported = exportGlobalBackup({
        controllerHome: sourceHome,
        mode: 'full_backup',
        domains: ['settings', 'workflows'],
      });
      expect(exported.manifest.domains.map((d) => d.domain)).toEqual(['settings', 'workflows']);

      const preview = previewGlobalBackupRestore({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });
      expect(preview.valid).toBe(true);
      expect(preview.domains.length).toBe(2);

      restoreGlobalBackup({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });

      const restoredRouting = JSON.parse(readFileSync(join(targetHome, 'config', 'routing.json'), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(restoredRouting.mode).toBe('auto');
      expect(restoredRouting.preferredModelId).toBe('gpt-5');
      expect(restoredRouting.apiKey).toBeUndefined();
      expect(existsSync(join(targetHome, 'config', 'secrets-token.json'))).toBe(false);
      expect(existsSync(join(targetHome, 'workflows', 'daily-brief', '1.0.0', 'workflow.json'))).toBe(true);
      expect(listEventRules(targetHome).map((r) => r.value.ruleId)).toEqual(['rule-daily-brief']);
    } finally {
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(targetHome, { recursive: true, force: true });
    }
  });

  test('exports, previews, merges atomically, and round-trips external MCP servers across extension and global backups', () => {
    const sourceHome = createTempHome('forge-backup-mcp-src-');
    const targetHome = createTempHome('forge-backup-mcp-dst-');
    const emptyHome = createTempHome('forge-backup-mcp-empty-');
    try {
      installInvestmentTrackerPreset(sourceHome);
      upsertExternalMcpServer(
        {
          id: 'vercel',
          title: 'Vercel Prod MCP',
          description: 'Remote Vercel MCP',
          enabled: true,
          transport: 'http',
          url: 'https://mcp.vercel.com',
          bearerTokenEnvVar: 'VERCEL_MCP_TOKEN',
        },
        sourceHome,
      );
      upsertExternalMcpServer(
        {
          id: 'local-bridge',
          title: 'Local Stdio Bridge',
          enabled: false,
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'mcp-remote', 'https://mcp.vercel.com'],
          envKeys: ['BRIDGE_API_KEY'],
        },
        sourceHome,
      );

      // Empty home skips externalMcpServers for backward compatibility
      const emptyExport = exportExtensionBackup({ mode: 'design_only', controllerHome: emptyHome });
      expect(emptyExport.bundle.externalMcpServers).toBeUndefined();
      expect(existsSync(join(emptyExport.bundleDir, 'payload', 'mcp-servers.json'))).toBe(false);

      // Filtered single-extension export skips externalMcpServers
      const filteredExport = exportExtensionBackup({
        mode: 'design_only',
        controllerHome: sourceHome,
        filter: { kind: 'subsystem', id: 'investment-tracker' },
      });
      expect(filteredExport.bundle.externalMcpServers).toBeUndefined();
      expect(existsSync(join(filteredExport.bundleDir, 'payload', 'mcp-servers.json'))).toBe(false);

      // Both design_only and full_backup include externalMcpServers when filter is omitted
      for (const mode of ['design_only', 'full_backup'] as const) {
        const directExport = exportExtensionBackup({ mode, controllerHome: sourceHome });
        expect(directExport.bundle.externalMcpServers?.relativePath).toBe('mcp-servers.json');
        expect(directExport.bundle.externalMcpServers?.serverIds).toEqual(['vercel', 'local-bridge']);
        expect(existsSync(join(directExport.bundleDir, 'payload', 'mcp-servers.json'))).toBe(true);
      }

      // Seed target home with one overlapping server (older title) and one unrelated server to preserve
      upsertExternalMcpServer(
        {
          id: 'vercel',
          title: 'Vercel Old Title',
          enabled: false,
          transport: 'http',
          url: 'https://mcp.vercel.com',
        },
        targetHome,
      );
      upsertExternalMcpServer(
        {
          id: 'keep-me',
          title: 'Unrelated Server',
          enabled: true,
          transport: 'http',
          url: 'https://mcp.example.com',
        },
        targetHome,
      );

      // Global backup inspect & export
      const inspected = inspectBackupDomains(sourceHome);
      const extDomain = inspected.domains.find((d) => d.id === 'extensions');
      expect(extDomain?.itemCount).toBe(4); // 2 extensions + 2 external MCP servers

      const globalExport = exportGlobalBackup({
        controllerHome: sourceHome,
        mode: 'full_backup',
        domains: ['extensions'],
      });
      expect(globalExport.manifest.domains[0]?.itemCount).toBe(4);
      expect(globalExport.manifest.checksums['domains/extensions/payload/mcp-servers.json']).toBeDefined();

      // Preview accurately counts overwrite (vercel) and adds (2 extensions + local-bridge)
      const preview = previewGlobalBackupRestore({
        controllerHome: targetHome,
        bundleDir: globalExport.bundleDir,
      });
      expect(preview.valid).toBe(true);
      expect(preview.domains[0]?.itemCount).toBe(4);
      expect(preview.domains[0]?.willAddCount).toBe(3);
      expect(preview.domains[0]?.willOverwriteCount).toBe(1);

      // Restore merges by ID atomically, preserving unrelated server and overwriting matching ID
      const restored = restoreGlobalBackup({
        controllerHome: targetHome,
        bundleDir: globalExport.bundleDir,
      });
      const extRestored = restored.restoredDomains.find((d) => d.domain === 'extensions');
      expect(extRestored?.restoredIds).toContain('mcp_server:vercel');
      expect(extRestored?.restoredIds).toContain('mcp_server:local-bridge');

      const targetServers = listExternalMcpServers(targetHome);
      expect(targetServers.map((s) => s.id).sort()).toEqual(['keep-me', 'local-bridge', 'vercel']);
      expect(targetServers.find((s) => s.id === 'vercel')?.title).toBe('Vercel Prod MCP');
      expect(targetServers.find((s) => s.id === 'vercel')?.enabled).toBe(true);
      expect(targetServers.find((s) => s.id === 'keep-me')?.title).toBe('Unrelated Server');

      // Global tamper detection on domains/extensions/payload/mcp-servers.json
      const globalMcpPayload = join(globalExport.bundleDir, 'domains', 'extensions', 'payload', 'mcp-servers.json');
      writeFileSync(globalMcpPayload, '{"schemaVersion":1,"servers":[]}\n', 'utf8');
      const tamperedGlobal = previewGlobalBackupRestore({
        controllerHome: targetHome,
        bundleDir: globalExport.bundleDir,
      });
      expect(tamperedGlobal.valid).toBe(false);
      expect(tamperedGlobal.errors.some((e) => e.includes('BACKUP_CHECKSUM_MISMATCH'))).toBe(true);
    } finally {
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(targetHome, { recursive: true, force: true });
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  test('validates external MCP backup path safety, checksum, schema, and server configs before writing', () => {
    const sourceHome = createTempHome('forge-backup-mcp-val-src-');
    const targetHome = createTempHome('forge-backup-mcp-val-dst-');
    try {
      upsertExternalMcpServer(
        {
          id: 'linear',
          title: 'Linear MCP',
          enabled: true,
          transport: 'http',
          url: 'https://mcp.linear.app',
        },
        sourceHome,
      );
      const exported = exportExtensionBackup({ mode: 'design_only', controllerHome: sourceHome });
      const bundleJsonPath = join(exported.bundleDir, 'bundle.json');
      const payloadMcpPath = join(exported.bundleDir, 'payload', 'mcp-servers.json');

      // 1. Checksum mismatch blocks preview and import without writing
      writeFileSync(payloadMcpPath, '{"schemaVersion":1,"servers":[]}\n', 'utf8');
      const badChecksumPreview = previewExtensionBackup({
        bundleDir: exported.bundleDir,
        controllerHome: targetHome,
      });
      expect(badChecksumPreview.valid).toBe(false);
      expect(badChecksumPreview.errors.some((e) => e.includes('BACKUP_CHECKSUM_MISMATCH'))).toBe(true);
      expect(() =>
        importExtensionBackup({ bundleDir: exported.bundleDir, controllerHome: targetHome }),
      ).toThrow('BACKUP_CHECKSUM_MISMATCH');
      expect(listExternalMcpServers(targetHome)).toHaveLength(0);

      // 2. Invalid server config (with matching checksum) is rejected by validateExternalMcpServerConfig
      const invalidServerPayload = `${JSON.stringify(
        {
          schemaVersion: 1,
          servers: [
            {
              schemaVersion: 1,
              id: 'forge',
              title: 'Reserved Shadow',
              enabled: true,
              transport: 'http',
              url: 'https://mcp.linear.app',
              requireHumanConfirmationForMutations: true,
              updatedAt: '2026-12-19T00:00:00.000Z',
            },
          ],
        },
        null,
        2,
      )}\n`;
      writeFileSync(payloadMcpPath, invalidServerPayload, 'utf8');
      const bundleObj = JSON.parse(readFileSync(bundleJsonPath, 'utf8')) as {
        externalMcpServers: { relativePath: string; sha256: string; serverIds: string[] };
      };
      bundleObj.externalMcpServers.sha256 = createHash('sha256').update(invalidServerPayload).digest('hex');
      bundleObj.externalMcpServers.serverIds = ['forge'];
      writeFileSync(bundleJsonPath, `${JSON.stringify(bundleObj, null, 2)}\n`, 'utf8');

      const invalidConfigPreview = previewExtensionBackup({
        bundleDir: exported.bundleDir,
        controllerHome: targetHome,
      });
      expect(invalidConfigPreview.valid).toBe(false);
      expect(invalidConfigPreview.errors.some((e) => e.includes('RESERVED_EXTERNAL_MCP_ID'))).toBe(true);
      expect(() =>
        importExtensionBackup({ bundleDir: exported.bundleDir, controllerHome: targetHome }),
      ).toThrow('RESERVED_EXTERNAL_MCP_ID');
      expect(listExternalMcpServers(targetHome)).toHaveLength(0);

      // 3. Invalid schemaVersion is rejected
      const badSchemaPayload = '{"schemaVersion":2,"servers":[]}\n';
      writeFileSync(payloadMcpPath, badSchemaPayload, 'utf8');
      bundleObj.externalMcpServers.sha256 = createHash('sha256').update(badSchemaPayload).digest('hex');
      bundleObj.externalMcpServers.serverIds = [];
      writeFileSync(bundleJsonPath, `${JSON.stringify(bundleObj, null, 2)}\n`, 'utf8');
      const badSchemaPreview = previewExtensionBackup({
        bundleDir: exported.bundleDir,
        controllerHome: targetHome,
      });
      expect(badSchemaPreview.valid).toBe(false);
      expect(badSchemaPreview.errors.some((e) => e.includes('INVALID_EXTERNAL_MCP_BACKUP_SCHEMA'))).toBe(true);

      // 4. Path traversal is rejected
      bundleObj.externalMcpServers.relativePath = '../escape.json';
      writeFileSync(bundleJsonPath, `${JSON.stringify(bundleObj, null, 2)}\n`, 'utf8');
      const traversalPreview = previewExtensionBackup({
        bundleDir: exported.bundleDir,
        controllerHome: targetHome,
      });
      expect(traversalPreview.valid).toBe(false);
      expect(traversalPreview.errors.some((e) => e.includes('BACKUP_ENTRY_MISSING'))).toBe(true);
    } finally {
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(targetHome, { recursive: true, force: true });
    }
  });

  test('fails honestly instead of silently exporting empty workflows when control-plane SQLite is corrupt', () => {
    const sourceHome = createTempHome('forge-backup-wf-corrupt-src-');
    const corruptHome = createTempHome('forge-backup-wf-corrupt-dst-');
    try {
      const exported = exportGlobalBackup({
        controllerHome: sourceHome,
        mode: 'full_backup',
        domains: ['workflows'],
      });

      const dbPath = controlPlaneDatabasePath(corruptHome);
      mkdirSync(join(corruptHome, 'system'), { recursive: true });
      writeFileSync(dbPath, 'not-a-valid-sqlite-database', 'utf8');

      expect(() => inspectBackupDomains(corruptHome)).toThrow('CONTROL_PLANE_SQLITE_CORRUPT');
      expect(() =>
        exportGlobalBackup({
          controllerHome: corruptHome,
          mode: 'full_backup',
          domains: ['workflows'],
        }),
      ).toThrow('CONTROL_PLANE_SQLITE_CORRUPT');

      const preview = previewGlobalBackupRestore({
        controllerHome: corruptHome,
        bundleDir: exported.bundleDir,
      });
      expect(preview.valid).toBe(false);
      expect(preview.errors.some((e) => e.includes('CONTROL_PLANE_SQLITE_CORRUPT'))).toBe(true);
      expect(() =>
        restoreGlobalBackup({
          controllerHome: corruptHome,
          bundleDir: exported.bundleDir,
        }),
      ).toThrow('BACKUP_VERIFICATION_FAILED');
    } finally {
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(corruptHome, { recursive: true, force: true });
    }
  });

  test('returns empty workflows state on fresh ControllerHome without creating stray SQLite DB', () => {
    const freshHome = createTempHome('forge-backup-wf-fresh-src-');
    const previewTargetHome = createTempHome('forge-backup-wf-fresh-dst-');
    try {
      const snapshot = inspectBackupDomains(freshHome);
      expect(snapshot.domains.find((d) => d.id === 'workflows')?.itemCount).toBe(0);
      expect(existsSync(controlPlaneDatabasePath(freshHome))).toBe(false);

      const exported = exportGlobalBackup({
        controllerHome: freshHome,
        mode: 'full_backup',
        domains: ['workflows'],
      });
      expect(existsSync(controlPlaneDatabasePath(freshHome))).toBe(false);

      const preview = previewGlobalBackupRestore({
        controllerHome: previewTargetHome,
        bundleDir: exported.bundleDir,
      });
      expect(preview.valid).toBe(true);
      expect(preview.errors).toEqual([]);
      expect(existsSync(controlPlaneDatabasePath(previewTargetHome))).toBe(false);
    } finally {
      rmSync(freshHome, { recursive: true, force: true });
      rmSync(previewTargetHome, { recursive: true, force: true });
    }
  });

  test('rolls back already-restored domains and reports structured partial failure when a later domain fails (#754 A04)', () => {
    const sourceHome = createTempHome('forge-backup-a04-src-');
    const targetHome = createTempHome('forge-backup-a04-dst-');
    try {
      // Seed source with settings + workflows
      mkdirSync(join(sourceHome, 'config'), { recursive: true });
      writeFileSync(join(sourceHome, 'config', 'routing.json'), JSON.stringify({ mode: 'auto', preferredModelId: 'source-model' }), 'utf8');
      const srcWfDir = join(sourceHome, 'workflows', 'daily-brief', '1.0.0');
      mkdirSync(srcWfDir, { recursive: true });
      writeFileSync(join(srcWfDir, 'workflow.json'), JSON.stringify({ id: 'daily-brief', version: '1.0.0' }), 'utf8');

      // Seed target with existing settings (to verify rollback restores original state)
      mkdirSync(join(targetHome, 'config'), { recursive: true });
      writeFileSync(join(targetHome, 'config', 'routing.json'), JSON.stringify({ mode: 'manual', preferredModelId: 'target-original' }), 'utf8');

      const exported = exportGlobalBackup({
        controllerHome: sourceHome,
        mode: 'full_backup',
        domains: ['settings', 'workflows'],
      });
      expect(exported.manifest.scopeKind).toBe('portable_user_state');

      // Make target workflows directory read-only so pre-restore snapshot succeeds, settings restores,
      // and workflows restore fails with EACCES mid-flight.
      const targetWfDir = join(targetHome, 'workflows');
      mkdirSync(targetWfDir, { recursive: true });
      chmodSync(targetWfDir, 0o500);

      let caught: unknown;
      try {
        restoreGlobalBackup({
          controllerHome: targetHome,
          bundleDir: exported.bundleDir,
          domains: ['settings', 'workflows'],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(BackupRestorePartialError);
      const partial = (caught as BackupRestorePartialError).details;
      expect(partial.code).toBe('BACKUP_RESTORE_ROLLED_BACK');
      expect(partial.scopeKind).toBe('portable_user_state');
      expect(partial.failedDomain).toBe('workflows');
      expect(partial.restoredDomains.map((d) => d.domain)).toEqual(['settings']);
      expect(partial.skippedDomains).toEqual([]);
      expect(partial.resumeDomains).toEqual(['workflows']);
      expect(partial.rollback.attempted).toBe(true);
      expect(partial.rollback.succeeded).toBe(true);
      expect(partial.rollback.rolledBackDomains).toEqual(['settings']);
      expect(existsSync(join(partial.preRestoreSnapshotDir, 'manifest.json'))).toBe(true);

      // Verify target settings were compensated back to original value
      const afterRollback = JSON.parse(readFileSync(join(targetHome, 'config', 'routing.json'), 'utf8')) as Record<string, unknown>;
      expect(afterRollback.mode).toBe('manual');
      expect(afterRollback.preferredModelId).toBe('target-original');

      // Verify MCP gateway surfaces structured partial failure payload when autoRollbackOnFailure=false
      const gatewayRes = executeControllerBackupAction(targetHome, 'restore', {
        bundleDir: exported.bundleDir,
        domains: ['settings', 'workflows'],
        autoRollbackOnFailure: false,
      });
      expect(gatewayRes.isError).toBe(true);
      const payload = JSON.parse((gatewayRes.content[0] as { text: string }).text) as Record<string, unknown>;
      expect((payload.error as { code: string }).code).toBe('BACKUP_RESTORE_PARTIAL_FAILURE');
      expect(payload.failedDomain).toBe('workflows');
      expect(payload.resumeDomains).toEqual(['workflows']);
      expect(typeof payload.preRestoreSnapshotDir).toBe('string');
      expect((payload.rollback as { attempted: boolean }).attempted).toBe(false);
    } finally {
      try {
        chmodSync(join(targetHome, 'workflows'), 0o700);
      } catch {
        /* ignore */
      }
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(targetHome, { recursive: true, force: true });
    }
  });

  test('enforces backup mutation lock against live holders and recovers stale dead-PID locks (#754 A04)', () => {
    const home = createTempHome('forge-backup-lock-');
    try {
      mkdirSync(join(home, 'config'), { recursive: true });
      writeFileSync(join(home, 'config', 'routing.json'), JSON.stringify({ mode: 'auto' }), 'utf8');

      // Live lock held by current process must fail closed with BACKUP_MUTATION_LOCK_BUSY
      const lockFile = backupMutationLockPath(home);
      mkdirSync(join(home, 'backups'), { recursive: true });
      writeFileSync(lockFile, `${process.pid}:restore:${Date.now()}\n`, 'utf8');
      expect(() =>
        exportGlobalBackup({
          controllerHome: home,
          mode: 'full_backup',
          domains: ['settings'],
          lockMaxWaitMs: 30,
        }),
      ).toThrow('BACKUP_MUTATION_LOCK_BUSY');

      // Dead-PID stale lock must be automatically reclaimed
      writeFileSync(lockFile, `999999:restore:${Date.now() - 120_000}\n`, 'utf8');
      const exported = exportGlobalBackup({
        controllerHome: home,
        mode: 'full_backup',
        domains: ['settings'],
        lockMaxWaitMs: 200,
      });
      expect(existsSync(join(exported.bundleDir, 'manifest.json'))).toBe(true);
      expect(existsSync(lockFile)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
