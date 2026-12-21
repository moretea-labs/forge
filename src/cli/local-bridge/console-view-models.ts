/** Plain-language view models for the Execution Assistant Console. */

export type PlainStatusTone = 'green' | 'amber' | 'red' | 'blue' | 'gray';

/** Canonical backend-to-client i18n reference; clients localize via key+params and fall back to text labels. */
export interface LocalizedTextRef {
  key: string;
  params?: Record<string, string | number | boolean>;
}

export interface SuggestedActionViewModel {
  id: string;
  label: string;
  kind:
    | 'continue'
    | 'verify'
    | 'finalize'
    | 'stop'
    | 'delegate'
    | 'repair'
    | 'resolve'
    | 'dismiss'
    | 'open'
    | 'diagnose'
    | 'other';
  tool?: string;
  operation?: string;
  payload?: Record<string, unknown>;
  primary?: boolean;
}

export interface VerificationViewModel {
  label: string;
  tone: PlainStatusTone;
  outcome?: string;
  checkLabel?: string;
  isAcceptanceFailure: boolean;
  isInfrastructureIssue: boolean;
  summary: string;
}

export interface HandoffDecisionViewModel {
  type: 'approval' | 'authorization' | 'review' | 'clarification';
  typeLabel: string;
  typeLabelKey?: string;
  requestedAction: string;
  necessityLabel: string;
  necessityLabelKey?: string;
  necessityExplanation: string;
  necessityExplanationKey?: string;
  impact: string;
  impactKey?: string;
  afterApproval: string;
  afterApprovalKey?: string;
  ifRejected: string;
  ifRejectedKey?: string;
  canApproveAndContinue: boolean;
  primaryActionLabel: string;
  primaryActionLabelKey?: string;
}

export interface HandoffCardViewModel {
  id: string;
  title: string;
  reason: string;
  recommendedDecision: string;
  continuationPrompt: string;
  severityLabel: string;
  severityLabelKey?: string;
  tone: PlainStatusTone;
  statusLabel: string;
  statusLabelKey?: string;
  workTitle?: string;
  attemptedActions: string[];
  evidenceLabels: string[];
  suggestedActions: SuggestedActionViewModel[];
  decision: HandoffDecisionViewModel;
  /** Advanced only */
  advanced?: {
    handoffId: string;
    creationReason?: string;
  };
}

export interface ChangedFileEntryViewModel {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'unknown';
  statusLabel: string;
  statusLabelKey?: string;
}

export interface ChangedFilesSummaryViewModel {
  total: number;
  modified: number;
  added: number;
  deleted: number;
  files: ChangedFileEntryViewModel[];
  summaryLabel: string;
  summaryLabelKey?: string;
  summaryLabelParams?: Record<string, string | number | boolean>;
}

export interface ConsoleErrorViewModel {
  errorClass:
    | 'controller_unavailable'
    | 'connector_stale'
    | 'infrastructure_failure'
    | 'acceptance_failure'
    | 'invalid_check_id'
    | 'approval_required'
    | 'handoff_required'
    | 'timeout'
    | 'policy_denied'
    | 'not_found'
    | 'unknown_failure';
  title: string;
  titleKey?: string;
  explanation: string;
  explanationKey?: string;
  detailText?: string;
  nextActions: string[];
  nextActionKeys?: string[];
}

export interface ConnectorFreshnessViewModel {
  status:
    | 'local_mcp_updated'
    | 'local_mcp_missing_facade'
    | 'chatgpt_snapshot_missing_facade'
    | 'unable_to_verify_chatgpt_snapshot'
    | 'stale_fingerprint'
    | 'connector_mismatch'
    | 'unknown';
  severity: 'ok' | 'info' | 'warning' | 'error';
  summary: string;
  expectedFacadeTools: string[];
  missingLocalTools: string[];
  missingConnectorTools: string[];
  restartRecommended: boolean;
  reconnectRecommended: boolean;
  howToFix: string[];
  suggestedActions: string[];
  diagnosticScope?: 'local_registry';
  localRegistryVerified?: boolean;
  connectorCallability?: 'unverified' | 'verified' | 'mismatch';
  connectorMismatch?: { toolName: string; errorCode?: string; message: string };
}

