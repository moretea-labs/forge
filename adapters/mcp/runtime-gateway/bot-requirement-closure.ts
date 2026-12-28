import {
  currentRequirementSemanticRevision,
  readRequirement,
  reviseRequirementSemantic,
} from '../../../src/runtime/control-plane/persistence/requirement-store';

import { observed, releaseAllows, releaseScope } from '../../../src/runtime/bots/release';
export interface BotRequirementClosureReceipt {
  requirementId: string;
  status: 'closed' | 'awaiting_verification' | 'already_closed' | 'not_found' | 'failed';
  state?: string;
  revision?: number;
  reason?: string;
}

/**
 * Single closure authority: delegates bot session_checkpoint closed_requirement_ids
 * directly to the canonical requirement-store (reviseRequirementSemantic -> done)
 * so bot turns and requirement authority can never drift out of sync.
 * When verificationPending is true (decoupled Tier-1 implementation handoff),
 * records verified build/unit evidence and advances verificationState to
 * 'awaiting_verification' for independent Tier-2 acceptance.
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
    verificationPending?: boolean;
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
      if (input.verificationPending === true) {
        const revised = reviseRequirementSemantic({ controllerHome }, requirementId, {
          expectedRevision: currentRequirementSemanticRevision(existing.value),
          status: 'active',
          verificationState: 'awaiting_verification',
          progressSummary:
            `[开发交付待独立验收 | Bot ${input.botId} (${input.runId})${when}] ${input.summary.trim()}`.slice(0, 1200),
          remainingWork: ['独立视角端到端验收（Tier-2 Acceptance）'],
          acceptedEvidenceRefs,
        });
        receipts.push({
          requirementId,
          status: 'awaiting_verification',
          state: revised.state,
          revision: revised.revision,
        });
        continue;
      }
      const revised = reviseRequirementSemantic({ controllerHome }, requirementId, {
        expectedRevision: currentRequirementSemanticRevision(existing.value),
        status: 'done',
        verificationState: 'verified',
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

export interface BotDiscoveredIssuesSyncReceipt {
  status: 'appended' | 'created' | 'already_recorded' | 'skipped' | 'failed';
  requirementId?: string;
  addedCount: number;
  totalRemainingWork?: number;
  reason?: string;
}

const NON_ACTIONABLE_DISCOVERY_RE =
  /^(?:none|n\/?a|nil|nothing|null|none\s+newly\s+introduced|no\s+(?:new|additional|newly\s+introduced|actionable|blocking)\s+(?:code-?change\s+)?(?:issues?|defects?|bugs?|findings?|regressions?|problems?)(?:\b.*)?|无|暂无|无新增.*|未发现新.*|没有新增.*)$/i;

function parseDiscoveredIssueItems(raw: string): string[] {
  return raw
    .split(/\r?\n|[;；]+/)
    .map((line) => line.replace(/^\s*(?:[-*•]+|\d+[.)、])\s*/, '').trim())
    .filter((line) => line.length >= 4 && !NON_ACTIONABLE_DISCOVERY_RE.test(line))
    .map((line) => line.slice(0, 360))
    .slice(0, 8);
}

/**
 * Closed-loop authority sync for review_optimize / audit discoveredIssues:
 * - When an open requirementId is active, idempotently appends findings to its
 *   remainingWork (zero wipCap inflation).
 * - Otherwise registers a deterministic planned requirement in the pool.
 */
