import { admitConductorDecision, buildOrchestrationSnapshot, type BotConductorWorkUnitInput } from '../bots';
import { readAutopilotProviderApiKeyAsync, readAutopilotProviderProfile } from './provider-config';
import { CODEX_AUTOPILOT_ENDPOINT } from './types';

export const DEFAULT_CONDUCTOR_BRAIN_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;

export interface ConductorBrainProposal {
  summary: string;
  reviewOutcome?: string;
  units: BotConductorWorkUnitInput[];
  deferred?: Array<{ playbookId?: string; requirementId?: string; reason: string; until?: string }>;
}

export interface ConductorBrainRunResult {
  repoId: string;
  outcome: 'admitted' | 'skipped' | 'failed';
  reason?: string;
  decisionId?: string;
  admittedCount?: number;
  escalationCount?: number;
}

export interface ConductorBrainTickDependencies {
  modelRound?: (input: {
    repoId: string;
    systemPrompt: string;
    snapshotJson: string;
  }) => Promise<ConductorBrainProposal | string>;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  enabled?: boolean;
  cooldownMs?: number;
  nowMs?: number;
}

const lastBrainAttemptByRepo = new Map<string, number>();

export function resetConductorBrainThrottleForTests(): void {
  lastBrainAttemptByRepo.clear();
}

const BRAIN_SYSTEM_PROMPT = [
  'You are the Forge Autonomous Conductor Brain.',
  'Given an objective JSON World State snapshot (delegationEnvelope, availablePlaybooks, funnelSummary, topOpenRequirements, activeRuns, hostPressure, deliveryFacts, growthReality, workflowSelfReview, recentDecisions, outcomeMetrics), decide the highest-value next work units.',
  'You may switch freely between discover, design, triage, implement, verify, release, grow.learn, grow.act, maintain, or custom playbooks, and schedule disjoint parallel units when allowParallelUnits is true.',
  'Periodically self-audit your own workflow: whenever workflowSelfReview.due is true or deliveryFacts/growthReality reveal shipping lag, dirty-tree backlog, or learning-vs-execution imbalance, record a concise reviewOutcome and intentionally pivot phases (for example, from endless implement to release convergence, or from JSON-accumulating grow.learn to real-world grow.act and causal/executable model building) rather than drifting into easy low-impact tasks.',
  'Never select playbooks with permitted=false unless you want to surface a structured escalation.',
  'When delegationEnvelope.mode is full_delegation, you own all commercial portfolio priorities, promotion, development, capability-gap evolution on Forge, and on-demand zero-approval Forge self-upgrades (scripts/forge-auto-upgrade.mjs --status / --apply) — decide based on live objective signals, not cron timers.',
  'Return strictly valid JSON with shape: {"summary":"...","reviewOutcome":"optional","units":[{"unitId":"u1","playbookId":"implement","requirementId":"REQ-... or null","rationale":"...","claims":["path/prefix"],"expectedEvidence":["commit:..."],"priority":"high|normal|low"}],"deferred":[{"requirementId":"...","reason":"..."}]}.',
].join('\n');

function extractProposalFromText(raw: string): ConductorBrainProposal {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonText = fenced ? fenced[1]!.trim() : trimmed;
  const parsed = JSON.parse(jsonText) as Partial<ConductorBrainProposal>;
  if (!parsed || typeof parsed !== 'object') throw new Error('CONDUCTOR_BRAIN_INVALID_JSON');
  if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
    throw new Error('CONDUCTOR_BRAIN_SUMMARY_REQUIRED');
  }
  if (!Array.isArray(parsed.units) || parsed.units.length === 0) {
    throw new Error('CONDUCTOR_BRAIN_UNITS_REQUIRED');
  }
  return {
    summary: parsed.summary.trim(),
    ...(typeof parsed.reviewOutcome === 'string' && parsed.reviewOutcome.trim()
      ? { reviewOutcome: parsed.reviewOutcome.trim() }
      : {}),
    units: parsed.units.slice(0, 8),
    ...(Array.isArray(parsed.deferred) ? { deferred: parsed.deferred.slice(0, 16) } : {}),
  };
}

async function callConfiguredApiBrain(
  snapshotJson: string,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): Promise<ConductorBrainProposal> {
  const profile = readAutopilotProviderProfile();
  if (!profile || profile.endpoint === CODEX_AUTOPILOT_ENDPOINT) {
    throw new Error('CONDUCTOR_BRAIN_API_PROFILE_UNAVAILABLE');
  }
  const apiKey = await readAutopilotProviderApiKeyAsync(profile.endpoint);
  if (!apiKey && !profile.authOptional) {
    throw new Error('CONDUCTOR_BRAIN_API_KEY_MISSING');
  }
  const endpoint = profile.endpoint.replace(/\/$/, '');
  const isResponses = profile.protocol === 'responses';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${endpoint}/${isResponses ? 'responses' : 'chat/completions'}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(
        isResponses
          ? {
              model: profile.model,
              instructions: BRAIN_SYSTEM_PROMPT,
              input: [{ role: 'user', content: snapshotJson }],
              max_output_tokens: 1_500,
            }
          : {
              model: profile.model,
              messages: [
                { role: 'system', content: BRAIN_SYSTEM_PROMPT },
                { role: 'user', content: snapshotJson },
              ],
              temperature: 0.2,
              max_tokens: 1_500,
            },
      ),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`CONDUCTOR_BRAIN_HTTP_${response.status}`);
    }
    const payload = (await response.json()) as Record<string, unknown>;
    let text = '';
    if (isResponses && Array.isArray(payload.output)) {
      for (const item of payload.output) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as { type?: string; content?: Array<{ type?: string; text?: string }> };
        if (obj.type === 'message' && Array.isArray(obj.content)) {
          for (const block of obj.content) {
            if (block.type === 'output_text' && typeof block.text === 'string') text += block.text;
          }
        }
      }
    } else if (Array.isArray(payload.choices)) {
      const first = payload.choices[0] as { message?: { content?: string } } | undefined;
      text = first?.message?.content ?? '';
    }
    return extractProposalFromText(text);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs at most one throttled Conductor Brain planning round per `model_owned_auto`
 * repository that has open work, a valid non-supervised DelegationEnvelope, and
 * no active Conductor plan. Opt-in via `FORGE_CONDUCTOR_BRAIN_AUTO=1` or explicit
 * `dependencies.modelRound` so unconfigured installs never trigger implicit API calls.
 */
