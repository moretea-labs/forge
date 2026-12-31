import type {
  BotDelegationAutopilotPolicy,
  BotDelegationEnvelope,
  BotDelegationGrowthPolicy,
  BotPlaybookEffectClass,
  BotPlaybookWorkMode,
  BotReleaseSubmitPolicy,
  BotRepoPolicy,
  DelegationAutonomyMode,
  DelegationEffectCeiling,
} from './types';

export type {
  BotDelegationAutopilotPolicy,
  BotDelegationEnvelope,
  BotDelegationGrowthPolicy,
  DelegationAutonomyMode,
  DelegationEffectCeiling,
} from './types';

export interface ResolvedDelegationEnvelope extends BotDelegationEnvelope {
  expired: boolean;
  effectiveMaxEffectClass: DelegationEffectCeiling;
  effectiveAllowParallelUnits: boolean;
  effectiveMaxParallelUnits: number;
  effectiveReleasePolicy: BotReleaseSubmitPolicy;
  effectiveGrowthExternalPublish: boolean;
}

export interface EnvelopeAdmissionResult {
  allowed: boolean;
  code?:
    | 'ENVELOPE_EXPIRED'
    | 'ENVELOPE_SUPERVISED_WRITE_APPROVAL_REQUIRED'
    | 'ENVELOPE_EFFECT_CEILING_EXCEEDED'
    | 'ENVELOPE_PLAYBOOK_DENIED'
    | 'ENVELOPE_PLAYBOOK_NOT_ALLOWED'
    | 'ENVELOPE_GROWTH_EXTERNAL_DENIED'
    | 'ENVELOPE_PARALLEL_LIMIT_REACHED';
  reason?: string;
  requiresUserApproval: boolean;
  escalationScope?: string;
}

const VALID_MODES = new Set<DelegationAutonomyMode>(['supervised', 'bounded_auto', 'full_delegation']);
const VALID_EFFECTS = new Set<DelegationEffectCeiling>(['readonly', 'workspace_write', 'remote_write']);
const VALID_RELEASE_POLICIES = new Set<BotReleaseSubmitPolicy>(['manual_only', 'auto_testflight', 'auto_submit_patch']);
const VALID_MIN_PRIORITIES = new Set<'all' | 'high' | 'urgent'>(['all', 'high', 'urgent']);

const EFFECT_RANK: Record<BotPlaybookEffectClass, number> = {
  readonly: 0,
  workspace_write: 1,
  remote_write: 2,
};

function normalizeIdList(raw: unknown, maxItems = 32): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase().slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

function normalizeTriggerList(raw: unknown, maxItems = 16): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, 200);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

function normalizeAutopilotPolicy(
  raw: unknown,
  fallback?: BotDelegationAutopilotPolicy,
): BotDelegationAutopilotPolicy | undefined {
  if (raw === null) return undefined;
  if (raw === undefined) return fallback;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('BOT_DELEGATION_AUTOPILOT_POLICY_INVALID');
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : (fallback?.enabled ?? false);
  const rawModel =
    obj.defaultModel === null
      ? undefined
      : typeof obj.defaultModel === 'string'
        ? obj.defaultModel.trim().slice(0, 128) || undefined
        : typeof obj.default_model === 'string'
          ? obj.default_model.trim().slice(0, 128) || undefined
          : fallback?.defaultModel;
  const rawTurns = (obj.maxTurns ?? obj.max_turns ?? fallback?.maxTurns ?? 12) as number;
  const rawCalls = (obj.maxToolCalls ?? obj.max_tool_calls ?? fallback?.maxToolCalls ?? 32) as number;
  const rawTokens = (obj.maxTotalTokens ?? obj.max_total_tokens ?? fallback?.maxTotalTokens ?? 50_000) as number;
  const rawPrio = String(obj.minPriority ?? obj.min_priority ?? fallback?.minPriority ?? 'all')
    .trim()
    .toLowerCase();
  const minPriority: 'all' | 'high' | 'urgent' = VALID_MIN_PRIORITIES.has(rawPrio as 'all' | 'high' | 'urgent')
    ? (rawPrio as 'all' | 'high' | 'urgent')
    : 'all';
  return {
    enabled,
    ...(rawModel ? { defaultModel: rawModel } : {}),
    maxTurns: Math.min(120, Math.max(1, Number.isFinite(rawTurns) ? Math.trunc(rawTurns) : 12)),
    maxToolCalls: Math.min(320, Math.max(1, Number.isFinite(rawCalls) ? Math.trunc(rawCalls) : 32)),
    maxTotalTokens: Math.min(2_000_000, Math.max(1_000, Number.isFinite(rawTokens) ? Math.trunc(rawTokens) : 50_000)),
    minPriority,
  };
}

