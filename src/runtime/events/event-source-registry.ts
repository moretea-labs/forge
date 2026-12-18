import { createHash } from 'node:crypto';
import {
  createEventEnvelope,
  type EventEnvelopeV1,
  type EventRuleEvaluationContext,
  type EventScopeKind,
  type EventSourceAdapter,
  type EventSourceAdapterDescriptor,
} from '../../../packages/kernel/events';
import type { RepositoryRecord } from '../../core/repository/types';
import {
  ingestAndProcessPluginEventObservation,
  type IngestAndProcessPluginEventObservationResult,
} from '../plugins/plugin-event-contract';
import type { EventWorkflowRuntimeDependencies } from './event-workflow-runtime';

const ALLOWED_SCOPE_KINDS = new Set<EventScopeKind>([
  'global',
  'tenant',
  'account',
  'workspace',
  'repository',
  'device',
  'provider',
]);

export interface GenericPluginEventObservation {
  readonly eventId: string;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly scope: { readonly kind: EventScopeKind; readonly id: string };
  readonly subject: { readonly kind: string; readonly id: string };
  readonly idempotencyKey?: string;
  readonly correlationId?: string;
  /** Optional flat metadata summary used for deterministic payload digesting (no bodies/credentials). */
  readonly summary?: Readonly<Record<string, string | number | boolean | null>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: object, allowed: readonly string[], code: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error(code);
}

function assertNonEmptyString(value: unknown, maxLength: number, code: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(code);
  }
}

function validateSummary(value: unknown): Record<string, string | number | boolean | null> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('PLUGIN_EVENT_SUMMARY_INVALID');
  const keys = Object.keys(value).sort();
  if (keys.length > 32) throw new Error('PLUGIN_EVENT_SUMMARY_TOO_LARGE');
  const result: Record<string, string | number | boolean | null> = {};
  for (const key of keys) {
    const entry = value[key];
    if (
      entry !== null &&
      typeof entry !== 'boolean' &&
      typeof entry !== 'number' &&
      (typeof entry !== 'string' || entry.length > 512)
    ) {
      throw new Error(`PLUGIN_EVENT_SUMMARY_VALUE_INVALID:${key}`);
    }
    if (typeof entry === 'number' && !Number.isFinite(entry)) {
      throw new Error(`PLUGIN_EVENT_SUMMARY_VALUE_INVALID:${key}`);
    }
    result[key] = entry;
  }
  return result;
}

/**
 * Create a transport-neutral EventSourceAdapter from a plugin's declared descriptor.
 * Keeps Forge core free of plugin-specific names, rules, or routing tables.
 */
