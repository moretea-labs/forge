import { join } from 'node:path';
import type { BackupDomainId, BackupDomainSummary } from '../../../../packages/protocols/client/backup-contract';
import { type BackupProvider, measureDirectoryUsage } from '../provider';

interface PlannedDomainSpec {
  id: BackupDomainId;
  title: string;
  description: string;
  relativeDir: string;
  includesSensitiveData: boolean;
}

const PLANNED_SPECS: PlannedDomainSpec[] = [
  {
    id: 'plugins',
    title: '插件与 MCP 清单',
    description: '已安装官方/外部插件清单与启停状态（不含私密 Token）。',
    relativeDir: 'plugins',
    includesSensitiveData: false,
  },
  {
    id: 'memory',
    title: '记忆与知识库',
    description: 'Controller 级持久化记忆、实体索引与知识条目。',
    relativeDir: 'memory',
    includesSensitiveData: true,
  },
];

function createPlannedProvider(spec: PlannedDomainSpec): BackupProvider {
  return {
    id: spec.id,
    title: spec.title,
    description: spec.description,
    supported: false,
    includesSensitiveData: spec.includesSensitiveData,
    inspect(controllerHome: string): BackupDomainSummary {
      const dataPath = join(controllerHome, spec.relativeDir);
      const usage = measureDirectoryUsage(dataPath);
      return {
        id: spec.id,
        title: spec.title,
        description: spec.description,
        supported: false,
        itemCount: usage.fileCount,
        totalBytes: usage.totalBytes,
        dataPath,
        includesSensitiveData: spec.includesSensitiveData,
        lastUpdatedAt: usage.latestMtimeMs > 0 ? new Date(usage.latestMtimeMs).toISOString() : undefined,
      };
    },
  };
}

export const plannedBackupProviders: BackupProvider[] = PLANNED_SPECS.map(createPlannedProvider);
