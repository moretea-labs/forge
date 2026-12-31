export type BotDispatchLane =
  | 'release'
  | 'triage'
  | 'discover'
  | 'implement'
  | 'verify'
  | 'backfill'
  | 'growth'
  | 'assistant';

export type BotResourceProfile = 'heavy_local' | 'light_write' | 'zero_build_readonly';

export interface HostResourceSnapshot {
  loadPerCore: number;
  freeMemoryRatio: number;
  heavyLocalBusy: boolean;
  writePressureHigh: boolean;
  reason?: string;
}

export type BotPlaybookWorkMode =
  | 'discover'
  | 'design'
  | 'triage'
  | 'implement'
  | 'verify'
  | 'release'
  | 'grow_learn'
  | 'grow_act'
  | 'maintain'
  | 'custom';

export type BotPlaybookEffectClass = 'readonly' | 'workspace_write' | 'remote_write';
export type BotPlaybookResourceProfile = BotResourceProfile;
export type DelegationEffectCeiling = BotPlaybookEffectClass;
export type DelegationAutonomyMode = 'supervised' | 'bounded_auto' | 'full_delegation';

export interface BotDelegationGrowthPolicy {
  allowExternalPublish?: boolean;
  maxDailyExternalActions?: number;
  requireTemplateReview?: boolean;
}

export interface BotDelegationAutopilotPolicy {
  enabled: boolean;
  defaultModel?: string;
  maxTurns: number;
  maxToolCalls: number;
  maxTotalTokens: number;
  minPriority: 'all' | 'high' | 'urgent';
}

export interface BotDelegationEnvelope {
  mode: DelegationAutonomyMode;
  maxEffectClass: DelegationEffectCeiling;
  allowedPlaybooks?: string[];
  deniedPlaybooks?: string[];
  allowParallelUnits?: boolean;
  maxParallelUnits?: number;
  releasePolicy?: BotReleaseSubmitPolicy;
  growthPolicy?: BotDelegationGrowthPolicy;
  autopilotPolicy?: BotDelegationAutopilotPolicy;
  escalationTriggers?: string[];
  expiresAt?: string;
  updatedAt?: string;
}

export type BotPhaseWritePolicy = 'readonly' | 'scoped' | 'open';

export type BotEnforcementMode = 'off' | 'advisory' | 'strict';

export type BotWorkflowMode = 'build' | 'harden' | 'release_lock';

export type BotProjectStage = 'build' | 'harden' | 'release_converge' | 'discovery' | 'beta_hardening' | 'maintenance';

export type BotReleaseSubmitPolicy = 'manual_only' | 'auto_testflight' | 'auto_submit_patch';

export interface BotStageTransitionSuggestion {
  targetStage: BotProjectStage;
  reason: string;
}

export interface BotJourneyCoverageEntry {
  journey: string;
  label?: string;
  lastAuditedAt?: string;
  lastDeliveredVersion?: string;
}

export interface BotReleaseFacts {
  version?: string;
  build?: string;
  status?: string;
  source?: string;
  observedAt?: string;
}

export interface BotRepoPolicy {
  repoId: string;
  enforcementMode: BotEnforcementMode;
  defaultBotId?: string;
  stage?: BotProjectStage;
  autoTransition?: boolean;
  releaseSubmitPolicy?: BotReleaseSubmitPolicy;
  focusScopes?: string[];
  wipCap?: number;
  /** Backpressure cap applied ONLY to bot_discovery items; never throttles user or acceptance_blocker items. */
  discoveryBacklogCap?: number;
  /** Anti-local-bias product journey coverage map; scheduler picks the stalest journey for discovery. */
  journeyCoverage?: BotJourneyCoverageEntry[];
  stageDirective?: string;
  releaseRequirementId?: string;
  releaseBugIds?: string[];
  releaseTaskIds?: string[];
  /** Optional objective release facts reported by plugins/models so orchestration can detect stale release locks. */
  releaseFacts?: BotReleaseFacts;
  /** Unified Delegation Envelope governing autonomous effect ceiling, parallelism, release, growth, and autopilot budget. */
  delegationEnvelope?: BotDelegationEnvelope;
  updatedAt: string;
}

export type BotTier = 'assistant' | 'specialist';

export type BotLifecycle = 'ephemeral' | 'reusable' | 'pinned' | 'archived';

export interface BotPhaseExitGate {
  requireSelectedRequirement?: boolean;
  requiredArtifactKeys?: string[];
  requireEvidenceRefs?: boolean;
  requireVerifiedEvidence?: boolean;
  denyPathPatterns?: string[];
}

export interface BotFocusPathRule {
  focusTag: string;
  pathPatterns: string[];
}

