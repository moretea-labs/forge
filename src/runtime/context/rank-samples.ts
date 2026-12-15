import { createHash } from 'node:crypto';
import { activateMemory, memoryAddressKey, type CognitiveReadPort } from '../../../packages/kernel/cognition/api/index';
import type { ScopeRef } from '../../../packages/kernel/identity/api/index';
import { readPluginActionReceipt } from '../plugins/action-receipt-store';
import type { Requirement } from '../control-plane/persistence/requirement-store';

import type { RankSnapshot } from '../control-plane/persistence/cognitive-usage';

import { checkIdentity, verifiedLearningCheck } from '../control-plane/persistence/learning-check';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// A verified successful effect must be referenced by both the accepted outcome and this exact memory.
// Mere inclusion in a Requirement, a read receipt or model-authored "used" is insufficient.
export function captureRankContext(
  home: string,
  repo: string,
  scope: ScopeRef,
  requirement: Requirement,
  query: string,
  port: CognitiveReadPort,
  addresses: readonly string[],
  now: string,
  owner?: { checkoutId: string; principal: string },
) {
  const result = new Map<string, RankSnapshot>();
  if (
    scope.kind !== 'project' ||
    (requirement.repoId ? requirement.repoId !== repo : requirement.projectId !== scope.id)
  )
    return result;
  const accepted = new Set(requirement.acceptedEvidenceRefs?.slice(0, 100));
  if (!accepted.size) return result;
  const checks = new Set([...accepted].map(checkIdentity).filter(Boolean));
  const pack = activateMemory(port, [scope], query, {
    now,
    maxItems: 32,
    maxCandidates: 64,
    maxGraphDepth: 1,
    minCueScore: 0.12,
  });
  for (const { memory, score, reasons } of pack.items) {
    const key = memoryAddressKey(memory);
    if (
      !addresses.includes(key) ||
      !memory.provenance.sourceId ||
      reasons.some((r) => r.signal === 'conflict' && r.score > 0)
    )
      continue;
    const ref = memory.provenance.evidenceRefs
      .filter((r) => accepted.has(r) || checks.has(checkIdentity(r)))
      .slice(0, 4)
      .find((id) => {
        if (/^(?:forge:)?process:/.test(id)) {
          return owner && verifiedLearningCheck(home, repo, owner.checkoutId, owner.principal, id, now);
        }
        const receipt = readPluginActionReceipt(home, repo, id);
        return (
          receipt?.repoId === repo &&
          receipt.receiptId === id &&
          receipt.status === 'succeeded' &&
          !receipt.observationOnly &&
          !receipt.effectOutcome &&
          !receipt.error &&
          Date.parse(receipt.createdAt) <= Date.parse(now)
        );
      });
    result.set(key, {
      revision: memory.revision,
      baseline: score,
      source: hash(memory.provenance.sourceId),
      query: hash(query.trim().normalize('NFKC').toLowerCase()),
      ...(ref ? { evidence: hash(checkIdentity(ref) ?? ref) } : {}),
    });
  }
  return result;
}
