import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BackupDomainSummary } from '../../../../packages/protocols/client/backup-contract';
import {
  exportExtensionBackup,
  importExtensionBackup,
  listExtensions,
  listExternalMcpServers,
  previewExtensionBackup,
  resolveExtensionsRoot,
} from '../../extensions';
import { type BackupProvider, measureDirectoryUsage } from '../provider';

function sha256OfFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export const extensionsBackupProvider: BackupProvider = {
  id: 'extensions',
  title: '组件与子系统',
  description: '已安装的展示组件、内嵌子系统蓝图及其独立 SQLite 业务数据。',
  supported: true,
  includesSensitiveData: false,

  inspect(controllerHome: string): BackupDomainSummary {
    const dataPath = resolveExtensionsRoot(controllerHome);
    const entries = listExtensions(controllerHome);
    const externalMcpServers = listExternalMcpServers(controllerHome);
    const usage = measureDirectoryUsage(dataPath);
    return {
      id: 'extensions',
      title: this.title,
      description: this.description,
      supported: true,
      itemCount: entries.length + externalMcpServers.length,
      totalBytes: usage.totalBytes,
      dataPath,
      includesSensitiveData: false,
      lastUpdatedAt: usage.latestMtimeMs > 0 ? new Date(usage.latestMtimeMs).toISOString() : undefined,
    };
  },

  exportDomain({ controllerHome, mode, domainOutputDir, bundleRelativeDir }) {
    const exported = exportExtensionBackup({
      mode,
      controllerHome,
      outputDir: domainOutputDir,
    });
    const usage = measureDirectoryUsage(domainOutputDir);
    const uniqueItems = new Set(exported.bundle.entries.map((item) => `${item.kind}:${item.id}`));
    for (const serverId of exported.bundle.externalMcpServers?.serverIds ?? []) {
      uniqueItems.add(`mcp_server:${serverId}`);
    }
    const checksums: Record<string, string> = {};
    checksums[`${bundleRelativeDir}/bundle.json`] = sha256OfFile(join(domainOutputDir, 'bundle.json'));
    for (const entry of exported.bundle.entries) {
      checksums[`${bundleRelativeDir}/payload/${entry.relativePath}`] = entry.sha256;
    }
    if (exported.bundle.externalMcpServers) {
      checksums[`${bundleRelativeDir}/payload/${exported.bundle.externalMcpServers.relativePath}`] =
        exported.bundle.externalMcpServers.sha256;
    }
    const fileCount = exported.bundle.entries.length + (exported.bundle.externalMcpServers ? 1 : 0);
    return {
      entry: {
        domain: 'extensions',
        title: this.title,
        mode,
        itemCount: uniqueItems.size,
        fileCount,
        totalBytes: usage.totalBytes,
        bundleRelativeDir,
      },
      checksums,
    };
  },

  previewRestore({ controllerHome, domainBundleDir }) {
    const preview = previewExtensionBackup({ bundleDir: domainBundleDir, controllerHome });
    const summaryParts: string[] = [];
    if (preview.willAddCount > 0) summaryParts.push(`新增 ${preview.willAddCount} 项`);
    if (preview.willOverwriteCount > 0) summaryParts.push(`覆盖 ${preview.willOverwriteCount} 项`);
    return {
      domain: 'extensions',
      title: this.title,
      supported: true,
      itemCount: preview.itemCount,
      willAddCount: preview.willAddCount,
      willOverwriteCount: preview.willOverwriteCount,
      summary: summaryParts.length > 0 ? summaryParts.join('，') : '无变更条目',
      valid: preview.valid,
      errors: preview.errors,
    };
  },

  restoreDomain({ controllerHome, domainBundleDir }) {
    const restored = importExtensionBackup({ bundleDir: domainBundleDir, controllerHome });
    return {
      domain: 'extensions',
      restoredIds: restored.restoredIds,
      pendingRestartIds: restored.pendingRestartIds,
    };
  },
};
