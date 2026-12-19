import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import {
  isUserRequestClaimActive,
  listUserRequests,
  type UserRequest,
} from '../../../packages/kernel/identity/api/index';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';

const MAX_TRACKED_SESSIONS = 512;
const notifiedBySession = new Map<string, Set<string>>();

export function resetSessionInboxNoticeState(): void {
  notifiedBySession.clear();
}

function isAttentionWorthyRequest(request: UserRequest): boolean {
  if (request.status !== 'pending') return false;
  if (request.rootCauseKey.startsWith('mail:watch:')) return true;
  const severity = request.presentation?.severity;
  return severity === 'needs_review' || severity === 'blocked' || severity === 'failed';
}

function sessionSeenSet(sessionId: string): Set<string> {
  const existing = notifiedBySession.get(sessionId);
  if (existing) {
    notifiedBySession.delete(sessionId);
    notifiedBySession.set(sessionId, existing);
    return existing;
  }
  if (notifiedBySession.size >= MAX_TRACKED_SESSIONS) {
    const oldestKey = notifiedBySession.keys().next().value;
    if (oldestKey !== undefined) notifiedBySession.delete(oldestKey);
  }
  const created = new Set<string>();
  notifiedBySession.set(sessionId, created);
  return created;
}

/**
 * Attaches a non-blocking, once-per-session notice when unclaimed high-priority
 * rh_inbox UserRequests exist. Claiming an item via rh_inbox(accept/ack) or
 * resolving it suppresses notices for all other MCP sessions.
 */
export function attachSessionPendingInboxNotice(
  ctx: MultiRepositoryMcpToolContext,
  toolName: string,
  execution: CallToolResult,
): CallToolResult {
  const sessionId = ctx.sessionId?.trim();
  if (!sessionId || toolName === 'rh_inbox' || execution.isError) return execution;
  const structured = execution.structuredContent;
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) return execution;

  let pending: UserRequest[];
  try {
    pending = listUserRequests(ctx.controllerHome, 'pending');
  } catch {
    return execution;
  }

  const nowMs = Date.now();
  const seen = sessionSeenSet(sessionId);
  const unseen = pending.filter(
    (request) =>
      isAttentionWorthyRequest(request) &&
      !isUserRequestClaimActive(request, nowMs) &&
      !seen.has(request.requestId),
  );
  if (unseen.length === 0) return execution;

  for (const request of unseen) seen.add(request.requestId);

  const patchedStructured: Record<string, unknown> = {
    ...(structured as Record<string, unknown>),
    pendingInboxNotice: {
      nonBlocking: true,
      unclaimedCount: unseen.length,
      items: unseen.slice(0, 3).map((request) => ({
        requestId: request.requestId,
        title: request.title,
        summary: request.summary,
        updatedAt: request.updatedAt,
      })),
      guidance:
        'Unclaimed high-priority rh_inbox item(s) exist. Mention briefly to the user or call rh_inbox(operation="accept", handoff_id=...) to claim before handling; do not hijack unrelated active tasks without user confirmation.',
    },
  };

  const firstContent = execution.content[0];
  const updatedContent =
    firstContent && firstContent.type === 'text'
      ? [{ ...firstContent, text: JSON.stringify(patchedStructured) }, ...execution.content.slice(1)]
      : execution.content;

  return {
    ...execution,
    content: updatedContent,
    structuredContent: patchedStructured,
  };
}
