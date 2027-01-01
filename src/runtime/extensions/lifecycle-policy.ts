import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SubsystemManifest } from '../../../packages/protocols/client/extensions-contract';

interface RevokedCapabilitiesLedger {
  schemaVersion: 1;
  revokedCapabilities: string[];
  updatedAt: string;
}

const REVOKED_LEDGER_FILENAME = 'revoked-capabilities.json';
const SUBSYSTEM_RUNTIME_ARTIFACTS = ['manifest.json', 'ui', 'versions', 'staging', 'snapshots'] as const;
const FORBIDDEN_SUBSYSTEM_SQL_PATTERN = /\b(ATTACH|DETACH|PRAGMA|VACUUM|LOAD_EXTENSION)\b/i;

export function assertSafeSubsystemSql(sql: string, context: string, singleStatement = false): void {
  const trimmed = sql.trim();
  if (!trimmed) {
    throw new Error(`SUBSYSTEM_FORBIDDEN_SQL: empty SQL in ${context}`);
  }
  if (FORBIDDEN_SUBSYSTEM_SQL_PATTERN.test(trimmed)) {
    throw new Error(`SUBSYSTEM_FORBIDDEN_SQL: forbidden directive in ${context}`);
  }
  if (singleStatement) {
    const withoutTrailingSemicolon = trimmed.replace(/;+\s*$/, '');
    if (withoutTrailingSemicolon.includes(';')) {
      throw new Error(`SUBSYSTEM_FORBIDDEN_SQL: multi-statement SQL not allowed in ${context}`);
    }
  }
}

export function assertSafeCapabilities(allowedCapabilities: readonly string[]): void {
  for (const cap of allowedCapabilities) {
    const trimmed = cap.trim();
    if (!trimmed || trimmed === '*' || trimmed === '**' || trimmed.startsWith('*')) {
      throw new Error(`SUBSYSTEM_WILDCARD_CAPABILITY_FORBIDDEN: ${cap}`);
    }
  }
}

function writeJsonFileAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function loadRevokedSubsystemCapabilities(subsystemRoot: string): Set<string> {
  const filePath = join(subsystemRoot, REVOKED_LEDGER_FILENAME);
  if (!existsSync(filePath)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<RevokedCapabilitiesLedger>;
    if (!Array.isArray(parsed.revokedCapabilities)) return new Set();
    return new Set(
      parsed.revokedCapabilities.filter((cap): cap is string => typeof cap === 'string' && cap.trim().length > 0),
    );
  } catch {
    return new Set();
  }
}

export function recordRevokedSubsystemCapabilities(
  subsystemRoot: string,
  capabilitiesToRevoke: readonly string[],
): Set<string> {
  const persisted = loadRevokedSubsystemCapabilities(subsystemRoot);
  for (const cap of capabilitiesToRevoke) {
    const trimmed = cap.trim();
    if (trimmed) persisted.add(trimmed);
  }
  const ledger: RevokedCapabilitiesLedger = {
    schemaVersion: 1,
    revokedCapabilities: [...persisted].sort(),
    updatedAt: new Date().toISOString(),
  };
  writeJsonFileAtomic(join(subsystemRoot, REVOKED_LEDGER_FILENAME), ledger);
  return persisted;
}

export function applyRevokedCapabilitiesFilter(
  subsystemRoot: string,
  manifest: SubsystemManifest,
): SubsystemManifest {
  const revoked = loadRevokedSubsystemCapabilities(subsystemRoot);
  if (revoked.size === 0) return manifest;
  const filtered = manifest.permissions.allowedCapabilities.filter((cap) => !revoked.has(cap));
  if (filtered.length === manifest.permissions.allowedCapabilities.length) return manifest;
  return {
    ...manifest,
    permissions: {
      ...manifest.permissions,
      allowedCapabilities: filtered,
    },
  };
}

export function removeSubsystemRuntimeArtifacts(subsystemRoot: string): { dataPath?: string } {
  for (const artifact of SUBSYSTEM_RUNTIME_ARTIFACTS) {
    rmSync(join(subsystemRoot, artifact), { recursive: true, force: true });
  }
  const dbPath = join(subsystemRoot, 'data.sqlite');
  return existsSync(dbPath) ? { dataPath: dbPath } : {};
}
