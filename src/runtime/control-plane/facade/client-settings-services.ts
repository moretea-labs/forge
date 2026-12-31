import { assertMobileReadyClientPayload } from '../../../../packages/protocols/client';
import {
  listUnifiedExtensionServiceStatuses,
  type ExtensionServiceGroup,
  type UnifiedExtensionServiceStatus,
} from '../../extensions/service-status';
import { OS_DEVICE_DRIVERS, RETAINED_CORE_COMMUNICATION_ADAPTERS } from '../../plugins/drivers';
import { listExternalPluginRegistrations } from '../../plugins/external-registration';

export interface ClientSettingsActionableRepair {
  id: string;
  title: string;
  serviceGroup: ExtensionServiceGroup;
  readiness: UnifiedExtensionServiceStatus['readiness'];
  repairHint: string;
}

export interface ClientSettingsServiceCounts {
  total: number;
  ready: number;
  needsAttention: number;
  disabled: number;
  pendingRestart: number;
  credentialMissing: number;
  credentialInactive: number;
}

export interface ClientSettingsArchitectureLayersView {
  drivers: Array<{ id: string; layer: 'driver' | 'retained_core' }>;
  connectors: {
    externalMcpIds: string[];
    declarativeConnectorIds: string[];
    importedPluginIds: string[];
  };
  composable: {
    microAppIds: string[];
    componentIds: string[];
  };
}

export interface ClientSettingsServiceGroupsView {
  schemaVersion: 1;
  groups: {
    connectedServices: UnifiedExtensionServiceStatus[];
    embeddedSubsystems: UnifiedExtensionServiceStatus[];
    presentation: UnifiedExtensionServiceStatus[];
  };
  architectureLayers: ClientSettingsArchitectureLayersView;
  actionableRepairs: ClientSettingsActionableRepair[];
  counts: ClientSettingsServiceCounts;
}

/**
 * Projects Client Settings service groups with actionable readiness & repair hints (#744 item 13),
 * avoiding raw action-count clutter or secret exposure.
 */
export function projectClientSettingsServiceGroups(controllerHome?: string): ClientSettingsServiceGroupsView {
  const statuses = listUnifiedExtensionServiceStatuses(controllerHome);
  const connectedServices: UnifiedExtensionServiceStatus[] = [];
  const embeddedSubsystems: UnifiedExtensionServiceStatus[] = [];
  const presentation: UnifiedExtensionServiceStatus[] = [];
  const actionableRepairs: ClientSettingsActionableRepair[] = [];

  let ready = 0;
  let disabled = 0;
  let pendingRestart = 0;
  let credentialMissing = 0;
  let credentialInactive = 0;

  for (const item of statuses) {
    if (item.serviceGroup === 'connected_services') connectedServices.push(item);
    else if (item.serviceGroup === 'embedded_subsystems') embeddedSubsystems.push(item);
    else presentation.push(item);

    if (item.readiness === 'ready') ready += 1;
    else if (item.readiness === 'disabled') disabled += 1;
    else if (item.readiness === 'pending_restart') pendingRestart += 1;
    else if (item.readiness === 'credential_missing') credentialMissing += 1;
    else if (item.readiness === 'credential_inactive') credentialInactive += 1;

    if (item.readiness !== 'ready' && item.readiness !== 'disabled' && item.repairHint) {
      actionableRepairs.push({
        id: item.id,
        title: item.title,
        serviceGroup: item.serviceGroup,
        readiness: item.readiness,
        repairHint: item.repairHint,
      });
    }
  }

  let importedPluginIds: string[] = [];
  if (controllerHome?.trim()) {
    try {
      importedPluginIds = listExternalPluginRegistrations(controllerHome)
        .filter((reg) => reg.enabled)
        .map((reg) => reg.pluginId)
        .sort();
    } catch {
      importedPluginIds = [];
    }
  }
  const architectureLayers: ClientSettingsArchitectureLayersView = {
    drivers: [
      ...OS_DEVICE_DRIVERS.map((adapter) => ({ id: adapter.pluginId, layer: 'driver' as const })),
      ...RETAINED_CORE_COMMUNICATION_ADAPTERS.map((adapter) => ({
        id: adapter.pluginId,
        layer: 'retained_core' as const,
      })),
    ],
    connectors: {
      externalMcpIds: connectedServices
        .filter((item) => item.connectorKind === 'external_mcp')
        .map((item) => item.id)
        .sort(),
      declarativeConnectorIds: connectedServices
        .filter((item) => item.connectorKind !== 'external_mcp')
        .map((item) => item.id)
        .sort(),
      importedPluginIds,
    },
    composable: {
      microAppIds: embeddedSubsystems.map((item) => item.id).sort(),
      componentIds: presentation.map((item) => item.id).sort(),
    },
  };

  const view: ClientSettingsServiceGroupsView = {
    schemaVersion: 1,
    groups: {
      connectedServices,
      embeddedSubsystems,
      presentation,
    },
    architectureLayers,
    actionableRepairs,
    counts: {
      total: statuses.length,
      ready,
      needsAttention: pendingRestart + credentialMissing + credentialInactive,
      disabled,
      pendingRestart,
      credentialMissing,
      credentialInactive,
    },
  };
  assertMobileReadyClientPayload(view);
  return view;
}
