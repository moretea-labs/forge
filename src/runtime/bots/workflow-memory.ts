import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { BotExecutionProfile, BotProjectStage, BotSessionRun } from './types';
import { getBotRepoPolicy, listBotProfiles } from './store';

export const BOT_WORKFLOW_MEMORY_SCHEMA_VERSION = 1;
const MAX_WORKFLOW_MEMORIES = 200;
const MAX_CHECKPOINT_SUMMARIES = 6;
const MAX_TRIGGER_KEYWORDS = 16;

export interface BotWorkflowReplayAction {
  capabilityId: 'bot.control';
  action: 'session_open';
  mode: 'replay' | 'refine';
  label: string;
  arguments: {
    bot_id: string;
    repo_id?: string;
    requirement_id?: string;
    allowed_paths?: string[];
    new_run?: boolean;
  };
}

export interface BotWorkflowMemoryRecord {
  memoryId: string;
  botId: string;
  repoId?: string;
  workflowId?: string;
  stage?: BotProjectStage;
  focusScopes: string[];
  triggerKeywords: string[];
  checkpointSummaries: string[];
  lastRunId: string;
  lastRequirementId?: string;
  lastSummary?: string;
  allowedPaths?: string[];
  successCount: number;
  firstSucceededAt: string;
  lastSucceededAt: string;
}

export interface BotWorkflowMemoryMatch {
  memory: BotWorkflowMemoryRecord;
  score: number;
  matchReasons: string[];
  replayAction: BotWorkflowReplayAction;
  refineAction: BotWorkflowReplayAction;
}

interface BotWorkflowMemoryStoreFile {
  schemaVersion: number;
  memories: BotWorkflowMemoryRecord[];
}

