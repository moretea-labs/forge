import { randomUUID } from 'node:crypto';
import { recordUserRequest } from '../../../packages/kernel/identity/api/index';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  evaluateEnvelopeAdmission,
  resolveEffectiveDelegationEnvelope,
  type ResolvedDelegationEnvelope,
} from './delegation-envelope';
import { sampleHostResourceSnapshot } from './host-pressure';
import {
  getPlaybook,
  listPlaybooks,
  resolveBotForPlaybook,
  type BotPlaybook,
  type BotPlaybookWorkMode,
} from './playbooks';
import { DEFAULT_CONDUCTOR_FRESHNESS_MS, sharedConductorHistoryPath } from '../shared/delegation-guard';
import { recordBotOutcomeTelemetry } from './evolution';
import {
  aggregateUnitOutcomes,
  CONDUCTOR_SCHEMA_VERSION,
  isUnitTerminal,
  selectActiveConductorDispatchUnit,
  type BotConductorAdmittedUnit,
  type BotConductorDecisionRecord,
  type BotConductorDeferredItem,
  type BotConductorEscalation,
  type BotConductorOutcome,
  type BotConductorOutcomeMetrics,
  type BotConductorRejectedUnit,
  type BotConductorWorkUnitInput,
  type ConductorOutcomeVerdict,
  type ConductorUnitStatus,
} from './conductor-units';
import { getBotRepoPolicy, listBotProfiles, listBotSessionRuns } from './store';
import { recordSuccessfulWorkflowMemory } from './workflow-memory';
import type { BotDispatchLane, HostResourceSnapshot } from './types';

export {
  CONDUCTOR_SCHEMA_VERSION,
  type BotConductorAdmittedUnit,
  type BotConductorDecisionRecord,
  type BotConductorDeferredItem,
  type BotConductorEscalation,
  type BotConductorOutcome,
  type BotConductorOutcomeMetrics,
  type BotConductorRejectedUnit,
  type BotConductorWorkUnitInput,
  type ConductorOutcomeVerdict,
  type ConductorUnitStatus,
};

const MAX_DECISION_HISTORY = 50;
const DEFAULT_DECISION_FRESHNESS_MS = DEFAULT_CONDUCTOR_FRESHNESS_MS;

interface ConductorStoreFile {
  schemaVersion: 1;
  repoId: string;
  updatedAt: string;
  decisions: BotConductorDecisionRecord[];
}

export function conductorHistoryPath(controllerHome: string, repoId: string): string {
  return sharedConductorHistoryPath(controllerHome, repoId);
}

function readConductorStore(controllerHome: string, repoId: string): ConductorStoreFile {
  const filePath = conductorHistoryPath(controllerHome, repoId);
  if (!existsSync(filePath)) {
    return { schemaVersion: 1, repoId, updatedAt: new Date(0).toISOString(), decisions: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ConductorStoreFile>;
    if (parsed?.schemaVersion !== CONDUCTOR_SCHEMA_VERSION || !Array.isArray(parsed.decisions)) {
      return { schemaVersion: 1, repoId, updatedAt: new Date(0).toISOString(), decisions: [] };
    }
    return {
      schemaVersion: 1,
      repoId,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
      decisions: parsed.decisions,
    };
  } catch {
    return { schemaVersion: 1, repoId, updatedAt: new Date(0).toISOString(), decisions: [] };
  }
}

function writeConductorStore(controllerHome: string, repoId: string, store: ConductorStoreFile): void {
  const filePath = conductorHistoryPath(controllerHome, repoId);
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function mapWorkModeToDispatchLane(workMode: BotPlaybookWorkMode): BotDispatchLane {
  switch (workMode) {
    case 'triage':
      return 'triage';
    case 'discover':
    case 'design':
      return 'discover';
    case 'verify':
      return 'verify';
    case 'release':
      return 'release';
    case 'grow_learn':
    case 'grow_act':
      return 'growth';
    default:
      return 'implement';
  }
}

function extractPathClaims(claims: string[]): string[] {
  const paths: string[] = [];
  for (const raw of claims) {
    const clean = raw.trim();
    if (!clean) continue;
    const stripped = clean.startsWith('path:') ? clean.slice(5).trim() : clean;
    if (!stripped.includes(':')) {
      paths.push(stripped.replace(/\/+\*\*?$/, '').replace(/\/+$/, ''));
    }
  }
  return paths.filter(Boolean);
}

function pathClaimsOverlap(aPaths: string[], bPaths: string[]): boolean {
  if (aPaths.length === 0 || bPaths.length === 0) return false;
  for (const a of aPaths) {
    for (const b of bPaths) {
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
    }
  }
  return false;
}

function normalizeClaims(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, 240);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 16) break;
  }
  return out;
}

