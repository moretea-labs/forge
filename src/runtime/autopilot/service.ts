import { recordCanonicalGrant, revokeCanonicalGrant, listCanonicalGrants } from '../../../packages/kernel/identity/api';
import {
  currentRequirementSpecRevision,
  listRequirements,
  readRequirement,
  requirementSemanticView,
} from '../control-plane/persistence/requirement-store';
import { listPlanContracts } from '../control-plane/facade/plan-contract-store';
import {
  createAutopilotRun,
  defaultAutopilotPolicy,
  listAutopilotRuns,
  readAutopilotRun,
  setAutopilotRunStatus,
  updateAutopilotRun,
} from './store';
import { runAutopilotLoop, type AutopilotRunnerDependencies } from './runner';
import { recordAutopilotRunResultToRequirement } from './result-writeback';
import type { AutopilotPolicy } from './types';
import { readAutopilotProviderApiKey } from './provider-config';
import { CODEX_AUTOPILOT_ENDPOINT, createAutopilotCodexModelRound } from './codex-model-round';

const CAPABILITY = 'autopilot:execute';
const activeLoops = new Map<string, AbortController>();

export interface AutopilotCallerContext {
  sessionId?: string;
  principalId?: string;
  controllerInstanceId?: string;
}

export type DefaultAutopilotDependenciesFactory = (input: {
  controllerHome: string;
  repoId: string;
  requirementId: string;
  callerContext?: AutopilotCallerContext;
}) => Partial<Pick<AutopilotRunnerDependencies, 'toolDefinitions' | 'executeTool'>>;

let registeredDefaultDependenciesFactory: DefaultAutopilotDependenciesFactory | undefined;

export function registerDefaultAutopilotDependenciesFactory(
  factory: DefaultAutopilotDependenciesFactory | undefined,
): void {
  registeredDefaultDependenciesFactory = factory;
}

function mergeDefaultAutopilotDependencies(input: {
  controllerHome: string;
  repoId: string;
  requirementId: string;
  callerContext?: AutopilotCallerContext;
  dependencies?: AutopilotRunnerDependencies;
}): AutopilotRunnerDependencies | undefined {
  const provided = input.dependencies;
  if (provided?.toolDefinitions && provided?.executeTool) return provided;
  if (!registeredDefaultDependenciesFactory) return provided;
  const defaults = registeredDefaultDependenciesFactory({
    controllerHome: input.controllerHome,
    repoId: input.repoId,
    requirementId: input.requirementId,
    callerContext: input.callerContext,
  });
  return {
    ...provided,
    toolDefinitions: provided?.toolDefinitions ?? defaults.toolDefinitions,
    executeTool: provided?.executeTool ?? defaults.executeTool,
  };
}

function loopKey(controllerHome: string, repoId: string, requirementId: string): string {
  return `${controllerHome}\n${repoId}\n${requirementId}`;
}
function ownerScope(repoId: string, requirementId: string): string {
  return `forge-autopilot:${repoId}:${requirementId}`;
}
function target(repoId: string, requirementId: string) {
  return {
    kind: 'requirement',
    id: requirementId,
    repoId,
    scopeRef: { schemaVersion: 1 as const, kind: 'requirement' as const, id: requirementId },
  };
}
function constraints(
  requirementRevision: number,
  requirementSpecRevision: number,
  checkoutId: string,
  policy: AutopilotPolicy,
) {
  return {
    requirementRevision,
    requirementSpecRevision,
    checkoutId,
    endpoint: policy.endpoint,
    protocol: policy.protocol,
    model: policy.model,
    maxTotalTokens: policy.maxTotalTokens,
    maxTurns: policy.maxTurns,
    maxToolCalls: policy.maxToolCalls,
    checkpointPlanIds: policy.checkpointPlanIds,
  };
}

function grantMatchesRequirementRevision(
  grantConstraints: Record<string, unknown> | undefined,
  requirement: { revision: number; specRevision?: number },
): boolean {
  const approvedSpec = grantConstraints?.requirementSpecRevision;
  if (approvedSpec !== undefined && approvedSpec !== null) {
    return Number(approvedSpec) === currentRequirementSpecRevision(requirement);
  }
  return Number(grantConstraints?.requirementRevision) === requirement.revision;
}

function runMatchesRequirementRevision(
  run: { requirementRevision: number; requirementSpecRevision?: number },
  requirement: { revision: number; specRevision?: number },
): boolean {
  if (run.requirementSpecRevision !== undefined) {
    return run.requirementSpecRevision === currentRequirementSpecRevision(requirement);
  }
  return run.requirementRevision === requirement.revision;
}

