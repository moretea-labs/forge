import { existsSync } from 'fs';
import { join } from 'path';
import { controllerSystemRoot } from '../../effects/controller-home';
import { readJsonFile, writeJsonAtomic } from '../shared/json-files';
import { AssistantPluginError } from './errors';
import type { AssistantPluginManifest } from './types';

export interface FirstPartyPluginOverrideRecord {
  enabled: boolean;
  reason?: string;
  updatedAt: string;
}

export interface FirstPartyPluginStateFile {
  schemaVersion: 1;
  revision: number;
  updatedAt: string;
  plugins: Record<string, FirstPartyPluginOverrideRecord>;
}

const NON_DISABLEABLE_FIRST_PARTY_PLUGINS = new Set(['plugin_management']);

function statePath(controllerHome: string): string {
  return join(controllerSystemRoot(controllerHome), 'plugins', 'first-party-state.json');
}

function now(): string {
  return new Date().toISOString();
}

export function readFirstPartyPluginState(controllerHome: string): FirstPartyPluginStateFile {
  const path = statePath(controllerHome);
  if (!existsSync(path)) {
    return {
      schemaVersion: 1,
      revision: 0,
      updatedAt: now(),
      plugins: {},
    };
  }
  let stored: unknown;
  try {
    stored = readJsonFile<unknown>(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return {
        schemaVersion: 1,
        revision: 0,
        updatedAt: now(),
        plugins: {},
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new AssistantPluginError(
      'FIRST_PARTY_PLUGIN_STATE_CORRUPT',
      `Failed to read first-party plugin state at ${path}: ${message}`,
      { retryable: false },
    );
  }
  const candidate = stored as Partial<FirstPartyPluginStateFile> | null;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    Array.isArray(candidate) ||
    candidate.schemaVersion !== 1 ||
    !candidate.plugins ||
    typeof candidate.plugins !== 'object' ||
    Array.isArray(candidate.plugins)
  ) {
    throw new AssistantPluginError(
      'FIRST_PARTY_PLUGIN_STATE_INVALID',
      `Invalid first-party plugin state schema at ${path}.`,
      { retryable: false },
    );
  }
  return {
    schemaVersion: 1,
    revision: Number.isInteger(candidate.revision) && (candidate.revision as number) >= 0 ? (candidate.revision as number) : 0,
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : now(),
    plugins: candidate.plugins,
  };
}

export function getFirstPartyPluginOverride(
  controllerHome: string,
  pluginId: string,
): FirstPartyPluginOverrideRecord | undefined {
  return readFirstPartyPluginState(controllerHome).plugins[pluginId];
}

export function isFirstPartyPluginDisabled(controllerHome: string, pluginId: string): boolean {
  const override = getFirstPartyPluginOverride(controllerHome, pluginId);
  return override?.enabled === false;
}

export function applyFirstPartyPluginStateOverride(
  controllerHome: string,
  manifest: AssistantPluginManifest,
): AssistantPluginManifest {
  const override = getFirstPartyPluginOverride(controllerHome, manifest.pluginId);
  if (!override || override.enabled !== false) return manifest;
  const reason =
    override.reason?.trim() || `First-party plugin "${manifest.pluginId}" was disabled via plugin_management.`;
  return {
    ...manifest,
    enabled: false,
    lifecycle: {
      state: 'disabled',
      reason,
    },
    health: {
      ...manifest.health,
      state: 'disabled',
      ready: false,
      warnings: manifest.health.warnings.includes(reason)
        ? manifest.health.warnings
        : [reason, ...manifest.health.warnings],
    },
  };
}

export function setFirstPartyPluginEnabled(
  controllerHome: string,
  pluginId: string,
  enabled: boolean,
  options: {
    reason?: string;
    expectedRevision?: number;
    knownPluginIds?: readonly string[];
  } = {},
): {
  pluginId: string;
  enabled: boolean;
  reason?: string;
  revision: number;
  updatedAt: string;
} {
  const normalizedId = pluginId.trim();
  if (!normalizedId) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'plugin_id is required.', { retryable: false });
  }
  if (options.knownPluginIds && !options.knownPluginIds.includes(normalizedId)) {
    throw new AssistantPluginError('PLUGIN_NOT_FOUND', `First-party plugin "${normalizedId}" is not registered.`, {
      retryable: false,
    });
  }
  if (!enabled && NON_DISABLEABLE_FIRST_PARTY_PLUGINS.has(normalizedId)) {
    throw new AssistantPluginError(
      'PLUGIN_MANAGEMENT_LOCKOUT_FORBIDDEN',
      `First-party plugin "${normalizedId}" cannot be disabled because it owns plugin lifecycle management.`,
      { retryable: false },
    );
  }

  const current = readFirstPartyPluginState(controllerHome);
  if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
    throw new AssistantPluginError(
      'PLUGIN_STATE_REVISION_CONFLICT',
      `Expected first-party plugin state revision ${options.expectedRevision}, found ${current.revision}.`,
      { retryable: false, details: { expectedRevision: options.expectedRevision, actualRevision: current.revision } },
    );
  }

  const updatedAt = now();
  const nextRevision = current.revision + 1;
  const nextPlugins: Record<string, FirstPartyPluginOverrideRecord> = { ...current.plugins };
  const reason = options.reason?.trim() || undefined;
  if (enabled) {
    delete nextPlugins[normalizedId];
  } else {
    nextPlugins[normalizedId] = {
      enabled: false,
      ...(reason ? { reason } : {}),
      updatedAt,
    };
  }

  const nextState: FirstPartyPluginStateFile = {
    schemaVersion: 1,
    revision: nextRevision,
    updatedAt,
    plugins: nextPlugins,
  };
  writeJsonAtomic(statePath(controllerHome), nextState);

  return {
    pluginId: normalizedId,
    enabled,
    ...(reason ? { reason } : {}),
    revision: nextRevision,
    updatedAt,
  };
}
