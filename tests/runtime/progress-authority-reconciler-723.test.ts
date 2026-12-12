import { describe, expect, test } from 'bun:test';
import { resolveFiniteDeliveryNextAction } from '../../src/runtime/autopilot/delivery-target-resolver';
import {
  reconcileFiniteDeliveryTarget,
  parseEphemeralPlanOutline,
  resolveProjectProgressAuthority,
} from '../../src/runtime/autopilot/progress-authority-reconciler';
import { resolveBotCommandDeterministically } from '../../src/runtime/control-plane/facade/bot-deterministic-dispatch';

describe('Per-Project Progress Authority & Pilot Reconciler (#723 items 7 & 8)', () => {
  test('reconciles Avela 1.0.6 Markdown ledger + Forge Requirement, prioritizes blocking defect, flags un-evidenced checkmarks, and defers out-of-scope section', () => {
    const avelaMarkdown = [
      '# Avela 1.0.6 iOS Release Regression',
      '## In Scope — 1.0.6',
      '- [x] [id:avela-smoke-01] [P1] Launch & onboarding smoke | evidence: sim://avela/smoke-01.png',
      '- [x] [id:avela-fake-02] [P1] Notification badge sync without attached proof',
      '- [ ] [id:avela-defect-41] [P0] [BLOCKING] Dose reminder offset on DST transition',
      '- [ ] [id:avela-accept-03] [P0] Medication history export verification',
      '## Out of Scope / Post-1.0.6 Backlog',
      '- [ ] [id:avela-post-99] [P0] Apple Watch complication redesign',
    ].join('\n');

    const target = reconcileFiniteDeliveryTarget({
      targetId: 'avela-1.0.6',
      title: 'Avela 1.0.6 Frozen Release',
      mode: 'frozen_release',
      frozen: true,
      authorityInput: {
        projectId: 'avela',
        anchorRef: 'Avela 1.0.6 Release Ledger',
        ledgerPaths: ['docs/testing/ios-release-regression.md'],
      },
      markdownLedgers: [
        {
          markdown: avelaMarkdown,
          sourcePath: 'docs/testing/ios-release-regression.md',
        },
      ],
    });

    expect(target.authority.authorityKind).toBe('forge_requirement_and_markdown_ledger');
    expect(target.authority.ledgerPaths).toEqual(['docs/testing/ios-release-regression.md']);

    const resolution = resolveFiniteDeliveryNextAction(target);
    expect(resolution.outcome).toBe('dispatch_next');
    expect(resolution.nextItem?.id).toBe('avela-defect-41');
    expect(resolution.nextItem?.isBlockingDefect).toBe(true);
    expect(resolution.unverifiedAcceptanceIds).toEqual(['avela-fake-02']);
    expect(resolution.deferredItems).toEqual([
      {
        id: 'avela-post-99',
        title: 'Apple Watch complication redesign',
        reason: 'frozen_release_out_of_scope',
      },
    ]);
    expect(resolution.counts).toEqual({
      remaining: 2,
      blocked: 0,
      unknown: 1,
      accepted: 1,
      deferredOutOfScope: 1,
    });
  });

  test('reconciles Leafspan GitHub Issue tree (#36/#37/#44) with frozen milestone and feeds "Continue Leafspan" deterministically', () => {
    const leafspanTarget = reconcileFiniteDeliveryTarget({
      targetId: 'leafspan-v1-matrix',
      title: 'Leafspan #36/#37/#44 Delivery',
      mode: 'frozen_release',
      frozen: true,
      authorityInput: {
        projectId: 'leafspan',
        anchorRef: 'Leafspan #36/#37/#44',
        issueRefs: ['#36', '#37', '#44'],
      },
      githubIssueTree: {
        frozenMilestone: 'leafspan-v1',
        issues: [
          {
            number: 36,
            title: 'Reader pagination & state restore',
            state: 'closed',
            labels: ['P0'],
            milestone: 'leafspan-v1',
            evidenceRefs: ['ci://leafspan/run-36#green'],
          },
          {
            number: 37,
            title: 'Offline annotation sync acceptance',
            state: 'open',
            labels: ['P0'],
            milestone: 'leafspan-v1',
          },
          {
            number: 44,
            title: 'EPUB font rendering regression',
            state: 'open',
            labels: ['P0', 'bug'],
            milestone: 'leafspan-v1',
          },
          {
            number: 58,
            title: 'Newer P0 post-v1 AI summary sidebar',
            state: 'open',
            labels: ['P0'],
            milestone: 'leafspan-v2',
          },
        ],
      },
    });

    expect(leafspanTarget.authority.authorityKind).toBe('github_issues_and_matrix');

    const botResult = resolveBotCommandDeterministically({
      utterance: 'Continue Leafspan',
      projects: [
        {
          projectId: 'leafspan',
          displayName: 'Leafspan',
          authority: leafspanTarget.authority,
          activeTarget: leafspanTarget,
        },
      ],
    });

    expect(botResult.resolvedProjectId).toBe('leafspan');
    expect(botResult.authority?.authorityKind).toBe('github_issues_and_matrix');
    expect(botResult.deliveryResolution?.outcome).toBe('dispatch_next');
    // #44 is P0+bug (blocking defect) so it beats #37; #58 is deferred out of frozen milestone
    expect(botResult.deliveryResolution?.nextItem?.id).toBe('gh-#44');
    expect(botResult.deliveryResolution?.deferredItems.map((d) => d.id)).toEqual(['gh-#58']);
    expect(botResult.deliveryResolution?.counts).toEqual({
      remaining: 2,
      blocked: 0,
      unknown: 0,
      accepted: 1,
      deferredOutOfScope: 1,
    });
  });

  test('defaults to forge_requirement_only when neither Markdown ledger nor GitHub issue anchors are declared', () => {
    const auth = resolveProjectProgressAuthority({
      projectId: 'internal-tool',
      anchorRef: 'req-700',
    });
    expect(auth.authorityKind).toBe('forge_requirement_only');
  });
test('parses ephemeral Advanced Markdown plan outline with minimal display metadata without creating step entities', () => {
    const md = [
      '## Plan',
      '- [x] Audit projection boundary [anchor: audit] [status: done] [ref: #743]',
      '  - [ ] Converge status mapping [anchor: status-map] [status: running] [detail: Verify cancelled/paused/queued]',
      '1. Verify build & tests [status: pending]',
    ].join('\n');

    const nodes = parseEphemeralPlanOutline(md);
    expect(nodes).toEqual([
      {
        anchor: 'audit',
        title: 'Audit projection boundary',
        depth: 0,
        checked: true,
        status: 'done',
        ref: '#743',
      },
      {
        anchor: 'status-map',
        title: 'Converge status mapping',
        depth: 1,
        checked: false,
        status: 'running',
        detail: 'Verify cancelled/paused/queued',
      },
      {
        anchor: 'L4',
        title: 'Verify build & tests',
        depth: 0,
        status: 'pending',
      },
    ]);
  });
});
