import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventEnvelope, type EventEnvelopeV1 } from '../../packages/kernel/events';
import {
  acknowledgeEventIngress,
  eventIngressReceiptId,
  markEventIngressReconcileRequired,
  quarantineEventIngress,
  readEventIngressReceipt,
  recordEventIngress,
} from '../../src/runtime/events/event-ingress-receipt';
import {
  ingestPluginEventObservation,
  readPluginEventCheckpoint,
} from '../../src/runtime/plugins/plugin-event-contract';
import {
  bridgePluginReadinessEventsToIngress,
  pluginReadinessEventAdapter,
} from '../../src/runtime/events/adapters/plugin-readiness-watch';
import {
  recordPluginProbeObservation,
  resetPluginReadinessStateForTests,
} from '../../src/runtime/plugins/readiness';

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function home() {
  const value = mkdtempSync(join(tmpdir(), 'forge-event-ingress-receipt-'));
  roots.push(value);
  return value;
}

function envelope(overrides: Partial<EventEnvelopeV1> = {}): EventEnvelopeV1 {
  return createEventEnvelope({
    eventId: 'mail:1',
    source: 'agentmail.watch',
    provider: 'agentmail',
    eventType: 'mail.watch.matched',
    occurredAt: '2026-12-07T03:00:00.000Z',
    receivedAt: '2026-12-07T03:00:01.000Z',
    scope: { kind: 'account', id: 'mail-a' },
    subject: { kind: 'mail.message', id: 'message-1' },
    correlationId: 'review-case-1',
    idempotencyKey: 'provider-occurrence-1',
    payloadRef: {
      store: 'provider',
      key: 'agentmail://watch-events/1',
      mediaType: 'application/json',
      schemaVersion: 1,
      digest: { algorithm: 'sha256', value: 'a'.repeat(64), bytes: 128 },
    },
    ...overrides,
  });
}