function buildExecutionBrief(input: {
  repoId: string;
  unitId: string;
  playbook: BotPlaybook;
  botId: string;
  requirementId: string | null;
  rationale: string;
  claims: string[];
  expectedEvidence: string[];
  envelope: ResolvedDelegationEnvelope;
  parallelPeers: number;
}): string {
  const header = [
    `Conductor Decision [${input.repoId}]`,
    `Unit:${input.unitId}`,
    `Playbook:${input.playbook.id} (${input.playbook.title})`,
    `Bot:${input.botId}`,
    ...(input.requirementId ? [`Req:${input.requirementId}`] : []),
    `EffectCeiling:${input.envelope.effectiveMaxEffectClass}`,
  ].join(' | ');
  const parts = [
    `${header}.`,
    `Rationale: ${input.rationale}`,
    ...(input.claims.length > 0 ? [`ScopedClaims: ${input.claims.join(', ')}.`] : []),
    ...(input.parallelPeers > 0
      ? [`Parallelism: ${input.parallelPeers} peer unit(s) admitted concurrently; keep edits within claims.`]
      : []),
    `Guidance: ${input.playbook.guidance}`,
    ...(input.expectedEvidence.length > 0 ? [`ExpectedEvidence: ${input.expectedEvidence.join(', ')}.`] : []),
    `When finished, record observed evidence and call bot.control(action="conductor_outcome", unit_id="${input.unitId}") with the real outcome verdict.`,
  ];
  return parts.join(' ');
}

export interface AdmitConductorDecisionInput {
  repoId: string;
  repoRoot?: string;
  decidedBy?: string;
  summary: string;
  reviewOutcome?: string;
  units: BotConductorWorkUnitInput[];
  deferred?: BotConductorDeferredItem[];
  hostPressure?: Partial<HostResourceSnapshot>;
  now?: Date;
}