export function activeAutopilotGrant(controllerHome: string, repoId: string, requirementId: string) {
  const now = Date.now();
  return listCanonicalGrants(controllerHome, { ownerScope: ownerScope(repoId, requirementId) })
    .filter((grant) => !grant.revokedAt && Date.parse(grant.expiresAt) > now && grant.capabilities.includes(CAPABILITY))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
}

/** Runtime-local liveness only; the durable AutopilotRun remains the recovery authority. */
export function isAutopilotLoopActive(controllerHome: string, repoId: string, requirementId: string): boolean {
  return activeLoops.has(loopKey(controllerHome, repoId, requirementId));
}

export function activeAutopilotLoopCount(): number {
  return activeLoops.size;
}

function policyFromGrant(constraints: Record<string, unknown>): AutopilotPolicy {
  const endpoint = String(constraints.endpoint ?? '').trim();
  const model = String(constraints.model ?? '').trim();
  if (!endpoint || !model) throw new Error('AUTOPILOT_API_PROFILE_REQUIRED');
  return defaultAutopilotPolicy({
    endpoint,
    protocol: constraints.protocol === 'responses' ? 'responses' : 'chat_completions',
    model,
    maxTotalTokens: typeof constraints.maxTotalTokens === 'number' ? constraints.maxTotalTokens : undefined,
    maxTurns: Number(constraints.maxTurns),
    maxToolCalls: Number(constraints.maxToolCalls),
    checkpointPlanIds: Array.isArray(constraints.checkpointPlanIds) ? constraints.checkpointPlanIds.map(String) : [],
  });
}

function isCodexAutopilotPolicy(policy: AutopilotPolicy): boolean {
  return policy.endpoint === CODEX_AUTOPILOT_ENDPOINT;
}

function providerApiKey(policy: AutopilotPolicy, supplied?: string): string | undefined {
  const apiKey = supplied ?? readAutopilotProviderApiKey(policy.endpoint);
  if (!apiKey?.trim()) throw new Error('AUTOPILOT_API_KEY_MISSING');
  return apiKey;
}

function isBudgetPause(reason: string | undefined): boolean {
  return reason === 'max_total_tokens_reached' || reason === 'max_turns_reached' || reason === 'max_tool_calls_reached';
}

function sameExecutionPolicy(left: AutopilotPolicy, right: AutopilotPolicy): boolean {
  return (
    left.endpoint === right.endpoint &&
    left.protocol === right.protocol &&
    left.model === right.model &&
    JSON.stringify(left.checkpointPlanIds) === JSON.stringify(right.checkpointPlanIds)
  );
}

function validateBudgetRefresh(
  current: NonNullable<ReturnType<typeof readAutopilotRun>>['value'],
  next: AutopilotPolicy,
): void {
  if (!sameExecutionPolicy(current.policy, next)) {
    throw new Error('AUTOPILOT_BUDGET_REAUTHORIZATION_POLICY_CHANGED');
  }
  if (
    next.maxTotalTokens < current.policy.maxTotalTokens ||
    next.maxTurns < current.policy.maxTurns ||
    next.maxToolCalls < current.policy.maxToolCalls
  ) {
    throw new Error('AUTOPILOT_BUDGET_REAUTHORIZATION_INSUFFICIENT');
  }
}

