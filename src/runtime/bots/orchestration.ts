import {
  assertValidBotId,
  getBotProfile,
  listBotProfiles,
  listBotSessionRuns,
  upsertBotProfile,
  writeBotSessionRun,
} from './store';
import { computeDirectiveForRun, openBotSession } from './cadence-engine';
import { assertRequirementExclusive } from './write-guard';
import type {
  BotCadencePolicy,
  BotExecutionProfile,
  BotLifecycle,
  BotSessionDirective,
  BotSessionRun,
  BotShiftReason,
} from './types';

function normalizeArtifacts(raw: Record<string, string> | undefined): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    const val = typeof v === 'string' ? v.trim() : '';
    if (!key || !val) continue;
    out[key.slice(0, 64)] = val.slice(0, 2000);
    count += 1;
    if (count >= 32) break;
  }
  return out;
}

export function spawnSpecialist(
  controllerHome: string,
  input: {
    parentBotId: string;
    parentRunId?: string;
    specialistId: string;
    name?: string;
    roleSummary?: string;
    systemInstructions?: string;
    lifecycle?: BotLifecycle;
    ttlHours?: number;
    cadencePolicy?: BotCadencePolicy;
    repoId?: string;
    requirementId: string;
    allowedPaths?: string[];
    runId?: string;
    artifacts?: Record<string, string>;
    note?: string;
    now?: Date;
  },
): {
  specialist: BotExecutionProfile;
  reusedSpecialist: boolean;
  run: BotSessionRun;
  directive: BotSessionDirective | null;
} {
  const parentBotId = assertValidBotId(input.parentBotId);
  const parent = getBotProfile(controllerHome, parentBotId);
  if (!parent) throw new Error(`BOT_PARENT_NOT_FOUND: ${parentBotId}`);
  if (parent.tier !== 'assistant') throw new Error(`BOT_PARENT_MUST_BE_ASSISTANT: ${parentBotId}`);

  const specialistId = assertValidBotId(input.specialistId);
  const requirementId = input.requirementId.trim();
  if (!requirementId) throw new Error('BOT_SPAWN_REQUIREMENT_REQUIRED');

  const now = input.now ?? new Date();
  let specialist = getBotProfile(controllerHome, specialistId);
  let reusedSpecialist = false;
  const effectiveRepoId = input.repoId?.trim() || specialist?.defaultRepoId || parent.defaultRepoId;

  // Validate requirement exclusivity before persisting a brand-new specialist profile.
  assertRequirementExclusive(controllerHome, {
    repoId: effectiveRepoId,
    requirementId,
    excludeRunId: input.runId,
  });

  if (specialist && specialist.lifecycle !== 'archived') {
    if (specialist.tier !== 'specialist' || specialist.parentBotId !== parentBotId) {
      throw new Error(`BOT_SPECIALIST_OWNER_MISMATCH: ${specialistId}`);
    }
    reusedSpecialist = true;
  } else {
    const name = input.name?.trim() || specialist?.name || specialistId;
    specialist = upsertBotProfile(
      controllerHome,
      {
        botId: specialistId,
        name,
        tier: 'specialist',
        parentBotId,
        lifecycle: input.lifecycle ?? 'ephemeral',
        ttlHours: input.ttlHours ?? 24,
        roleSummary: input.roleSummary ?? specialist?.roleSummary,
        systemInstructions: input.systemInstructions ?? specialist?.systemInstructions,
        defaultRepoId: input.repoId ?? parent.defaultRepoId,
        boundWorkspaceIds: parent.boundWorkspaceIds,
        cadencePolicy: input.cadencePolicy ?? specialist?.cadencePolicy,
      },
      now,
    );
  }

  const opened = openBotSession(controllerHome, {
    botId: specialist.botId,
    runId: input.runId,
    parentRunId: input.parentRunId,
    repoId: effectiveRepoId,
    requirementId,
    allowedPaths: input.allowedPaths,
    newRun: !input.runId,
    now,
  });

  const run = opened.run;
  const artifacts = normalizeArtifacts(input.artifacts);
  if (Object.keys(artifacts).length > 0) {
    const phaseKey = run.activePhaseId ?? 'spawn';
    run.phaseArtifacts = {
      ...(run.phaseArtifacts ?? {}),
      [phaseKey]: {
        ...(run.phaseArtifacts?.[phaseKey] ?? {}),
        ...artifacts,
      },
    };
  }
  if (input.note?.trim()) {
    run.handoffNote = input.note.trim().slice(0, 1000);
  }
  run.updatedAt = now.toISOString();
  writeBotSessionRun(controllerHome, run);

  return {
    specialist,
    reusedSpecialist,
    run,
    directive: computeDirectiveForRun(specialist, run, now),
  };
}

