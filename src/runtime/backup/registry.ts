import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type {
  BackupDomainId,
  BackupDomainManifestEntry,
  BackupDomainRestorePreview,
  BackupInspectSnapshot,
  BackupMode,
  BackupRestorePreview,
  GlobalBackupManifest,
} from '../../../packages/protocols/client/backup-contract';
import type { BackupProvider } from './provider';
import { extensionsBackupProvider } from './providers/extensions-provider';
import { memoryBackupProvider } from './providers/memory-provider';
import { pluginsBackupProvider } from './providers/plugins-provider';
import { settingsBackupProvider } from './providers/settings-provider';
import { workflowsBackupProvider } from './providers/workflows-provider';

const DEFAULT_PROVIDERS: BackupProvider[] = [
  extensionsBackupProvider,
  memoryBackupProvider,
  workflowsBackupProvider,
  settingsBackupProvider,
  pluginsBackupProvider,
];

export function listBackupProviders(): BackupProvider[] {
  return [...DEFAULT_PROVIDERS];
}

export function getBackupProvider(id: BackupDomainId): BackupProvider | undefined {
  return DEFAULT_PROVIDERS.find((provider) => provider.id === id);
}

export function resolveBackupsRoot(controllerHome: string): string {
  return join(resolve(controllerHome), 'backups');
}