export function admitConductorDecision(
  controllerHome: string,
  input: AdmitConductorDecisionInput,
): {
  decision: BotConductorDecisionRecord;
  envelope: ResolvedDelegationEnvelope;
  hostPressure: HostResourceSnapshot;
} {
  const repoId = input.repoId.trim();
  if (!repoId) throw new Error('BOT_CONDUCTOR_REPO_ID_REQUIRED');
  const summary = input.summary.trim().slice(0, 1000);
  if (!summary) throw new Error('BOT_CONDUCTOR_SUMMARY_REQUIRED');
  if (!Array.isArray(input.units) || input.units.length === 0) {
    throw new Error('BOT_CONDUCTOR_UNITS_REQUIRED');
  }
  if (input.units.length > 8) {
    throw new Error('BOT_CONDUCTOR_UNITS_LIMIT_EXCEEDED');
  }

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const policy = getBotRepoPolicy(controllerHome, repoId);
  const envelope = resolveEffectiveDelegationEnvelope(policy, now);
  const hostPressure = sampleHostResourceSnapshot(input.hostPressure);
  const profiles = listBotProfiles(controllerHome, { includeArchived: false });
  const activeRuns = listBotSessionRuns(controllerHome, { repoId, status: 'active', limit: 50 });
  const catalog = listPlaybooks(controllerHome, input.repoRoot);
  const playbookMap = new Map(catalog.map((pb) => [pb.id, pb]));

  const admittedUnits: BotConductorAdmittedUnit[] = [];
  const rejectedUnits: BotConductorRejectedUnit[] = [];
  const escalations: BotConductorEscalation[] = [];

  const claimedWriteReqs = new Set<string>();
  const claimedWritePaths: string[][] = [];

  const normalizedInputs: BotConductorWorkUnitInput[] = [];
  for (let i = 0; i < input.units.length; i += 1) {
    const raw = input.units[i]!;
    const unitId = raw.unitId?.trim() || `unit-${i + 1}`;
    const playbookId = raw.playbookId?.trim().toLowerCase() || '';
    const rationale = raw.rationale?.trim().slice(0, 600) || '';
    const requirementId = raw.requirementId?.trim() || null;
    const claims = normalizeClaims(raw.claims);
    const expectedEvidence = normalizeClaims(raw.expectedEvidence);
    const priority =
      raw.priority === 'urgent' || raw.priority === 'high' || raw.priority === 'low' ? raw.priority : 'normal';

    normalizedInputs.push({
      unitId,
      playbookId,
      ...(raw.botId?.trim() ? { botId: raw.botId.trim() } : {}),
      requirementId,
      rationale: rationale || summary,
      ...(claims.length > 0 ? { claims } : {}),
      ...(expectedEvidence.length > 0 ? { expectedEvidence } : {}),
      priority,
    });

    const playbook = playbookMap.get(playbookId) ?? getPlaybook(controllerHome, playbookId, input.repoRoot);
    if (!playbook) {
      rejectedUnits.push({
        unitId,
        playbookId,
        requirementId,
        code: 'PLAYBOOK_NOT_FOUND',
        reason: `Unknown playbook "${playbookId}". Available: ${catalog.map((p) => p.id).join(', ')}.`,
        requiresUserApproval: false,
      });
      continue;
    }

    const plannedParallelCount = admittedUnits.length + 1;
    const envCheck = evaluateEnvelopeAdmission(envelope, playbook, { plannedParallelCount });
    if (!envCheck.allowed) {
      const code = envCheck.code ?? 'ENVELOPE_DENIED';
      const reason = envCheck.reason ?? 'Blocked by Delegation Envelope.';
      rejectedUnits.push({
        unitId,
        playbookId: playbook.id,
        requirementId,
        code,
        reason,
        requiresUserApproval: envCheck.requiresUserApproval,
        ...(envCheck.escalationScope ? { escalationScope: envCheck.escalationScope } : {}),
      });
      if (envCheck.requiresUserApproval) {
        escalations.push({
          unitId,
          playbookId: playbook.id,
          code,
          reason,
          escalationScope: envCheck.escalationScope ?? `playbook:${playbook.id}`,
          requiresUserApproval: true,
        });
      }
      continue;
    }

    if (playbook.resourceProfile === 'heavy_local' && hostPressure.heavyLocalBusy) {
      rejectedUnits.push({
        unitId,
        playbookId: playbook.id,
        requirementId,
        code: 'HOST_HEAVY_LOCAL_BUSY',
        reason: `Heavy local execution deferred due to host pressure (${hostPressure.reason ?? 'heavy_local_busy'}).`,
        requiresUserApproval: false,
      });
      continue;
    }

    if (playbook.effectClass === 'workspace_write' && hostPressure.writePressureHigh) {
      rejectedUnits.push({
        unitId,
        playbookId: playbook.id,
        requirementId,
        code: 'HOST_WRITE_PRESSURE_HIGH',
        reason: `Workspace mutation deferred due to high host write pressure (${hostPressure.reason ?? 'write_pressure'}).`,
        requiresUserApproval: false,
      });
      continue;
    }

    const isMutating = playbook.effectClass !== 'readonly';
    const unitPaths = extractPathClaims(claims);
    if (isMutating) {
      if (requirementId && claimedWriteReqs.has(requirementId)) {
        rejectedUnits.push({
          unitId,
          playbookId: playbook.id,
          requirementId,
          code: 'CONCURRENT_REQUIREMENT_CONFLICT',
          reason: `Requirement "${requirementId}" is already claimed by another admitted mutating unit in this decision.`,
          requiresUserApproval: false,
        });
        continue;
      }
      if (unitPaths.length > 0 && claimedWritePaths.some((existing) => pathClaimsOverlap(existing, unitPaths))) {
        rejectedUnits.push({
          unitId,
          playbookId: playbook.id,
          requirementId,
          code: 'CONCURRENT_PATH_CLAIM_CONFLICT',
          reason: `Path claim (${unitPaths.join(', ')}) overlaps with another admitted mutating unit.`,
          requiresUserApproval: false,
        });
        continue;
      }
      const conflictingRun = requirementId
        ? activeRuns.find(
            (run) =>
              run.activeRequirementId === requirementId && (!raw.botId?.trim() || run.botId !== raw.botId.trim()),
          )
        : undefined;
      if (conflictingRun && unitPaths.length > 0) {
        const activePaths = extractPathClaims(conflictingRun.allowedPaths ?? []);
        if (activePaths.length > 0 && pathClaimsOverlap(activePaths, unitPaths)) {
          rejectedUnits.push({
            unitId,
            playbookId: playbook.id,
            requirementId,
            code: 'ACTIVE_RUN_PATH_CONFLICT',
            reason: `Active run ${conflictingRun.runId} (${conflictingRun.botId}) already holds overlapping path claims on ${requirementId}.`,
            requiresUserApproval: false,
          });
          continue;
        }
      }
      if (requirementId) claimedWriteReqs.add(requirementId);
      if (unitPaths.length > 0) claimedWritePaths.push(unitPaths);
    }

    const resolvedProfile =
      (raw.botId?.trim()
        ? profiles.find((p) => p.botId === raw.botId?.trim() && p.lifecycle !== 'archived')
        : undefined) ??
      resolveBotForPlaybook(profiles, playbook, {
        repoId,
        defaultBotId: policy?.defaultBotId,
        allowLegacyFallback: true,
      });
    const botId = resolvedProfile?.botId ?? raw.botId?.trim() ?? policy?.defaultBotId ?? `playbook:${playbook.id}`;
    const mergedEvidence = expectedEvidence.length > 0 ? expectedEvidence : playbook.exitEvidence;

    admittedUnits.push({
      unitId,
      playbookId: playbook.id,
      workMode: playbook.workMode,
      effectClass: playbook.effectClass,
      resourceProfile: playbook.resourceProfile,
      lane: mapWorkModeToDispatchLane(playbook.workMode),
      botId,
      requirementId,
      rationale: rationale || summary,
      claims,
      expectedEvidence: mergedEvidence,
      priority,
      executionPrompt: '',
    });
  }

  // Finalize execution prompts now that we know total admitted peer count.
  const totalAdmitted = admittedUnits.length;
  for (const unit of admittedUnits) {
    const playbook = playbookMap.get(unit.playbookId) ?? getPlaybook(controllerHome, unit.playbookId, input.repoRoot)!;
    unit.status = 'pending';
    unit.executionPrompt = buildExecutionBrief({
      repoId,
      unitId: unit.unitId,
      playbook,
      botId: unit.botId,
      requirementId: unit.requirementId,
      rationale: unit.rationale,
      claims: unit.claims,
      expectedEvidence: unit.expectedEvidence,
      envelope,
      parallelPeers: Math.max(0, totalAdmitted - 1),
    });
  }

  const normalizedDeferred: BotConductorDeferredItem[] | undefined =
    Array.isArray(input.deferred) && input.deferred.length > 0
      ? input.deferred
          .filter((d) => d && typeof d.reason === 'string' && d.reason.trim())
          .slice(0, 16)
          .map((d) => ({
            ...(d.playbookId?.trim() ? { playbookId: d.playbookId.trim().toLowerCase() } : {}),
            ...(d.requirementId?.trim() ? { requirementId: d.requirementId.trim() } : {}),
            reason: d.reason.trim().slice(0, 300),
            ...(d.until?.trim() ? { until: d.until.trim().slice(0, 120) } : {}),
          }))
      : undefined;

  const decision: BotConductorDecisionRecord = {
    schemaVersion: CONDUCTOR_SCHEMA_VERSION,
    decisionId: `cond_${now.getTime().toString(36)}_${randomUUID().slice(0, 8)}`,
    repoId,
    decidedAt: nowIso,
    decidedBy: input.decidedBy?.trim() || 'model',
    orchestrationMode: policy?.stage ? 'configured_stage' : 'model_owned_auto',
    summary,
    ...(input.reviewOutcome?.trim() ? { reviewOutcome: input.reviewOutcome.trim().slice(0, 600) } : {}),
    units: normalizedInputs,
    ...(normalizedDeferred && normalizedDeferred.length > 0 ? { deferred: normalizedDeferred } : {}),
    admittedUnits,
    rejectedUnits,
    escalations,
  };

  const store = readConductorStore(controllerHome, repoId);
  store.decisions.push(decision);
  if (store.decisions.length > MAX_DECISION_HISTORY) {
    store.decisions = store.decisions.slice(-MAX_DECISION_HISTORY);
  }
  store.updatedAt = nowIso;
  writeConductorStore(controllerHome, repoId, store);

  for (const escalation of escalations) {
    if (!escalation.requiresUserApproval) continue;
    try {
      const rootCauseKey = [
        'conductor:escalation',
        repoId,
        escalation.playbookId,
        escalation.code,
        escalation.escalationScope,
      ].join(':');
      recordUserRequest(controllerHome, {
        requestId: `cond_esc_${decision.decisionId}_${escalation.unitId}`,
        kind: 'user_decision_request',
        rootCauseKey,
        title: `Escalation approval required: ${escalation.playbookId}`,
        summary: escalation.reason,
        actionRequired: 'product_decision',
        targetScope: {
          scopeKind: 'repository',
          scopeId: repoId,
          repoId,
        },
        presentation: {
          severity: 'needs_review',
          creationReason: escalation.reason,
          currentState: {
            source: 'conductor',
            decisionId: decision.decisionId,
            unitId: escalation.unitId,
            playbookId: escalation.playbookId,
            code: escalation.code,
            escalationScope: escalation.escalationScope,
          },
        },
      });
    } catch {
      // Escalation inbox bridging is best-effort and must not abort decision persistence.
    }
  }

  return { decision, envelope, hostPressure };
}

