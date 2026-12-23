import {
  currentRequirementSemanticRevision,
  readRequirement,
  reviseRequirementSemantic,
} from '../../../src/runtime/control-plane/persistence/requirement-store';

import { observed, releaseAllows, releaseScope } from '../../../src/runtime/bots/release';
export interface BotRequirementClosureReceipt {
  requirementId: string;
  status: 'closed' | 'already_closed' | 'not_found' | 'failed';
  state?: string;
  revision?: number;
  reason?: string;
}

/**
 * Single closure authority: delegates bot session_checkpoint closed_requirement_ids
 * directly to the canonical requirement-store (reviseRequirementSemantic -> done)
 * so bot turns and requirement authority can never drift out of sync.
 */
export function syncBotClosedRequirementsToAuthority(
  controllerHome: string,
  input: {
    repoId?: string;
    requirementIds?: string[];
    botId: string;
    runId: string;
    summary: string;
    evidenceRefs?: string[];
    recordedAt?: string;
  },
): BotRequirementClosureReceipt[] {
  const uniqueIds = Array.from(new Set((input.requirementIds ?? []).map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];

  const receipts: BotRequirementClosureReceipt[] = [];
  const mergedEvidence = Array.from(new Set((input.evidenceRefs ?? []).map((e) => e.trim()).filter(Boolean))).slice(
    0,
    12,
  );

  for (const requirementId of uniqueIds) {
    try {
      const existing = readRequirement({ controllerHome }, requirementId);
      if (!existing) {
        receipts.push({ requirementId, status: 'not_found' });
        continue;
      }
      if (existing.value.state === 'done' || existing.value.state === 'cancelled') {
        receipts.push({
          requirementId,
          status: 'already_closed',
          state: existing.value.state,
          revision: existing.value.revision,
        });
        continue;
      }
      const repo = existing.value.repoId ?? input.repoId;
      if (existing.value.repoId && existing.value.repoId !== input.repoId) throw new Error('BOT_CLOSURE_REPO_MISMATCH');
      if (releaseScope(controllerHome, repo)?.targets.includes(requirementId))
        throw new Error('BOT_RELEASE_REQUIRES_CANONICAL_ACCEPTANCE');
      if (!releaseAllows(controllerHome, repo, requirementId)) throw new Error('BOT_RELEASE_OUT_OF_SCOPE');
      const when = input.recordedAt ? ` 于 ${input.recordedAt}` : '';
      const progressSummary =
        `[由 Bot ${input.botId} (${input.runId})${when} 通过统一关单权威关闭] ${input.summary.trim()}`.slice(0, 1200);
      const existingAccepted = existing.value.acceptedEvidenceRefs ?? [];
      const combinedEvidence = Array.from(new Set([...existingAccepted, ...mergedEvidence]));
      const acceptedEvidenceRefs = combinedEvidence.filter(
        (ref) =>
          (existingAccepted.includes(ref) && !ref.startsWith('bot-checkpoint:')) ||
          (!!repo && observed(controllerHome, repo, ref)),
      );
      if (!acceptedEvidenceRefs.length) throw new Error('BOT_VERIFIED_EVIDENCE_REQUIRED');
      const revised = reviseRequirementSemantic({ controllerHome }, requirementId, {
        expectedRevision: currentRequirementSemanticRevision(existing.value),
        status: 'done',
        progressSummary,
        remainingWork: [],
        acceptedEvidenceRefs,
      });
      receipts.push({
        requirementId,
        status: 'closed',
        state: revised.state,
        revision: revised.revision,
      });
    } catch (err) {
      receipts.push({
        requirementId,
        status: 'failed',
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return receipts;
}
