import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BackupDomainId,
  BackupDomainManifestEntry,
  BackupDomainRestorePreview,
  BackupDomainSummary,
  BackupMode,
} from '../../../packages/protocols/client/backup-contract';

export interface BackupDomainExportResult {
  entry: BackupDomainManifestEntry;
  checksums: Record<string, string>;
}

export interface BackupDomainRestoreResult {
  domain: BackupDomainId;
  restoredIds: string[];
  pendingRestartIds: string[];
}

export interface BackupProvider {
  readonly id: BackupDomainId;
  readonly title: string;
  readonly description: string;
  readonly supported: boolean;
  readonly includesSensitiveData: boolean;
  inspect(controllerHome: string): BackupDomainSummary;
  exportDomain?(options: {
    controllerHome: string;
    mode: BackupMode;
    domainOutputDir: string;
    bundleRelativeDir: string;
  }): BackupDomainExportResult;
  previewRestore?(options: {
    controllerHome: string;
    domainBundleDir: string;
  }): BackupDomainRestorePreview & { valid: boolean; errors: string[] };
  restoreDomain?(options: { controllerHome: string; domainBundleDir: string }): BackupDomainRestoreResult;
}

function safeStatFile(filePath: string): { size: number; mtimeMs: number } | null {
  try {
    const st = statSync(filePath);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export function measureDirectoryUsage(rootDir: string): {
  fileCount: number;
  totalBytes: number;
  latestMtimeMs: number;
} {
  let fileCount = 0;
  let totalBytes = 0;
  let latestMtimeMs = 0;

  function walk(dir: string): void {
    let items: import('node:fs').Dirent[];
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (item.name === 'backups' || item.name === 'snapshots') continue;
      const full = join(dir, item.name);
      if (item.isDirectory()) {
        walk(full);
        continue;
      }
      if (!item.isFile()) continue;
      const st = safeStatFile(full);
      if (!st) continue;
      fileCount += 1;
      totalBytes += st.size;
      if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
    }
  }

  walk(rootDir);
  return { fileCount, totalBytes, latestMtimeMs };
}
