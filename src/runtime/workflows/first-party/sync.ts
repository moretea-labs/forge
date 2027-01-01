import { readWorkflowRegistryEntry } from '../../control-plane/persistence/workflow-registry-store';
import { clearWorkflowUninstallTombstone, readWorkflowUninstallTombstone } from '../package-uninstall';
import { AGENTMAIL_EVENT_WORKFLOW_ID, ensureAgentMailEventWorkflowInstalled } from './agentmail-event';
import {
  ensureReleaseGrowthWorkflowInstalled,
  RELEASE_GROWTH_WORKFLOW_IDS,
  X_EFFECT_WORKFLOW_IDS,
} from './release-growth';

export const FIRST_PARTY_WORKFLOW_IDS = [
  AGENTMAIL_EVENT_WORKFLOW_ID,
  RELEASE_GROWTH_WORKFLOW_IDS.releaseObservation,
  RELEASE_GROWTH_WORKFLOW_IDS.postMetrics,
  X_EFFECT_WORKFLOW_IDS.publishPost,
  X_EFFECT_WORKFLOW_IDS.replyToComment,
] as const;

export interface FirstPartyWorkflowSyncEntry {
  workflowId: string;
  version: string;
  revision: number;
  status: string;
  bindingCount: number;
}

export interface FirstPartyWorkflowSyncOptions {
  reinstallUninstalled?: boolean;
}

export interface FirstPartyWorkflowSyncResult {
  controllerHome: string;
  installed: FirstPartyWorkflowSyncEntry[];
  skippedUninstalled: string[];
}

function shouldSkipUninstalled(
  controllerHome: string,
  workflowId: string,
  options?: FirstPartyWorkflowSyncOptions,
): boolean {
  const scope = { kind: 'controller' } as const;
  if (readWorkflowRegistryEntry(controllerHome, scope, workflowId)) return false;
  if (!readWorkflowUninstallTombstone(controllerHome, scope, workflowId)) return false;
  if (options?.reinstallUninstalled) {
    clearWorkflowUninstallTombstone(controllerHome, scope, workflowId);
    return false;
  }
  return true;
}

/**
 * Idempotently installs or upgrades all first-party release-growth and AgentMail
 * workflows on the given controller home, preserving inactive status and
 * skipping workflows explicitly uninstalled by the user unless
 * `reinstallUninstalled: true` is passed.
 */
export function ensureAllFirstPartyWorkflowsInstalled(
  controllerHome: string,
  options?: FirstPartyWorkflowSyncOptions,
): FirstPartyWorkflowSyncResult {
  const installed: FirstPartyWorkflowSyncEntry[] = [];
  const skippedUninstalled: string[] = [];

  if (shouldSkipUninstalled(controllerHome, AGENTMAIL_EVENT_WORKFLOW_ID, options)) {
    skippedUninstalled.push(AGENTMAIL_EVENT_WORKFLOW_ID);
  } else {
    const agentMail = ensureAgentMailEventWorkflowInstalled(controllerHome);
    installed.push({
      workflowId: agentMail.value.workflowId,
      version: agentMail.value.version,
      revision: agentMail.revision,
      status: agentMail.value.status,
      bindingCount: agentMail.value.bindings.length,
    });
  }

  const releaseGrowthIds = [
    RELEASE_GROWTH_WORKFLOW_IDS.releaseObservation,
    RELEASE_GROWTH_WORKFLOW_IDS.postMetrics,
    X_EFFECT_WORKFLOW_IDS.publishPost,
    X_EFFECT_WORKFLOW_IDS.replyToComment,
  ];
  for (const workflowId of releaseGrowthIds) {
    if (shouldSkipUninstalled(controllerHome, workflowId, options)) {
      skippedUninstalled.push(workflowId);
      continue;
    }
    const entry = ensureReleaseGrowthWorkflowInstalled(controllerHome, workflowId);
    installed.push({
      workflowId: entry.value.workflowId,
      version: entry.value.version,
      revision: entry.revision,
      status: entry.value.status,
      bindingCount: entry.value.bindings.length,
    });
  }

  return { controllerHome, installed, skippedUninstalled };
}
