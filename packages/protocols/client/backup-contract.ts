export type BackupDomainId = 'extensions' | 'settings' | 'plugins' | 'workflows' | 'memory';

export type BackupMode = 'full_backup' | 'design_only';

/**
 * Distinguishes portable user-state backups (extensions, settings, plugins,
 * workflows, memory) from live runtime database disaster recovery.
 */
export type BackupScopeKind = 'portable_user_state';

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
  scopeKind?: BackupScopeKind;
  mode: BackupMode;
  createdAt: string;
  domains: BackupDomainManifestEntry[];
  checksums: Record<string, string>;
}

export interface BackupRestoreRollbackSummary {
  attempted: boolean;
  succeeded: boolean;
  rolledBackDomains: BackupDomainId[];
  failedRollbackDomains: Array<{ domain: BackupDomainId; error: string }>;
}

export interface BackupRestoreResult {
  backupId: string;
  scopeKind: BackupScopeKind;
  status: 'restored';
  preRestoreSnapshotDir: string;
  restoredDomains: Array<{ domain: BackupDomainId; restoredIds: string[] }>;
  pendingRestartIds: string[];
}

export interface BackupRestorePartialFailureDetails {
  code: 'BACKUP_RESTORE_PARTIAL_FAILURE' | 'BACKUP_RESTORE_ROLLED_BACK';
  backupId: string;
  scopeKind: BackupScopeKind;
  preRestoreSnapshotDir: string;
  failedDomain: BackupDomainId;
  failedError: string;
  restoredDomains: Array<{ domain: BackupDomainId; restoredIds: string[] }>;
  skippedDomains: BackupDomainId[];
  resumeDomains: BackupDomainId[];
  rollback: BackupRestoreRollbackSummary;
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
