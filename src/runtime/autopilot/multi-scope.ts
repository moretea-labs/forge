import { randomUUID } from 'crypto';
import { listCanonicalGrants, recordCanonicalGrant, revokeCanonicalGrant } from '../../../packages/kernel/identity/api';
import {
  listControlPlaneRecords,
  readControlPlaneRecord,
  writeControlPlaneRecord,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';
import { queryProjectBroadcasts } from '../control-plane/project-broadcast';
import { resourceClaimsConflict } from '../resources/claims/conflicts';
import type { ResourceClaimSpec } from '../execution/jobs/types';
import {
  canSwitchModelSafely,
  recordModelOutcomeEvidence,
  routeModelCandidate,
  type ModelCapabilityProfile,
  type ModelRoutingDecision,
  type ModelRoutingRequest,
} from './model-routing';
import {
  resolveFiniteDeliveryNextAction,
  type FiniteDeliveryResolution,
  type FiniteDeliveryTarget,
} from './delivery-target-resolver';
import { defaultAutopilotPolicy, listAutopilotRuns } from './store';
import type { AutopilotPolicy, AutopilotRunStatus, AutopilotUsage } from './types';

const NAMESPACE = 'scoped_autopilot_run';
const CAPABILITY = 'autopilot:execute';

export type AutopilotScopeKind = 'project' | 'requirement' | 'plan';

export type AutopilotScopeTarget =
  | {
      kind: 'project';
      projectId: string;
      repoId: string;
      checkoutId: string;
      projectRevision: number;
    }
  | {
      kind: 'requirement';
      repoId: string;
      checkoutId: string;
      requirementId: string;
      requirementRevision: number;
      projectId?: string;
    }
  | {
      kind: 'plan';
      repoId: string;
      checkoutId: string;
      planId: string;
      requirementId: string;
      requirementRevision: number;
      planRevision: number;
      projectId?: string;
    };

export interface DeliveryIdentityProvenance {
  sourceRevision?: string;
  buildId?: string;
  artifactDigest?: string;
  runningVersion?: string;
}

export interface ScopedAutopilotRun {
  schemaVersion: 1;
  runId: string;
  scope: AutopilotScopeTarget;
  scopeKey: string;
  grantId: string;
  status: AutopilotRunStatus;
  policy: AutopilotPolicy;
  routeDecision?: ModelRoutingDecision;
  usage: AutopilotUsage;
  currentPlanId?: string;
  lastSummary?: string;
  stopReason?: string;
  pendingProcessId?: string;
  pendingCommandRequestId?: string;
  advisoryBroadcastIds: string[];
  resourceClaims: ResourceClaimSpec[];
  deliveryIdentity?: DeliveryIdentityProvenance;
  activeDeliveryItemId?: string;
  deliveryResolution?: FiniteDeliveryResolution;
  evidenceRefs: string[];
  createdAt: string;
  updatedAt: string;
}

const FORBIDDEN_IMPLICIT_ACTION_PATTERNS = [
  /\bgit\s+push\b/i,
  /\bnpm\s+publish\b/i,
  /\bgh\s+release\b/i,
  /\brm\s+-rf\b/i,
  /\bdeploy\b/i,
  /\brelease\b/i,
  /\bpublish\b/i,
  /\bremote_write\b/i,
  /\bdestructive\b/i,
  /\bscope_expand\b/i,
];

export function scopeStorageKey(scope: AutopilotScopeTarget): string {
  if (scope.kind === 'project') return `project:${scope.projectId}`;
  if (scope.kind === 'requirement') return `requirement:${scope.requirementId}`;
  return `plan:${scope.planId}`;
}

export function scopeTargetRevision(scope: AutopilotScopeTarget): number {
  if (scope.kind === 'project') return scope.projectRevision;
  if (scope.kind === 'requirement') return scope.requirementRevision;
  return scope.planRevision;
}

export function ownerScopeForTarget(scope: AutopilotScopeTarget): string {
  return `forge-autopilot:${scope.repoId}:${scopeStorageKey(scope)}`;
}

export function readScopedAutopilotRun(
  controllerHome: string,
  repoId: string,
  scopeKey: string,
): ControlPlaneRecord<ScopedAutopilotRun> | undefined {
  return readControlPlaneRecord<ScopedAutopilotRun>(controllerHome, NAMESPACE, repoId, scopeKey);
}

export function listScopedAutopilotRuns(
  controllerHome: string,
  repoId: string,
  limit = 200,
): ControlPlaneRecord<ScopedAutopilotRun>[] {
  return listControlPlaneRecords<ScopedAutopilotRun>(controllerHome, {
    namespace: NAMESPACE,
    scope: repoId,
    limit: Math.max(1, Math.min(Math.trunc(limit), 1_000)),
  });
}

function scopesOverlap(left: AutopilotScopeTarget, right: AutopilotScopeTarget): boolean {
  if (left.repoId !== right.repoId) return false;
  if (left.kind === 'project' || right.kind === 'project') {
    const leftProj = left.projectId;
    const rightProj = right.projectId;
    if (leftProj && rightProj) return leftProj === rightProj;
    return true;
  }
  if (left.kind === 'requirement' && right.kind === 'requirement') {
    return left.requirementId === right.requirementId;
  }
  if (left.kind === 'plan' && right.kind === 'plan') {
    return left.planId === right.planId;
  }
  const reqId = left.kind === 'requirement' ? left.requirementId : left.requirementId;
  const otherReqId = right.kind === 'requirement' ? right.requirementId : right.requirementId;
  return reqId === otherReqId;
}

export function detectOverlappingActiveScope(
  controllerHome: string,
  target: AutopilotScopeTarget,
  ignoreScopeKey?: string,
): { runId: string; scopeKey: string; status: AutopilotRunStatus } | undefined {
  for (const record of listScopedAutopilotRuns(controllerHome, target.repoId)) {
    const run = record.value;
    if (!['running', 'paused'].includes(run.status)) continue;
    if (ignoreScopeKey && run.scopeKey === ignoreScopeKey) continue;
    if (scopesOverlap(target, run.scope)) {
      return { runId: run.runId, scopeKey: run.scopeKey, status: run.status };
    }
  }
  for (const legacy of listAutopilotRuns(controllerHome, target.repoId)) {
    const run = legacy.value;
    if (!['running', 'paused'].includes(run.status)) continue;
    const legacyTarget: AutopilotScopeTarget = {
      kind: 'requirement',
      repoId: run.repoId,
      checkoutId: run.checkoutId,
      requirementId: run.requirementId,
      requirementRevision: run.requirementRevision,
    };
    if (ignoreScopeKey && scopeStorageKey(legacyTarget) === ignoreScopeKey) continue;
    if (scopesOverlap(target, legacyTarget)) {
      return { runId: run.runId, scopeKey: scopeStorageKey(legacyTarget), status: run.status };
    }
  }
  return undefined;
}

export function activeScopedAutopilotGrant(controllerHome: string, scope: AutopilotScopeTarget) {
  const now = Date.now();
  return listCanonicalGrants(controllerHome, { ownerScope: ownerScopeForTarget(scope) })
    .filter((grant) => !grant.revokedAt && Date.parse(grant.expiresAt) > now && grant.capabilities.includes(CAPABILITY))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
}

export function authorizeScopedAutopilot(input: {
  controllerHome: string;
  target: AutopilotScopeTarget;
  principalId?: string;
  confirmAuthorization: boolean;
  policy?: Partial<AutopilotPolicy>;
  expiresInMinutes?: number;
}) {
  if (!input.confirmAuthorization) throw new Error('AUTOPILOT_AUTHORIZATION_CONFIRMATION_REQUIRED');
  if (!input.target.checkoutId?.trim()) throw new Error('AUTOPILOT_CHECKOUT_REQUIRED');
  const expectedRevision = scopeTargetRevision(input.target);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new Error('AUTOPILOT_EXPECTED_REVISION_REQUIRED');
  }
  const key = scopeStorageKey(input.target);
  const overlap = detectOverlappingActiveScope(input.controllerHome, input.target, key);
  if (overlap) {
    throw new Error(`AUTOPILOT_OVERLAPPING_SCOPE_ACTIVE: ${overlap.scopeKey} (${overlap.runId})`);
  }

  const existing = readScopedAutopilotRun(input.controllerHome, input.target.repoId, key);
  const previousGrant = activeScopedAutopilotGrant(input.controllerHome, input.target);
  const policy = defaultAutopilotPolicy(input.policy);

  if (existing && ['running', 'paused'].includes(existing.value.status)) {
    const isBudgetPause =
      existing.value.status === 'paused' &&
      ['max_total_tokens_reached', 'max_turns_reached', 'max_tool_calls_reached'].includes(
        existing.value.stopReason ?? '',
      );
    if (!isBudgetPause) {
      throw new Error('AUTOPILOT_RUN_REAUTHORIZATION_BLOCKED');
    }
    if (
      policy.maxTotalTokens < existing.value.policy.maxTotalTokens ||
      policy.maxTurns < existing.value.policy.maxTurns ||
      policy.maxToolCalls < existing.value.policy.maxToolCalls
    ) {
      throw new Error('AUTOPILOT_BUDGET_REAUTHORIZATION_INSUFFICIENT');
    }
  }

  if (previousGrant) {
    revokeCanonicalGrant(input.controllerHome, {
      grantId: previousGrant.grantId,
      ownerScope: ownerScopeForTarget(input.target),
      reason: 'superseded_by_new_scoped_autopilot_authorization',
    });
  }

  const grant = recordCanonicalGrant(input.controllerHome, {
    principalId: input.principalId?.trim() || 'forge-local-user',
    ownerScope: ownerScopeForTarget(input.target),
    capabilities: [CAPABILITY],
    target: {
      kind: input.target.kind,
      id: key,
      repoId: input.target.repoId,
      scopeRef: { schemaVersion: 1 as const, kind: input.target.kind, id: key },
    },
    riskCeiling: 'workspace_write',
    constraints: {
      scopeKind: input.target.kind,
      scopeKey: key,
      targetRevision: expectedRevision,
      requirementRevision: input.target.kind === 'project' ? undefined : input.target.requirementRevision,
      planRevision: input.target.kind === 'plan' ? input.target.planRevision : undefined,
      checkoutId: input.target.checkoutId,
      endpoint: policy.endpoint,
      protocol: policy.protocol,
      model: policy.model,
      maxTotalTokens: policy.maxTotalTokens,
      maxTurns: policy.maxTurns,
      maxToolCalls: policy.maxToolCalls,
      checkpointPlanIds: policy.checkpointPlanIds,
    },
    expiresInMinutes: input.expiresInMinutes,
  });

  if (existing?.value.status === 'paused') {
    updateScopedAutopilotRun(
      input.controllerHome,
      input.target.repoId,
      key,
      (run) => ({
        ...run,
        grantId: grant.grantId,
        policy,
        stopReason: undefined,
      }),
      'scoped_autopilot_budget_reauthorized',
    );
  }

  return { grant, policy, scopeKey: key };
}