const VALID_VERDICTS = new Set<ConductorOutcomeVerdict>([
  'delivered',
  'progressed',
  'no_effect',
  'regressed',
  'blocked',
]);

export interface ConductorFeedbackSync {
  botTelemetryUpdated: string[];
  workflowMemoriesRecorded: string[];
}

export function claimConductorUnit(
  controllerHome: string,
  repoId: string,
  decisionId: string,
  unitId: string,
  claimedBy: string,
  now: Date = new Date(),
): BotConductorAdmittedUnit {
  const cleanRepo = repoId.trim();
  const cleanDecisionId = decisionId.trim();
  const cleanUnitId = unitId.trim();
  const cleanClaimer = claimedBy.trim() || 'worker';
  if (!cleanRepo) throw new Error('BOT_CONDUCTOR_REPO_ID_REQUIRED');
  if (!cleanDecisionId) throw new Error('BOT_CONDUCTOR_DECISION_ID_REQUIRED');
  if (!cleanUnitId) throw new Error('BOT_CONDUCTOR_UNIT_ID_REQUIRED');
  const store = readConductorStore(controllerHome, cleanRepo);
  const idx = store.decisions.findIndex((d) => d.decisionId === cleanDecisionId);
  if (idx < 0) throw new Error(`BOT_CONDUCTOR_DECISION_NOT_FOUND: ${cleanDecisionId}`);
  const decision = store.decisions[idx]!;
  const unitIdx = decision.admittedUnits.findIndex((u) => u.unitId === cleanUnitId);
  if (unitIdx < 0) throw new Error(`BOT_CONDUCTOR_UNIT_NOT_FOUND: ${cleanUnitId}`);
  const unit = decision.admittedUnits[unitIdx]!;
  if (isUnitTerminal(unit)) throw new Error(`BOT_CONDUCTOR_UNIT_ALREADY_TERMINAL: ${cleanUnitId}`);
  const nowIso = now.toISOString();
  const claimedUnit: BotConductorAdmittedUnit = {
    ...unit,
    status: 'claimed',
    claimedBy: cleanClaimer,
    claimedAt: nowIso,
  };
  const nextUnits = [...decision.admittedUnits];
  nextUnits[unitIdx] = claimedUnit;
  store.decisions[idx] = { ...decision, admittedUnits: nextUnits };
  store.updatedAt = nowIso;
  writeConductorStore(controllerHome, cleanRepo, store);
  return claimedUnit;
}

