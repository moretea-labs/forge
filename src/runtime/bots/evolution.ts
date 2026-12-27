import {
  assertValidBotId,
  BOT_SCHEMA_VERSION,
  listBotSessionRuns,
  mutateProfilesStore,
  normalizeCadencePolicy,
  normalizeLifecycle,
  readProfilesStore,
} from './store';
import type {
  BotCadencePolicy,
  BotEvolutionSnapshot,
  BotExecutionProfile,
  BotLifecycle,
} from './types';

const DEFAULT_MAX_EVOLUTION_SNAPSHOTS = 5;
const DEFAULT_AUTO_ROLLBACK_AFTER_FAILURES = 2;
const DEFAULT_ARCHIVE_AFTER_DAYS = 30;

function mergeSafeCadencePatch(
  existing: BotCadencePolicy | undefined,
  patch: Partial<BotCadencePolicy> | undefined,
): BotCadencePolicy | undefined {
  if (!patch) return existing;
  if (!existing) throw new Error('BOT_EVOLVE_CADENCE_BASE_REQUIRED');
  const nextPhases = existing.phases.map((phase) => {
    const patchPhase = Array.isArray(patch.phases)
      ? patch.phases.find((p) => p && p.id === phase.id)
      : undefined;
    if (!patchPhase) return phase;
    return {
      ...phase,
      // Security boundary: NEVER allow evolution to weaken writePolicy or exitGate.
      ...(patchPhase.maxTurns !== undefined ? { maxTurns: patchPhase.maxTurns } : {}),
      ...(patchPhase.maxMinutes !== undefined ? { maxMinutes: patchPhase.maxMinutes } : {}),
      ...(patchPhase.exitCriteria ? { exitCriteria: patchPhase.exitCriteria } : {}),
      ...(patchPhase.allowedFocus ? { allowedFocus: patchPhase.allowedFocus } : {}),
      ...(patchPhase.adaptiveBudget ? { adaptiveBudget: { ...phase.adaptiveBudget, ...patchPhase.adaptiveBudget } } : {}),
    };
  });
  return normalizeCadencePolicy({
    schemaVersion: BOT_SCHEMA_VERSION,
    phases: nextPhases,
    ...(patch.cadenceIntervalMinutes !== undefined
      ? { cadenceIntervalMinutes: patch.cadenceIntervalMinutes }
      : existing.cadenceIntervalMinutes !== undefined
        ? { cadenceIntervalMinutes: existing.cadenceIntervalMinutes }
        : {}),
    ...(patch.antiSpin
      ? { antiSpin: { ...existing.antiSpin, ...patch.antiSpin } }
      : existing.antiSpin
        ? { antiSpin: existing.antiSpin }
        : {}),
  });
}

function applyRollbackInStore(
  existing: BotExecutionProfile,
  input: { botId: string; targetRevision?: number; expectedRevision?: number; nowIso: string },
): { bot: BotExecutionProfile; restoredFromRevision: number } {
  if (existing.evolution.locked) throw new Error(`BOT_EVOLUTION_LOCKED: ${input.botId}`);
  if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
    throw new Error(`BOT_REVISION_CONFLICT: expected ${input.expectedRevision}, actual ${existing.revision}`);
  }
  const snapshots = existing.evolution.snapshots;
  if (snapshots.length === 0) throw new Error(`BOT_NO_SNAPSHOT_TO_ROLLBACK: ${input.botId}`);

  const targetIdx =
    input.targetRevision !== undefined
      ? snapshots.findIndex((s) => s.revision === input.targetRevision)
      : snapshots.length - 1;
  if (targetIdx < 0) {
    throw new Error(`BOT_SNAPSHOT_NOT_FOUND: ${input.botId}@r${input.targetRevision}`);
  }
  const snap = snapshots[targetIdx]!;
  const updated: BotExecutionProfile = {
    ...existing,
    ...(snap.systemInstructions !== undefined ? { systemInstructions: snap.systemInstructions } : {}),
    ...(snap.cadencePolicy !== undefined ? { cadencePolicy: snap.cadencePolicy } : {}),
    evolution: {
      ...existing.evolution,
      consecutiveFailures: 0,
      failuresSinceEvolution: 0,
      snapshots: snapshots.slice(0, targetIdx),
    },
    revision: existing.revision + 1,
    updatedAt: input.nowIso,
  };
  return { bot: updated, restoredFromRevision: snap.revision };
}