function updateScopedAutopilotRun(
  controllerHome: string,
  repoId: string,
  scopeKey: string,
  mutate: (current: ScopedAutopilotRun) => ScopedAutopilotRun,
  action: string,
): ControlPlaneRecord<ScopedAutopilotRun> {
  const current = readScopedAutopilotRun(controllerHome, repoId, scopeKey);
  if (!current) throw new Error(`AUTOPILOT_RUN_NOT_FOUND: ${scopeKey}`);
  const next = mutate(structuredClone(current.value));
  next.updatedAt = new Date().toISOString();
  return writeControlPlaneRecord(controllerHome, {
    namespace: NAMESPACE,
    scope: repoId,
    key: scopeKey,
    schemaVersion: 1,
    value: next,
    action,
    expectedRevision: current.revision,
  });
}

function readAdvisoryBroadcastIds(controllerHome: string, projectId?: string): string[] {
  if (!projectId) return [];
  try {
    return queryProjectBroadcasts(controllerHome, {
      projectId,
      audienceKind: 'autopilot',
      limit: 10,
      maxBytes: 8_192,
    }).items.map((item) => item.value.broadcastId);
  } catch {
    return [];
  }
}

function checkResourceArbitrationConflicts(
  controllerHome: string,
  repoId: string,
  ignoreScopeKey: string,
  claims: ResourceClaimSpec[],
): string | undefined {
  if (claims.length === 0) return undefined;
  for (const record of listScopedAutopilotRuns(controllerHome, repoId)) {
    const run = record.value;
    if (run.scopeKey === ignoreScopeKey || run.status !== 'running') continue;
    for (const candidateClaim of claims) {
      for (const activeClaim of run.resourceClaims) {
        if (resourceClaimsConflict(candidateClaim, activeClaim)) {
          return `${activeClaim.resourceKey} (held by ${run.runId})`;
        }
      }
    }
  }
  return undefined;
}