export function authorizeAutopilot(input: {
  controllerHome: string;
  repoId: string;
  checkoutId?: string;
  requirementId: string;
  principalId?: string;
  confirmAuthorization: boolean;
  expectedRequirementRevision: number;
  policy?: Partial<AutopilotPolicy>;
  expiresInMinutes?: number;
}) {
  if (!input.confirmAuthorization) throw new Error('AUTOPILOT_AUTHORIZATION_CONFIRMATION_REQUIRED');
  // The adapter resolves the exact checkout through the canonical Repository
  // Registry; Runtime consumes the explicit fact instead of reaching into CLI.
  const checkoutId = input.checkoutId?.trim();
  if (!checkoutId) throw new Error('AUTOPILOT_CHECKOUT_REQUIRED');
  const requirementRecord = readRequirement({ controllerHome: input.controllerHome }, input.requirementId);
  if (!requirementRecord) throw new Error(`AUTOPILOT_REQUIREMENT_NOT_FOUND: ${input.requirementId}`);
  const requirement = requirementSemanticView(requirementRecord.value);
  if (requirement.repoId && requirement.repoId !== input.repoId) {
    throw new Error(`AUTOPILOT_REQUIREMENT_REPOSITORY_CONFLICT: ${requirement.repoId}`);
  }
  if (requirement.state !== 'open') throw new Error(`AUTOPILOT_REQUIREMENT_NOT_OPEN: ${requirement.state}`);
  if (!Number.isSafeInteger(input.expectedRequirementRevision) || input.expectedRequirementRevision < 1) {
    throw new Error('AUTOPILOT_EXPECTED_REQUIREMENT_REVISION_REQUIRED');
  }
  if (requirement.revision !== input.expectedRequirementRevision) {
    throw new Error(
      'AUTOPILOT_REQUIREMENT_REVISION_MISMATCH: expected ' +
        input.expectedRequirementRevision +
        ', current ' +
        requirement.revision,
    );
  }
  const policy = defaultAutopilotPolicy(input.policy);
  if (policy.checkpointPlanIds.length > 0) {
    const ownedPlanIds = new Set(
      listPlanContracts({
        controllerHome: input.controllerHome,
        repoId: input.repoId,
        status: 'active',
        limit: 100,
      })
        .filter((plan) => plan.requirementId === input.requirementId)
        .map((plan) => plan.planId),
    );
    const invalid = policy.checkpointPlanIds.filter((planId) => !ownedPlanIds.has(planId));
    if (invalid.length > 0) throw new Error(`AUTOPILOT_CHECKPOINT_PLAN_MISMATCH: ${invalid.join(',')}`);
  }
  const previous = activeAutopilotGrant(input.controllerHome, input.repoId, input.requirementId);
  const existingRun = readAutopilotRun(input.controllerHome, input.repoId, input.requirementId);
  const requirementSpecRevision = currentRequirementSpecRevision(requirement);
  const stalePausedRun =
    existingRun?.value.status === 'paused' &&
    (!runMatchesRequirementRevision(existingRun.value, requirement) ||
      existingRun.value.checkoutId !== checkoutId ||
      !previous ||
      existingRun.value.grantId !== previous.grantId);
  if (stalePausedRun) {
    setAutopilotRunStatus(
      input.controllerHome,
      input.repoId,
      input.requirementId,
      'cancelled',
      'authorization_scope_changed',
    );
  }
  const budgetRefresh =
    existingRun?.value.status === 'paused' && isBudgetPause(existingRun.value.stopReason) && !stalePausedRun
      ? existingRun
      : undefined;
  if (budgetRefresh) validateBudgetRefresh(budgetRefresh.value, policy);
  if (existingRun && ['running', 'paused'].includes(existingRun.value.status) && !budgetRefresh && !stalePausedRun) {
    throw new Error('AUTOPILOT_RUN_REAUTHORIZATION_BLOCKED');
  }
  if (previous) {
    revokeCanonicalGrant(input.controllerHome, {
      grantId: previous.grantId,
      ownerScope: ownerScope(input.repoId, input.requirementId),
      reason: 'superseded_by_new_autopilot_authorization',
    });
  }
  const grant = recordCanonicalGrant(input.controllerHome, {
    principalId: input.principalId?.trim() || 'forge-local-user',
    ownerScope: ownerScope(input.repoId, input.requirementId),
    capabilities: [CAPABILITY],
    target: target(input.repoId, input.requirementId),
    riskCeiling: 'workspace_write',
    constraints: constraints(requirement.revision, requirementSpecRevision, checkoutId, policy),
    expiresInMinutes: input.expiresInMinutes,
  });
  const refreshedRun = budgetRefresh
    ? updateAutopilotRun(
        input.controllerHome,
        input.repoId,
        input.requirementId,
        (run) => ({
          ...run,
          grantId: grant.grantId,
          policy,
          // A new bounded window is authorized; retain the paused run, not its exhausted reason.
          stopReason: undefined,
          budgetBaseline: {
            totalTokens: run.usage.totalTokens,
            turns: run.usage.turns,
            toolCalls: run.usage.toolCalls,
          },
        }),
        'autopilot_budget_reauthorized',
      )
    : undefined;
  return { grant, requirement, policy, checkoutId, refreshedRun: refreshedRun?.value };
}