export function evolveBotProfile(
  controllerHome: string,
  input: {
    botId: string;
    summary: string;
    expectedRevision?: number;
    systemInstructions?: string;
    cadencePatch?: Partial<BotCadencePolicy>;
    promoteLifecycle?: BotLifecycle;
    now?: Date;
  },
): { bot: BotExecutionProfile; snapshotRevision: number } {
  const botId = assertValidBotId(input.botId);
  const summary = input.summary.trim();
  if (!summary) throw new Error('BOT_EVOLVE_SUMMARY_REQUIRED');
  return mutateProfilesStore(controllerHome, (store) => {
    const existing = store.profiles[botId];
    if (!existing) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);
    if (existing.lifecycle === 'archived') throw new Error(`BOT_PROFILE_ARCHIVED: ${botId}`);
    if (existing.evolution.locked) throw new Error(`BOT_EVOLUTION_LOCKED: ${botId}`);
    if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
      throw new Error(`BOT_REVISION_CONFLICT: expected ${input.expectedRevision}, actual ${existing.revision}`);
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    const snapshot: BotEvolutionSnapshot = {
      revision: existing.revision,
      recordedAt: nowIso,
      summary,
      ...(existing.systemInstructions ? { systemInstructions: existing.systemInstructions } : {}),
      ...(existing.cadencePolicy ? { cadencePolicy: existing.cadencePolicy } : {}),
    };
    const maxSnapshots = existing.evolution.policy?.maxSnapshots ?? DEFAULT_MAX_EVOLUTION_SNAPSHOTS;
    const snapshots = [...existing.evolution.snapshots, snapshot].slice(-maxSnapshots);
    const nextCadence = mergeSafeCadencePatch(existing.cadencePolicy, input.cadencePatch);
    const nextInstructions = input.systemInstructions?.trim() ?? existing.systemInstructions;
    const nextLifecycle = input.promoteLifecycle
      ? normalizeLifecycle(input.promoteLifecycle, existing.tier)
      : existing.lifecycle;

    const updated: BotExecutionProfile = {
      ...existing,
      lifecycle: nextLifecycle,
      ...(nextInstructions ? { systemInstructions: nextInstructions } : {}),
      ...(nextCadence ? { cadencePolicy: nextCadence } : {}),
      evolution: {
        ...existing.evolution,
        failuresSinceEvolution: 0,
        lastEvolvedAt: nowIso,
        lastEvolutionSummary: summary,
        snapshots,
      },
      revision: existing.revision + 1,
      updatedAt: nowIso,
    };
    store.profiles[botId] = updated;
    store.updatedAt = nowIso;
    return { result: { bot: updated, snapshotRevision: snapshot.revision }, changed: true };
  });
}

export function rollbackBotProfile(
  controllerHome: string,
  input: { botId: string; targetRevision?: number; expectedRevision?: number; now?: Date },
): { bot: BotExecutionProfile; restoredFromRevision: number } {
  const botId = assertValidBotId(input.botId);
  return mutateProfilesStore(controllerHome, (store) => {
    const existing = store.profiles[botId];
    if (!existing) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);
    if (existing.lifecycle === 'archived') throw new Error(`BOT_PROFILE_ARCHIVED: ${botId}`);
    const nowIso = (input.now ?? new Date()).toISOString();
    const rolled = applyRollbackInStore(existing, {
      botId,
      targetRevision: input.targetRevision,
      expectedRevision: input.expectedRevision,
      nowIso,
    });
    store.profiles[botId] = rolled.bot;
    store.updatedAt = nowIso;
    return { result: rolled, changed: true };
  });
}

