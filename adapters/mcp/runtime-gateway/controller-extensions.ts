import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type {
  ComponentManifest,
  ExtensionBackupMode,
  ExtensionKind,
  SubsystemManifest,
} from '../../../packages/protocols/client/extensions-contract';
import {
  exportExtensionBackup,
  getBotToolDescriptors,
  getComponent,
  getSubsystem,
  getSubsystemUiFile,
  importExtensionBackup,
  invokeSubsystemAction,
  listExtensions,
  rollbackComponentVersion,
  saveComponent,
  saveSubsystem,
  setExtensionEnabled,
} from '../../../src/runtime/extensions';
import { installInvestmentTrackerPreset } from '../../../src/runtime/extensions/presets/investment-tracker';
import { result } from './result-adapter';

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseActionParams(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function executeControllerExtensionsAction(
  controllerHome: string,
  action: string,
  input: Record<string, unknown>,
): CallToolResult {
  switch (action) {
    case 'catalog': {
      const entries = listExtensions(controllerHome);
      const components = entries
        .filter((item) => item.kind === 'component')
        .map((item) => getComponent(item.id, controllerHome))
        .filter((item): item is ComponentManifest => Boolean(item));
      const subsystems = entries
        .filter((item) => item.kind === 'subsystem')
        .map((item) => getSubsystem(item.id, controllerHome))
        .filter((item): item is SubsystemManifest => Boolean(item));
      return result({
        entries,
        components,
        subsystems,
        botTools: getBotToolDescriptors(controllerHome),
      });
    }
    case 'get_subsystem_ui': {
      const id = String(input.id ?? input.extensionId ?? '').trim();
      const relativePath = typeof input.relativePath === 'string' ? input.relativePath : undefined;
      return result(getSubsystemUiFile(id, relativePath, controllerHome));
    }
    case 'query_subsystem': {
      const id = String(input.id ?? input.extensionId ?? '').trim();
      const actionName = String(input.actionName ?? input.action ?? '').trim();
      const params = parseActionParams(input.params);
      return result({
        id,
        actionName,
        data: invokeSubsystemAction(id, actionName, params, controllerHome),
      });
    }
    case 'invoke_subsystem': {
      const id = String(input.id ?? input.extensionId ?? '').trim();
      const actionName = String(input.actionName ?? input.action ?? '').trim();
      const params = parseActionParams(input.params);
      return result({
        id,
        actionName,
        data: invokeSubsystemAction(id, actionName, params, controllerHome),
      });
    }
    case 'install_preset': {
      const presetId = String(input.presetId ?? '').trim();
      if (presetId === 'investment-tracker') {
        return result({
          presetId,
          installed: installInvestmentTrackerPreset(controllerHome),
        });
      }
      return result(
        {
          error: {
            code: 'EXTENSION_PRESET_UNSUPPORTED',
            message: `Unsupported extension preset: ${presetId || '<empty>'}`,
          },
        },
        true,
      );
    }
    case 'save_component': {
      const manifest = asObject(input.manifest) as unknown as ComponentManifest;
      return result({ entry: saveComponent(manifest, controllerHome) });
    }
    case 'save_subsystem': {
      const manifest = asObject(input.manifest) as unknown as SubsystemManifest;
      const uiFiles =
        input.uiFiles && typeof input.uiFiles === 'object' && !Array.isArray(input.uiFiles)
          ? (input.uiFiles as Record<string, string>)
          : undefined;
      return result(saveSubsystem(manifest, uiFiles, controllerHome));
    }
    case 'set_enabled': {
      const kind = String(input.kind ?? '') as ExtensionKind;
      const id = String(input.id ?? '').trim();
      const enabled = Boolean(input.enabled);
      return result({ entry: setExtensionEnabled(kind, id, enabled, controllerHome) });
    }
    case 'rollback_component': {
      const id = String(input.id ?? '').trim();
      const targetVersion = Number(input.targetVersion);
      return result({
        manifest: rollbackComponentVersion(id, targetVersion, controllerHome),
      });
    }
    case 'export_backup': {
      const mode = (input.mode === 'design_only' ? 'design_only' : 'full_backup') as ExtensionBackupMode;
      const outputDir =
        typeof input.outputDir === 'string' && input.outputDir.trim() ? input.outputDir.trim() : undefined;
      return result(exportExtensionBackup({ mode, outputDir, controllerHome }));
    }
    case 'import_backup': {
      const bundleDir = String(input.bundleDir ?? '').trim();
      return result(importExtensionBackup({ bundleDir, controllerHome }));
    }
    default:
      return result(
        {
          error: {
            code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
            message: `Unsupported controller.extensions action: ${action || '<empty>'}`,
          },
        },
        true,
      );
  }
}