export function botWorkflowMemoriesPath(controllerHome: string): string {
  return join(resolve(controllerHome), 'config', 'bots', 'workflow-memories.json');
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

function readStore(controllerHome: string): BotWorkflowMemoryStoreFile {
  const filePath = botWorkflowMemoriesPath(controllerHome);
  if (!existsSync(filePath)) {
    return { schemaVersion: BOT_WORKFLOW_MEMORY_SCHEMA_VERSION, memories: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<BotWorkflowMemoryStoreFile>;
    const memories = Array.isArray(parsed.memories)
      ? parsed.memories.filter((item): item is BotWorkflowMemoryRecord => Boolean(item && typeof item.memoryId === 'string' && typeof item.botId === 'string'))
      : [];
    return {
      schemaVersion: BOT_WORKFLOW_MEMORY_SCHEMA_VERSION,
      memories,
    };
  } catch {
    return { schemaVersion: BOT_WORKFLOW_MEMORY_SCHEMA_VERSION, memories: [] };
  }
}

function dedupeStrings(values: Array<string | undefined | null>, maxItems: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function extractTriggerKeywords(input: {
  botId: string;
  workflowId?: string;
  requirementId?: string | null;
  focusTag?: string | null;
  focusScopes: string[];
  summary?: string;
}): string[] {
  const rawTokens: string[] = [];
  if (input.workflowId) rawTokens.push(input.workflowId);
  if (input.focusTag) rawTokens.push(input.focusTag);
  if (input.requirementId) {
    rawTokens.push(input.requirementId);
    for (const part of input.requirementId.split(/[-_]/)) {
      if (part.length >= 3 && part !== 'REQ') rawTokens.push(part.toLowerCase());
    }
  }
  for (const scope of input.focusScopes) {
    rawTokens.push(scope);
  }
  if (input.summary) {
    const matches = input.summary.match(/[A-Za-z0-9][A-Za-z0-9_./-]{2,31}/g) ?? [];
    for (const token of matches) {
      if (/^(the|and|for|with|from|that|this|was|were|are|has|have|had|into|done|rev|pass|passed)$/i.test(token)) {
        continue;
      }
      rawTokens.push(token.toLowerCase());
    }
  }
  return dedupeStrings(rawTokens, MAX_TRIGGER_KEYWORDS);
}

function extractCheckpointSummaries(run: BotSessionRun, completionSummary?: string): string[] {
  const candidates: string[] = [];
  if (completionSummary?.trim()) {
    candidates.push(completionSummary.trim().slice(0, 280));
  }
  if (run.completionSummary?.trim()) {
    candidates.push(run.completionSummary.trim().slice(0, 280));
  }
  if (run.phaseArtifacts) {
    for (const [phaseId, artifacts] of Object.entries(run.phaseArtifacts)) {
      const summary = artifacts.summary?.trim() || artifacts.reviewVerdict?.trim();
      if (summary) candidates.push(`${phaseId}: ${summary.slice(0, 240)}`);
    }
  }
  return dedupeStrings(candidates, MAX_CHECKPOINT_SUMMARIES);
}

function computeMemoryId(input: {
  botId: string;
  repoId?: string;
  workflowId?: string;
  focusScopes: string[];
  requirementId?: string | null;
}): string {
  const scopeKey = input.focusScopes.slice().sort().join(',');
  const seed = [
    input.botId.trim().toLowerCase(),
    input.repoId?.trim() ?? '',
    input.workflowId?.trim() ?? '',
    scopeKey,
    input.workflowId || scopeKey ? '' : (input.requirementId?.trim() ?? ''),
  ].join('|');
  const digest = createHash('sha256').update(seed).digest('hex').slice(0, 12);
  return `wfmem-${digest}`;
}

export function buildBotWorkflowReplayActions(
  memory: BotWorkflowMemoryRecord,
  options?: { repoId?: string },
): {
  replayAction: BotWorkflowReplayAction;
  refineAction: BotWorkflowReplayAction;
} {
  // Never re-attach lastRequirementId: workflow memories are only recorded on clean completion,
  // so that requirement is already closed. Callers pass a fresh requirement_id when needed.
  const targetRepoId = options?.repoId?.trim() || memory.repoId;
  const baseArgs = {
    bot_id: memory.botId,
    ...(targetRepoId ? { repo_id: targetRepoId } : {}),
    ...(memory.allowedPaths && memory.allowedPaths.length > 0 ? { allowed_paths: memory.allowedPaths } : {}),
  };
  return {
    replayAction: {
      capabilityId: 'bot.control',
      action: 'session_open',
      mode: 'replay',
      label: memory.workflowId ? `Replay ${memory.workflowId}` : `Replay ${memory.botId}`,
      arguments: { ...baseArgs },
    },
    refineAction: {
      capabilityId: 'bot.control',
      action: 'session_open',
      mode: 'refine',
      label: memory.workflowId ? `Refine ${memory.workflowId}` : `Refine ${memory.botId}`,
      arguments: { ...baseArgs, new_run: true },
    },
  };
}

export function listBotWorkflowMemories(
  controllerHome: string,
  filter?: {
    botId?: string;
    repoId?: string;
    workflowId?: string;
    limit?: number;
  },
): BotWorkflowMemoryRecord[] {
  let memories = readStore(controllerHome).memories;
  if (filter?.botId?.trim()) {
    const botId = filter.botId.trim();
    memories = memories.filter((item) => item.botId === botId);
  }
  if (filter?.repoId?.trim()) {
    const repoId = filter.repoId.trim();
    memories = memories.filter((item) => item.repoId === repoId);
  }
  if (filter?.workflowId?.trim()) {
    const workflowId = filter.workflowId.trim();
    memories = memories.filter((item) => item.workflowId === workflowId);
  }
  if (typeof filter?.limit === 'number' && Number.isFinite(filter.limit)) {
    const limit = Math.max(1, Math.min(MAX_WORKFLOW_MEMORIES, Math.trunc(filter.limit)));
    memories = memories.slice(0, limit);
  }
  return memories;
}

export function recordSuccessfulWorkflowMemory(
  controllerHome: string,
  input: {
    bot: Pick<BotExecutionProfile, 'botId' | 'workflowId'>;
    run: BotSessionRun;
    stage?: BotProjectStage;
    focusScopes?: string[];
    summary?: string;
    now?: Date;
  },
): BotWorkflowMemoryRecord {
  const nowIso = (input.now ?? new Date()).toISOString();
  const store = readStore(controllerHome);
  const workflowId = input.run.workflowId?.trim() || input.bot.workflowId?.trim() || undefined;
  const focusScopes = dedupeStrings(input.focusScopes ?? [], 12);
  const memoryId = computeMemoryId({
    botId: input.bot.botId,
    repoId: input.run.repoId,
    workflowId,
    focusScopes,
    requirementId: input.run.activeRequirementId,
  });

  const checkpoints = extractCheckpointSummaries(input.run, input.summary);
  const triggerKeywords = extractTriggerKeywords({
    botId: input.bot.botId,
    workflowId,
    requirementId: input.run.activeRequirementId,
    focusTag: input.run.lastFocusTag,
    focusScopes,
    summary: input.summary ?? input.run.completionSummary,
  });

  const existingIndex = store.memories.findIndex((item) => item.memoryId === memoryId);
  const existing = existingIndex >= 0 ? store.memories[existingIndex] : undefined;

  const updated: BotWorkflowMemoryRecord = {
    memoryId,
    botId: input.bot.botId,
    ...(input.run.repoId ? { repoId: input.run.repoId } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(input.stage ? { stage: input.stage } : existing?.stage ? { stage: existing.stage } : {}),
    focusScopes: dedupeStrings([...(existing?.focusScopes ?? []), ...focusScopes], 12),
    triggerKeywords: dedupeStrings([...triggerKeywords, ...(existing?.triggerKeywords ?? [])], MAX_TRIGGER_KEYWORDS),
    checkpointSummaries: dedupeStrings([...checkpoints, ...(existing?.checkpointSummaries ?? [])], MAX_CHECKPOINT_SUMMARIES),
    lastRunId: input.run.runId,
    ...(input.run.activeRequirementId ? { lastRequirementId: input.run.activeRequirementId } : existing?.lastRequirementId ? { lastRequirementId: existing.lastRequirementId } : {}),
    ...(input.summary?.trim()
      ? { lastSummary: input.summary.trim().slice(0, 400) }
      : existing?.lastSummary
        ? { lastSummary: existing.lastSummary }
        : {}),
    ...(input.run.allowedPaths && input.run.allowedPaths.length > 0
      ? { allowedPaths: input.run.allowedPaths.slice(0, 24) }
      : existing?.allowedPaths
        ? { allowedPaths: existing.allowedPaths }
        : {}),
    successCount: (existing?.successCount ?? 0) + 1,
    firstSucceededAt: existing?.firstSucceededAt ?? nowIso,
    lastSucceededAt: nowIso,
  };

  if (existingIndex >= 0) {
    store.memories[existingIndex] = updated;
  } else {
    store.memories.unshift(updated);
  }
  store.memories.sort((a, b) => b.lastSucceededAt.localeCompare(a.lastSucceededAt));
  if (store.memories.length > MAX_WORKFLOW_MEMORIES) {
    store.memories = store.memories.slice(0, MAX_WORKFLOW_MEMORIES);
  }

  writeJsonAtomic(botWorkflowMemoriesPath(controllerHome), store);
  return updated;
}

export function recallMatchingWorkflowMemories(
  controllerHome: string,
  query: {
    botId?: string;
    repoId?: string;
    workflowId?: string;
    requirementId?: string | null;
    focusScopes?: string[];
    limit?: number;
  },
): BotWorkflowMemoryMatch[] {
  const limit =
    typeof query.limit === 'number' && Number.isFinite(query.limit)
      ? Math.max(1, Math.min(10, Math.trunc(query.limit)))
      : 3;
  const memories = readStore(controllerHome).memories;
  if (memories.length === 0) return [];
  const archivedBotIds = new Set(
    listBotProfiles(controllerHome, { includeArchived: true })
      .filter((profile) => profile.lifecycle === 'archived')
      .map((profile) => profile.botId),
  );

  const queryScopes = new Set((query.focusScopes ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const reqTokens = new Set(
    (query.requirementId ?? '')
      .split(/[-_]/)
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length >= 3 && part !== 'req'),
  );

  const scored: BotWorkflowMemoryMatch[] = [];
  for (const memory of memories) {
    if (archivedBotIds.has(memory.botId)) continue;
    let score = 0;
    const matchReasons: string[] = [];

    if (query.workflowId && memory.workflowId && query.workflowId === memory.workflowId) {
      score += 50;
      matchReasons.push(`workflow:${memory.workflowId}`);
    }
    if (query.repoId && memory.repoId && query.repoId === memory.repoId) {
      score += 30;
      matchReasons.push(`repo:${memory.repoId}`);
    }
    if (query.botId && query.botId === memory.botId) {
      score += 20;
      matchReasons.push(`bot:${memory.botId}`);
    }
    if (queryScopes.size > 0 && memory.focusScopes.length > 0) {
      const overlap = memory.focusScopes.filter((s) => queryScopes.has(s.toLowerCase()));
      if (overlap.length > 0) {
        score += Math.min(20, overlap.length * 10);
        matchReasons.push(`scope:${overlap[0]}`);
      }
    }
    if (query.requirementId && memory.lastRequirementId === query.requirementId) {
      score += 25;
      matchReasons.push(`req:${query.requirementId}`);
    } else if (reqTokens.size > 0) {
      const memKeywords = new Set(memory.triggerKeywords.map((k) => k.toLowerCase()));
      const matchedToken = Array.from(reqTokens).find((token) => memKeywords.has(token));
      if (matchedToken) {
        score += 10;
        matchReasons.push(`keyword:${matchedToken}`);
      }
    }

    if (score <= 0) continue;
    // Slightly boost proven workflows with repeated clean completions
    score += Math.min(10, Math.max(0, memory.successCount - 1) * 2);

    const targetRepoId = query.repoId?.trim();
    const { replayAction, refineAction } = buildBotWorkflowReplayActions(
      memory,
      targetRepoId ? { repoId: targetRepoId } : undefined,
    );
    scored.push({ memory, score, matchReasons, replayAction, refineAction });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.memory.lastSucceededAt.localeCompare(a.memory.lastSucceededAt);
  });

  return scored.slice(0, limit);
}

export function recallWorkflowMemoriesForRun(
  controllerHome: string,
  bot: Pick<BotExecutionProfile, 'botId' | 'workflowId'>,
  run: BotSessionRun,
): BotWorkflowMemoryMatch[] {
  return recallMatchingWorkflowMemories(controllerHome, {
    botId: bot.botId,
    repoId: run.repoId,
    workflowId: run.workflowId ?? bot.workflowId,
    requirementId: run.activeRequirementId,
    focusScopes: run.repoId ? getBotRepoPolicy(controllerHome, run.repoId)?.focusScopes : undefined,
  });
}

export function captureWorkflowMemoryOnCleanCompletion(
  controllerHome: string,
  bot: Pick<BotExecutionProfile, 'botId' | 'workflowId' | 'lifecycle'> | undefined,
  run: BotSessionRun,
  summary: string | undefined,
  now: Date,
): BotWorkflowMemoryRecord | undefined {
  if (!bot || bot.lifecycle === 'archived') return undefined;
  try {
    const repoPolicy = run.repoId ? getBotRepoPolicy(controllerHome, run.repoId) : undefined;
    return recordSuccessfulWorkflowMemory(controllerHome, {
      bot,
      run,
      stage: repoPolicy?.stage,
      focusScopes: repoPolicy?.focusScopes,
      summary: summary ?? run.completionSummary,
      now,
    });
  } catch {
    return undefined;
  }
}