export function revokeAutopilot(input: {
  controllerHome: string;
  repoId: string;
  requirementId: string;
  reason?: string;
}) {
  const grant = activeAutopilotGrant(input.controllerHome, input.repoId, input.requirementId);
  if (!grant) throw new Error('AUTOPILOT_ACTIVE_GRANT_NOT_FOUND');
  const revoked = revokeCanonicalGrant(input.controllerHome, {
    grantId: grant.grantId,
    ownerScope: ownerScope(input.repoId, input.requirementId),
    reason: input.reason?.trim() || 'autopilot authorization revoked',
  });
  activeLoops.get(loopKey(input.controllerHome, input.repoId, input.requirementId))?.abort();
  const run = readAutopilotRun(input.controllerHome, input.repoId, input.requirementId);
  if (run && ['running', 'paused'].includes(run.value.status)) {
    setAutopilotRunStatus(
      input.controllerHome,
      input.repoId,
      input.requirementId,
      'cancelled',
      'authorization_revoked',
    );
  }
  return revoked;
}

function launch(
  controllerHome: string,
  repoId: string,
  requirementId: string,
  grantId: string,
  requirementRevision: number,
  requirementSpecRevision: number,
  dependencies?: AutopilotRunnerDependencies,
): void {
  const key = loopKey(controllerHome, repoId, requirementId);
  if (activeLoops.has(key)) throw new Error('AUTOPILOT_ALREADY_RUNNING');
  const controller = new AbortController();
  activeLoops.set(key, controller);
  void runAutopilotLoop(controllerHome, repoId, requirementId, controller.signal, {
    ...dependencies,
    validateAuthorization: () => {
      const grant = activeAutopilotGrant(controllerHome, repoId, requirementId);
      if (!grant) return { ok: false, reason: 'authorization_expired_or_revoked' };
      if (grant.grantId !== grantId) return { ok: false, reason: 'authorization_superseded' };
      if (
        !grantMatchesRequirementRevision(grant.constraints, {
          revision: requirementRevision,
          specRevision: requirementSpecRevision,
        })
      ) {
        return { ok: false, reason: 'authorization_revision_mismatch' };
      }
      return { ok: true };
    },
  })
    .catch((error) => {
      const current = readAutopilotRun(controllerHome, repoId, requirementId);
      if (!current || current.value.status !== 'running') return;
      const message = error instanceof Error ? error.message : String(error);
      setAutopilotRunStatus(controllerHome, repoId, requirementId, 'failed', message);
    })
    .finally(() => {
      if (activeLoops.get(key) === controller) activeLoops.delete(key);
      try {
        const finished = readAutopilotRun(controllerHome, repoId, requirementId)?.value;
        if (
          finished &&
          (finished.status === 'completed' || finished.status === 'blocked' || finished.status === 'failed')
        ) {
          const grant = activeAutopilotGrant(controllerHome, repoId, requirementId);
          recordAutopilotRunResultToRequirement({
            controllerHome,
            repoId,
            requirementId,
            run: finished,
            sessionId: `autopilot:${finished.runId}`,
            principalId: grant?.principalId ?? 'forge-local-user',
          });
        }
      } catch {
        // Evidence write-back is best-effort and must never mask or corrupt durable run state.
      }
    });
}

export function startAutopilot(input: {
  controllerHome: string;
  repoId: string;
  requirementId: string;
  dispatchSource?: 'explicit' | 'global_scheduler';
  callerContext?: AutopilotCallerContext;
  dependencies?: AutopilotRunnerDependencies;
}) {
  const requirementRecord = readRequirement({ controllerHome: input.controllerHome }, input.requirementId);
  if (!requirementRecord) throw new Error(`AUTOPILOT_REQUIREMENT_NOT_FOUND: ${input.requirementId}`);
  const requirement = requirementSemanticView(requirementRecord.value);
  const grant = activeAutopilotGrant(input.controllerHome, input.repoId, input.requirementId);
  if (!grant) throw new Error('AUTOPILOT_EXACT_GRANT_REQUIRED');
  const enrolled = grant.constraints ?? {};
  const requirementSpecRevision = currentRequirementSpecRevision(requirement);
  if (!grantMatchesRequirementRevision(enrolled, requirement)) {
    const approved = enrolled.requirementSpecRevision ?? enrolled.requirementRevision;
    const current = enrolled.requirementSpecRevision !== undefined ? requirementSpecRevision : requirement.revision;
    throw new Error(
      `AUTOPILOT_REQUIREMENT_REVISION_REAPPROVAL_REQUIRED: approved=${String(approved)},current=${current}`,
    );
  }
  const checkoutId = String(enrolled.checkoutId ?? '').trim();
  if (!checkoutId) throw new Error('AUTOPILOT_GRANT_CHECKOUT_MISSING');
  const policy = policyFromGrant(enrolled as Record<string, unknown>);
  const key = loopKey(input.controllerHome, input.repoId, input.requirementId);
  if (activeLoops.has(key)) throw new Error('AUTOPILOT_ALREADY_RUNNING');
  const useCodexModelRound = !input.dependencies?.modelRound && isCodexAutopilotPolicy(policy);
  const modelRound =
    input.dependencies?.modelRound ?? (useCodexModelRound ? createAutopilotCodexModelRound() : undefined);
  const apiKey = modelRound ? input.dependencies?.apiKey : providerApiKey(policy, input.dependencies?.apiKey);
  const run = createAutopilotRun(input.controllerHome, {
    repoId: input.repoId,
    checkoutId,
    requirementId: input.requirementId,
    requirementRevision: requirement.revision,
    requirementSpecRevision,
    grantId: grant.grantId,
    policy,
    dispatchSource: input.dispatchSource ?? 'explicit',
  });
  const resolvedDeps = mergeDefaultAutopilotDependencies(input);
  launch(
    input.controllerHome,
    input.repoId,
    input.requirementId,
    grant.grantId,
    requirement.revision,
    requirementSpecRevision,
    {
      ...resolvedDeps,
      ...(modelRound ? { modelRound } : {}),
      apiKey,
    },
  );
  return run;
}

