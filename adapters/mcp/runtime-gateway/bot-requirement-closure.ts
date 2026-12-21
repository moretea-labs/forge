import {
  readRequirement,
  reviseRequirementSemantic,
} from '../../../src/runtime/control-plane/persistence/requirement-store';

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
    requirementIds?: string[];
    botId: string;
    runId: string;
    summary: string;
    evidenceRefs?: string[];
    recordedAt?: string;
  },
): BotRequirementClosureReceipt[] {
  const uniqueIds = Array.from(
    new Set((input.requirementIds ?? []).map((id) => id.trim()).filter(Boolean)),
  );
  if (uniqueIds.length === 0) return [];

  const receipts: BotRequirementClosureReceipt[] = [];
  const mergedEvidence = Array.from(
    new Set((input.evidenceRefs ?? []).map((e) => e.trim()).filter(Boolean)),
  ).slice(0, 12);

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
      const when = input.recordedAt ? ` 于 ${input.recordedAt}` : '';
      const progressSummary = `[由 Bot ${input.botId} (${input.runId})${when} 通过统一关单权威关闭] ${input.summary.trim()}`.slice(
        0,
        1200,
      );
      const combinedEvidence = Array.from(
        new Set([...(existing.value.acceptedEvidenceRefs ?? []), ...mergedEvidence]),
      );
      const acceptedEvidenceRefs =
        combinedEvidence.length > 0 ? combinedEvidence : [`bot-checkpoint:${input.botId}:${input.runId}`];
      const revised = reviseRequirementSemantic({ controllerHome }, requirementId, {
        expectedRevision: existing.value.revision,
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
