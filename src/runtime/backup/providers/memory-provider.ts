import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { MemoryEdge, MemoryUnit } from '../../../../packages/kernel/cognition/api/index';
import { validateMemoryEdge, validateMemoryUnit } from '../../../../packages/kernel/cognition/api/index';
import type { BackupDomainSummary } from '../../../../packages/protocols/client/backup-contract';
import {
  type CognitionBackupSnapshot,
  type CognitiveUsageObservation,
  cognitionCasRoot,
  exportCognitionBackupSnapshot,
  putCognitivePayload,
  readCognitivePayload,
  restoreCognitionBackupSnapshot,
} from '../../control-plane/persistence/cognition-store';
import { controlPlaneDatabasePath } from '../../control-plane/persistence/sqlite-store';
import { type BackupProvider, measureDirectoryUsage } from '../provider';

interface MemoryPayloadBundleEntry {
  digest: string;
  mediaType: string;
  bytes: number;
  relativePath: string;
}

interface MemoryBackupBundle {
  schemaVersion: 1;
  memories: MemoryUnit[];
  edges: MemoryEdge[];
  usageObservations: CognitiveUsageObservation[];
  payloads: MemoryPayloadBundleEntry[];
}

function sha256Buffer(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function sha256File(filePath: string): string {
  return sha256Buffer(readFileSync(filePath));
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function assertPathInside(baseDir: string, relPath: string, errorCode: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, relPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || rel.includes('/../')) {
    throw new Error(`${errorCode}: ${relPath}`);
  }
  return resolvedTarget;
}

function memoryKey(memory: Pick<MemoryUnit, 'scope' | 'id'>): string {
  return `${memory.scope.kind}:${memory.scope.id}:${memory.id}`;
}

function readExistingCognitionSnapshot(controllerHome: string): CognitionBackupSnapshot {
  if (!existsSync(controlPlaneDatabasePath(controllerHome))) {
    return { schemaVersion: 1, memories: [], edges: [], usageObservations: [] };
  }
  return exportCognitionBackupSnapshot(controllerHome);
}

function loadMemoryBundle(domainBundleDir: string): MemoryBackupBundle {
  const bundlePath = join(domainBundleDir, 'memory-bundle.json');
  if (!existsSync(bundlePath)) {
    throw new Error('MEMORY_BACKUP_BUNDLE_MISSING');
  }
  const parsed = JSON.parse(readFileSync(bundlePath, 'utf8')) as MemoryBackupBundle;
  if (
    parsed?.schemaVersion !== 1 ||
    !Array.isArray(parsed.memories) ||
    !Array.isArray(parsed.edges) ||
    !Array.isArray(parsed.usageObservations)
  ) {
    throw new Error('INVALID_MEMORY_BACKUP_BUNDLE');
  }
  return parsed;
}

function validateMemoryBundleContent(domainBundleDir: string, bundle: MemoryBackupBundle): string[] {
  const errors: string[] = [];
  for (const memory of bundle.memories) {
    try {
      validateMemoryUnit(memory);
    } catch (err) {
      errors.push(`MEMORY_UNIT_INVALID: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const edge of bundle.edges) {
    try {
      validateMemoryEdge(edge);
    } catch (err) {
      errors.push(`MEMORY_EDGE_INVALID: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const payloadsRoot = join(domainBundleDir, 'payloads');
  for (const payload of bundle.payloads ?? []) {
    try {
      const filePath = assertPathInside(payloadsRoot, payload.relativePath, 'MEMORY_PAYLOAD_PATH_INVALID');
      if (!existsSync(filePath)) {
        errors.push(`MEMORY_PAYLOAD_MISSING: ${payload.digest}`);
        continue;
      }
      const data = readFileSync(filePath);
      if (data.byteLength !== payload.bytes || sha256Buffer(data) !== payload.digest) {
        errors.push(`MEMORY_PAYLOAD_CHECKSUM_MISMATCH: ${payload.digest}`);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return errors;
}

export const memoryBackupProvider: BackupProvider = {
  id: 'memory',
  title: '记忆与知识沉淀',
  description: '持久化记忆条目、知识关联边、使用反馈记录与关联内容载荷（不含可重建派生索引与短期缓存）。',
  supported: true,
  includesSensitiveData: true,

  inspect(controllerHome: string): BackupDomainSummary {
    const snapshot = readExistingCognitionSnapshot(controllerHome);
    const casUsage = measureDirectoryUsage(cognitionCasRoot(controllerHome));
    const estimatedJsonBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
    let latestUpdatedAt: string | undefined;
    for (const memory of snapshot.memories) {
      if (!latestUpdatedAt || memory.provenance.recordedAt > latestUpdatedAt) {
        latestUpdatedAt = memory.provenance.recordedAt;
      }
    }
    return {
      id: 'memory',
      title: this.title,
      description: this.description,
      supported: true,
      itemCount: snapshot.memories.length,
      totalBytes: casUsage.totalBytes + (snapshot.memories.length > 0 ? estimatedJsonBytes : 0),
      dataPath: controlPlaneDatabasePath(controllerHome),
      includesSensitiveData: true,
      lastUpdatedAt:
        latestUpdatedAt ?? (casUsage.latestMtimeMs > 0 ? new Date(casUsage.latestMtimeMs).toISOString() : undefined),
    };
  },

  exportDomain({ controllerHome, mode, domainOutputDir, bundleRelativeDir }) {
    const snapshot = readExistingCognitionSnapshot(controllerHome);
    const payloads: MemoryPayloadBundleEntry[] = [];
    const checksums: Record<string, string> = {};
    const seenDigests = new Set<string>();
    const payloadsDir = join(domainOutputDir, 'payloads');

    for (const memory of snapshot.memories) {
      const ref = memory.payloadRef;
      if (!ref || seenDigests.has(ref.digest)) continue;
      seenDigests.add(ref.digest);
      const data = readCognitivePayload(controllerHome, ref);
      mkdirSync(payloadsDir, { recursive: true });
      const relPath = ref.digest;
      const destFile = assertPathInside(payloadsDir, relPath, 'MEMORY_PAYLOAD_EXPORT_PATH_INVALID');
      writeFileSync(destFile, data);
      const sha = sha256Buffer(data);
      payloads.push({
        digest: ref.digest,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        relativePath: relPath,
      });
      checksums[`${bundleRelativeDir}/payloads/${relPath}`] = sha;
    }

    const bundle: MemoryBackupBundle = {
      schemaVersion: 1,
      memories: snapshot.memories,
      edges: snapshot.edges,
      usageObservations: snapshot.usageObservations,
      payloads,
    };
    const bundlePath = join(domainOutputDir, 'memory-bundle.json');
    writeJsonAtomic(bundlePath, bundle);
    checksums[`${bundleRelativeDir}/memory-bundle.json`] = sha256File(bundlePath);

    const usage = measureDirectoryUsage(domainOutputDir);
    return {
      entry: {
        domain: 'memory',
        title: this.title,
        mode,
        itemCount: snapshot.memories.length,
        fileCount: payloads.length + 1,
        totalBytes: usage.totalBytes,
        bundleRelativeDir,
      },
      checksums,
    };
  },

  previewRestore({ controllerHome, domainBundleDir }) {
    const bundle = loadMemoryBundle(domainBundleDir);
    const errors = validateMemoryBundleContent(domainBundleDir, bundle);
    const existing = readExistingCognitionSnapshot(controllerHome);
    const existingKeys = new Set(existing.memories.map(memoryKey));

    let willAddCount = 0;
    let willOverwriteCount = 0;
    for (const memory of bundle.memories) {
      if (existingKeys.has(memoryKey(memory))) willOverwriteCount += 1;
      else willAddCount += 1;
    }

    const parts: string[] = [];
    if (willAddCount > 0) parts.push(`新增 ${willAddCount} 条记忆`);
    if (willOverwriteCount > 0) parts.push(`覆盖 ${willOverwriteCount} 条记忆`);
    if (bundle.edges.length > 0) parts.push(`${bundle.edges.length} 条关联边`);
    if (parts.length === 0) parts.push('无记忆变更');

    return {
      domain: 'memory',
      title: this.title,
      supported: true,
      itemCount: bundle.memories.length,
      willAddCount,
      willOverwriteCount,
      summary: `${parts.join('、')}（恢复后自动重建派生索引）`,
      valid: errors.length === 0,
      errors,
    };
  },

  restoreDomain({ controllerHome, domainBundleDir }) {
    const bundle = loadMemoryBundle(domainBundleDir);
    const errors = validateMemoryBundleContent(domainBundleDir, bundle);
    if (errors.length > 0) {
      throw new Error(errors.join('; '));
    }

    const payloadsRoot = join(domainBundleDir, 'payloads');
    for (const payload of bundle.payloads ?? []) {
      const srcFile = assertPathInside(payloadsRoot, payload.relativePath, 'MEMORY_PAYLOAD_PATH_INVALID');
      const data = readFileSync(srcFile);
      putCognitivePayload(controllerHome, data, payload.mediaType);
    }

    restoreCognitionBackupSnapshot(controllerHome, {
      schemaVersion: 1,
      memories: bundle.memories,
      edges: bundle.edges,
      usageObservations: bundle.usageObservations,
    });
    return {
      domain: 'memory',
      restoredIds: bundle.memories.map((m) => m.id),
      pendingRestartIds: [],
    };
  },
};