export interface SystemReadinessViewModel {
  state: 'ready' | 'needs_setup' | 'blocked';
  stateKey?: string;
  label: string;
  labelKey?: string;
  headline: string;
  headlineKey?: string;
  description: string;
  descriptionKey?: string;
  connectorLabel: string;
  connectorTone: PlainStatusTone;
  pendingHandoffCount: number;
  /** Normalized connector freshness; distinguishes local MCP vs ChatGPT snapshot. */
  connectorFreshness?: ConnectorFreshnessViewModel;
  sections: Array<{
    id: string;
    title: string;
    titleKey?: string;
    statusLabel: string;
    statusKey?: string;
    tone: PlainStatusTone;
    detail: string;
    detailParams?: Record<string, string | number | boolean>;
  }>;
  selfHealing?: {
    dryRun: boolean;
    issueCount: number;
    summary: string;
    actions: SuggestedActionViewModel[];
  };
}

export interface RepositoryCardViewModel {
  id: string;
  name: string;
  path: string;
  statusLabel: string;
  statusLabelKey?: string;
  tone: PlainStatusTone;
  current: boolean;
  branchLabel?: string;
  dirtyLabel?: string;
  dirtyLabelKey?: string;
  readinessLabel?: string;
  readinessLabelKey?: string;
  advanced?: {
    repoId: string;
    remote?: string;
    defaultBranch?: string;
    checkoutId?: string;
  };
}

export interface PluginActionViewModel {
  id: string;
  title: string;
  description: string;
  risk: string;
  riskLabel: string;
  riskLabelKey?: string;
  readOnly: boolean;
  confirmation: string;
  confirmationLabel: string;
  confirmationLabelKey?: string;
  canPreview: boolean;
  requiredConfirmationText?: string;
}

export interface PluginCardViewModel {
  id: string;
  name: string;
  provider: string;
  status: 'ready' | 'authorization_required' | 'failed' | 'disabled' | 'needs_setup';
  statusLabel: string;
  statusLabelKey?: string;
  tone: PlainStatusTone;
  enabled: boolean;
  actionCount: number;
  description: string;
  descriptionKey?: string;
  descriptionParams?: Record<string, string | number | boolean>;
  nextStep: string;
  nextStepKey?: string;
  healthLabel: string;
  lifecycleLabel: string;
  capabilityLabels: string[];
  actions: PluginActionViewModel[];
  warnings: string[];
  advanced?: {
    pluginId: string;
    provider: string;
    revision?: number;
  };
}

export interface PluginSummaryViewModel {
  ready: number;
  total: number;
  needsAttention: number;
  lines: string[];
}

export interface AccessStateViewModel {
  configuredAccessMode: 'request' | 'full_access';
  configuredAccessModeLabel: string;
  effectiveAccessMode: 'request' | 'full_access';
  effectiveAccessModeLabel: string;
  effectiveToolset: 'full';
  exposureRevision: number;
  lastAppliedAt?: string;
  source: string;
  reconnectRequired: boolean;
  schemaRefreshRequired: boolean;
  toolSchemaStable: boolean;
  restartRequired: boolean;
  repositoryPolicyMode: 'request' | 'full_access';
  repositoryPolicyLabel: string;
  toolGroups: string[];
}

export interface CommandCenterViewModel {
  schemaVersion: 1;
  generatedAt: string;
  accessMode: 'request' | 'full_access';
  accessModeLabel: string;
  accessModeDescription: string;
  access: AccessStateViewModel;
  readiness: SystemReadinessViewModel;
  currentRepository?: RepositoryCardViewModel;
  repositories: RepositoryCardViewModel[];
  handoffs: HandoffCardViewModel[];
  /** Assistant/plugin capabilities available to the controller (not the primary workflow). */
  pluginSummary: PluginSummaryViewModel;
  plugins: PluginCardViewModel[];
  warnings: string[];
  /** Setup guidance when no usable repository is selected. */
  setupGuide?: {
    needed: boolean;
    title: string;
    body: string;
    actionLabel: string;
  };
}
