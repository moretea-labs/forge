import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BotExecutionProfile,
  BotPlaybookEffectClass,
  BotPlaybookResourceProfile,
  BotPlaybookWorkMode,
} from './types';

export type { BotPlaybookEffectClass, BotPlaybookResourceProfile, BotPlaybookWorkMode } from './types';
export type BotPlaybookSource = 'builtin_asset' | 'controller_override' | 'repo_override';

export interface BotPlaybook {
  schemaVersion: 1;
  id: string;
  title: string;
  intent: string;
  workMode: BotPlaybookWorkMode;
  effectClass: BotPlaybookEffectClass;
  resourceProfile: BotPlaybookResourceProfile;
  suitableWhen: string[];
  exitEvidence: string[];
  parallelizableWith?: string[];
  defaultBudget?: {
    maxTurns?: number;
    maxMinutes?: number;
  };
  guidance: string;
  source: BotPlaybookSource;
}

export interface UpsertBotPlaybookInput {
  id: string;
  title: string;
  intent: string;
  workMode?: BotPlaybookWorkMode;
  effectClass?: BotPlaybookEffectClass;
  resourceProfile?: BotPlaybookResourceProfile;
  suitableWhen?: string[];
  exitEvidence?: string[];
  parallelizableWith?: string[];
  defaultBudget?: {
    maxTurns?: number;
    maxMinutes?: number;
  };
  guidance: string;
}

const PLAYBOOK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VALID_WORK_MODES = new Set<BotPlaybookWorkMode>([
  'discover',
  'design',
  'triage',
  'implement',
  'verify',
  'release',
  'grow_learn',
  'grow_act',
  'maintain',
  'custom',
]);
const VALID_EFFECT_CLASSES = new Set<BotPlaybookEffectClass>(['readonly', 'workspace_write', 'remote_write']);
const VALID_RESOURCE_PROFILES = new Set<BotPlaybookResourceProfile>([
  'heavy_local',
  'light_write',
  'zero_build_readonly',
]);