export function releaseConductorUnit(
  controllerHome: string,
  repoId: string,
  decisionId: string,
  unitId: string,
  now: Date = new Date(),
): BotConductorAdmittedUnit | null {
  const cleanRepo = repoId.trim();
  const cleanDecisionId = decisionId.trim();
  const cleanUnitId = unitId.trim();
  if (!cleanRepo || !cleanDecisionId || !cleanUnitId) return null;
  const store = readConductorStore(controllerHome, cleanRepo);
  const idx = store.decisions.findIndex((d) => d.decisionId === cleanDecisionId);
  if (idx < 0) return null;
  const decision = store.decisions[idx]!;
  const unitIdx = decision.admittedUnits.findIndex((u) => u.unitId === cleanUnitId);
  if (unitIdx < 0) return null;
  const unit = decision.admittedUnits[unitIdx]!;
  if (isUnitTerminal(unit) || unit.status !== 'claimed') return unit;
  const { claimedBy: _by, claimedAt: _at, ...rest } = unit;
  const releasedUnit: BotConductorAdmittedUnit = { ...rest, status: 'pending' };
  const nextUnits = [...decision.admittedUnits];
  nextUnits[unitIdx] = releasedUnit;
  const nowIso = now.toISOString();
  store.decisions[idx] = { ...decision, admittedUnits: nextUnits };
  store.updatedAt = nowIso;
  writeConductorStore(controllerHome, cleanRepo, store);
  return releasedUnit;
}

