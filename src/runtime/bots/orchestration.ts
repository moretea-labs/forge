import { RELEASE_MANAGER, releaseAllows, releaseScope } from './release';
import {
  assertValidBotId,
  assertValidRunId,
  deleteBotProfile,
  getBotProfile,
  getBotRepoPolicy,
  listBotProfiles,
  listBotSessionRuns,
  mutateProfilesStore,
  readBotSessionRun,
  upsertBotProfile,
  writeBotSessionRun,
} from './store';
import { projectDirective, openBotSession } from './cadence-engine';
import { assertRequirementExclusive } from './write-guard';
import type {
  BotCadencePolicy,
  BotExecutionProfile,
  BotLifecycle,
  BotPhaseWritePolicy,
  BotRepoPolicy,
  BotSessionDirective,
  BotSessionRun,
  BotShiftReason,
} from './types';

function normalizeTargets(targets: string[] | undefined): string[] {
  if (!Array.isArray(targets)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of targets) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 64) break;
  }
  return out;
}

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

function resolveActiveWritePolicy(
  cadencePolicy: BotCadencePolicy | undefined,
  activePhaseIndex?: number,
): BotPhaseWritePolicy {
  const phases = cadencePolicy?.phases ?? [];
  if (phases.length === 0) return 'open';
  const index = typeof activePhaseIndex === 'number' ? activePhaseIndex : 0;
  return (phases[index] ?? phases[0])?.writePolicy ?? 'open';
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
    forceTakeover?: boolean;
    staleAfterMinutes?: number;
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
  if (parent.lifecycle === 'archived') throw new Error(`BOT_PARENT_ARCHIVED: ${parentBotId}`);
  if (input.lifecycle === 'archived') throw new Error('BOT_SPAWN_LIFECYCLE_ARCHIVED');

  const specialistId = assertValidBotId(input.specialistId);
  const requirementId = input.requirementId.trim();
  if (!requirementId) throw new Error('BOT_SPAWN_REQUIREMENT_REQUIRED');

  const now = input.now ?? new Date();
  let specialist = getBotProfile(controllerHome, specialistId);
  let reusedSpecialist = false;
  let createdNewSpecialist = false;
  let previousSpecialistSnapshot: BotExecutionProfile | null = null;
  let upsertedRevision: number | null = null;
  const effectiveRepoId = input.repoId?.trim() || specialist?.defaultRepoId || parent.defaultRepoId;
  const effectiveCadence = input.cadencePolicy ?? specialist?.cadencePolicy;
  const existingRun = input.runId ? readBotSessionRun(controllerHome, assertValidRunId(input.runId)) : null;
  const useExistingRunPhase = Boolean(
    existingRun && existingRun.status === 'active' && existingRun.botId === specialistId,
  );
  const incomingWritePolicy = resolveActiveWritePolicy(
    useExistingRunPhase && specialist && specialist.lifecycle !== 'archived'
      ? specialist.cadencePolicy
      : effectiveCadence,
    useExistingRunPhase ? existingRun?.activePhaseIndex : 0,
  );

  if (requirementId && !releaseAllows(controllerHome, effectiveRepoId, requirementId))
    throw new Error('BOT_RELEASE_OUT_OF_SCOPE');
  // Validate requirement exclusivity before persisting a brand-new specialist profile.
  // Readonly specialists never conflict with active writers on the same requirement.
  assertRequirementExclusive(controllerHome, {
    repoId: effectiveRepoId,
    requirementId,
    excludeRunIds: input.runId ? [input.runId] : undefined,
    incomingWritePolicy,
    forceTakeover: input.forceTakeover,
    staleAfterMinutes: input.staleAfterMinutes,
    now,
  });

  if (specialist && (specialist.tier !== 'specialist' || specialist.parentBotId !== parentBotId)) {
    throw new Error(`BOT_SPECIALIST_OWNER_MISMATCH: ${specialistId}`);
  }
  if (specialist && specialist.lifecycle !== 'archived') {
    reusedSpecialist = true;
  } else {
    const name = input.name?.trim() || specialist?.name || specialistId;
    if (specialist) {
      previousSpecialistSnapshot = structuredClone(specialist);
    } else {
      createdNewSpecialist = true;
    }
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
        cadencePolicy: effectiveCadence,
      },
      now,
    );
    upsertedRevision = specialist.revision;
  }

  let opened: ReturnType<typeof openBotSession>;
  try {
    opened = openBotSession(controllerHome, {
      botId: specialist.botId,
      runId: input.runId,
      parentRunId: input.parentRunId,
      repoId: effectiveRepoId,
      requirementId,
      allowedPaths: input.allowedPaths,
      newRun: !input.runId,
      forceTakeover: input.forceTakeover,
      staleAfterMinutes: input.staleAfterMinutes,
      now,
    });
  } catch (err) {
    if (createdNewSpecialist) {
      try {
        deleteBotProfile(controllerHome, specialist.botId, now);
      } catch {
        // Preserve the original session-open error.
      }
    } else if (previousSpecialistSnapshot) {
      try {
        const snapshot = previousSpecialistSnapshot;
        mutateProfilesStore(controllerHome, (store) => {
          const current = store.profiles[snapshot.botId];
          if (!current || (upsertedRevision !== null && current.revision !== upsertedRevision)) {
            return { result: false, changed: false };
          }
          store.profiles[snapshot.botId] = snapshot;
          store.updatedAt = now.toISOString();
          return { result: true, changed: true };
        });
      } catch {
        // Preserve the original session-open error.
      }
    }
    throw err;
  }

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
    directive: projectDirective(controllerHome, specialist, run, now),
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
  repoPolicy: BotRepoPolicy | null;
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
    const directive = bot ? projectDirective(controllerHome, bot, run, now) : null;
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
    collaborationRole: typeof bot.metadata?.collaborationRole === 'string' ? bot.metadata.collaborationRole : null,
    boundToRepo: bot.defaultRepoId === cleanRepoId || Boolean(bot.boundWorkspaceIds?.includes(cleanRepoId)),
    activeRunIds: runsByBot.get(bot.botId) ?? [],
  }));

  const repoPolicy = getBotRepoPolicy(controllerHome, cleanRepoId);
  return { repoId: cleanRepoId, repoPolicy, bots, activeRuns };
}

