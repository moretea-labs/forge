import { createHash } from 'node:crypto';
import {
  eventEnvelopeDeduplicationKey,
  validateEventEnvelopeV1,
  type EventEnvelopeV1,
  type EventPayloadRef,
  type EventScopeRef,
  type EventSubjectRef,
} from '../../../packages/kernel/events';
import {
  readControlPlaneRecord,
  readControlPlaneRecordWithinTransaction,
  withControlPlaneTransaction,
  writeControlPlaneRecordWithinTransaction,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';

export const EVENT_INGRESS_RECEIPT_SCHEMA_VERSION = 1 as const;
export const EVENT_INGRESS_RECEIPT_NAMESPACE = 'event_ingress_receipt' as const;

const SCOPE = 'global';

export type EventIngressReceiptState = 'received' | 'acknowledged' | 'reconcile_required' | 'quarantined';

export interface EventIngressReceiptV1 {
  schemaVersion: typeof EVENT_INGRESS_RECEIPT_SCHEMA_VERSION;
  receiptId: string;
  envelopeFingerprint: string;
  eventId: string;
  source: string;
  provider: string;
  eventType: string;
  occurredAt: string;
  receivedAt: string;
  scope: EventScopeRef;
  subject: EventSubjectRef;
  correlationId?: string;
  causationId?: string;
  payloadRef: EventPayloadRef;
  state: EventIngressReceiptState;
}

export interface RecordEventIngressResult {
  kind: 'received' | 'duplicate';
  record: ControlPlaneRecord<EventIngressReceiptV1>;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function eventIngressReceiptId(envelope: EventEnvelopeV1): string {
  return 'event_ingress_' + sha256(eventEnvelopeDeduplicationKey(validateEventEnvelopeV1(envelope)));
}

function eventEnvelopeFingerprint(envelope: EventEnvelopeV1): string {
  const valid = validateEventEnvelopeV1(envelope);
  // receivedAt is intentionally excluded: a replay may be observed again later
  // while still representing the same source occurrence.
  return sha256(
    JSON.stringify([
      valid.schemaVersion,
      valid.eventId,
      valid.source,
      valid.provider,
      valid.eventType,
      valid.occurredAt,
      valid.scope.kind,
      valid.scope.id,
      valid.scope.tenantId ?? null,
      valid.subject.kind,
      valid.subject.id,
      valid.correlationId ?? null,
      valid.causationId ?? null,
      valid.idempotencyKey,
      valid.payloadRef.store,
      valid.payloadRef.key,
      valid.payloadRef.mediaType,
      valid.payloadRef.schemaVersion,
      valid.payloadRef.digest.algorithm,
      valid.payloadRef.digest.value,
      valid.payloadRef.digest.bytes,
    ]),
  );
}

function receiptValue(envelope: EventEnvelopeV1): EventIngressReceiptV1 {
  const valid = validateEventEnvelopeV1(envelope);
  return {
    schemaVersion: EVENT_INGRESS_RECEIPT_SCHEMA_VERSION,
    receiptId: eventIngressReceiptId(valid),
    envelopeFingerprint: eventEnvelopeFingerprint(valid),
    eventId: valid.eventId,
    source: valid.source,
    provider: valid.provider,
    eventType: valid.eventType,
    occurredAt: valid.occurredAt,
    receivedAt: valid.receivedAt,
    scope: structuredClone(valid.scope),
    subject: structuredClone(valid.subject),
    ...(valid.correlationId === undefined ? {} : { correlationId: valid.correlationId }),
    ...(valid.causationId === undefined ? {} : { causationId: valid.causationId }),
    payloadRef: structuredClone(valid.payloadRef),
    state: 'received',
  };
}

function validateStoredReceipt(value: unknown, key: string): EventIngressReceiptV1 {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('EVENT_INGRESS_RECEIPT_INVALID');
  }
  const receipt = value as Partial<EventIngressReceiptV1>;
  if (
    receipt.schemaVersion !== EVENT_INGRESS_RECEIPT_SCHEMA_VERSION ||
    receipt.receiptId !== key ||
    typeof receipt.envelopeFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(receipt.envelopeFingerprint) ||
    !['received', 'acknowledged', 'reconcile_required', 'quarantined'].includes(receipt.state ?? '')
  ) {
    throw new Error('EVENT_INGRESS_RECEIPT_INVALID');
  }
  return value as EventIngressReceiptV1;
}

function validateRecord(
  record: ControlPlaneRecord<unknown>,
  expectedKey: string,
): ControlPlaneRecord<EventIngressReceiptV1> {
  if (
    record.namespace !== EVENT_INGRESS_RECEIPT_NAMESPACE ||
    record.scope !== SCOPE ||
    record.key !== expectedKey ||
    record.schemaVersion !== EVENT_INGRESS_RECEIPT_SCHEMA_VERSION
  ) {
    throw new Error('EVENT_INGRESS_RECEIPT_RECORD_INVALID');
  }
  return { ...record, value: validateStoredReceipt(record.value, expectedKey) };
}

/**
 * Persist one transport-neutral event occurrence before rule evaluation.
 * Replays return the existing row without a new revision. Reuse of the same
 * source idempotency identity for different event content fails closed.
 */
export function recordEventIngress(controllerHome: string, envelope: EventEnvelopeV1): RecordEventIngressResult {
  const value = receiptValue(envelope);
  return withControlPlaneTransaction(controllerHome, (database) => {
    const existing = readControlPlaneRecordWithinTransaction<unknown>(
      database,
      EVENT_INGRESS_RECEIPT_NAMESPACE,
      SCOPE,
      value.receiptId,
    );
    if (existing) {
      const record = validateRecord(existing, value.receiptId);
      if (record.value.envelopeFingerprint !== value.envelopeFingerprint) {
        throw new Error('EVENT_INGRESS_IDEMPOTENCY_CONFLICT');
      }
      return { kind: 'duplicate', record };
    }

    const record = writeControlPlaneRecordWithinTransaction(database, {
      namespace: EVENT_INGRESS_RECEIPT_NAMESPACE,
      scope: SCOPE,
      key: value.receiptId,
      schemaVersion: EVENT_INGRESS_RECEIPT_SCHEMA_VERSION,
      value,
      action: 'event_ingress_received',
      expectedRevision: null,
    });
    return { kind: 'received', record };
  });
}

export function readEventIngressReceipt(
  controllerHome: string,
  receiptId: string,
): ControlPlaneRecord<EventIngressReceiptV1> | undefined {
  const record = readControlPlaneRecord<unknown>(
    controllerHome,
    EVENT_INGRESS_RECEIPT_NAMESPACE,
    SCOPE,
    receiptId,
  );
  return record ? validateRecord(record, receiptId) : undefined;
}

function transitionEventIngressReceipt(
  controllerHome: string,
  receiptId: string,
  expectedRecordRevision: number,
  nextState: Exclude<EventIngressReceiptState, 'received'>,
): ControlPlaneRecord<EventIngressReceiptV1> {
  return withControlPlaneTransaction(controllerHome, (database) => {
    const raw = readControlPlaneRecordWithinTransaction<unknown>(
      database,
      EVENT_INGRESS_RECEIPT_NAMESPACE,
      SCOPE,
      receiptId,
    );
    if (!raw) throw new Error('EVENT_INGRESS_RECEIPT_NOT_FOUND');
    const current = validateRecord(raw, receiptId);
    if (current.revision !== expectedRecordRevision) {
      throw new Error('EVENT_INGRESS_RECEIPT_REVISION_CONFLICT');
    }
    if (current.value.state === 'acknowledged' || current.value.state === 'quarantined') {
      throw new Error('EVENT_INGRESS_RECEIPT_TERMINAL');
    }
    if (current.value.state === 'reconcile_required' && nextState === 'reconcile_required') {
      return current;
    }

    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: EVENT_INGRESS_RECEIPT_NAMESPACE,
      scope: SCOPE,
      key: receiptId,
      schemaVersion: EVENT_INGRESS_RECEIPT_SCHEMA_VERSION,
      value: { ...current.value, state: nextState },
      action: 'event_ingress_' + nextState,
      expectedRevision: current.revision,
    });
  });
}

export function acknowledgeEventIngress(
  controllerHome: string,
  receiptId: string,
  expectedRecordRevision: number,
): ControlPlaneRecord<EventIngressReceiptV1> {
  return transitionEventIngressReceipt(controllerHome, receiptId, expectedRecordRevision, 'acknowledged');
}

export function markEventIngressReconcileRequired(
  controllerHome: string,
  receiptId: string,
  expectedRecordRevision: number,
): ControlPlaneRecord<EventIngressReceiptV1> {
  return transitionEventIngressReceipt(controllerHome, receiptId, expectedRecordRevision, 'reconcile_required');
}

export function quarantineEventIngress(
  controllerHome: string,
  receiptId: string,
  expectedRecordRevision: number,
): ControlPlaneRecord<EventIngressReceiptV1> {
  return transitionEventIngressReceipt(controllerHome, receiptId, expectedRecordRevision, 'quarantined');
}
