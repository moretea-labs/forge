import { verifiedLearningCheck } from '../control-plane/persistence/learning-check';
import { createHash } from 'crypto';
import { captureRankContext } from './rank-samples';
import { learnAfterFeedback } from './rank-increment';
import {
  memoryAddressKey,
  parseMemoryAddressKey,
  memoryDraftFromLearningSignal,
  recordCognitiveMemory,
  type CognitiveWriteAuthorityPort,
  type LearningSignal,
  type MemoryUnit,
} from '../../../packages/kernel/cognition/api/index';
import { readForgeInstanceIdentity, type ScopeRef } from '../../../packages/kernel/identity/api/index';
import { FORGE_INSTANCE_SCOPE_KEY } from '../../effects/controller-home';
import type { RepositoryRecord } from '../../core/repository/types';
import {
  cognitionMemoryStore,
  cognitionReadPort,
  recordCognitiveUsageObservation,
  type CognitiveUsageRejectionKind,
} from '../control-plane/persistence/cognition-store';
import { readRequirement } from '../control-plane/persistence/requirement-store';
import { resolveProjectForRepositoryPlacement } from '../control-plane/workspace/workspace-store';
import { findPluginActionReceipt } from '../plugins/store';
import { assertControlPlaneMetadataPayload } from '../control-plane/persistence/metadata-payload-policy';
import {
  associateStoredMemories,
  consolidateAffectedMemories,
  CONTROLLER_LEARNING_SIGNAL_ENVELOPE_MAX_ITEMS,
  type ControllerLearningSignalDraft,
} from './automatic-learning';

export interface DirectControllerLearningResult {
  storedMemoryIds: string[];
  associatedEdgeCount: number;
  consolidatedMemoryIds: string[];
  scopes: ScopeRef[];
}

function sameScope(left: ScopeRef, right: ScopeRef): boolean {
  return left.kind === right.kind && left.id === right.id;
}

export function directLearningScopes(
  controllerHome: string,
  repository: Pick<RepositoryRecord, 'repoId' | 'activeCheckoutId'>,
  requirementId?: string,
): ScopeRef[] {
  const instance = readForgeInstanceIdentity(controllerHome);
  if (!instance) throw new Error('COGNITION_DIRECT_LEARNING_FORGE_INSTANCE_REQUIRED');
  const project = resolveProjectForRepositoryPlacement({
    controllerHome,
    forgeInstanceId: instance.instanceId,
    repositoryId: repository.repoId,
    checkoutId: repository.activeCheckoutId,
  });
  if (!project) throw new Error('COGNITION_DIRECT_LEARNING_PROJECT_PLACEMENT_REQUIRED');
  const normalizedRequirementId = requirementId?.trim();
  if (normalizedRequirementId && !readRequirement({ controllerHome }, normalizedRequirementId)?.value) {
    throw new Error(`COGNITION_DIRECT_LEARNING_REQUIREMENT_NOT_FOUND: ${normalizedRequirementId}`);
  }
  return [
    { schemaVersion: 1, kind: 'project', id: project.projectId },
    ...(normalizedRequirementId
      ? [{ schemaVersion: 1 as const, kind: 'requirement' as const, id: normalizedRequirementId }]
      : []),
    { schemaVersion: 1, kind: 'workspace', id: project.workspaceId },
  ];
}

function semanticSignalId(signal: ControllerLearningSignalDraft, scope: ScopeRef): string {
  const concepts = [...new Set(signal.concepts.map((value) => value.trim()).filter(Boolean))].sort();
  const identity = JSON.stringify({
    scope: `${scope.kind}:${scope.id}`,
    kind: signal.kind,
    valence: signal.valence,
    summary: signal.summary,
    concepts,
    admissionSource: signal.admissionSource,
    portability: signal.portability,
  });
  return createHash('sha256').update(identity).digest('hex').slice(0, 32);
}

