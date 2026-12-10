import { assertMobileReadyClientPayload } from '../../../../packages/protocols/client';
import {
  listUnifiedExtensionServiceStatuses,
  type ExtensionServiceGroup,
  type UnifiedExtensionServiceStatus,
} from '../../extensions/service-status';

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

export interface ClientSettingsServiceGroupsView {
  schemaVersion: 1;
  groups: {
    connectedServices: UnifiedExtensionServiceStatus[];
    embeddedSubsystems: UnifiedExtensionServiceStatus[];
    presentation: UnifiedExtensionServiceStatus[];
  };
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

  const view: ClientSettingsServiceGroupsView = {
    schemaVersion: 1,
    groups: {
      connectedServices,
      embeddedSubsystems,
      presentation,
    },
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
