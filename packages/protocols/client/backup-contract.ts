export type BackupDomainId = 'extensions' | 'settings' | 'plugins' | 'workflows' | 'memory';

export type BackupMode = 'full_backup' | 'design_only';

export interface BackupDomainSummary {
  id: BackupDomainId;
  title: string;
  description: string;
  supported: boolean;
  itemCount: number;
  totalBytes: number;
  dataPath: string;
  includesSensitiveData: boolean;
  lastUpdatedAt?: string;
}

export interface BackupDomainManifestEntry {
  domain: BackupDomainId;
  title: string;
  mode: BackupMode;
  itemCount: number;
  fileCount: number;
  totalBytes: number;
  bundleRelativeDir: string;
}

export interface GlobalBackupManifest {
  schemaVersion: 1;
  backupId: string;
  mode: BackupMode;
  createdAt: string;
  domains: BackupDomainManifestEntry[];
  checksums: Record<string, string>;
}

export interface BackupDomainRestorePreview {
  domain: BackupDomainId;
  title: string;
  supported: boolean;
  itemCount: number;
  willAddCount: number;
  willOverwriteCount: number;
  summary: string;
}

export interface BackupRestorePreview {
  backupId: string;
  sourceKind: 'global_manifest' | 'legacy_extensions_bundle';
  mode: BackupMode;
  createdAt: string;
  valid: boolean;
  errors: string[];
  domains: BackupDomainRestorePreview[];
}

export interface BackupInspectSnapshot {
  controllerHome: string;
  backupsRoot: string;
  domains: BackupDomainSummary[];
  recentBackups: Array<{
    backupId: string;
    bundleDir: string;
    mode: BackupMode;
    createdAt: string;
    domains: BackupDomainId[];
  }>;
}
