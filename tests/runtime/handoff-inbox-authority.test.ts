import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  countHandoffItems,
  createHandoffItem,
  getHandoffItem,
  handoffInboxPath,
  resolveHandoffItem,
} from '../../src/runtime/control-plane/facade/handoff-inbox-store';
import {
  handoffRequiresAttention,
  listHandoffAttentionItems,
} from '../../src/runtime/control-plane/facade/handoff-inbox-application';
import { listUserRequests, recordUserRequest, resolveUserRequest } from '../../packages/kernel/identity/api/index';
import { runtimeToolDefinitions } from '../../adapters/mcp/runtime-gateway/runtime-tool-definitions';
import {
  findCanonicalUserRequest,
  selectCanonicalUserRequestsForList,
  shouldUseCanonicalUserRequestInbox,
} from '../../adapters/mcp/runtime-gateway/status-inbox-adapter';

describe('HandoffItem persistence authority', () => {
  test('controller-home inbox remains authoritative across session-cache changes and fresh reads', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-handoff-authority-'));
    const controllerHome = join(root, 'controller-home');
    const repoRoot = join(root, 'repo');
    const repoId = 'repo_handoff_authority';
    mkdirSync(join(repoRoot, '.ai/harness/session'), { recursive: true });
    try {
      const location = { controllerHome, repoId };
      const created = createHandoffItem(location, {
        id: 'decision-1',
        repoId,
        title: 'Choose bounded continuation',
        severity: 'blocked',
        reason: 'The next safe implementation choice is ambiguous.',
        creationReason: 'ambiguous_outcome',
        summary: 'A controller decision is required before continuing.',
        currentState: { repoId, statusSummary: 'blocked on controller judgement' },
        evidenceRefs: [],
        recommendedDecision: 'Review the evidence and choose one bounded path.',
        recommendedPrompt: 'Review the pending decision and continue only after resolving it.',
        suggestedNextActions: [],
      });

      expect(created.status).toBe('pending');
      expect(listHandoffAttentionItems(location).map((item) => item.id)).toEqual([created.id]);
      expect(handoffInboxPath(location)).toBe(
        join(controllerHome, 'repositories', repoId, 'handoff-inbox', 'index.json'),
      );
      expect(existsSync(handoffInboxPath(location))).toBe(false);
      expect(listUserRequests(controllerHome, 'pending')).toHaveLength(1);

      writeFileSync(
        join(repoRoot, '.ai/harness/session/continuation.md'),
        '# Forge Session Continuation Snapshot\n\nThis cache falsely claims the decision is resolved.\n',
      );
      expect(getHandoffItem(location, created.id)?.status).toBe('pending');

      resolveHandoffItem(location, created.id, { decision: 'Use path A', resolver: 'chatgpt' });
      const fresh = getHandoffItem(location, created.id);
      expect(fresh?.status).toBe('resolved');
      expect(fresh?.decision).toBe('Use path A');
      expect(fresh?.resolver).toBe('chatgpt');
      expect(listHandoffAttentionItems(location)).toHaveLength(0);
      expect(listUserRequests(controllerHome, 'pending')).toHaveLength(0);
      expect(listUserRequests(controllerHome, 'resolved')[0]?.resolution?.decision).toBe('Use path A');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test('count is not truncated by bounded list previews', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-handoff-count-'));
    const controllerHome = join(root, 'controller-home');
    const location = { controllerHome, repoId: 'repo_handoff_count' };
    try {
      for (let index = 0; index < 37; index += 1) {
        createHandoffItem(location, {
          id: `pending-${index}`,
          repoId: 'repo_handoff_count',
          title: `Pending ${index}`,
          severity: 'needs_review',
          reason: `Pending review ${index}.`,
          creationReason: 'ambiguous_outcome',
          summary: 'Pending review.',
          currentState: { repoId: 'repo_handoff_count', statusSummary: 'pending' },
          evidenceRefs: [],
          recommendedDecision: 'Review.',
          recommendedPrompt: 'Review.',
          suggestedNextActions: [],
        });
      }
      expect(countHandoffItems({ ...location, status: 'pending' })).toBe(37);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('scoped canonical list filters before bounded projection', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-user-request-scope-'));
    const controllerHome = join(root, 'controller-home');
    try {
      for (let index = 0; index < 60; index += 1) {
        recordUserRequest(controllerHome, {
          kind: 'user_decision_request',
          rootCauseKey: 'other-' + index,
          title: 'Other ' + index,
          summary: 'Other repository decision.',
          actionRequired: 'product_decision',
          targetScope: { scopeKind: 'repository', scopeId: 'repo-other', repoId: 'repo-other' },
        });
      }
      for (let index = 0; index < 3; index += 1) {
        recordUserRequest(controllerHome, {
          kind: 'user_decision_request',
          rootCauseKey: 'current-' + index,
          title: 'Current ' + index,
          summary: 'Current repository decision.',
          actionRequired: 'product_decision',
          targetScope: { scopeKind: 'repository', scopeId: 'repo-current', repoId: 'repo-current' },
        });
      }
      for (let index = 0; index < 2; index += 1) {
        recordUserRequest(controllerHome, {
          kind: 'user_action_request',
          rootCauseKey: 'global-' + index,
          title: 'Global ' + index,
          summary: 'Global action.',
          actionRequired: 'login',
        });
      }
      const pending = listUserRequests(controllerHome, 'pending');
      const all = selectCanonicalUserRequestsForList(pending, { limit: 100 });
      expect(all.totalCount).toBe(65);
      expect(all.items).toHaveLength(65);
      expect(all.truncated).toBe(false);

      const global = selectCanonicalUserRequestsForList(pending, { scope: 'global', limit: 50 });
      expect(global.scope).toBe('global');
      expect(global.totalCount).toBe(2);
      expect(global.items.map((item) => item.title).sort()).toEqual(['Global 0', 'Global 1']);
      expect(global.truncated).toBe(false);

      const current = selectCanonicalUserRequestsForList(pending, { repo_id: 'repo-current', limit: 50 });
      expect(current.scope).toBe('repository');
      expect(current.totalCount).toBe(3);
      expect(current.items.every((item) => item.targetScope?.repoId === 'repo-current')).toBe(true);
      expect(() => selectCanonicalUserRequestsForList(pending, { repo_id: 'repo-current', scope: 'global' })).toThrow(
        'USER_REQUEST_SCOPE_CONFLICT',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('legacy inbox still verifies canonical UserRequest status before showing attention', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-handoff-legacy-attention-'));
    const controllerHome = join(root, 'controller-home');
    const repoId = 'repo_legacy_attention';
    const legacyRoot = join(root, 'legacy-inbox');
    try {
      const request = recordUserRequest(controllerHome, {
        requestId: 'usr-resolved-legacy',
        kind: 'user_decision_request',
        rootCauseKey: 'legacy-attention',
        title: 'Already resolved decision',
        summary: 'The canonical request is resolved.',
        actionRequired: 'product_decision',
        targetScope: { scopeKind: 'repository', scopeId: repoId, repoId },
      });
      resolveUserRequest(controllerHome, {
        requestId: request.requestId,
        decision: 'approved',
        resolvedBy: 'chatgpt',
      });
      const legacyItem = {
        schemaVersion: 1,
        id: 'legacy-stale',
        repoId,
        canonicalUserRequestId: request.requestId,
        title: request.title,
        severity: 'needs_review',
        status: 'pending',
        reason: request.summary,
        summary: request.summary,
        currentState: { repoId, statusSummary: 'pending' },
        attemptedActions: [],
        evidenceRefs: [],
        recommendedDecision: 'Review.',
        recommendedPrompt: 'Review.',
        suggestedNextActions: [],
        createdAt: request.createdAt,
        updatedAt: request.updatedAt,
      };
      mkdirSync(legacyRoot, { recursive: true });
      const legacyPath = handoffInboxPath({ root: legacyRoot });
      writeFileSync(
        legacyPath,
        JSON.stringify({ schemaVersion: 1, updatedAt: request.updatedAt, items: [legacyItem] }),
      );
      expect(listHandoffAttentionItems({ controllerHome, repoId, root: legacyRoot })).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('attention projection follows canonical pending UserRequest authority only', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-handoff-attention-'));
    const controllerHome = join(root, 'controller-home');
    const location = { controllerHome, repoId: 'repo_attention' };
    try {
      const legacyOnly = {
        schemaVersion: 1 as const,
        id: 'legacy-decision',
        repoId: 'repo_attention',
        workId: 'work-terminal',
        title: 'Historical compatibility projection',
        severity: 'needs_review' as const,
        status: 'pending' as const,
        reason: 'Historical decision.',
        creationReason: 'ambiguous_outcome' as const,
        summary: 'Historical decision.',
        currentState: { repoId: 'repo_attention', workId: 'work-terminal', statusSummary: 'pending' },
        attemptedActions: [],
        evidenceRefs: [],
        recommendedDecision: 'Review.',
        recommendedPrompt: 'Review.',
        suggestedNextActions: [],
        createdAt: '2026-09-25T00:00:00.000Z',
        updatedAt: '2026-09-25T00:00:00.000Z',
      };
      const projected = createHandoffItem(location, {
        id: 'decision-current',
        repoId: 'repo_attention',
        title: 'Current decision',
        severity: 'needs_review',
        reason: 'Human decision required.',
        creationReason: 'ambiguous_outcome',
        summary: 'Human decision required.',
        currentState: { repoId: 'repo_attention', statusSummary: 'pending' },
        evidenceRefs: [],
        recommendedDecision: 'Decide.',
        recommendedPrompt: 'Decide.',
        suggestedNextActions: [],
      });
      const pendingProjection = { ...projected, canonicalUserRequestId: 'usr-current' };
      const resolvedProjection = { ...projected, id: 'decision-resolved', canonicalUserRequestId: 'usr-resolved' };
      const resolver = { userRequestIsPending: (requestId: string) => requestId === 'usr-current' };
      expect(handoffRequiresAttention(legacyOnly, resolver)).toBe(false);
      expect(handoffRequiresAttention(pendingProjection, resolver)).toBe(true);
      expect(handoffRequiresAttention(resolvedProjection, resolver)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rh_inbox keeps idempotency request_id separate from UserRequest identity', () => {
    const root = mkdtempSync(join(tmpdir(), 'forge-inbox-idempotency-'));
    const controllerHome = join(root, 'controller-home');
    try {
      const globalRequest = recordUserRequest(controllerHome, {
        requestId: 'desktop-plan-r8-approval',
        kind: 'user_decision_request',
        rootCauseKey: 'desktop-plan-r8-approval',
        title: 'Approve Desktop Plan r8',
        summary: 'Explicit product approval is required.',
        actionRequired: 'product_decision',
        presentation: { legacyHandoffId: 'legacy-desktop-plan-r8' },
      });
      const repoRequest = recordUserRequest(controllerHome, {
        requestId: 'repo-scoped-decision',
        kind: 'user_decision_request',
        rootCauseKey: 'repo-scoped-decision',
        title: 'Repo decision',
        summary: 'Repository-scoped decision.',
        actionRequired: 'product_decision',
        targetScope: { scopeKind: 'repository', scopeId: 'repo-1', repoId: 'repo-1' },
      });

      expect(
        findCanonicalUserRequest(controllerHome, {
          handoff_id: globalRequest.requestId,
          request_id: 'idempotency-key-1',
        })?.requestId,
      ).toBe(globalRequest.requestId);
      expect(
        findCanonicalUserRequest(controllerHome, {
          handoff_id: 'legacy-desktop-plan-r8',
          request_id: 'idempotency-key-2',
        })?.requestId,
      ).toBe(globalRequest.requestId);
      expect(
        findCanonicalUserRequest(controllerHome, {
          user_request_id: globalRequest.requestId,
          request_id: 'idempotency-key-3',
        })?.requestId,
      ).toBe(globalRequest.requestId);
      expect(
        findCanonicalUserRequest(controllerHome, {
          user_request_id: globalRequest.requestId,
          handoff_id: repoRequest.requestId,
        })?.requestId,
      ).toBe(globalRequest.requestId);
      expect(
        findCanonicalUserRequest(controllerHome, {
          request_id: globalRequest.requestId,
        }),
      ).toBeUndefined();

      expect(shouldUseCanonicalUserRequestInbox('repo-1', 'get', globalRequest)).toBe(true);
      expect(shouldUseCanonicalUserRequestInbox('repo-1', 'get', repoRequest)).toBe(true);
      expect(shouldUseCanonicalUserRequestInbox('repo-1', 'list', globalRequest)).toBe(true);
      expect(shouldUseCanonicalUserRequestInbox(undefined, 'list', undefined)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rh_inbox schema aligns user_request_id, handoff_id, and idempotency-only request_id', () => {
    const inbox = runtimeToolDefinitions.find((tool) => tool.name === 'rh_inbox');
    const props = (inbox?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties ?? {};
    expect(props.user_request_id?.description).toContain('Canonical instance-level UserRequest id');
    expect(props.handoff_id?.description).toContain('UserRequest id');
    expect(props.request_id?.description).toContain('Idempotency key');
    expect(props.request_id?.description).toContain('user_request_id');
  });
});
