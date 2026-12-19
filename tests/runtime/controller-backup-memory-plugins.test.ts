import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ScopeRef } from '../../packages/kernel/identity/api/index';
import {
  exportGlobalBackup,
  inspectBackupDomains,
  previewGlobalBackupRestore,
  restoreGlobalBackup,
} from '../../src/runtime/backup';
import {
  activateCognitiveMemory,
  cognitionMemoryStore,
  putCognitivePayload,
  readCognitivePayload,
  readCognitiveUsageFeedback,
  recordCognitiveUsageObservation,
} from '../../src/runtime/control-plane/persistence/cognition-store';
import { controlPlaneDatabasePath } from '../../src/runtime/control-plane/persistence/sqlite-store';
import {
  externalPluginRegistrationPath,
  installExternalPluginRegistration,
  listExternalPluginRegistrations,
} from '../../src/runtime/plugins/external-registration';
import { readFirstPartyPluginState, setFirstPartyPluginEnabled } from '../../src/runtime/plugins/first-party-state';

function createTempHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('controller.backup memory and plugins providers', () => {
  test('exports, validates payloads, previews, restores memory domain and rebuilds derived recall indexes', () => {
    const sourceHome = createTempHome('forge-backup-mem-src-');
    const targetHome = createTempHome('forge-backup-mem-dst-');
    const scope: ScopeRef = { schemaVersion: 1, kind: 'workspace', id: 'ws-alpha' };
    const now = '2026-12-10T10:00:00.000Z';
    try {
      const payloadRef = putCognitivePayload(sourceHome, 'Detailed architectural decision record for Forge backup.');
      const store = cognitionMemoryStore(sourceHome);
      store.transaction(() => {
        store.write(
          {
            schemaVersion: 1,
            id: 'mem-backup-1',
            revision: 1,
            scope,
            facets: ['architecture', 'backup'],
            canonicalText: 'Forge backup preserves canonical cognition units and rebuilds derived indexes on restore.',
            concepts: ['forge-backup', 'cognition'],
            payloadRef,
            provenance: { sourceKind: 'knowledge', sourceId: 'adr-001', recordedAt: now, evidenceRefs: ['ev-1'] },
            confidence: 0.95,
            utility: 0.9,
            tier: 'warm',
            validFrom: now,
            counterEvidenceRefs: [],
          },
          null,
        );
        store.write(
          {
            schemaVersion: 1,
            id: 'mem-backup-2',
            revision: 1,
            scope,
            facets: ['plugins'],
            canonicalText: 'Plugin backups only store declarative manifests without secrets.',
            concepts: ['forge-backup', 'plugins'],
            provenance: { sourceKind: 'experience', recordedAt: now, evidenceRefs: ['ev-2'] },
            confidence: 0.9,
            utility: 0.85,
            tier: 'warm',
            validFrom: now,
            counterEvidenceRefs: [],
          },
          null,
        );
        store.writeEdge({
          schemaVersion: 1,
          id: 'edge-1',
          scope,
          fromId: 'mem-backup-1',
          toId: 'mem-backup-2',
          relation: 'supports',
          weight: 0.8,
          evidenceRefs: ['ev-edge-1'],
          recordedAt: now,
        });
      });
      recordCognitiveUsageObservation(sourceHome, {
        observationId: 'obs-1',
        address: { scope, id: 'mem-backup-1' },
        actorId: 'agent-1',
        decision: 'used',
        reason: 'Guided backup provider design',
        observedAt: now,
      });

      const inspected = inspectBackupDomains(sourceHome);
      expect(inspected.domains.every((d) => d.supported)).toBe(true);
      const memDomain = inspected.domains.find((d) => d.id === 'memory');
      expect(memDomain?.itemCount).toBe(2);

      const exported = exportGlobalBackup({
        controllerHome: sourceHome,
        mode: 'full_backup',
        domains: ['memory'],
      });
      const preview = previewGlobalBackupRestore({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });
      expect(preview.valid).toBe(true);
      expect(preview.domains[0]?.willAddCount).toBe(2);
      expect(preview.domains[0]?.willOverwriteCount).toBe(0);

      restoreGlobalBackup({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });

      // Verify derived indexes work immediately on targetHome
      const activated = activateCognitiveMemory(targetHome, [scope], 'cognition backup restore');
      expect(activated.items.some((item) => item.memory.id === 'mem-backup-1')).toBe(true);
      // Verify CAS payload & usage feedback restored
      expect(readCognitivePayload(targetHome, payloadRef).toString('utf8')).toContain('Forge backup');
      const feedback = readCognitiveUsageFeedback(targetHome, [scope]);
      expect(feedback.find((f) => f.address.id === 'mem-backup-1')?.usedCount).toBe(1);

      // Verify payload tamper detection
      writeFileSync(join(exported.bundleDir, 'domains', 'memory', 'payloads', payloadRef.digest), 'corrupted', 'utf8');
      const tampered = previewGlobalBackupRestore({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });
      expect(tampered.valid).toBe(false);
      expect(tampered.errors.some((e) => e.includes('CHECKSUM_MISMATCH'))).toBe(true);
    } finally {
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(targetHome, { recursive: true, force: true });
    }
  });

  test('exports, previews, and restores declarative plugins manifest without binaries or grants', () => {
    const sourceHome = createTempHome('forge-backup-plg-src-');
    const targetHome = createTempHome('forge-backup-plg-dst-');
    try {
      setFirstPartyPluginEnabled(sourceHome, 'ios_simulator', false, { reason: 'Not needed on desktop workstation' });
      installExternalPluginRegistration(sourceHome, {
        pluginId: 'demo_weather',
        displayName: 'Demo Weather',
        provider: 'example-inc',
        pluginVersion: '1.0.0',
        protocolVersion: '1.0',
        scope: 'controller',
        enabled: true,
        transport: { kind: 'unix_socket_jsonl', socketPath: '/tmp/demo-weather.sock' },
        permissions: [
          { scope: 'weather.read', mode: 'read', description: 'Read weather', granted: true, required: true },
        ],
        capabilities: [
          {
            capabilityId: 'weather-forecast',
            title: 'Forecast',
            description: 'Read forecast',
            scopes: ['weather.read'],
            actions: ['get_forecast'],
          },
        ],
        actions: [
          {
            actionId: 'get_forecast',
            title: 'Get Forecast',
            description: 'Fetch weather',
            readOnly: true,
            risk: 'readonly',
            confirmation: 'none',
            scopes: ['weather.read'],
            argumentsSchema: { type: 'object' },
            defaultTimeoutMs: 10_000,
            cancellable: false,
            idempotent: true,
            resourceClaims: [],
          },
        ],
      });

      const inspected = inspectBackupDomains(sourceHome);
      const pluginsDomain = inspected.domains.find((d) => d.id === 'plugins');
      expect(pluginsDomain?.supported).toBe(true);
      expect(pluginsDomain?.itemCount).toBe(2);

      const exported = exportGlobalBackup({
        controllerHome: sourceHome,
        mode: 'full_backup',
        domains: ['plugins'],
      });
      const preview = previewGlobalBackupRestore({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });
      expect(preview.valid).toBe(true);
      expect(preview.domains[0]?.willAddCount).toBe(2);

      restoreGlobalBackup({
        controllerHome: targetHome,
        bundleDir: exported.bundleDir,
      });

      const restoredFirstParty = readFirstPartyPluginState(targetHome);
      expect(restoredFirstParty.plugins.ios_simulator?.enabled).toBe(false);
      expect(restoredFirstParty.plugins.ios_simulator?.reason).toBe('Not needed on desktop workstation');
      const restoredExternal = listExternalPluginRegistrations(targetHome);
      expect(restoredExternal.map((r) => r.pluginId)).toEqual(['demo_weather']);
    } finally {
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(targetHome, { recursive: true, force: true });
    }
  });

  test('fails honestly on corrupt memory SQLite instead of silently exporting empty memory backup', () => {
    const sourceHome = createTempHome('forge-backup-mem-honest-src-');
    const corruptHome = createTempHome('forge-backup-mem-honest-dst-');
    try {
      const exported = exportGlobalBackup({
        controllerHome: sourceHome,
        mode: 'full_backup',
        domains: ['memory'],
      });

      const dbPath = controlPlaneDatabasePath(corruptHome);
      mkdirSync(join(corruptHome, 'system'), { recursive: true });
      writeFileSync(dbPath, 'corrupted-sqlite-bytes', 'utf8');

      expect(() =>
        exportGlobalBackup({
          controllerHome: corruptHome,
          mode: 'full_backup',
          domains: ['memory'],
        }),
      ).toThrow('CONTROL_PLANE_SQLITE_CORRUPT');

      const preview = previewGlobalBackupRestore({
        controllerHome: corruptHome,
        bundleDir: exported.bundleDir,
      });
      expect(preview.valid).toBe(false);
      expect(preview.errors.some((e) => e.includes('CONTROL_PLANE_SQLITE_CORRUPT'))).toBe(true);
    } finally {
      rmSync(sourceHome, { recursive: true, force: true });
      rmSync(corruptHome, { recursive: true, force: true });
    }
  });

  test('fails honestly on corrupt first-party plugin state or corrupt external plugin registration', () => {
    const cleanHome = createTempHome('forge-backup-plg-honest-clean-');
    const corruptFirstPartyHome = createTempHome('forge-backup-plg-honest-fp-');
    const invalidSchemaFirstPartyHome = createTempHome('forge-backup-plg-honest-fp-schema-');
    const corruptExternalHome = createTempHome('forge-backup-plg-honest-ext-');
    try {
      const cleanExport = exportGlobalBackup({
        controllerHome: cleanHome,
        mode: 'full_backup',
        domains: ['plugins'],
      });

      // 1. Corrupt JSON in first-party-state.json
      const fpDir = join(corruptFirstPartyHome, 'system', 'plugins');
      mkdirSync(fpDir, { recursive: true });
      writeFileSync(join(fpDir, 'first-party-state.json'), '{broken-json', 'utf8');

      expect(() => readFirstPartyPluginState(corruptFirstPartyHome)).toThrow('FIRST_PARTY_PLUGIN_STATE_CORRUPT');
      expect(() => inspectBackupDomains(corruptFirstPartyHome)).toThrow('FIRST_PARTY_PLUGIN_STATE_CORRUPT');
      expect(() =>
        exportGlobalBackup({
          controllerHome: corruptFirstPartyHome,
          mode: 'full_backup',
          domains: ['plugins'],
        }),
      ).toThrow('FIRST_PARTY_PLUGIN_STATE_CORRUPT');
      const fpPreview = previewGlobalBackupRestore({
        controllerHome: corruptFirstPartyHome,
        bundleDir: cleanExport.bundleDir,
      });
      expect(fpPreview.valid).toBe(false);
      expect(fpPreview.errors.some((e) => e.includes('FIRST_PARTY_PLUGIN_STATE_CORRUPT'))).toBe(true);

      // 2. Invalid schema in first-party-state.json
      const fpSchemaDir = join(invalidSchemaFirstPartyHome, 'system', 'plugins');
      mkdirSync(fpSchemaDir, { recursive: true });
      writeFileSync(
        join(fpSchemaDir, 'first-party-state.json'),
        JSON.stringify({ schemaVersion: 99, plugins: [] }),
        'utf8',
      );
      expect(() => readFirstPartyPluginState(invalidSchemaFirstPartyHome)).toThrow('FIRST_PARTY_PLUGIN_STATE_INVALID');
      expect(() =>
        exportGlobalBackup({
          controllerHome: invalidSchemaFirstPartyHome,
          mode: 'full_backup',
          domains: ['plugins'],
        }),
      ).toThrow('FIRST_PARTY_PLUGIN_STATE_INVALID');

      // 3. Corrupt external plugin registration file
      const brokenRegPath = externalPluginRegistrationPath(corruptExternalHome, 'broken_plugin');
      mkdirSync(join(corruptExternalHome, 'system', 'plugins', 'external', 'registrations'), { recursive: true });
      writeFileSync(brokenRegPath, '{corrupted-external-registration', 'utf8');

      expect(() => listExternalPluginRegistrations(corruptExternalHome)).toThrow(
        'EXTERNAL_PLUGIN_REGISTRATION_INVALID(broken_plugin.json)',
      );
      expect(() => inspectBackupDomains(corruptExternalHome)).toThrow(
        'EXTERNAL_PLUGIN_REGISTRATION_INVALID(broken_plugin.json)',
      );
      expect(() =>
        exportGlobalBackup({
          controllerHome: corruptExternalHome,
          mode: 'full_backup',
          domains: ['plugins'],
        }),
      ).toThrow('EXTERNAL_PLUGIN_REGISTRATION_INVALID(broken_plugin.json)');
      const extPreview = previewGlobalBackupRestore({
        controllerHome: corruptExternalHome,
        bundleDir: cleanExport.bundleDir,
      });
      expect(extPreview.valid).toBe(false);
      expect(
        extPreview.errors.some((e) => e.includes('EXTERNAL_PLUGIN_REGISTRATION_INVALID(broken_plugin.json)')),
      ).toBe(true);
    } finally {
      rmSync(cleanHome, { recursive: true, force: true });
      rmSync(corruptFirstPartyHome, { recursive: true, force: true });
      rmSync(invalidSchemaFirstPartyHome, { recursive: true, force: true });
      rmSync(corruptExternalHome, { recursive: true, force: true });
    }
  });

  test('returns empty memory and plugins state on fresh ControllerHome without creating stray SQLite DB', () => {
    const freshHome = createTempHome('forge-backup-fresh-mem-plg-');
    const previewTargetHome = createTempHome('forge-backup-fresh-mem-plg-dst-');
    try {
      const snapshot = inspectBackupDomains(freshHome);
      expect(snapshot.domains.find((d) => d.id === 'memory')?.itemCount).toBe(0);
      expect(snapshot.domains.find((d) => d.id === 'plugins')?.itemCount).toBe(0);
      expect(existsSync(controlPlaneDatabasePath(freshHome))).toBe(false);

      const exported = exportGlobalBackup({
        controllerHome: freshHome,
        mode: 'full_backup',
        domains: ['memory', 'plugins'],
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
});