export interface BotPhaseAdaptiveBudget {
  hardMaxTurns?: number;
  hardMaxMinutes?: number;
  extendTurnsOnProgress?: number;
  extendMinutesOnProgress?: number;
  penaltyTurnsOnSpin?: number;
  scopeScaleByAllowedPaths?: boolean;
}

export interface BotCycleStats {
  completedCycles: number;
  cleanCycles: number;
  spinCycles: number;
}

export interface BotCadencePhase {
  id: string;
  title: string;
  objective: string;
  exitCriteria?: string[];
  allowedFocus?: string[];
  writePolicy?: BotPhaseWritePolicy;
  exitGate?: BotPhaseExitGate;
  adaptiveBudget?: BotPhaseAdaptiveBudget;
  maxTurns?: number;
  maxMinutes?: number;
}

export interface BotAntiSpinPolicy {
  maxConsecutiveSameTargetTurns?: number;
  maxConsecutiveSameFocusTurns?: number;
  maxConsecutiveNoProgressTurns?: number;
  requireRequirementProgress?: boolean;
  sampleRepoGitTargets?: boolean;
  autoFocusRules?: BotFocusPathRule[];
}

export interface BotCadencePolicy {
  schemaVersion: 2;
  phases: BotCadencePhase[];
  cadenceIntervalMinutes?: number;
  antiSpin?: BotAntiSpinPolicy;
}

export interface BotEvolutionPolicy {
  /** Consecutive post-evolution failures before auto-rollback. 0 disables auto-rollback. Default: 2. */
  autoRollbackAfterFailures?: number;
  /** Maximum evolution snapshots retained. Default: 5 (1..20). */
  maxSnapshots?: number;
  /** Idle days before reusable specialist is archived by GC. Default: 30 (1..365). */
  archiveAfterDays?: number;
}

export interface BotEvolutionSnapshot {
  revision: number;
  recordedAt: string;
  summary: string;
  systemInstructions?: string;
  cadencePolicy?: BotCadencePolicy;
}

export interface BotEvolutionState {
  uses: number;
  cleanPasses: number;
  failures: number;
  consecutiveFailures: number;
  failuresSinceEvolution?: number;
  passRate: number;
  lastUsedAt?: string;
  lastEvolvedAt?: string;
  lastEvolutionSummary?: string;
  locked: boolean;
  policy?: BotEvolutionPolicy;
  snapshots: BotEvolutionSnapshot[];
}

