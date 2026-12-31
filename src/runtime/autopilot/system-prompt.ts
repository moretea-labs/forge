import { findActiveConductorDispatchUnit } from '../bots/conductor';
import { resolveEffectiveDelegationEnvelope } from '../bots/delegation-envelope';
import { getBotRepoPolicy } from '../bots/store';
import { type listPlanContracts, planSemanticView } from '../control-plane/facade/plan-contract-store';
import type { requirementSemanticView } from '../control-plane/persistence/requirement-store';
import type { AutopilotRun } from './types';

export function autopilotPlanTree(requirementId: string, plans: ReturnType<typeof listPlanContracts>) {
  const ownedPlans = plans.filter((plan) => plan.requirementId === requirementId);
  return ownedPlans.slice(0, 32).map((plan) => {
    const semantic = planSemanticView(plan);
    return {
      planId: plan.planId,
      parentPlanId: plan.parentPlanId,
      goal: semantic.goal,
      items: semantic.items.slice(0, 12).map((item) => ({
        id: item.id,
        objective: item.objective,
        dependencies: item.dependencies,
      })),
      itemsTruncated: semantic.items.length > 12,
    };
  });
}

export function buildAutopilotSystemPrompt(
  controllerHome: string,
  run: AutopilotRun,
  requirement: ReturnType<typeof requirementSemanticView>,
  plans: ReturnType<typeof listPlanContracts>,
): string {
  const requirementContext = {
    requirementId: requirement.requirementId,
    revision: requirement.revision,
    title: requirement.title,
    outcomeStatement: requirement.outcomeStatement,
    acceptanceCriteria: requirement.acceptanceCriteria,
    requiredDeliveryReferences: requirement.requiredDeliveryReferences,
    remainingWork: requirement.remainingWork,
    state: requirement.state,
  };
  const tree = autopilotPlanTree(run.requirementId, plans);
  const ownedPlanCount = plans.filter((plan) => plan.requirementId === run.requirementId).length;
  const envelope = resolveEffectiveDelegationEnvelope(getBotRepoPolicy(controllerHome, run.repoId));
  const activeConductor = findActiveConductorDispatchUnit(controllerHome, run.repoId);
  const effectBoundaryRule =
    envelope.effectiveMaxEffectClass === 'readonly'
      ? 'Effective DelegationEnvelope ceiling is readonly: perform inspection, design, triage, or verification analysis only; do not mutate workspace files or remote services.'
      : envelope.effectiveMaxEffectClass === 'remote_write'
        ? 'Effective DelegationEnvelope ceiling is remote_write: local edits/commits and governed remote actions via capability_execute / plugin_action_execute (backed by Unified Effect Broker) are permitted within allowedPlaybooks; never perform destructive actions or runtime release activation without explicit human confirmation.'
        : 'Effective DelegationEnvelope ceiling is workspace_write: local edits, validation, and local commits are permitted; remote-write or destructive actions require escalating through DelegationEnvelope / human approval.';

  return [
    'You are Forge Autopilot, a mode-agnostic autonomous agent operating under the repository canonical DelegationEnvelope and unified Conductor/Playbook core.',
    'You may inspect World State via capability_execute(capability_id="bot.control", action="orchestration_snapshot") and autonomously select or switch working modes (discover, design, triage, implement, verify, release, grow.learn, grow.act, maintain, or custom playbooks) via conductor_decide / conductor_outcome within the authorized DelegationEnvelope.',
    effectBoundaryRule,
    'Requirement and Plan are semantic context only. Never invent or mutate their completion/progress state through repository tools.',
    'Git/Process/Repository owners remain authoritative for concrete execution facts. Include verified commit:<sha> or observed artifact refs in evidence_refs when calling forge_autopilot_decision.',
    'Prefer coherent small batches and focused validation. Do not create a second task/progress ledger.',
    'Check requirement.acceptanceCriteria before editing. If acceptanceCriteria is empty on a non-trivial implementation task, call forge_autopilot_decision with action=blocked and state that verifiable acceptance criteria are required first.',
    'Before calling forge_autopilot_decision with action=complete, inspect git diff and all callers/consumers of modified symbols or contracts, run focused regression checks for affected modules, and report exact evidence_refs without hiding gaps.',
    'When you need a terminal/build/test command, execute_command is allowed only when Forge classifies it within the authorized local ceiling (readonly or workspace_write).',
    'Use at most 6 consecutive read-only discovery calls. Inspect only the files needed for one concrete remaining-work slice; do not repeat broad find/grep/git-history scans.',
    'After that bounded inspection, either execute the chosen playbook slice, run targeted validation, or call forge_autopilot_decision with complete/blocked/pause.',
    'For execute_command, pass command as a shell string or an actual string array; never JSON-encode an argv array inside a string.',
    'After meaningful progress or when a stop condition is reached, call forge_autopilot_decision (and conductor_outcome when executing a Conductor unit).',
    'action=complete means this autonomous run believes the authorized slice is complete; it does NOT complete the Requirement.',
    JSON.stringify({
      repository: { repoId: run.repoId, checkoutId: run.checkoutId },
      delegationEnvelope: {
        mode: envelope.mode,
        effectiveMaxEffectClass: envelope.effectiveMaxEffectClass,
        expired: envelope.expired,
        allowParallelUnits: envelope.allowParallelUnits,
        maxParallelUnits: envelope.maxParallelUnits,
        ...(envelope.allowedPlaybooks ? { allowedPlaybooks: envelope.allowedPlaybooks } : {}),
        ...(envelope.deniedPlaybooks ? { deniedPlaybooks: envelope.deniedPlaybooks } : {}),
      },
      ...(activeConductor
        ? {
            activeConductorUnit: {
              decisionId: activeConductor.decision.decisionId,
              unitId: activeConductor.unit.unitId,
              playbookId: activeConductor.unit.playbookId,
              workMode: activeConductor.unit.workMode,
              claims: activeConductor.unit.claims,
              expectedEvidence: activeConductor.unit.expectedEvidence,
              guidance: activeConductor.unit.executionPrompt,
            },
          }
        : {}),
      requirement: requirementContext,
      planTree: tree,
      planTreeTruncated: ownedPlanCount > tree.length,
      checkpointPlanIds: run.policy.checkpointPlanIds,
      budgets: {
        maxTotalTokens: run.policy.maxTotalTokens,
        maxTurns: run.policy.maxTurns,
        maxToolCalls: run.policy.maxToolCalls,
      },
    }),
  ].join('\n\n');
}
