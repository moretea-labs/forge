import { createHash } from 'crypto';
import { withControllerLock } from '../../../effects/controller-locks';
import { sanitizeFileComponent } from '../../shared/json-files';
import {
  normalizePlanScopeKey,
  isPlanExtensionPredecessor,
  resolvePlanAdmission,
  withPlanAdmissionLock,
  withPlanAdmissionLockAsync,
  type PlanAdmissionRelation,
  type PlanAdmissionResolution,
} from './semantic-admission';
import {
  listControlPlaneRecords,
  listControlPlaneRecordsWithinTransaction,
  readControlPlaneRecord,
  readControlPlaneRecordWithinTransaction,
  withControlPlaneReadDatabase,
  withControlPlaneTransaction,
  writeControlPlaneRecordWithinTransaction,
  type SqliteDatabase,
} from '../persistence/sqlite-store';
import {
  applySemanticInverseChange,
  createSemanticInverseChange,
  type SemanticInverseChangeRecord,
} from '../persistence/semantic-change';
import {
  currentRequirementSemanticRevision,
  currentRequirementSpecRevision,
  readRequirement,
  readRequirementWithinTransaction,
} from '../persistence/requirement-store';
import type { ScopeRef } from '../../../../packages/kernel/identity/api/index';
import {
  isTerminalPlanContractStatus,
  type EvidenceRef,
  type PlanContract,
  type PlanContractStatus,
  type PlanContractStore,
  type PlanObligationDisposition,
  type PlanRevisionDraft,
  type PlanRevisionRecord,
  type PlanStep,
  type PlanStepDeliveryCarry,
} from './types';

export interface PlanContractStoreLocation {
  controllerHome?: string;
  repoId?: string;
  /** Portable semantic scope key (for example the ForgeInstance semantic scope). Takes precedence over repoId. */
  scopeKey?: string;
}

export interface PlanContractStoreOptions extends PlanContractStoreLocation {
  controllerHome: string;
  now?: () => string;
  /** Prove that one delivered Git revision is contained in a later Plan source. Missing/failed proof is fail-closed. */
  revisionContains?: (ancestorRevision: string, descendantRevision: string) => boolean;
}

export interface CreatePlanContractInput {
  planId: string;
  /** Optional node-local placement provenance; absent for a ForgeInstance-scoped Plan. */
  repoId?: string;
  requirementId?: string;
  scopeKey: string;
  sourceRevision: string;
  goal: string;
  nonGoals?: string[];
  assumptions?: string[];
  resolvedDecisions?: string[];
  stopConditions?: string[];
  replanConditions?: string[];
  integrationStrategy?: string;
  steps: Array<Omit<PlanStep, 'status' | 'evidenceRefs'> & Partial<Pick<PlanStep, 'status' | 'evidenceRefs'>>>;
  evidenceRefs?: EvidenceRef[];
  obligationDispositions?: PlanObligationDisposition[];
}

export interface AdmitPlanContractInput extends CreatePlanContractInput {
  planRelation?: PlanAdmissionRelation;
  relatedPlanId?: string;
}

export interface RepairDraftPlanContractInput
  extends Omit<CreatePlanContractInput, 'planId' | 'repoId' | 'requirementId' | 'evidenceRefs'> {
  /** Source revision observed before entering the admission lock; rejects stale draft writers. */
  expectedSourceRevision?: string;
}

export type AdmitPlanContractResult = PlanAdmissionResolution;

export interface PlanContractSummary {
  planId: string;
  revision: number;
  /** Node-local placement provenance; absent for a ForgeInstance-scoped Plan. */
  repoId?: string;
  requirementId?: string;
  scopeKey: string;
  sourceRevision: string;
  goal: string;
  status: PlanContractStatus;
  stepCount: number;
  completedSteps: number;
  updatedAt: string;
}

function nowIso(options: PlanContractStoreOptions): string {
  return options.now?.() ?? new Date().toISOString();
}

function bounded(values: readonly string[] | undefined, limit: number, maxLength = 500): string[] {
  return (values ?? [])
    .map((value) => String(value).trim())
    .filter(Boolean)
    .slice(0, limit)
    .map((value) => value.slice(0, maxLength));
}

