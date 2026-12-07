import type { ExecutionJobOrigin, ResourceClaimMode } from '../execution/jobs/types';

export type AssistantPluginLifecycleState = 'enabled' | 'disabled' | 'degraded' | 'error';
export type AssistantPluginHealthState = 'ready' | 'disabled' | 'degraded' | 'error';
export type AssistantPluginInstallationReadiness = 'installed' | 'enabled' | 'disabled' | 'not_installed';
export type AssistantPluginProviderReadiness = 'ready' | 'degraded' | 'unprobed' | 'error';
export type AssistantPluginAuthorizationReadiness = 'ready' | 'expired' | 'required' | 'not_required' | 'unverified';
export type AssistantPluginResourceReadiness = 'online' | 'offline' | 'n/a' | 'unprobed';
export type AssistantPluginReadinessFailureKind =
  | 'none'
  | 'unprobed'
  | 'disabled'
  | 'authorization_required'
  | 'authorization_expired'
  | 'resource_offline'
  | 'provider_failure';

export interface AssistantPluginReadinessDimensions {
  installation: AssistantPluginInstallationReadiness;
  provider: AssistantPluginProviderReadiness;
  authorization: AssistantPluginAuthorizationReadiness;
  resource: AssistantPluginResourceReadiness;
  failureKind: AssistantPluginReadinessFailureKind;
  summaryReason?: string;
  freshness: {
    checkedAt: string;
    ttlMs: number;
    stale: boolean;
    source: 'discovery' | 'cache' | 'live_probe';
  };
  circuitBreaker?: {
    state: 'closed' | 'open' | 'half_open';
    consecutiveFailures: number;
    nextRetryAt?: string;
  };
  actionReadiness?: Record<
    string,
    {
      state: 'ready' | 'degraded' | 'unprobed' | 'blocked';
      reason?: string;
      targetId?: string;
    }
  >;
}
export type AssistantPluginActionRisk = 'readonly' | 'workspace_write' | 'remote_write' | 'destructive';
export type AssistantPluginActionConfirmation = 'none' | 'authorization' | 'strong_confirmation';
export type AssistantPluginForegroundEffect = 'none' | 'possible' | 'required';
export type AssistantPluginResource = 'repo-state' | 'remote' | 'git-refs' | 'provider-state';

export interface AssistantPluginAuthorizationTarget {
  /** Stable provider resource class, for example ios-physical-device. */
  kind: string;
  /** Stable exact provider identity. Ephemeral request/session ids must never be used here. */
  id: string;
  /** Optional provider identity fence. A changed fingerprint invalidates reuse. */
  identityFingerprint?: string;
}

export interface AssistantPluginAuthorizationContext {
  target: AssistantPluginAuthorizationTarget;
  /** Optional grant lifetime. The grant authority applies its own upper bound. */
  expiresInMinutes?: number;
}

export interface AssistantPluginPermissionScope {
  scope: string;
  mode: 'read' | 'write';
  description: string;
  granted: boolean;
  required: boolean;
}

export interface AssistantPluginCapability {
  capabilityId: string;
  title: string;
  description: string;
  scopes: string[];
  actions: string[];
}

export interface AssistantPluginActionResourceClaim {
  resource: AssistantPluginResource;
  mode: ResourceClaimMode;
}

export interface AssistantPluginActionDescriptor {
  actionId: string;
  title: string;
  description: string;
  readOnly: boolean;
  risk: AssistantPluginActionRisk;
  confirmation: AssistantPluginActionConfirmation;
  /** Requires an existing explicit reusable grant; this action cannot implicitly create its own grant. */
  requiresExplicitCapabilityGrant?: boolean;
  requiredConfirmationText?: string;
  defaultTimeoutMs: number;
  cancellable: boolean;
  idempotent: boolean;
  /**
   * Marks whether a successful remote-write action is intermediate provider work
   * or authoritative remote-effect completion for Process/request reconciliation.
   * Work attribution is retired; this flag never binds a Work identity.
   */
  remoteEffectCompletion?: 'intermediate' | 'terminal';
  executionMode?: 'runtime' | 'lightweight_process' | 'direct_non_persistent';
  foregroundEffect?: AssistantPluginForegroundEffect;
  scopes: string[];
  resourceClaims: AssistantPluginActionResourceClaim[];
  argumentsSchema: Record<string, unknown>;
}

export interface AssistantPluginHealth {
  state: AssistantPluginHealthState;
  checkedAt: string;
  ready: boolean;
  probed: boolean;
  errors: string[];
  warnings: string[];
  details?: Record<string, unknown>;
}

export type AssistantPluginEventDeliveryMode = 'push' | 'webhook' | 'deterministic_poll' | 'internal_transition';

export interface AssistantPluginEventSourceDescriptor {
  source: string;
  provider: string;
  eventTypes: string[];
  deliveryMode: AssistantPluginEventDeliveryMode;
  requiredScopes: string[];
  supportsCheckpoint: boolean;
}

