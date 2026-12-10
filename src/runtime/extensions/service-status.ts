import type { ExtensionKind, ExtensionTier } from '../../../packages/protocols/client/extensions-contract';
import {
  listBrokeredCredentialConnections,
  type BrokeredCredentialConnectionMetadata,
} from '../safe-tooling/brokered-connection-authorization';
import { getUserPlugin, listExtensions } from './store';

export type ExtensionServiceGroup = 'presentation' | 'embedded_subsystems' | 'connected_services';
export type ExtensionDimensionalReadiness =
  | 'ready'
  | 'disabled'
  | 'pending_restart'
  | 'credential_missing'
  | 'credential_inactive';
export type ExtensionCredentialStatus = 'not_required' | 'active' | 'missing' | 'inactive';

export interface UnifiedExtensionServiceStatus {
  kind: ExtensionKind;
  id: string;
  title: string;
  enabled: boolean;
  tier: ExtensionTier;
  pendingRestart: boolean;
  serviceGroup: ExtensionServiceGroup;
  readiness: ExtensionDimensionalReadiness;
  credentialStatus: ExtensionCredentialStatus;
  credentialRef?: string;
  webhookConfigured?: boolean;
  repairHint?: string;
}

function serviceGroupForKind(kind: ExtensionKind): ExtensionServiceGroup {
  if (kind === 'component') return 'presentation';
  if (kind === 'subsystem') return 'embedded_subsystems';
  return 'connected_services';
}

export function listUnifiedExtensionServiceStatuses(
  controllerHome?: string,
  filter?: { kind?: ExtensionKind; id?: string },
): UnifiedExtensionServiceStatus[] {
  const entries = listExtensions(controllerHome).filter((entry) => {
    if (filter?.kind && entry.kind !== filter.kind) return false;
    if (filter?.id && entry.id !== filter.id) return false;
    return true;
  });

  const brokeredByRef = new Map<string, BrokeredCredentialConnectionMetadata>();
  if (controllerHome?.trim()) {
    try {
      for (const conn of listBrokeredCredentialConnections(controllerHome, { includeInactive: true })) {
        brokeredByRef.set(conn.credentialRef, conn);
      }
    } catch {
      // No control-plane DB initialized yet; treat as no enrolled credentials.
    }
  }

  return entries.map((entry) => {
    const base: UnifiedExtensionServiceStatus = {
      kind: entry.kind,
      id: entry.id,
      title: entry.title,
      enabled: entry.enabled,
      tier: entry.tier,
      pendingRestart: entry.pendingRestart,
      serviceGroup: serviceGroupForKind(entry.kind),
      readiness: entry.enabled ? (entry.pendingRestart ? 'pending_restart' : 'ready') : 'disabled',
      credentialStatus: 'not_required',
    };

    if (entry.kind === 'plugin') {
      const manifest = getUserPlugin(entry.id, controllerHome);
      if (manifest) {
        base.webhookConfigured = Boolean(manifest.webhook);
        const credRef = manifest.credentialRef?.trim();
        if (credRef) {
          base.credentialRef = credRef;
          const binding = brokeredByRef.get(credRef);
          if (!binding) {
            base.credentialStatus = 'missing';
          } else if (binding.status === 'active') {
            base.credentialStatus = 'active';
          } else {
            base.credentialStatus = 'inactive';
          }
        }
        if (!entry.enabled) {
          base.readiness = 'disabled';
        } else if (entry.pendingRestart) {
          base.readiness = 'pending_restart';
          base.repairHint = `Restart Forge runtime to activate tier2 plugin "${entry.id}".`;
        } else if (base.credentialStatus === 'missing') {
          base.readiness = 'credential_missing';
          const originHint = manifest.allowedOrigins?.[0] ?? 'target origin';
          base.repairHint = `Enroll brokered credential "${base.credentialRef}" for ${originHint}.`;
        } else if (base.credentialStatus === 'inactive') {
          base.readiness = 'credential_inactive';
          base.repairHint = `Re-authorize or refresh expired/revoked credential "${base.credentialRef}".`;
        }
      }
    } else if (entry.enabled && entry.pendingRestart) {
      base.repairHint = `Restart Forge runtime to activate tier2 ${entry.kind} "${entry.id}".`;
    }

    return base;
  });
}
