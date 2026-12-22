import { createRequire } from 'node:module';

const SQLITE_BUSY_ERRCODES = new Set([5, 6, 261, 517, 773]);
const SQLITE_BUSY_CODES = new Set([
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_BUSY_RECOVERY',
  'SQLITE_BUSY_SNAPSHOT',
  'SQLITE_BUSY_TIMEOUT',
]);

export class ControlPlaneSqliteError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ControlPlaneSqliteError';
    this.code = code;
  }
}

export function isNativeSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; errcode?: unknown; errno?: unknown };
  if (typeof candidate.code === 'string' && SQLITE_BUSY_CODES.has(candidate.code)) return true;
  if (typeof candidate.errcode === 'number' && SQLITE_BUSY_ERRCODES.has(candidate.errcode)) return true;
  if (typeof candidate.errno === 'number' && SQLITE_BUSY_ERRCODES.has(candidate.errno)) return true;
  return false;
}

export function sqliteBusyError(path: string, error: unknown): ControlPlaneSqliteError | undefined {
  if (error instanceof ControlPlaneSqliteError && error.code === 'CONTROL_PLANE_SQLITE_BUSY') return error;
  if (!isNativeSqliteBusyError(error)) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  return new ControlPlaneSqliteError('CONTROL_PLANE_SQLITE_BUSY', `CONTROL_PLANE_SQLITE_BUSY: ${path}: ${message}`);
}

const moduleRequire = createRequire(import.meta.url);

function sqliteConstructor(): new (path: string) => any {
  const runtimeModule = process.versions.bun ? 'bun:sqlite' : 'node:sqlite';
  const sqlite = moduleRequire(runtimeModule) as any;
  const Constructor = sqlite.Database ?? sqlite.DatabaseSync;
  if (!Constructor)
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_SQLITE_UNAVAILABLE',
      `CONTROL_PLANE_SQLITE_UNAVAILABLE: ${runtimeModule} did not provide a database constructor`,
    );
  return Constructor;
}

export function openRawDatabase(path: string): any {
  const Constructor = sqliteConstructor();
  try {
    return new Constructor(path);
  } catch (error) {
    const busy = sqliteBusyError(path, error);
    if (busy) throw busy;
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_SQLITE_CORRUPT',
      `CONTROL_PLANE_SQLITE_CORRUPT: ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function scalar(row: unknown): unknown {
  if (!row || typeof row !== 'object') return undefined;
  return Object.values(row as Record<string, unknown>)[0];
}

/**
 * Keep native statement lifetime inside the SQLite adapter. Bun retains a
 * Windows file handle for each unfinalized statement even after db.close(),
 * while Node's StatementSync has no explicit finalizer. The optional call
 * gives both runtimes identical Controller Home release semantics.
 */
export function withSqliteStatement<T>(database: any, sql: string, operation: (statement: any) => T): T {
  const statement = database.prepare(sql);
  try {
    return operation(statement);
  } finally {
    statement.finalize?.();
  }
}
