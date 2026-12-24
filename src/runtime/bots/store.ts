import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  BotAntiSpinPolicy,
  BotCadencePhase,
  BotCadencePolicy,
  BotEnforcementMode,
  BotEvolutionPolicy,
  BotEvolutionSnapshot,
  BotEvolutionState,
  BotExecutionProfile,
  BotFocusPathRule,
  BotLifecycle,
  BotPhaseAdaptiveBudget,
  BotPhaseExitGate,
  BotPhaseWritePolicy,
  BotProfilesStoreFile,
  BotProjectStage,
  BotRepoPolicy,
  BotSessionRun,
  BotTier,
  UpsertBotProfileInput,
} from './types';

export const BOT_SCHEMA_VERSION = 2;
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

function normalizeEvolutionPolicy(
  raw: BotEvolutionPolicy | undefined,
  base?: BotEvolutionPolicy,
): BotEvolutionPolicy | undefined {
  if (raw === undefined) return base;
  const merged: BotEvolutionPolicy = { ...(base ?? {}) };
  if (raw.autoRollbackAfterFailures !== undefined) {
    if (
      typeof raw.autoRollbackAfterFailures !== 'number' ||
      !Number.isFinite(raw.autoRollbackAfterFailures) ||
      raw.autoRollbackAfterFailures < 0 ||
      raw.autoRollbackAfterFailures > 20
    ) {
      throw new Error('BOT_EVOLUTION_POLICY_ROLLBACK_THRESHOLD_INVALID');
    }
    merged.autoRollbackAfterFailures = Math.trunc(raw.autoRollbackAfterFailures);
  }
  if (raw.maxSnapshots !== undefined) {
    merged.maxSnapshots = positiveInt(raw.maxSnapshots, 'max_snapshots', 20);
  }
  if (raw.archiveAfterDays !== undefined) {
    merged.archiveAfterDays = positiveInt(raw.archiveAfterDays, 'archive_after_days', 365);
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function emptyEvolutionState(locked = false, policy?: BotEvolutionPolicy): BotEvolutionState {
  return {
    uses: 0,
    cleanPasses: 0,
    failures: 0,
    consecutiveFailures: 0,
    failuresSinceEvolution: 0,
    passRate: 1,
    locked,
    ...(policy ? { policy } : {}),
    snapshots: [],
  };
}

function normalizeTier(raw: unknown): BotTier {
  if (raw === undefined || raw === null) return 'assistant';
  if (raw === 'assistant' || raw === 'specialist') return raw;
  throw new Error(`BOT_TIER_INVALID: ${String(raw)}`);
}

export function normalizeLifecycle(raw: unknown, tier: BotTier): BotLifecycle {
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

export function readProfilesStore(controllerHome: string): BotProfilesStoreFile {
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
    ...(parsed.repoPolicies && typeof parsed.repoPolicies === 'object' && !Array.isArray(parsed.repoPolicies)
      ? { repoPolicies: parsed.repoPolicies }
      : {}),
  };
}

export function writeProfilesStore(controllerHome: string, store: BotProfilesStoreFile): void {
  writeJsonAtomic(botProfilesPath(controllerHome), store);
}

const PROFILES_LOCK_TIMEOUT_MS = 5_000;
const PROFILES_LOCK_STALE_MS = 10_000;
const LOCK_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

/**
 * Serializes cross-process read-modify-write mutations on profiles.json
 * so concurrent telemetry/evolution/GC updates cannot silently drop each other.
 */
export function mutateProfilesStore<T>(
  controllerHome: string,
  mutator: (store: BotProfilesStoreFile) => { result: T; changed: boolean },
): T {
  const filePath = botProfilesPath(controllerHome);
  mkdirSync(dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + PROFILES_LOCK_TIMEOUT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > PROFILES_LOCK_STALE_MS) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('BOT_PROFILES_STORE_LOCK_TIMEOUT');
      }
      Atomics.wait(LOCK_SLEEP_BUF, 0, 0, 10);
    }
  }
  try {
    const store = readProfilesStore(controllerHome);
    const { result, changed } = mutator(store);
    if (changed) {
      writeProfilesStore(controllerHome, store);
    }
    return result;
  } finally {
    try {
      closeSync(fd);
    } catch {}
    rmSync(lockPath, { force: true });
  }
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
  const cadencePolicy = normalizeCadencePolicy(input.cadencePolicy);
  const roleSummary = input.roleSummary?.trim() || undefined;
  const systemInstructions = input.systemInstructions?.trim() || undefined;
  const defaultRepoId = input.defaultRepoId?.trim() || undefined;
  const workflowId = input.workflowId?.trim() || undefined;
  const boundWorkspaceIds = normalizeStringArray(input.boundWorkspaceIds, 32);

  return mutateProfilesStore(controllerHome, (store) => {
    const existing = store.profiles[botId];
    if (input.expectedRevision !== undefined && (existing?.revision ?? 0) !== input.expectedRevision) {
      throw new Error(`BOT_REVISION_CONFLICT: expected ${input.expectedRevision}, actual ${existing?.revision ?? 0}`);
    }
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
    const prevEvolution = existing?.evolution ?? emptyEvolutionState(false);
    const policy = normalizeEvolutionPolicy(input.evolutionPolicy, prevEvolution.policy);
    const evolution: BotEvolutionState = {
      ...prevEvolution,
      failuresSinceEvolution: prevEvolution.failuresSinceEvolution ?? 0,
      locked: input.locked !== undefined ? input.locked : prevEvolution.locked,
      ...(policy ? { policy } : {}),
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
    return { result: profile, changed: true };
  });
}