function normalizePlanSemanticItems(
  items: readonly { id: string; objective: string; dependencies?: string[] }[] | undefined,
) {
  const normalized = (items ?? []).slice(0, 100).map((item) => ({
    id: String(item.id).trim().slice(0, 200),
    objective: String(item.objective).trim().slice(0, 2_000),
    dependencies: [
      ...new Set(
        (item.dependencies ?? [])
          .map(String)
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ].slice(0, 100),
  }));
  if (
    normalized.some((item) => !item.id || !item.objective) ||
    new Set(normalized.map((item) => item.id)).size !== normalized.length
  ) {
    throw new Error('PLAN_SEMANTIC_ITEMS_INVALID');
  }
  return normalized;
}

function normalizeScopeKey(value: string): string {
  return normalizePlanScopeKey(value) || 'unknown';
}

export function currentPlanRevision(plan: PlanContract): number {
  const revision = Number(plan.revision);
  return Number.isInteger(revision) && revision > 0 ? revision : 1;
}

export function currentPlanSemanticRevision(plan: PlanContract): number {
  const revision = Number(plan.semanticRevision);
  return Number.isInteger(revision) && revision > 0 ? revision : 1;
}

export interface PlanSemanticView {
  planId: string;
  revision: number;
  semanticScope: ScopeRef;
  requirementId?: string;
  /** Optional immutable refinement parent. This is structure, not lifecycle or execution ownership. */
  parentPlanId?: string;
  /** One-way lineage fact: this Plan is historical and its obligations continue in the named successor. */
  supersededBy?: string;
  requirementBasisRevision?: number;
  requirementBasisSpecRevision?: number;
  sourceBasisRevision: string;
  goal: string;
  nonGoals: string[];
  assumptions: string[];
  resolvedDecisions: string[];
  stopConditions: string[];
  replanConditions: string[];
  integrationStrategy?: string;
  items: Array<{ id: string; objective: string; dependencies: string[] }>;
  createdAt: string;
  updatedAt: string;
}

export interface PlanSemanticRevisionRecord extends PlanSemanticView {
  schemaVersion: 1;
  recordedAt: string;
}

export interface RevisePlanSemanticInput {
  expectedRevision: number;
  /** Optional one-way successor relation. Once set it cannot be cleared or changed. */
  supersededBy?: string;
  requirementBasisRevision?: number;
  requirementBasisSpecRevision?: number;
  sourceBasisRevision?: string;
  goal?: string;
  nonGoals?: string[];
  assumptions?: string[];
  resolvedDecisions?: string[];
  stopConditions?: string[];
  replanConditions?: string[];
  integrationStrategy?: string | null;
  items?: Array<{ id: string; objective: string; dependencies?: string[] }>;
}

export interface CreatePlanSemanticInput {
  planId: string;
  /** Optional node-local placement provenance; absent for a ForgeInstance-scoped Plan. */
  repoId?: string;
  requirementId?: string;
  /** Optional immutable refinement parent. Omit for a root Plan. */
  parentPlanId?: string;
  requirementBasisRevision?: number;
  /** Optional explicit Requirement substantive spec revision; defaults to the Requirement's current specRevision atomically. */
  requirementBasisSpecRevision?: number;
  /** Expected current Requirement semantic revision; checked atomically with Plan persistence. */
  expectedRequirementRevision?: number;
  scopeKey?: string;
  sourceBasisRevision?: string;
  goal: string;
  nonGoals?: string[];
  assumptions?: string[];
  resolvedDecisions?: string[];
  stopConditions?: string[];
  replanConditions?: string[];
  integrationStrategy?: string;
  items?: Array<{ id: string; objective: string; dependencies?: string[] }>;
}

function legacyPlanSemanticContext(plan: PlanContract) {
  return {
    requirementBasisRevision: undefined,
    requirementBasisSpecRevision: undefined,
    sourceBasisRevision: plan.sourceRevision,
    goal: plan.goal,
    nonGoals: [...plan.nonGoals],
    assumptions: [...plan.assumptions],
    resolvedDecisions: [...plan.resolvedDecisions],
    stopConditions: [...plan.stopConditions],
    replanConditions: [...plan.replanConditions],
    integrationStrategy: plan.integrationStrategy,
    items: plan.steps.map((step) => ({ id: step.id, objective: step.objective, dependencies: [...step.dependencies] })),
  };
}

/**
 * Returns true only when the Requirement's substantive specRevision has advanced
 * past the specRevision this Plan was created/reconciled against.
 * Progress or metadata edits (which only bump semanticRevision) do not make a Plan stale.
 */
export function isPlanStaleAgainstRequirementSpec(
  plan: Pick<PlanContract, 'semanticContext'>,
  requirement: { specRevision?: number },
): boolean {
  const basisSpec = plan.semanticContext?.requirementBasisSpecRevision;
  if (basisSpec === undefined) return false;
  return currentRequirementSpecRevision(requirement) > basisSpec;
}

export function planSemanticView(plan: PlanContract): PlanSemanticView {
  const semantic = plan.semanticContext ?? legacyPlanSemanticContext(plan);
  const semanticScope: ScopeRef = plan.requirementId?.trim()
    ? { schemaVersion: 1, kind: 'requirement', id: plan.requirementId.trim() }
    : { schemaVersion: 1, kind: 'plan', id: plan.planId };
  return {
    planId: plan.planId,
    revision: currentPlanSemanticRevision(plan),
    semanticScope,
    requirementId: plan.requirementId,
    ...(plan.parentPlanId?.trim() ? { parentPlanId: plan.parentPlanId.trim() } : {}),
    ...(plan.supersededBy?.trim() ? { supersededBy: plan.supersededBy.trim() } : {}),
    requirementBasisRevision: semantic.requirementBasisRevision,
    ...(semantic.requirementBasisSpecRevision !== undefined
      ? { requirementBasisSpecRevision: semantic.requirementBasisSpecRevision }
      : {}),
    sourceBasisRevision: semantic.sourceBasisRevision,
    goal: semantic.goal,
    nonGoals: [...semantic.nonGoals],
    assumptions: [...semantic.assumptions],
    resolvedDecisions: [...semantic.resolvedDecisions],
    stopConditions: [...semantic.stopConditions],
    replanConditions: [...semantic.replanConditions],
    integrationStrategy: semantic.integrationStrategy,
    items: semantic.items.map((item) => ({
      id: item.id,
      objective: item.objective,
      dependencies: [...item.dependencies],
    })),
    createdAt: plan.createdAt,
    updatedAt: plan.semanticUpdatedAt ?? plan.createdAt,
  };
}

function planRevisionRecordKey(planId: string, revision: number): string {
  return `${sanitizeFileComponent(planId)}:r${revision}`;
}

const PLAN_SEMANTIC_REVISION_NAMESPACE = 'plan_semantic_revision';
const PLAN_SEMANTIC_CHANGE_NAMESPACE = 'plan_semantic_change';

function normalizePlanSemanticRevisionRecord(record: PlanSemanticRevisionRecord): PlanSemanticRevisionRecord {
  return {
    ...record,
    semanticScope:
      record.semanticScope ??
      (record.requirementId
        ? { schemaVersion: 1, kind: 'requirement', id: record.requirementId }
        : { schemaVersion: 1, kind: 'plan', id: record.planId }),
  };
}

function planSemanticRevisionRecordFromView(view: PlanSemanticView, recordedAt: string): PlanSemanticRevisionRecord {
  return { schemaVersion: 1, ...view, recordedAt };
}

function reconstructPlanSemanticRevisionWithinTransaction(
  database: SqliteDatabase,
  scope: string,
  planId: string,
  targetRevision: number,
): PlanSemanticRevisionRecord | undefined {
  const archived = readControlPlaneRecordWithinTransaction<PlanSemanticRevisionRecord>(
    database,
    PLAN_SEMANTIC_REVISION_NAMESPACE,
    scope,
    planRevisionRecordKey(planId, targetRevision),
  )?.value;
  if (archived) return normalizePlanSemanticRevisionRecord(archived);

  const current = readControlPlaneRecordWithinTransaction<PlanContract>(database, 'plan_contract', scope, planId);
  if (!current) return undefined;
  const currentRevision = currentPlanSemanticRevision(current.value);
  if (targetRevision >= currentRevision) return undefined;

  let view = planSemanticView(current.value);
  for (let revision = currentRevision - 1; revision >= targetRevision; revision -= 1) {
    const change = readControlPlaneRecordWithinTransaction<SemanticInverseChangeRecord>(
      database,
      PLAN_SEMANTIC_CHANGE_NAMESPACE,
      scope,
      planRevisionRecordKey(planId, revision),
    )?.value;
    if (!change || change.revision !== revision || change.nextRevision !== revision + 1) return undefined;
    view = applySemanticInverseChange(
      view as unknown as Record<string, unknown>,
      change,
    ) as unknown as PlanSemanticView;
    if (revision === targetRevision) return planSemanticRevisionRecordFromView(view, change.recordedAt);
  }
  return undefined;
}

function normalizeStep(step: CreatePlanContractInput['steps'][number]): PlanStep {
  return {
    id: sanitizeFileComponent(step.id).slice(0, 120),
    objective: String(step.objective ?? '')
      .trim()
      .slice(0, 1_000),
    dependencies: bounded(step.dependencies, 30, 120).map(sanitizeFileComponent),
    authoritativeFiles: bounded(step.authoritativeFiles, 50),
    allowedPaths: bounded(step.allowedPaths, 50),
    forbiddenPaths: bounded(step.forbiddenPaths, 50),
    checks: bounded(step.checks, 30, 200),
    acceptanceCriteria: bounded(step.acceptanceCriteria, 20),
    status: step.status ?? 'pending',
    evidenceRefs: (step.evidenceRefs ?? []).slice(0, 20),
  };
}

function normalizeObligationDisposition(value: PlanObligationDisposition): PlanObligationDisposition {
  const disposition = value.disposition;
  if (!['keep', 'change', 'defer', 'drop'].includes(disposition))
    throw new Error(`PLAN_OBLIGATION_DISPOSITION_INVALID: ${String(disposition)}`);
  return {
    predecessorPlanId: sanitizeFileComponent(value.predecessorPlanId).slice(0, 160),
    obligationId: String(value.obligationId ?? '')
      .trim()
      .slice(0, 160),
    disposition,
    successorRefs: bounded(value.successorRefs, 20, 240),
    ...(value.rationale?.trim() ? { rationale: value.rationale.trim().slice(0, 1_000) } : {}),
  };
}

export interface PlanObligation {
  obligationId: string;
  predecessorPlanId: string;
  kind: 'step_objective' | 'step_acceptance' | 'non_goal' | 'resolved_decision' | 'stop_condition' | 'replan_condition';
  sourceRef: string;
  summary: string;
}

function planObligationId(planId: string, kind: PlanObligation['kind'], sourceRef: string, summary: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify({ planId, kind, sourceRef, summary }))
    .digest('hex')
    .slice(0, 24);
  return `obl_${digest}`;
}

