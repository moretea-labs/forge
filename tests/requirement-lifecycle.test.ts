import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  archiveRequirement,
  createRequirement,
  deleteRequirement,
  pruneCompletedRequirements,
  pruneHistoricalRuntimeRecords,
  readRequirement,
  unarchiveRequirement,
  updateRequirement,
} from '../src/runtime/control-plane/persistence/requirement-store';
import { writeControlPlaneRecord } from '../src/runtime/control-plane/persistence/sqlite-store';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-req-lifecycle-'));
  tempDirs.push(dir);
  return dir;
}

function markCancelled(opts: { controllerHome: string; now: () => Date }, requirementId: string) {
  updateRequirement(opts, {
    requirementId,
    action: 'cancel',
    mutate: (r) => ({ ...r, state: 'cancelled' }),
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('requirement lifecycle (archive, unarchive, delete, prune)', () => {
  test('archives, unarchives, and deletes a terminal requirement while rejecting active ones', () => {
    const home = makeTempHome();
    const opts = { controllerHome: home, now: () => new Date('2026-10-01T00:00:00.000Z') };

    createRequirement(opts, {
      requirementId: 'REQ-TEST-1',
      title: 'Test requirement',
      outcomeStatement: 'Outcome',
      acceptanceCriteria: ['AC1'],
    });

    expect(() => archiveRequirement(opts, 'REQ-TEST-1')).toThrow('REQUIREMENT_ARCHIVE_REQUIRES_TERMINAL_STATE');
    expect(() => deleteRequirement(opts, 'REQ-TEST-1')).toThrow('REQUIREMENT_DELETE_REQUIRES_TERMINAL_STATE');

    markCancelled(opts, 'REQ-TEST-1');

    const archived = archiveRequirement(opts, 'REQ-TEST-1', 'Done for Q3');
    expect(archived.archivedAt).toBe('2026-10-01T00:00:00.000Z');
    expect(archived.archivedReason).toBe('Done for Q3');

    const unarchived = unarchiveRequirement(opts, 'REQ-TEST-1');
    expect(unarchived.archivedAt).toBeUndefined();

    const deleted = deleteRequirement(opts, 'REQ-TEST-1');
    expect(deleted.deleted).toBe(true);
    expect(readRequirement(opts, 'REQ-TEST-1')).toBeUndefined();
  });

  test('prunes terminal requirements older than N days and prunes historical runtime records', () => {
    const home = makeTempHome();
    const oldOpts = { controllerHome: home, now: () => new Date('2026-08-01T00:00:00.000Z') };
    const recentOpts = { controllerHome: home, now: () => new Date('2026-12-15T00:00:00.000Z') };
    const nowOpts = { controllerHome: home, now: () => new Date('2026-12-16T00:00:00.000Z') };

    createRequirement(oldOpts, {
      requirementId: 'REQ-OLD-DONE',
      title: 'Old done',
      outcomeStatement: 'Old',
      acceptanceCriteria: ['AC'],
    });
    markCancelled(oldOpts, 'REQ-OLD-DONE');

    createRequirement(recentOpts, {
      requirementId: 'REQ-RECENT-DONE',
      title: 'Recent done',
      outcomeStatement: 'Recent',
      acceptanceCriteria: ['AC'],
    });
    markCancelled(recentOpts, 'REQ-RECENT-DONE');

    const preview = pruneCompletedRequirements(nowOpts, { olderThanDays: 30, mode: 'archive', dryRun: true });
    expect(preview.matchedCount).toBe(1);
    expect(preview.requirementIds).toEqual(['REQ-OLD-DONE']);

    const archivedRes = pruneCompletedRequirements(nowOpts, { olderThanDays: 30, mode: 'archive' });
    expect(archivedRes.affectedCount).toBe(1);
    expect(readRequirement(nowOpts, 'REQ-OLD-DONE')?.value.archivedAt).toBeDefined();
    expect(readRequirement(nowOpts, 'REQ-RECENT-DONE')?.value.archivedAt).toBeUndefined();

    const deletedRes = pruneCompletedRequirements(nowOpts, { olderThanDays: 30, mode: 'delete' });
    expect(deletedRes.affectedCount).toBe(1);
    expect(readRequirement(nowOpts, 'REQ-OLD-DONE')).toBeUndefined();
    expect(readRequirement(nowOpts, 'REQ-RECENT-DONE')).toBeDefined();

    writeControlPlaneRecord(home, {
      namespace: 'process_handle_index',
      scope: 'controller',
      key: 'proc-1',
      schemaVersion: 1,
      value: { id: 'proc-1' },
      action: 'create',
    });
    const rtPreview = pruneHistoricalRuntimeRecords(home, {
      olderThanDays: 1,
      dryRun: true,
      now: () => new Date(Date.now() + 5 * 86_400_000),
    });
    expect(rtPreview.matchedRows).toBe(1);

    const rtApply = pruneHistoricalRuntimeRecords(home, {
      olderThanDays: 1,
      vacuum: true,
      now: () => new Date(Date.now() + 5 * 86_400_000),
    });
    expect(rtApply.deletedRows).toBe(1);
  });
});
