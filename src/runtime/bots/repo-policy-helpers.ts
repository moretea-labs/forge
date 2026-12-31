import { normalizeDelegationEnvelope, type BotDelegationEnvelope } from './delegation-envelope';
import type {
  BotEnforcementMode,
  BotJourneyCoverageEntry,
  BotProjectStage,
  BotReleaseFacts,
  BotReleaseSubmitPolicy,
  BotRepoPolicy,
} from './types';

export const PROJECT_STAGES = new Set<BotProjectStage>([
  'build',
  'harden',
  'release_converge',
  'discovery',
  'beta_hardening',
  'maintenance',
]);
export const RELEASE_SUBMIT_POLICIES = new Set<BotReleaseSubmitPolicy>([
  'manual_only',
  'auto_testflight',
  'auto_submit_patch',
]);

export function normalizeFocusScopes(values: unknown): string[] | undefined {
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

export function normalizeJourneyCoverage(values: unknown): BotJourneyCoverageEntry[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const out: BotJourneyCoverageEntry[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw === 'string') {
      const journey = raw.trim().slice(0, 128);
      const key = journey.toLowerCase();
      if (!journey || seen.has(key)) continue;
      seen.add(key);
      out.push({ journey });
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      const journey = typeof obj.journey === 'string' ? obj.journey.trim().slice(0, 128) : '';
      const key = journey.toLowerCase();
      if (!journey || seen.has(key)) continue;
      seen.add(key);
      const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 160) : '';
      const rawAudited = typeof obj.lastAuditedAt === 'string' ? obj.lastAuditedAt.trim() : '';
      const lastAuditedAt =
        rawAudited && Number.isFinite(Date.parse(rawAudited)) ? new Date(Date.parse(rawAudited)).toISOString() : '';
      const lastDeliveredVersion =
        typeof obj.lastDeliveredVersion === 'string' ? obj.lastDeliveredVersion.trim().slice(0, 64) : '';
      out.push({
        journey,
        ...(label ? { label } : {}),
        ...(lastAuditedAt ? { lastAuditedAt } : {}),
        ...(lastDeliveredVersion ? { lastDeliveredVersion } : {}),
      });
    }
    if (out.length >= 24) break;
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeReleaseFacts(value: unknown): BotReleaseFacts | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const str = (k: string, max = 64) =>
    typeof obj[k] === 'string' && (obj[k] as string).trim() ? (obj[k] as string).trim().slice(0, max) : undefined;
  const version = str('version', 64);
  const build = str('build', 64);
  const status = str('status', 64);
  const source = str('source', 64);
  const rawObserved = typeof obj.observedAt === 'string' ? obj.observedAt.trim() : '';
  const observedAt =
    rawObserved && Number.isFinite(Date.parse(rawObserved))
      ? new Date(Date.parse(rawObserved)).toISOString()
      : undefined;
  if (!version && !build && !status && !source && !observedAt) return undefined;
  return {
    ...(version ? { version } : {}),
    ...(build ? { build } : {}),
    ...(status ? { status } : {}),
    ...(source ? { source } : {}),
    ...(observedAt ? { observedAt } : {}),
  };
}

export function buildRepoPolicyView(repoId: string, policy: BotRepoPolicy, updatedAt: string): BotRepoPolicy {
  const focusScopes = normalizeFocusScopes(policy.focusScopes);
  const journeyCoverage = normalizeJourneyCoverage(policy.journeyCoverage);
  const stageDirective = typeof policy.stageDirective === 'string' ? policy.stageDirective.trim().slice(0, 500) : '';
  const releaseFacts = normalizeReleaseFacts(policy.releaseFacts);
  const delegationEnvelope = policy.delegationEnvelope
    ? normalizeDelegationEnvelope(policy.delegationEnvelope)
    : undefined;
  const wipCap =
    typeof policy.wipCap === 'number' && Number.isInteger(policy.wipCap) && policy.wipCap >= 1 && policy.wipCap <= 50
      ? policy.wipCap
      : undefined;
  const discoveryBacklogCap =
    typeof policy.discoveryBacklogCap === 'number' &&
    Number.isInteger(policy.discoveryBacklogCap) &&
    policy.discoveryBacklogCap >= 1 &&
    policy.discoveryBacklogCap <= 50
      ? policy.discoveryBacklogCap
      : undefined;
  return {
    repoId,
    enforcementMode: policy.enforcementMode,
    ...(policy.stage && PROJECT_STAGES.has(policy.stage) ? { stage: policy.stage } : {}),
    ...(policy.autoTransition === true ? { autoTransition: true } : {}),
    ...(policy.releaseSubmitPolicy && RELEASE_SUBMIT_POLICIES.has(policy.releaseSubmitPolicy)
      ? { releaseSubmitPolicy: policy.releaseSubmitPolicy }
      : {}),
    ...(focusScopes ? { focusScopes } : {}),
    ...(wipCap !== undefined ? { wipCap } : {}),
    ...(discoveryBacklogCap !== undefined ? { discoveryBacklogCap } : {}),
    ...(journeyCoverage ? { journeyCoverage } : {}),
    ...(stageDirective ? { stageDirective } : {}),
    ...(policy.releaseRequirementId
      ? {
          releaseRequirementId: policy.releaseRequirementId,
          releaseBugIds: policy.releaseBugIds ?? [],
          releaseTaskIds: policy.releaseTaskIds ?? [],
        }
      : {}),
    ...(releaseFacts ? { releaseFacts } : {}),
    ...(delegationEnvelope ? { delegationEnvelope } : {}),
    ...(policy.defaultBotId?.trim() ? { defaultBotId: policy.defaultBotId.trim() } : {}),
    updatedAt: policy.updatedAt ?? updatedAt,
  };
}