function listPlanObligations(plan: PlanContract, mode: 'unresolved' | 'completed_steps'): PlanObligation[] {
  const out: PlanObligation[] = [];
  const add = (kind: PlanObligation['kind'], sourceRef: string, summary: string) => {
    const normalized = summary.trim();
    if (!normalized) return;
    out.push({
      obligationId: planObligationId(plan.planId, kind, sourceRef, normalized),
      predecessorPlanId: plan.planId,
      kind,
      sourceRef,
      summary: normalized,
    });
  };
  for (const step of plan.steps) {
    if (mode === 'unresolved' && step.status === 'completed') continue;
    if (mode === 'completed_steps' && step.status !== 'completed') continue;
    add('step_objective', `step:${step.id}`, step.objective);
    for (const [index, criterion] of step.acceptanceCriteria.entries()) {
      add('step_acceptance', `step:${step.id}:acceptance:${index}`, criterion);
    }
  }
  if (mode === 'unresolved') {
    for (const [index, value] of plan.nonGoals.entries()) add('non_goal', `non_goal:${index}`, value);
    for (const [index, value] of plan.resolvedDecisions.entries()) {
      add('resolved_decision', `resolved_decision:${index}`, value);
    }
    for (const [index, value] of plan.stopConditions.entries()) {
      add('stop_condition', `stop_condition:${index}`, value);
    }
    for (const [index, value] of plan.replanConditions.entries()) {
      add('replan_condition', `replan_condition:${index}`, value);
    }
  }
  return out;
}

export function listUnresolvedPlanObligations(plan: PlanContract): PlanObligation[] {
  return listPlanObligations(plan, 'unresolved');
}

function updatePlanContract(
  options: PlanContractStoreOptions,
  planId: string,
  mutate: (current: PlanContract) => PlanContract,
): PlanContract {
  const apply = (): PlanContract => {
    const store = readPlanContractStore(options);
    const index = store.contracts.findIndex((contract) => contract.planId === sanitizeFileComponent(planId));
    if (index < 0) throw new Error(`plan contract not found: ${sanitizeFileComponent(planId)}`);
    const next = mutate(store.contracts[index]);
    const contracts = [...store.contracts];
    contracts[index] = next;
    writePlanContractStore(options, { schemaVersion: 1, updatedAt: next.updatedAt, contracts });
    return next;
  };
  if (!options.controllerHome || !planContractStoreScopeKey(options)) return apply();
  return withControllerLock(
    options.controllerHome,
    {
      scope: 'task',
      repoId: requirePlanContractStoreScopeKey(options),
      taskId: `plan-${sanitizeFileComponent(planId)}`,
    },
    'plan-contract-store',
    apply,
    15_000,
  );
}

function assertRequirementReference(options: PlanContractStoreOptions, requirementId: string | undefined): void {
  const normalized = requirementId?.trim();
  if (!normalized || !options.controllerHome) return;
  const requirement = readRequirement({ controllerHome: options.controllerHome, now: options.now }, normalized)?.value;
  if (!requirement) throw new Error(`PLAN_REQUIREMENT_NOT_FOUND: ${normalized}`);
  if (requirement.state === 'done' || requirement.state === 'cancelled') {
    throw new Error(`PLAN_REQUIREMENT_TERMINAL: ${normalized}:${requirement.state}`);
  }
}

export function listPlanRevisionRecords(options: PlanContractStoreOptions, planId?: string): PlanRevisionRecord[] {
  const normalizedPlanId = planId ? sanitizeFileComponent(planId) : undefined;
  return listControlPlaneRecords<PlanRevisionRecord>(options.controllerHome, {
    namespace: 'plan_revision',
    scope: requirePlanContractStoreScopeKey(options),
    limit: 5_000,
  })
    .map((record) => record.value)
    .filter((record) => !normalizedPlanId || record.planId === normalizedPlanId)
    .sort((left, right) => right.revision - left.revision);
}

/** Exact historical lookup; revision-list limits are not version-existence gates. */
export function getPlanSemanticRevisionRecord(
  options: PlanContractStoreOptions,
  planId: string,
  revision: number,
): PlanSemanticRevisionRecord | undefined {
  if (!Number.isInteger(revision) || revision < 1) return undefined;
  const normalizedPlanId = sanitizeFileComponent(planId);
  const scope = requirePlanContractStoreScopeKey(options);
  return withControlPlaneReadDatabase(options.controllerHome, (database) =>
    reconstructPlanSemanticRevisionWithinTransaction(database, scope, normalizedPlanId, revision),
  );
}

export function listPlanSemanticRevisionRecords(
  options: PlanContractStoreOptions,
  planId?: string,
): PlanSemanticRevisionRecord[] {
  const normalizedPlanId = planId ? sanitizeFileComponent(planId) : undefined;
  const scope = requirePlanContractStoreScopeKey(options);
  return withControlPlaneReadDatabase(options.controllerHome, (database) => {
    if (normalizedPlanId) {
      const current = readControlPlaneRecordWithinTransaction<PlanContract>(
        database,
        'plan_contract',
        scope,
        normalizedPlanId,
      );
      const latestArchivedRevision = (current ? currentPlanSemanticRevision(current.value) : 1) - 1;
      const revisions: PlanSemanticRevisionRecord[] = [];
      for (let revision = latestArchivedRevision; revision >= 1 && revisions.length < 5_000; revision -= 1) {
        const archived = reconstructPlanSemanticRevisionWithinTransaction(database, scope, normalizedPlanId, revision);
        if (archived) revisions.push(archived);
      }
      if (revisions.length > 0 || current) return revisions;
    }

    const byIdentity = new Map<string, PlanSemanticRevisionRecord>();
    for (const record of listControlPlaneRecordsWithinTransaction<PlanSemanticRevisionRecord>(database, {
      namespace: PLAN_SEMANTIC_REVISION_NAMESPACE,
      scope,
      limit: 5_000,
    })) {
      const normalized = normalizePlanSemanticRevisionRecord(record.value);
      if (!normalizedPlanId || normalized.planId === normalizedPlanId) {
        byIdentity.set(normalized.planId + ':r' + normalized.revision, normalized);
      }
    }
    if (!normalizedPlanId) {
      for (const current of listControlPlaneRecordsWithinTransaction<PlanContract>(database, {
        namespace: 'plan_contract',
        scope,
        limit: 5_000,
      })) {
        const plan = current.value;
        for (
          let revision = currentPlanSemanticRevision(plan) - 1;
          revision >= 1 && byIdentity.size < 5_000;
          revision -= 1
        ) {
          const archived = reconstructPlanSemanticRevisionWithinTransaction(database, scope, plan.planId, revision);
          if (archived) byIdentity.set(archived.planId + ':r' + archived.revision, archived);
        }
        if (byIdentity.size >= 5_000) break;
      }
    }
    return [...byIdentity.values()].sort(
      (left, right) => right.revision - left.revision || left.planId.localeCompare(right.planId),
    );
  });
}

