import type { BackupDomainId, BackupMode } from '../../../packages/protocols/client/backup-contract';
import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import {
  BackupRestorePartialError,
  exportGlobalBackup,
  inspectBackupDomains,
  previewGlobalBackupRestore,
  restoreGlobalBackup,
} from '../../../src/runtime/backup';
import { result } from './result-adapter';

const VALID_DOMAINS = new Set<BackupDomainId>(['extensions', 'settings', 'plugins', 'workflows', 'memory']);

function parseDomains(value: unknown): BackupDomainId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed = value.filter(
    (item): item is BackupDomainId => typeof item === 'string' && VALID_DOMAINS.has(item as BackupDomainId),
  );
  return parsed.length > 0 ? parsed : undefined;
}

export function executeControllerBackupAction(
  controllerHome: string,
  action: string,
  input: Record<string, unknown>,
): CallToolResult {
  switch (action) {
    case 'inspect':
      return result({ ...inspectBackupDomains(controllerHome) });
    case 'export': {
      const mode: BackupMode = input.mode === 'design_only' ? 'design_only' : 'full_backup';
      const domains = parseDomains(input.domains);
      const outputDir =
        typeof input.outputDir === 'string' && input.outputDir.trim() ? input.outputDir.trim() : undefined;
      return result(exportGlobalBackup({ controllerHome, mode, domains, outputDir }));
    }
    case 'preview_restore': {
      const bundleDir = String(input.bundleDir ?? '').trim();
      return result({ ...previewGlobalBackupRestore({ controllerHome, bundleDir }) });
    }
    case 'restore': {
      const bundleDir = String(input.bundleDir ?? '').trim();
      const domains = parseDomains(input.domains);
      const autoRollbackOnFailure =
        typeof input.autoRollbackOnFailure === 'boolean' ? input.autoRollbackOnFailure : undefined;
      try {
        return result({ ...restoreGlobalBackup({ controllerHome, bundleDir, domains, autoRollbackOnFailure }) });
      } catch (error) {
        if (error instanceof BackupRestorePartialError) {
          return result(
            {
              error: {
                code: error.details.code,
                message: error.message,
              },
              ...error.details,
            },
            true,
          );
        }
        throw error;
      }
    }
    default:
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
            message: `Unsupported controller.backup action: ${action || '<empty>'}`,
          },
        },
        true,
      );
  }
}