export function syncBotDiscoveredIssuesToAuthority(
  controllerHome: string,
  input: {
    repoId?: string;
    requirementId?: string | null;
    botId: string;
    runId: string;
    phaseId?: string | null;
    journeyTag?: string;
    discoveredIssues?: string;
    evidenceRefs?: string[];
    recordedAt?: string;
  },
): BotDiscoveredIssuesSyncReceipt {
  const raw = input.discoveredIssues?.trim() ?? '';
  if (!raw) return { status: 'skipped', addedCount: 0, reason: 'EMPTY_DISCOVERED_ISSUES' };
  const items = parseDiscoveredIssueItems(raw);
  if (items.length === 0) return { status: 'skipped', addedCount: 0, reason: 'NO_ACTIONABLE_ITEMS' };

  const repoId = input.repoId?.trim() || undefined;
  const targetReqId = input.requirementId?.trim() || undefined;
  const mergedEvidence = Array.from(new Set((input.evidenceRefs ?? []).map((e) => e.trim()).filter(Boolean))).slice(
    0,
    12,
  );

  try {
    if (targetReqId) {
      const existing = readRequirement({ controllerHome }, targetReqId);
      if (existing && existing.value.state !== 'done' && existing.value.state !== 'cancelled') {
        if (existing.value.repoId && repoId && existing.value.repoId !== repoId) {
          return { status: 'failed', requirementId: targetReqId, addedCount: 0, reason: 'BOT_DISCOVERY_REPO_MISMATCH' };
        }
        const currentRemaining = existing.value.remainingWork ?? [];
        const seen = new Set(currentRemaining.map((s) => s.trim().toLowerCase()));
        const additions = items.filter((item) => !seen.has(item.toLowerCase()));
        if (additions.length === 0) {
          return {
            status: 'already_recorded',
            requirementId: targetReqId,
            addedCount: 0,
            totalRemainingWork: currentRemaining.length,
          };
        }
        const nextRemaining = [...currentRemaining, ...additions].slice(0, 24);
        const revised = reviseRequirementSemantic({ controllerHome }, targetReqId, {
          expectedRevision: currentRequirementSemanticRevision(existing.value),
          remainingWork: nextRemaining,
        });
        return {
          status: 'appended',
          requirementId: targetReqId,
          addedCount: additions.length,
          totalRemainingWork: (revised.remainingWork ?? nextRemaining).length,
        };
      }
    }

    if (!repoId) {
      return { status: 'skipped', addedCount: 0, reason: 'NO_REPO_ID_FOR_NEW_REQUIREMENT' };
    }
    const { createHash } = require('node:crypto') as typeof import('node:crypto');
    const hash = createHash('sha256')
      .update([repoId, input.phaseId ?? 'audit', items.join('|')].join(':'))
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    const newReqId = 'REQ-BOT-DISCOVERY-' + hash;
    const already = readRequirement({ controllerHome }, newReqId);
    if (already) {
      const currentRemaining = already.value.remainingWork ?? [];
      const seen = new Set(currentRemaining.map((s) => s.trim().toLowerCase()));
      const additions = items.filter((item) => !seen.has(item.toLowerCase()));
      if (additions.length === 0) {
        return {
          status: 'already_recorded',
          requirementId: newReqId,
          addedCount: 0,
          totalRemainingWork: currentRemaining.length,
        };
      }
      const nextRemaining = [...currentRemaining, ...additions].slice(0, 24);
      const revised = reviseRequirementSemantic({ controllerHome }, newReqId, {
        expectedRevision: currentRequirementSemanticRevision(already.value),
        remainingWork: nextRemaining,
      });
      return {
        status: 'appended',
        requirementId: newReqId,
        addedCount: additions.length,
        totalRemainingWork: (revised.remainingWork ?? nextRemaining).length,
      };
    }

    const { createRequirement } =
      require('../../../src/runtime/control-plane/persistence/requirement-store') as typeof import('../../../src/runtime/control-plane/persistence/requirement-store');
    const priority = /\bP0\b/i.test(raw) ? 'urgent' : /\bP1\b/i.test(raw) ? 'high' : 'normal';
    const botIdLower = input.botId.trim().toLowerCase();
    const isAcceptanceBlocker =
      (botIdLower === 'qa-hardener' || botIdLower === 'release-manager') &&
      (priority === 'urgent' || priority === 'high');
    const created = createRequirement(
      { controllerHome },
      {
        requirementId: newReqId,
        repoId,
        priority,
        origin: isAcceptanceBlocker ? 'acceptance_blocker' : 'bot_discovery',
        triageStage: isAcceptanceBlocker ? 'ready' : 'inbox',
        ...(input.journeyTag?.trim() ? { journeyTag: input.journeyTag.trim().slice(0, 128) } : {}),
        status: 'planned',
        title: (isAcceptanceBlocker ? '[验收阻塞] ' : '[Bot 发现] ') + items[0]!.slice(0, 80),
        outcomeStatement:
          '由 Bot ' +
          input.botId +
          ' (' +
          input.runId +
          (input.phaseId ? ' / ' + input.phaseId : '') +
          ') 审计发现并自动登记至需求漏斗：' +
          raw.slice(0, 1200),
        acceptanceCriteria: items.slice(0, 8),
        auditRefs: mergedEvidence,
      },
    );
    reviseRequirementSemantic({ controllerHome }, created.requirementId, {
      expectedRevision: currentRequirementSemanticRevision(created),
      remainingWork: items,
    });
    return {
      status: 'created',
      requirementId: created.requirementId,
      addedCount: items.length,
      totalRemainingWork: items.length,
    };
  } catch (err) {
    return {
      status: 'failed',
      requirementId: targetReqId,
      addedCount: 0,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
