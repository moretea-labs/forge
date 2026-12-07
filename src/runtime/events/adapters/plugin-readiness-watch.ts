import { createHash } from 'node:crypto';
import {
  createEventEnvelope,
  type EventEnvelopeV1,
  type EventSourceAdapter,
} from '../../../../packages/kernel/events';
import {
  onPluginReadinessTransition,
  type PluginReadinessTransitionEvent,
} from '../../plugins/readiness';
import {
  ingestPluginEventObservation,
  type IngestPluginEventObservationResult,
} from '../../plugins/plugin-event-contract';

const descriptor = Object.freeze({
  source: 'plugin.readiness',
  provider: 'forge.plugins',
  eventTypes: Object.freeze([
    'plugin.readiness.degraded',
    'plugin.readiness.recovered',
    'plugin.readiness.circuit_opened',
    'plugin.readiness.circuit_closed',
  ]),
});

function eventTypeForTransition(transition: PluginReadinessTransitionEvent['transition']): string {
  if (transition === 'recovered') return 'plugin.readiness.recovered';
  if (transition === 'circuit_opened') return 'plugin.readiness.circuit_opened';
  if (transition === 'circuit_closed') return 'plugin.readiness.circuit_closed';
  return 'plugin.readiness.degraded';
}

export const pluginReadinessEventAdapter: EventSourceAdapter<PluginReadinessTransitionEvent> = {
  descriptor,
  normalize(observation, context): readonly EventEnvelopeV1[] {
    const eventType = eventTypeForTransition(observation.transition);
    const canonicalPayload = JSON.stringify({
      pluginId: observation.pluginId,
      targetKey: observation.targetKey ?? null,
      previousProvider: observation.previousProvider,
      nextProvider: observation.nextProvider,
      previousResource: observation.previousResource,
      nextResource: observation.nextResource,
      transition: observation.transition,
      observedAt: observation.observedAt,
      reason: observation.reason ?? null,
    });
    const identity = `${observation.pluginId}:${observation.targetKey ?? 'plugin'}:${observation.transition}@${observation.observedAt}`;
    const idempotencyKey = createHash('sha256').update(identity).digest('hex');
    return [
      createEventEnvelope({
        eventId: `plugin-readiness:${idempotencyKey.slice(0, 24)}`,
        source: descriptor.source,
        provider: descriptor.provider,
        eventType,
        occurredAt: observation.observedAt,
        receivedAt: context.receivedAt,
        scope: { kind: 'workspace', id: 'controller' },
        subject: { kind: 'plugin', id: observation.pluginId },
        idempotencyKey,
        payloadRef: {
          store: 'forge',
          key: `forge://plugin-readiness/${observation.pluginId}/${idempotencyKey.slice(0, 16)}`,
          mediaType: 'application/json',
          schemaVersion: 1,
          digest: {
            algorithm: 'sha256',
            value: createHash('sha256').update(canonicalPayload).digest('hex'),
            bytes: Buffer.byteLength(canonicalPayload, 'utf8'),
          },
        },
      }),
    ];
  },
};

export function bridgePluginReadinessEventsToIngress(
  controllerHome: string,
  options: {
    scopeKey?: string;
    filterEventTypes?: readonly string[];
    onIngested?: (result: IngestPluginEventObservationResult) => void;
  } = {},
): () => void {
  const scopeKey = options.scopeKey ?? 'controller:plugin_readiness';
  return onPluginReadinessTransition((event) => {
    const result = ingestPluginEventObservation({
      controllerHome,
      adapter: pluginReadinessEventAdapter,
      observation: event,
      receivedAt: event.observedAt,
      scopeKey,
      filterEventTypes: options.filterEventTypes,
    });
    options.onIngested?.(result);
  });
}