export interface MergeRepoPolicyInput {
  repoId: string;
  enforcementMode: BotEnforcementMode;
  defaultBotId?: string;
  stage?: BotProjectStage | null;
  autoTransition?: boolean | null;
  releaseSubmitPolicy?: BotReleaseSubmitPolicy | null;
  focusScopes?: string[] | null;
  wipCap?: number | null;
  discoveryBacklogCap?: number | null;
  journeyCoverage?: Array<BotJourneyCoverageEntry | string> | null;
  stageDirective?: string | null;
  releaseRequirementId?: string;
  releaseBugIds: string[];
  releaseTaskIds: string[];
  releaseFacts?: BotReleaseFacts | null;
  delegationEnvelope?: BotDelegationEnvelope | Record<string, unknown> | null;
  nowIso: string;
}

export function mergeRepoPolicyFields(existing: BotRepoPolicy | undefined, input: MergeRepoPolicyInput): BotRepoPolicy {
  let nextStage: BotProjectStage | undefined =
    existing?.stage && PROJECT_STAGES.has(existing.stage) ? existing.stage : undefined;
  if (input.stage === null) nextStage = undefined;
  else if (input.stage !== undefined) {
    if (!PROJECT_STAGES.has(input.stage)) throw new Error(`BOT_REPO_POLICY_STAGE_INVALID: ${String(input.stage)}`);
    nextStage = input.stage;
  }

  let nextAutoTransition: boolean | undefined = existing?.autoTransition === true ? true : undefined;
  if (input.autoTransition === null || input.autoTransition === false) nextAutoTransition = undefined;
  else if (input.autoTransition === true) nextAutoTransition = true;

  let nextReleaseSubmitPolicy: BotReleaseSubmitPolicy | undefined =
    existing?.releaseSubmitPolicy && RELEASE_SUBMIT_POLICIES.has(existing.releaseSubmitPolicy)
      ? existing.releaseSubmitPolicy
      : undefined;
  if (input.releaseSubmitPolicy === null) nextReleaseSubmitPolicy = undefined;
  else if (input.releaseSubmitPolicy !== undefined) {
    if (!RELEASE_SUBMIT_POLICIES.has(input.releaseSubmitPolicy)) {
      throw new Error(`BOT_REPO_POLICY_RELEASE_SUBMIT_POLICY_INVALID: ${String(input.releaseSubmitPolicy)}`);
    }
    nextReleaseSubmitPolicy = input.releaseSubmitPolicy;
  }

  let nextFocusScopes: string[] | undefined = normalizeFocusScopes(existing?.focusScopes);
  if (input.focusScopes === null) nextFocusScopes = undefined;
  else if (input.focusScopes !== undefined) nextFocusScopes = normalizeFocusScopes(input.focusScopes);

  let nextWipCap: number | undefined =
    typeof existing?.wipCap === 'number' &&
    Number.isInteger(existing.wipCap) &&
    existing.wipCap >= 1 &&
    existing.wipCap <= 50
      ? existing.wipCap
      : undefined;
  if (input.wipCap === null) nextWipCap = undefined;
  else if (input.wipCap !== undefined) {
    if (!Number.isInteger(input.wipCap) || input.wipCap < 1 || input.wipCap > 50) {
      throw new Error(`BOT_REPO_POLICY_WIP_CAP_INVALID: ${String(input.wipCap)}`);
    }
    nextWipCap = input.wipCap;
  }

  let nextDiscoveryBacklogCap: number | undefined =
    typeof existing?.discoveryBacklogCap === 'number' &&
    Number.isInteger(existing.discoveryBacklogCap) &&
    existing.discoveryBacklogCap >= 1 &&
    existing.discoveryBacklogCap <= 50
      ? existing.discoveryBacklogCap
      : undefined;
  if (input.discoveryBacklogCap === null) nextDiscoveryBacklogCap = undefined;
  else if (input.discoveryBacklogCap !== undefined) {
    if (
      !Number.isInteger(input.discoveryBacklogCap) ||
      input.discoveryBacklogCap < 1 ||
      input.discoveryBacklogCap > 50
    ) {
      throw new Error(`BOT_REPO_POLICY_DISCOVERY_BACKLOG_CAP_INVALID: ${String(input.discoveryBacklogCap)}`);
    }
    nextDiscoveryBacklogCap = input.discoveryBacklogCap;
  }

  let nextJourneyCoverage: BotJourneyCoverageEntry[] | undefined = normalizeJourneyCoverage(existing?.journeyCoverage);
  if (input.journeyCoverage === null) nextJourneyCoverage = undefined;
  else if (input.journeyCoverage !== undefined) {
    nextJourneyCoverage = normalizeJourneyCoverage(input.journeyCoverage);
  }

  let nextStageDirective: string | undefined = existing?.stageDirective?.trim() || undefined;
  if (input.stageDirective === null || input.stageDirective === '') nextStageDirective = undefined;
  else if (typeof input.stageDirective === 'string') {
    nextStageDirective = input.stageDirective.trim().slice(0, 500) || undefined;
  }

  let nextReleaseFacts: BotReleaseFacts | undefined = normalizeReleaseFacts(existing?.releaseFacts);
  if (input.releaseFacts === null) nextReleaseFacts = undefined;
  else if (input.releaseFacts !== undefined) nextReleaseFacts = normalizeReleaseFacts(input.releaseFacts);

  let nextDelegationEnvelope: BotDelegationEnvelope | undefined = normalizeDelegationEnvelope(
    input.delegationEnvelope,
    existing?.delegationEnvelope,
    input.delegationEnvelope !== undefined ? input.nowIso : undefined,
  );
  // Keep releaseSubmitPolicy and delegationEnvelope.releasePolicy synchronized as a single authority.
  if (nextDelegationEnvelope?.releasePolicy && input.releaseSubmitPolicy === undefined) {
    nextReleaseSubmitPolicy = nextDelegationEnvelope.releasePolicy;
  } else if (nextReleaseSubmitPolicy && nextDelegationEnvelope && input.releaseSubmitPolicy !== undefined) {
    nextDelegationEnvelope = {
      ...nextDelegationEnvelope,
      releasePolicy: nextReleaseSubmitPolicy,
      updatedAt: input.nowIso,
    };
  }

  return {
    repoId: input.repoId,
    enforcementMode: input.enforcementMode,
    ...(nextStage ? { stage: nextStage } : {}),
    ...(nextAutoTransition ? { autoTransition: true } : {}),
    ...(nextReleaseSubmitPolicy ? { releaseSubmitPolicy: nextReleaseSubmitPolicy } : {}),
    ...(nextFocusScopes ? { focusScopes: nextFocusScopes } : {}),
    ...(nextWipCap !== undefined ? { wipCap: nextWipCap } : {}),
    ...(nextDiscoveryBacklogCap !== undefined ? { discoveryBacklogCap: nextDiscoveryBacklogCap } : {}),
    ...(nextJourneyCoverage ? { journeyCoverage: nextJourneyCoverage } : {}),
    ...(nextStageDirective ? { stageDirective: nextStageDirective } : {}),
    ...(input.releaseRequirementId
      ? {
          releaseRequirementId: input.releaseRequirementId,
          releaseBugIds: [...new Set(input.releaseBugIds)],
          releaseTaskIds: [...new Set(input.releaseTaskIds)],
        }
      : {}),
    ...(nextReleaseFacts ? { releaseFacts: nextReleaseFacts } : {}),
    ...(nextDelegationEnvelope ? { delegationEnvelope: nextDelegationEnvelope } : {}),
    ...(input.defaultBotId ? { defaultBotId: input.defaultBotId } : {}),
    updatedAt: input.nowIso,
  };
}
