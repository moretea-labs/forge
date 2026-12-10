import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BackupDomainSummary } from '../../../../packages/protocols/client/backup-contract';
import { controllerSystemRoot } from '../../../effects/controller-home';
import {
  type ExternalPluginRegistration,
  type ExternalPluginRegistrationInput,
  installExternalPluginRegistration,
  listExternalPluginRegistrations,
  validateExternalPluginRegistration,
} from '../../plugins/external-registration';
import {
  type FirstPartyPluginOverrideRecord,
  readFirstPartyPluginState,
  setFirstPartyPluginEnabled,
} from '../../plugins/first-party-state';
import { type BackupProvider, measureDirectoryUsage } from '../provider';

interface PluginsBackupBundle {
  schemaVersion: 1;
  firstPartyOverrides: Record<string, FirstPartyPluginOverrideRecord>;
  externalRegistrations: ExternalPluginRegistration[];
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function readCurrentPluginsState(controllerHome: string): {
  firstPartyOverrides: Record<string, FirstPartyPluginOverrideRecord>;
  externalRegistrations: ExternalPluginRegistration[];
} {
  try {
    const firstParty = readFirstPartyPluginState(controllerHome);
    const externalRegistrations = listExternalPluginRegistrations(controllerHome);
    return {
      firstPartyOverrides: firstParty.plugins,
      externalRegistrations,
    };
  } catch {
    return { firstPartyOverrides: {}, externalRegistrations: [] };
  }
}

function loadPluginsBundle(domainBundleDir: string): PluginsBackupBundle {
  const bundlePath = join(domainBundleDir, 'plugins-bundle.json');
  if (!existsSync(bundlePath)) {
    throw new Error('PLUGINS_BACKUP_BUNDLE_MISSING');
  }
  const parsed = JSON.parse(readFileSync(bundlePath, 'utf8')) as PluginsBackupBundle;
  if (
    parsed?.schemaVersion !== 1 ||
    !parsed.firstPartyOverrides ||
    typeof parsed.firstPartyOverrides !== 'object' ||
    Array.isArray(parsed.firstPartyOverrides) ||
    !Array.isArray(parsed.externalRegistrations)
  ) {
    throw new Error('INVALID_PLUGINS_BACKUP_BUNDLE');
  }
  return parsed;
}

function validatePluginsBundle(bundle: PluginsBackupBundle): string[] {
  const errors: string[] = [];
  for (const registration of bundle.externalRegistrations) {
    try {
      validateExternalPluginRegistration(registration);
    } catch (err) {
      errors.push(
        `EXTERNAL_PLUGIN_INVALID(${registration?.pluginId ?? 'unknown'}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return errors;
}

function toRegistrationInput(registration: ExternalPluginRegistration): ExternalPluginRegistrationInput {
  return {
    pluginId: registration.pluginId,
    providerPluginId: registration.providerPluginId,
    displayName: registration.displayName,
    provider: registration.provider,
    pluginVersion: registration.pluginVersion,
    protocolVersion: registration.protocolVersion,
    scope: registration.scope,
    enabled: registration.enabled,
    ...(registration.exposure !== undefined ? { exposure: registration.exposure } : {}),
    transport: structuredClone(registration.transport),
    ...(registration.lifecycle ? { lifecycle: structuredClone(registration.lifecycle) } : {}),
    permissions: structuredClone(registration.permissions),
    capabilities: structuredClone(registration.capabilities),
    actions: structuredClone(registration.actions),
    legacyIdentities: [...(registration.legacyIdentities ?? [])],
  };
}

export const pluginsBackupProvider: BackupProvider = {
  id: 'plugins',
  title: '插件声明式清单',
  description: '官方插件启停覆盖与外部插件注册清单（仅声明式配置，不含二进制缓存与敏感授权）。',
  supported: true,
  includesSensitiveData: false,

  inspect(controllerHome: string): BackupDomainSummary {
    const dataPath = join(controllerSystemRoot(controllerHome), 'plugins');
    const usage = measureDirectoryUsage(dataPath);
    const state = readCurrentPluginsState(controllerHome);
    const itemCount = Object.keys(state.firstPartyOverrides).length + state.externalRegistrations.length;
    return {
      id: 'plugins',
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
    const state = readCurrentPluginsState(controllerHome);
    const bundle: PluginsBackupBundle = {
      schemaVersion: 1,
      firstPartyOverrides: state.firstPartyOverrides,
      externalRegistrations: state.externalRegistrations,
    };
    const bundlePath = join(domainOutputDir, 'plugins-bundle.json');
    writeJsonAtomic(bundlePath, bundle);
    const sha = sha256File(bundlePath);
    const usage = measureDirectoryUsage(domainOutputDir);
    const itemCount = Object.keys(state.firstPartyOverrides).length + state.externalRegistrations.length;
    return {
      entry: {
        domain: 'plugins',
        title: this.title,
        mode,
        itemCount,
        fileCount: 1,
        totalBytes: usage.totalBytes,
        bundleRelativeDir,
      },
      checksums: {
        [`${bundleRelativeDir}/plugins-bundle.json`]: sha,
      },
    };
  },

  previewRestore({ controllerHome, domainBundleDir }) {
    const bundle = loadPluginsBundle(domainBundleDir);
    const errors = validatePluginsBundle(bundle);
    const current = readCurrentPluginsState(controllerHome);
    const existingExternalIds = new Set(current.externalRegistrations.map((r) => r.pluginId));

    let willAddCount = 0;
    let willOverwriteCount = 0;
    for (const pluginId of Object.keys(bundle.firstPartyOverrides)) {
      if (pluginId in current.firstPartyOverrides) willOverwriteCount += 1;
      else willAddCount += 1;
    }
    for (const reg of bundle.externalRegistrations) {
      if (existingExternalIds.has(reg.pluginId)) willOverwriteCount += 1;
      else willAddCount += 1;
    }

    const parts: string[] = [];
    if (willAddCount > 0) parts.push(`新增 ${willAddCount} 项`);
    if (willOverwriteCount > 0) parts.push(`覆盖 ${willOverwriteCount} 项`);
    if (parts.length === 0) parts.push('无插件清单变更');

    const itemCount = Object.keys(bundle.firstPartyOverrides).length + bundle.externalRegistrations.length;
    return {
      domain: 'plugins',
      title: this.title,
      supported: true,
      itemCount,
      willAddCount,
      willOverwriteCount,
      summary: `${parts.join('、')}（授权态需在目标设备重新确认）`,
      valid: errors.length === 0,
      errors,
    };
  },

  restoreDomain({ controllerHome, domainBundleDir }) {
    const bundle = loadPluginsBundle(domainBundleDir);
    const errors = validatePluginsBundle(bundle);
    if (errors.length > 0) {
      throw new Error(errors.join('; '));
    }

    const restoredIds: string[] = [];
    for (const [pluginId, override] of Object.entries(bundle.firstPartyOverrides)) {
      setFirstPartyPluginEnabled(controllerHome, pluginId, override.enabled, {
        reason: override.reason,
      });
      restoredIds.push(pluginId);
    }
    for (const registration of bundle.externalRegistrations) {
      installExternalPluginRegistration(controllerHome, toRegistrationInput(registration));
      restoredIds.push(registration.pluginId);
    }
    return { domain: 'plugins', restoredIds, pendingRestartIds: [] };
  },
};
