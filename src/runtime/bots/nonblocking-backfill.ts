import { createHash } from 'node:crypto';
import { listBotProfiles, listBotSessionRuns } from './store';
import { computeDirectiveForRun } from './cadence-engine';
import { spawnSpecialist } from './orchestration';
import type {
  BotCadencePolicy,
  BotExecutionProfile,
  BotSessionDirective,
  BotSessionRun,
  BotShiftReason,
} from './types';

export const READONLY_BACKFILL_PHASE_ID = 'discovery_backfill';

export interface BlockedRunBackfillCandidate {
  runId: string;
  botId: string;
  repoId: string;
  requirementId: string;
  blockedReason: BotShiftReason;
  updatedAt: string;
}

export interface ReadonlyBackfillPlan {
  repoId: string;
  activeReadonlyBackfillCount: number;
  candidates: BlockedRunBackfillCandidate[];
}

export interface ReadonlyBackfillSpawnedEntry {
  blockedRunId: string;
  requirementId: string;
  blockedReason: BotShiftReason;
  specialistId: string;
  backfillRunId: string;
  directive: BotSessionDirective | null;
}

export interface ReadonlyBackfillResult {
  repoId: string;
  parentBotId: string | null;
  activeReadonlyBackfillCount: number;
  spawned: ReadonlyBackfillSpawnedEntry[];
  skippedReason?: 'no_candidates' | 'at_backfill_capacity' | 'no_assistant_parent';
}

function getBackfillSourceRunId(run: BotSessionRun): string | null {
  const phaseMap = run.phaseArtifacts?.[READONLY_BACKFILL_PHASE_ID];
  const fromArtifact = phaseMap?.backfillForRunId?.trim();
  return fromArtifact || null;
}

function isReadonlyRun(
  run: BotSessionRun,
  profileMap: Map<string, BotExecutionProfile>,
  now: Date,
): boolean {
  const bot = profileMap.get(run.botId);
  if (!bot) return false;
  const directive = computeDirectiveForRun(bot, run, now);
  return directive?.writePolicy === 'readonly';
}

/**
 * Inspect active runs for a repository and identify blocked writer runs
 * (`scoped` or `open` with a non-null `blockedReason`) that do not already
 * have a parallel `readonly` discovery backfill run active.
 */
export function listBlockedRunsNeedingReadonlyBackfill(
  controllerHome: string,
  repoId: string,
  now: Date = new Date(),
): ReadonlyBackfillPlan {
  const cleanRepoId = repoId.trim();
  if (!cleanRepoId) throw new Error('BOT_BACKFILL_REPO_ID_REQUIRED');

  const profiles = listBotProfiles(controllerHome, { includeArchived: false });
  const profileMap = new Map(profiles.map((p) => [p.botId, p]));
  const activeRuns = listBotSessionRuns(controllerHome, {
    repoId: cleanRepoId,
    status: 'active',
    limit: 100,
  });

  const coveredBlockedRunIds = new Set<string>();
  const activeReadonlyReqIds = new Set<string>();
  let activeReadonlyBackfillCount = 0;

  for (const run of activeRuns) {
    if (!isReadonlyRun(run, profileMap, now)) continue;
    const backfillFor = getBackfillSourceRunId(run);
    if (backfillFor) {
      coveredBlockedRunIds.add(backfillFor);
      activeReadonlyBackfillCount += 1;
    }
    if (run.parentRunId) coveredBlockedRunIds.add(run.parentRunId);
    if (run.activeRequirementId) activeReadonlyReqIds.add(run.activeRequirementId);
  }

  const candidates: BlockedRunBackfillCandidate[] = [];
  for (const run of activeRuns) {
    if (!run.blockedReason) continue;
    if (isReadonlyRun(run, profileMap, now)) continue;
    const reqId = run.activeRequirementId?.trim();
    if (!reqId) continue;
    if (coveredBlockedRunIds.has(run.runId)) continue;
    if (activeReadonlyReqIds.has(reqId)) continue;
    candidates.push({
      runId: run.runId,
      botId: run.botId,
      repoId: cleanRepoId,
      requirementId: reqId,
      blockedReason: run.blockedReason,
      updatedAt: run.updatedAt,
    });
  }

  return { repoId: cleanRepoId, activeReadonlyBackfillCount, candidates };
}

function buildReadonlyBackfillCadencePolicy(): BotCadencePolicy {
  return {
    schemaVersion: 2,
    cadenceIntervalMinutes: 15,
    antiSpin: {
      maxConsecutiveSameTargetTurns: 3,
      maxConsecutiveNoProgressTurns: 3,
      requireRequirementProgress: true,
      sampleRepoGitTargets: false,
    },
    phases: [
      {
        id: READONLY_BACKFILL_PHASE_ID,
        title: 'Readonly Discovery Backfill',
        objective:
          'Perform non-blocking readonly bug, design, and test-gap discovery while the primary writer run is blocked or waiting on external results.',
        exitCriteria: [
          'Record at least one structured finding artifact (bugs, design issues, or test gaps with file/line evidence).',
          'Never mutate repository files during this readonly phase.',
        ],
        allowedFocus: ['bug_discovery', 'design_review', 'test_gaps'],
        writePolicy: 'readonly',
        exitGate: {
          requiredArtifactKeys: ['findings'],
        },
        maxTurns: 4,
        maxMinutes: 15,
      },
    ],
  };
}