function readJsonIfExists<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function assertInside(baseDir: string, relPath: string, errorCode: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, relPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith('..') || rel.includes('/../')) {
    throw new Error(`${errorCode}: ${relPath}`);
  }
  return resolvedTarget;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function collectRecentBackups(backupsRoot: string): BackupInspectSnapshot['recentBackups'] {
  if (!existsSync(backupsRoot)) return [];
  const results: BackupInspectSnapshot['recentBackups'] = [];
  for (const dirent of readdirSync(backupsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const bundleDir = join(backupsRoot, dirent.name);
    const manifest = readJsonIfExists<GlobalBackupManifest>(join(bundleDir, 'manifest.json'));
    if (manifest?.schemaVersion !== 1) continue;
    results.push({
      backupId: manifest.backupId,
      bundleDir,
      mode: manifest.mode,
      createdAt: manifest.createdAt,
      domains: manifest.domains.map((d) => d.domain),
    });
  }
  return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
}

export function inspectBackupDomains(controllerHome: string): BackupInspectSnapshot {
  const backupsRoot = resolveBackupsRoot(controllerHome);
  return {
    controllerHome: resolve(controllerHome),
    backupsRoot,
    domains: DEFAULT_PROVIDERS.map((provider) => provider.inspect(controllerHome)),
    recentBackups: collectRecentBackups(backupsRoot),
  };
}

export function exportGlobalBackup(options: {
  controllerHome: string;
  mode: BackupMode;
  domains?: BackupDomainId[];
  outputDir?: string;
  idPrefix?: string;
}): { bundleDir: string; manifest: GlobalBackupManifest } {
  const requested =
    options.domains && options.domains.length > 0
      ? options.domains
      : DEFAULT_PROVIDERS.filter((p) => p.supported).map((p) => p.id);

  const selectedProviders = requested
    .map((id) => getBackupProvider(id))
    .filter((provider): provider is BackupProvider => Boolean(provider?.supported && provider.exportDomain));

  if (selectedProviders.length === 0) {
    throw new Error('NO_SUPPORTED_BACKUP_DOMAINS_SELECTED');
  }

  const backupId = `${options.idPrefix ?? 'forge-backup'}-${Date.now()}`;
  const bundleDir = options.outputDir
    ? resolve(options.outputDir)
    : join(resolveBackupsRoot(options.controllerHome), backupId);
  mkdirSync(bundleDir, { recursive: true });

  const domainEntries: BackupDomainManifestEntry[] = [];
  const checksums: Record<string, string> = {};

  for (const provider of selectedProviders) {
    const bundleRelativeDir = `domains/${provider.id}`;
    const domainOutputDir = join(bundleDir, bundleRelativeDir);
    mkdirSync(domainOutputDir, { recursive: true });
    const exported = provider.exportDomain?.({
      controllerHome: options.controllerHome,
      mode: options.mode,
      domainOutputDir,
      bundleRelativeDir,
    });
    if (!exported) continue;
    domainEntries.push(exported.entry);
    Object.assign(checksums, exported.checksums);
  }

  const manifest: GlobalBackupManifest = {
    schemaVersion: 1,
    backupId,
    mode: options.mode,
    createdAt: new Date().toISOString(),
    domains: domainEntries,
    checksums,
  };
  writeJsonAtomic(join(bundleDir, 'manifest.json'), manifest);
  return { bundleDir, manifest };
}

function verifyManifestChecksums(bundleDir: string, checksums: Record<string, string>): string[] {
  const errors: string[] = [];
  for (const [relPath, expectedSha] of Object.entries(checksums)) {
    try {
      const fullPath = assertInside(bundleDir, relPath, 'BACKUP_PATH_OUTSIDE_BUNDLE');
      if (!existsSync(fullPath)) {
        errors.push(`BACKUP_FILE_MISSING: ${relPath}`);
        continue;
      }
      if (sha256File(fullPath) !== expectedSha) {
        errors.push(`BACKUP_CHECKSUM_MISMATCH: ${relPath}`);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return errors;
}

function previewSingleManifestDomain(
  controllerHome: string,
  resolvedBundle: string,
  domainEntry: BackupDomainManifestEntry,
  errors: string[],
): BackupDomainRestorePreview {
  const provider = getBackupProvider(domainEntry.domain);
  if (!provider?.supported || !provider.previewRestore) {
    return {
      domain: domainEntry.domain,
      title: domainEntry.title,
      supported: false,
      itemCount: domainEntry.itemCount,
      willAddCount: 0,
      willOverwriteCount: 0,
      summary: '当前版本暂不支持自动恢复此数据域',
    };
  }
  const domainBundleDir = assertInside(resolvedBundle, domainEntry.bundleRelativeDir, 'INVALID_DOMAIN_BUNDLE_PATH');
  try {
    const preview = provider.previewRestore({ controllerHome, domainBundleDir });
    if (!preview.valid) {
      errors.push(...preview.errors);
    }
    return {
      domain: preview.domain,
      title: preview.title,
      supported: preview.supported,
      itemCount: preview.itemCount,
      willAddCount: preview.willAddCount,
      willOverwriteCount: preview.willOverwriteCount,
      summary: preview.summary,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(msg);
    return {
      domain: domainEntry.domain,
      title: domainEntry.title,
      supported: true,
      itemCount: domainEntry.itemCount,
      willAddCount: 0,
      willOverwriteCount: 0,
      summary: `预检失败：${msg}`,
    };
  }
}

export function previewGlobalBackupRestore(options: {
  controllerHome: string;
  bundleDir: string;
}): BackupRestorePreview {
  const resolvedBundle = resolve(options.bundleDir);
  const manifest = readJsonIfExists<GlobalBackupManifest>(join(resolvedBundle, 'manifest.json'));

  if (manifest?.schemaVersion === 1) {
    const errors = verifyManifestChecksums(resolvedBundle, manifest.checksums ?? {});
    const domains = manifest.domains.map((domainEntry) =>
      previewSingleManifestDomain(options.controllerHome, resolvedBundle, domainEntry, errors),
    );

    return {
      backupId: manifest.backupId,
      sourceKind: 'global_manifest',
      mode: manifest.mode,
      createdAt: manifest.createdAt,
      valid: errors.length === 0,
      errors,
      domains,
    };
  }

  // Backward compatibility: legacy single-extension bundle.json
  const legacyPreview = extensionsBackupProvider.previewRestore?.({
    controllerHome: options.controllerHome,
    domainBundleDir: resolvedBundle,
  });
  const legacyRaw = readJsonIfExists<{ bundleId?: string; mode?: BackupMode; createdAt?: string }>(
    join(resolvedBundle, 'bundle.json'),
  );
  if (!legacyPreview || !legacyRaw) {
    throw new Error('INVALID_BACKUP_BUNDLE_MANIFEST');
  }
  return {
    backupId: legacyRaw.bundleId ?? 'legacy-extensions-backup',
    sourceKind: 'legacy_extensions_bundle',
    mode: legacyRaw.mode === 'design_only' ? 'design_only' : 'full_backup',
    createdAt: legacyRaw.createdAt ?? new Date().toISOString(),
    valid: legacyPreview.valid,
    errors: legacyPreview.errors,
    domains: [
      {
        domain: legacyPreview.domain,
        title: legacyPreview.title,
        supported: legacyPreview.supported,
        itemCount: legacyPreview.itemCount,
        willAddCount: legacyPreview.willAddCount,
        willOverwriteCount: legacyPreview.willOverwriteCount,
        summary: legacyPreview.summary,
      },
    ],
  };
}

function restoreManifestDomains(
  controllerHome: string,
  resolvedBundle: string,
  allowedSet: Set<BackupDomainId> | null,
): { restoredDomains: Array<{ domain: BackupDomainId; restoredIds: string[] }>; pendingRestartIds: string[] } {
  const manifest = readJsonIfExists<GlobalBackupManifest>(join(resolvedBundle, 'manifest.json'));
  if (!manifest) throw new Error('INVALID_BACKUP_BUNDLE_MANIFEST');
  const restoredDomains: Array<{ domain: BackupDomainId; restoredIds: string[] }> = [];
  const pendingRestartIds = new Set<string>();
  for (const domainEntry of manifest.domains) {
    if (allowedSet && !allowedSet.has(domainEntry.domain)) continue;
    const provider = getBackupProvider(domainEntry.domain);
    if (!provider?.supported || !provider.restoreDomain) continue;
    const domainBundleDir = assertInside(resolvedBundle, domainEntry.bundleRelativeDir, 'INVALID_DOMAIN_BUNDLE_PATH');
    const restored = provider.restoreDomain({ controllerHome, domainBundleDir });
    restoredDomains.push({ domain: domainEntry.domain, restoredIds: restored.restoredIds });
    for (const id of restored.pendingRestartIds) pendingRestartIds.add(id);
  }
  return { restoredDomains, pendingRestartIds: [...pendingRestartIds] };
}

export function restoreGlobalBackup(options: {
  controllerHome: string;
  bundleDir: string;
  domains?: BackupDomainId[];
}): {
  backupId: string;
  preRestoreSnapshotDir: string;
  restoredDomains: Array<{ domain: BackupDomainId; restoredIds: string[] }>;
  pendingRestartIds: string[];
} {
  const resolvedBundle = resolve(options.bundleDir);
  const preview = previewGlobalBackupRestore({
    controllerHome: options.controllerHome,
    bundleDir: resolvedBundle,
  });
  if (!preview.valid) {
    throw new Error(`BACKUP_VERIFICATION_FAILED: ${preview.errors.join('; ')}`);
  }

  // Always take a pre-restore safety snapshot before mutating ControllerHome
  const snapshot = exportGlobalBackup({
    controllerHome: options.controllerHome,
    mode: 'full_backup',
    idPrefix: 'pre-restore-snapshot',
  });

  const allowedSet = options.domains && options.domains.length > 0 ? new Set(options.domains) : null;
  if (preview.sourceKind === 'legacy_extensions_bundle') {
    const restored =
      !allowedSet || allowedSet.has('extensions')
        ? extensionsBackupProvider.restoreDomain?.({
            controllerHome: options.controllerHome,
            domainBundleDir: resolvedBundle,
          })
        : undefined;
    return {
      backupId: preview.backupId,
      preRestoreSnapshotDir: snapshot.bundleDir,
      restoredDomains: restored ? [{ domain: 'extensions', restoredIds: restored.restoredIds }] : [],
      pendingRestartIds: restored?.pendingRestartIds ?? [],
    };
  }

  const outcome = restoreManifestDomains(options.controllerHome, resolvedBundle, allowedSet);
  return {
    backupId: preview.backupId,
    preRestoreSnapshotDir: snapshot.bundleDir,
    restoredDomains: outcome.restoredDomains,
    pendingRestartIds: outcome.pendingRestartIds,
  };
}