function directSourceId(input: {
  principalId?: string;
  sessionId?: string;
  controllerInstanceId?: string;
  controllerType?: string;
}): string {
  const identity = [
    input.principalId?.trim() ?? '',
    input.controllerType?.trim() ?? '',
    input.controllerInstanceId?.trim() ?? '',
    input.sessionId?.trim() ?? '',
  ].join(':');
  return `mcp-learning:${createHash('sha256')
    .update(identity || 'anonymous-controller')
    .digest('hex')
    .slice(0, 24)}`;
}

function directLearningAuthority(input: {
  controllerHome: string;
  repository: Pick<RepositoryRecord, 'repoId' | 'activeCheckoutId'>;
  scopes: readonly ScopeRef[];
  principalId?: string;
  sourceId: string;
}): CognitiveWriteAuthorityPort {
  const scopeAllowed = (scope: ScopeRef) => input.scopes.some((candidate) => sameScope(candidate, scope));
  return {
    assertMemoryWrite(memory: MemoryUnit) {
      if (
        !scopeAllowed(memory.scope) ||
        memory.provenance.sourceKind !== 'controller' ||
        memory.provenance.sourceId !== input.sourceId
      ) {
        throw new Error('COGNITION_DIRECT_LEARNING_AUTHORITY_INVALID');
      }
      if (memory.scope.kind === 'workspace' && !memory.facets.includes('portability.portable')) {
        throw new Error('COGNITION_DIRECT_LEARNING_WORKSPACE_PORTABILITY_REQUIRED');
      }
    },
    assertEdgeWrite() {
      throw new Error('COGNITION_DIRECT_LEARNING_EDGE_NOT_ALLOWED');
    },
    evidenceAvailable(ref, scope) {
      if (!scopeAllowed(scope)) return false;
      if (/^(?:forge:)?process:/.test(ref)) {
        return (
          scope.kind === 'project' &&
          Boolean(
            verifiedLearningCheck(
              input.controllerHome,
              input.repository.repoId,
              input.repository.activeCheckoutId ?? '',
              input.principalId?.trim() ?? '',
              ref,
              new Date().toISOString(),
            ),
          )
        );
      }
      const receipt = findPluginActionReceipt(input.controllerHome, ref);
      if (!receipt) return false;
      if (receipt.repoId === input.repository.repoId) return true;
      const principal = input.principalId?.trim();
      return receipt.scopeKey === FORGE_INSTANCE_SCOPE_KEY && Boolean(principal) && receipt.origin?.actor === principal;
    },
  };
}

/**
 * Persist semantic learning selected by the model without creating a learning lifecycle.
 *
 * The caller supplies meaning. Forge derives Project/Workspace scope from repository
 * placement and accepts an optional exact Requirement identity after validating it in the
 * Requirement store. Historical Work provenance is never accepted as a write authority.
 */
export interface DirectControllerLearningFeedbackDraft {
  memoryAddress: string;
  decision: 'used' | 'rejected';
  reason: string;
  rejectionKind?: CognitiveUsageRejectionKind;
}

export interface DirectControllerLearningFeedbackResult {
  observationIds: string[];
  scopes: ScopeRef[];
}

