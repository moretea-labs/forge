import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backupControlPlaneDatabase,
  compactControlPlaneDatabaseOffline,
  deleteControlPlaneRecord,
  disableControlPlaneReadConnectionReuse,
  enableControlPlaneReadConnectionReuse,
  inspectControlPlaneDatabase,
  inspectControlPlaneDatabaseFile,
  maintainControlPlaneDatabase,
  readControlPlaneRecord,
  restoreControlPlaneDatabase,
  writeControlPlaneRecord,
} from '../../src/runtime/control-plane/persistence/sqlite-store';

describe('Control Plane SQLite bounded maintenance & recovery (#742)', () => {
  test('bounds WAL/audit growth without live exclusive compaction and converges across passes', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-db-742-live-'));
    try {
      const controllerHome = join(root, 'controller-home');
      const payload = 'x'.repeat(2048);

      for (let i = 0; i < 40; i += 1) {
        writeControlPlaneRecord(controllerHome, {
          namespace: 'process_handle_index',
          scope: 'repo_test',
          key: `proc_${i}`,
          schemaVersion: 1,
          value: { seq: i, blob: payload },
        });
        writeControlPlaneRecord(controllerHome, {
          namespace: 'process_handle_index',
          scope: 'repo_test',
          key: `proc_${i}`,
          schemaVersion: 1,
          value: { seq: i, rev: 2, blob: payload },
        });
      }

      for (let i = 0; i < 30; i += 1) {
        deleteControlPlaneRecord(controllerHome, {
          namespace: 'process_handle_index',
          scope: 'repo_test',
          key: `proc_${i}`,
        });
      }

      const livePass = maintainControlPlaneDatabase(controllerHome, {
        allowVacuum: false,
        minimumReclaimableBytes: 4096,
        minimumReclaimableRatio: 0.01,
        pruneOrphanedAudit: { olderThanMs: -1, maxRows: 25 },
        pruneRebuildableRecordAudit: { olderThanMs: -1, keepTail: 1, maxRows: 25 },
      });

      expect(livePass.checkpointMode).toBe('passive');
      expect(livePass.checkpointed).toBe(true);
      expect(livePass.vacuumAttempted).toBe(false);
      expect(livePass.vacuumed).toBe(false);
      expect(livePass.freePageCountBefore).toBeGreaterThan(0);
      expect(livePass.vacuumEligible).toBe(true);
      expect(livePass.skippedReason).toBe('vacuum_disabled');
      expect(livePass.prunedAuditRows ?? 0).toBeGreaterThan(0);
      expect(livePass.prunedCurrentAuditRows ?? 0).toBeGreaterThan(0);

      // Surviving records remain readable after bounded maintenance.
      const surviving = readControlPlaneRecord<{ seq: number; rev: number }>(
        controllerHome,
        'process_handle_index',
        'repo_test',
        'proc_35',
      );
      expect(surviving?.value.seq).toBe(35);
      expect(surviving?.value.rev).toBe(2);

      // Offline compaction reclaims free pages safely when the runtime is stopped.
      compactControlPlaneDatabaseOffline(controllerHome);
      const afterOffline = maintainControlPlaneDatabase(controllerHome, {
        allowVacuum: false,
        minimumReclaimableBytes: 4096,
        minimumReclaimableRatio: 0.01,
      });
      expect(afterOffline.freePageCountBefore).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('proves isolated backup, divergence recovery, reusable-reader reset, and integrity verification', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-db-742-backup-'));
    try {
      const controllerHome = join(root, 'controller-home');
      const backupPath = join(root, 'backups', 'control-plane-snapshot.sqlite');

      writeControlPlaneRecord(controllerHome, {
        namespace: 'requirement',
        scope: 'proj_alpha',
        key: 'req_1',
        schemaVersion: 1,
        value: { title: 'Keep Forge bounded', status: 'active' },
      });

      const backupInspection = backupControlPlaneDatabase(controllerHome, backupPath);
      expect(backupInspection.integrity).toBe('ok');
      expect(inspectControlPlaneDatabaseFile(backupPath).integrity).toBe('ok');

      enableControlPlaneReadConnectionReuse(controllerHome);
      try {
        // Mutate live state after backup to simulate a failed rollout or divergence.
        writeControlPlaneRecord(controllerHome, {
          namespace: 'requirement',
          scope: 'proj_alpha',
          key: 'req_1',
          schemaVersion: 1,
          value: { title: 'Diverged state', status: 'corrupted' },
        });
        expect(
          readControlPlaneRecord<{ status: string }>(controllerHome, 'requirement', 'proj_alpha', 'req_1')?.value
            .status,
        ).toBe('corrupted');

        const restored = restoreControlPlaneDatabase(controllerHome, backupPath);
        expect(restored.integrity).toBe('ok');

        // Reusable read connection must transparently observe the restored authority.
        const recovered = readControlPlaneRecord<{ title: string; status: string }>(
          controllerHome,
          'requirement',
          'proj_alpha',
          'req_1',
        );
        expect(recovered?.value).toEqual({ title: 'Keep Forge bounded', status: 'active' });
        expect(inspectControlPlaneDatabase(controllerHome).integrity).toBe('ok');
      } finally {
        disableControlPlaneReadConnectionReuse(controllerHome);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