export function resolveScopedAutopilotDelivery(input: {
  controllerHome: string;
  repoId: string;
  target: FiniteDeliveryTarget | null | undefined;
  ignoreScopeKey?: string;
  maxParallelTargets?: number;
}): FiniteDeliveryResolution {
  if (!input.target) {
    return resolveFiniteDeliveryNextAction(input.target, { maxParallelTargets: input.maxParallelTargets });
  }
  const activeOwnersByItemId = new Map<string, string>();
  for (const record of listScopedAutopilotRuns(input.controllerHome, input.repoId)) {
    const run = record.value;
    if (input.ignoreScopeKey && run.scopeKey === input.ignoreScopeKey) continue;
    if (!['running', 'paused'].includes(run.status)) continue;
    const itemId = run.activeDeliveryItemId?.trim();
    if (itemId && !activeOwnersByItemId.has(itemId)) {
      activeOwnersByItemId.set(itemId, run.runId);
    }
  }
  const hydratedTarget: FiniteDeliveryTarget = {
    ...input.target,
    items: input.target.items.map((item) => {
      if (item.activeOwnerRunId?.trim()) return item;
      const owner = activeOwnersByItemId.get(item.id);
      return owner ? { ...item, activeOwnerRunId: owner } : item;
    }),
  };
  return resolveFiniteDeliveryNextAction(hydratedTarget, { maxParallelTargets: input.maxParallelTargets });
}