export function recordDirectControllerLearningFeedback(input: {
  controllerHome: string;
  repository: Pick<RepositoryRecord, 'repoId' | 'activeCheckoutId'>;
  requirementId?: string;
  feedback: readonly DirectControllerLearningFeedbackDraft[];
  principalId?: string;
  sessionId?: string;
  controllerInstanceId?: string;
  now?: string;
}): DirectControllerLearningFeedbackResult {
  if (!input.feedback.length || input.feedback.length > 32) throw new Error('COGNITION_DIRECT_FEEDBACK_ITEMS_INVALID');
  assertControlPlaneMetadataPayload({ feedback: input.feedback }, 'cognition_feedback');
  const principalId = input.principalId?.trim();
  if (!principalId) throw new Error('COGNITION_DIRECT_FEEDBACK_PRINCIPAL_REQUIRED');
  const interactionId = input.sessionId?.trim() || input.controllerInstanceId?.trim();
  if (!interactionId) throw new Error('COGNITION_DIRECT_FEEDBACK_SESSION_REQUIRED');
  const scopes = directLearningScopes(input.controllerHome, input.repository, input.requirementId);
  const allowedScopes = new Set(scopes.map((scope) => `${scope.kind}:${scope.id}`));
  const now = input.now ?? new Date().toISOString();
  const read = cognitionReadPort(input.controllerHome);
  const requirement = input.requirementId?.trim()
    ? readRequirement({ controllerHome: input.controllerHome }, input.requirementId.trim())?.value
    : undefined;
  // A requirement is a coarse context, never proof of item-level usefulness.
  const context = requirement
    ? {
        identity: JSON.stringify([
          input.repository.repoId,
          requirement.requirementId,
          requirement.semanticRevision,
          interactionId,
        ]),
        query: [requirement.title, requirement.outcomeStatement].join('\n'),
        evidenceRefs: requirement.acceptedEvidenceRefs ?? [],
      }
    : undefined;
  const project = scopes.find((s) => s.kind === 'project');
  let snapshots: ReturnType<typeof captureRankContext> | undefined;
  if (context && requirement && project) {
    try {
      snapshots = captureRankContext(
        input.controllerHome,
        input.repository.repoId,
        project,
        requirement,
        context.query,
        read,
        input.feedback.map((f) => f.memoryAddress),
        now,
        { checkoutId: input.repository.activeCheckoutId ?? '', principal: principalId },
      );
    } catch {
      /* optional learning cannot invalidate normal feedback */
    }
  }
  const observations = input.feedback.map((draft, index) => {
    const address = parseMemoryAddressKey(draft.memoryAddress);
    if (!address || !allowedScopes.has(`${address.scope.kind}:${address.scope.id}`)) {
      throw new Error(`COGNITION_DIRECT_FEEDBACK_MEMORY_SCOPE_INVALID: ${index}`);
    }
    if (!read.readByAddresses([address]).length) {
      throw new Error(`COGNITION_DIRECT_FEEDBACK_MEMORY_NOT_FOUND: ${index}`);
    }
    const reason = draft.reason.trim();
    if (!reason || reason.length > 1_000) throw new Error(`COGNITION_DIRECT_FEEDBACK_REASON_INVALID: ${index}`);
    if (draft.decision === 'rejected' && !draft.rejectionKind) {
      throw new Error(`COGNITION_DIRECT_FEEDBACK_REJECTION_KIND_REQUIRED: ${index}`);
    }
    if (draft.decision === 'used' && draft.rejectionKind) {
      throw new Error(`COGNITION_DIRECT_FEEDBACK_REJECTION_KIND_UNEXPECTED: ${index}`);
    }
    const observationId = `usage:${createHash('sha256')
      .update(
        JSON.stringify({
          actor: principalId,
          context: context?.identity,
          revision: snapshots?.get(draft.memoryAddress)?.revision,
          evidence: snapshots?.get(draft.memoryAddress)?.evidence,
          interaction: interactionId,
          address: memoryAddressKey(address),
          decision: draft.decision,
          rejectionKind: draft.rejectionKind ?? '',
          reason,
        }),
      )
      .digest('hex')
      .slice(0, 32)}`;
    return recordCognitiveUsageObservation(
      input.controllerHome,
      {
        observationId,
        address,
        actorId: principalId,
        decision: draft.decision,
        reason,
        ...(draft.rejectionKind ? { rejectionKind: draft.rejectionKind } : {}),
        observedAt: now,
      },
      context && { ...context, snapshot: snapshots?.get(draft.memoryAddress) },
    );
  });
  if (project && snapshots?.size) learnAfterFeedback(input.controllerHome, project, principalId);
  return { observationIds: observations.map((item) => item.observationId), scopes };
}