export function deleteBotProfile(controllerHome: string, botId: string, now: Date = new Date()): boolean {
  const id = assertValidBotId(botId);
  return mutateProfilesStore(controllerHome, (store) => {
    if (!Object.hasOwn(store.profiles, id)) return { result: false, changed: false };
    delete store.profiles[id];
    store.updatedAt = now.toISOString();
    return { result: true, changed: true };
  });
}

export function setBotGovernance(
  controllerHome: string,
  input: {
    botId: string;
    expectedRevision?: number;
    name?: string;
    roleSummary?: string;
    systemInstructions?: string;
    lifecycle?: BotLifecycle;
    ttlHours?: number;
    locked?: boolean;
    evolutionPolicy?: BotEvolutionPolicy;
    now?: Date;
  },
): BotExecutionProfile {
  const botId = assertValidBotId(input.botId);
  return mutateProfilesStore(controllerHome, (store) => {
    const existing = store.profiles[botId];
    if (!existing) throw new Error(`BOT_PROFILE_NOT_FOUND: ${botId}`);
    if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
      throw new Error(`BOT_REVISION_CONFLICT: expected ${input.expectedRevision}, actual ${existing.revision}`);
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    if (!nextName) throw new Error('BOT_NAME_REQUIRED');
    const nextLifecycle =
      input.lifecycle !== undefined ? normalizeLifecycle(input.lifecycle, existing.tier) : existing.lifecycle;
    const nextTtlHours =
      input.ttlHours !== undefined ? positiveInt(input.ttlHours, 'ttl_hours', 24 * 365) : existing.ttlHours;
    const nextRoleSummary =
      input.roleSummary !== undefined ? input.roleSummary.trim() || undefined : existing.roleSummary;
    const nextSystemInstructions =
      input.systemInstructions !== undefined
        ? input.systemInstructions.trim() || undefined
        : existing.systemInstructions;
    const nextPolicy = normalizeEvolutionPolicy(input.evolutionPolicy, existing.evolution.policy);

    const updated: BotExecutionProfile = {
      ...existing,
      name: nextName,
      lifecycle: nextLifecycle,
      ...(nextTtlHours !== undefined ? { ttlHours: nextTtlHours } : {}),
      ...(nextRoleSummary ? { roleSummary: nextRoleSummary } : {}),
      ...(nextSystemInstructions ? { systemInstructions: nextSystemInstructions } : {}),
      evolution: {
        ...existing.evolution,
        failuresSinceEvolution: existing.evolution.failuresSinceEvolution ?? 0,
        locked: input.locked !== undefined ? input.locked : existing.evolution.locked,
        ...(nextPolicy ? { policy: nextPolicy } : {}),
      },
      revision: existing.revision + 1,
      updatedAt: nowIso,
    };
    if (!nextRoleSummary) delete updated.roleSummary;
    if (!nextSystemInstructions) delete updated.systemInstructions;

    store.profiles[botId] = updated;
    store.updatedAt = nowIso;
    return { result: updated, changed: true };
  });
}