export function createGenericPluginEventSourceAdapter(
  descriptor: EventSourceAdapterDescriptor,
): EventSourceAdapter<GenericPluginEventObservation> {
  assertNonEmptyString(descriptor.source, 128, 'PLUGIN_EVENT_DESCRIPTOR_SOURCE_INVALID');
  assertNonEmptyString(descriptor.provider, 128, 'PLUGIN_EVENT_DESCRIPTOR_PROVIDER_INVALID');
  if (!Array.isArray(descriptor.eventTypes) || descriptor.eventTypes.length === 0) {
    throw new Error('PLUGIN_EVENT_DESCRIPTOR_TYPES_INVALID');
  }
  const allowedEventTypes = new Set(descriptor.eventTypes);
  const frozenDescriptor: EventSourceAdapterDescriptor = Object.freeze({
    source: descriptor.source,
    provider: descriptor.provider,
    eventTypes: Object.freeze([...allowedEventTypes]),
  });

  return {
    descriptor: frozenDescriptor,
    normalize(observation, context): readonly EventEnvelopeV1[] {
      if (!isRecord(observation)) throw new Error('PLUGIN_EVENT_OBSERVATION_INVALID');
      exactKeys(
        observation,
        ['eventId', 'eventType', 'occurredAt', 'scope', 'subject', 'idempotencyKey', 'correlationId', 'summary'],
        'PLUGIN_EVENT_FIELD_UNSUPPORTED',
      );
      assertNonEmptyString(observation.eventId, 4096, 'PLUGIN_EVENT_ID_INVALID');
      assertNonEmptyString(observation.eventType, 128, 'PLUGIN_EVENT_TYPE_INVALID');
      if (!allowedEventTypes.has(observation.eventType)) {
        throw new Error(`PLUGIN_EVENT_TYPE_UNDECLARED:${observation.eventType}`);
      }
      assertNonEmptyString(observation.occurredAt, 64, 'PLUGIN_EVENT_TIME_INVALID');
      if (!Number.isFinite(Date.parse(observation.occurredAt))) {
        throw new Error('PLUGIN_EVENT_TIME_INVALID');
      }
      if (!isRecord(observation.scope)) throw new Error('PLUGIN_EVENT_SCOPE_INVALID');
      exactKeys(observation.scope, ['kind', 'id'], 'PLUGIN_EVENT_SCOPE_FIELD_UNSUPPORTED');
      assertNonEmptyString(observation.scope.kind, 64, 'PLUGIN_EVENT_SCOPE_INVALID');
      if (!ALLOWED_SCOPE_KINDS.has(observation.scope.kind as EventScopeKind)) {
        throw new Error(`PLUGIN_EVENT_SCOPE_KIND_INVALID:${observation.scope.kind}`);
      }
      const scopeKind = observation.scope.kind as EventScopeKind;
      assertNonEmptyString(observation.scope.id, 512, 'PLUGIN_EVENT_SCOPE_INVALID');
      if (!isRecord(observation.subject)) throw new Error('PLUGIN_EVENT_SUBJECT_INVALID');
      exactKeys(observation.subject, ['kind', 'id'], 'PLUGIN_EVENT_SUBJECT_FIELD_UNSUPPORTED');
      assertNonEmptyString(observation.subject.kind, 64, 'PLUGIN_EVENT_SUBJECT_INVALID');
      assertNonEmptyString(observation.subject.id, 1024, 'PLUGIN_EVENT_SUBJECT_INVALID');

      const summary = validateSummary(observation.summary);
      const idempotencyKey =
        observation.idempotencyKey !== undefined
          ? (assertNonEmptyString(observation.idempotencyKey, 256, 'PLUGIN_EVENT_IDEMPOTENCY_KEY_INVALID'),
            observation.idempotencyKey)
          : createHash('sha256').update(`${frozenDescriptor.source}|${observation.eventId}`).digest('hex');
      const correlationId =
        observation.correlationId !== undefined
          ? (assertNonEmptyString(observation.correlationId, 256, 'PLUGIN_EVENT_CORRELATION_ID_INVALID'),
            observation.correlationId)
          : undefined;

      const canonicalPayload = JSON.stringify({
        source: frozenDescriptor.source,
        provider: frozenDescriptor.provider,
        eventId: observation.eventId,
        eventType: observation.eventType,
        occurredAt: observation.occurredAt,
        scope: { kind: scopeKind, id: observation.scope.id },
        subject: { kind: observation.subject.kind, id: observation.subject.id },
        ...(summary ? { summary } : {}),
      });
      const eventReference = Buffer.from(observation.eventId, 'utf8').toString('base64url');
      const digestValue = createHash('sha256').update(canonicalPayload).digest('hex');

      return [
        createEventEnvelope({
          eventId: observation.eventId,
          source: frozenDescriptor.source,
          provider: frozenDescriptor.provider,
          eventType: observation.eventType,
          occurredAt: observation.occurredAt,
          receivedAt: context.receivedAt,
          scope: { kind: scopeKind, id: observation.scope.id },
          subject: { kind: observation.subject.kind, id: observation.subject.id },
          idempotencyKey,
          ...(correlationId ? { correlationId } : {}),
          payloadRef: {
            store: 'provider',
            key: `plugin-events://${encodeURIComponent(frozenDescriptor.provider)}/${encodeURIComponent(frozenDescriptor.source)}/${eventReference}`,
            mediaType: 'application/json',
            schemaVersion: 1,
            digest: {
              algorithm: 'sha256',
              value: digestValue,
              bytes: Buffer.byteLength(canonicalPayload, 'utf8'),
            },
          },
        }),
      ];
    },
  };
}