function planRevisionRecord(
  plan: PlanContract,
  input: { recordedAt: string; reason: string; requestedRevisionLabel?: string },
): PlanRevisionRecord {
  return {
    schemaVersion: 1,
    repoId: plan.repoId,
    planId: plan.planId,
    revision: currentPlanRevision(plan),
    requirementId: plan.requirementId,
    parentPlanId: plan.parentPlanId,
    scopeKey: plan.scopeKey,
    sourceRevision: plan.sourceRevision,
    goal: plan.goal,
    nonGoals: [...plan.nonGoals],
    assumptions: [...plan.assumptions],
    resolvedDecisions: [...plan.resolvedDecisions],
    stopConditions: [...plan.stopConditions],
    replanConditions: [...plan.replanConditions],
    integrationStrategy: plan.integrationStrategy,
    status: plan.status,
    steps: structuredClone(plan.steps),
    evidenceRefs: structuredClone(plan.evidenceRefs),
    obligationDispositions: plan.obligationDispositions ? structuredClone(plan.obligationDispositions) : undefined,
    recordedAt: input.recordedAt,
    reason: input.reason.slice(0, 1_000),
    requestedRevisionLabel: input.requestedRevisionLabel,
  };
}

function revisionDraftFromCandidate(
  candidate: PlanContract,
  input: { requestedRevisionLabel?: string; createdAt: string; updatedAt: string },
): PlanRevisionDraft {
  return {
    revision: currentPlanRevision(candidate),
    requestedRevisionLabel: input.requestedRevisionLabel,
    sourceRevision: candidate.sourceRevision,
    goal: candidate.goal,
    nonGoals: [...candidate.nonGoals],
    assumptions: [...candidate.assumptions],
    resolvedDecisions: [...candidate.resolvedDecisions],
    stopConditions: [...candidate.stopConditions],
    replanConditions: [...candidate.replanConditions],
    integrationStrategy: candidate.integrationStrategy,
    steps: structuredClone(candidate.steps),
    obligationDispositions: candidate.obligationDispositions
      ? structuredClone(candidate.obligationDispositions)
      : undefined,
    deliveryCarries: candidate.deliveryCarries ? structuredClone(candidate.deliveryCarries) : undefined,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

function assertRevisionScopeAuthority(current: PlanContract, allPlans: readonly PlanContract[]): void {
  const conflicting = allPlans.find(
    (plan) =>
      plan.planId !== current.planId &&
      !isTerminalPlanContractStatus(plan.status) &&
      plan.scopeKey === current.scopeKey,
  );
  if (conflicting) throw new Error(`PLAN_SCOPE_ALREADY_OWNED: ${current.scopeKey}:${conflicting.planId}`);
}

export function emptyPlanContractStore(updatedAt: string): PlanContractStore {
  return { schemaVersion: 1, updatedAt, contracts: [] };
}
/** Canonical Plan store scope key: an explicit portable scope, else repository placement. */
export function planContractStoreScopeKey(options: PlanContractStoreLocation): string | undefined {
  return options.scopeKey?.trim() || options.repoId?.trim() || undefined;
}

function requirePlanContractStoreScopeKey(options: PlanContractStoreLocation): string {
  const key = planContractStoreScopeKey(options);
  if (!key) throw new Error('PLAN_STORE_SCOPE_REQUIRED: controllerHome requires repoId or scopeKey');
  return key;
}

export function readPlanContractStore(options: PlanContractStoreOptions): PlanContractStore {
  const records = listControlPlaneRecords<PlanContract>(options.controllerHome, {
    namespace: 'plan_contract',
    scope: requirePlanContractStoreScopeKey(options),
    limit: 5_000,
  });
  return {
    schemaVersion: 1,
    updatedAt: records[0]?.updatedAt ?? nowIso(options),
    contracts: records.map((record) => record.value),
  };
}

function writePlanContractStore(options: PlanContractStoreOptions, store: PlanContractStore): PlanContractStore {
  withControlPlaneTransaction(options.controllerHome, (database) => {
    for (const contract of store.contracts) {
      const current = readControlPlaneRecordWithinTransaction<PlanContract>(
        database,
        'plan_contract',
        requirePlanContractStoreScopeKey(options),
        contract.planId,
      );
      // SQLite is authoritative per Plan row. A sibling Plan appearing in an
      // aggregate compatibility snapshot is not itself a mutation.
      if (current && JSON.stringify(current.value) === JSON.stringify(contract)) continue;
      writeControlPlaneRecordWithinTransaction(database, {
        namespace: 'plan_contract',
        scope: requirePlanContractStoreScopeKey(options),
        key: contract.planId,
        schemaVersion: 1,
        value: contract,
        action: 'plan_contract_write',
        expectedRevision: current?.revision ?? null,
      });
    }
  });
  return store;
}

function buildPlanContract(input: CreatePlanContractInput, at: string): PlanContract {
  const planId = sanitizeFileComponent(input.planId);
  if (!String(input.planId ?? '').trim() || planId === 'unknown') throw new Error('plan_id is required');
  return {
    schemaVersion: 1,
    planId,
    revision: 1,
    repoId: input.repoId,
    requirementId: input.requirementId?.trim().slice(0, 160) || undefined,
    scopeKey: normalizeScopeKey(input.scopeKey),
    sourceRevision: String(input.sourceRevision ?? '')
      .trim()
      .slice(0, 200),
    goal: String(input.goal ?? '')
      .trim()
      .slice(0, 2_000),
    nonGoals: bounded(input.nonGoals, 20),
    assumptions: bounded(input.assumptions, 30),
    resolvedDecisions: bounded(input.resolvedDecisions, 30),
    stopConditions: bounded(input.stopConditions, 20),
    replanConditions: bounded(input.replanConditions, 20),
    integrationStrategy: input.integrationStrategy?.trim().slice(0, 1_000),
    status: 'draft',
    steps: input.steps.slice(0, 30).map(normalizeStep),
    evidenceRefs: (input.evidenceRefs ?? []).slice(0, 20),
    obligationDispositions: (input.obligationDispositions ?? []).slice(0, 512).map(normalizeObligationDisposition),
    createdAt: at,
    updatedAt: at,
  };
}

function draftContentErrors(plan: PlanContract): string[] {
  const errors: string[] = [];
  if (!plan.sourceRevision) errors.push('source_revision is required');
  if (!plan.scopeKey || plan.scopeKey === 'unknown') errors.push('scope_key is required');
  if (!plan.goal) errors.push('goal is required');
  if (plan.steps.length === 0) errors.push('at least one plan step is required');
  const ids = new Set<string>();
  for (const step of plan.steps) {
    if (!step.id || step.id === 'unknown') errors.push('every plan step needs an id');
    else if (ids.has(step.id)) errors.push(`duplicate plan step id: ${step.id}`);
    else ids.add(step.id);
    if (!step.objective) errors.push(`step ${step.id || 'unknown'} needs an objective`);
    if (step.checks.length === 0)
      errors.push(`step ${step.id || 'unknown'} needs at least one machine-checkable check`);
    if (step.acceptanceCriteria.length === 0) errors.push(`step ${step.id || 'unknown'} needs acceptance criteria`);
    if (step.status !== 'pending') errors.push(`step ${step.id || 'unknown'} must be pending before approval`);
  }
  for (const step of plan.steps) {
    for (const dependency of step.dependencies) {
      const dependencyStep = plan.steps.find((candidate) => candidate.id === dependency);
      if (!dependencyStep) errors.push(`step ${step.id} references unknown dependency ${dependency}`);
      else if (dependencyStep.status !== 'pending')
        errors.push(`step ${step.id} dependency ${dependency} must be pending before approval`);
    }
  }
  return [...new Set(errors)];
}

function createPlanContractUnlocked(options: PlanContractStoreOptions, input: CreatePlanContractInput): PlanContract {
  assertRequirementReference(options, input.requirementId);
  const at = nowIso(options);
  const plan = buildPlanContract(input, at);
  const store = readPlanContractStore(options);
  if (store.contracts.some((existing) => existing.planId === plan.planId)) {
    throw new Error(`plan contract already exists: ${plan.planId}`);
  }
  writePlanContractStore(options, { schemaVersion: 1, updatedAt: at, contracts: [plan, ...store.contracts] });
  return plan;
}

function replacePlanContractUnlocked(
  options: PlanContractStoreOptions,
  predecessorId: string,
  input: CreatePlanContractInput,
): PlanContract {
  assertRequirementReference(options, input.requirementId);
  const at = nowIso(options);
  const store = readPlanContractStore(options);
  const predecessorKey = sanitizeFileComponent(predecessorId);
  const predecessorIndex = store.contracts.findIndex((contract) => contract.planId === predecessorKey);
  if (predecessorIndex < 0) throw new Error(`plan contract not found: ${predecessorKey}`);
  const current = store.contracts[predecessorIndex]!;
  if (!isPlanExtensionPredecessor(current))
    throw new Error(`plan contract ${current.planId} is terminal (${current.status})`);

  // Draft extension keeps the stable Plan identity, but authored content is still
  // a semantic revision: the previous head is archived and the current head advances.
  if (current.status === 'draft') {
    return repairDraftPlanContractUnlocked(options, current.planId, {
      scopeKey: input.scopeKey,
      sourceRevision: input.sourceRevision,
      goal: input.goal,
      nonGoals: input.nonGoals,
      assumptions: input.assumptions,
      resolvedDecisions: input.resolvedDecisions,
      stopConditions: input.stopConditions,
      replanConditions: input.replanConditions,
      integrationStrategy: input.integrationStrategy,
      steps: input.steps,
      obligationDispositions: input.obligationDispositions,
    });
  }
  if (current.pendingRevision)
    throw new Error(`PLAN_REVISION_DRAFT_ALREADY_EXISTS: ${current.planId}:r${current.pendingRevision.revision}`);
  if (input.requirementId?.trim() !== current.requirementId?.trim())
    throw new Error('PLAN_REVISION_REQUIREMENT_IDENTITY_MISMATCH');
  if (normalizeScopeKey(input.scopeKey) !== current.scopeKey)
    throw new Error(`PLAN_REVISION_SCOPE_IDENTITY_MISMATCH: ${current.scopeKey}`);

  const candidate = {
    ...buildPlanContract(
      {
        ...input,
        planId: current.planId,
        repoId: current.repoId,
        requirementId: current.requirementId,
        scopeKey: current.scopeKey,
      },
      at,
    ),
    revision: currentPlanRevision(current) + 1,
    supersedes: current.supersedes ? [...current.supersedes] : undefined,
  };
  const contentErrors = draftContentErrors(candidate);
  if (contentErrors.length > 0) throw new Error(`PLAN_REVISION_DRAFT_INVALID: ${contentErrors.join('; ')}`);
  assertRevisionScopeAuthority(current, store.contracts);
  const requestedRevisionLabel = sanitizeFileComponent(input.planId);
  const pendingRevision = revisionDraftFromCandidate(candidate, {
    requestedRevisionLabel: requestedRevisionLabel !== current.planId ? requestedRevisionLabel : undefined,
    createdAt: at,
    updatedAt: at,
  });
  const next: PlanContract = { ...current, status: 'replanning', pendingRevision, updatedAt: at };
  const contracts = [...store.contracts];
  contracts[predecessorIndex] = next;
  writePlanContractStore(options, { schemaVersion: 1, updatedAt: at, contracts });
  return next;
}

function repairDraftPlanContractUnlocked(
  options: PlanContractStoreOptions,
  planId: string,
  input: RepairDraftPlanContractInput,
): PlanContract {
  const store = readPlanContractStore(options);
  const key = sanitizeFileComponent(planId);
  const index = store.contracts.findIndex((contract) => contract.planId === key);
  if (index < 0) throw new Error(`plan contract not found: ${key}`);
  const current = store.contracts[index]!;
  const pending = current.status === 'replanning' ? current.pendingRevision : undefined;
  if (current.status !== 'draft' && !pending)
    throw new Error(`PLAN_DRAFT_REPAIR_STATUS_INVALID: ${current.planId}:${current.status}`);
  const observedSourceRevision = pending?.sourceRevision ?? current.sourceRevision;
  if (input.expectedSourceRevision !== undefined && observedSourceRevision !== input.expectedSourceRevision) {
    throw new Error(
      `PLAN_DRAFT_REPAIR_STALE_SOURCE: ${current.planId}:expected=${input.expectedSourceRevision}:actual=${observedSourceRevision}`,
    );
  }
  assertRequirementReference(options, current.requirementId);
  const at = nowIso(options);
  const candidate = buildPlanContract(
    {
      ...input,
      planId: current.planId,
      repoId: current.repoId,
      requirementId: current.requirementId,
      evidenceRefs: current.evidenceRefs,
    },
    at,
  );
  const candidateWithLineage = {
    ...candidate,
    ...(current.supersedes?.length ? { supersedes: [...current.supersedes] } : {}),
  };
  const contentErrors = draftContentErrors(candidateWithLineage);
  if (contentErrors.length > 0) {
    throw new Error(`PLAN_DRAFT_REPAIR_INVALID: ${contentErrors.join('; ')}`);
  }
  if (pending) {
    if (normalizeScopeKey(input.scopeKey) !== current.scopeKey)
      throw new Error(`PLAN_REVISION_SCOPE_IDENTITY_MISMATCH: ${current.scopeKey}`);
    assertRevisionScopeAuthority(current, store.contracts);
    const revisionCandidate: PlanContract = {
      ...candidateWithLineage,
      revision: pending.revision,
      supersedes: current.supersedes ? [...current.supersedes] : undefined,
    };
    const repairedPending = revisionDraftFromCandidate(revisionCandidate, {
      requestedRevisionLabel: pending.requestedRevisionLabel,
      createdAt: pending.createdAt,
      updatedAt: at,
    });
    const repairedCurrent: PlanContract = { ...current, pendingRevision: repairedPending, updatedAt: at };
    const contracts = [...store.contracts];
    contracts[index] = repairedCurrent;
    writePlanContractStore(options, { schemaVersion: 1, updatedAt: at, contracts });
    return repairedCurrent;
  }
  const explicitPredecessors = new Set(candidateWithLineage.supersedes ?? []);
  const conflictingScope = store.contracts.find(
    (existing, candidateIndex) =>
      candidateIndex !== index &&
      !isTerminalPlanContractStatus(existing.status) &&
      existing.scopeKey === candidateWithLineage.scopeKey &&
      !explicitPredecessors.has(existing.planId),
  );
  if (conflictingScope)
    throw new Error(`PLAN_SCOPE_ALREADY_OWNED: ${candidateWithLineage.scopeKey}:${conflictingScope.planId}`);
  const previousSemantic = planSemanticView(current);
  const candidateSemantic = legacyPlanSemanticContext(candidateWithLineage);
  const repaired: PlanContract = {
    ...candidateWithLineage,
    // Mechanical lifecycle revision is independent from the model-facing semantic
    // head. Draft/extend compatibility must never silently overwrite semantic r1.
    revision: current.revision,
    semanticRevision: previousSemantic.revision + 1,
    semanticUpdatedAt: at,
    semanticContext: {
      ...candidateSemantic,
      requirementBasisRevision: previousSemantic.requirementBasisRevision,
      ...(previousSemantic.requirementBasisSpecRevision !== undefined
        ? { requirementBasisSpecRevision: previousSemantic.requirementBasisSpecRevision }
        : {}),
    },
    createdAt: current.createdAt,
    updatedAt: at,
  };
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const scope = requirePlanContractStoreScopeKey(options);
    const currentRecord = readControlPlaneRecordWithinTransaction<PlanContract>(
      database,
      'plan_contract',
      scope,
      current.planId,
    );
    if (!currentRecord) throw new Error(`plan contract not found: ${current.planId}`);
    const actualSemanticRevision = currentPlanSemanticRevision(currentRecord.value);
    if (actualSemanticRevision !== previousSemantic.revision) {
      throw new Error(
        `PLAN_REVISION_CONFLICT:${current.planId}:expected=${previousSemantic.revision}:actual=${actualSemanticRevision}`,
      );
    }
    const semanticRevisionKey = planRevisionRecordKey(current.planId, previousSemantic.revision);
    if (
      !readControlPlaneRecordWithinTransaction<SemanticInverseChangeRecord>(
        database,
        PLAN_SEMANTIC_CHANGE_NAMESPACE,
        scope,
        semanticRevisionKey,
      )
    ) {
      const nextSemantic = planSemanticView(repaired);
      const change = createSemanticInverseChange(
        previousSemantic as unknown as Record<string, unknown>,
        nextSemantic as unknown as Record<string, unknown>,
        {
          revision: previousSemantic.revision,
          nextRevision: nextSemantic.revision,
          recordedAt: at,
        },
      );
      writeControlPlaneRecordWithinTransaction(database, {
        namespace: PLAN_SEMANTIC_CHANGE_NAMESPACE,
        scope,
        key: semanticRevisionKey,
        schemaVersion: 1,
        value: change,
        action: 'plan_semantic_change_recorded',
        expectedRevision: null,
      });
    }
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: 'plan_contract',
      scope,
      key: current.planId,
      schemaVersion: 1,
      value: repaired,
      action: 'plan_semantic_revised',
      expectedRevision: currentRecord.revision,
    }).value;
  });
}