export interface ProjectBotOverviewEntry {
  botId: string;
  name: string;
  tier: BotExecutionProfile['tier'];
  parentBotId: string | null;
  lifecycle: BotExecutionProfile['lifecycle'];
  roleSummary: string | null;
  collaborationRole: string | null;
  boundToRepo: boolean;
  activeRunIds: string[];
}

export interface ProjectActiveRunSummary {
  runId: string;
  botId: string;
  parentRunId: string | null;
  activePhaseId: string | null;
  writePolicy: string;
  activeRequirementId: string | null;
  blockedReason: BotShiftReason | null;
  allowedPaths: string[];
  handoffFromRunId: string | null;
  updatedAt: string;
}

export function inspectProjectBots(
  controllerHome: string,
  repoId: string,
  now: Date = new Date(),
): {
  repoId: string;
  bots: ProjectBotOverviewEntry[];
  activeRuns: ProjectActiveRunSummary[];
} {
  const cleanRepoId = repoId.trim();
  if (!cleanRepoId) throw new Error('BOT_PROJECT_REPO_ID_REQUIRED');
  const profiles = listBotProfiles(controllerHome);
  const activeRunsRaw = listBotSessionRuns(controllerHome, {
    repoId: cleanRepoId,
    status: 'active',
    limit: 50,
  });

  const profileMap = new Map(profiles.map((p) => [p.botId, p]));
  const runsByBot = new Map<string, string[]>();
  const activeRuns: ProjectActiveRunSummary[] = activeRunsRaw.map((run) => {
    const list = runsByBot.get(run.botId) ?? [];
    list.push(run.runId);
    runsByBot.set(run.botId, list);
    const bot = profileMap.get(run.botId);
    const directive = bot ? computeDirectiveForRun(bot, run, now) : null;
    return {
      runId: run.runId,
      botId: run.botId,
      parentRunId: run.parentRunId ?? null,
      activePhaseId: run.activePhaseId,
      writePolicy: directive?.writePolicy ?? 'open',
      activeRequirementId: run.activeRequirementId ?? null,
      blockedReason: run.blockedReason ?? null,
      allowedPaths: run.allowedPaths ?? [],
      handoffFromRunId: run.handoffFromRunId ?? null,
      updatedAt: run.updatedAt,
    };
  });

  const bots: ProjectBotOverviewEntry[] = profiles.map((bot) => ({
    botId: bot.botId,
    name: bot.name,
    tier: bot.tier,
    parentBotId: bot.parentBotId ?? null,
    lifecycle: bot.lifecycle,
    roleSummary: bot.roleSummary ?? null,
    collaborationRole:
      typeof bot.metadata?.collaborationRole === 'string' ? bot.metadata.collaborationRole : null,
    boundToRepo:
      bot.defaultRepoId === cleanRepoId ||
      Boolean(bot.boundWorkspaceIds?.includes(cleanRepoId)),
    activeRunIds: runsByBot.get(bot.botId) ?? [],
  }));

  return { repoId: cleanRepoId, bots, activeRuns };
}