export function startScopedAutopilot(input: {
  controllerHome: string;
  target: AutopilotScopeTarget;
  routingRequest?: ModelRoutingRequest;
  resourceClaims?: ResourceClaimSpec[];
  deliveryIdentity?: DeliveryIdentityProvenance;
  deliveryTarget?: FiniteDeliveryTarget;
  maxParallelTargets?: number;
  now?: Date;
}): ControlPlaneRecord<ScopedAutopilotRun> {
  const key = scopeStorageKey(input.target);
  const overlap = detectOverlappingActiveScope(input.controllerHome, input.target, key);
  if (overlap) {
    throw new Error(`AUTOPILOT_OVERLAPPING_SCOPE_ACTIVE: ${overlap.scopeKey} (${overlap.runId})`);
  }
  const existing = readScopedAutopilotRun(input.controllerHome, input.target.repoId, key);
  if (existing && ['running', 'paused'].includes(existing.value.status)) {
    throw new Error(`AUTOPILOT_RUN_ACTIVE: ${existing.value.runId}`);
  }
  const grant = activeScopedAutopilotGrant(input.controllerHome, input.target);
  if (!grant) throw new Error('AUTOPILOT_EXACT_GRANT_REQUIRED');
  if (Number(grant.constraints?.targetRevision) !== scopeTargetRevision(input.target)) {
    throw new Error('AUTOPILOT_REVISION_REAPPROVAL_REQUIRED');
  }
  if (String(grant.constraints?.checkoutId ?? '') !== input.target.checkoutId) {
    throw new Error('AUTOPILOT_CHECKOUT_MISMATCH');
  }

  let deliveryResolution: FiniteDeliveryResolution | undefined;
  if (input.deliveryTarget !== undefined) {
    deliveryResolution = resolveScopedAutopilotDelivery({
      controllerHome: input.controllerHome,
      repoId: input.target.repoId,
      target: input.deliveryTarget,
      ignoreScopeKey: key,
      maxParallelTargets: input.maxParallelTargets,
    });
    if (deliveryResolution.outcome === 'no_target') {
      throw new Error('AUTOPILOT_NO_DELIVERY_TARGET');
    }
    if (deliveryResolution.outcome === 'already_running') {
      throw new Error(`AUTOPILOT_DELIVERY_ITEM_ALREADY_RUNNING: ${deliveryResolution.activeRunIds.join(',')}`);
    }
    if (deliveryResolution.outcome === 'blocked') {
      throw new Error(
        `AUTOPILOT_DELIVERY_BLOCKED: ${deliveryResolution.blockedItems.map((item) => item.id).join(',')}`,
      );
    }
    if (deliveryResolution.outcome === 'completed') {
      throw new Error(`AUTOPILOT_DELIVERY_ALREADY_COMPLETED: ${deliveryResolution.targetId ?? ''}`);
    }
  }

  const claims = input.resourceClaims ?? [];
  const conflict = checkResourceArbitrationConflicts(input.controllerHome, input.target.repoId, key, claims);
  if (conflict) {
    throw new Error(`AUTOPILOT_RESOURCE_CLAIM_CONFLICT: ${conflict}`);
  }

  let routeDecision: ModelRoutingDecision | undefined;
  let policy = defaultAutopilotPolicy({
    endpoint: String(grant.constraints?.endpoint ?? ''),
    protocol: grant.constraints?.protocol === 'responses' ? 'responses' : 'chat_completions',
    model: String(grant.constraints?.model ?? ''),
    maxTotalTokens: Number(grant.constraints?.maxTotalTokens ?? 50_000),
    maxTurns: Number(grant.constraints?.maxTurns ?? 12),
    maxToolCalls: Number(grant.constraints?.maxToolCalls ?? 32),
    checkpointPlanIds: Array.isArray(grant.constraints?.checkpointPlanIds)
      ? grant.constraints.checkpointPlanIds.map(String)
      : [],
  });

  if (input.routingRequest) {
    routeDecision = routeModelCandidate(input.routingRequest);
    const protocol = routeDecision.selected.protocol === 'responses' ? 'responses' : 'chat_completions';
    policy = {
      ...policy,
      endpoint: routeDecision.selected.endpoint,
      protocol,
      model: routeDecision.selected.modelId,
    };
  }

  const advisoryBroadcastIds = readAdvisoryBroadcastIds(input.controllerHome, input.target.projectId);
  const at = (input.now ?? new Date()).toISOString();
  const value: ScopedAutopilotRun = {
    schemaVersion: 1,
    runId: `autopilot_${randomUUID().replaceAll('-', '')}`,
    scope: input.target,
    scopeKey: key,
    grantId: grant.grantId,
    status: 'running',
    policy,
    ...(routeDecision ? { routeDecision } : {}),
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, turns: 0, toolCalls: 0 },
    ...(input.target.kind === 'plan' ? { currentPlanId: input.target.planId } : {}),
    advisoryBroadcastIds,
    resourceClaims: claims,
    ...(input.deliveryIdentity ? { deliveryIdentity: input.deliveryIdentity } : {}),
    ...(deliveryResolution?.nextItem ? { activeDeliveryItemId: deliveryResolution.nextItem.id } : {}),
    ...(deliveryResolution ? { deliveryResolution } : {}),
    evidenceRefs: [],
    createdAt: at,
    updatedAt: at,
  };

  return writeControlPlaneRecord(input.controllerHome, {
    namespace: NAMESPACE,
    scope: input.target.repoId,
    key,
    schemaVersion: 1,
    value,
    action: 'scoped_autopilot_started',
    expectedRevision: existing?.revision ?? null,
  });
}

