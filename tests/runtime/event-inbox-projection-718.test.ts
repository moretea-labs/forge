import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventEnvelope } from '../../packages/kernel/events';
import { projectEventIngressToClientInbox } from '../../src/runtime/events/event-inbox-projection';
import { processEventIngressWithRules } from '../../src/runtime/events/event-ingress-pipeline';
import { createEventRule } from '../../src/runtime/events/event-rule-store';

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-718-inbox-'));
  roots.push(dir);
  return dir;
}

function makePayloadRef(key: string) {
  return {
    store: 'forge' as const,
    key,
    mediaType: 'application/json' as const,
    schemaVersion: 1 as const,
    digest: { algorithm: 'sha256' as const, value: 'a'.repeat(64), bytes: 64 },
  };
}

describe('Event Ingress -> Client/Inbox Traceable & Credential-Safe Projection (#718 / #743)', () => {
  test('projects both mail and non-mail events with rule revision & metrics while suppressing unmatched noise and duplicates', async () => {
    const controllerHome = makeHome();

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
      eventId: 'evt-mail-1',
      source: 'agentmail.watch',
      provider: 'agentmail',
      eventType: 'mail.received',
      occurredAt: '2026-12-10T10:00:00.000Z',
      receivedAt: '2026-12-10T10:00:01.000Z',
      scope: { kind: 'repository', id: 'moretea-labs/forge' },
      subject: { kind: 'mail.message', id: 'msg-1' },
      idempotencyKey: 'mail-apple-1',
      payloadRef: makePayloadRef('forge://events/mail/1'),
    });

    const ghEvent = createEventEnvelope({
      eventId: 'evt-gh-1',
      source: 'github.issue_watch',
      provider: 'github',
      eventType: 'github.issue.opened',
      occurredAt: '2026-12-10T10:01:00.000Z',
      receivedAt: '2026-12-10T10:01:01.000Z',
      scope: { kind: 'repository', id: 'moretea-labs/forge' },
      subject: { kind: 'github.issue', id: '718' },
      idempotencyKey: 'gh-issue-718-1',
      payloadRef: makePayloadRef('forge://events/gh/1'),
    });

    const noiseEvent = createEventEnvelope({
      eventId: 'evt-noise-1',
      source: 'github.issue_watch',
      provider: 'github',
      eventType: 'github.issue.labeled',
      occurredAt: '2026-12-10T10:02:00.000Z',
      receivedAt: '2026-12-10T10:02:01.000Z',
      scope: { kind: 'repository', id: 'moretea-labs/forge' },
      subject: { kind: 'github.issue', id: '999' },
      idempotencyKey: 'gh-noise-999',
      payloadRef: makePayloadRef('forge://events/gh/noise'),
    });

    const mailRes = await processEventIngressWithRules({
      controllerHome,
      event: mailEvent,
      evaluationContext: { facts: { 'mail.sender_domain': 'apple.com', 'mail.subject': 'App Store Review Approved' } },
    });
    const mailDup = await processEventIngressWithRules({
      controllerHome,
      event: mailEvent,
      evaluationContext: { facts: { 'mail.sender_domain': 'apple.com', 'mail.subject': 'App Store Review Approved' } },
    });
    const ghRes = await processEventIngressWithRules({
      controllerHome,
      event: ghEvent,
      evaluationContext: { facts: { 'issue.priority': 'P0', 'issue.title': 'Event Inbox traceability' } },
    });
    const noiseRes = await processEventIngressWithRules({
      controllerHome,
      event: noiseEvent,
      evaluationContext: { facts: { 'issue.priority': 'P2' } },
    });

    const projection = projectEventIngressToClientInbox([mailRes, mailDup, ghRes, noiseRes]);

    expect(projection.suppressedNoiseCount).toBe(2); // duplicate + unmatched noise
    expect(projection.inboxItems).toHaveLength(2);
    expect(projection.traceAudit).toHaveLength(2);

    const mailAudit = projection.traceAudit.find((a) => a.eventId === 'evt-mail-1')!;
    expect(mailAudit.ruleId).toBe('rule-mail-appstore');
    expect(mailAudit.ruleRevision).toBe(1);
    expect(mailAudit.modelCallCount).toBe(0);
    expect(mailAudit.totalTokens).toBe(0);
    expect(mailAudit.totalLatencyMs).toBeGreaterThanOrEqual(0);

    const ghAudit = projection.traceAudit.find((a) => a.eventId === 'evt-gh-1')!;
    expect(ghAudit.ruleId).toBe('rule-gh-p0');
    expect(ghAudit.ruleRevision).toBe(1);
    expect(ghAudit.inboxResultRef).toContain('inbox:event:evt-gh-1');
  });

  test('surfaces reconcile_required failures in Inbox and scrubs credential-like strings (#288 safety)', async () => {
    const controllerHome = makeHome();
    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-deploy-secret-test',
      revision: 1,
      enabled: true,
      trigger: { sources: ['plugin.webhook'], providers: ['vercel'] },
      condition: { kind: 'fact', key: 'deploy.status', operator: 'equals', value: 'failed' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-reconcile',
          action: {
            actionRef: 'notification.owner',
            inputs: { message: { kind: 'fact', key: 'deploy.error' } },
          },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    const evt = createEventEnvelope({
      eventId: 'evt-secret-1',
      source: 'plugin.webhook',
      provider: 'vercel',
      eventType: 'deploy.failed',
      occurredAt: '2026-12-10T10:10:00.000Z',
      receivedAt: '2026-12-10T10:10:01.000Z',
      scope: { kind: 'repository', id: 'moretea-labs/forge' },
      subject: { kind: 'deploy', id: 'dpl-1' },
      idempotencyKey: 'vercel-dpl-1',
      payloadRef: makePayloadRef('forge://events/vercel/1'),
    });

    const res = await processEventIngressWithRules({
      controllerHome,
      event: evt,
      evaluationContext: { facts: { 'deploy.status': 'failed', 'deploy.error': 'deploy failed' } },
    });

    // Simulate a reconcile_required dispatch whose error string accidentally contained a token
    res.trace.dispatches[0]!.status = 'reconcile_required:Bearer super_secret_token_999999';
    const projection = projectEventIngressToClientInbox([res]);

    expect(projection.inboxItems).toHaveLength(1);
    expect(projection.inboxItems[0]!.category).toBe('failure');
    expect(projection.inboxItems[0]!.actionRequired).toBe('Reconcile event dispatch state before replay');
    expect(projection.inboxItems[0]!.summary).toContain('[REDACTED_CREDENTIAL]');
    expect(projection.inboxItems[0]!.summary).not.toContain('super_secret_token_999999');
  });

  test('suppresses non-executed planned dispatches instead of projecting fake delivery items (#718 A39)', async () => {
    const controllerHome = makeHome();
    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-planned-suppression',
      revision: 1,
      enabled: true,
      trigger: { sources: ['github.issue_watch'], providers: ['github'] },
      condition: { kind: 'fact', key: 'issue.priority', operator: 'equals', value: 'P0' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-planned-check',
          action: { actionRef: 'notification.owner', inputs: { message: { kind: 'fact', key: 'issue.title' } } },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    const evt = createEventEnvelope({
      eventId: 'evt-planned-only-1',
      source: 'github.issue_watch',
      provider: 'github',
      eventType: 'github.issue.opened',
      occurredAt: '2026-12-11T08:10:00.000Z',
      receivedAt: '2026-12-11T08:10:01.000Z',
      scope: { kind: 'repository', id: 'moretea-labs/forge' },
      subject: { kind: 'github.issue', id: '718' },
      idempotencyKey: 'gh-planned-only-1',
      payloadRef: makePayloadRef('forge://events/gh/planned-only'),
    });

    const res = await processEventIngressWithRules({
      controllerHome,
      event: evt,
      evaluationContext: { facts: { 'issue.priority': 'P0', 'issue.title': 'Planned suppression check' } },
    });

    // Simulate a legacy/non-executed 'planned' dispatch entry and an actual 'succeeded' entry
    res.trace.dispatches = [
      {
        ruleId: 'rule-planned-suppression',
        ruleRevision: 1,
        routeId: 'route-planned-check',
        actionRef: 'notification.owner',
        handlerKind: 'capability',
        readiness: 'ready',
        status: 'planned',
        inboxResultRef: 'inbox:event:evt-planned-only-1:route:route-planned-check',
      },
      {
        ruleId: 'rule-planned-suppression',
        ruleRevision: 1,
        routeId: 'route-executed-check',
        actionRef: 'workflow.triage',
        handlerKind: 'workflow',
        readiness: 'ready',
        workflowId: 'wf-triage',
        runId: 'run-triage-1',
        status: 'succeeded',
        inboxResultRef: 'inbox:event:evt-planned-only-1:run:run-triage-1',
      },
    ];

    const projection = projectEventIngressToClientInbox([res]);
    expect(projection.suppressedNoiseCount).toBe(1);
    expect(projection.inboxItems).toHaveLength(1);
    expect(projection.inboxItems[0]!.category).toBe('delivery');
    expect(projection.inboxItems[0]!.navigationRef.activeRunId).toBe('run-triage-1');
  });
});
