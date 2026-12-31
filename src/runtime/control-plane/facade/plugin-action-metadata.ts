import { getFirstPartyPluginAdapter } from '../../plugins/first-party-registry';

export interface PluginActionRiskMetadata {
  readOnly: boolean;
  risk: string;
}

const pluginActionMetadataCache = new Map<string, Map<string, PluginActionRiskMetadata>>();

export function lookupFirstPartyPluginActionMeta(
  pluginId: string,
  actionId: string,
): { foundPlugin: false } | { foundPlugin: true; meta?: PluginActionRiskMetadata } {
  const cached = pluginActionMetadataCache.get(pluginId);
  if (cached) {
    return { foundPlugin: true, meta: cached.get(actionId) };
  }
  const adapter = getFirstPartyPluginAdapter(pluginId);
  if (!adapter) return { foundPlugin: false };
  const manifest = adapter.buildDiscoveryManifest ? adapter.buildDiscoveryManifest() : adapter.buildManifest();
  const actionMap = new Map<string, PluginActionRiskMetadata>();
  for (const item of manifest.actions) {
    actionMap.set(item.actionId, { readOnly: item.readOnly === true, risk: item.risk });
  }
  pluginActionMetadataCache.set(pluginId, actionMap);
  return { foundPlugin: true, meta: actionMap.get(actionId) };
}