export function validateScopedAutopilotAction(
  run: ScopedAutopilotRun,
  action: {
    toolName: string;
    commandText?: string;
    targetPlanId?: string;
    targetRequirementId?: string;
    expandScope?: boolean;
    risk?: 'readonly' | 'workspace_write' | 'remote_write' | 'destructive';
  },
): { allowed: boolean; reason?: string } {
  if (action.risk === 'remote_write' || action.risk === 'destructive') {
    return { allowed: false, reason: 'AUTOPILOT_IMPLICIT_AUTHORIZATION_DENIED' };
  }
  if (action.expandScope) {
    return { allowed: false, reason: 'AUTOPILOT_SCOPE_EXPANSION_DENIED' };
  }
  const probe = `${action.toolName} ${action.commandText ?? ''}`;
  for (const pattern of FORBIDDEN_IMPLICIT_ACTION_PATTERNS) {
    if (pattern.test(probe)) {
      return { allowed: false, reason: 'AUTOPILOT_IMPLICIT_AUTHORIZATION_DENIED' };
    }
  }
  if (run.scope.kind === 'plan' && action.targetPlanId && action.targetPlanId !== run.scope.planId) {
    return { allowed: false, reason: 'AUTOPILOT_PLAN_SCOPE_EXPANSION_DENIED' };
  }
  if (
    (run.scope.kind === 'requirement' || run.scope.kind === 'plan') &&
    action.targetRequirementId &&
    action.targetRequirementId !== run.scope.requirementId
  ) {
    return { allowed: false, reason: 'AUTOPILOT_REQUIREMENT_SCOPE_EXPANSION_DENIED' };
  }
  return { allowed: true };
}

export function pauseScopedAutopilot(
  controllerHome: string,
  repoId: string,
  scopeKey: string,
  reason = 'paused_by_user',
): ControlPlaneRecord<ScopedAutopilotRun> {
  const current = readScopedAutopilotRun(controllerHome, repoId, scopeKey);
  if (!current) throw new Error(`AUTOPILOT_RUN_NOT_FOUND: ${scopeKey}`);
  if (current.value.status !== 'running') {
    throw new Error(`AUTOPILOT_NOT_RUNNING: ${current.value.status}`);
  }
  return updateScopedAutopilotRun(
    controllerHome,
    repoId,
    scopeKey,
    (run) => ({ ...run, status: 'paused', stopReason: reason }),
    'scoped_autopilot_paused',
  );
}