export function resolveBuiltinPlaybooksDir(
  env: NodeJS.ProcessEnv = process.env,
  moduleUrl: string = import.meta.url,
): string {
  for (const key of ['FORGE_RELEASE_PATH', 'FORGE_CONTROLLER_RUNTIME_SOURCE_ROOT'] as const) {
    const releaseRoot = env[key]?.trim();
    if (!releaseRoot) continue;
    const packaged = resolve(releaseRoot, 'package', 'assets', 'playbooks');
    if (existsSync(packaged)) return packaged;
    const direct = resolve(releaseRoot, 'assets', 'playbooks');
    if (existsSync(direct)) return direct;
  }
  const moduleDir = dirname(fileURLToPath(moduleUrl));
  for (const candidate of [
    resolve(moduleDir, 'package', 'assets', 'playbooks'),
    resolve(moduleDir, 'assets', 'playbooks'),
    resolve(moduleDir, '..', '..', '..', 'assets', 'playbooks'),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return resolve(moduleDir, '..', '..', '..', 'assets', 'playbooks');
}

export function controllerPlaybooksDir(controllerHome: string): string {
  return join(resolve(controllerHome), 'config', 'playbooks');
}

export function repoPlaybooksDir(repoRoot: string): string {
  return join(resolve(repoRoot), '.forge', 'playbooks');
}

export function assertValidPlaybookId(raw: string): string {
  const id = raw.trim().toLowerCase();
  if (!PLAYBOOK_ID_RE.test(id)) {
    throw new Error(`BOT_PLAYBOOK_ID_INVALID: ${raw}`);
  }
  return id;
}

function normalizeStringList(raw: unknown, maxItems = 16, maxLen = 240): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, maxLen);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizePlaybookObject(raw: unknown, source: BotPlaybookSource): BotPlaybook | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawId = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
  if (!PLAYBOOK_ID_RE.test(rawId)) return null;
  const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 120) : '';
  const intent = typeof obj.intent === 'string' ? obj.intent.trim().slice(0, 400) : '';
  const guidance = typeof obj.guidance === 'string' ? obj.guidance.trim().slice(0, 4000) : '';
  if (!title || !intent || !guidance) return null;

  const rawMode = typeof obj.workMode === 'string' ? obj.workMode.trim() : 'custom';
  const workMode: BotPlaybookWorkMode = VALID_WORK_MODES.has(rawMode as BotPlaybookWorkMode)
    ? (rawMode as BotPlaybookWorkMode)
    : 'custom';
  const rawEffect = typeof obj.effectClass === 'string' ? obj.effectClass.trim() : 'readonly';
  const effectClass: BotPlaybookEffectClass = VALID_EFFECT_CLASSES.has(rawEffect as BotPlaybookEffectClass)
    ? (rawEffect as BotPlaybookEffectClass)
    : 'readonly';
  const rawRes = typeof obj.resourceProfile === 'string' ? obj.resourceProfile.trim() : 'zero_build_readonly';
  const resourceProfile: BotPlaybookResourceProfile = VALID_RESOURCE_PROFILES.has(rawRes as BotPlaybookResourceProfile)
    ? (rawRes as BotPlaybookResourceProfile)
    : effectClass === 'readonly'
      ? 'zero_build_readonly'
      : 'light_write';

  const suitableWhen = normalizeStringList(obj.suitableWhen, 12, 240);
  const exitEvidence = normalizeStringList(obj.exitEvidence, 12, 128);
  const parallelizableWith = normalizeStringList(obj.parallelizableWith, 16, 64);

  let defaultBudget: BotPlaybook['defaultBudget'];
  if (obj.defaultBudget && typeof obj.defaultBudget === 'object' && !Array.isArray(obj.defaultBudget)) {
    const budget = obj.defaultBudget as Record<string, unknown>;
    const maxTurns =
      typeof budget.maxTurns === 'number' &&
      Number.isInteger(budget.maxTurns) &&
      budget.maxTurns >= 1 &&
      budget.maxTurns <= 100
        ? budget.maxTurns
        : undefined;
    const maxMinutes =
      typeof budget.maxMinutes === 'number' &&
      Number.isInteger(budget.maxMinutes) &&
      budget.maxMinutes >= 1 &&
      budget.maxMinutes <= 1440
        ? budget.maxMinutes
        : undefined;
    if (maxTurns !== undefined || maxMinutes !== undefined) {
      defaultBudget = {
        ...(maxTurns !== undefined ? { maxTurns } : {}),
        ...(maxMinutes !== undefined ? { maxMinutes } : {}),
      };
    }
  }

  return {
    schemaVersion: 1,
    id: rawId,
    title,
    intent,
    workMode,
    effectClass,
    resourceProfile,
    suitableWhen,
    exitEvidence,
    ...(parallelizableWith.length > 0 ? { parallelizableWith } : {}),
    ...(defaultBudget ? { defaultBudget } : {}),
    guidance,
    source,
  };
}

function readPlaybooksFromDir(dir: string, source: BotPlaybookSource): BotPlaybook[] {
  if (!existsSync(dir)) return [];
  const out: BotPlaybook[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown;
      const normalized = normalizePlaybookObject(parsed, source);
      if (normalized) out.push(normalized);
    } catch {
      // Skip unreadable or malformed custom playbook files without breaking runtime discovery.
    }
  }
  return out;
}

/**
 * Loads the pluggable Playbook catalog with deterministic override priority:
 * built-in neutral assets < controller overrides < repository `.forge/playbooks` overrides.
 */
