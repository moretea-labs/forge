import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { BackupDomainSummary } from '../../../../packages/protocols/client/backup-contract';
import { type BackupProvider, measureDirectoryUsage } from '../provider';

interface SettingsFileEntry {
  relativePath: string;
  sha256: string;
}

interface SettingsBackupBundle {
  schemaVersion: 1;
  files: SettingsFileEntry[];
}

const SENSITIVE_FILENAME_RE = /(secret|token|credential|apikey|api_key|password|auth|cookie|private|keychain)/i;
const SENSITIVE_FIELD_RE = /(secret|token|apikey|api_key|password|authorization|cookie|privatekey)/i;

function resolveSettingsRoot(controllerHome: string): string {
  return join(resolve(controllerHome), 'config');
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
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

function sanitizeSettingValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeSettingValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_FIELD_RE.test(k)) continue;
      out[k] = sanitizeSettingValue(v);
    }
    return out;
  }
  return value;
}

function collectSafeConfigJsonFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (SENSITIVE_FILENAME_RE.test(entry.name)) continue;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSafeConfigJsonFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      results.push(full);
    }
  }
  return results;
}

function loadSettingsBundle(domainBundleDir: string): SettingsBackupBundle {
  const bundlePath = join(domainBundleDir, 'settings-bundle.json');
  if (!existsSync(bundlePath)) {
    throw new Error('SETTINGS_BACKUP_BUNDLE_MISSING');
  }
  const parsed = JSON.parse(readFileSync(bundlePath, 'utf8')) as SettingsBackupBundle;
  if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.files)) {
    throw new Error('INVALID_SETTINGS_BACKUP_BUNDLE');
  }
  return parsed;
}

function verifySettingsFiles(domainBundleDir: string, files: SettingsFileEntry[]): string[] {
  const errors: string[] = [];
  const filesRoot = join(domainBundleDir, 'files');
  for (const item of files) {
    if (SENSITIVE_FILENAME_RE.test(item.relativePath)) {
      errors.push(`SETTINGS_SENSITIVE_FILE_REJECTED: ${item.relativePath}`);
      continue;
    }
    try {
      const src = assertPathInside(filesRoot, item.relativePath, 'SETTINGS_BACKUP_PATH_INVALID');
      if (!existsSync(src)) {
        errors.push(`SETTINGS_BACKUP_FILE_MISSING: ${item.relativePath}`);
        continue;
      }
      if (sha256File(src) !== item.sha256) {
        errors.push(`SETTINGS_BACKUP_CHECKSUM_MISMATCH: ${item.relativePath}`);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return errors;
}

export const settingsBackupProvider: BackupProvider = {
  id: 'settings',
  title: '全局设置与模型路由',
  description: 'Controller 非敏感配置与偏好设置（自动过滤凭据、Token 与私钥字段）。',
  supported: true,
  includesSensitiveData: false,

  inspect(controllerHome: string): BackupDomainSummary {
    const dataPath = resolveSettingsRoot(controllerHome);
    const safeFiles = collectSafeConfigJsonFiles(dataPath);
    const usage = measureDirectoryUsage(dataPath);
    return {
      id: 'settings',
      title: this.title,
      description: this.description,
      supported: true,
      itemCount: safeFiles.length,
      totalBytes: usage.totalBytes,
      dataPath,
      includesSensitiveData: false,
      lastUpdatedAt: usage.latestMtimeMs > 0 ? new Date(usage.latestMtimeMs).toISOString() : undefined,
    };
  },

  exportDomain({ controllerHome, mode, domainOutputDir, bundleRelativeDir }) {
    const configRoot = resolveSettingsRoot(controllerHome);
    const safeFiles = collectSafeConfigJsonFiles(configRoot);
    const exportedFiles: SettingsFileEntry[] = [];
    const checksums: Record<string, string> = {};

    for (const srcFile of safeFiles) {
      const rel = relative(configRoot, srcFile).replaceAll('\\', '/');
      const rawJson = JSON.parse(readFileSync(srcFile, 'utf8')) as unknown;
      const sanitized = sanitizeSettingValue(rawJson);
      const serialized = `${JSON.stringify(sanitized, null, 2)}\n`;
      const destFile = assertPathInside(join(domainOutputDir, 'files'), rel, 'SETTINGS_EXPORT_PATH_INVALID');
      mkdirSync(dirname(destFile), { recursive: true });
      writeFileSync(destFile, serialized, 'utf8');
      const sha = sha256Text(serialized);
      exportedFiles.push({ relativePath: rel, sha256: sha });
      checksums[`${bundleRelativeDir}/files/${rel}`] = sha;
    }

    const bundle: SettingsBackupBundle = {
      schemaVersion: 1,
      files: exportedFiles,
    };
    const bundlePath = join(domainOutputDir, 'settings-bundle.json');
    writeJsonAtomic(bundlePath, bundle);
    checksums[`${bundleRelativeDir}/settings-bundle.json`] = sha256File(bundlePath);

    const usage = measureDirectoryUsage(domainOutputDir);
    return {
      entry: {
        domain: 'settings',
        title: this.title,
        mode,
        itemCount: exportedFiles.length,
        fileCount: exportedFiles.length + 1,
        totalBytes: usage.totalBytes,
        bundleRelativeDir,
      },
      checksums,
    };
  },

  previewRestore({ controllerHome, domainBundleDir }) {
    const bundle = loadSettingsBundle(domainBundleDir);
    const errors = verifySettingsFiles(domainBundleDir, bundle.files);
    const configRoot = resolveSettingsRoot(controllerHome);
    let willAddCount = 0;
    let willOverwriteCount = 0;
    for (const item of bundle.files) {
      try {
        const dest = assertPathInside(configRoot, item.relativePath, 'SETTINGS_RESTORE_PATH_INVALID');
        if (existsSync(dest)) willOverwriteCount += 1;
        else willAddCount += 1;
      } catch {
        // already captured by verifySettingsFiles
      }
    }
    const parts: string[] = [];
    if (willAddCount > 0) parts.push(`新增 ${willAddCount} 项`);
    if (willOverwriteCount > 0) parts.push(`覆盖 ${willOverwriteCount} 项`);
    return {
      domain: 'settings',
      title: this.title,
      supported: true,
      itemCount: bundle.files.length,
      willAddCount,
      willOverwriteCount,
      summary: parts.length > 0 ? parts.join('，') : '无变更条目',
      valid: errors.length === 0,
      errors,
    };
  },

  restoreDomain({ controllerHome, domainBundleDir }) {
    const bundle = loadSettingsBundle(domainBundleDir);
    const errors = verifySettingsFiles(domainBundleDir, bundle.files);
    if (errors.length > 0) {
      throw new Error(`SETTINGS_BACKUP_INVALID: ${errors.join('; ')}`);
    }
    const configRoot = resolveSettingsRoot(controllerHome);
    const filesRoot = join(domainBundleDir, 'files');
    const restoredIds: string[] = [];
    for (const item of bundle.files) {
      const src = assertPathInside(filesRoot, item.relativePath, 'SETTINGS_BACKUP_PATH_INVALID');
      const dest = assertPathInside(configRoot, item.relativePath, 'SETTINGS_RESTORE_PATH_INVALID');
      const sanitized = sanitizeSettingValue(JSON.parse(readFileSync(src, 'utf8')) as unknown);
      writeJsonAtomic(dest, sanitized);
      restoredIds.push(`settings:${item.relativePath}`);
    }
    return {
      domain: 'settings',
      restoredIds,
      pendingRestartIds: [],
    };
  },
};
