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
});
