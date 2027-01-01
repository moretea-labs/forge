import { createRequire } from 'node:module';

export type SqliteRuntimeModuleName = 'bun:sqlite' | 'node:sqlite';

export interface SqliteRuntimeModule {
  Database?: new (path: string, opts?: { readonly?: boolean }) => unknown;
  DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => unknown;
}

export interface LoadedSqliteRuntime {
  moduleName: SqliteRuntimeModuleName;
  kind: 'bun' | 'node';
  Constructor: new (path: string, opts?: Record<string, unknown>) => unknown;
}

export class SqliteRuntimeUnavailableError extends Error {
  readonly code = 'SQLITE_RUNTIME_UNAVAILABLE';
  readonly runtimeModule: SqliteRuntimeModuleName;

  constructor(runtimeModule: SqliteRuntimeModuleName, message: string) {
    super(message);
    this.name = 'SqliteRuntimeUnavailableError';
    this.runtimeModule = runtimeModule;
  }
}

const defaultRequire = createRequire(import.meta.url);

export function preferredSqliteRuntimeModule(
  versions: { bun?: string } = process.versions,
): SqliteRuntimeModuleName {
  return versions.bun ? 'bun:sqlite' : 'node:sqlite';
}

/**
 * Loads the runtime-provided synchronous SQLite constructor once across Forge.
 * Avoids scattered inline `require('bun:sqlite')` / `require('node:sqlite')`
 * loaders and produces an actionable error on older Node runtimes without
 * `node:sqlite` (Node >= 22.5 or Bun is required for SQLite-backed stores).
 */
export function loadSqliteRuntime(options?: {
  requireModule?: (specifier: string) => unknown;
  versions?: { bun?: string };
}): LoadedSqliteRuntime {
  const runtimeModule = preferredSqliteRuntimeModule(options?.versions);
  const req = options?.requireModule ?? defaultRequire;
  let mod: SqliteRuntimeModule;
  try {
    mod = req(runtimeModule) as SqliteRuntimeModule;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const currentRuntime = options?.versions?.bun
      ? `Bun ${options.versions.bun}`
      : `Node.js ${process.version}`;
    throw new SqliteRuntimeUnavailableError(
      runtimeModule,
      `SQLITE_RUNTIME_UNAVAILABLE: failed to load ${runtimeModule} (${detail}). SQLite-backed features require Bun >= 1.0 or Node.js >= 22.5.0 with node:sqlite support (current: ${currentRuntime}).`,
    );
  }
  const Constructor = (mod?.Database ?? mod?.DatabaseSync) as LoadedSqliteRuntime['Constructor'] | undefined;
  if (!Constructor) {
    throw new SqliteRuntimeUnavailableError(
      runtimeModule,
      `SQLITE_RUNTIME_UNAVAILABLE: ${runtimeModule} did not provide a database constructor`,
    );
  }
  return {
    moduleName: runtimeModule,
    kind: mod.Database ? 'bun' : 'node',
    Constructor,
  };
}

export function openSqliteRuntimeDatabase<T = unknown>(
  dbPath: string,
  options?: {
    readonly?: boolean;
    requireModule?: (specifier: string) => unknown;
    versions?: { bun?: string };
  },
): T {
  const loaded = loadSqliteRuntime({
    requireModule: options?.requireModule,
    versions: options?.versions,
  });
  if (options?.readonly) {
    const openOpts = loaded.kind === 'bun' ? { readonly: true } : { readOnly: true };
    return new loaded.Constructor(dbPath, openOpts) as T;
  }
  return new loaded.Constructor(dbPath) as T;
}