export async function runConductorBrainRoundForRepo(
  controllerHome: string,
  repoId: string,
  dependencies: ConductorBrainTickDependencies = {},
): Promise<ConductorBrainRunResult> {
  const cleanRepoId = repoId.trim();
  const nowMs = dependencies.nowMs ?? Date.now();
  const cooldownMs = dependencies.cooldownMs ?? DEFAULT_CONDUCTOR_BRAIN_COOLDOWN_MS;
  const enabled =
    dependencies.enabled ?? (Boolean(dependencies.modelRound) || process.env.FORGE_CONDUCTOR_BRAIN_AUTO === '1');
  if (!enabled) {
    return { repoId: cleanRepoId, outcome: 'skipped', reason: 'brain_disabled' };
  }

  const key = `${controllerHome}::${cleanRepoId}`;
  const last = lastBrainAttemptByRepo.get(key);
  if (last !== undefined && nowMs >= last && nowMs - last < cooldownMs) {
    return { repoId: cleanRepoId, outcome: 'skipped', reason: 'cooldown_active' };
  }

  const snapshot = buildOrchestrationSnapshot(controllerHome, cleanRepoId, { now: new Date(nowMs) });
  if (snapshot.orchestrationMode !== 'model_owned_auto') {
    return { repoId: cleanRepoId, outcome: 'skipped', reason: 'configured_stage_locked' };
  }
  if (snapshot.delegationEnvelope.expired || snapshot.delegationEnvelope.mode === 'supervised') {
    return { repoId: cleanRepoId, outcome: 'skipped', reason: 'delegation_envelope_not_auto' };
  }
  if (snapshot.activeConductorPlan) {
    return { repoId: cleanRepoId, outcome: 'skipped', reason: 'conductor_plan_already_active' };
  }

  lastBrainAttemptByRepo.set(key, nowMs);
  const snapshotJson = JSON.stringify({
    repoId: snapshot.repoId,
    delegationEnvelope: snapshot.delegationEnvelope,
    availablePlaybooks: snapshot.availablePlaybooks,
    funnelSummary: snapshot.funnelSummary,
    topOpenRequirements: snapshot.topOpenRequirements ?? [],
    activeRuns: snapshot.activeRuns,
    hostPressure: snapshot.hostPressure,
    ...(snapshot.deliveryFacts ? { deliveryFacts: snapshot.deliveryFacts } : {}),
    ...(snapshot.growthReality ? { growthReality: snapshot.growthReality } : {}),
    ...(snapshot.workflowSelfReview ? { workflowSelfReview: snapshot.workflowSelfReview } : {}),
    recentDecisions: snapshot.recentDecisions,
    outcomeMetrics: snapshot.outcomeMetrics,
  });

  try {
    const rawProposal = dependencies.modelRound
      ? await dependencies.modelRound({ repoId: cleanRepoId, systemPrompt: BRAIN_SYSTEM_PROMPT, snapshotJson })
      : await callConfiguredApiBrain(snapshotJson, dependencies.fetchImpl ?? fetch);
    const proposal = typeof rawProposal === 'string' ? extractProposalFromText(rawProposal) : rawProposal;
    const admitted = admitConductorDecision(controllerHome, {
      repoId: cleanRepoId,
      decidedBy: 'conductor_brain',
      summary: proposal.summary,
      reviewOutcome: proposal.reviewOutcome,
      units: proposal.units,
      deferred: proposal.deferred,
      hostPressure: snapshot.hostPressure,
      now: new Date(nowMs),
    });
    return {
      repoId: cleanRepoId,
      outcome: 'admitted',
      decisionId: admitted.decision.decisionId,
      admittedCount: admitted.decision.admittedUnits.length,
      escalationCount: admitted.decision.escalations.length,
    };
  } catch (error) {
    return {
      repoId: cleanRepoId,
      outcome: 'failed',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function tickConductorBrainRepos(
  controllerHome: string,
  repoIds: readonly string[],
  dependencies: ConductorBrainTickDependencies = {},
): Promise<ConductorBrainRunResult[]> {
  const results: ConductorBrainRunResult[] = [];
  for (const repoId of repoIds) {
    results.push(await runConductorBrainRoundForRepo(controllerHome, repoId, dependencies));
  }
  return results;
}
