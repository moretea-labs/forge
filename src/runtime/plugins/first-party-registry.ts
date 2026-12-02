import { FIRST_PARTY_CORE_ADAPTERS } from './first-party-core';
import { pluginManagementAdapter } from './plugin-management-adapter';
import type { AssistantPluginAdapter } from './types';

const FIRST_PARTY_PLUGIN_ADAPTERS: readonly AssistantPluginAdapter[] = [
  ...FIRST_PARTY_CORE_ADAPTERS,
  pluginManagementAdapter,
];

export interface FirstPartyPluginDescriptor {
  pluginId: string;
  scope: 'repository' | 'controller';
  repositorySurface: boolean;
  exposure: 'product' | 'internal';
}

export function listFirstPartyPluginAdapters(): readonly AssistantPluginAdapter[] {
  return FIRST_PARTY_PLUGIN_ADAPTERS;
}

export function getFirstPartyPluginAdapter(pluginId: string): AssistantPluginAdapter | undefined {
  return FIRST_PARTY_PLUGIN_ADAPTERS.find((adapter) => adapter.pluginId === pluginId);
}

export function listFirstPartyPluginDescriptors(): FirstPartyPluginDescriptor[] {
  return FIRST_PARTY_PLUGIN_ADAPTERS.map((adapter) => ({
    pluginId: adapter.pluginId,
    scope: adapter.scope ?? 'repository',
    repositorySurface: adapter.repositorySurface === true,
    exposure: adapter.exposure ?? 'product',
  }));
}

export function createFirstPartyPluginAdapterMap(): Map<string, AssistantPluginAdapter> {
  const entries = FIRST_PARTY_PLUGIN_ADAPTERS.map((adapter) => [adapter.pluginId, adapter] as const);
  const registry = new Map<string, AssistantPluginAdapter>(entries);
  if (registry.size !== entries.length) {
    throw new Error('PLUGIN_REGISTRY_DUPLICATE_ID: first-party plugin ids must be unique');
  }
  return registry;
}
