import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as router from '../../adapters/mcp/runtime-gateway/router';
import { openRawDatabase } from '../../src/runtime/control-plane/persistence/sqlite-errors';
import {
  loadSqliteRuntime,
  openSqliteRuntimeDatabase,
  preferredSqliteRuntimeModule,
  SqliteRuntimeUnavailableError,
} from '../../src/runtime/shared/sqlite-runtime';

describe('shared sqlite runtime loader convergence (#754 A18)', () => {
  test('prefers bun:sqlite under Bun and node:sqlite under Node', () => {
    expect(preferredSqliteRuntimeModule({ bun: '1.3.0' })).toBe('bun:sqlite');
    expect(preferredSqliteRuntimeModule({})).toBe('node:sqlite');
  });

  test('passes readonly option casing appropriate for bun:sqlite vs node:sqlite', () => {
    const seen: Array<{ module: string; path: string; opts?: Record<string, unknown> }> = [];
    class FakeBunDb {
      constructor(path: string, opts?: Record<string, unknown>) {
        seen.push({ module: 'bun:sqlite', path, opts });
      }
    }
    class FakeNodeDb {
      constructor(path: string, opts?: Record<string, unknown>) {
        seen.push({ module: 'node:sqlite', path, opts });
      }
    }

    openSqliteRuntimeDatabase('/tmp/a.db', {
      readonly: true,
      versions: { bun: '1.3.0' },
      requireModule: () => ({ Database: FakeBunDb }),
    });
    openSqliteRuntimeDatabase('/tmp/b.db', {
      readonly: true,
      versions: {},
      requireModule: () => ({ DatabaseSync: FakeNodeDb }),
    });

    expect(seen).toEqual([
      { module: 'bun:sqlite', path: '/tmp/a.db', opts: { readonly: true } },
      { module: 'node:sqlite', path: '/tmp/b.db', opts: { readOnly: true } },
    ]);
  });

  test('throws actionable SqliteRuntimeUnavailableError when module or constructor is missing', () => {
    expect(() =>
      loadSqliteRuntime({
        versions: {},
        requireModule: () => {
          throw new Error('Cannot find module node:sqlite');
        },
      }),
    ).toThrow(SqliteRuntimeUnavailableError);

    expect(() =>
      loadSqliteRuntime({
        versions: {},
        requireModule: () => ({}),
      }),
    ).toThrow(/did not provide a database constructor/);
  });

  test('openRawDatabase opens real sqlite database via shared loader', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-sqlite-runtime-754-'));
    try {
      const db = openRawDatabase(join(dir, 'test.sqlite'));
      try {
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
        db.prepare('INSERT INTO t (name) VALUES (?)').run('forge');
        const row = db.prepare('SELECT name FROM t WHERE id = 1').get() as { name: string };
        expect(row.name).toBe('forge');
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MCP router dead helper removal (#754 A30)', () => {
  test('does not export dead partial validateMcpToolArguments helper', () => {
    expect('validateMcpToolArguments' in router).toBe(false);
  });
});