export function handoffBotSession(
  controllerHome: string,
  input: {
    fromRunId: string;
    targetBotId: string;
    targetRunId?: string;
    requirementId?: string;
    allowedPaths?: string[];
    artifacts?: Record<string, string>;
    note?: string;
    forceTakeover?: boolean;
    staleAfterMinutes?: number;
    now?: Date;
  },
): {
  sourceRun: BotSessionRun;
  targetBot: BotExecutionProfile;
  targetRun: BotSessionRun;
  directive: BotSessionDirective | null;
  handedOffKeys: string[];
} {
  const sourceRun = readBotSessionRun(controllerHome, input.fromRunId);
  if (!sourceRun) throw new Error(`BOT_RUN_NOT_FOUND: ${input.fromRunId}`);
  const targetBotId = assertValidBotId(input.targetBotId);
  let targetBot = getBotProfile(controllerHome, targetBotId);
  if (!targetBot) throw new Error(`BOT_PROFILE_NOT_FOUND: ${targetBotId}`);

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const requirementId = input.requirementId?.trim() || sourceRun.activeRequirementId || undefined;
  if (!requirementId) throw new Error('BOT_HANDOFF_REQUIREMENT_REQUIRED');
  if (!releaseAllows(controllerHome, sourceRun.repoId, requirementId)) throw new Error('BOT_RELEASE_OUT_OF_SCOPE');

  const allowedPaths = normalizeTargets(
    input.allowedPaths && input.allowedPaths.length > 0 ? input.allowedPaths : sourceRun.allowedPaths,
  );
  let existingTargetRun: BotSessionRun | null = null;
  if (input.targetRunId) {
    const explicitTargetRunId = assertValidRunId(input.targetRunId);
    existingTargetRun = readBotSessionRun(controllerHome, explicitTargetRunId);
    if (existingTargetRun) {
      if (sourceRun.repoId && existingTargetRun.repoId !== sourceRun.repoId) {
        throw new Error('BOT_RUN_REPO_MISMATCH');
      }
      if (existingTargetRun.botId !== targetBotId) {
        throw new Error(`BOT_RUN_OWNER_MISMATCH: ${explicitTargetRunId}`);
      }
      if (existingTargetRun.status === 'completed') {
        throw new Error(`BOT_RUN_ALREADY_COMPLETED: ${explicitTargetRunId}`);
      }
    }
  }
  if (targetBot.lifecycle === 'archived' && !existingTargetRun) {
    const repoPolicy = sourceRun.repoId ? getBotRepoPolicy(controllerHome, sourceRun.repoId) : null;
    const redirectBotId = repoPolicy?.defaultBotId?.trim();
    const redirectTarget =
      redirectBotId && redirectBotId !== targetBot.botId ? getBotProfile(controllerHome, redirectBotId) : null;
    if (redirectTarget && redirectTarget.lifecycle !== 'archived') {
      targetBot = redirectTarget;
    } else {
      throw new Error(`BOT_PROFILE_ARCHIVED: ${targetBot.botId}`);
    }
  }
  const targetWritePolicy = resolveActiveWritePolicy(
    targetBot.cadencePolicy,
    existingTargetRun && existingTargetRun.status !== 'completed' ? existingTargetRun.activePhaseIndex : 0,
  );
  assertRequirementExclusive(controllerHome, {
    repoId: sourceRun.repoId,
    requirementId,
    excludeRunIds: [sourceRun.runId, ...(input.targetRunId ? [input.targetRunId] : [])],
    incomingWritePolicy: targetWritePolicy,
    forceTakeover: input.forceTakeover,
    staleAfterMinutes: input.staleAfterMinutes,
    now,
  });

  const mergedSourceArtifacts: Record<string, string> = {};
  for (const phaseMap of Object.values(sourceRun.phaseArtifacts ?? {})) {
    if (!phaseMap || typeof phaseMap !== 'object') continue;
    for (const [k, v] of Object.entries(phaseMap)) {
      if (typeof v === 'string' && v.trim()) mergedSourceArtifacts[k] = v.trim();
    }
  }
  // Fallback for runs whose phaseArtifacts were cleared by earlier cycle resets:
  // iterate newest-to-oldest to recover the latest non-empty value per key.
  for (let i = sourceRun.turns.length - 1; i >= 0; i -= 1) {
    const turn = sourceRun.turns[i];
    if (!turn?.artifacts || typeof turn.artifacts !== 'object') continue;
    for (const [k, v] of Object.entries(turn.artifacts)) {
      if (typeof v === 'string' && v.trim() && !(k in mergedSourceArtifacts)) {
        mergedSourceArtifacts[k] = v.trim();
      }
    }
  }
  const mergedArtifacts = { ...mergedSourceArtifacts, ...normalizeArtifacts(input.artifacts) };

  const opened = openBotSession(controllerHome, {
    botId: targetBot.botId,
    runId: input.targetRunId,
    parentRunId: sourceRun.runId,
    repoId: sourceRun.repoId,
    requirementId,
    allowedPaths,
    newRun: !input.targetRunId,
    excludeRunIds: [sourceRun.runId],
    forceTakeover: input.forceTakeover,
    staleAfterMinutes: input.staleAfterMinutes,
    now,
  });
  const resolvedTargetBot = opened.bot;

  const effectiveTargetWritePolicy = resolveActiveWritePolicy(
    resolvedTargetBot.cadencePolicy,
    opened.run.activePhaseIndex,
  );
  if (effectiveTargetWritePolicy !== 'readonly' && sourceRun.activeRequirementId === requirementId) {
    sourceRun.activeRequirementId = null;
    sourceRun.updatedAt = nowIso;
    writeBotSessionRun(controllerHome, sourceRun);
  }

  const targetRun = opened.run;
  const targetPhaseKey = targetRun.activePhaseId ?? 'handoff';
  targetRun.activeRequirementId = requirementId;
  targetRun.parentRunId = sourceRun.runId;
  if (allowedPaths.length > 0) targetRun.allowedPaths = allowedPaths;
  if (Object.keys(mergedArtifacts).length > 0) {
    targetRun.phaseArtifacts = {
      ...(targetRun.phaseArtifacts ?? {}),
      [targetPhaseKey]: { ...(targetRun.phaseArtifacts?.[targetPhaseKey] ?? {}), ...mergedArtifacts },
    };
  }
  targetRun.handoffFromRunId = sourceRun.runId;
  targetRun.handoffNote = input.note?.trim() ? input.note.trim().slice(0, 1000) : null;
  targetRun.updatedAt = nowIso;
  writeBotSessionRun(controllerHome, targetRun);

  return {
    sourceRun,
    targetBot: resolvedTargetBot,
    targetRun,
    directive: projectDirective(controllerHome, resolvedTargetBot, targetRun, now),
    handedOffKeys: Object.keys(mergedArtifacts).sort(),
  };
}