function normalizeGrowthPolicy(
  raw: unknown,
  fallback?: BotDelegationGrowthPolicy,
): BotDelegationGrowthPolicy | undefined {
  if (raw === null) return undefined;
  if (raw === undefined) return fallback;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('BOT_DELEGATION_GROWTH_POLICY_INVALID');
  }
  const obj = raw as Record<string, unknown>;
  const allowExternalPublish =
    typeof obj.allowExternalPublish === 'boolean'
      ? obj.allowExternalPublish
      : typeof obj.allow_external_publish === 'boolean'
        ? obj.allow_external_publish
        : fallback?.allowExternalPublish;
  const rawMaxDaily = obj.maxDailyExternalActions ?? obj.max_daily_external_actions;
  const maxDailyExternalActions =
    typeof rawMaxDaily === 'number' && Number.isFinite(rawMaxDaily)
      ? Math.min(50, Math.max(0, Math.trunc(rawMaxDaily)))
      : fallback?.maxDailyExternalActions;
  const requireTemplateReview =
    typeof obj.requireTemplateReview === 'boolean'
      ? obj.requireTemplateReview
      : typeof obj.require_template_review === 'boolean'
        ? obj.require_template_review
        : fallback?.requireTemplateReview;
  const out: BotDelegationGrowthPolicy = {
    ...(allowExternalPublish !== undefined ? { allowExternalPublish } : {}),
    ...(maxDailyExternalActions !== undefined ? { maxDailyExternalActions } : {}),
    ...(requireTemplateReview !== undefined ? { requireTemplateReview } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeDelegationEnvelope(
  raw: unknown,
  existing?: BotDelegationEnvelope,
  nowIso?: string,
): BotDelegationEnvelope | undefined {
  if (raw === null) return undefined;
  if (raw === undefined) return existing;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('BOT_DELEGATION_ENVELOPE_INVALID');
  }
  const obj = raw as Record<string, unknown>;
  const rawMode = obj.mode ?? existing?.mode ?? 'bounded_auto';
  if (typeof rawMode !== 'string' || !VALID_MODES.has(rawMode as DelegationAutonomyMode)) {
    throw new Error(`BOT_DELEGATION_MODE_INVALID: ${String(rawMode)}`);
  }
  const mode = rawMode as DelegationAutonomyMode;

  const rawMaxEffect = obj.maxEffectClass ?? obj.max_effect_class ?? existing?.maxEffectClass ?? 'workspace_write';
  if (typeof rawMaxEffect !== 'string' || !VALID_EFFECTS.has(rawMaxEffect as DelegationEffectCeiling)) {
    throw new Error(`BOT_DELEGATION_MAX_EFFECT_INVALID: ${String(rawMaxEffect)}`);
  }
  const maxEffectClass = rawMaxEffect as DelegationEffectCeiling;

  const allowedPlaybooks =
    obj.allowedPlaybooks === null || obj.allowed_playbooks === null
      ? undefined
      : (normalizeIdList(obj.allowedPlaybooks ?? obj.allowed_playbooks) ?? existing?.allowedPlaybooks);
  const deniedPlaybooks =
    obj.deniedPlaybooks === null || obj.denied_playbooks === null
      ? undefined
      : (normalizeIdList(obj.deniedPlaybooks ?? obj.denied_playbooks) ?? existing?.deniedPlaybooks);

  const rawAllowParallel = obj.allowParallelUnits ?? obj.allow_parallel_units;
  const allowParallelUnits =
    typeof rawAllowParallel === 'boolean' ? rawAllowParallel : (existing?.allowParallelUnits ?? true);

  const rawMaxParallel = obj.maxParallelUnits ?? obj.max_parallel_units;
  let maxParallelUnits = existing?.maxParallelUnits ?? 2;
  if (rawMaxParallel !== undefined && rawMaxParallel !== null) {
    if (
      typeof rawMaxParallel !== 'number' ||
      !Number.isInteger(rawMaxParallel) ||
      rawMaxParallel < 1 ||
      rawMaxParallel > 8
    ) {
      throw new Error(`BOT_DELEGATION_MAX_PARALLEL_INVALID: ${String(rawMaxParallel)}`);
    }
    maxParallelUnits = rawMaxParallel;
  }

  const rawRelease = obj.releasePolicy ?? obj.release_policy;
  let releasePolicy = existing?.releasePolicy;
  if (rawRelease === null) {
    releasePolicy = undefined;
  } else if (rawRelease !== undefined) {
    if (typeof rawRelease !== 'string' || !VALID_RELEASE_POLICIES.has(rawRelease as BotReleaseSubmitPolicy)) {
      throw new Error(`BOT_DELEGATION_RELEASE_POLICY_INVALID: ${String(rawRelease)}`);
    }
    releasePolicy = rawRelease as BotReleaseSubmitPolicy;
  }

  const growthPolicy = normalizeGrowthPolicy(obj.growthPolicy ?? obj.growth_policy, existing?.growthPolicy);
  const autopilotPolicy = normalizeAutopilotPolicy(
    obj.autopilotPolicy ?? obj.autopilot_policy,
    existing?.autopilotPolicy,
  );
  const escalationTriggers =
    obj.escalationTriggers === null || obj.escalation_triggers === null
      ? undefined
      : (normalizeTriggerList(obj.escalationTriggers ?? obj.escalation_triggers) ?? existing?.escalationTriggers);

  const rawExpires = obj.expiresAt ?? obj.expires_at;
  let expiresAt = existing?.expiresAt;
  if (rawExpires === null || rawExpires === '') {
    expiresAt = undefined;
  } else if (typeof rawExpires === 'string' && rawExpires.trim()) {
    const ms = Date.parse(rawExpires.trim());
    if (!Number.isFinite(ms)) throw new Error('BOT_DELEGATION_EXPIRES_AT_INVALID');
    expiresAt = new Date(ms).toISOString();
  }

  return {
    mode,
    maxEffectClass,
    ...(allowedPlaybooks ? { allowedPlaybooks } : {}),
    ...(deniedPlaybooks ? { deniedPlaybooks } : {}),
    allowParallelUnits,
    maxParallelUnits,
    ...(releasePolicy ? { releasePolicy } : {}),
    ...(growthPolicy ? { growthPolicy } : {}),
    ...(autopilotPolicy ? { autopilotPolicy } : {}),
    ...(escalationTriggers ? { escalationTriggers } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(nowIso ? { updatedAt: nowIso } : existing?.updatedAt ? { updatedAt: existing.updatedAt } : {}),
  };
}

/**
 * Computes the effective Delegation Envelope for a repository at `now`.
 * Expired envelopes degrade fail-closed to `readonly` (learning & analysis remain safe).
 */
export function resolveEffectiveDelegationEnvelope(
  policy: BotRepoPolicy | null | undefined,
  now: Date = new Date(),
): ResolvedDelegationEnvelope {
  const base: BotDelegationEnvelope = policy?.delegationEnvelope ?? {
    mode: 'bounded_auto',
    maxEffectClass: 'workspace_write',
    allowParallelUnits: true,
    maxParallelUnits: 2,
    ...(policy?.releaseSubmitPolicy ? { releasePolicy: policy.releaseSubmitPolicy } : {}),
  };
  const nowMs = now.getTime();
  const expiresMs = base.expiresAt ? Date.parse(base.expiresAt) : Number.NaN;
  const expired = Number.isFinite(expiresMs) && expiresMs <= nowMs;
  const effectiveReleasePolicy: BotReleaseSubmitPolicy =
    base.releasePolicy ?? policy?.releaseSubmitPolicy ?? 'manual_only';
  const effectiveMaxEffectClass: DelegationEffectCeiling = expired
    ? 'readonly'
    : base.mode === 'supervised' && base.maxEffectClass === 'remote_write'
      ? 'workspace_write'
      : base.maxEffectClass;
  const effectiveAllowParallelUnits = base.allowParallelUnits !== false;
  const effectiveMaxParallelUnits = effectiveAllowParallelUnits
    ? Math.min(8, Math.max(1, base.maxParallelUnits ?? 2))
    : 1;
  const effectiveGrowthExternalPublish =
    !expired &&
    effectiveMaxEffectClass === 'remote_write' &&
    base.growthPolicy?.allowExternalPublish === true &&
    (base.growthPolicy.maxDailyExternalActions === undefined || base.growthPolicy.maxDailyExternalActions > 0);

  return {
    ...base,
    releasePolicy: effectiveReleasePolicy,
    expired,
    effectiveMaxEffectClass,
    effectiveAllowParallelUnits,
    effectiveMaxParallelUnits,
    effectiveReleasePolicy,
    effectiveGrowthExternalPublish,
  };
}

export function evaluateEnvelopeAdmission(
  envelope: ResolvedDelegationEnvelope,
  playbook: { id: string; workMode: BotPlaybookWorkMode; effectClass: BotPlaybookEffectClass },
  context: { plannedParallelCount?: number } = {},
): EnvelopeAdmissionResult {
  if (envelope.deniedPlaybooks?.includes(playbook.id) || envelope.deniedPlaybooks?.includes(playbook.workMode)) {
    return {
      allowed: false,
      code: 'ENVELOPE_PLAYBOOK_DENIED',
      reason: `Playbook "${playbook.id}" is explicitly denied by the repository Delegation Envelope.`,
      requiresUserApproval: true,
      escalationScope: `playbook:${playbook.id}`,
    };
  }
  if (
    envelope.allowedPlaybooks &&
    envelope.allowedPlaybooks.length > 0 &&
    !envelope.allowedPlaybooks.includes(playbook.id) &&
    !envelope.allowedPlaybooks.includes(playbook.workMode)
  ) {
    return {
      allowed: false,
      code: 'ENVELOPE_PLAYBOOK_NOT_ALLOWED',
      reason: `Playbook "${playbook.id}" is outside allowedPlaybooks (${envelope.allowedPlaybooks.join(', ')}).`,
      requiresUserApproval: true,
      escalationScope: `playbook:${playbook.id}`,
    };
  }

  if (envelope.expired && playbook.effectClass !== 'readonly') {
    return {
      allowed: false,
      code: 'ENVELOPE_EXPIRED',
      reason: `Delegation Envelope expired at ${envelope.expiresAt}; only readonly/learning playbooks are admitted until renewed.`,
      requiresUserApproval: true,
      escalationScope: 'delegation_envelope:renew',
    };
  }

  if (envelope.mode === 'supervised' && playbook.effectClass !== 'readonly') {
    return {
      allowed: false,
      code: 'ENVELOPE_SUPERVISED_WRITE_APPROVAL_REQUIRED',
      reason: `Delegation Envelope is in supervised mode; mutating playbook "${playbook.id}" (${playbook.effectClass}) requires user approval.`,
      requiresUserApproval: true,
      escalationScope: `effect:${playbook.effectClass}:${playbook.id}`,
    };
  }

  if (EFFECT_RANK[playbook.effectClass] > EFFECT_RANK[envelope.effectiveMaxEffectClass]) {
    return {
      allowed: false,
      code: 'ENVELOPE_EFFECT_CEILING_EXCEEDED',
      reason: `Playbook "${playbook.id}" requires "${playbook.effectClass}" which exceeds envelope ceiling "${envelope.effectiveMaxEffectClass}".`,
      requiresUserApproval: true,
      escalationScope: `effect:${playbook.effectClass}`,
    };
  }

  if (playbook.workMode === 'grow_act' && !envelope.effectiveGrowthExternalPublish) {
    return {
      allowed: false,
      code: 'ENVELOPE_GROWTH_EXTERNAL_DENIED',
      reason:
        'External growth publishing is not enabled in the Delegation Envelope; stay in grow.learn or request user approval.',
      requiresUserApproval: true,
      escalationScope: 'growth:external_publish',
    };
  }

  const plannedParallel = context.plannedParallelCount ?? 1;
  if (plannedParallel > envelope.effectiveMaxParallelUnits) {
    return {
      allowed: false,
      code: 'ENVELOPE_PARALLEL_LIMIT_REACHED',
      reason: `Requested ${plannedParallel} concurrent unit(s), exceeding envelope maxParallelUnits=${envelope.effectiveMaxParallelUnits}.`,
      requiresUserApproval: false,
    };
  }

  return { allowed: true, requiresUserApproval: false };
}