describe('Event ingress receipt', () => {
  test('persists one safe receipt and survives a fresh read', () => {
    const controllerHome = home();
    const event = envelope();
    const first = recordEventIngress(controllerHome, event);

    expect(first.kind).toBe('received');
    expect(first.record.revision).toBe(1);
    expect(first.record.key).toBe(eventIngressReceiptId(event));
    expect(first.record.value.state).toBe('received');
    expect(first.record.value.payloadRef).toEqual(event.payloadRef);
    expect(JSON.stringify(first.record.value)).not.toContain(event.idempotencyKey);

    const reopened = readEventIngressReceipt(controllerHome, first.record.key);
    expect(reopened?.value).toEqual(first.record.value);
    expect(reopened?.revision).toBe(1);
  });

  test('deduplicates a replay without creating a new record revision', () => {
    const controllerHome = home();
    const event = envelope();
    const first = recordEventIngress(controllerHome, event);
    const replay = recordEventIngress(
      controllerHome,
      envelope({ receivedAt: '2026-12-07T03:05:00.000Z' }),
    );

    expect(replay.kind).toBe('duplicate');
    expect(replay.record.key).toBe(first.record.key);
    expect(replay.record.revision).toBe(1);
    expect(replay.record.value.receivedAt).toBe(event.receivedAt);
  });

  test('fails closed when one idempotency identity is reused for different content', () => {
    const controllerHome = home();
    recordEventIngress(controllerHome, envelope());

    expect(() =>
      recordEventIngress(
        controllerHome,
        envelope({
          eventId: 'mail:other',
          payloadRef: {
            store: 'provider',
            key: 'agentmail://watch-events/other',
            mediaType: 'application/json',
            schemaVersion: 1,
            digest: { algorithm: 'sha256', value: 'b'.repeat(64), bytes: 256 },
          },
        }),
      ),
    ).toThrow('EVENT_INGRESS_IDEMPOTENCY_CONFLICT');
  });

  test('isolates the same provider idempotency key across account scope', () => {
    const controllerHome = home();
    const first = recordEventIngress(controllerHome, envelope());
    const second = recordEventIngress(
      controllerHome,
      envelope({
        eventId: 'mail:2',
        scope: { kind: 'account', id: 'mail-b' },
        subject: { kind: 'mail.message', id: 'message-2' },
      }),
    );

    expect(second.kind).toBe('received');
    expect(second.record.key).not.toBe(first.record.key);
  });

  test('acknowledges with CAS and rejects a stale transition', () => {
    const controllerHome = home();
    const first = recordEventIngress(controllerHome, envelope());
    const acknowledged = acknowledgeEventIngress(controllerHome, first.record.key, first.record.revision);

    expect(acknowledged.revision).toBe(2);
    expect(acknowledged.value.state).toBe('acknowledged');
    expect(() => acknowledgeEventIngress(controllerHome, first.record.key, 1)).toThrow(
      'EVENT_INGRESS_RECEIPT_REVISION_CONFLICT',
    );
  });

  test('holds unknown outcomes for reconciliation and can quarantine them', () => {
    const controllerHome = home();
    const first = recordEventIngress(controllerHome, envelope());
    const reconcile = markEventIngressReconcileRequired(controllerHome, first.record.key, first.record.revision);
    const quarantined = quarantineEventIngress(controllerHome, first.record.key, reconcile.revision);

    expect(reconcile.value.state).toBe('reconcile_required');
    expect(quarantined.value.state).toBe('quarantined');
    expect(() => acknowledgeEventIngress(controllerHome, first.record.key, quarantined.revision)).toThrow(
      'EVENT_INGRESS_RECEIPT_TERMINAL',
    );
  });

  test('ingests plugin readiness transitions with scope, filter, dedupe, and checkpointing (#744)', () => {
    resetPluginReadinessStateForTests();
    const controllerHome = home();

    expect(() =>
      ingestPluginEventObservation({
        controllerHome,
        adapter: pluginReadinessEventAdapter,
        observation: {
          pluginId: 'gmail',
          previousProvider: 'ready',
          nextProvider: 'degraded',
          previousResource: 'online',
          nextResource: 'n/a',
          transition: 'degraded',
          observedAt: '2026-12-07T07:00:00.000Z',
          reason: 'Token refresh failed',
        },
        receivedAt: '2026-12-07T07:00:01.000Z',
        scopeKey: 's1',
        requiredScopes: ['plugin.events.read'],
        allowedScopes: [],
      }),
    ).toThrow('PLUGIN_EVENT_SCOPE_DENIED');

    const filtered = ingestPluginEventObservation({
      controllerHome,
      adapter: pluginReadinessEventAdapter,
      observation: {
        pluginId: 'gmail',
        previousProvider: 'ready',
        nextProvider: 'degraded',
        previousResource: 'online',
        nextResource: 'n/a',
        transition: 'degraded',
        observedAt: '2026-12-07T07:00:00.000Z',
        reason: 'Token refresh failed',
      },
      receivedAt: '2026-12-07T07:00:01.000Z',
      scopeKey: 's1',
      cursor: 'c1',
      filterEventTypes: ['plugin.readiness.recovered'],
    });
    expect(filtered.filteredCount).toBe(1);
    expect(filtered.skippedUnchanged).toBe(true);
    expect(filtered.requiresModelWakeup).toBe(false);
    expect(filtered.checkpoint.value.unchangedPollCount).toBe(1);

    const received: string[] = [];
    const unbridge = bridgePluginReadinessEventsToIngress(controllerHome, {
      onIngested: (res) => {
        for (const item of res.ingested) received.push(item.value.eventType);
      },
    });
    try {
      const base = {
        schemaVersion: 1 as const,
        manifestVersion: 1 as const,
        revision: 1,
        pluginId: 'agentmail',
        provider: 'agentmail',
        displayName: 'AgentMail',
        pluginVersion: '1.0.0',
        authority: { strategy: 'derived' as const, duplicateStateAllowed: false as const, sourceOfTruth: ['test'] },
        enabled: true,
        lifecycle: { state: 'enabled' as const },
        health: {
          state: 'error' as const,
          checkedAt: '2026-12-07T07:00:00.000Z',
          ready: false,
          probed: true,
          errors: ['Provider 503'],
          warnings: [],
        },
        permissions: [],
        capabilities: [],
        actions: [],
        updatedAt: '2026-12-07T07:00:00.000Z',
      };
      const t0 = 1_700_000_000_000;
      recordPluginProbeObservation({ scopeKey: 's1', manifest: base, nowMs: t0 });
      recordPluginProbeObservation({
        scopeKey: 's1',
        manifest: {
          ...base,
          health: {
            state: 'ready',
            checkedAt: new Date(t0 + 5_000).toISOString(),
            ready: true,
            probed: true,
            errors: [],
            warnings: [],
          },
        },
        nowMs: t0 + 5_000,
      });
      expect(received).toEqual(['plugin.readiness.degraded', 'plugin.readiness.recovered']);
      const ckpt = readPluginEventCheckpoint(controllerHome, 'plugin.readiness', 'controller:plugin_readiness');
      expect(ckpt?.value.unchangedPollCount).toBe(0);
    } finally {
      unbridge();
      resetPluginReadinessStateForTests();
    }
  });
});