export function listPlaybooks(controllerHome: string, repoRoot?: string): BotPlaybook[] {
  const catalog = new Map<string, BotPlaybook>();
  for (const pb of readPlaybooksFromDir(resolveBuiltinPlaybooksDir(), 'builtin_asset')) {
    catalog.set(pb.id, pb);
  }
  for (const pb of readPlaybooksFromDir(controllerPlaybooksDir(controllerHome), 'controller_override')) {
    catalog.set(pb.id, pb);
  }
  if (repoRoot?.trim()) {
    for (const pb of readPlaybooksFromDir(repoPlaybooksDir(repoRoot), 'repo_override')) {
      catalog.set(pb.id, pb);
    }
  }
  return [...catalog.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function getPlaybook(controllerHome: string, playbookId: string, repoRoot?: string): BotPlaybook | null {
  const cleanId = playbookId.trim().toLowerCase();
  if (!PLAYBOOK_ID_RE.test(cleanId)) return null;
  return listPlaybooks(controllerHome, repoRoot).find((item) => item.id === cleanId) ?? null;
}

export function upsertControllerPlaybook(controllerHome: string, input: UpsertBotPlaybookInput): BotPlaybook {
  const id = assertValidPlaybookId(input.id);
  const normalized = normalizePlaybookObject({ schemaVersion: 1, ...input, id }, 'controller_override');
  if (!normalized) {
    throw new Error(`BOT_PLAYBOOK_INVALID: ${id}`);
  }
  const dir = controllerPlaybooksDir(controllerHome);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${id}.json`);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const { source: _source, ...persisted } = normalized;
  writeFileSync(tmpPath, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
  return normalized;
}

export function deleteControllerPlaybook(controllerHome: string, playbookId: string): boolean {
  const id = assertValidPlaybookId(playbookId);
  const filePath = join(controllerPlaybooksDir(controllerHome), `${id}.json`);
  if (!existsSync(filePath)) return false;
  rmSync(filePath, { force: true });
  return true;
}

/**
 * Extracts declared playbook/work-mode bindings from a Bot profile (explicit field or metadata).
 */
export function botDeclaredPlaybooks(profile: BotExecutionProfile): string[] {
  const out = new Set<string>();
  for (const id of profile.playbooks ?? []) {
    const clean = id.trim().toLowerCase();
    if (clean) out.add(clean);
  }
  const meta = profile.metadata;
  if (meta && typeof meta === 'object') {
    for (const key of ['playbooks', 'workModes', 'capabilities'] as const) {
      const val = meta[key];
      if (!Array.isArray(val)) continue;
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) out.add(item.trim().toLowerCase());
      }
    }
  }
  return [...out];
}

const LEGACY_ROLE_FALLBACKS: Record<BotPlaybookWorkMode, string[]> = {
  triage: ['product-planner'],
  discover: ['product-discoverer'],
  design: ['product-planner', 'product-discoverer'],
  implement: ['product-builder', 'feature-builder', 'product-dev'],
  verify: ['qa-hardener', 'product-builder'],
  release: ['release-manager'],
  grow_learn: ['growth-operator'],
  grow_act: ['growth-operator'],
  maintain: ['product-builder', 'qa-hardener'],
  custom: [],
};

/**
 * Capability-first Bot resolution for a Playbook:
 * 1. Active profile explicitly declaring this playbook ID or workMode
 * 2. Repository defaultBotId (if active)
 * 3. Legacy role ID fallback (only for backward compatibility with existing profiles)
 * 4. Any active profile bound to the repo
 */
export function resolveBotForPlaybook(
  profiles: BotExecutionProfile[],
  playbook: Pick<BotPlaybook, 'id' | 'workMode'>,
  options: { repoId?: string; defaultBotId?: string; allowLegacyFallback?: boolean } = {},
): BotExecutionProfile | undefined {
  const active = profiles.filter((p) => p.lifecycle !== 'archived');
  const repoId = options.repoId?.trim();
  const isBoundToRepo = (p: BotExecutionProfile): boolean =>
    Boolean(repoId && (p.defaultRepoId === repoId || (p.boundWorkspaceIds ?? []).includes(repoId)));

  const declaredMatches = active.filter((p) => {
    const declared = botDeclaredPlaybooks(p);
    return declared.includes(playbook.id) || declared.includes(playbook.workMode);
  });
  if (declaredMatches.length > 0) {
    return declaredMatches.find(isBoundToRepo) ?? declaredMatches[0];
  }

  if (options.allowLegacyFallback !== false) {
    const legacyIds = LEGACY_ROLE_FALLBACKS[playbook.workMode] ?? [];
    for (const legacyId of legacyIds) {
      const match = active.find((p) => p.botId === legacyId);
      if (!match) continue;
      if (
        (playbook.workMode === 'grow_learn' || playbook.workMode === 'grow_act') &&
        repoId &&
        options.defaultBotId !== legacyId &&
        !isBoundToRepo(match)
      ) {
        continue;
      }
      return match;
    }
  }

  if (options.defaultBotId) {
    const def = active.find((p) => p.botId === options.defaultBotId);
    if (def) return def;
  }

  if (repoId) {
    const bound = active.find(isBoundToRepo);
    if (bound) return bound;
  }

  return active[0];
}
