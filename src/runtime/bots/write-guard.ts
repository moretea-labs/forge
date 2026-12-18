import { matchPathPattern } from './gate-telemetry';
import { getBotProfile, listBotSessionRuns, readBotSessionRun } from './store';
import type { BotPhaseWritePolicy } from './types';

export interface BotWriteGuardInput {
  controllerHome: string;
  botRunId?: string;
  repoId?: string;
  targetPaths?: string[];
  isMutating?: boolean;
  operation: 'direct_edit' | 'execute_command';
}

export interface BotWriteGuardResult {
  allowed: boolean;
  phaseId?: string;
  writePolicy?: BotPhaseWritePolicy;
  reasons: string[];
  violatedPaths: string[];
}

export function assertRequirementExclusive(
  controllerHome: string,
  input: { repoId?: string; requirementId?: string | null; excludeRunId?: string },
): void {
  const repoId = input.repoId?.trim();
  const requirementId = input.requirementId?.trim();
  if (!repoId || !requirementId) return;
  const activeRuns = listBotSessionRuns(controllerHome, {
    repoId,
    status: 'active',
    limit: 100,
  });
  for (const run of activeRuns) {
    if (input.excludeRunId && run.runId === input.excludeRunId) continue;
    if (run.activeRequirementId !== requirementId) continue;
    const bot = getBotProfile(controllerHome, run.botId);
    const phases = bot?.cadencePolicy?.phases ?? [];
    const phase = phases[run.activePhaseIndex] ?? phases[0];
    if (phase?.writePolicy === 'readonly') continue;
    throw new Error(
      `BOT_REQUIREMENT_ALREADY_ACTIVE: ${requirementId} is already owned by ${run.runId} (bot=${run.botId})`,
    );
  }
}

export function evaluateBotWriteGuard(input: BotWriteGuardInput): BotWriteGuardResult {
  const runId = typeof input.botRunId === 'string' ? input.botRunId.trim() : '';
  if (!runId) {
    return { allowed: true, reasons: [], violatedPaths: [] };
  }

  const run = readBotSessionRun(input.controllerHome, runId);
  if (!run) {
    return {
      allowed: false,
      reasons: [`BOT_WRITE_GUARD_RUN_NOT_FOUND: ${runId}`],
      violatedPaths: [],
    };
  }
  if (run.status !== 'active') {
    return {
      allowed: false,
      reasons: [`BOT_WRITE_GUARD_RUN_INACTIVE: ${runId} (${run.status})`],
      violatedPaths: [],
    };
  }
  if (input.repoId && run.repoId && input.repoId !== run.repoId) {
    return {
      allowed: false,
      reasons: [`BOT_WRITE_GUARD_REPO_MISMATCH: run ${runId} is bound to ${run.repoId}, not ${input.repoId}`],
      violatedPaths: [],
    };
  }

  const bot = getBotProfile(input.controllerHome, run.botId);
  if (!bot) {
    return {
      allowed: false,
      reasons: [`BOT_WRITE_GUARD_BOT_NOT_FOUND: ${run.botId}`],
      violatedPaths: [],
    };
  }

  const phases = bot.cadencePolicy?.phases ?? [];
  const phase = phases[run.activePhaseIndex] ?? phases[0];
  if (!phase) {
    return { allowed: true, reasons: [], violatedPaths: [] };
  }

  if (input.isMutating === false) {
    return {
      allowed: true,
      phaseId: phase.id,
      writePolicy: phase.writePolicy,
      reasons: [],
      violatedPaths: [],
    };
  }

  const targetPaths = Array.isArray(input.targetPaths)
    ? Array.from(new Set(input.targetPaths.map((p) => p.trim()).filter(Boolean)))
    : [];
  const reasons: string[] = [];
  const violatedPaths: string[] = [];

  if (phase.writePolicy === 'readonly') {
    reasons.push(`READONLY_PHASE (${phase.id}): ${input.operation} mutation blocked`);
    for (const p of targetPaths) violatedPaths.push(p);
  }

  const denyPatterns = phase.exitGate?.denyPathPatterns;
  if (Array.isArray(denyPatterns) && denyPatterns.length > 0 && targetPaths.length > 0) {
    const denied = targetPaths.filter((target) =>
      denyPatterns.some((pattern) => matchPathPattern(target, pattern)),
    );
    if (denied.length > 0) {
      for (const p of denied) violatedPaths.push(p);
      reasons.push(`DENIED_PATH_MUTATION (${phase.id}): ${denied.slice(0, 5).join(', ')}`);
    }
  }

  if (
    phase.writePolicy === 'scoped' &&
    Array.isArray(run.allowedPaths) &&
    run.allowedPaths.length > 0 &&
    targetPaths.length > 0
  ) {
    const outOfBounds = targetPaths.filter(
      (target) => !run.allowedPaths!.some((allowed) => matchPathPattern(target, allowed)),
    );
    if (outOfBounds.length > 0) {
      for (const p of outOfBounds) violatedPaths.push(p);
      reasons.push(
        `SCOPED_PHASE_OUT_OF_BOUNDS (${phase.id}): ${outOfBounds.slice(0, 5).join(', ')} (allowed: ${run.allowedPaths.join(', ')})`,
      );
    }
  }

  // Concurrent multi-specialist write-lease isolation on the same repository:
  // readonly specialists never conflict; scoped specialists with disjoint paths run in parallel.
  const effectiveRepoId = input.repoId ?? run.repoId;
  if (effectiveRepoId && phase.writePolicy !== 'readonly' && targetPaths.length > 0) {
    const peerRuns = listBotSessionRuns(input.controllerHome, {
      repoId: effectiveRepoId,
      status: 'active',
      limit: 50,
    });
    for (const peer of peerRuns) {
      if (peer.runId === run.runId) continue;
      const peerBot = getBotProfile(input.controllerHome, peer.botId);
      const peerPhases = peerBot?.cadencePolicy?.phases ?? [];
      const peerPhase = peerPhases[peer.activePhaseIndex] ?? peerPhases[0];
      const peerPolicy: BotPhaseWritePolicy = peerPhase?.writePolicy ?? 'open';
      if (peerPolicy === 'readonly') continue;

      if (peerPolicy === 'open' || !Array.isArray(peer.allowedPaths) || peer.allowedPaths.length === 0) {
        for (const p of targetPaths) violatedPaths.push(p);
        reasons.push(
          `CONCURRENT_BOT_PATH_CONFLICT (peer=${peer.runId}, bot=${peer.botId}, policy=${peerPolicy}): ${targetPaths.slice(0, 5).join(', ')}`,
        );
        continue;
      }

      const conflicting = targetPaths.filter((target) =>
        peer.allowedPaths!.some((peerAllowed) => matchPathPattern(target, peerAllowed)),
      );
      if (conflicting.length > 0) {
        for (const p of conflicting) violatedPaths.push(p);
        reasons.push(
          `CONCURRENT_BOT_PATH_CONFLICT (peer=${peer.runId}, bot=${peer.botId}): ${conflicting.slice(0, 5).join(', ')}`,
        );
      }
    }
  }

  return {
    allowed: reasons.length === 0,
    phaseId: phase.id,
    writePolicy: phase.writePolicy,
    reasons,
    violatedPaths: Array.from(new Set(violatedPaths)),
  };
}

export function enforceBotWriteGuard(input: BotWriteGuardInput): void {
  const verdict = evaluateBotWriteGuard(input);
  if (!verdict.allowed) {
    throw new Error(`BOT_WRITE_GUARD_BLOCKED: ${verdict.reasons.join(' | ')}`);
  }
}