export interface DispatchRegisteredPluginEventInput<TObservation = unknown> {
  controllerHome: string;
  source: string;
  observation: TObservation;
  receivedAt: string;
  scopeKey: string;
  cursor?: string;
  requiredScopes?: readonly string[];
  allowedScopes?: readonly string[];
  filterEventTypes?: readonly string[];
  evaluationContext?: EventRuleEvaluationContext;
  repository?: RepositoryRecord;
  timeoutMs?: number;
  dependencies?: EventWorkflowRuntimeDependencies;
}

/**
 * Dynamic registry of pluggable EventSourceAdapters (built-in or third-party).
 * Every registered source routes through the same durable ingress + EventRule -> Workflow pipeline.
 */
export class EventSourceRegistry {
  private readonly adapters = new Map<string, EventSourceAdapter<unknown>>();

  register<TObservation>(adapter: EventSourceAdapter<TObservation>): void {
    const source = adapter.descriptor.source;
    assertNonEmptyString(source, 128, 'PLUGIN_EVENT_DESCRIPTOR_SOURCE_INVALID');
    this.adapters.set(source, adapter as EventSourceAdapter<unknown>);
  }

  registerDeclared(descriptor: EventSourceAdapterDescriptor): EventSourceAdapter<GenericPluginEventObservation> {
    const adapter = createGenericPluginEventSourceAdapter(descriptor);
    this.register(adapter);
    return adapter;
  }

  unregister(source: string): boolean {
    return this.adapters.delete(source);
  }

  resolve(source: string): EventSourceAdapter<unknown> | undefined {
    return this.adapters.get(source);
  }

  listDescriptors(): readonly EventSourceAdapterDescriptor[] {
    return [...this.adapters.values()].map((adapter) => adapter.descriptor);
  }

  async dispatch<TObservation = unknown>(
    input: DispatchRegisteredPluginEventInput<TObservation>,
  ): Promise<IngestAndProcessPluginEventObservationResult> {
    const adapter = this.adapters.get(input.source);
    if (!adapter) {
      throw new Error(`PLUGIN_EVENT_SOURCE_NOT_REGISTERED:${input.source}`);
    }
    return await ingestAndProcessPluginEventObservation({
      controllerHome: input.controllerHome,
      adapter: adapter as EventSourceAdapter<TObservation>,
      observation: input.observation,
      receivedAt: input.receivedAt,
      scopeKey: input.scopeKey,
      cursor: input.cursor,
      requiredScopes: input.requiredScopes,
      allowedScopes: input.allowedScopes,
      filterEventTypes: input.filterEventTypes,
      evaluationContext: input.evaluationContext,
      repository: input.repository,
      timeoutMs: input.timeoutMs,
      dependencies: input.dependencies,
    });
  }
}

export interface PluginEventRegistrationLike {
  readonly enabled: boolean;
  readonly provider: string;
  readonly events?: ReadonlyArray<{
    readonly source: string;
    readonly eventTypes: readonly string[];
  }>;
}

/**
 * Populate an EventSourceRegistry from declarative plugin registrations.
 * Disabled plugins and plugins without declared `events` are skipped.
 */
export function registerEventSourcesFromPlugins(
  registrations: readonly PluginEventRegistrationLike[],
  registry: EventSourceRegistry = new EventSourceRegistry(),
): EventSourceRegistry {
  for (const registration of registrations) {
    if (!registration.enabled || !registration.events?.length) continue;
    for (const declaration of registration.events) {
      registry.registerDeclared({
        source: declaration.source,
        provider: registration.provider,
        eventTypes: declaration.eventTypes,
      });
    }
  }
  return registry;
}
