import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordCognitiveMemory, type CognitiveWriteAuthorityPort } from '../../packages/kernel/cognition/api/index';
import { createEventEnvelope } from '../../packages/kernel/events';
import { ensureForgeInstanceIdentity } from '../../packages/kernel/identity/api/index';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { resolveIntentFirstContext } from '../../src/runtime/context/intent-context-resolver';
import { cognitionMemoryStore } from '../../src/runtime/control-plane/persistence/cognition-store';
import {
  createProjectIdentity,
  writeProjectPlacement,
} from '../../src/runtime/control-plane/workspace/workspace-store';
import {
  mergeClientSignalsAndEventIngressToInbox,
  projectActivityAndProjects,
  reconcileAndDispatchBotCommand,
} from '../../src/runtime/control-plane/facade';
import { processEventIngressWithRules } from '../../src/runtime/events/event-ingress-pipeline';
import { createEventRule } from '../../src/runtime/events/event-rule-store';

function makePayloadRef(key: string) {
  return {
    store: 'forge' as const,
    key,
    mediaType: 'application/json' as const,
    schemaVersion: 1 as const,
    digest: { algorithm: 'sha256' as const, value: 'a'.repeat(64), bytes: 64 },
  };
}

describe('Client E2E Convergence: #743 Bot + #723 Reconciler + #718 Unified Inbox + #750 Context', () => {
  it('reconciles Avela 1.0.6 Markdown ledger and Leafspan GitHub issues, dispatches without project selection, and merges #718 ingress into Inbox', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-e2e-743-723-718-'));
    try {
      const avelaLedger = [
        '# Avela 1.0.6 Release Ledger',
        '- [x] [P0] [id:duo-login] Duo auth smoke | evidence: testflight-106',
        '- [ ] [P0] [id:duo-sync] [BLOCKING] Fix Duo offline sync deadlock',
        '- [ ] [P1] [id:paywall-copy] Polish paywall copy',
        '## Deferred / Post-release',
        '- [ ] [P0] [id:v11-widget] Home screen widget',
      ].join('\n');

      // 1. Projectless Bot utterance targeting Avela 1.0.6
      const avelaCmd = reconcileAndDispatchBotCommand({
        utterance: 'Continue Avela',
        projects: [
          {
            projectId: 'proj-avela',
            displayName: 'Avela',
            aliases: ['药准时'],
            authority: {
              projectId: 'proj-avela',
              authorityKind: 'forge_requirement_and_markdown_ledger',
              anchorRef: 'REQ-AVELA-IOS-IPHONE-DUO-20261110',
              ledgerPaths: ['docs/testing/ios-1.0.6-release-regression-ledger.md'],
            },
            reconcileTarget: {
              targetId: 'avela-1.0.6',
              title: 'Avela 1.0.6 Frozen Release',
              mode: 'frozen_release',
              frozen: true,
              authorityInput: {
                projectId: 'proj-avela',
                anchorRef: 'REQ-AVELA-IOS-IPHONE-DUO-20261110',
                ledgerPaths: ['docs/testing/ios-1.0.6-release-regression-ledger.md'],
              },
              markdownLedgers: [
                {
                  markdown: avelaLedger,
                  sourcePath: 'docs/testing/ios-1.0.6-release-regression-ledger.md',
                },
              ],
            },
          },
          {
            projectId: 'proj-leafspan',
            displayName: 'Leafspan',
            aliases: ['Leafspan'],
            authority: {
              projectId: 'proj-leafspan',
              authorityKind: 'github_issues_and_matrix',
              anchorRef: 'leafspan-130-matrix',
              issueRefs: ['#36', '#37', '#44'],
            },
            reconcileTarget: {
              targetId: 'leafspan-release',
              title: 'Leafspan Acceptance',
              mode: 'frozen_release',
              frozen: true,
              authorityInput: {
                projectId: 'proj-leafspan',
                anchorRef: 'leafspan-130-matrix',
                issueRefs: ['#36', '#37', '#44'],
              },
              githubIssueTree: {
                frozenMilestone: 'v1.2',
                issues: [
                  {
                    number: 36,
                    title: 'Core export parity',
                    state: 'closed',
                    labels: ['P0'],
                    milestone: 'v1.2',
                    evidenceRefs: ['ci-run-36'],
                  },
                  {
                    number: 37,
                    title: 'Offline queue acceptance',
                    state: 'open',
                    labels: ['P0'],
                    milestone: 'v1.2',
                    stage: 'interaction_acceptance',
                  },
                  { number: 44, title: 'Future theme polish', state: 'open', labels: ['P0', 'out-of-scope'] },
                ],
              },
            },
          },
        ],
      });

      expect(avelaCmd.resolvedProjectId).toBe('proj-avela');
      expect(avelaCmd.projectAssignedByUser).toBe(false);
      expect(avelaCmd.overhead.pathKind).toBe('deterministic_zero_model');
      expect(avelaCmd.overhead.modelCallsUsed).toBe(0);
      expect(avelaCmd.deliveryResolution?.nextItem?.id).toBe('duo-sync');
      expect(avelaCmd.deliveryResolution?.counts.deferredOutOfScope).toBe(1);

      // 2. #750 Intent-first context resolution without repo preselection
      ensureControllerHome(controllerHome);
      const instance = ensureForgeInstanceIdentity({ controllerHome });
      createProjectIdentity({
        controllerHome,
        value: {
          projectId: 'proj-avela',
          workspaceId: 'workspace-personal',
          displayName: 'Avela',
          aliases: ['药准时', 'avela'],
          tags: ['ios', 'duo'],
          status: 'active',
        },
      });
      writeProjectPlacement({
        controllerHome,
        value: {
          forgeInstanceId: instance.instanceId,
          projectId: 'proj-avela',
          repositoryId: 'repo_avela',
          checkoutId: 'checkout_avela',
        },
      });
      const store = cognitionMemoryStore(controllerHome);
      const authority: CognitiveWriteAuthorityPort = {
        assertMemoryWrite() {},
        assertEdgeWrite() {},
        evidenceAvailable() {
          return true;
        },
      };
      recordCognitiveMemory(store, authority, {
        id: 'know-avela-ledger',
        scope: { schemaVersion: 1, kind: 'project', id: 'proj-avela' },
        facets: ['knowledge'],
        canonicalText: 'Avela Duo sync blocker: Fix Duo offline sync deadlock before release.',
        concepts: ['avela', 'duo', 'sync', 'deadlock'],
        provenance: {
          sourceKind: 'knowledge',
          sourceId: 'docs/testing/ios-1.0.6-release-regression-ledger.md',
          recordedAt: '2026-12-10T10:00:00.000Z',
          evidenceRefs: ['E-AVELA-DUO'],
        },
        confidence: 0.96,
        utility: 0.92,
        tier: 'hot',
        validFrom: '2026-12-10T10:00:00.000Z',
        counterEvidenceRefs: [],
      });

      const ctx = resolveIntentFirstContext({
        controllerHome,
        query: '继续推进 Avela Duo sync 修复',
        authorizedRepositories: [{ repositoryId: 'repo_avela', displayName: 'Avela', enabled: true }],
      });
      expect(ctx.entityResolution.mode).toBe('intent_resolved');
      expect(ctx.entityResolution.resolved?.projectId).toBe('proj-avela');
      expect(ctx.items.length).toBeGreaterThan(0);

      const unifiedAvelaCmd = reconcileAndDispatchBotCommand({
        utterance: '继续推进 Avela Duo sync 修复',
        controllerHome,
        authorizedRepositories: [{ repositoryId: 'repo_avela', displayName: 'Avela', enabled: true }],
        projects: [
          {
            projectId: 'proj-avela',
            displayName: 'Avela',
            aliases: ['药准时', 'avela'],
            authority: avelaCmd.authority!,
            reconcileTarget: {
              targetId: 'avela-1.0.6',
              title: 'Avela 1.0.6 Frozen Release',
              mode: 'frozen_release',
              frozen: true,
              authorityInput: {
                projectId: 'proj-avela',
                anchorRef: 'REQ-AVELA-IOS-IPHONE-DUO-20261110',
                ledgerPaths: ['docs/testing/ios-1.0.6-release-regression-ledger.md'],
              },
              markdownLedgers: [
                {
                  markdown: avelaLedger,
                  sourcePath: 'docs/testing/ios-1.0.6-release-regression-ledger.md',
                },
              ],
            },
          },
        ],
      });
      expect(unifiedAvelaCmd.intentContext?.advisoryOnly).toBe(true);
      expect(unifiedAvelaCmd.intentContext?.entityResolution.mode).toBe('intent_resolved');
      expect(unifiedAvelaCmd.intentContext?.layered.knowledge.length).toBeGreaterThan(0);

      // 3. #718 Event ingress (mail + non-mail) merged with direct client signals into Inbox
      createEventRule(controllerHome, {
        schemaVersion: 1,
        ruleId: 'rule-mail-appstore',
        revision: 1,
        enabled: true,
        trigger: { sources: ['agentmail.watch'], providers: ['agentmail'] },
        condition: { kind: 'fact', key: 'mail.sender_domain', operator: 'equals', value: 'apple.com' },
        routing: 'all_matching',
        routes: [
          {
            routeId: 'route-mail-notify',
            action: {
              actionRef: 'notification.owner',
              inputs: { message: { kind: 'fact', key: 'mail.subject' } },
            },
          },
        ],
        failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
      });

      createEventRule(controllerHome, {
        schemaVersion: 1,
        ruleId: 'rule-gh-p0',
        revision: 1,
        enabled: true,
        trigger: { sources: ['github.issue_watch'], providers: ['github'] },
        condition: { kind: 'fact', key: 'issue.priority', operator: 'equals', value: 'P0' },
        routing: 'all_matching',
        routes: [
          {
            routeId: 'route-gh-notify',
            action: {
              actionRef: 'notification.owner',
              inputs: { message: { kind: 'fact', key: 'issue.title' } },
            },
          },
        ],
        failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
      });

      const mailEvent = createEventEnvelope({
        eventId: 'evt-mail-106',
        source: 'agentmail.watch',
        provider: 'agentmail',
        eventType: 'mail.received',
        occurredAt: '2026-12-10T18:00:00.000Z',
        receivedAt: '2026-12-10T18:00:01.000Z',
        scope: { kind: 'repository', id: 'scope-avela' },
        subject: { kind: 'mail.message', id: 'msg-106' },
        idempotencyKey: 'mail:106:1',
        payloadRef: makePayloadRef('forge://events/mail/106'),
      });

      const issueEvent = createEventEnvelope({
        eventId: 'evt-gh-37',
        source: 'github.issue_watch',
        provider: 'github',
        eventType: 'github.issue.opened',
        occurredAt: '2026-12-10T18:05:00.000Z',
        receivedAt: '2026-12-10T18:05:01.000Z',
        scope: { kind: 'repository', id: 'scope-leafspan' },
        subject: { kind: 'github.issue', id: '37' },
        idempotencyKey: 'gh:37:open',
        payloadRef: makePayloadRef('forge://events/gh/37'),
      });

      const mailRes = await processEventIngressWithRules({
        controllerHome,
        event: mailEvent,
        evaluationContext: { facts: { 'mail.sender_domain': 'apple.com', 'mail.subject': 'App Review feedback' } },
      });
      const issueRes = await processEventIngressWithRules({
        controllerHome,
        event: issueEvent,
        evaluationContext: { facts: { 'issue.priority': 'P0', 'issue.title': 'Offline queue acceptance' } },
      });

      const unifiedInbox = mergeClientSignalsAndEventIngressToInbox({
        eventIngressResults: [mailRes, issueRes],
        projectIdByScopeId: {
          'scope-avela': 'proj-avela',
          'scope-leafspan': 'proj-leafspan',
        },
        signalEvents: [
          {
            eventId: 'sig-noise-1',
            kind: 'tool_log',
            taskRef: 'run:avela-1',
            title: 'Verbose log',
            summary: 'should be filtered',
            timestamp: '2026-12-10T18:06:00.000Z',
          },
          {
            eventId: 'sig-delivery-1',
            kind: 'delivery',
            taskRef: 'req:REQ-AVELA-IOS-IPHONE-DUO-20261110',
            projectId: 'proj-avela',
            title: 'Avela 1.0.6 check',
            summary: 'Secret guard token=sk-live-secret-should-scrub-123456',
            timestamp: '2026-12-10T18:07:00.000Z',
          },
        ],
      });

      expect(unifiedInbox.inboxItems.length).toBeGreaterThanOrEqual(3);
      const serialized = JSON.stringify(unifiedInbox);
      expect(serialized).not.toContain('sk-live-secret-should-scrub-123456');
      expect(serialized).not.toContain('Verbose log');

      // 4. Activity & Project bidirectional projection consistency
      const projection = projectActivityAndProjects([
        {
          requirementId: 'REQ-AVELA-IOS-IPHONE-DUO-20261110',
          projectId: 'proj-avela',
          projectDisplayName: 'Avela',
          title: 'Avela 1.0.6 Frozen Release',
          status: 'in_progress',
          deliveryResolution: avelaCmd.deliveryResolution,
          updatedAt: '2026-12-10T18:07:00.000Z',
        },
      ]);
      expect(projection.projects[0]?.projectId).toBe('proj-avela');
      expect(projection.activity[0]?.taskRef).toContain('REQ-AVELA-IOS-IPHONE-DUO-20261110');
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });
});