export interface AssistantPluginManifest {
  schemaVersion: 1;
  manifestVersion: 1;
  revision: number;
  pluginId: string;
  provider: string;
  displayName: string;
  pluginVersion: string;
  authority: {
    strategy: 'derived';
    duplicateStateAllowed: false;
    sourceOfTruth: string[];
  };
  /**
   * A temporary transport projection. It is descriptive only: the replacement
   * owner remains the sole execution and persistence authority.
   */
  compatibility?: {
    replacementOwner: string;
    boundedConsumers: Array<{
      surface: 'plugin_action_execute';
      pluginId: string;
      actionIds: string[];
    }>;
    removalCondition: {
      kind: 'no_supported_frozen_contract_actions';
      surface: 'plugin_action_execute';
      pluginId: string;
      actionIds: string[];
    };
  };
  enabled: boolean;
  lifecycle: {
    state: AssistantPluginLifecycleState;
    reason?: string;
  };
  health: AssistantPluginHealth;
  readiness?: AssistantPluginReadinessDimensions;
  permissions: AssistantPluginPermissionScope[];
  capabilities: AssistantPluginCapability[];
  actions: AssistantPluginActionDescriptor[];
  eventSources?: AssistantPluginEventSourceDescriptor[];
  updatedAt: string;
}

export interface AssistantPluginRegistryIndexEntry {
  pluginId: string;
  provider: string;
  displayName: string;
  enabled: boolean;
  lifecycleState: AssistantPluginLifecycleState;
  healthState: AssistantPluginHealthState;
  revision: number;
  manifestPath: string;
  updatedAt: string;
}

export interface AssistantPluginRegistryIndex {
  schemaVersion: 1;
  updatedAt: string;
  plugins: AssistantPluginRegistryIndexEntry[];
}

export interface AssistantPluginActionRequest {
  pluginId: string;
  actionId: string;
  requestId: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Exact reusable grants bound to the Workflow asset. Never accepts grant contents. */
  authorizationGrantRefs?: readonly string[];
  confirmAuthorization?: boolean;
  confirmationText?: string;
  origin: ExecutionJobOrigin;
}

export interface GitHubIssueSyncPort {
  publishIssue(repoRoot: string, issueId: string): object | Promise<object>;
  refreshIssue(repoRoot: string, issueId: string): object | Promise<object>;
  closeIssue(repoRoot: string, issueId: string): object | Promise<object>;
}

/** In-memory effect dependencies supplied by the CLI composition root; never persisted in requests or receipts. */
export interface AssistantPluginActionExecutionPorts {
  githubIssueSync?: GitHubIssueSyncPort;
}

export interface AssistantPluginActionExecutionInput {
  controllerHome: string;
  /** Explicit per-invocation authorization for protected plugin actions. */
  confirmAuthorization?: boolean;
  repoId: string;
  repoRoot: string;
  executionPorts?: AssistantPluginActionExecutionPorts;
  pluginId: string;
  actionId: string;
  requestId: string;
  args: Record<string, unknown>;
  origin: ExecutionJobOrigin;
  jobId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Exact reusable grants bound to the Workflow asset. Never accepts grant contents. */
  authorizationGrantRefs?: readonly string[];
  /** Exact authorization target approved for this invocation after grant/host-policy resolution. */
  authorizedTarget?: AssistantPluginAuthorizationTarget;
  /** Internal absolute request deadline; propagated only across nested adapter actions. */
  deadlineAtMs?: number;
  /** Internal proof that this exact adapter instance just built and validated the live provider manifest. */
  providerIdentityPrevalidated?: boolean;
}

export type AssistantPluginScope = 'repository' | 'controller';
export type AssistantPluginExposure = 'product' | 'internal';

export interface AssistantPluginBuildContext {
  controllerHome: string;
  repoId: string;
  repoRoot: string;
  controllerScoped: boolean;
}

export interface AssistantPluginAdapter {
  pluginId: string;
  scope?: AssistantPluginScope;
  /**
   * A controller-scoped adapter that still exposes repository-bound actions
   * (for example computer's physical_device_* iPhone surface) keeps its
   * repository manifest surface: repository-scoped manifest reads and action
   * execution resolve the repository build instead of being diverted to the
   * controller-global manifest, and the controller migration must not retire
   * its per-repository manifest projections.
   */
  repositorySurface?: boolean;
  /** Internal adapters remain exactly addressable by trusted composition but are omitted from normal user-facing plugin listings. */
  exposure?: AssistantPluginExposure;
  buildManifest(
    previousRevision?: number,
    previousUpdatedAt?: string,
    repoRoot?: string,
    context?: AssistantPluginBuildContext,
  ): AssistantPluginManifest;
  /**
   * Optional non-probing manifest for intent/schema discovery. It describes
   * the current action contract but is never provider-readiness evidence.
   */
  buildDiscoveryManifest?(
    previousRevision?: number,
    previousUpdatedAt?: string,
    repoRoot?: string,
    context?: AssistantPluginBuildContext,
  ): AssistantPluginManifest;
  /** Pure plugin-owned schema conversion/validation; the config store alone commits migrated bytes. */
  normalizeLegacyConfig?(raw: unknown): object;
  /** Resolve an exact stable resource identity for reusable authorization-class actions. */
  resolveAuthorizationContext?(
    input: AssistantPluginActionExecutionInput,
  ): Promise<AssistantPluginAuthorizationContext | undefined>;
  executeAction(input: AssistantPluginActionExecutionInput): Promise<Record<string, unknown>>;
  /** Defaults to true. External providers can defer routine health refresh until the normal manifest cache expires. */
  shouldRefreshManifestAfterAction?(actionId: string): boolean;
  /** Other plugin manifests whose canonical authority changed as a side effect of this action. */
  affectedPluginIdsAfterAction?(actionId: string, result: Record<string, unknown>): string[];
}