export function repairDraftPlanContract(
  options: PlanContractStoreOptions,
  planId: string,
  input: RepairDraftPlanContractInput,
): PlanContract {
  return withPlanAdmissionLock(options, () => repairDraftPlanContractUnlocked(options, planId, input));
}

export async function repairDraftPlanContractAsync(
  options: PlanContractStoreOptions,
  planId: string,
  input: RepairDraftPlanContractInput,
): Promise<PlanContract> {
  return await withPlanAdmissionLockAsync(options, () => repairDraftPlanContractUnlocked(options, planId, input));
}

export function createPlanContract(options: PlanContractStoreOptions, input: CreatePlanContractInput): PlanContract {
  return withPlanAdmissionLock(options, () => {
    const store = readPlanContractStore(options);
    const planId = sanitizeFileComponent(input.planId);
    if (store.contracts.some((existing) => existing.planId === planId)) {
      throw new Error(`plan contract already exists: ${planId}`);
    }
    const scopeKey = normalizeScopeKey(input.scopeKey);
    const existingScopeAuthority =
      scopeKey === 'unknown'
        ? undefined
        : store.contracts.find(
            (existing) => !isTerminalPlanContractStatus(existing.status) && existing.scopeKey === scopeKey,
          );
    if (existingScopeAuthority) {
      throw new Error(`PLAN_SCOPE_ALREADY_OWNED: ${scopeKey}:${existingScopeAuthority.planId}`);
    }
    return createPlanContractUnlocked(options, input);
  });
}

