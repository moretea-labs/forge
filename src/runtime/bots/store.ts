import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  BotAntiSpinPolicy,
  BotCadencePhase,
  BotCadencePolicy,
  BotEvolutionSnapshot,
  BotEvolutionState,
  BotExecutionProfile,
  BotFocusPathRule,
  BotLifecycle,
  BotPhaseAdaptiveBudget,
  BotPhaseExitGate,
  BotPhaseWritePolicy,
  BotProfilesStoreFile,
  BotSessionRun,
  BotTier,
  UpsertBotProfileInput,
} from './types';

export const BOT_SCHEMA_VERSION = 2;
const MAX_EVOLUTION_SNAPSHOTS = 5;
const BOT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,191}$/;

export function botProfilesPath(controllerHome: string): string {
  return join(resolve(controllerHome), 'config', 'bots', 'profiles.json');
}

export function botRunsDir(controllerHome: string): string {
  return join(resolve(controllerHome), 'bots', 'runs');
}

export function botRunPath(controllerHome: string, runId: string): string {
  const safeId = assertValidRunId(runId);
  return join(botRunsDir(controllerHome), `${safeId.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
}

export function assertValidBotId(botId: string): string {
  const trimmed = botId.trim();
  if (!BOT_ID_RE.test(trimmed)) {
    throw new Error(`BOT_ID_INVALID: ${botId}`);
  }
  return trimmed;
}

export function assertValidRunId(runId: string): string {
  const trimmed = runId.trim();
  if (!RUN_ID_RE.test(trimmed)) {
    throw new Error(`BOT_RUN_ID_INVALID: ${runId}`);
  }
  return trimmed;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function normalizeStringArray(values: unknown, maxItems = 32): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

function positiveInt(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > max) {
    throw new Error(`BOT_CADENCE_${field.toUpperCase()}_INVALID`);
  }
  return Math.trunc(value);
}

function emptyEvolutionState(locked = false): BotEvolutionState {
  return {
    uses: 0,
    cleanPasses: 0,
    failures: 0,
    consecutiveFailures: 0,
    passRate: 1,
    locked,
    snapshots: [],
  };
}

function normalizeTier(raw: unknown): BotTier {
  if (raw === undefined || raw === null) return 'assistant';
  if (raw === 'assistant' || raw === 'specialist') return raw;
  throw new Error(`BOT_TIER_INVALID: ${String(raw)}`);
}

function normalizeLifecycle(raw: unknown, tier: BotTier): BotLifecycle {
  if (raw === undefined || raw === null) {
    return tier === 'assistant' ? 'pinned' : 'reusable';
  }
  if (raw === 'ephemeral' || raw === 'reusable' || raw === 'pinned' || raw === 'archived') {
    return raw;
  }
  throw new Error(`BOT_LIFECYCLE_INVALID: ${String(raw)}`);
}

export function normalizeCadencePolicy(raw: BotCadencePolicy | undefined): BotCadencePolicy | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.phases) || raw.phases.length === 0) {
    throw new Error('BOT_CADENCE_PHASES_REQUIRED');
  }
  if (raw.phases.length > 16) {
    throw new Error('BOT_CADENCE_PHASES_LIMIT_EXCEEDED');
  }
  const seenIds = new Set<string>();
  const phases: BotCadencePhase[] = raw.phases.map((phase) => {
    if (!phase || typeof phase !== 'object') throw new Error('BOT_CADENCE_PHASE_INVALID');
    const id = assertValidBotId(String(phase.id ?? ''));
    if (seenIds.has(id)) throw new Error(`BOT_CADENCE_PHASE_DUPLICATE: ${id}`);
    seenIds.add(id);
    const title = String(phase.title ?? '').trim();
    const objective = String(phase.objective ?? '').trim();
    if (!title) throw new Error(`BOT_CADENCE_PHASE_TITLE_REQUIRED: ${id}`);
    if (!objective) throw new Error(`BOT_CADENCE_PHASE_OBJECTIVE_REQUIRED: ${id}`);
    const exitCriteria = normalizeStringArray(phase.exitCriteria, 16);
    const allowedFocus = normalizeStringArray(phase.allowedFocus, 16);
    const rawWritePolicy = phase.writePolicy;
    const writePolicy: BotPhaseWritePolicy | undefined =
      rawWritePolicy === 'readonly' || rawWritePolicy === 'scoped' || rawWritePolicy === 'open'
        ? rawWritePolicy
        : undefined;
    let exitGate: BotPhaseExitGate | undefined;
    if (phase.exitGate && typeof phase.exitGate === 'object') {
      const requiredArtifactKeys = normalizeStringArray(phase.exitGate.requiredArtifactKeys, 16);
      const denyPathPatterns = normalizeStringArray(phase.exitGate.denyPathPatterns, 32);
      const requireSelectedRequirement =
        typeof phase.exitGate.requireSelectedRequirement === 'boolean'
          ? phase.exitGate.requireSelectedRequirement
          : undefined;
      const requireEvidenceRefs =
        typeof phase.exitGate.requireEvidenceRefs === 'boolean' ? phase.exitGate.requireEvidenceRefs : undefined;
      const requireVerifiedEvidence =
        typeof phase.exitGate.requireVerifiedEvidence === 'boolean'
          ? phase.exitGate.requireVerifiedEvidence
          : undefined;
      if (
        requiredArtifactKeys ||
        denyPathPatterns ||
        requireSelectedRequirement !== undefined ||
        requireEvidenceRefs !== undefined ||
        requireVerifiedEvidence !== undefined
      ) {
        exitGate = {
          ...(requireSelectedRequirement !== undefined ? { requireSelectedRequirement } : {}),
          ...(requiredArtifactKeys ? { requiredArtifactKeys } : {}),
          ...(requireEvidenceRefs !== undefined ? { requireEvidenceRefs } : {}),
          ...(requireVerifiedEvidence !== undefined ? { requireVerifiedEvidence } : {}),
          ...(denyPathPatterns ? { denyPathPatterns } : {}),
        };
      }
    }
    let adaptiveBudget: BotPhaseAdaptiveBudget | undefined;
    if (phase.adaptiveBudget && typeof phase.adaptiveBudget === 'object') {
      const hardMaxTurns = positiveInt(phase.adaptiveBudget.hardMaxTurns, 'hard_max_turns', 100);
      const hardMaxMinutes = positiveInt(phase.adaptiveBudget.hardMaxMinutes, 'hard_max_minutes', 1440);
      const extendTurnsOnProgress = positiveInt(phase.adaptiveBudget.extendTurnsOnProgress, 'extend_turns', 10);
      const extendMinutesOnProgress = positiveInt(phase.adaptiveBudget.extendMinutesOnProgress, 'extend_minutes', 240);
      const penaltyTurnsOnSpin = positiveInt(phase.adaptiveBudget.penaltyTurnsOnSpin, 'penalty_turns', 10);
      const scopeScaleByAllowedPaths =
        typeof phase.adaptiveBudget.scopeScaleByAllowedPaths === 'boolean'
          ? phase.adaptiveBudget.scopeScaleByAllowedPaths
          : undefined;
      if (
        hardMaxTurns !== undefined ||
        hardMaxMinutes !== undefined ||
        extendTurnsOnProgress !== undefined ||
        extendMinutesOnProgress !== undefined ||
        penaltyTurnsOnSpin !== undefined ||
        scopeScaleByAllowedPaths !== undefined
      ) {
        adaptiveBudget = {
          ...(hardMaxTurns !== undefined ? { hardMaxTurns } : {}),
          ...(hardMaxMinutes !== undefined ? { hardMaxMinutes } : {}),
          ...(extendTurnsOnProgress !== undefined ? { extendTurnsOnProgress } : {}),
          ...(extendMinutesOnProgress !== undefined ? { extendMinutesOnProgress } : {}),
          ...(penaltyTurnsOnSpin !== undefined ? { penaltyTurnsOnSpin } : {}),
          ...(scopeScaleByAllowedPaths !== undefined ? { scopeScaleByAllowedPaths } : {}),
        };
      }
    }
    const maxTurns = positiveInt(phase.maxTurns, 'max_turns', 100);
    const maxMinutes = positiveInt(phase.maxMinutes, 'max_minutes', 1440);
    return {
      id,
      title,
      objective,
      ...(exitCriteria ? { exitCriteria } : {}),
      ...(allowedFocus ? { allowedFocus } : {}),
      ...(writePolicy ? { writePolicy } : {}),
      ...(exitGate ? { exitGate } : {}),
      ...(adaptiveBudget ? { adaptiveBudget } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(maxMinutes !== undefined ? { maxMinutes } : {}),
    };
  });

  const cadenceIntervalMinutes = positiveInt(raw.cadenceIntervalMinutes, 'interval_minutes', 1440);
  let antiSpin: BotAntiSpinPolicy | undefined;
  if (raw.antiSpin && typeof raw.antiSpin === 'object') {
    const maxConsecutiveSameTargetTurns = positiveInt(
      raw.antiSpin.maxConsecutiveSameTargetTurns,
      'anti_spin_turns',
      50,
    );
    const maxConsecutiveSameFocusTurns = positiveInt(
      raw.antiSpin.maxConsecutiveSameFocusTurns,
      'anti_spin_focus_turns',
      50,
    );
    const maxConsecutiveNoProgressTurns = positiveInt(
      raw.antiSpin.maxConsecutiveNoProgressTurns,
      'anti_spin_no_progress_turns',
      50,
    );
    const requireRequirementProgress =
      typeof raw.antiSpin.requireRequirementProgress === 'boolean'
        ? raw.antiSpin.requireRequirementProgress
        : undefined;
    const sampleRepoGitTargets =
      typeof raw.antiSpin.sampleRepoGitTargets === 'boolean' ? raw.antiSpin.sampleRepoGitTargets : undefined;
    let autoFocusRules: BotFocusPathRule[] | undefined;
    if (Array.isArray(raw.antiSpin.autoFocusRules)) {
      const normalizedRules: BotFocusPathRule[] = [];
      for (const item of raw.antiSpin.autoFocusRules) {
        if (!item || typeof item !== 'object') continue;
        const focusTag = typeof item.focusTag === 'string' ? item.focusTag.trim().toLowerCase() : '';
        const pathPatterns = normalizeStringArray(item.pathPatterns, 32);
        if (focusTag && pathPatterns) {
          normalizedRules.push({ focusTag, pathPatterns });
          if (normalizedRules.length >= 16) break;
        }
      }
      if (normalizedRules.length > 0) autoFocusRules = normalizedRules;
    }
    if (
      maxConsecutiveSameTargetTurns !== undefined ||
      maxConsecutiveSameFocusTurns !== undefined ||
      maxConsecutiveNoProgressTurns !== undefined ||
      requireRequirementProgress !== undefined ||
      sampleRepoGitTargets !== undefined ||
      autoFocusRules !== undefined
    ) {
      antiSpin = {
        ...(maxConsecutiveSameTargetTurns !== undefined ? { maxConsecutiveSameTargetTurns } : {}),
        ...(maxConsecutiveSameFocusTurns !== undefined ? { maxConsecutiveSameFocusTurns } : {}),
        ...(maxConsecutiveNoProgressTurns !== undefined ? { maxConsecutiveNoProgressTurns } : {}),
        ...(requireRequirementProgress !== undefined ? { requireRequirementProgress } : {}),
        ...(sampleRepoGitTargets !== undefined ? { sampleRepoGitTargets } : {}),
        ...(autoFocusRules ? { autoFocusRules } : {}),
      };
    }
  }

  return {
    schemaVersion: BOT_SCHEMA_VERSION,
    phases,
    ...(cadenceIntervalMinutes !== undefined ? { cadenceIntervalMinutes } : {}),
    ...(antiSpin ? { antiSpin } : {}),
  };
}

function readProfilesStore(controllerHome: string): BotProfilesStoreFile {
  const filePath = botProfilesPath(controllerHome);
  if (!existsSync(filePath)) {
    return { schemaVersion: BOT_SCHEMA_VERSION, updatedAt: new Date(0).toISOString(), profiles: {} };
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<BotProfilesStoreFile>;
  if (parsed?.schemaVersion !== BOT_SCHEMA_VERSION || !parsed.profiles || typeof parsed.profiles !== 'object') {
    throw new Error('BOT_PROFILES_STORE_CORRUPT_OR_LEGACY_VERSION');
  }
  return {
    schemaVersion: BOT_SCHEMA_VERSION,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
    profiles: parsed.profiles,
  };
}

function writeProfilesStore(controllerHome: string, store: BotProfilesStoreFile): void {
  writeJsonAtomic(botProfilesPath(controllerHome), store);
}

/**
 * Pure capability store: returns empty list when no user-configured bots exist.
 * Never injects default guidance or built-in workflows.
 */
export function listBotProfiles(
  controllerHome: string,
  filter?: { tier?: BotTier; parentBotId?: string; includeArchived?: boolean },
): BotExecutionProfile[] {
  const store = readProfilesStore(controllerHome);
  return Object.values(store.profiles)
    .filter((bot) => {
      if (filter?.tier && bot.tier !== filter.tier) return false;
      if (filter?.parentBotId && bot.parentBotId !== filter.parentBotId) return false;
      if (filter?.includeArchived === false && bot.lifecycle === 'archived') return false;
      return true;
    })
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier === 'assistant' ? -1 : 1;
      return a.botId.localeCompare(b.botId);
    });
}

export function getBotProfile(controllerHome: string, botId: string): BotExecutionProfile | null {
  const id = assertValidBotId(botId);
  const store = readProfilesStore(controllerHome);
  return store.profiles[id] ?? null;
}

export function upsertBotProfile(
  controllerHome: string,
  input: UpsertBotProfileInput,
  now: Date = new Date(),
): BotExecutionProfile {
  const botId = assertValidBotId(input.botId);
  const name = input.name.trim();
  if (!name) throw new Error('BOT_NAME_REQUIRED');
  const store = readProfilesStore(controllerHome);
  const existing = store.profiles[botId];
  const nowIso = now.toISOString();

  const tier = normalizeTier(input.tier ?? existing?.tier);
  const parentBotIdRaw = input.parentBotId?.trim() ?? existing?.parentBotId;
  let parentBotId: string | undefined;
  if (tier === 'specialist') {
    if (!parentBotIdRaw) throw new Error(`BOT_SPECIALIST_PARENT_REQUIRED: ${botId}`);
    parentBotId = assertValidBotId(parentBotIdRaw);
    const parent = store.profiles[parentBotId];
    if (!parent) throw new Error(`BOT_PARENT_NOT_FOUND: ${parentBotId}`);
    if (parent.tier !== 'assistant') throw new Error(`BOT_PARENT_MUST_BE_ASSISTANT: ${parentBotId}`);
  } else if (parentBotIdRaw) {
    throw new Error(`BOT_ASSISTANT_CANNOT_HAVE_PARENT: ${botId}`);
  }

  const lifecycle = normalizeLifecycle(input.lifecycle ?? existing?.lifecycle, tier);
  const ttlHours = positiveInt(input.ttlHours ?? existing?.ttlHours, 'ttl_hours', 24 * 365);
  const cadencePolicy = normalizeCadencePolicy(input.cadencePolicy);
  const roleSummary = input.roleSummary?.trim() || undefined;
  const systemInstructions = input.systemInstructions?.trim() || undefined;
  const defaultRepoId = input.defaultRepoId?.trim() || undefined;
  const workflowId = input.workflowId?.trim() || undefined;
  const boundWorkspaceIds = normalizeStringArray(input.boundWorkspaceIds, 32);
  const prevEvolution = existing?.evolution ?? emptyEvolutionState(false);
  const evolution: BotEvolutionState = {
    ...prevEvolution,
    locked: input.locked !== undefined ? input.locked : prevEvolution.locked,
    snapshots: Array.isArray(prevEvolution.snapshots) ? prevEvolution.snapshots : [],
  };

  const profile: BotExecutionProfile = {
    schemaVersion: BOT_SCHEMA_VERSION,
    botId,
    name,
    tier,
    ...(parentBotId ? { parentBotId } : {}),
    lifecycle,
    ...(ttlHours !== undefined ? { ttlHours } : {}),
    ...(roleSummary ? { roleSummary } : {}),
    ...(systemInstructions ? { systemInstructions } : {}),
    ...(defaultRepoId ? { defaultRepoId } : {}),
    ...(boundWorkspaceIds ? { boundWorkspaceIds } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(cadencePolicy ? { cadencePolicy } : {}),
    evolution,
    ...(input.metadata && typeof input.metadata === 'object' ? { metadata: input.metadata } : {}),
    revision: (existing?.revision ?? 0) + 1,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };

  store.profiles[botId] = profile;
  store.updatedAt = nowIso;
  writeProfilesStore(controllerHome, store);
  return profile;
}

export function deleteBotProfile(controllerHome: string, botId: string, now: Date = new Date()): boolean {
  const id = assertValidBotId(botId);
  const store = readProfilesStore(controllerHome);
  if (!Object.hasOwn(store.profiles, id)) return false;
  delete store.profiles[id];
  store.updatedAt = now.toISOString();
  writeProfilesStore(controllerHome, store);
  return true;
}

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
  const store = readProfilesStore(controllerHome);
  const existing = store.profiles[botId];
  if (!existing) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);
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
  const snapshots = [...existing.evolution.snapshots, snapshot].slice(-MAX_EVOLUTION_SNAPSHOTS);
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
      snapshots,
    },
    revision: existing.revision + 1,
    updatedAt: nowIso,
  };
  store.profiles[botId] = updated;
  store.updatedAt = nowIso;
  writeProfilesStore(controllerHome, store);
  return { bot: updated, snapshotRevision: snapshot.revision };
}

export function rollbackBotProfile(
  controllerHome: string,
  input: { botId: string; targetRevision?: number; now?: Date },
): { bot: BotExecutionProfile; restoredFromRevision: number } {
  const botId = assertValidBotId(input.botId);
  const store = readProfilesStore(controllerHome);
  const existing = store.profiles[botId];
  if (!existing) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);
  const snapshots = existing.evolution.snapshots;
  if (snapshots.length === 0) throw new Error(`BOT_NO_SNAPSHOT_TO_ROLLBACK: ${botId}`);

  const targetIdx =
    input.targetRevision !== undefined
      ? snapshots.findIndex((s) => s.revision === input.targetRevision)
      : snapshots.length - 1;
  if (targetIdx < 0) {
    throw new Error(`BOT_SNAPSHOT_NOT_FOUND: ${botId}@r${input.targetRevision}`);
  }
  const snap = snapshots[targetIdx]!;
  const nowIso = (input.now ?? new Date()).toISOString();
  const updated: BotExecutionProfile = {
    ...existing,
    ...(snap.systemInstructions !== undefined ? { systemInstructions: snap.systemInstructions } : {}),
    ...(snap.cadencePolicy !== undefined ? { cadencePolicy: snap.cadencePolicy } : {}),
    evolution: {
      ...existing.evolution,
      consecutiveFailures: 0,
      snapshots: snapshots.slice(0, targetIdx),
    },
    revision: existing.revision + 1,
    updatedAt: nowIso,
  };
  store.profiles[botId] = updated;
  store.updatedAt = nowIso;
  writeProfilesStore(controllerHome, store);
  return { bot: updated, restoredFromRevision: snap.revision };
}

export function recordBotOutcomeTelemetry(
  controllerHome: string,
  input: { botId: string; outcome: 'clean' | 'failed'; now?: Date },
): { bot: BotExecutionProfile; autoRolledBackFromRevision: number | null } {
  const botId = assertValidBotId(input.botId);
  const store = readProfilesStore(controllerHome);
  const existing = store.profiles[botId];
  if (!existing) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  const uses = existing.evolution.uses + 1;
  const cleanPasses = existing.evolution.cleanPasses + (input.outcome === 'clean' ? 1 : 0);
  const failures = existing.evolution.failures + (input.outcome === 'failed' ? 1 : 0);
  const consecutiveFailures = input.outcome === 'failed' ? existing.evolution.consecutiveFailures + 1 : 0;
  const passRate = uses > 0 ? Number((cleanPasses / uses).toFixed(4)) : 1;

  existing.evolution = {
    ...existing.evolution,
    uses,
    cleanPasses,
    failures,
    consecutiveFailures,
    passRate,
    lastUsedAt: nowIso,
  };
  existing.updatedAt = nowIso;
  store.profiles[botId] = existing;
  store.updatedAt = nowIso;
  writeProfilesStore(controllerHome, store);

  if (
    existing.tier === 'specialist' &&
    !existing.evolution.locked &&
    consecutiveFailures >= 2 &&
    existing.evolution.snapshots.length > 0
  ) {
    const rolled = rollbackBotProfile(controllerHome, { botId, now });
    return { bot: rolled.bot, autoRolledBackFromRevision: rolled.restoredFromRevision };
  }
  return { bot: existing, autoRolledBackFromRevision: null };
}

export function gcBotSpecialists(
  controllerHome: string,
  input: { parentBotId?: string; archiveAfterDays?: number; dryRun?: boolean; now?: Date },
): { deletedBotIds: string[]; archivedBotIds: string[]; skippedActiveBotIds: string[]; dryRun: boolean } {
  const now = input.now ?? new Date();
  const archiveAfterMs = (input.archiveAfterDays ?? 30) * 24 * 60 * 60 * 1000;
  const dryRun = input.dryRun === true;
  const store = readProfilesStore(controllerHome);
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
    const idleMs = Math.max(0, now.getTime() - Date.parse(lastRef));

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

    if (bot.lifecycle === 'reusable' && idleMs >= archiveAfterMs) {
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
    writeProfilesStore(controllerHome, store);
  }
  return { deletedBotIds, archivedBotIds, skippedActiveBotIds, dryRun };
}

function normalizeParsedRun(parsed: Partial<BotSessionRun>): BotSessionRun {
  return {
    ...(parsed as BotSessionRun),
    parentRunId: typeof parsed.parentRunId === 'string' && parsed.parentRunId.trim() ? parsed.parentRunId.trim() : null,
    activeRequirementId:
      typeof parsed.activeRequirementId === 'string' && parsed.activeRequirementId.trim()
        ? parsed.activeRequirementId.trim()
        : null,
    allowedPaths: Array.isArray(parsed.allowedPaths) ? parsed.allowedPaths : [],
    phaseArtifacts:
      parsed.phaseArtifacts && typeof parsed.phaseArtifacts === 'object' ? parsed.phaseArtifacts : {},
    blockedReason: parsed.blockedReason ?? null,
    consecutiveSameTargetTurns:
      typeof parsed.consecutiveSameTargetTurns === 'number' && Number.isFinite(parsed.consecutiveSameTargetTurns)
        ? parsed.consecutiveSameTargetTurns
        : 0,
    consecutiveSameFocusTurns:
      typeof parsed.consecutiveSameFocusTurns === 'number' && Number.isFinite(parsed.consecutiveSameFocusTurns)
        ? parsed.consecutiveSameFocusTurns
        : 0,
    consecutiveNoProgressTurns:
      typeof parsed.consecutiveNoProgressTurns === 'number' && Number.isFinite(parsed.consecutiveNoProgressTurns)
        ? parsed.consecutiveNoProgressTurns
        : 0,
    lastTargets: Array.isArray(parsed.lastTargets) ? parsed.lastTargets : [],
    lastFocusTag:
      typeof parsed.lastFocusTag === 'string' && parsed.lastFocusTag.trim() ? parsed.lastFocusTag.trim() : null,
  };
}

export function readBotSessionRun(controllerHome: string, runId: string): BotSessionRun | null {
  const filePath = botRunPath(controllerHome, runId);
  if (!existsSync(filePath)) return null;
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<BotSessionRun>;
  if (parsed?.schemaVersion !== BOT_SCHEMA_VERSION || typeof parsed.runId !== 'string' || typeof parsed.botId !== 'string') {
    throw new Error(`BOT_RUN_CORRUPT_OR_LEGACY_VERSION: ${runId}`);
  }
  return normalizeParsedRun(parsed);
}

export function writeBotSessionRun(controllerHome: string, run: BotSessionRun): BotSessionRun {
  writeJsonAtomic(botRunPath(controllerHome, run.runId), run);
  return run;
}

export function deleteBotSessionRun(controllerHome: string, runId: string): boolean {
  const filePath = botRunPath(controllerHome, runId);
  if (!existsSync(filePath)) return false;
  rmSync(filePath, { force: true });
  return true;
}

export function listBotSessionRuns(
  controllerHome: string,
  filter?: {
    botId?: string;
    parentRunId?: string;
    repoId?: string;
    status?: 'active' | 'completed';
    limit?: number;
  },
): BotSessionRun[] {
  const dir = botRunsDir(controllerHome);
  if (!existsSync(dir)) return [];
  const limit = Math.min(Math.max(filter?.limit ?? 50, 1), 200);
  const runs: BotSessionRun[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<BotSessionRun>;
      if (parsed?.schemaVersion !== BOT_SCHEMA_VERSION || typeof parsed.runId !== 'string' || typeof parsed.botId !== 'string') {
        continue;
      }
      if (filter?.botId && parsed.botId !== filter.botId) continue;
      if (filter?.parentRunId && parsed.parentRunId !== filter.parentRunId) continue;
      if (filter?.repoId !== undefined && (parsed.repoId ?? '') !== filter.repoId) continue;
      if (filter?.status && parsed.status !== filter.status) continue;
      runs.push(normalizeParsedRun(parsed));
    } catch {
      continue;
    }
  }
  runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return runs.slice(0, limit);
}
