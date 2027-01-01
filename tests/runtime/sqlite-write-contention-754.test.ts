import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  controlPlaneDatabasePath,
  readControlPlaneRecord,
  readControlPlaneSqliteContentionStats,
  resetControlPlaneSqliteContentionStats,
  withControlPlaneTransaction,
  writeControlPlaneRecord,
} from '../../src/runtime/control-plane/persistence/sqlite-store';
import { ControlPlaneSqliteError, openRawDatabase } from '../../src/runtime/control-plane/persistence/sqlite-errors';

const tempHomes: string[] = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-sqlite-contention-754-'));
  tempHomes.push(dir);
  return dir;
}

beforeEach(() => {
  resetControlPlaneSqliteContentionStats();
});

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite write contention, WAL avoidance, and transaction rollback (#754 A05)', () => {
  test('switches to WAL once on bootstrap and skips redundant WAL writes on subsequent opens', () => {
    const home = makeHome();

    writeControlPlaneRecord(home, {
      namespace: 'test',
      scope: 'global',
      key: 'k1',
      schemaVersion: 1,
      value: { step: 1 },
    });
    writeControlPlaneRecord(home, {
      namespace: 'test',
      scope: 'global',
      key: 'k2',
      schemaVersion: 1,
      value: { step: 2 },
    });
    writeControlPlaneRecord(home, {
      namespace: 'test',
      scope: 'global',
      key: 'k3',
      schemaVersion: 1,
      value: { step: 3 },
    });

    const stats = readControlPlaneSqliteContentionStats();
    expect(stats.walModeCheckCount).toBe(3);
    expect(stats.walModeSwitchCount).toBe(1);
    expect(stats.transactionCount).toBe(3);
    expect(stats.busyErrorCount).toBe(0);
    expect(stats.rollbackErrorCount).toBe(0);
  });

  test('preserves original error when SQLite transaction was already rolled back', () => {
    const home = makeHome();
    writeControlPlaneRecord(home, {
      namespace: 'test',
      scope: 'global',
      key: 'seed',
      schemaVersion: 1,
      value: { ok: true },
    });

    expect(() =>
      withControlPlaneTransaction(home, (db) => {
        db.exec('ROLLBACK');
        throw new Error('ROOT_FAILURE_MUST_SURVIVE');
      }),
    ).toThrow('ROOT_FAILURE_MUST_SURVIVE');

    const stats = readControlPlaneSqliteContentionStats();
    expect(stats.rollbackErrorCount).toBe(1);
  });

  test('normalizes native SQLITE_BUSY during BEGIN IMMEDIATE and records contention stats', () => {
    const home = makeHome();
    writeControlPlaneRecord(home, {
      namespace: 'test',
      scope: 'global',
      key: 'seed',
      schemaVersion: 1,
      value: { ok: true },
    });
    resetControlPlaneSqliteContentionStats();

    const dbPath = controlPlaneDatabasePath(home);
    const holder = openRawDatabase(dbPath);
    holder.exec('PRAGMA busy_timeout = 0;');
    holder.exec('BEGIN IMMEDIATE;');
    try {
      let caught: unknown;
      try {
        withControlPlaneTransaction(home, () => 'should_not_run');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ControlPlaneSqliteError);
      expect((caught as ControlPlaneSqliteError).code).toBe('CONTROL_PLANE_SQLITE_BUSY');

      const stats = readControlPlaneSqliteContentionStats();
      expect(stats.walModeCheckCount).toBe(1);
      expect(stats.walModeSwitchCount).toBe(0);
      expect(stats.busyErrorCount).toBe(1);
      expect(stats.maxBeginWaitMs).toBeGreaterThanOrEqual(4500);
      expect(typeof stats.lastBusyAt).toBe('string');
      expect(stats.lastBusyMessage).toContain('CONTROL_PLANE_SQLITE_BUSY');
    } finally {
      try {
        holder.exec('ROLLBACK;');
      } catch {
        // already rolled back
      }
      holder.close();
    }

    const written = writeControlPlaneRecord(home, {
      namespace: 'test',
      scope: 'global',
      key: 'after-lock',
      schemaVersion: 1,
      value: { recovered: true },
    });
    expect(written.value).toEqual({ recovered: true });
    expect(readControlPlaneRecord<{ recovered: boolean }>(home, 'test', 'global', 'after-lock')?.value).toEqual({
      recovered: true,
    });
  }, 15_000);

  test('commits atomically and rolls back ordinary errors without incrementing rollbackErrorCount', () => {
    const home = makeHome();
    expect(() =>
      withControlPlaneTransaction(home, (db) => {
        db.prepare(
          `INSERT INTO control_plane_records (namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at)
           VALUES ('tx', 's', 'rolled_back', 1, 1, '{"bad":true}', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')`,
        ).run();
        throw new Error('ORDINARY_ROLLBACK');
      }),
    ).toThrow('ORDINARY_ROLLBACK');

    expect(readControlPlaneRecord(home, 'tx', 's', 'rolled_back')).toBeUndefined();
    const stats = readControlPlaneSqliteContentionStats();
    expect(stats.rollbackErrorCount).toBe(0);
    expect(stats.busyErrorCount).toBe(0);
  });
});