const ENFORCEMENT_MODES = new Set<BotEnforcementMode>(['off', 'advisory', 'strict']);

export function getBotRepoPolicy(controllerHome: string, repoId: string): BotRepoPolicy | null {
  const cleanRepoId = repoId.trim();
  if (!cleanRepoId) return null;
  const store = readProfilesStore(controllerHome);
  const policy = store.repoPolicies?.[cleanRepoId];
  if (!policy || !ENFORCEMENT_MODES.has(policy.enforcementMode)) return null;
  return policyView(cleanRepoId, policy, store.updatedAt);
}

const PROJECT_STAGES = new Set<BotProjectStage>(['discovery', 'beta_hardening', 'release_converge', 'maintenance']);

function normalizeFocusScopes(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, 128);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 32) break;
  }
  return out.length > 0 ? out : undefined;
}

function policyView(repoId: string, policy: BotRepoPolicy, updatedAt: string): BotRepoPolicy {
  const focusScopes = normalizeFocusScopes(policy.focusScopes);
  const stageDirective = typeof policy.stageDirective === 'string' ? policy.stageDirective.trim().slice(0, 500) : '';
  const wipCap =
    typeof policy.wipCap === 'number' && Number.isInteger(policy.wipCap) && policy.wipCap >= 1 && policy.wipCap <= 50
      ? policy.wipCap
      : undefined;
  return {
    repoId,
    enforcementMode: policy.enforcementMode,
    ...(policy.stage && PROJECT_STAGES.has(policy.stage) ? { stage: policy.stage } : {}),
    ...(focusScopes ? { focusScopes } : {}),
    ...(wipCap !== undefined ? { wipCap } : {}),
    ...(stageDirective ? { stageDirective } : {}),
    ...(policy.releaseRequirementId
      ? {
          releaseRequirementId: policy.releaseRequirementId,
          releaseBugIds: policy.releaseBugIds ?? [],
          releaseTaskIds: policy.releaseTaskIds ?? [],
        }
      : {}),
    ...(policy.defaultBotId?.trim() ? { defaultBotId: policy.defaultBotId.trim() } : {}),
    updatedAt: policy.updatedAt ?? updatedAt,
  };
}

export function listBotRepoPolicies(controllerHome: string): BotRepoPolicy[] {
  const store = readProfilesStore(controllerHome);
  const raw = store.repoPolicies;
  if (!raw || typeof raw !== 'object') return [];
  const out: BotRepoPolicy[] = [];
  for (const [repoId, policy] of Object.entries(raw)) {
    if (!policy || !ENFORCEMENT_MODES.has(policy.enforcementMode)) continue;
    out.push(policyView(repoId, policy, store.updatedAt));
  }
  return out.sort((a, b) => a.repoId.localeCompare(b.repoId));
}

