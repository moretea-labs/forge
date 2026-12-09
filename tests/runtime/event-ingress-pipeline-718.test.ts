import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventEnvelope } from '../../packages/kernel/events';
import { processEventIngressWithRules } from '../../src/runtime/events/event-ingress-pipeline';
import { createEventRule } from '../../src/runtime/events/event-rule-store';

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-718-pipeline-'));
  roots.push(dir);
  return dir;
}

describe('Event-driven automation ingress pipeline (#718)', () => {
  test('acknowledges unmatched events with zero model calls, emits trace/metrics, and deduplicates replays', async () => {
    const controllerHome = home();
    const event = createEventEnvelope({
      eventId: 'evt-unmatched-1',
      source: 'github.issue_watch',
      provider: 'github',
      eventType: 'github.issue.open_changed',
      occurredAt: '2026-12-07T08:00:00.000Z',
      receivedAt: '2026-12-07T08:00:01.000Z',
      scope: { kind: 'repository', id: 'moretea-labs/forge' },
      subject: { kind: 'github.issue', id: '718' },
      idempotencyKey: 'gh-718-watch-1',
      payloadRef: {
        store: 'forge',
        key: 'forge://events/718/1',
        mediaType: 'application/json',
        schemaVersion: 1,
        digest: { algorithm: 'sha256', value: 'b'.repeat(64), bytes: 64 },
      },
    });

    const first = await processEventIngressWithRules({ controllerHome, event });
    expect(first.receiptKind).toBe('received');
    expect(first.receipt.value.state).toBe('acknowledged');
    expect(first.matchedRuleCount).toBe(0);
    expect(first.requiresModelCall).toBe(false);
    expect(first.trace.eventId).toBe('evt-unmatched-1');
    expect(first.trace.matchedRules).toEqual([]);
    expect(first.metrics.modelCallCount).toBe(0);
    expect(first.metrics.totalTokens).toBe(0);
    expect(first.metrics.totalLatencyMs).toBeGreaterThanOrEqual(0);

    const replay = await processEventIngressWithRules({ controllerHome, event });
    expect(replay.receiptKind).toBe('duplicate');
    expect(replay.receipt.value.state).toBe('acknowledged');
    expect(replay.requiresModelCall).toBe(false);
    expect(replay.metrics.modelCallCount).toBe(0);
    expect(replay.metrics.ruleEvalLatencyMs).toBe(0);
  });

  test('traces both mail and non-mail events through rule revision to inbox result ref with latency/call/token metrics', async () => {
    const controllerHome = home();

    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-mail-apple-review',
      revision: 1,
      enabled: true,
      trigger: { sources: ['agentmail.watch'], providers: ['agentmail'] },
      condition: { kind: 'fact', key: 'mail.sender_domain', operator: 'equals', value: 'apple.com' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-notify-owner',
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
      ruleId: 'rule-gh-p0-alert',
      revision: 1,
      enabled: true,
      trigger: { sources: ['github.issue_watch'], providers: ['github'] },
      condition: { kind: 'fact', key: 'issue.priority', operator: 'equals', value: 'P0' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-p0-triage',
          action: {
            actionRef: 'notification.owner',
            inputs: { message: { kind: 'fact', key: 'issue.title' } },
          },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    const mailEvent = createEventEnvelope({
      eventId: 'evt-mail-apple-1',
      source: 'agentmail.watch',
      provider: 'agentmail',
      eventType: 'mail.received',
      correlationId: 'corr-mail-718',
      occurredAt: '2026-12-09T10:00:00.000Z',
      receivedAt: '2026-12-09T10:00:01.000Z',
      scope: { kind: 'account', id: 'ops@moretea-lab.tech' },
      subject: { kind: 'mail.message', id: 'msg-001' },
      idempotencyKey: 'mail-apple-001',
      payloadRef: {
        store: 'forge',
        key: 'forge://events/mail/001',
        mediaType: 'application/json',
        schemaVersion: 1,
        digest: { algorithm: 'sha256', value: 'a'.repeat(64), bytes: 128 },
      },
    });

    const mailResult = await processEventIngressWithRules({
      controllerHome,
      event: mailEvent,
      evaluationContext: {
        facts: {
          'mail.sender_domain': 'apple.com',
          'mail.subject': 'App Store Review Approved',
        },
      },
    });

    expect(mailResult.matchedRuleCount).toBe(1);
    expect(mailResult.trace.eventId).toBe('evt-mail-apple-1');
    expect(mailResult.trace.correlationId).toBe('corr-mail-718');
    expect(mailResult.trace.matchedRules).toEqual([
      {
        ruleId: 'rule-mail-apple-review',
        ruleRevision: 1,
        routeIds: ['route-notify-owner'],
        actionRefs: ['notification.owner'],
      },
    ]);
    expect(mailResult.trace.dispatches).toHaveLength(1);
    expect(mailResult.trace.dispatches[0]?.inboxResultRef).toContain('inbox:event:evt-mail-apple-1:');
    expect(mailResult.metrics.modelCallCount).toBe(0);
    expect(mailResult.metrics.totalTokens).toBe(0);
    expect(mailResult.metrics.ruleEvalLatencyMs).toBeGreaterThanOrEqual(0);
    expect(mailResult.metrics.totalLatencyMs).toBeGreaterThanOrEqual(0);

    const ghEvent = createEventEnvelope({
      eventId: 'evt-gh-p0-1',
      source: 'github.issue_watch',
      provider: 'github',
      eventType: 'github.issue.labeled',
      occurredAt: '2026-12-09T10:05:00.000Z',
      receivedAt: '2026-12-09T10:05:01.000Z',
      scope: { kind: 'repository', id: 'moretea-labs/forge' },
      subject: { kind: 'github.issue', id: '718' },
      idempotencyKey: 'gh-p0-001',
      payloadRef: {
        store: 'forge',
        key: 'forge://events/gh/001',
        mediaType: 'application/json',
        schemaVersion: 1,
        digest: { algorithm: 'sha256', value: 'c'.repeat(64), bytes: 128 },
      },
    });

    const ghResult = await processEventIngressWithRules({
      controllerHome,
      event: ghEvent,
      evaluationContext: {
        facts: {
          'issue.priority': 'P0',
          'issue.title': 'Release blocker',
        },
      },
    });

    expect(ghResult.matchedRuleCount).toBe(1);
    expect(ghResult.trace.matchedRules[0]?.ruleId).toBe('rule-gh-p0-alert');
    expect(ghResult.trace.matchedRules[0]?.ruleRevision).toBe(1);
    expect(ghResult.trace.dispatches[0]?.inboxResultRef).toContain('inbox:event:evt-gh-p0-1:');
    expect(ghResult.metrics.modelCallCount).toBe(0);
    expect(ghResult.metrics.totalTokens).toBe(0);
  });
});