export function pauseAutopilot(controllerHome: string, repoId: string, requirementId: string) {
  const current = readAutopilotRun(controllerHome, repoId, requirementId);
  if (!current) throw new Error('AUTOPILOT_RUN_NOT_FOUND');
  if (current.value.status !== 'running') throw new Error(`AUTOPILOT_NOT_RUNNING: ${current.value.status}`);
  const key = loopKey(controllerHome, repoId, requirementId);
  activeLoops.get(key)?.abort();
  return setAutopilotRunStatus(controllerHome, repoId, requirementId, 'paused', 'paused_by_user');
}

export function resumeAutopilot(input: {
  controllerHome: string;
  repoId: string;
  requirementId: string;
  approvedCheckpointRunId?: string;
  approvedCheckpointPlanId?: string;
  callerContext?: AutopilotCallerContext;
  dependencies?: AutopilotRunnerDependencies;
}) {
  const run = readAutopilotRun(input.controllerHome, input.repoId, input.requirementId);
  if (!run) throw new Error('AUTOPILOT_RUN_NOT_FOUND');
  const key = loopKey(input.controllerHome, input.repoId, input.requirementId);
  if (activeLoops.has(key)) throw new Error('AUTOPILOT_ALREADY_RUNNING');
  if (!['paused', 'blocked', 'failed', 'running'].includes(run.value.status)) {
    throw new Error(`AUTOPILOT_RESUME_STATE_INVALID: ${run.value.status}`);
  }
  const checkpointPlanId =
    run.value.status === 'paused' && run.value.stopReason?.startsWith('human_checkpoint:')
      ? run.value.stopReason.slice('human_checkpoint:'.length)
      : undefined;
  if (checkpointPlanId) {
    if (
      input.approvedCheckpointRunId !== run.value.runId ||
      input.approvedCheckpointPlanId !== checkpointPlanId ||
      run.value.currentPlanId !== checkpointPlanId
    ) {
      throw new Error('AUTOPILOT_CHECKPOINT_ACCEPTANCE_REQUIRED');
    }
  } else if (input.approvedCheckpointRunId || input.approvedCheckpointPlanId) {
    throw new Error('AUTOPILOT_CHECKPOINT_NOT_PENDING');
  }
  const useCodexModelRound = !input.dependencies?.modelRound && isCodexAutopilotPolicy(run.value.policy);
  const modelRound =
    input.dependencies?.modelRound ?? (useCodexModelRound ? createAutopilotCodexModelRound() : undefined);
  const apiKey = modelRound ? input.dependencies?.apiKey : providerApiKey(run.value.policy, input.dependencies?.apiKey);
  const requirementRecord = readRequirement({ controllerHome: input.controllerHome }, input.requirementId);
  if (!requirementRecord) throw new Error('AUTOPILOT_REQUIREMENT_NOT_FOUND');
  const requirement = requirementSemanticView(requirementRecord.value);
  const grant = activeAutopilotGrant(input.controllerHome, input.repoId, input.requirementId);
  if (!grant || grant.grantId !== run.value.grantId) throw new Error('AUTOPILOT_EXACT_GRANT_REQUIRED');
  const requirementSpecRevision = currentRequirementSpecRevision(requirement);
  if (!runMatchesRequirementRevision(run.value, requirement)) {
    const approved = run.value.requirementSpecRevision ?? run.value.requirementRevision;
    const current = run.value.requirementSpecRevision !== undefined ? requirementSpecRevision : requirement.revision;
    throw new Error(`AUTOPILOT_REQUIREMENT_REVISION_REAPPROVAL_REQUIRED: approved=${approved},current=${current}`);
  }
  const updated =
    run.value.status === 'running'
      ? run
      : setAutopilotRunStatus(input.controllerHome, input.repoId, input.requirementId, 'running');
  const resolvedDeps = mergeDefaultAutopilotDependencies(input);
  launch(
    input.controllerHome,
    input.repoId,
    input.requirementId,
    grant.grantId,
    requirement.revision,
    requirementSpecRevision,
    {
      ...resolvedDeps,
      ...(modelRound ? { modelRound } : {}),
      apiKey,
    },
  );
  return updated;
}