export function recordBotOutcomeTelemetry(
  controllerHome: string,
  input: { botId: string; outcome: 'clean' | 'failed'; now?: Date },
): { bot: BotExecutionProfile; autoRolledBackFromRevision: number | null } {
  const botId = assertValidBotId(input.botId);
  return mutateProfilesStore(controllerHome, (store) => {
    const existing = store.profiles[botId];
    if (!existing) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);
    const nowIso = (input.now ?? new Date()).toISOString();

    const uses = existing.evolution.uses + 1;
    const cleanPasses = existing.evolution.cleanPasses + (input.outcome === 'clean' ? 1 : 0);
    const failures = existing.evolution.failures + (input.outcome === 'failed' ? 1 : 0);
    const consecutiveFailures = input.outcome === 'failed' ? existing.evolution.consecutiveFailures + 1 : 0;
    const failuresSinceEvolution =
      input.outcome === 'failed' ? (existing.evolution.failuresSinceEvolution ?? 0) + 1 : 0;
    const passRate = uses > 0 ? Number((cleanPasses / uses).toFixed(4)) : 1;

    existing.evolution = {
      ...existing.evolution,
      uses,
      cleanPasses,
      failures,
      consecutiveFailures,
      failuresSinceEvolution,
      passRate,
      lastUsedAt: nowIso,
    };
    existing.updatedAt = nowIso;
    store.profiles[botId] = existing;
    store.updatedAt = nowIso;

    const rollbackThreshold =
      existing.evolution.policy?.autoRollbackAfterFailures ?? DEFAULT_AUTO_ROLLBACK_AFTER_FAILURES;
    if (
      rollbackThreshold > 0 &&
      existing.tier === 'specialist' &&
      existing.lifecycle !== 'archived' &&
      !existing.evolution.locked &&
      failuresSinceEvolution >= rollbackThreshold &&
      existing.evolution.snapshots.length > 0
    ) {
      const rolled = applyRollbackInStore(existing, { botId, nowIso });
      store.profiles[botId] = rolled.bot;
      return {
        result: { bot: rolled.bot, autoRolledBackFromRevision: rolled.restoredFromRevision as number | null },
        changed: true,
      };
    }
    return { result: { bot: existing, autoRolledBackFromRevision: null }, changed: true };
  });
}

export function gcBotSpecialists(
  controllerHome: string,
  input: { parentBotId?: string; archiveAfterDays?: number; dryRun?: boolean; now?: Date },
): { deletedBotIds: string[]; archivedBotIds: string[]; skippedActiveBotIds: string[]; dryRun: boolean } {
  const now = input.now ?? new Date();
  const defaultArchiveAfterDays = input.archiveAfterDays ?? DEFAULT_ARCHIVE_AFTER_DAYS;
  const dryRun = input.dryRun === true;

  const evaluate = (store: ReturnType<typeof readProfilesStore>) => {
    const activeRuns = listBotSessionRuns(controllerHome, { status: 'active', limit: 200 });
    const activeBotIds = new Set(activeRuns.map((r) => r.botId));

    const deletedBotIds: string[] = [];
    const archivedBotIds: string[] = [];
    const skippedActiveBotIds: string[] = [];
    let changed = false;

    for (const bot of Object.values(store.profiles)) {
      if (bot.tier !== 'specialist') continue;
      if (input.parentBotId && bot.parentBotId !== input.parentBotId) continue;
      if (bot.lifecycle === 'pinned') continue;
      if (activeBotIds.has(bot.botId)) {
        skippedActiveBotIds.push(bot.botId);
        continue;
      }

      const lastRef = bot.evolution.lastUsedAt ?? bot.updatedAt ?? bot.createdAt;
      const lastRefMs = Date.parse(lastRef);
      if (!Number.isFinite(lastRefMs)) continue;
      const idleMs = Math.max(0, now.getTime() - lastRefMs);

      if (bot.lifecycle === 'ephemeral') {
        const ttlMs = (bot.ttlHours ?? 24) * 60 * 60 * 1000;
        if (idleMs >= ttlMs) {
          deletedBotIds.push(bot.botId);
          if (!dryRun) {
            delete store.profiles[bot.botId];
            changed = true;
          }
        }
        continue;
      }

      const botArchiveAfterMs =
        (bot.evolution.policy?.archiveAfterDays ?? defaultArchiveAfterDays) * 24 * 60 * 60 * 1000;
      if (bot.lifecycle === 'reusable' && idleMs >= botArchiveAfterMs) {
        archivedBotIds.push(bot.botId);
        if (!dryRun) {
          bot.lifecycle = 'archived';
          bot.updatedAt = now.toISOString();
          bot.revision += 1;
          changed = true;
        }
      }
    }

    if (changed && !dryRun) {
      store.updatedAt = now.toISOString();
    }
    return {
      result: { deletedBotIds, archivedBotIds, skippedActiveBotIds, dryRun },
      changed: changed && !dryRun,
    };
  };

  if (dryRun) {
    return evaluate(readProfilesStore(controllerHome)).result;
  }
  return mutateProfilesStore(controllerHome, evaluate);
}