export interface ReleaseManagerHandoffResult {
  handedOff: boolean;
  reason: 'not_release_mode' | 'release_manager_missing' | 'already_active' | 'handed_off' | 'opened_fresh';
  fromRunId?: string;
  targetRunId?: string;
}

export function reconcileReleaseManagerHandoff(
  controllerHome: string,
  repoId: string,
  now?: Date,
): ReleaseManagerHandoffResult {
  const cleanRepoId = repoId.trim();
  const scope = releaseScope(controllerHome, cleanRepoId);
  if (!scope || scope.mode !== 'release') {
    return { handedOff: false, reason: 'not_release_mode' };
  }
  const manager = getBotProfile(controllerHome, RELEASE_MANAGER);
  if (!manager || manager.lifecycle === 'archived') {
    return { handedOff: false, reason: 'release_manager_missing' };
  }
  const activeRuns = listBotSessionRuns(controllerHome, { repoId: cleanRepoId, status: 'active', limit: 50 });
  const existingManagerRun = activeRuns.find((run) => run.botId === RELEASE_MANAGER);
  if (existingManagerRun) {
    return { handedOff: false, reason: 'already_active', targetRunId: existingManagerRun.runId };
  }
  const sourceRun =
    activeRuns.find(
      (run) =>
        run.botId !== RELEASE_MANAGER &&
        run.activeRequirementId &&
        scope.targets.includes(run.activeRequirementId),
    ) ??
    activeRuns.find(
      (run) =>
        (run.botId === 'product-builder' ||
          run.botId === 'qa-hardener' ||
          run.botId === 'product-dev' ||
          run.botId === 'feature-builder') &&
        !run.activeRequirementId,
    );

  if (sourceRun) {
    const res = handoffBotSession(controllerHome, {
      fromRunId: sourceRun.runId,
      targetBotId: RELEASE_MANAGER,
      requirementId: scope.id,
      note: 'Auto-handoff on release_converge stage reconciliation',
      now,
    });
    return {
      handedOff: true,
      reason: 'handed_off',
      fromRunId: sourceRun.runId,
      targetRunId: res.targetRun.runId,
    };
  }
  const opened = openBotSession(controllerHome, {
    botId: RELEASE_MANAGER,
    repoId: cleanRepoId,
    requirementId: scope.id,
    newRun: true,
    now,
  });
  return {
    handedOff: true,
    reason: 'opened_fresh',
    targetRunId: opened.run.runId,
  };
}