function resolveAssistantParentBotId(
  controllerHome: string,
  repoId: string,
  explicitParentBotId?: string,
): string | null {
  const profiles = listBotProfiles(controllerHome, { includeArchived: false });
  if (explicitParentBotId?.trim()) {
    const clean = explicitParentBotId.trim();
    const match = profiles.find((p) => p.botId === clean && p.tier === 'assistant');
    return match ? match.botId : null;
  }
  const boundAssistant = profiles.find(
    (p) =>
      p.tier === 'assistant' &&
      (p.defaultRepoId === repoId || Boolean(p.boundWorkspaceIds?.includes(repoId))),
  );
  if (boundAssistant) return boundAssistant.botId;
  const anyAssistant = profiles.find((p) => p.tier === 'assistant');
  return anyAssistant ? anyAssistant.botId : null;
}

/**
 * When a writer Bot run is blocked waiting on gates/budgets/external results,
 * spawn an idempotent parallel `readonly` discovery specialist so the Bot
 * keeps uncovering bugs and design issues without blocking or conflicting
 * with the primary writer run.
 */
export function ensureReadonlyBackfillForBlockedRuns(
  controllerHome: string,
  input: {
    repoId: string;
    parentBotId?: string;
    maxParallelBackfills?: number;
    now?: Date;
  },
): ReadonlyBackfillResult {
  const now = input.now ?? new Date();
  const rawMaxParallel = input.maxParallelBackfills;
  const maxParallel =
    typeof rawMaxParallel === 'number' && Number.isFinite(rawMaxParallel)
      ? Math.max(1, Math.min(4, Math.trunc(rawMaxParallel)))
      : 1;
  const plan = listBlockedRunsNeedingReadonlyBackfill(controllerHome, input.repoId, now);

  if (plan.candidates.length === 0) {
    return {
      repoId: plan.repoId,
      parentBotId: input.parentBotId?.trim() || null,
      activeReadonlyBackfillCount: plan.activeReadonlyBackfillCount,
      spawned: [],
      skippedReason: 'no_candidates',
    };
  }

  const remainingSlots = maxParallel - plan.activeReadonlyBackfillCount;
  if (remainingSlots <= 0) {
    return {
      repoId: plan.repoId,
      parentBotId: input.parentBotId?.trim() || null,
      activeReadonlyBackfillCount: plan.activeReadonlyBackfillCount,
      spawned: [],
      skippedReason: 'at_backfill_capacity',
    };
  }

  const parentBotId = resolveAssistantParentBotId(controllerHome, plan.repoId, input.parentBotId);
  if (!parentBotId) {
    return {
      repoId: plan.repoId,
      parentBotId: null,
      activeReadonlyBackfillCount: plan.activeReadonlyBackfillCount,
      spawned: [],
      skippedReason: 'no_assistant_parent',
    };
  }

  const cadencePolicy = buildReadonlyBackfillCadencePolicy();
  const spawned: ReadonlyBackfillSpawnedEntry[] = [];

  for (const candidate of plan.candidates.slice(0, remainingSlots)) {
    const safeSuffix = candidate.runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-12) || 'run';
    const runHash = createHash('sha256').update(candidate.runId).digest('hex').slice(0, 8);
    const specialistId = `backfill-ro-${safeSuffix}-${runHash}`.toLowerCase();
    const res = spawnSpecialist(controllerHome, {
      parentBotId,
      parentRunId: candidate.runId,
      specialistId,
      name: `Discovery Backfill (${candidate.requirementId})`,
      roleSummary: 'Non-blocking readonly bug and design discovery specialist spawned while a writer run is blocked.',
      lifecycle: 'ephemeral',
      ttlHours: 6,
      cadencePolicy,
      repoId: candidate.repoId,
      requirementId: candidate.requirementId,
      artifacts: {
        backfillForRunId: candidate.runId,
        backfillReason: candidate.blockedReason,
      },
      note: `Auto-backfill spawned because writer run ${candidate.runId} is blocked (${candidate.blockedReason}).`,
      now,
    });
    spawned.push({
      blockedRunId: candidate.runId,
      requirementId: candidate.requirementId,
      blockedReason: candidate.blockedReason,
      specialistId: res.specialist.botId,
      backfillRunId: res.run.runId,
      directive: res.directive,
    });
  }

  return {
    repoId: plan.repoId,
    parentBotId,
    activeReadonlyBackfillCount: plan.activeReadonlyBackfillCount + spawned.length,
    spawned,
  };
}