export function recordConductorOutcome(
  controllerHome: string,
  input: {
    repoId: string;
    decisionId: string;
    unitId?: string;
    verdict: ConductorOutcomeVerdict;
    summary: string;
    evidenceRefs?: string[];
    userVisibleValue?: boolean;
    now?: Date;
    onFeedback?: (event: {
      repoId: string;
      decision: BotConductorDecisionRecord;
      feedbackSync: ConductorFeedbackSync;
    }) => void;
  },
): {
  decision: BotConductorDecisionRecord;
  metrics: BotConductorOutcomeMetrics;
  feedbackSync: ConductorFeedbackSync;
} {
  const repoId = input.repoId.trim();
  const decisionId = input.decisionId.trim();
  const targetUnitId = input.unitId?.trim() || undefined;
  if (!repoId) throw new Error('BOT_CONDUCTOR_REPO_ID_REQUIRED');
  if (!decisionId) throw new Error('BOT_CONDUCTOR_DECISION_ID_REQUIRED');
  if (!VALID_VERDICTS.has(input.verdict)) {
    throw new Error(`BOT_CONDUCTOR_VERDICT_INVALID: ${String(input.verdict)}`);
  }
  const summary = input.summary.trim().slice(0, 1000);
  if (!summary) throw new Error('BOT_CONDUCTOR_OUTCOME_SUMMARY_REQUIRED');

  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const store = readConductorStore(controllerHome, repoId);
  const idx = store.decisions.findIndex((d) => d.decisionId === decisionId);
  if (idx < 0) throw new Error(`BOT_CONDUCTOR_DECISION_NOT_FOUND: ${decisionId}`);

  const evidenceRefs = normalizeClaims(input.evidenceRefs);
  const unitOutcome: BotConductorOutcome = {
    recordedAt: nowIso,
    verdict: input.verdict,
    summary,
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(typeof input.userVisibleValue === 'boolean' ? { userVisibleValue: input.userVisibleValue } : {}),
  };
  const terminalStatus: ConductorUnitStatus =
    input.verdict === 'blocked' || input.verdict === 'regressed' ? 'failed' : 'completed';

  const currentDecision = store.decisions[idx]!;
  let updated: BotConductorDecisionRecord;
  let affectedUnits: BotConductorAdmittedUnit[];

  if (targetUnitId) {
    const unitIdx = currentDecision.admittedUnits.findIndex((u) => u.unitId === targetUnitId);
    if (unitIdx < 0) throw new Error(`BOT_CONDUCTOR_UNIT_NOT_FOUND: ${targetUnitId}`);
    const nextUnits = [...currentDecision.admittedUnits];
    const updatedUnit: BotConductorAdmittedUnit = {
      ...nextUnits[unitIdx]!,
      status: terminalStatus,
      outcome: unitOutcome,
    };
    nextUnits[unitIdx] = updatedUnit;
    const allTerminal = nextUnits.length > 0 && nextUnits.every((u) => isUnitTerminal(u));
    updated = {
      ...currentDecision,
      admittedUnits: nextUnits,
      ...(allTerminal ? { outcome: aggregateUnitOutcomes(nextUnits, nowIso) } : {}),
    };
    affectedUnits = [updatedUnit];
  } else {
    const nextUnits = currentDecision.admittedUnits.map((u) =>
      isUnitTerminal(u) ? u : { ...u, status: terminalStatus, outcome: unitOutcome },
    );
    updated = {
      ...currentDecision,
      admittedUnits: nextUnits,
      outcome: unitOutcome,
    };
    affectedUnits = nextUnits;
  }

  store.decisions[idx] = updated;
  store.updatedAt = nowIso;
  writeConductorStore(controllerHome, repoId, store);

  const feedbackSync: ConductorFeedbackSync = {
    botTelemetryUpdated: [],
    workflowMemoriesRecorded: [],
  };
  const telemetryOutcome =
    input.verdict === 'delivered' || input.verdict === 'progressed'
      ? 'clean'
      : input.verdict === 'no_effect' || input.verdict === 'regressed'
        ? 'failed'
        : undefined;
  const seenBots = new Set<string>();
  const profilesById = new Map(listBotProfiles(controllerHome).map((profile) => [profile.botId, profile]));

  if (telemetryOutcome) {
    for (const unit of affectedUnits) {
      if (seenBots.has(unit.botId)) continue;
      seenBots.add(unit.botId);
      if (!profilesById.has(unit.botId)) continue;
      try {
        recordBotOutcomeTelemetry(controllerHome, { botId: unit.botId, outcome: telemetryOutcome, now });
        feedbackSync.botTelemetryUpdated.push(unit.botId);
      } catch {
        // Best-effort telemetry sync must not fail outcome recording.
      }
    }
  }

  if (input.verdict === 'delivered' && input.userVisibleValue === true) {
    for (const unit of affectedUnits) {
      const profile = profilesById.get(unit.botId);
      if (!profile) continue;
      try {
        const recentRuns = listBotSessionRuns(controllerHome, { botId: unit.botId, repoId, limit: 10 });
        const matchedRun =
          (unit.requirementId ? recentRuns.find((run) => run.activeRequirementId === unit.requirementId) : undefined) ??
          recentRuns[0];
        if (!matchedRun) continue;
        const recorded = recordSuccessfulWorkflowMemory(controllerHome, {
          bot: { botId: profile.botId, workflowId: profile.workflowId },
          run: matchedRun,
          focusScopes: [unit.playbookId],
          summary,
          now,
        });
        feedbackSync.workflowMemoriesRecorded.push(recorded.memoryId);
      } catch {
        // Best-effort workflow memory recording must not fail outcome recording.
      }
    }
  }

  input.onFeedback?.({ repoId, decision: updated, feedbackSync });

  return {
    decision: updated,
    metrics: computeConductorOutcomeMetrics(store.decisions),
    feedbackSync,
  };
}

