import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventEnvelope } from '../../packages/kernel/events';
import { agentMailWatchEventAdapter } from '../../src/runtime/events/adapters/agentmail-watch';
import { githubIssueWatchEventAdapter } from '../../src/runtime/events/adapters/github-issue-watch';
import {
  acknowledgeEventIngress,
  markEventIngressReconcileRequired,
  recordEventIngress,
} from '../../src/runtime/events/event-ingress-receipt';
import { processEventIngressWithRules } from '../../src/runtime/events/event-ingress-pipeline';
import { createEventActionDefinition } from '../../src/runtime/events/event-action-registry-store';
import { createEventRule } from '../../src/runtime/events/event-rule-store';
import { ingestAndProcessPluginEventObservation } from '../../src/runtime/events/plugin-event-ingress';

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

  test('normalizes real mail and non-mail adapters through same pipeline with late event, replay, and lost ACK reconciliation safety', async () => {
    const controllerHome = home();

    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-adapter-mail',
      revision: 1,
      enabled: true,
      trigger: { sources: ['agentmail.watch'], providers: ['agentmail'] },
      condition: { kind: 'fact', key: 'mail.sender_domain', operator: 'equals', value: 'apple.com' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-mail-inbox',
          action: { actionRef: 'notification.owner', inputs: { message: { kind: 'fact', key: 'mail.sender_domain' } } },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-adapter-gh',
      revision: 1,
      enabled: true,
      trigger: { sources: ['github.issue_watch'], providers: ['github'] },
      condition: { kind: 'fact', key: 'issue.number', operator: 'equals', value: 718 },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-gh-inbox',
          action: { actionRef: 'notification.owner', inputs: { message: { kind: 'fact', key: 'issue.title' } } },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    const [mailEnvelope] = agentMailWatchEventAdapter.normalize(
      {
        source: 'mail.watch.matched',
        event_id: 'am-evt-1001',
        observed_at: '2026-12-10T09:00:00.000Z',
        ref: {
          provider: 'agentmail',
          account_id: '11111111-1111-4111-8111-111111111111',
          provider_message_id: 'msg-apple-1001',
        },
        summary: {
          rule_id: '22222222-2222-4222-8222-222222222222',
          sender_email: 'review@apple.com',
        },
      },
      { receivedAt: '2026-12-10T09:00:02.000Z' },
    );

    const [lateGhEnvelope] = githubIssueWatchEventAdapter.normalize(
      {
        repository: 'moretea-labs/forge',
        scheduleId: 'sch-gh-718',
        occurrenceId: 'occ-1',
        changedOpenIssues: [
          {
            number: 718,
            title: 'Forge Event-Driven Automation',
            state: 'open',
            updatedAt: '2026-12-10T08:30:00.000Z', // late/earlier occurredAt than mail event
            url: 'https://github.com/moretea-labs/forge/issues/718',
          },
        ],
      },
      { receivedAt: '2026-12-10T09:01:00.000Z' },
    );

    const mailOutcome = await processEventIngressWithRules({
      controllerHome,
      event: mailEnvelope!,
      evaluationContext: { facts: { 'mail.sender_domain': 'apple.com' } },
    });
    expect(mailOutcome.receiptKind).toBe('received');
    expect(mailOutcome.trace.matchedRules[0]?.ruleRevision).toBe(1);

    const ghOutcome = await processEventIngressWithRules({
      controllerHome,
      event: lateGhEnvelope!,
      evaluationContext: { facts: { 'issue.number': 718, 'issue.title': 'Forge Event-Driven Automation' } },
    });
    expect(ghOutcome.receiptKind).toBe('received');
    expect(ghOutcome.trace.matchedRules[0]?.ruleRevision).toBe(1);

    // Simulated disconnect/restart + lost ACK: a fresh in-flight receipt ('received') is marked
    // reconcile_required before ACK completes, replayed once, acknowledged, and replayed again.
    const inflightEnvelope = createEventEnvelope({
      eventId: 'evt-reconcile-inflight-1',
      source: 'mail.watch.matched',
      provider: 'agentmail',
      eventType: 'mail.message.matched',
      occurredAt: '2026-12-10T09:02:00.000Z',
      receivedAt: '2026-12-10T09:02:01.000Z',
      scope: { kind: 'workspace', id: 'ws-local-718' },
      subject: { kind: 'mail.message', id: 'msg-reconcile-1001' },
      idempotencyKey: 'mail-reconcile-1001',
      payloadRef: {
        store: 'forge',
        key: 'forge://events/mail-reconcile-1001',
        mediaType: 'application/json',
        schemaVersion: 1,
        digest: { algorithm: 'sha256', value: 'e'.repeat(64), bytes: 64 },
      },
    });
    const inflightIngress = recordEventIngress(controllerHome, inflightEnvelope);
    expect(inflightIngress.kind).toBe('received');
    expect(inflightIngress.record.value.state).toBe('received');

    const reconcileHeld = markEventIngressReconcileRequired(
      controllerHome,
      inflightIngress.record.key,
      inflightIngress.record.revision,
    );
    expect(reconcileHeld.value.state).toBe('reconcile_required');

    const replayDuringReconcile = await processEventIngressWithRules({
      controllerHome,
      event: { ...inflightEnvelope, receivedAt: '2026-12-10T09:05:00.000Z' },
    });
    expect(replayDuringReconcile.receiptKind).toBe('duplicate');
    expect(replayDuringReconcile.reconcileRequired).toBe(true);
    expect(replayDuringReconcile.metrics.modelCallCount).toBe(0);

    const acked = acknowledgeEventIngress(controllerHome, reconcileHeld.key, reconcileHeld.revision);
    expect(acked.value.state).toBe('acknowledged');

    const replayAfterAck = await processEventIngressWithRules({
      controllerHome,
      event: { ...inflightEnvelope, receivedAt: '2026-12-10T09:06:00.000Z' },
    });
    expect(replayAfterAck.receiptKind).toBe('duplicate');
    expect(replayAfterAck.reconcileRequired).toBe(false);
    expect(replayAfterAck.receipt.value.state).toBe('acknowledged');
  });

  test('recovers crash after received insert before dispatch (received != completed) without dropping event', async () => {
    const controllerHome = home();

    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-crash-recovery-718',
      revision: 1,
      enabled: true,
      trigger: { sources: ['agentmail.watch'], providers: ['agentmail'] },
      condition: { kind: 'fact', key: 'mail.sender_domain', operator: 'equals', value: 'apple.com' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-crash-notify',
          action: { actionRef: 'notification.owner', inputs: { message: { kind: 'fact', key: 'mail.subject' } } },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    const event = createEventEnvelope({
      eventId: 'evt-crash-after-insert-1',
      source: 'agentmail.watch',
      provider: 'agentmail',
      eventType: 'mail.received',
      occurredAt: '2026-12-10T10:00:00.000Z',
      receivedAt: '2026-12-10T10:00:01.000Z',
      scope: { kind: 'account', id: 'ops@moretea-lab.tech' },
      subject: { kind: 'mail.message', id: 'msg-crash-001' },
      idempotencyKey: 'mail-crash-001',
      payloadRef: {
        store: 'forge',
        key: 'forge://events/mail-crash-001',
        mediaType: 'application/json',
        schemaVersion: 1,
        digest: { algorithm: 'sha256', value: 'd'.repeat(64), bytes: 64 },
      },
    });

    // Simulate crash immediately after recordEventIngress persists 'received' before rule eval/dispatch.
    const preInserted = recordEventIngress(controllerHome, event);
    expect(preInserted.kind).toBe('received');
    expect(preInserted.record.value.state).toBe('received');

    // Re-delivery MUST recover and execute rules instead of short-circuiting as duplicate.
    const recovered = await processEventIngressWithRules({
      controllerHome,
      event: { ...event, receivedAt: '2026-12-10T10:01:00.000Z' },
      evaluationContext: { facts: { 'mail.sender_domain': 'apple.com', 'mail.subject': 'Recovered Mail' } },
    });
    expect(recovered.receiptKind).toBe('recovered');
    expect(recovered.matchedRuleCount).toBe(1);
    expect(recovered.receipt.value.state).toBe('acknowledged');
    expect(recovered.trace.matchedRules[0]?.ruleId).toBe('rule-crash-recovery-718');
    expect(recovered.metrics.modelCallCount).toBe(0);

    // Subsequent replay after ACK must short-circuit as duplicate with zero model calls.
    const replay = await processEventIngressWithRules({
      controllerHome,
      event: { ...event, receivedAt: '2026-12-10T10:02:00.000Z' },
      evaluationContext: { facts: { 'mail.sender_domain': 'apple.com', 'mail.subject': 'Recovered Mail' } },
    });
    expect(replay.receiptKind).toBe('duplicate');
    expect(replay.matchedRuleCount).toBe(0);
    expect(replay.receipt.value.state).toBe('acknowledged');
    expect(replay.metrics.modelCallCount).toBe(0);
  });

  test('converges plugin adapters through ingestAndProcessPluginEventObservation with zero idle model calls', async () => {
    const controllerHome = home();

    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-plugin-converged-mail',
      revision: 1,
      enabled: true,
      trigger: { sources: ['agentmail.watch'], providers: ['agentmail'] },
      condition: { kind: 'fact', key: 'mail.sender_domain', operator: 'equals', value: 'apple.com' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-plugin-mail',
          action: { actionRef: 'notification.owner', inputs: { message: { kind: 'fact', key: 'mail.sender_domain' } } },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    const first = await ingestAndProcessPluginEventObservation({
      controllerHome,
      adapter: agentMailWatchEventAdapter,
      observation: {
        source: 'mail.watch.matched',
        event_id: 'am-converged-1',
        observed_at: '2026-12-10T10:10:00.000Z',
        ref: {
          provider: 'agentmail',
          account_id: '11111111-1111-4111-8111-111111111111',
          provider_message_id: 'msg-converged-1',
        },
        summary: {
          rule_id: '22222222-2222-4222-8222-222222222222',
          sender_email: 'review@apple.com',
        },
      },
      receivedAt: '2026-12-10T10:10:01.000Z',
      scopeKey: 'mail:ops',
      evaluationContext: { facts: { 'mail.sender_domain': 'apple.com' } },
    });

    expect(first.ingested).toHaveLength(1);
    expect(first.ingested[0]?.value.state).toBe('acknowledged');
    expect(first.pipelineResults).toHaveLength(1);
    expect(first.pipelineResults[0]?.matchedRuleCount).toBe(1);
    expect(first.requiresModelWakeup).toBe(false);

    const replay = await ingestAndProcessPluginEventObservation({
      controllerHome,
      adapter: agentMailWatchEventAdapter,
      observation: {
        source: 'mail.watch.matched',
        event_id: 'am-converged-1',
        observed_at: '2026-12-10T10:10:00.000Z',
        ref: {
          provider: 'agentmail',
          account_id: '11111111-1111-4111-8111-111111111111',
          provider_message_id: 'msg-converged-1',
        },
        summary: {
          rule_id: '22222222-2222-4222-8222-222222222222',
          sender_email: 'review@apple.com',
        },
      },
      receivedAt: '2026-12-10T10:11:00.000Z',
      scopeKey: 'mail:ops',
      evaluationContext: { facts: { 'mail.sender_domain': 'apple.com' } },
    });

    expect(replay.ingested).toHaveLength(0);
    expect(replay.duplicates).toHaveLength(1);
    expect(replay.skippedUnchanged).toBe(true);
    expect(replay.requiresModelWakeup).toBe(false);
  });

  test('deduplicates concurrent ingress calls on received state with single dispatch admission (#718 A38)', async () => {
    const controllerHome = home();

    createEventActionDefinition(controllerHome, {
      schemaVersion: 1,
      actionRef: 'capability.notify.concurrent',
      revision: 1,
      enabled: true,
      handler: { kind: 'capability', capabilityId: 'plugin.agentmail.send_message' },
      authorization: { risk: 'read', requiresApproval: false },
    });

    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-concurrent-718',
      revision: 1,
      enabled: true,
      trigger: { sources: ['agentmail.watch'], providers: ['agentmail'] },
      condition: { kind: 'fact', key: 'mail.sender_domain', operator: 'equals', value: 'apple.com' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-concurrent-1',
          action: {
            actionRef: 'capability.notify.concurrent',
            inputs: { message: { kind: 'fact', key: 'mail.subject' } },
          },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    const event = createEventEnvelope({
      eventId: 'evt-concurrent-1',
      source: 'agentmail.watch',
      provider: 'agentmail',
      eventType: 'mail.received',
      occurredAt: '2026-12-11T08:00:00.000Z',
      receivedAt: '2026-12-11T08:00:01.000Z',
      scope: { kind: 'account', id: 'ops@moretea-lab.tech' },
      subject: { kind: 'mail.message', id: 'msg-concurrent-1' },
      idempotencyKey: 'mail-concurrent-001',
      payloadRef: {
        store: 'forge',
        key: 'forge://events/mail-concurrent-001',
        mediaType: 'application/json',
        schemaVersion: 1,
        digest: { algorithm: 'sha256', value: 'f'.repeat(64), bytes: 64 },
      },
    });

    const [first, second] = await Promise.all([
      processEventIngressWithRules({
        controllerHome,
        event,
        evaluationContext: { facts: { 'mail.sender_domain': 'apple.com', 'mail.subject': 'Concurrent test' } },
      }),
      processEventIngressWithRules({
        controllerHome,
        event: { ...event, receivedAt: '2026-12-11T08:00:01.050Z' },
        evaluationContext: { facts: { 'mail.sender_domain': 'apple.com', 'mail.subject': 'Concurrent test' } },
      }),
    ]);

    const kinds = [first.receiptKind, second.receiptKind].sort();
    expect(kinds).toEqual(['duplicate', 'received']);
    const primary = first.receiptKind === 'received' ? first : second;
    const dup = first.receiptKind === 'duplicate' ? first : second;
    expect(primary.matchedRuleCount).toBe(1);
    expect(dup.matchedRuleCount).toBe(0);
    expect(dup.metrics.modelCallCount).toBe(0);
    expect(dup.metrics.workflowDispatchCount).toBe(0);
  });

  test('holds unconnected capability/emit_event dispatches as reconcile_required instead of acknowledging (#718 A37)', async () => {
    const controllerHome = home();

    createEventActionDefinition(controllerHome, {
      schemaVersion: 1,
      actionRef: 'capability.unconnected',
      revision: 1,
      enabled: true,
      handler: { kind: 'capability', capabilityId: 'plugin.github.add_comment' },
      inputContract: { body: { type: 'string', required: true } },
      authorization: { risk: 'read', requiresApproval: false },
    });

    createEventActionDefinition(controllerHome, {
      schemaVersion: 1,
      actionRef: 'emit.unconnected',
      revision: 1,
      enabled: true,
      handler: { kind: 'emit_event', source: 'forge.internal', eventType: 'issue.triaged' },
      inputContract: { issue: { type: 'string', required: true } },
      authorization: { risk: 'read', requiresApproval: false },
    });

    createEventRule(controllerHome, {
      schemaVersion: 1,
      ruleId: 'rule-unconnected-owners',
      revision: 1,
      enabled: true,
      trigger: { sources: ['github.issue_watch'], providers: ['github'] },
      condition: { kind: 'fact', key: 'issue.priority', operator: 'equals', value: 'P0' },
      routing: 'all_matching',
      routes: [
        {
          routeId: 'route-cap',
          action: { actionRef: 'capability.unconnected', inputs: { body: { kind: 'fact', key: 'issue.title' } } },
        },
        {
          routeId: 'route-emit',
          action: { actionRef: 'emit.unconnected', inputs: { issue: { kind: 'fact', key: 'issue.title' } } },
        },
      ],
      failure: { onConditionError: 'hold', onRouteError: 'quarantine' },
    });

    const event = createEventEnvelope({
      eventId: 'evt-unconnected-1',
      source: 'github.issue_watch',
      provider: 'github',
      eventType: 'github.issue.opened',
      occurredAt: '2026-12-11T08:05:00.000Z',
      receivedAt: '2026-12-11T08:05:01.000Z',
      scope: { kind: 'repository', id: 'moretea-labs/forge' },
      subject: { kind: 'github.issue', id: '718' },
      idempotencyKey: 'gh-unconnected-718',
      payloadRef: {
        store: 'forge',
        key: 'forge://events/gh-unconnected-718',
        mediaType: 'application/json',
        schemaVersion: 1,
        digest: { algorithm: 'sha256', value: 'a'.repeat(64), bytes: 64 },
      },
    });

    const outcome = await processEventIngressWithRules({
      controllerHome,
      event,
      evaluationContext: { facts: { 'issue.priority': 'P0', 'issue.title': 'Unconnected test' } },
    });

    expect(outcome.reconcileRequired).toBe(true);
    expect(outcome.receipt.value.state).toBe('reconcile_required');
    expect(outcome.trace.dispatches).toHaveLength(2);
    expect(outcome.trace.dispatches[0]?.status).toBe('reconcile_required:EVENT_CAPABILITY_DISPATCH_NOT_CONNECTED');
    expect(outcome.trace.dispatches[0]?.readiness).toBe('blocked');
    expect(outcome.trace.dispatches[1]?.status).toBe('reconcile_required:EVENT_EMIT_EVENT_DISPATCH_NOT_CONNECTED');
    expect(outcome.trace.dispatches[1]?.readiness).toBe('blocked');
  });
});
