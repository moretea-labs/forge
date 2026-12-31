import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import {
  admitConductorDecision,
  buildOrchestrationSnapshot,
  computeConductorOutcomeMetrics,
  deleteControllerPlaybook,
  listConductorDecisions,
  listPlaybooks,
  recordConductorOutcome,
  resolveEffectiveDelegationEnvelope,
  upsertControllerPlaybook,
  type BotConductorDeferredItem,
  type BotConductorWorkUnitInput,
  type BotPlaybookEffectClass,
  type BotPlaybookResourceProfile,
  type BotPlaybookWorkMode,
  type ConductorOutcomeVerdict,
} from '../../../src/runtime/bots';
import { getBotRepoPolicy, setBotRepoPolicy } from '../../../src/runtime/bots/store';
import { resolveRepoRootForBotRun } from '../../../src/runtime/bots/gate-telemetry';
import { result } from './result-adapter';

export const BOT_CONDUCTOR_ACTIONS = new Set([
  'orchestration_snapshot',
  'list_playbooks',
  'upsert_playbook',
  'delete_playbook',
  'conductor_decide',
  'conductor_outcome',
  'conductor_history',
  'get_delegation_envelope',
  'set_delegation_envelope',
]);

function reqStr(input: Record<string, unknown>, key: string): string {
  const val = typeof input[key] === 'string' ? input[key].trim() : '';
  if (!val) throw new Error(`BOT_CONTROL_${key.toUpperCase()}_REQUIRED`);
  return val;
}

function optStr(input: Record<string, unknown>, key: string): string | undefined {
  return typeof input[key] === 'string' && input[key].trim() ? input[key].trim() : undefined;
}

function optNum(input: Record<string, unknown>, key: string): number | undefined {
  return typeof input[key] === 'number' && Number.isFinite(input[key]) ? input[key] : undefined;
}

function optDate(raw: unknown): Date {
  if (typeof raw !== 'string' || !raw.trim()) return new Date();
  const parsed = new Date(raw.trim());
  if (!Number.isFinite(parsed.getTime())) throw new Error('BOT_CONTROL_TIMESTAMP_INVALID');
  return parsed;
}

function optStrArr(input: Record<string, unknown>, key: string): string[] | undefined {
  if (!Array.isArray(input[key])) return undefined;
  return input[key].filter((item): item is string => typeof item === 'string');
}