export function cancelScopedAutopilot(
  controllerHome: string,
  repoId: string,
  scopeKey: string,
  reason = 'cancelled_by_user',
): ControlPlaneRecord<ScopedAutopilotRun> {
  const current = readScopedAutopilotRun(controllerHome, repoId, scopeKey);
  if (!current) throw new Error(`AUTOPILOT_RUN_NOT_FOUND: ${scopeKey}`);
  if (['completed', 'cancelled'].includes(current.value.status)) {
    throw new Error(`AUTOPILOT_ALREADY_TERMINAL: ${current.value.status}`);
  }
  return updateScopedAutopilotRun(
    controllerHome,
    repoId,
    scopeKey,
    (run) => ({ ...run, status: 'cancelled', stopReason: reason }),
    'scoped_autopilot_cancelled',
  );
}

export function reconcileScopedAutopilotUnknownEffect(input: {
  controllerHome: string;
  repoId: string;
  scopeKey: string;
  outcome: 'succeeded' | 'failed' | 'unknown';
  evidenceRef?: string;
}): ControlPlaneRecord<ScopedAutopilotRun> {
  const current = readScopedAutopilotRun(input.controllerHome, input.repoId, input.scopeKey);
  if (!current) throw new Error(`AUTOPILOT_RUN_NOT_FOUND: ${input.scopeKey}`);
  if (input.outcome === 'unknown') {
    return updateScopedAutopilotRun(
      input.controllerHome,
      input.repoId,
      input.scopeKey,
      (run) => ({
        ...run,
        status: 'paused',
        stopReason: run.pendingProcessId
          ? `process_terminal_unconfirmed:${run.pendingProcessId}`
          : `process_admission_unconfirmed:${run.pendingCommandRequestId ?? 'unknown'}`,
      }),
      'scoped_autopilot_unknown_effect_paused',
    );
  }
  return updateScopedAutopilotRun(
    input.controllerHome,
    input.repoId,
    input.scopeKey,
    (run) => ({
      ...run,
      pendingProcessId: undefined,
      pendingCommandRequestId: undefined,
      stopReason: undefined,
      evidenceRefs: input.evidenceRef ? [...run.evidenceRefs, input.evidenceRef] : run.evidenceRefs,
    }),
    'scoped_autopilot_unknown_effect_reconciled',
  );
}

export function resumeScopedAutopilot(input: {
  controllerHome: string;
  repoId: string;
  scopeKey: string;
  approvedCheckpointRunId?: string;
  approvedCheckpointPlanId?: string;
  nextRoutingRequest?: ModelRoutingRequest;
  nextPolicy?: Partial<AutopilotPolicy>;
}): ControlPlaneRecord<ScopedAutopilotRun> {
  const current = readScopedAutopilotRun(input.controllerHome, input.repoId, input.scopeKey);
  if (!current) throw new Error(`AUTOPILOT_RUN_NOT_FOUND: ${input.scopeKey}`);
  const run = current.value;
  if (!['paused', 'blocked', 'failed', 'running'].includes(run.status)) {
    throw new Error(`AUTOPILOT_RESUME_STATE_INVALID: ${run.status}`);
  }
  const grant = activeScopedAutopilotGrant(input.controllerHome, run.scope);
  if (!grant || grant.grantId !== run.grantId) {
    throw new Error('AUTOPILOT_EXACT_GRANT_REQUIRED');
  }
  const hasUnknownEffects = Boolean(run.pendingCommandRequestId || run.pendingProcessId);
  if (hasUnknownEffects) {
    throw new Error('UNKNOWN_EXTERNAL_EFFECTS_RECONCILE_REQUIRED');
  }
  const checkpointPlanId =
    run.status === 'paused' && run.stopReason?.startsWith('human_checkpoint:')
      ? run.stopReason.slice('human_checkpoint:'.length)
      : undefined;
  if (checkpointPlanId) {
    if (input.approvedCheckpointRunId !== run.runId || input.approvedCheckpointPlanId !== checkpointPlanId) {
      throw new Error('AUTOPILOT_CHECKPOINT_ACCEPTANCE_REQUIRED');
    }
  }

  let nextPolicy = run.policy;
  let nextRouteDecision = run.routeDecision;
  if (input.nextRoutingRequest || input.nextPolicy) {
    const switchCheck = canSwitchModelSafely({
      atExecutionBoundary: true,
      hasUnknownExternalEffects: hasUnknownEffects,
    });
    if (!switchCheck.allowed) {
      throw new Error(switchCheck.reason ?? 'AUTOPILOT_MODEL_SWITCH_BLOCKED');
    }
    if (input.nextRoutingRequest) {
      nextRouteDecision = routeModelCandidate(input.nextRoutingRequest);
      nextPolicy = {
        ...nextPolicy,
        endpoint: nextRouteDecision.selected.endpoint,
        protocol: nextRouteDecision.selected.protocol === 'responses' ? 'responses' : 'chat_completions',
        model: nextRouteDecision.selected.modelId,
      };
    } else if (input.nextPolicy) {
      nextPolicy = defaultAutopilotPolicy({ ...nextPolicy, ...input.nextPolicy });
    }
  }

  const clearedCheckpoints = checkpointPlanId
    ? nextPolicy.checkpointPlanIds.filter((id) => id !== checkpointPlanId)
    : nextPolicy.checkpointPlanIds;
  return updateScopedAutopilotRun(
    input.controllerHome,
    input.repoId,
    input.scopeKey,
    (latest) => ({
      ...latest,
      status: 'running',
      policy: { ...nextPolicy, checkpointPlanIds: clearedCheckpoints },
      ...(nextRouteDecision ? { routeDecision: nextRouteDecision } : {}),
      stopReason: undefined,
    }),
    'scoped_autopilot_resumed',
  );
}