export function createPlanSemanticContext(
  options: PlanContractStoreOptions,
  input: CreatePlanSemanticInput,
): PlanContract {
  return withPlanAdmissionLock(options, () => {
    const store = readPlanContractStore(options);
    const planId = sanitizeFileComponent(input.planId);
    if (!String(input.planId ?? '').trim() || planId === 'unknown') throw new Error('plan_id is required');
    if (store.contracts.some((existing) => existing.planId === planId))
      throw new Error(`plan contract already exists: ${planId}`);

    // Thin Plan scope identifies one semantic planning lineage; it is not an
    // execution mutex. The same Requirement + scope has one current Plan head,
    // while genuinely independent goals remain free to use distinct scopes.
    const scopeKey = normalizeScopeKey(input.scopeKey?.trim() || planId);
    const requirementId = input.requirementId?.trim().slice(0, 160) || undefined;
    const parentPlanId = input.parentPlanId?.trim()
      ? sanitizeFileComponent(input.parentPlanId).slice(0, 160)
      : undefined;
    if (parentPlanId === planId) throw new Error(`PLAN_PARENT_SELF_REFERENCE:${planId}`);
    if (parentPlanId) {
      const parent = store.contracts.find((existing) => existing.planId === parentPlanId);
      if (!parent) throw new Error(`PLAN_PARENT_NOT_FOUND:${parentPlanId}`);
      if (!isCurrentPlanContract(parent)) throw new Error(`PLAN_PARENT_NOT_CURRENT:${parentPlanId}`);
      const parentRequirementId = parent.requirementId?.trim() || undefined;
      if (parentRequirementId !== requirementId) {
        throw new Error(`PLAN_PARENT_REQUIREMENT_MISMATCH:${parentPlanId}`);
      }
    }
    const existingLineage = store.contracts.find(
      (existing) =>
        existing.planId !== planId &&
        isCurrentPlanContract(existing) &&
        existing.scopeKey === scopeKey &&
        (existing.requirementId?.trim() || undefined) === requirementId,
    );
    if (existingLineage) {
      throw new Error(`PLAN_SEMANTIC_LINEAGE_ALREADY_EXISTS:${scopeKey}:${existingLineage.planId}`);
    }

    const goal = String(input.goal ?? '')
      .trim()
      .slice(0, 2_000);
    if (!goal) throw new Error('PLAN_GOAL_REQUIRED');
    const expectedRequirementRevision = input.expectedRequirementRevision;
    if (
      expectedRequirementRevision !== undefined &&
      (!Number.isInteger(expectedRequirementRevision) || expectedRequirementRevision < 1)
    ) {
      throw new Error('PLAN_REQUIREMENT_EXPECTED_REVISION_INVALID');
    }
    if (expectedRequirementRevision !== undefined && !requirementId) {
      throw new Error('PLAN_REQUIREMENT_REVISION_WITHOUT_REQUIREMENT');
    }
    const requirementBasisRevision =
      input.requirementBasisRevision === undefined
        ? expectedRequirementRevision
        : (() => {
            if (!Number.isInteger(input.requirementBasisRevision) || Number(input.requirementBasisRevision) < 1) {
              throw new Error('PLAN_REQUIREMENT_BASIS_REVISION_INVALID');
            }
            if (
              expectedRequirementRevision !== undefined &&
              Number(input.requirementBasisRevision) !== expectedRequirementRevision
            ) {
              throw new Error('PLAN_REQUIREMENT_BASIS_REVISION_MISMATCH');
            }
            return Number(input.requirementBasisRevision);
          })();
    const sourceBasisRevision = String(input.sourceBasisRevision ?? '')
      .trim()
      .slice(0, 200);
    const items = normalizePlanSemanticItems(input.items);
    const at = nowIso(options);
    const semanticContext = {
      requirementBasisRevision,
      ...(input.requirementBasisSpecRevision !== undefined
        ? { requirementBasisSpecRevision: Number(input.requirementBasisSpecRevision) }
        : {}),
      sourceBasisRevision,
      goal,
      nonGoals: bounded(input.nonGoals, 20),
      assumptions: bounded(input.assumptions, 30),
      resolvedDecisions: bounded(input.resolvedDecisions, 30),
      stopConditions: bounded(input.stopConditions, 20),
      replanConditions: bounded(input.replanConditions, 20),
      integrationStrategy: input.integrationStrategy?.trim().slice(0, 1_000) || undefined,
      items,
    };
    const plan: PlanContract = {
      schemaVersion: 1,
      planId,
      revision: 1,
      semanticRevision: 1,
      semanticUpdatedAt: at,
      semanticContext,
      repoId: input.repoId,
      requirementId,
      ...(parentPlanId ? { parentPlanId } : {}),
      scopeKey,
      sourceRevision: sourceBasisRevision,
      goal,
      nonGoals: [...semanticContext.nonGoals],
      assumptions: [...semanticContext.assumptions],
      resolvedDecisions: [...semanticContext.resolvedDecisions],
      stopConditions: [...semanticContext.stopConditions],
      replanConditions: [...semanticContext.replanConditions],
      integrationStrategy: semanticContext.integrationStrategy,
      // Legacy lifecycle projection only. Thin Plan items never become PlanSteps.
      status: 'approved',
      steps: [],
      evidenceRefs: [],
      createdAt: at,
      updatedAt: at,
    };
    // Compare the exact parent Requirement revision and persist the Plan in
    // one SQLite transaction. A concurrent Requirement revise cannot slip
    // between proposal acceptance and Plan creation.
    withControlPlaneTransaction(options.controllerHome, (database) => {
      if (requirementId) {
        const requirement = readRequirementWithinTransaction(database, requirementId);
        if (!requirement) throw new Error(`PLAN_REQUIREMENT_NOT_FOUND: ${requirementId}`);
        if (requirement.value.state === 'done' || requirement.value.state === 'cancelled') {
          throw new Error(`PLAN_REQUIREMENT_TERMINAL: ${requirementId}:${requirement.value.state}`);
        }
        const actualRevision = currentRequirementSemanticRevision(requirement.value);
        if (expectedRequirementRevision !== undefined && actualRevision !== expectedRequirementRevision) {
          throw new Error(
            `PLAN_REQUIREMENT_REVISION_CONFLICT:${requirementId}:expected=${expectedRequirementRevision}:actual=${actualRevision}`,
          );
        }
        if (semanticContext.requirementBasisSpecRevision === undefined) {
          semanticContext.requirementBasisSpecRevision = currentRequirementSpecRevision(requirement.value);
        }
      }
      writeControlPlaneRecordWithinTransaction(database, {
        namespace: 'plan_contract',
        scope: requirePlanContractStoreScopeKey(options),
        key: plan.planId,
        schemaVersion: 1,
        value: plan,
        action: 'plan_contract_write',
        expectedRevision: null,
      });
    });
    return plan;
  });
}