export function listConductorDecisions(
  controllerHome: string,
  repoId: string,
  limit = 10,
): BotConductorDecisionRecord[] {
  const cleanRepo = repoId.trim();
  if (!cleanRepo) return [];
  const store = readConductorStore(controllerHome, cleanRepo);
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), MAX_DECISION_HISTORY);
  return store.decisions.slice(-safeLimit).reverse();
}

export function computeConductorOutcomeMetrics(decisions: BotConductorDecisionRecord[]): BotConductorOutcomeMetrics {
  let evaluatedCount = 0;
  let deliveredCount = 0;
  let progressedCount = 0;
  let noEffectCount = 0;
  let regressedCount = 0;
  let blockedCount = 0;
  let userVisibleValueCount = 0;
  let escalationCount = 0;

  for (const d of decisions) {
    escalationCount += d.escalations.length;
    if (!d.outcome) continue;
    evaluatedCount += 1;
    if (d.outcome.verdict === 'delivered') deliveredCount += 1;
    else if (d.outcome.verdict === 'progressed') progressedCount += 1;
    else if (d.outcome.verdict === 'no_effect') noEffectCount += 1;
    else if (d.outcome.verdict === 'regressed') regressedCount += 1;
    else if (d.outcome.verdict === 'blocked') blockedCount += 1;
    if (d.outcome.userVisibleValue === true) userVisibleValueCount += 1;
  }

  let consecutiveNoEffect = 0;
  for (let i = decisions.length - 1; i >= 0; i -= 1) {
    const outcome = decisions[i]?.outcome;
    if (!outcome) continue;
    if (outcome.verdict === 'no_effect' || outcome.verdict === 'regressed') {
      consecutiveNoEffect += 1;
    } else {
      break;
    }
  }

  return {
    totalDecisions: decisions.length,
    evaluatedCount,
    deliveredCount,
    progressedCount,
    noEffectCount,
    regressedCount,
    blockedCount,
    userVisibleValueCount,
    consecutiveNoEffect,
    escalationCount,
  };
}

/**
 * Finds the freshest active (un-evaluated) Conductor decision for a repository,
 * returning an admitted unit that fits current host pressure and peer lanes.
 */
export function findActiveConductorDispatchUnit(
  controllerHome: string,
  repoId: string,
  options: {
    peerLanes?: BotDispatchLane[];
    activeUnitIds?: string[];
    claimTtlMs?: number;
    hostPressure?: HostResourceSnapshot;
    now?: Date;
    freshnessMs?: number;
  } = {},
): { decision: BotConductorDecisionRecord; unit: BotConductorAdmittedUnit } | null {
  return selectActiveConductorDispatchUnit(listConductorDecisions(controllerHome, repoId, 5), {
    ...options,
    freshnessMs: options.freshnessMs ?? DEFAULT_DECISION_FRESHNESS_MS,
  });
}