export function persistDirectControllerLearning(input: {
  controllerHome: string;
  repository: Pick<RepositoryRecord, 'repoId' | 'activeCheckoutId'>;
  requirementId?: string;
  signals: readonly ControllerLearningSignalDraft[];
  principalId?: string;
  sessionId?: string;
  controllerInstanceId?: string;
  controllerType?: string;
  now?: string;
}): DirectControllerLearningResult {
  if (!input.signals.length || input.signals.length > CONTROLLER_LEARNING_SIGNAL_ENVELOPE_MAX_ITEMS) {
    throw new Error('COGNITION_DIRECT_LEARNING_SIGNALS_INVALID');
  }
  // One canonical metadata/secret boundary for all model-authored memory
  // fields, before even the first Project or portable Workspace write.
  assertControlPlaneMetadataPayload({ signals: input.signals }, 'cognition_learning');
  const scopes = directLearningScopes(input.controllerHome, input.repository, input.requirementId);
  const observedAt = input.now ?? new Date().toISOString();
  const sourceId = directSourceId(input);
  const projectScope = scopes.find((scope) => scope.kind === 'project')!;
  const workspaceScope = scopes.find((scope) => scope.kind === 'workspace')!;
  const store = cognitionMemoryStore(input.controllerHome);
  const authority = directLearningAuthority({
    controllerHome: input.controllerHome,
    repository: input.repository,
    scopes,
    principalId: input.principalId,
    sourceId,
  });

  const drafts = input.signals.map((signal) => {
    const scope =
      scopes.find((candidate) => candidate.kind === signal.scopeKind) ??
      (signal.scopeKind === 'project' ? projectScope : signal.scopeKind === 'workspace' ? workspaceScope : undefined);
    if (!scope) {
      throw new Error(`COGNITION_LEARNING_SCOPE_UNREACHABLE: ${signal.scopeKind}`);
    }
    const id = semanticSignalId(signal, scope);
    const learning: LearningSignal = {
      schemaVersion: 1,
      id: `direct:${id}`,
      scope,
      kind: signal.kind,
      valence: signal.valence,
      summary: signal.summary,
      concepts: [...new Set(signal.concepts.map((value) => value.trim()).filter(Boolean))],
      facets: [...new Set(signal.facets.map((value) => value.trim()).filter(Boolean))],
      admissionSource: signal.admissionSource,
      portability: signal.portability,
      salience: signal.salience,
      confidence: signal.confidence,
      utility: signal.utility,
      sourceKind: 'controller',
      sourceId,
      observedAt,
      evidenceRefs: [...new Set(signal.evidenceRefs)],
      counterEvidenceRefs: [...new Set(signal.counterEvidenceRefs)],
      ...(signal.expiresAt ? { expiresAt: signal.expiresAt } : {}),
    };
    return memoryDraftFromLearningSignal(learning);
  });

  // Validate all evidence before any write so a multi-signal call cannot partially commit.
  for (const draft of drafts) {
    authority.assertMemoryWrite({ ...draft, schemaVersion: 1, revision: 1 });
    for (const ref of [...draft.provenance.evidenceRefs, ...draft.counterEvidenceRefs]) {
      if (!authority.evidenceAvailable(ref, draft.scope)) {
        throw new Error(`COGNITION_DIRECT_LEARNING_EVIDENCE_UNAVAILABLE: ${ref}`);
      }
    }
  }

  const stored = store.transaction(() => drafts.map((draft) => recordCognitiveMemory(store, authority, draft)));
  const associatedEdgeCount = associateStoredMemories({
    controllerHome: input.controllerHome,
    memories: stored,
    now: observedAt,
  });
  const consolidatedMemoryIds = scopes.flatMap((scope) =>
    consolidateAffectedMemories(input.controllerHome, scope, stored, observedAt).map(
      (candidate) => candidate.memory.id,
    ),
  );
  return {
    storedMemoryIds: stored.map((memory) => memory.id),
    associatedEdgeCount,
    consolidatedMemoryIds: [...new Set(consolidatedMemoryIds)],
    scopes,
  };
}
