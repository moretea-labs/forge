export interface BotCadencePhase {
  id: string;
  title: string;
  objective: string;
  exitCriteria?: string[];
  allowedFocus?: string[];
  maxTurns?: number;
  maxMinutes?: number;
}

export interface BotAntiSpinPolicy {
  maxConsecutiveSameTargetTurns?: number;
  maxConsecutiveSameFocusTurns?: number;
  maxConsecutiveNoProgressTurns?: number;
  requireRequirementProgress?: boolean;
}

export interface BotCadencePolicy {
  schemaVersion: 1;
  phases: BotCadencePhase[];
  cadenceIntervalMinutes?: number;
  antiSpin?: BotAntiSpinPolicy;
}

export interface BotExecutionProfile {
  schemaVersion: 1;
  botId: string;
  name: string;
  roleSummary?: string;
  systemInstructions?: string;
  defaultRepoId?: string;
  boundWorkspaceIds?: string[];
  workflowId?: string;
  cadencePolicy?: BotCadencePolicy;
  metadata?: Record<string, unknown>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface BotProfilesStoreFile {
  schemaVersion: 1;
  updatedAt: string;
  profiles: Record<string, BotExecutionProfile>;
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
  selectedRequirementId?: string;
  touchedTargets: string[];
  closedRequirementIds: string[];
  evidenceRefs?: string[];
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

export interface BotSessionRun {
  schemaVersion: 1;
  runId: string;
  botId: string;
  repoId?: string;
  workflowId?: string;
  status: 'active' | 'completed';
  activePhaseIndex: number;
  activePhaseId: string | null;
  activeRequirementId?: string | null;
  phaseStartedAt: string;
  lastShiftAt: string;
  phaseTurns: number;
  totalTurns: number;
  consecutiveSameTargetTurns: number;
  consecutiveSameFocusTurns: number;
  consecutiveNoProgressTurns: number;
  lastTargets: string[];
  lastFocusTag?: string | null;
  turns: BotSessionTurnRecord[];
  shifts: BotSessionShiftRecord[];
  completedAt?: string;
  completionSummary?: string;
  createdAt: string;
  updatedAt: string;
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
  phaseTurns: number;
  maxTurns: number | null;
  remainingTurns: number | null;
  elapsedMinutes: number;
  maxMinutes: number | null;
  cadenceIntervalMinutes: number | null;
  remainingMinutes: number | null;
  consecutiveSameTargetTurns: number;
  consecutiveSameFocusTurns: number;
  consecutiveNoProgressTurns: number;
  lastFocusTag: string | null;
  lastShiftReason: BotShiftReason | null;
  shiftRequired: boolean;
  shiftReason: BotShiftReason | null;
  nextPhaseId: string | null;
  nextPhaseTitle: string | null;
}

export interface UpsertBotProfileInput {
  botId: string;
  name: string;
  roleSummary?: string;
  systemInstructions?: string;
  defaultRepoId?: string;
  boundWorkspaceIds?: string[];
  workflowId?: string;
  cadencePolicy?: BotCadencePolicy;
  metadata?: Record<string, unknown>;
}
