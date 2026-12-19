import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type {
  ExtensionBackupEntry,
  ExtensionBackupExternalMcpServers,
} from '../../../packages/protocols/client/extensions-contract';
import {
  type ExternalMcpServerConfig,
  validateExternalMcpServerConfig,
} from '../../../packages/protocols/client/external-mcp-contract';

export const EXTERNAL_MCP_REGISTRY_FILE = 'mcp-servers.json';

function assertPathInside(baseDir: string, targetPath: string, errorCode: string, displayPath: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(baseDir, targetPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel === '' || rel === '.' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    return resolvedTarget;
  }
  throw new Error(`${errorCode}: ${displayPath}`);
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function readJsonIfExists<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

export function collectFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

export function verifyBackupEntries(entries: ExtensionBackupEntry[], payloadRoot: string): void {
  for (const entry of entries) {
    const srcFile = assertPathInside(payloadRoot, entry.relativePath, 'BACKUP_ENTRY_MISSING', entry.relativePath);
    if (!existsSync(srcFile)) {
      throw new Error(`BACKUP_ENTRY_MISSING: ${entry.relativePath}`);
    }
    if (sha256File(srcFile) !== entry.sha256) {
      throw new Error(`BACKUP_CHECKSUM_MISMATCH: ${entry.relativePath}`);
    }
  }
}

export function exportExternalMcpBackup(
  root: string,
  bundleDir: string,
): ExtensionBackupExternalMcpServers | undefined {
  const mcpSourcePath = join(root, EXTERNAL_MCP_REGISTRY_FILE);
  const mcpState = readJsonIfExists<{ schemaVersion?: unknown; servers?: unknown }>(mcpSourcePath);
  if (mcpState?.schemaVersion !== 1 || !Array.isArray(mcpState.servers) || mcpState.servers.length === 0) {
    return undefined;
  }
  const serverIds: string[] = [];
  for (const candidate of mcpState.servers) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('INVALID_EXTERNAL_MCP_BACKUP_SERVER: expected object');
    }
    const server = candidate as ExternalMcpServerConfig;
    validateExternalMcpServerConfig(server);
    serverIds.push(server.id.trim());
  }
  const destFile = join(bundleDir, 'payload', EXTERNAL_MCP_REGISTRY_FILE);
  mkdirSync(dirname(destFile), { recursive: true });
  copyFileSync(mcpSourcePath, destFile);
  return {
    relativePath: EXTERNAL_MCP_REGISTRY_FILE,
    sha256: sha256File(destFile),
    serverIds,
  };
}

export function verifyExternalMcpBackup(
  meta: ExtensionBackupExternalMcpServers | undefined,
  payloadRoot: string,
): ExternalMcpServerConfig[] {
  if (!meta) return [];
  if (typeof meta.relativePath !== 'string' || !meta.relativePath.trim()) {
    throw new Error('INVALID_EXTERNAL_MCP_BACKUP_PATH');
  }
  const srcFile = assertPathInside(payloadRoot, meta.relativePath, 'BACKUP_ENTRY_MISSING', meta.relativePath);
  if (!existsSync(srcFile)) {
    throw new Error(`BACKUP_ENTRY_MISSING: ${meta.relativePath}`);
  }
  if (sha256File(srcFile) !== meta.sha256) {
    throw new Error(`BACKUP_CHECKSUM_MISMATCH: ${meta.relativePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(srcFile, 'utf8'));
  } catch (err) {
    throw new Error(`INVALID_EXTERNAL_MCP_BACKUP_JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('INVALID_EXTERNAL_MCP_BACKUP_SCHEMA: expected object');
  }
  const state = parsed as { schemaVersion?: unknown; servers?: unknown };
  if (state.schemaVersion !== 1 || !Array.isArray(state.servers)) {
    throw new Error(`INVALID_EXTERNAL_MCP_BACKUP_SCHEMA: schemaVersion=${String(state.schemaVersion)}`);
  }
  const servers: ExternalMcpServerConfig[] = [];
  const seenIds = new Set<string>();
  for (const item of state.servers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('INVALID_EXTERNAL_MCP_BACKUP_SERVER: expected object');
    }
    const server = item as ExternalMcpServerConfig;
    validateExternalMcpServerConfig(server);
    const normalizedId = server.id.trim();
    if (seenIds.has(normalizedId)) {
      throw new Error(`DUPLICATE_EXTERNAL_MCP_SERVER_ID: ${normalizedId}`);
    }
    seenIds.add(normalizedId);
    servers.push({ ...server, id: normalizedId });
  }
  if (Array.isArray(meta.serverIds)) {
    const declaredIds = new Set(meta.serverIds);
    if (declaredIds.size !== seenIds.size || [...seenIds].some((id) => !declaredIds.has(id))) {
      throw new Error('EXTERNAL_MCP_BACKUP_SERVER_IDS_MISMATCH');
    }
  }
  return servers;
}

export function listExternalMcpServerIdsAtRoot(root: string): string[] {
  const parsed = readJsonIfExists<{ schemaVersion?: unknown; servers?: unknown }>(
    join(root, EXTERNAL_MCP_REGISTRY_FILE),
  );
  if (!parsed || !Array.isArray(parsed.servers)) return [];
  const ids: string[] = [];
  for (const item of parsed.servers) {
    if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      const trimmed = (item as { id: string }).id.trim();
      if (trimmed) ids.push(trimmed);
    }
  }
  return ids;
}

export function mergeExternalMcpServersAtRoot(root: string, servers: ExternalMcpServerConfig[]): string[] {
  if (servers.length === 0) return [];
  const targetPath = join(root, EXTERNAL_MCP_REGISTRY_FILE);
  const existing = readJsonIfExists<{ schemaVersion?: unknown; servers?: unknown }>(targetPath);
  const merged: ExternalMcpServerConfig[] = Array.isArray(existing?.servers)
    ? [...(existing.servers as ExternalMcpServerConfig[])]
    : [];
  const restoredKeys: string[] = [];
  for (const server of servers) {
    const idx = merged.findIndex((item) => item.id === server.id);
    if (idx >= 0) {
      merged[idx] = server;
    } else {
      merged.push(server);
    }
    restoredKeys.push(`mcp_server:${server.id}`);
  }
  writeJsonAtomic(targetPath, { schemaVersion: 1, servers: merged });
  return restoredKeys;
}

export function computeBackupDiffCounts(
  uniqueItems: ReadonlySet<string>,
  existingKeys: ReadonlySet<string>,
): { itemCount: number; willAddCount: number; willOverwriteCount: number } {
  let willAddCount = 0;
  let willOverwriteCount = 0;
  for (const key of uniqueItems) {
    if (existingKeys.has(key)) {
      willOverwriteCount += 1;
    } else {
      willAddCount += 1;
    }
  }
  return { itemCount: uniqueItems.size, willAddCount, willOverwriteCount };
}
