import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DEFAULT_CONDUCTOR_FRESHNESS_MS = 4 * 60 * 60 * 1000;

export function sharedBotProfilesPath(controllerHome: string): string {
  return join(resolve(controllerHome), 'config', 'bots', 'profiles.json');
}

export function sharedConductorHistoryPath(controllerHome: string, repoId: string): string {
  const safeRepo = repoId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safeRepo) throw new Error('BOT_CONDUCTOR_REPO_ID_REQUIRED');
  return join(resolve(controllerHome), 'bots', 'conductor', `${safeRepo}.json`);
}

interface MinimalRepoPolicySnapshot {
  stage?: string;
  delegationEnvelope?: {
    mode?: string;
    maxEffectClass?: 'readonly' | 'workspace_write' | 'remote_write';
    expiresAt?: string;
  };
}

export interface SharedDelegationEffectEnvelope {
  expired: boolean;
  expiresAt?: string;
  effectiveMaxEffectClass: 'readonly' | 'workspace_write' | 'remote_write';
}

export function resolveSharedDelegationEffectEnvelope(
  controllerHome: string,
  repoId: string,
  now: Date = new Date(),
): SharedDelegationEffectEnvelope {
  const policy = readRepoPolicySnapshot(controllerHome, repoId);
  const env = policy?.delegationEnvelope;
  const mode = env?.mode ?? 'bounded_auto';
  const maxEffectClass = env?.maxEffectClass ?? 'workspace_write';
  const expiresAt = env?.expiresAt;
  const expiresMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const expired = Number.isFinite(expiresMs) && expiresMs <= now.getTime();
  const effectiveMaxEffectClass: 'readonly' | 'workspace_write' | 'remote_write' = expired
    ? 'readonly'
    : mode === 'supervised' && maxEffectClass === 'remote_write'
      ? 'workspace_write'
      : maxEffectClass;
  return {
    expired,
    ...(expiresAt ? { expiresAt } : {}),
    effectiveMaxEffectClass,
  };
}

function readRepoPolicySnapshot(controllerHome: string, repoId: string): MinimalRepoPolicySnapshot | null {
  const cleanRepoId = repoId.trim();
  if (!cleanRepoId) return null;
  const filePath = sharedBotProfilesPath(controllerHome);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      repoPolicies?: Record<string, MinimalRepoPolicySnapshot>;
    };
    const policy = parsed?.repoPolicies?.[cleanRepoId];
    return policy && typeof policy === 'object' ? policy : null;
  } catch {
    return null;
  }
}

/**
 * Lightweight cycle-free read-only guard for sibling Runtime layers
 * (workflows, extensions, global-scheduler) to honor a repository's
 * Delegation Envelope fail-closed without importing `src/runtime/bots`.
 */
export function assertDelegationEnvelopeAllowsMutation(
  controllerHome: string,
  repoId: string,
  subjectLabel: string,
  now: Date = new Date(),
): void {
  const policy = readRepoPolicySnapshot(controllerHome, repoId);
  const env = policy?.delegationEnvelope;
  if (!env) return;
  const expiresMs = env.expiresAt ? Date.parse(env.expiresAt) : Number.NaN;
  if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
    throw new Error(
      `DELEGATION_ENVELOPE_EXPIRED: ${subjectLabel} blocked until the repository Delegation Envelope is renewed.`,
    );
  }
  if (env.mode === 'supervised') {
    throw new Error(
      `DELEGATION_ENVELOPE_SUPERVISED_REQUIRED: ${subjectLabel} blocked while repository Delegation Envelope is in supervised mode.`,
    );
  }
}

/**
 * Pure read-only readiness check used by GlobalScheduler to surface
 * `model_owned_auto` repositories that have open work and no active Conductor plan.
 */
export function isModelOwnedRepoReadyForConductor(
  controllerHome: string,
  repoId: string,
  nowMs: number = Date.now(),
  freshnessMs: number = DEFAULT_CONDUCTOR_FRESHNESS_MS,
): boolean {
  const policy = readRepoPolicySnapshot(controllerHome, repoId);
  if (policy?.stage) return false;
  const env = policy?.delegationEnvelope;
  if (env) {
    const expiresMs = env.expiresAt ? Date.parse(env.expiresAt) : Number.NaN;
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
    if (env.mode === 'supervised') return false;
  }
  try {
    const filePath = sharedConductorHistoryPath(controllerHome, repoId);
    if (!existsSync(filePath)) return true;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      decisions?: Array<{
        decidedAt?: string;
        outcome?: unknown;
        admittedUnits?: unknown[];
      }>;
    };
    const decisions = Array.isArray(parsed.decisions) ? parsed.decisions : [];
    for (let i = decisions.length - 1; i >= Math.max(0, decisions.length - 5); i -= 1) {
      const decision = decisions[i];
      if (!decision || decision.outcome) continue;
      if (!Array.isArray(decision.admittedUnits) || decision.admittedUnits.length === 0) continue;
      const decidedMs = decision.decidedAt ? Date.parse(decision.decidedAt) : Number.NaN;
      if (Number.isFinite(decidedMs) && nowMs - decidedMs <= freshnessMs && nowMs - decidedMs >= -60_000) {
        return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}