export interface BotExecutionProfile {
  schemaVersion: 2;
  botId: string;
  name: string;
  tier: BotTier;
  parentBotId?: string;
  lifecycle: BotLifecycle;
  ttlHours?: number;
  roleSummary?: string;
  systemInstructions?: string;
  defaultRepoId?: string;
  boundWorkspaceIds?: string[];
  /** Pluggable playbook IDs or work modes this Bot can execute (replaces hardcoded role IDs). */
  playbooks?: string[];
  workflowId?: string;
  cadencePolicy?: BotCadencePolicy;
  evolution: BotEvolutionState;
  metadata?: Record<string, unknown>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface BotProfilesStoreFile {
  schemaVersion: 2;
  updatedAt: string;
  profiles: Record<string, BotExecutionProfile>;
  repoPolicies?: Record<string, BotRepoPolicy>;
}

export type BotShiftReason =
  | 'turn_budget_exhausted'
  | 'time_budget_exhausted'
  | 'cadence_interval_elapsed'
  | 'anti_spin_triggered'
  | 'schedule_tick'
  | 'manual';

export interface BotSessionTurnRecord {
  turnNumber: number;
  recordedAt: string;
  phaseId: string;
  summary: string;
  focusTag?: string;
  inferredFocusTag?: string;
  selectedRequirementId?: string;
  touchedTargets: string[];
  observedGitTargets?: string[];
  closedRequirementIds: string[];
  evidenceRefs?: string[];
  verifiedEvidenceRefs?: string[];
  artifacts?: Record<string, string>;
  gateViolations?: string[];
  shiftedToPhaseId?: string;
  shiftReason?: BotShiftReason;
}

export interface BotSessionShiftRecord {
  shiftedAt: string;
  fromPhaseId: string;
  toPhaseId: string;
  reason: BotShiftReason;
  note?: string;
}

export interface BotMutationReceipt {
  path: string;
  operation: 'direct_edit' | 'execute_command';
  recordedAt: string;
}

export interface BotSteeringNote {
  noteId: string;
  text: string;
  source: 'user' | 'operator' | 'system';
  createdAt: string;
  acknowledgedAt?: string | null;
}

export interface BotSessionRun {
  schemaVersion: 2;
  runId: string;
  botId: string;
  parentRunId?: string | null;
  repoId?: string;
  workflowId?: string;
  status: 'active' | 'completed';
  activePhaseIndex: number;
  activePhaseId: string | null;
  activeRequirementId?: string | null;
  allowedPaths?: string[];
  phaseArtifacts?: Record<string, Record<string, string>>;
  handoffFromRunId?: string | null;
  handoffNote?: string | null;
  blockedReason?: BotShiftReason | null;
  lastGitMtimes?: Record<string, number>;
  recordedMutations?: BotMutationReceipt[];
  phaseStartedAt: string;
  phaseEvidenceSince?: string;
  lastShiftAt: string;
  phaseTurns: number;
  totalTurns: number;
  adaptiveBonusTurns?: number;
  adaptiveBonusMinutes?: number;
  adaptivePenaltyTurns?: number;
  adaptiveReason?: string | null;
  cycleStats?: BotCycleStats;
  consecutiveSameTargetTurns: number;
  consecutiveSameFocusTurns: number;
  consecutiveNoProgressTurns: number;
  lastTargets: string[];
  lastFocusTag?: string | null;
  lastReview?: {
    sourcePhaseId: string;
    verdict?: string;
    discoveredIssues: string;
    requirementId?: string | null;
    recordedAt?: string;
  } | null;
  turns: BotSessionTurnRecord[];
  shifts: BotSessionShiftRecord[];
  steeringNotes?: BotSteeringNote[];
  completedAt?: string;
  completionSummary?: string;
  outcome?: 'clean' | 'failed' | 'cancelled';
  createdAt: string;
  updatedAt: string;
}

export type BotDispatchHintMode = 'implement' | 'audit' | 'design' | 'review' | 'close_verified' | 'handoff';

export interface BotDispatchHint {
  mode: BotDispatchHintMode;
  prefix: '当前重点' | '上轮已验证';
  summary: string | null;
  directives: string[];
  reverifyLoopDetected: boolean;
  readonlyStreak: number;
}

export interface BotSessionDirective {
  phaseId: string;
  phaseIndex: number;
  phaseCount: number;
  activeRequirementId: string | null;
  title: string;
  objective: string;
  exitCriteria: string[];
  allowedFocus: string[];
  writePolicy: BotPhaseWritePolicy;
  exitGate: BotPhaseExitGate | null;
  allowedPaths: string[];
  recordedArtifactKeys: string[];
  missingArtifactKeys: string[];
  phaseTurns: number;
  maxTurns: number | null;
  effectiveMaxTurns: number | null;
  remainingTurns: number | null;
  elapsedMinutes: number;
  maxMinutes: number | null;
  effectiveMaxMinutes: number | null;
  cadenceIntervalMinutes: number | null;
  remainingMinutes: number | null;
  adaptiveBudgetDelta: number;
  adaptiveReason: string | null;
  consecutiveSameTargetTurns: number;
  consecutiveSameFocusTurns: number;
  consecutiveNoProgressTurns: number;
  lastFocusTag: string | null;
  lastShiftReason: BotShiftReason | null;
  blockedReason: BotShiftReason | null;
  deliveryLocked: boolean;
  shiftRequired: boolean;
  shiftReason: BotShiftReason | null;
  nextPhaseId: string | null;
  nextPhaseTitle: string | null;
  lastReview?: {
    sourcePhaseId: string;
    verdict?: string;
    discoveredIssues: string;
    requirementId?: string | null;
    recordedAt?: string;
  } | null;
  projectStage?: BotProjectStage;
  focusScopes?: string[];
  wipCap?: number;
  activeRequirementCount?: number;
  wipCapReached?: boolean;
  inboxCount?: number;
  userInboxCount?: number;
  readyCount?: number;
  awaitingVerificationCount?: number;
  botDiscoveryOpenCount?: number;
  discoveryBacklogCap?: number;
  discoveryBackpressureActive?: boolean;
  nextAuditJourney?: string;
  stageDirective?: string;
  stageTransitionSuggestion?: BotStageTransitionSuggestion | null;
  dispatchHint?: BotDispatchHint;
  pendingSteeringNotes?: BotSteeringNote[];
}

export interface UpsertBotProfileInput {
  botId: string;
  name: string;
  tier?: BotTier;
  parentBotId?: string;
  lifecycle?: BotLifecycle;
  ttlHours?: number;
  locked?: boolean;
  evolutionPolicy?: BotEvolutionPolicy;
  expectedRevision?: number;
  roleSummary?: string;
  systemInstructions?: string;
  defaultRepoId?: string;
  boundWorkspaceIds?: string[];
  playbooks?: string[];
  workflowId?: string;
  cadencePolicy?: BotCadencePolicy;
  metadata?: Record<string, unknown>;
}