export async function executeScopedAutopilotTurn(input: {
  controllerHome: string;
  repoId: string;
  scopeKey: string;
  modelRound: (args: {
    endpoint: string;
    protocol: 'chat_completions' | 'responses';
    model: string;
    scope: AutopilotScopeTarget;
    advisoryBroadcastIds: string[];
    activeDeliveryItemId?: string;
    deliveryResolution?: FiniteDeliveryResolution;
  }) => Promise<{
    usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
    action?: {
      toolName: string;
      commandText?: string;
      targetPlanId?: string;
      targetRequirementId?: string;
      expandScope?: boolean;
      risk?: 'readonly' | 'workspace_write' | 'remote_write' | 'destructive';
      pendingCommandRequestId?: string;
      pendingProcessId?: string;
    };
    decision?: {
      action: 'continue' | 'pause' | 'complete' | 'blocked';
      summary: string;
      currentPlanId?: string;
      evidenceRefs?: string[];
    };
  }>;
  updatedDeliveryTarget?: FiniteDeliveryTarget;
  maxParallelTargets?: number;
  capabilityProfile?: ModelCapabilityProfile;
}): Promise<{
  record: ControlPlaneRecord<ScopedAutopilotRun>;
  updatedProfile?: ModelCapabilityProfile;
}> {
  const current = readScopedAutopilotRun(input.controllerHome, input.repoId, input.scopeKey);
  if (!current) throw new Error(`AUTOPILOT_RUN_NOT_FOUND: ${input.scopeKey}`);
  const run = current.value;
  if (run.status !== 'running') throw new Error(`AUTOPILOT_NOT_RUNNING: ${run.status}`);

  const grant = activeScopedAutopilotGrant(input.controllerHome, run.scope);
  if (!grant || grant.grantId !== run.grantId) {
    const paused = updateScopedAutopilotRun(
      input.controllerHome,
      input.repoId,
      input.scopeKey,
      (latest) => ({ ...latest, status: 'paused', stopReason: 'authorization_expired_or_revoked' }),
      'scoped_autopilot_auth_stopped',
    );
    return { record: paused };
  }

  if (run.usage.turns >= run.policy.maxTurns) {
    const paused = updateScopedAutopilotRun(
      input.controllerHome,
      input.repoId,
      input.scopeKey,
      (latest) => ({ ...latest, status: 'paused', stopReason: 'max_turns_reached' }),
      'scoped_autopilot_budget_paused',
    );
    return { record: paused };
  }

  const response = await input.modelRound({
    endpoint: run.policy.endpoint,
    protocol: run.policy.protocol,
    model: run.policy.model,
    scope: run.scope,
    advisoryBroadcastIds: run.advisoryBroadcastIds,
    ...(run.activeDeliveryItemId ? { activeDeliveryItemId: run.activeDeliveryItemId } : {}),
    ...(run.deliveryResolution ? { deliveryResolution: run.deliveryResolution } : {}),
  });

  if (response.action) {
    const guard = validateScopedAutopilotAction(run, response.action);
    if (!guard.allowed) {
      const blocked = updateScopedAutopilotRun(
        input.controllerHome,
        input.repoId,
        input.scopeKey,
        (latest) => ({ ...latest, status: 'blocked', stopReason: guard.reason }),
        'scoped_autopilot_action_blocked',
      );
      return { record: blocked };
    }
  }

  const promptTokens = response.usage?.promptTokens ?? 0;
  const completionTokens = response.usage?.completionTokens ?? 0;
  const totalTokens = response.usage?.totalTokens ?? promptTokens + completionTokens;
  const nextTotalTokens = run.usage.totalTokens + totalTokens;
  const nextTurns = run.usage.turns + 1;
  const nextToolCalls = run.usage.toolCalls + (response.action ? 1 : 0);

  let nextStatus: AutopilotRunStatus = run.status;
  let stopReason = run.stopReason;
  const currentPlanId = response.decision?.currentPlanId ?? run.currentPlanId;

  if (response.action?.pendingCommandRequestId || response.action?.pendingProcessId) {
    nextStatus = 'paused';
    stopReason = response.action.pendingProcessId
      ? `process_terminal_unconfirmed:${response.action.pendingProcessId}`
      : `process_admission_unconfirmed:${response.action.pendingCommandRequestId}`;
  } else if (nextTotalTokens >= run.policy.maxTotalTokens) {
    nextStatus = 'paused';
    stopReason = 'max_total_tokens_reached';
  } else if (nextToolCalls >= run.policy.maxToolCalls) {
    nextStatus = 'paused';
    stopReason = 'max_tool_calls_reached';
  } else if (
    currentPlanId &&
    run.policy.checkpointPlanIds.includes(currentPlanId) &&
    response.decision?.action !== 'pause'
  ) {
    nextStatus = 'paused';
    stopReason = `human_checkpoint:${currentPlanId}`;
  } else if (response.decision?.action === 'complete') {
    nextStatus = 'completed';
    stopReason = undefined;
  } else if (response.decision?.action === 'pause') {
    nextStatus = 'paused';
    stopReason = 'model_requested_pause';
  } else if (response.decision?.action === 'blocked') {
    nextStatus = 'blocked';
    stopReason = 'model_reported_blocked';
  }

  let nextDeliveryResolution = run.deliveryResolution;
  let nextActiveDeliveryItemId = run.activeDeliveryItemId;
  if (input.updatedDeliveryTarget !== undefined) {
    nextDeliveryResolution = resolveScopedAutopilotDelivery({
      controllerHome: input.controllerHome,
      repoId: input.repoId,
      target: input.updatedDeliveryTarget,
      ignoreScopeKey: input.scopeKey,
      maxParallelTargets: input.maxParallelTargets,
    });
    nextActiveDeliveryItemId = nextDeliveryResolution.nextItem?.id;
    if (nextStatus === 'completed' && nextDeliveryResolution.outcome !== 'completed') {
      if (nextDeliveryResolution.unverifiedAcceptanceIds.length > 0) {
        nextStatus = 'running';
        stopReason = `delivery_acceptance_unverified:${nextDeliveryResolution.unverifiedAcceptanceIds.join(',')}`;
      } else if (nextDeliveryResolution.outcome === 'blocked') {
        nextStatus = 'blocked';
        stopReason = `delivery_blocked:${nextDeliveryResolution.blockedItems.map((item) => item.id).join(',')}`;
      } else {
        nextStatus = 'running';
        stopReason = `delivery_items_remaining:${nextDeliveryResolution.counts.remaining + nextDeliveryResolution.counts.unknown}`;
      }
    } else if (nextDeliveryResolution.outcome === 'completed') {
      nextActiveDeliveryItemId = undefined;
    }
  }

  const record = updateScopedAutopilotRun(
    input.controllerHome,
    input.repoId,
    input.scopeKey,
    (latest) => ({
      ...latest,
      status: nextStatus,
      stopReason,
      currentPlanId,
      activeDeliveryItemId: nextActiveDeliveryItemId,
      ...(nextDeliveryResolution ? { deliveryResolution: nextDeliveryResolution } : {}),
      ...(response.decision?.summary ? { lastSummary: response.decision.summary } : {}),
      pendingCommandRequestId: response.action?.pendingCommandRequestId,
      pendingProcessId: response.action?.pendingProcessId,
      evidenceRefs: response.decision?.evidenceRefs
        ? [...latest.evidenceRefs, ...response.decision.evidenceRefs]
        : latest.evidenceRefs,
      usage: {
        promptTokens: latest.usage.promptTokens + promptTokens,
        completionTokens: latest.usage.completionTokens + completionTokens,
        totalTokens: nextTotalTokens,
        turns: nextTurns,
        toolCalls: nextToolCalls,
      },
    }),
    'scoped_autopilot_turn_recorded',
  );

  const updatedProfile = input.capabilityProfile
    ? recordModelOutcomeEvidence(input.capabilityProfile, {
        dimension: 'reliability',
        score: nextStatus === 'blocked' ? 0.2 : 1,
      })
    : undefined;

  return { record, updatedProfile };
}