function admitPlanContractUnlocked(
  options: PlanContractStoreOptions,
  input: AdmitPlanContractInput,
): AdmitPlanContractResult {
  assertRequirementReference(options, input.requirementId);
  const plans = listPlanContracts({ ...options, status: 'all', limit: 100 });
  const resolution = resolvePlanAdmission(plans, {
    requirementId: input.requirementId,
    scopeKey: input.scopeKey,
    planRelation: input.planRelation,
    relatedPlanId: input.relatedPlanId,
  });
  if (resolution.admissionDecision === 'extend_existing' && resolution.plan) {
    const revised = replacePlanContractUnlocked(options, resolution.plan.planId, input);
    return { ...resolution, admissionDecision: 'reuse_existing', plan: revised };
  }
  if (resolution.admissionDecision !== 'create_new') return resolution;
  return { ...resolution, plan: createPlanContractUnlocked(options, input) };
}

export function admitPlanContract(
  options: PlanContractStoreOptions,
  input: AdmitPlanContractInput,
): AdmitPlanContractResult {
  return withPlanAdmissionLock(options, () => admitPlanContractUnlocked(options, input));
}

export async function admitPlanContractAsync(
  options: PlanContractStoreOptions,
  input: AdmitPlanContractInput,
): Promise<AdmitPlanContractResult> {
  return await withPlanAdmissionLockAsync(options, () => admitPlanContractUnlocked(options, input));
}

export function getPlanContract(options: PlanContractStoreOptions, planId: string): PlanContract | undefined {
  return readPlanContractStore(options).contracts.find((contract) => contract.planId === sanitizeFileComponent(planId));
}

