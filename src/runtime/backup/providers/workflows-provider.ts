import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { BackupDomainSummary } from '../../../../packages/protocols/client/backup-contract';
import type { EventRuleV1 } from '../../../../packages/kernel/events';
import { controllerWorkflowContentRoot, ensureControllerWorkflowContentRoot } from '../../../effects/controller-home';
import {
  controlPlaneDatabasePath,
  listControlPlaneRecords,
  readControlPlaneRecord,
  writeControlPlaneRecord,
} from '../../control-plane/persistence/sqlite-store';
import {
  WORKFLOW_REGISTRY_NAMESPACE,
  type WorkflowRegistryEntry,
  listWorkflowRegistryEntries,
} from '../../control-plane/persistence/workflow-registry-store';
import { listEventRules } from '../../events/event-rule-store';
import { type BackupProvider, measureDirectoryUsage } from '../provider';

interface WorkflowContentFileEntry {
  relativePath: string;
  sha256: string;
}

interface WorkflowsBackupBundle {
  schemaVersion: 1;
  workflowRegistryEntries: WorkflowRegistryEntry[];
  eventRules: EventRuleV1[];
  contentFiles: WorkflowContentFileEntry[];
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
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

function collectFilesRecursive(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function readExistingWorkflowsState(controllerHome: string): {
  workflowEntries: WorkflowRegistryEntry[];
  eventRules: EventRuleV1[];
} {
  if (!existsSync(controlPlaneDatabasePath(controllerHome))) {
    return { workflowEntries: [], eventRules: [] };
  }
  const workflowEntries = listWorkflowRegistryEntries(controllerHome, { kind: 'controller' }).map((r) => r.value);
  const eventRules = listEventRules(controllerHome).map((r) => r.value);
  return { workflowEntries, eventRules };
}

function loadWorkflowsBundle(domainBundleDir: string): WorkflowsBackupBundle {
  const bundlePath = join(domainBundleDir, 'workflows-bundle.json');
  if (!existsSync(bundlePath)) {
    throw new Error('WORKFLOWS_BACKUP_BUNDLE_MISSING');
  }
  const parsed = JSON.parse(readFileSync(bundlePath, 'utf8')) as WorkflowsBackupBundle;
  if (
    parsed?.schemaVersion !== 1 ||
    !Array.isArray(parsed.workflowRegistryEntries) ||
    !Array.isArray(parsed.eventRules)
  ) {
    throw new Error('INVALID_WORKFLOWS_BACKUP_BUNDLE');
  }
  return parsed;
}

function verifyWorkflowContentFiles(domainBundleDir: string, files: WorkflowContentFileEntry[]): string[] {
  const errors: string[] = [];
  const filesRoot = join(domainBundleDir, 'files');
  for (const item of files) {
    try {
      const src = assertPathInside(filesRoot, item.relativePath, 'WORKFLOW_BACKUP_PATH_INVALID');
      if (!existsSync(src)) {
        errors.push(`WORKFLOW_BACKUP_FILE_MISSING: ${item.relativePath}`);
        continue;
      }
      if (sha256File(src) !== item.sha256) {
        errors.push(`WORKFLOW_BACKUP_CHECKSUM_MISMATCH: ${item.relativePath}`);
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return errors;
}

export const workflowsBackupProvider: BackupProvider = {
  id: 'workflows',
  title: '工作流与自动化规则',
  description: '已注册的 Controller 级工作流定义、内容文件与事件自动化规则。',
  supported: true,
  includesSensitiveData: false,

  inspect(controllerHome: string): BackupDomainSummary {
    const dataPath = controllerWorkflowContentRoot(controllerHome);
    const usage = measureDirectoryUsage(dataPath);
    const state = readExistingWorkflowsState(controllerHome);
    const itemCount = state.workflowEntries.length + state.eventRules.length;
    return {
      id: 'workflows',
      title: this.title,
      description: this.description,
      supported: true,
      itemCount,
      totalBytes: usage.totalBytes,
      dataPath,
      includesSensitiveData: false,
      lastUpdatedAt: usage.latestMtimeMs > 0 ? new Date(usage.latestMtimeMs).toISOString() : undefined,
    };
  },

  exportDomain({ controllerHome, mode, domainOutputDir, bundleRelativeDir }) {
    const state = readExistingWorkflowsState(controllerHome);
    const contentRoot = controllerWorkflowContentRoot(controllerHome);
    const contentFiles: WorkflowContentFileEntry[] = [];
    const checksums: Record<string, string> = {};

    for (const srcFile of collectFilesRecursive(contentRoot)) {
      const rel = relative(contentRoot, srcFile).replaceAll('\\', '/');
      const destFile = assertPathInside(join(domainOutputDir, 'files'), rel, 'WORKFLOW_EXPORT_PATH_INVALID');
      mkdirSync(dirname(destFile), { recursive: true });
      copyFileSync(srcFile, destFile);
      const sha = sha256File(destFile);
      contentFiles.push({ relativePath: rel, sha256: sha });
      checksums[`${bundleRelativeDir}/files/${rel}`] = sha;
    }

    const bundle: WorkflowsBackupBundle = {
      schemaVersion: 1,
      workflowRegistryEntries: state.workflowEntries,
      eventRules: state.eventRules,
      contentFiles,
    };
    const bundlePath = join(domainOutputDir, 'workflows-bundle.json');
    writeJsonAtomic(bundlePath, bundle);
    checksums[`${bundleRelativeDir}/workflows-bundle.json`] = sha256File(bundlePath);

    const usage = measureDirectoryUsage(domainOutputDir);
    return {
      entry: {
        domain: 'workflows',
        title: this.title,
        mode,
        itemCount: state.workflowEntries.length + state.eventRules.length,
        fileCount: contentFiles.length + 1,
        totalBytes: usage.totalBytes,
        bundleRelativeDir,
      },
      checksums,
    };
  },

  previewRestore({ controllerHome, domainBundleDir }) {
    const bundle = loadWorkflowsBundle(domainBundleDir);
    const errors = verifyWorkflowContentFiles(domainBundleDir, bundle.contentFiles ?? []);
    const existing = readExistingWorkflowsState(controllerHome);
    const existingWorkflowIds = new Set(existing.workflowEntries.map((w) => w.workflowId));
    const existingRuleIds = new Set(existing.eventRules.map((r) => r.ruleId));

    let willAddCount = 0;
    let willOverwriteCount = 0;
    for (const wf of bundle.workflowRegistryEntries) {
      if (existingWorkflowIds.has(wf.workflowId)) willOverwriteCount += 1;
      else willAddCount += 1;
    }
    for (const rule of bundle.eventRules) {
      if (existingRuleIds.has(rule.ruleId)) willOverwriteCount += 1;
      else willAddCount += 1;
    }

    const parts: string[] = [];
    if (willAddCount > 0) parts.push(`新增 ${willAddCount} 项`);
    if (willOverwriteCount > 0) parts.push(`覆盖 ${willOverwriteCount} 项`);
    return {
      domain: 'workflows',
      title: this.title,
      supported: true,
      itemCount: bundle.workflowRegistryEntries.length + bundle.eventRules.length,
      willAddCount,
      willOverwriteCount,
      summary: parts.length > 0 ? parts.join('，') : '无变更条目',
      valid: errors.length === 0,
      errors,
    };
  },

  restoreDomain({ controllerHome, domainBundleDir }) {
    const bundle = loadWorkflowsBundle(domainBundleDir);
    const errors = verifyWorkflowContentFiles(domainBundleDir, bundle.contentFiles ?? []);
    if (errors.length > 0) {
      throw new Error(`WORKFLOWS_BACKUP_INVALID: ${errors.join('; ')}`);
    }

    const contentRoot = ensureControllerWorkflowContentRoot(controllerHome);
    const filesRoot = join(domainBundleDir, 'files');
    for (const item of bundle.contentFiles ?? []) {
      const src = assertPathInside(filesRoot, item.relativePath, 'WORKFLOW_BACKUP_PATH_INVALID');
      const dest = assertPathInside(contentRoot, item.relativePath, 'WORKFLOW_RESTORE_PATH_INVALID');
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    }

    const restoredIds: string[] = [];
    for (const entry of bundle.workflowRegistryEntries) {
      const existing = readControlPlaneRecord<WorkflowRegistryEntry>(
        controllerHome,
        WORKFLOW_REGISTRY_NAMESPACE,
        '__controller__',
        entry.workflowId,
      );
      writeControlPlaneRecord(controllerHome, {
        namespace: WORKFLOW_REGISTRY_NAMESPACE,
        scope: '__controller__',
        key: entry.workflowId,
        schemaVersion: 1,
        value: entry,
        action: existing ? 'workflow_registry_restored_update' : 'workflow_registry_restored_create',
        expectedRevision: existing ? existing.revision : null,
      });
      restoredIds.push(`workflow:${entry.workflowId}`);
    }

    for (const rule of bundle.eventRules) {
      const existing = listControlPlaneRecords<EventRuleV1>(controllerHome, {
        namespace: 'event_rule',
        scope: 'global',
        limit: 1000,
      }).find((r) => r.key === rule.ruleId);
      writeControlPlaneRecord(controllerHome, {
        namespace: 'event_rule',
        scope: 'global',
        key: rule.ruleId,
        schemaVersion: 1,
        value: rule,
        action: existing ? 'event_rule_restored_update' : 'event_rule_restored_create',
        expectedRevision: existing ? existing.revision : null,
      });
      restoredIds.push(`event_rule:${rule.ruleId}`);
    }

    return {
      domain: 'workflows',
      restoredIds,
      pendingRestartIds: [],
    };
  },
};