export function setBotRepoPolicy(
  controllerHome: string,
  input: {
    repoId: string;
    enforcementMode: BotEnforcementMode;
    defaultBotId?: string | null;
    stage?: BotProjectStage | null;
    focusScopes?: string[] | null;
    wipCap?: number | null;
    stageDirective?: string | null;
    releaseRequirementId?: string | null;
    releaseBugIds?: string[];
    releaseTaskIds?: string[];
    expectedReleaseRequirementId?: string | null;
    now?: Date;
  },
): BotRepoPolicy {
  const cleanRepoId = input.repoId.trim();
  if (!cleanRepoId) throw new Error('BOT_REPO_POLICY_REPO_ID_REQUIRED');
  if (!ENFORCEMENT_MODES.has(input.enforcementMode)) {
    throw new Error(`BOT_REPO_POLICY_ENFORCEMENT_MODE_INVALID: ${String(input.enforcementMode)}`);
  }
  return mutateProfilesStore(controllerHome, (store) => {
    const existing = store.repoPolicies?.[cleanRepoId];
    if (
      input.expectedReleaseRequirementId !== undefined &&
      (existing?.releaseRequirementId ?? null) !== input.expectedReleaseRequirementId
    ) {
      throw new Error('BOT_RELEASE_BINDING_CHANGED');
    }
    const releaseRequirementId =
      input.releaseRequirementId === undefined ? existing?.releaseRequirementId : input.releaseRequirementId?.trim();
    const releaseTaskIds =
      input.releaseTaskIds ?? (releaseRequirementId === existing?.releaseRequirementId ? existing?.releaseTaskIds : []);
    const releaseBugIds =
      input.releaseBugIds ?? (releaseRequirementId === existing?.releaseRequirementId ? existing?.releaseBugIds : []);
    let nextDefaultBotId: string | undefined = existing?.defaultBotId;
    if (input.defaultBotId === null || input.defaultBotId === '') {
      nextDefaultBotId = undefined;
    } else if (typeof input.defaultBotId === 'string') {
      const cleanBotId = assertValidBotId(input.defaultBotId);
      if (!store.profiles[cleanBotId]) {
        throw new Error(`BOT_PROFILE_NOT_FOUND: ${cleanBotId}`);
      }
      nextDefaultBotId = cleanBotId;
    }
    let nextStage: BotProjectStage | undefined =
      existing?.stage && PROJECT_STAGES.has(existing.stage) ? existing.stage : undefined;
    if (input.stage === null) {
      nextStage = undefined;
    } else if (input.stage !== undefined) {
      if (!PROJECT_STAGES.has(input.stage)) {
        throw new Error(`BOT_REPO_POLICY_STAGE_INVALID: ${String(input.stage)}`);
      }
      nextStage = input.stage;
    }
    let nextFocusScopes: string[] | undefined = normalizeFocusScopes(existing?.focusScopes);
    if (input.focusScopes === null) {
      nextFocusScopes = undefined;
    } else if (input.focusScopes !== undefined) {
      nextFocusScopes = normalizeFocusScopes(input.focusScopes);
    }
    let nextWipCap: number | undefined =
      typeof existing?.wipCap === 'number' && Number.isInteger(existing.wipCap) ? existing.wipCap : undefined;
    if (input.wipCap === null) {
      nextWipCap = undefined;
    } else if (input.wipCap !== undefined) {
      if (!Number.isInteger(input.wipCap) || input.wipCap < 1 || input.wipCap > 50) {
        throw new Error(`BOT_REPO_POLICY_WIP_CAP_INVALID: ${String(input.wipCap)}`);
      }
      nextWipCap = input.wipCap;
    }
    let nextStageDirective: string | undefined = existing?.stageDirective?.trim() || undefined;
    if (input.stageDirective === null || input.stageDirective === '') {
      nextStageDirective = undefined;
    } else if (typeof input.stageDirective === 'string') {
      nextStageDirective = input.stageDirective.trim().slice(0, 500) || undefined;
    }
    const nowIso = (input.now ?? new Date()).toISOString();
    const updated: BotRepoPolicy = {
      repoId: cleanRepoId,
      enforcementMode: input.enforcementMode,
      ...(nextStage ? { stage: nextStage } : {}),
      ...(nextFocusScopes ? { focusScopes: nextFocusScopes } : {}),
      ...(nextWipCap !== undefined ? { wipCap: nextWipCap } : {}),
      ...(nextStageDirective ? { stageDirective: nextStageDirective } : {}),
      ...(releaseRequirementId
        ? {
            releaseRequirementId,
            releaseBugIds: [...new Set(releaseBugIds)],
            releaseTaskIds: [...new Set(releaseTaskIds)],
          }
        : {}),
      ...(nextDefaultBotId ? { defaultBotId: nextDefaultBotId } : {}),
      updatedAt: nowIso,
    };
    store.repoPolicies = {
      ...(store.repoPolicies ?? {}),
      [cleanRepoId]: updated,
    };
    store.updatedAt = nowIso;
    return { result: updated, changed: true };
  });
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
    phaseArtifacts: parsed.phaseArtifacts && typeof parsed.phaseArtifacts === 'object' ? parsed.phaseArtifacts : {},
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
  if (
    parsed?.schemaVersion !== BOT_SCHEMA_VERSION ||
    typeof parsed.runId !== 'string' ||
    typeof parsed.botId !== 'string'
  ) {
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
    unbounded?: boolean;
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
      if (
        parsed?.schemaVersion !== BOT_SCHEMA_VERSION ||
        typeof parsed.runId !== 'string' ||
        typeof parsed.botId !== 'string'
      ) {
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
  return filter?.unbounded ? runs : runs.slice(0, limit);
}