export function revisePlanSemanticContext(
  options: PlanContractStoreOptions,
  planIdInput: string,
  input: RevisePlanSemanticInput,
): PlanContract {
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1)
    throw new Error('PLAN_EXPECTED_REVISION_INVALID');
  const planId = sanitizeFileComponent(planIdInput);
  const requestedSuccessor =
    input.supersededBy === undefined
      ? undefined
      : (() => {
          const raw = String(input.supersededBy).trim();
          if (!raw) throw new Error('PLAN_SUCCESSOR_REQUIRED');
          const successorId = sanitizeFileComponent(raw);
          if (!successorId || successorId === 'unknown') throw new Error('PLAN_SUCCESSOR_INVALID');
          if (successorId === planId) throw new Error(`PLAN_SUCCESSOR_SELF_REFERENCE:${planId}`);
          return successorId;
        })();
  return withPlanAdmissionLock(options, () => {
    const applyRevision = (current: PlanContract, at: string): { previous: PlanSemanticView; next: PlanContract } => {
      const revision = currentPlanSemanticRevision(current);
      if (revision !== input.expectedRevision)
        throw new Error(`PLAN_REVISION_CONFLICT:${planId}:expected=${input.expectedRevision}:actual=${revision}`);
      const previous = planSemanticView(current);
      const existingSuccessor = current.supersededBy?.trim() || undefined;
      if (existingSuccessor && requestedSuccessor && existingSuccessor !== requestedSuccessor) {
        throw new Error(
          `PLAN_SUCCESSOR_IMMUTABLE:${planId}:current=${existingSuccessor}:requested=${requestedSuccessor}`,
        );
      }
      const supersededBy = requestedSuccessor ?? existingSuccessor;
      const goal = input.goal === undefined ? previous.goal : String(input.goal).trim().slice(0, 2_000);
      if (!goal) throw new Error('PLAN_GOAL_REQUIRED');
      const requirementBasisRevision =
        input.requirementBasisRevision === undefined
          ? previous.requirementBasisRevision
          : (() => {
              if (!Number.isInteger(input.requirementBasisRevision) || Number(input.requirementBasisRevision) < 1)
                throw new Error('PLAN_REQUIREMENT_BASIS_REVISION_INVALID');
              return Number(input.requirementBasisRevision);
            })();
      const requirementBasisSpecRevision =
        input.requirementBasisSpecRevision === undefined
          ? previous.requirementBasisSpecRevision
          : (() => {
              if (
                !Number.isInteger(input.requirementBasisSpecRevision) ||
                Number(input.requirementBasisSpecRevision) < 1
              )
                throw new Error('PLAN_REQUIREMENT_BASIS_SPEC_REVISION_INVALID');
              return Number(input.requirementBasisSpecRevision);
            })();
      const sourceBasisRevision =
        input.sourceBasisRevision === undefined
          ? previous.sourceBasisRevision
          : String(input.sourceBasisRevision).trim().slice(0, 200);
      const items = input.items === undefined ? previous.items : normalizePlanSemanticItems(input.items);
      const semanticContext = {
        requirementBasisRevision,
        ...(requirementBasisSpecRevision !== undefined ? { requirementBasisSpecRevision } : {}),
        sourceBasisRevision,
        goal,
        nonGoals: input.nonGoals === undefined ? previous.nonGoals : bounded(input.nonGoals, 20),
        assumptions: input.assumptions === undefined ? previous.assumptions : bounded(input.assumptions, 30),
        resolvedDecisions:
          input.resolvedDecisions === undefined ? previous.resolvedDecisions : bounded(input.resolvedDecisions, 30),
        stopConditions:
          input.stopConditions === undefined ? previous.stopConditions : bounded(input.stopConditions, 20),
        replanConditions:
          input.replanConditions === undefined ? previous.replanConditions : bounded(input.replanConditions, 20),
        integrationStrategy:
          input.integrationStrategy === undefined
            ? previous.integrationStrategy
            : input.integrationStrategy === null
              ? undefined
              : String(input.integrationStrategy).trim().slice(0, 1_000) || undefined,
        items,
      };
      return {
        previous,
        next: {
          ...current,
          ...(supersededBy ? { supersededBy } : {}),
          semanticRevision: revision + 1,
          semanticUpdatedAt: at,
          semanticContext,
          updatedAt: at,
        },
      };
    };

    return withControlPlaneTransaction(options.controllerHome, (database) => {
      const scope = requirePlanContractStoreScopeKey(options);
      const currentRecord = readControlPlaneRecordWithinTransaction<PlanContract>(
        database,
        'plan_contract',
        scope,
        planId,
      );
      if (!currentRecord) throw new Error(`plan contract not found: ${planId}`);
      if (requestedSuccessor) {
        const successorRecord = readControlPlaneRecordWithinTransaction<PlanContract>(
          database,
          'plan_contract',
          scope,
          requestedSuccessor,
        );
        if (!successorRecord) throw new Error(`PLAN_SUCCESSOR_NOT_FOUND:${requestedSuccessor}`);
        if (!isCurrentPlanContract(successorRecord.value))
          throw new Error(`PLAN_SUCCESSOR_NOT_CURRENT:${requestedSuccessor}`);
      }
      const at = nowIso(options);
      const { previous, next } = applyRevision(currentRecord.value, at);
      const semanticRevisionKey = planRevisionRecordKey(planId, previous.revision);
      if (
        !readControlPlaneRecordWithinTransaction<SemanticInverseChangeRecord>(
          database,
          PLAN_SEMANTIC_CHANGE_NAMESPACE,
          scope,
          semanticRevisionKey,
        )
      ) {
        const nextSemantic = planSemanticView(next);
        const change = createSemanticInverseChange(
          previous as unknown as Record<string, unknown>,
          nextSemantic as unknown as Record<string, unknown>,
          { revision: previous.revision, nextRevision: nextSemantic.revision, recordedAt: at },
        );
        writeControlPlaneRecordWithinTransaction(database, {
          namespace: PLAN_SEMANTIC_CHANGE_NAMESPACE,
          scope,
          key: semanticRevisionKey,
          schemaVersion: 1,
          value: change,
          action: 'plan_semantic_change_recorded',
          expectedRevision: null,
        });
      }
      return writeControlPlaneRecordWithinTransaction(database, {
        namespace: 'plan_contract',
        scope,
        key: planId,
        schemaVersion: 1,
        value: next,
        action: 'plan_semantic_revised',
        expectedRevision: currentRecord.revision,
      }).value;
    });
  });
}

export function isCurrentPlanContract(contract: PlanContract): boolean {
  return !isTerminalPlanContractStatus(contract.status) && !contract.supersededBy?.trim();
}

export function listPlanContracts(
  options: PlanContractStoreOptions & { status?: PlanContractStatus | 'active' | 'all'; limit?: number },
): PlanContract[] {
  const status = options.status ?? 'active';
  const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 50), 100));
  return readPlanContractStore(options)
    .contracts.filter(
      (contract) =>
        status === 'all' || (status === 'active' ? isCurrentPlanContract(contract) : contract.status === status),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, limit);
}

export function summarizePlanContract(plan: PlanContract): PlanContractSummary {
  return {
    planId: plan.planId,
    revision: currentPlanRevision(plan),
    repoId: plan.repoId,
    requirementId: plan.requirementId,
    scopeKey: plan.scopeKey,
    sourceRevision: plan.sourceRevision,
    goal: plan.goal.slice(0, 240),
    status: plan.status,
    stepCount: plan.steps.length,
    completedSteps: plan.steps.filter((step) => step.status === 'completed').length,
    updatedAt: plan.updatedAt,
  };
}
