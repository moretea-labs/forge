import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  authorizeScopedAutopilot,
  executeScopedAutopilotTurn,
  resolveScopedAutopilotDelivery,
  startScopedAutopilot,
  type AutopilotScopeTarget,
} from '../../src/runtime/autopilot/multi-scope';
import {
  listScopedAutopilotRunSummaries,
  summarizeScopedAutopilotRun,
} from '../../src/runtime/autopilot/read-model';
import { projectDetaillessTask } from '../../src/runtime/control-plane/facade/detailless-client-projection';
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

describe('Scoped Autopilot, Read-Model & Detailless Projection Integration (#723 / #743)', () => {
  test('wires frozen-release target into startScopedAutopilot, suppresses duplicate dispatch, blocks fake completion, and projects evidence-only counts', async () => {
    const home = mkdtempSync(join(tmpdir(), 'forge-delivery-723-'));
    try {
      const scope: AutopilotScopeTarget = {
        kind: 'project',
        projectId: 'avela',
        repoId: 'repo-avela',
        checkoutId: 'chk-avela-main',
        projectRevision: 1,
      };
      authorizeScopedAutopilot({
        controllerHome: home,
        target: scope,
        confirmAuthorization: true,
        policy: {
          endpoint: 'https://api.openai.test/v1',
          protocol: 'responses',
          model: 'gpt-5-mini',
        },
      });

      const frozenTarget: FiniteDeliveryTarget = {
        targetId: 'avela-1.0.6',
        title: 'Avela 1.0.6 Frozen Release',
        mode: 'frozen_release',
        frozen: true,
        authority: {
          projectId: 'avela',
          authorityKind: 'forge_requirement_and_markdown_ledger',
          anchorRef: 'Avela 1.0.6 Release Ledger',
          ledgerPaths: ['docs/releases/1.0.6.md'],
        },
        items: [
          {
            id: 'avela-out-of-scope-99',
            title: 'Newer P0 post-1.0.6 request',
            priority: 'P0',
            inScope: false,
            isBlockingDefect: false,
            stage: 'development',
            status: 'remaining',
          },
          {
            id: 'avela-defect-41',
            title: 'Blocking dose-schedule reminder defect',
            priority: 'P0',
            inScope: true,
            isBlockingDefect: true,
            stage: 'development',
            status: 'remaining',
          },
        ],
      };

      const started = startScopedAutopilot({
        controllerHome: home,
        target: scope,
        deliveryTarget: frozenTarget,
        deliveryIdentity: { sourceRevision: 'abc1234', runningVersion: '1.0.6-rc1' },
      });

      expect(started.value.activeDeliveryItemId).toBe('avela-defect-41');
      expect(started.value.deliveryResolution?.outcome).toBe('dispatch_next');
      expect(started.value.deliveryResolution?.deferredItems.map((d) => d.id)).toEqual(['avela-out-of-scope-99']);

      // Re-resolving from another scope/thread hydrates activeOwnerRunId from SQLite and suppresses duplicate dispatch
      const recheck = resolveScopedAutopilotDelivery({
        controllerHome: home,
        repoId: 'repo-avela',
        target: frozenTarget,
      });
      expect(recheck.outcome).toBe('already_running');
      expect(recheck.activeRunIds).toEqual([started.value.runId]);

      // Premature complete without evidenceRefs is rejected at the turn boundary
      const fakeAcceptedTarget: FiniteDeliveryTarget = {
        ...frozenTarget,
        items: frozenTarget.items.map((item) =>
          item.id === 'avela-defect-41' ? { ...item, status: 'accepted', evidenceRefs: [] } : item,
        ),
      };
      const turn1 = await executeScopedAutopilotTurn({
        controllerHome: home,
        repoId: 'repo-avela',
        scopeKey: started.value.scopeKey,
        updatedDeliveryTarget: fakeAcceptedTarget,
        modelRound: async (args) => {
          expect(args.activeDeliveryItemId).toBe('avela-defect-41');
          expect(args.deliveryResolution?.targetId).toBe('avela-1.0.6');
          return {
            usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
            decision: { action: 'complete', summary: 'Claimed done without evidence' },
          };
        },
      });
      expect(turn1.record.value.status).toBe('running');
      expect(turn1.record.value.stopReason).toBe('delivery_acceptance_unverified:avela-defect-41');
      expect(turn1.record.value.deliveryResolution?.unverifiedAcceptanceIds).toEqual(['avela-defect-41']);

      // Read-model summary exposes evidence-only counts and zero invented percentages
      const summary = summarizeScopedAutopilotRun(turn1.record.value, 1);
      expect(summary.deliveryProgress?.outcome).toBe('dispatch_next');
      expect(summary.deliveryProgress?.authorityKind).toBe('forge_requirement_and_markdown_ledger');
      expect(summary.deliveryProgress?.counts).toEqual({
        remaining: 0,
        blocked: 0,
        unknown: 1,
        accepted: 0,
        deferredOutOfScope: 1,
      });
      expect(summary.deliveryProgress?.unverifiedAcceptanceIds).toEqual(['avela-defect-41']);
      expect(listScopedAutopilotRunSummaries(home, 'repo-avela')).toHaveLength(1);

      // Detailless client projection refuses l0Result.delivered=true when deliveryResolution is not completed
      const clientUnverified = projectDetaillessTask(
        {
          requirementId: 'req-avela-106',
          projectId: 'avela',
          title: 'Avela 1.0.6',
          status: 'done',
          deliveryResolution: turn1.record.value.deliveryResolution,
          updatedAt: turn1.record.value.updatedAt,
        },
        'L2_plan',
      );
      expect(clientUnverified.l0Result.delivered).toBe(false);
      expect(clientUnverified.l2Plan?.remainingWorkCount).toBe(1);

      // Evidenced acceptance completes cleanly and unlocks delivered=true
      const evidencedTarget: FiniteDeliveryTarget = {
        ...frozenTarget,
        items: frozenTarget.items.map((item) =>
          item.id === 'avela-defect-41'
            ? { ...item, status: 'accepted', evidenceRefs: ['test://avela/dose-reminder#pass'] }
            : item,
        ),
      };
      const turn2 = await executeScopedAutopilotTurn({
        controllerHome: home,
        repoId: 'repo-avela',
        scopeKey: started.value.scopeKey,
        updatedDeliveryTarget: evidencedTarget,
        modelRound: async () => ({
          usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
          decision: {
            action: 'complete',
            summary: 'Verified dose reminder fix with evidence',
            evidenceRefs: ['test://avela/dose-reminder#pass'],
          },
        }),
      });
      expect(turn2.record.value.status).toBe('completed');
      expect(turn2.record.value.activeDeliveryItemId).toBeUndefined();
      expect(turn2.record.value.deliveryResolution?.outcome).toBe('completed');

      const clientVerified = projectDetaillessTask(
        {
          requirementId: 'req-avela-106',
          projectId: 'avela',
          title: 'Avela 1.0.6',
          status: 'done',
          deliveryResolution: turn2.record.value.deliveryResolution,
          evidenceRefs: ['test://avela/dose-reminder#pass'],
          updatedAt: turn2.record.value.updatedAt,
        },
        'L2_plan',
      );
      expect(clientVerified.l0Result.delivered).toBe(true);
      expect(clientVerified.l0Result.evidenceCount).toBe(1);
      expect(clientVerified.l2Plan?.remainingWorkCount).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
