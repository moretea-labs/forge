import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  EVENT_ENVELOPE_SCHEMA_VERSION,
  type EventEnvelopeV1,
  type EventSourceAdapter,
} from '../../../packages/kernel/events';
import {
  ingestAndProcessPluginEventObservation,
  type IngestAndProcessPluginEventObservationResult,
} from '../plugins/plugin-event-contract';
import { getUserPlugin } from './store';

export interface VerifyAndIngestUserPluginWebhookInput {
  id: string;
  controllerHome: string;
  eventType: string;
  rawBody: string;
  headers: Record<string, string | undefined>;
  signingSecret: string;
  deliveryId?: string;
  subjectKind?: string;
  subjectId?: string;
  receivedAt?: string;
  nowMs?: number;
}

function getHeaderCaseInsensitive(headers: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.trim().toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.trim().toLowerCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export async function verifyAndIngestUserPluginWebhook(
  input: VerifyAndIngestUserPluginWebhookInput,
): Promise<IngestAndProcessPluginEventObservationResult> {
  const manifest = getUserPlugin(input.id, input.controllerHome);
  if (!manifest?.enabled) {
    throw new Error(`USER_PLUGIN_UNAVAILABLE: ${input.id}`);
  }
  const webhook = manifest.webhook;
  if (!webhook) {
    throw new Error(`USER_PLUGIN_WEBHOOK_NOT_CONFIGURED: ${input.id}`);
  }
  if (!input.signingSecret) {
    throw new Error(`USER_PLUGIN_WEBHOOK_SECRET_REQUIRED: ${input.id}`);
  }

  const eventType = input.eventType.trim();
  if (!eventType) {
    throw new Error(`USER_PLUGIN_WEBHOOK_EVENT_TYPE_REQUIRED: ${input.id}`);
  }
  if (webhook.allowedEventTypes && webhook.allowedEventTypes.length > 0) {
    if (!webhook.allowedEventTypes.includes(eventType)) {
      throw new Error(`USER_PLUGIN_WEBHOOK_EVENT_TYPE_DENIED: ${input.id}.${eventType}`);
    }
  }

  const nowMs = input.nowMs ?? Date.now();
  let timestampHeaderVal: string | undefined;
  if (webhook.timestampHeader) {
    timestampHeaderVal = getHeaderCaseInsensitive(input.headers, webhook.timestampHeader);
    if (!timestampHeaderVal) {
      throw new Error(`USER_PLUGIN_WEBHOOK_TIMESTAMP_INVALID: missing ${webhook.timestampHeader}`);
    }
    const parsedSec = Number(timestampHeaderVal);
    const parsedMs = Number.isFinite(parsedSec)
      ? parsedSec > 1e12
        ? parsedSec
        : parsedSec * 1000
      : Date.parse(timestampHeaderVal);
    if (!Number.isFinite(parsedMs)) {
      throw new Error(`USER_PLUGIN_WEBHOOK_TIMESTAMP_INVALID: ${timestampHeaderVal}`);
    }
    const maxSkewMs = (webhook.maxSkewSeconds ?? 300) * 1000;
    if (Math.abs(nowMs - parsedMs) > maxSkewMs) {
      throw new Error(`USER_PLUGIN_WEBHOOK_REPLAY_EXPIRED: skew exceeds ${webhook.maxSkewSeconds ?? 300}s`);
    }
  }

  const rawSig = getHeaderCaseInsensitive(input.headers, webhook.signatureHeader);
  if (!rawSig) {
    throw new Error(`USER_PLUGIN_WEBHOOK_SIGNATURE_INVALID: missing ${webhook.signatureHeader}`);
  }
  const prefix = webhook.signaturePrefix ?? '';
  if (prefix && !rawSig.startsWith(prefix)) {
    throw new Error(`USER_PLUGIN_WEBHOOK_SIGNATURE_INVALID: missing prefix ${prefix}`);
  }
  const providedHex = prefix ? rawSig.slice(prefix.length) : rawSig;
  const signingPayload = timestampHeaderVal ? `${timestampHeaderVal}.${input.rawBody}` : input.rawBody;
  const expectedHex = createHmac('sha256', input.signingSecret).update(signingPayload, 'utf8').digest('hex');
  if (!timingSafeHexEqual(providedHex, expectedHex)) {
    throw new Error(`USER_PLUGIN_WEBHOOK_SIGNATURE_INVALID: digest mismatch for ${input.id}`);
  }

  const bodyDigest = createHash('sha256').update(input.rawBody, 'utf8').digest('hex');
  const bodyBytes = Buffer.byteLength(input.rawBody, 'utf8');
  const stableDeliveryKey = input.deliveryId?.trim() || bodyDigest;
  const eventId = `evt_plugin_${manifest.id}_${createHash('sha256').update(`${manifest.id}:${eventType}:${stableDeliveryKey}`).digest('hex').slice(0, 24)}`;
  const receivedAt = input.receivedAt ?? new Date(nowMs).toISOString();
  const sourceName = `plugin.${manifest.id}`;

  const adapter: EventSourceAdapter<{ rawBody: string }> = {
    descriptor: {
      source: sourceName,
      provider: manifest.id,
      eventTypes: [eventType],
    },
    normalize(_obs, ctx): readonly EventEnvelopeV1[] {
      return [
        {
          schemaVersion: EVENT_ENVELOPE_SCHEMA_VERSION,
          eventId,
          source: sourceName,
          provider: manifest.id,
          eventType,
          occurredAt: ctx.receivedAt,
          receivedAt: ctx.receivedAt,
          scope: { kind: 'provider', id: manifest.id },
          subject: {
            kind: input.subjectKind?.trim() || 'webhook_delivery',
            id: input.subjectId?.trim() || stableDeliveryKey,
          },
          idempotencyKey: `${sourceName}:${eventType}:${stableDeliveryKey}`,
          payloadRef: {
            store: 'provider',
            key: `webhook/${manifest.id}/${stableDeliveryKey}`,
            mediaType: 'application/json',
            schemaVersion: 1,
            digest: {
              algorithm: 'sha256',
              value: bodyDigest,
              bytes: bodyBytes,
            },
          },
        },
      ];
    },
  };

  return ingestAndProcessPluginEventObservation({
    controllerHome: input.controllerHome,
    adapter,
    observation: { rawBody: input.rawBody },
    receivedAt,
    scopeKey: `webhook:${manifest.id}`,
    cursor: stableDeliveryKey,
  });
}
