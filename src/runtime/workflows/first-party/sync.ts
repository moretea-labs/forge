import {
  AGENTMAIL_EVENT_WORKFLOW_ID,
  ensureAgentMailEventWorkflowInstalled,
} from './agentmail-event';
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

export interface FirstPartyWorkflowSyncResult {
  controllerHome: string;
  installed: FirstPartyWorkflowSyncEntry[];
}

/**
 * Idempotently installs or upgrades all first-party release-growth and AgentMail
 * workflows on the given controller home, preserving existing registry semantics.
 */
export function ensureAllFirstPartyWorkflowsInstalled(
  controllerHome: string,
): FirstPartyWorkflowSyncResult {
  const installed: FirstPartyWorkflowSyncEntry[] = [];

  const agentMail = ensureAgentMailEventWorkflowInstalled(controllerHome);
  installed.push({
    workflowId: agentMail.value.workflowId,
    version: agentMail.value.version,
    revision: agentMail.revision,
    status: agentMail.value.status,
    bindingCount: agentMail.value.bindings.length,
  });

  const releaseGrowthIds = [
    RELEASE_GROWTH_WORKFLOW_IDS.releaseObservation,
    RELEASE_GROWTH_WORKFLOW_IDS.postMetrics,
    X_EFFECT_WORKFLOW_IDS.publishPost,
    X_EFFECT_WORKFLOW_IDS.replyToComment,
  ];
  for (const workflowId of releaseGrowthIds) {
    const entry = ensureReleaseGrowthWorkflowInstalled(controllerHome, workflowId);
    installed.push({
      workflowId: entry.value.workflowId,
      version: entry.value.version,
      revision: entry.revision,
      status: entry.value.status,
      bindingCount: entry.value.bindings.length,
    });
  }

  return { controllerHome, installed };
}
