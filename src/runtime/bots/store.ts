import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type {
  BotAntiSpinPolicy,
  BotCadencePhase,
  BotCadencePolicy,
  BotExecutionProfile,
  BotFocusPathRule,
  BotPhaseAdaptiveBudget,
  BotPhaseExitGate,
  BotPhaseWritePolicy,
  BotProfilesStoreFile,
  BotSessionRun,
  UpsertBotProfileInput,
} from './types';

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
    schemaVersion: 1,
    phases,
    ...(cadenceIntervalMinutes !== undefined ? { cadenceIntervalMinutes } : {}),
    ...(antiSpin ? { antiSpin } : {}),
  };
}

function readProfilesStore(controllerHome: string): BotProfilesStoreFile {
  const filePath = botProfilesPath(controllerHome);
  if (!existsSync(filePath)) {
    return { schemaVersion: 1, updatedAt: new Date(0).toISOString(), profiles: {} };
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<BotProfilesStoreFile>;
  if (parsed?.schemaVersion !== 1 || !parsed.profiles || typeof parsed.profiles !== 'object') {
    throw new Error('BOT_PROFILES_STORE_CORRUPT');
  }
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
    profiles: parsed.profiles,
  };
}

/**
 * Pure capability store: returns empty list when no user-configured bots exist.
 * Never injects default guidance or built-in workflows.
 */
export function listBotProfiles(controllerHome: string): BotExecutionProfile[] {
  const store = readProfilesStore(controllerHome);
  return Object.values(store.profiles).sort((a, b) => a.botId.localeCompare(b.botId));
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
  const cadencePolicy = normalizeCadencePolicy(input.cadencePolicy);
  const roleSummary = input.roleSummary?.trim() || undefined;
  const systemInstructions = input.systemInstructions?.trim() || undefined;
  const defaultRepoId = input.defaultRepoId?.trim() || undefined;
  const workflowId = input.workflowId?.trim() || undefined;
  const boundWorkspaceIds = normalizeStringArray(input.boundWorkspaceIds, 32);

  const profile: BotExecutionProfile = {
    schemaVersion: 1,
    botId,
    name,
    ...(roleSummary ? { roleSummary } : {}),
    ...(systemInstructions ? { systemInstructions } : {}),
    ...(defaultRepoId ? { defaultRepoId } : {}),
    ...(boundWorkspaceIds ? { boundWorkspaceIds } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(cadencePolicy ? { cadencePolicy } : {}),
    ...(input.metadata && typeof input.metadata === 'object' ? { metadata: input.metadata } : {}),
    revision: (existing?.revision ?? 0) + 1,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };

  store.profiles[botId] = profile;
  store.updatedAt = nowIso;
  writeJsonAtomic(botProfilesPath(controllerHome), store);
  return profile;
}

export function deleteBotProfile(controllerHome: string, botId: string, now: Date = new Date()): boolean {
  const id = assertValidBotId(botId);
  const store = readProfilesStore(controllerHome);
  if (!Object.hasOwn(store.profiles, id)) return false;
  delete store.profiles[id];
  store.updatedAt = now.toISOString();
  writeJsonAtomic(botProfilesPath(controllerHome), store);
  return true;
}

function normalizeParsedRun(parsed: Partial<BotSessionRun>): BotSessionRun {
  return {
    ...(parsed as BotSessionRun),
    activeRequirementId:
      typeof parsed.activeRequirementId === 'string' && parsed.activeRequirementId.trim()
        ? parsed.activeRequirementId.trim()
        : null,
    allowedPaths: Array.isArray(parsed.allowedPaths) ? parsed.allowedPaths : [],
    phaseArtifacts:
      parsed.phaseArtifacts && typeof parsed.phaseArtifacts === 'object' ? parsed.phaseArtifacts : {},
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
  if (parsed?.schemaVersion !== 1 || typeof parsed.runId !== 'string' || typeof parsed.botId !== 'string') {
    throw new Error(`BOT_RUN_CORRUPT: ${runId}`);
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
  filter?: { botId?: string; repoId?: string; status?: 'active' | 'completed'; limit?: number },
): BotSessionRun[] {
  const dir = botRunsDir(controllerHome);
  if (!existsSync(dir)) return [];
  const limit = Math.min(Math.max(filter?.limit ?? 50, 1), 200);
  const runs: BotSessionRun[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<BotSessionRun>;
      if (parsed?.schemaVersion !== 1 || typeof parsed.runId !== 'string' || typeof parsed.botId !== 'string') {
        continue;
      }
      if (filter?.botId && parsed.botId !== filter.botId) continue;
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