export function autopilotStatus(controllerHome: string, repoId: string, requirementId: string) {
  const run = readAutopilotRun(controllerHome, repoId, requirementId);
  const grant = activeAutopilotGrant(controllerHome, repoId, requirementId);
  const requirementRecord = readRequirement({ controllerHome }, requirementId);
  const requirement = requirementRecord ? requirementSemanticView(requirementRecord.value) : undefined;
  const approvedRevision = grant ? Number(grant.constraints?.requirementRevision) : undefined;
  const approvedSpecRevision =
    grant?.constraints?.requirementSpecRevision !== undefined
      ? Number(grant.constraints.requirementSpecRevision)
      : undefined;
  const requirementSpecRevision = requirement ? currentRequirementSpecRevision(requirement) : undefined;
  return {
    run: run?.value,
    runRevision: run?.revision,
    grant,
    requirementRevision: requirement?.revision,
    requirementSpecRevision,
    approvedRevision: Number.isFinite(approvedRevision) ? approvedRevision : undefined,
    approvedSpecRevision: Number.isFinite(approvedSpecRevision) ? approvedSpecRevision : undefined,
    requiresReapproval: Boolean(
      grant && requirement && !grantMatchesRequirementRevision(grant.constraints, requirement),
    ),
    runtimeActive: activeLoops.has(loopKey(controllerHome, repoId, requirementId)),
  };
}

export function autopilotStatusBatch(controllerHome: string, repoId: string, requirementIds: readonly string[]) {
  const runs = listAutopilotRuns(controllerHome, repoId, 1_000);
  const runByRequirementId = new Map(runs.map((record) => [record.value.requirementId, record] as const));
  const allRequirements = listRequirements({ controllerHome }, 1_000);
  const requirementById = new Map(allRequirements.map((record) => [record.value.requirementId, record] as const));
  const hasCompleteRequirementScan = allRequirements.length < 1_000;
  const results = new Map<string, ReturnType<typeof autopilotStatus>>();
  for (const requirementId of requirementIds) {
    const run =
      runByRequirementId.get(requirementId) ??
      (runs.length >= 1_000 ? readAutopilotRun(controllerHome, repoId, requirementId) : undefined);
    const grant = activeAutopilotGrant(controllerHome, repoId, requirementId);
    const requirementRecord =
      requirementById.get(requirementId) ??
      (hasCompleteRequirementScan ? undefined : readRequirement({ controllerHome }, requirementId));
    const requirement = requirementRecord ? requirementSemanticView(requirementRecord.value) : undefined;
    const approvedRevision = grant ? Number(grant.constraints?.requirementRevision) : undefined;
    const approvedSpecRevision =
      grant?.constraints?.requirementSpecRevision !== undefined
        ? Number(grant.constraints.requirementSpecRevision)
        : undefined;
    const requirementSpecRevision = requirement ? currentRequirementSpecRevision(requirement) : undefined;
    results.set(requirementId, {
      run: run?.value,
      runRevision: run?.revision,
      grant,
      requirementRevision: requirement?.revision,
      requirementSpecRevision,
      approvedRevision: Number.isFinite(approvedRevision) ? approvedRevision : undefined,
      approvedSpecRevision: Number.isFinite(approvedSpecRevision) ? approvedSpecRevision : undefined,
      requiresReapproval: Boolean(
        grant && requirement && !grantMatchesRequirementRevision(grant.constraints, requirement),
      ),
      runtimeActive: activeLoops.has(loopKey(controllerHome, repoId, requirementId)),
    });
  }
  return results;
}
