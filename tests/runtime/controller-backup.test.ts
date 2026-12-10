import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeControllerBackupAction } from '../../adapters/mcp/runtime-gateway/controller-backup';
import {
  exportGlobalBackup,
  inspectBackupDomains,
  previewGlobalBackupRestore,
  restoreGlobalBackup,
} from '../../src/runtime/backup';
import { createEventRule, listEventRules } from '../../src/runtime/events/event-rule-store';
import { exportExtensionBackup, invokeSubsystemAction, listExtensions } from '../../src/runtime/extensions';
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
});
