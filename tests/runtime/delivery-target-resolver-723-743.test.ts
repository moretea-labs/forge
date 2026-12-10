import { describe, expect, test } from 'bun:test';
import {
  resolveFiniteDeliveryNextAction,
  type FiniteDeliveryTarget,
} from '../../src/runtime/autopilot/delivery-target-resolver';

describe('Finite Delivery Target & Frozen-Release Selector (#723 / #743)', () => {
  test('frozen release defers newer equal-priority out-of-scope issue, prioritizes blocking defect, rejects fake acceptance, and stops on evidenced completion', () => {
    const baseTarget: FiniteDeliveryTarget = {
      targetId: 'avela-ios-1.0.6',
      title: 'Avela iOS 1.0.6 Release',
      mode: 'frozen_release',
      frozen: true,
      authority: {
        projectId: 'avela',
        authorityKind: 'forge_requirement_and_markdown_ledger',
        anchorRef: 'REQ-AVELA-IOS-IPHONE-DUO-20261110',
        ledgerPaths: ['docs/testing/ios-1.0.6-release-regression-ledger.md'],
      },
      items: [
        {
          id: 'issue-999-new-feature',
          title: 'Newer equal-priority out-of-scope feature',
          priority: 'P0',
          inScope: false,
          isBlockingDefect: false,
          stage: 'development',
          status: 'remaining',
          createdAt: '2026-12-10T12:00:00Z',
        },
        {
          id: 'acc-02-widget-preview',
          title: 'Incomplete acceptance item',
          priority: 'P0',
          inScope: true,
          isBlockingDefect: false,
          stage: 'interaction_acceptance',
          status: 'remaining',
        },
        {
          id: 'bug-01-duo-crash',
          title: 'Genuine release-blocking defect',
          priority: 'P1',
          inScope: true,
          isBlockingDefect: true,
          stage: 'development',
          status: 'remaining',
        },
        {
          id: 'acc-03-fake-done',
          title: 'Claimed accepted without evidence',
          priority: 'P1',
          inScope: true,
          isBlockingDefect: false,
          stage: 'release_evidence',
          status: 'accepted',
          evidenceRefs: [],
        },
      ],
    };

    // 1) Selects genuine blocking defect first, defers out-of-scope P0, downgrades fake acceptance to unknown
    const step1 = resolveFiniteDeliveryNextAction(baseTarget);
    expect(step1.outcome).toBe('dispatch_next');
    expect(step1.nextItem?.id).toBe('bug-01-duo-crash');
    expect(step1.deferredItems).toEqual([
      {
        id: 'issue-999-new-feature',
        title: 'Newer equal-priority out-of-scope feature',
        reason: 'frozen_release_out_of_scope',
      },
    ]);
    expect(step1.unverifiedAcceptanceIds).toEqual(['acc-03-fake-done']);
    expect(step1.counts).toEqual({
      remaining: 2,
      blocked: 0,
      unknown: 1,
      accepted: 0,
      deferredOutOfScope: 1,
    });
    expect(step1.shouldStop).toBe(false);

    // 2) After blocking defect is accepted with real evidence, selects incomplete acceptance item
    const step2Target: FiniteDeliveryTarget = {
      ...baseTarget,
      items: baseTarget.items.map((item) =>
        item.id === 'bug-01-duo-crash'
          ? { ...item, status: 'accepted', evidenceRefs: ['commit:abc123', 'test:duo-pass'] }
          : item,
      ),
    };
    const step2 = resolveFiniteDeliveryNextAction(step2Target);
    expect(step2.outcome).toBe('dispatch_next');
    expect(step2.nextItem?.id).toBe('acc-02-widget-preview');
    expect(step2.counts.accepted).toBe(1);

    // 3) Once all in-scope items have evidence, stops at evidenced delivery completion (does NOT pick deferred issue)
    const doneTarget: FiniteDeliveryTarget = {
      ...baseTarget,
      items: baseTarget.items.map((item) =>
        item.inScope
          ? { ...item, status: 'accepted', evidenceRefs: [`evidence:${item.id}`] }
          : item,
      ),
    };
    const done = resolveFiniteDeliveryNextAction(doneTarget);
    expect(done.outcome).toBe('completed');
    expect(done.nextItem).toBeNull();
    expect(done.shouldStop).toBe(true);
    expect(done.counts).toEqual({
      remaining: 0,
      blocked: 0,
      unknown: 0,
      accepted: 3,
      deferredOutOfScope: 1,
    });
  });

  test('verifies no-target, blocked, direct-requirement, and intentional parallel-target modes', () => {
    // no-target
    const noTarget = resolveFiniteDeliveryNextAction(null);
    expect(noTarget.outcome).toBe('no_target');
    expect(noTarget.shouldStop).toBe(true);

    // blocked
    const blocked = resolveFiniteDeliveryNextAction({
      targetId: 'req-blocked',
      title: 'Blocked Req',
      mode: 'direct_requirement',
      frozen: false,
      authority: {
        projectId: 'avela',
        authorityKind: 'forge_requirement_only',
        anchorRef: 'REQ-41',
      },
      items: [
        {
          id: 'item-1',
          title: 'Awaiting external approval',
          priority: 'P0',
          inScope: true,
          isBlockingDefect: true,
          stage: 'release_evidence',
          status: 'blocked',
          blockedReason: 'Waiting on Apple review',
        },
      ],
    });
    expect(blocked.outcome).toBe('blocked');
    expect(blocked.shouldStop).toBe(true);
    expect(blocked.blockedItems.length).toBe(1);

    // intentional parallel-target
    const parallel = resolveFiniteDeliveryNextAction(
      {
        targetId: 'parallel-wave-1',
        title: 'Parallel Wave',
        mode: 'parallel_target',
        frozen: false,
        authority: {
          projectId: 'forge',
          authorityKind: 'github_issues_and_matrix',
          anchorRef: 'wave-1',
        },
        items: [
          {
            id: 't-a',
            title: 'Task A',
            priority: 'P1',
            inScope: true,
            isBlockingDefect: false,
            stage: 'development',
            status: 'remaining',
          },
          {
            id: 't-b',
            title: 'Task B',
            priority: 'P1',
            inScope: true,
            isBlockingDefect: false,
            stage: 'development',
            status: 'remaining',
          },
        ],
      },
      { maxParallelTargets: 2 },
    );
    expect(parallel.outcome).toBe('dispatch_next');
    expect(parallel.parallelEligibleItems?.map((i) => i.id)).toEqual(['t-a', 't-b']);
  });

  test('resolves Leafspan deterministically across repeated/restart calls and suppresses duplicate dispatch when already owned', () => {
    const leafspanTarget: FiniteDeliveryTarget = {
      targetId: 'leafspan-matrix-v1',
      title: 'Leafspan #36/#37/#44 Delivery',
      mode: 'frozen_release',
      frozen: true,
      authority: {
        projectId: 'leafspan',
        authorityKind: 'github_issues_and_matrix',
        anchorRef: 'Leafspan #36/#37/#44',
        issueRefs: ['#36', '#37', '#44'],
      },
      items: [
        {
          id: 'case-042',
          title: 'Regression case 042',
          priority: 'P0',
          inScope: true,
          isBlockingDefect: false,
          stage: 'interaction_acceptance',
          status: 'remaining',
        },
        {
          id: 'case-017',
          title: 'Regression case 017',
          priority: 'P0',
          inScope: true,
          isBlockingDefect: false,
          stage: 'interaction_acceptance',
          status: 'remaining',
        },
      ],
    };

    // Deterministic identical resolution across repeated calls / thread switches
    const r1 = resolveFiniteDeliveryNextAction(leafspanTarget);
    const r2 = resolveFiniteDeliveryNextAction(leafspanTarget);
    expect(r1.nextItem?.id).toBe('case-017');
    expect(r2.nextItem?.id).toBe('case-017');
    expect(r1.authority?.authorityKind).toBe('github_issues_and_matrix');

    // Duplicate-dispatch suppression when all eligible items are already owned by active runs
    const runningTarget: FiniteDeliveryTarget = {
      ...leafspanTarget,
      items: leafspanTarget.items.map((item) => ({ ...item, activeOwnerRunId: 'run-leafspan-1' })),
    };
    const rRunning = resolveFiniteDeliveryNextAction(runningTarget);
    expect(rRunning.outcome).toBe('already_running');
    expect(rRunning.nextItem).toBeNull();
    expect(rRunning.activeRunIds).toEqual(['run-leafspan-1']);
  });
});