export function executeBotConductorAction(
  controllerHome: string,
  action: string,
  input: Record<string, unknown>,
): CallToolResult {
  if (action === 'orchestration_snapshot') {
    const repoId = reqStr(input, 'repo_id');
    const repoRoot = resolveRepoRootForBotRun(controllerHome, repoId) ?? undefined;
    return result({
      repoId,
      snapshot: buildOrchestrationSnapshot(controllerHome, repoId, {
        now: optDate(input.now),
        repoRoot,
      }),
    });
  }

  if (action === 'list_playbooks') {
    const repoId = optStr(input, 'repo_id');
    const repoRoot = repoId ? (resolveRepoRootForBotRun(controllerHome, repoId) ?? undefined) : undefined;
    return result({
      ...(repoId ? { repoId } : {}),
      playbooks: listPlaybooks(controllerHome, repoRoot),
    });
  }

  if (action === 'upsert_playbook') {
    const rawBudget =
      input.default_budget && typeof input.default_budget === 'object' && !Array.isArray(input.default_budget)
        ? (input.default_budget as Record<string, unknown>)
        : undefined;
    const playbook = upsertControllerPlaybook(controllerHome, {
      id: reqStr(input, 'playbook_id'),
      title: reqStr(input, 'title'),
      intent: reqStr(input, 'intent'),
      workMode: optStr(input, 'work_mode') as BotPlaybookWorkMode | undefined,
      effectClass: optStr(input, 'effect_class') as BotPlaybookEffectClass | undefined,
      resourceProfile: optStr(input, 'resource_profile') as BotPlaybookResourceProfile | undefined,
      suitableWhen: optStrArr(input, 'suitable_when'),
      exitEvidence: optStrArr(input, 'exit_evidence'),
      parallelizableWith: optStrArr(input, 'parallelizable_with'),
      defaultBudget: rawBudget
        ? {
            maxTurns: optNum(rawBudget, 'maxTurns') ?? optNum(rawBudget, 'max_turns'),
            maxMinutes: optNum(rawBudget, 'maxMinutes') ?? optNum(rawBudget, 'max_minutes'),
          }
        : undefined,
      guidance: reqStr(input, 'guidance'),
    });
    return result({ playbook });
  }

  if (action === 'delete_playbook') {
    const playbookId = reqStr(input, 'playbook_id');
    return result({
      playbookId,
      deleted: deleteControllerPlaybook(controllerHome, playbookId),
    });
  }

  if (action === 'conductor_decide') {
    const repoId = reqStr(input, 'repo_id');
    const repoRoot = resolveRepoRootForBotRun(controllerHome, repoId) ?? undefined;
    const rawUnits = Array.isArray(input.units) ? input.units : [];
    const units: BotConductorWorkUnitInput[] = rawUnits.map((item) => {
      const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        unitId: optStr(obj, 'unit_id') ?? optStr(obj, 'unitId'),
        playbookId: optStr(obj, 'playbook_id') ?? optStr(obj, 'playbookId') ?? '',
        botId: optStr(obj, 'bot_id') ?? optStr(obj, 'botId'),
        requirementId:
          obj.requirement_id === null || obj.requirementId === null
            ? null
            : (optStr(obj, 'requirement_id') ?? optStr(obj, 'requirementId')),
        rationale: optStr(obj, 'rationale') ?? '',
        claims: optStrArr(obj, 'claims'),
        expectedEvidence: optStrArr(obj, 'expected_evidence') ?? optStrArr(obj, 'expectedEvidence'),
        priority: (optStr(obj, 'priority') as BotConductorWorkUnitInput['priority']) ?? undefined,
      };
    });
    const rawDeferred = Array.isArray(input.deferred) ? input.deferred : undefined;
    const deferred: BotConductorDeferredItem[] | undefined = rawDeferred?.map((item) => {
      const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      return {
        playbookId: optStr(obj, 'playbook_id') ?? optStr(obj, 'playbookId'),
        requirementId: optStr(obj, 'requirement_id') ?? optStr(obj, 'requirementId'),
        reason: optStr(obj, 'reason') ?? '',
        until: optStr(obj, 'until'),
      };
    });
    const admitted = admitConductorDecision(controllerHome, {
      repoId,
      repoRoot,
      decidedBy: optStr(input, 'decided_by'),
      summary: reqStr(input, 'summary'),
      reviewOutcome: optStr(input, 'review_outcome'),
      units,
      deferred,
      now: optDate(input.now),
    });
    return result({
      repoId,
      ...admitted,
    });
  }

  if (action === 'conductor_outcome') {
    const repoId = reqStr(input, 'repo_id');
    const recorded = recordConductorOutcome(controllerHome, {
      repoId,
      decisionId: reqStr(input, 'decision_id'),
      unitId: optStr(input, 'unit_id') ?? optStr(input, 'unitId'),
      verdict: reqStr(input, 'verdict') as ConductorOutcomeVerdict,
      summary: reqStr(input, 'summary'),
      evidenceRefs: optStrArr(input, 'evidence_refs'),
      userVisibleValue: typeof input.user_visible_value === 'boolean' ? input.user_visible_value : undefined,
      now: optDate(input.now),
    });
    return result({ repoId, ...recorded });
  }

  if (action === 'conductor_history') {
    const repoId = reqStr(input, 'repo_id');
    const decisions = listConductorDecisions(controllerHome, repoId, optNum(input, 'limit') ?? 10);
    const allDecisions = listConductorDecisions(controllerHome, repoId, 50);
    return result({
      repoId,
      decisions,
      outcomeMetrics: computeConductorOutcomeMetrics(allDecisions),
    });
  }

  if (action === 'get_delegation_envelope') {
    const repoId = reqStr(input, 'repo_id');
    const policy = getBotRepoPolicy(controllerHome, repoId);
    return result({
      repoId,
      delegationEnvelope: resolveEffectiveDelegationEnvelope(policy, optDate(input.now)),
      policy,
    });
  }

  if (action === 'set_delegation_envelope') {
    const repoId = reqStr(input, 'repo_id');
    const existing = getBotRepoPolicy(controllerHome, repoId);
    const now = optDate(input.now);
    const rawEnvelope =
      input.delegation_envelope === null
        ? null
        : input.delegation_envelope && typeof input.delegation_envelope === 'object'
          ? (input.delegation_envelope as Record<string, unknown>)
          : undefined;
    if (rawEnvelope === undefined) {
      throw new Error('BOT_CONTROL_DELEGATION_ENVELOPE_REQUIRED');
    }
    const updated = setBotRepoPolicy(controllerHome, {
      repoId,
      enforcementMode: existing?.enforcementMode ?? 'advisory',
      delegationEnvelope: rawEnvelope,
      now,
    });
    return result({
      repoId,
      policy: updated,
      delegationEnvelope: resolveEffectiveDelegationEnvelope(updated, now),
      orchestrationSnapshot: buildOrchestrationSnapshot(controllerHome, repoId, { now }),
    });
  }

  return result(
    {
      error: {
        code: 'CORE_CAPABILITY_ACTION_UNSUPPORTED',
        message: `Unsupported bot.control conductor action: ${action}`,
      },
    },
    true,
  );
}
