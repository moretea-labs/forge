import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EventSourceRegistry,
  createGenericPluginEventSourceAdapter,
  registerEventSourcesFromPlugins,
} from '../../src/runtime/events/event-source-registry';

describe('pluggable EventSourceRegistry', () => {
  test('registers arbitrary user plugins declaratively and drives durable ingress + replay dedupe', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-event-source-registry-'));
    try {
      const registry = new EventSourceRegistry();
      registry.registerDeclared({
        source: 'acme.sensor',
        provider: 'acme-labs',
        eventTypes: ['sensor.threshold_crossed'],
      });
      expect(registry.listDescriptors()).toEqual([
        {
          source: 'acme.sensor',
          provider: 'acme-labs',
          eventTypes: ['sensor.threshold_crossed'],
        },
      ]);

      const observation = {
        eventId: 'evt-sensor-001',
        eventType: 'sensor.threshold_crossed',
        occurredAt: '2026-12-18T06:00:00.000Z',
        scope: { kind: 'device', id: 'dev-1' },
        subject: { kind: 'sensor.reading', id: 'reading-42' },
        summary: { metric: 'temperature', value: 81.5 },
      };

      const first = await registry.dispatch({
        controllerHome,
        source: 'acme.sensor',
        observation,
        receivedAt: observation.occurredAt,
        scopeKey: 'dev-1',
      });
      expect(first.ingested).toHaveLength(1);
      expect(first.duplicates).toHaveLength(0);
      expect(first.skippedUnchanged).toBe(false);
      expect(first.requiresModelWakeup).toBe(false);

      const replay = await registry.dispatch({
        controllerHome,
        source: 'acme.sensor',
        observation,
        receivedAt: observation.occurredAt,
        scopeKey: 'dev-1',
      });
      expect(replay.ingested).toHaveLength(0);
      expect(replay.duplicates).toHaveLength(1);
      expect(replay.skippedUnchanged).toBe(true);
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('rejects unregistered sources, undeclared event types, and unsupported payload fields', async () => {
    const controllerHome = mkdtempSync(join(tmpdir(), 'forge-event-source-registry-err-'));
    try {
      const registry = new EventSourceRegistry();
      const adapter = createGenericPluginEventSourceAdapter({
        source: 'acme.mail',
        provider: 'acme-labs',
        eventTypes: ['mail.watch.matched'],
      });
      registry.register(adapter);

      await expect(
        registry.dispatch({
          controllerHome,
          source: 'unknown.plugin',
          observation: {},
          receivedAt: '2026-12-18T06:00:00.000Z',
          scopeKey: 's1',
        }),
      ).rejects.toThrow('PLUGIN_EVENT_SOURCE_NOT_REGISTERED:unknown.plugin');

      await expect(
        registry.dispatch({
          controllerHome,
          source: 'acme.mail',
          observation: {
            eventId: 'evt-2',
            eventType: 'mail.deleted',
            occurredAt: '2026-12-18T06:00:00.000Z',
            scope: { kind: 'account', id: 'acct-1' },
            subject: { kind: 'mail.message', id: 'msg-1' },
          },
          receivedAt: '2026-12-18T06:00:00.000Z',
          scopeKey: 'acct-1',
        }),
      ).rejects.toThrow('PLUGIN_EVENT_TYPE_UNDECLARED:mail.deleted');

      await expect(
        registry.dispatch({
          controllerHome,
          source: 'acme.mail',
          observation: {
            eventId: 'evt-3',
            eventType: 'mail.watch.matched',
            occurredAt: '2026-12-18T06:00:00.000Z',
            scope: { kind: 'account', id: 'acct-1' },
            subject: { kind: 'mail.message', id: 'msg-1' },
            body: 'should be rejected',
          },
          receivedAt: '2026-12-18T06:00:00.000Z',
          scopeKey: 'acct-1',
        }),
      ).rejects.toThrow('PLUGIN_EVENT_FIELD_UNSUPPORTED');
    } finally {
      rmSync(controllerHome, { recursive: true, force: true });
    }
  });

  test('auto-registers declared event sources from enabled plugin registrations and skips disabled ones', () => {
    const registry = registerEventSourcesFromPlugins([
      {
        enabled: true,
        provider: 'acme-labs',
        events: [{ source: 'acme.webhook', eventTypes: ['webhook.received'] }],
      },
      {
        enabled: false,
        provider: 'disabled-co',
        events: [{ source: 'disabled.event', eventTypes: ['item.created'] }],
      },
      {
        enabled: true,
        provider: 'no-events-co',
      },
    ]);
    expect(registry.listDescriptors()).toEqual([
      {
        source: 'acme.webhook',
        provider: 'acme-labs',
        eventTypes: ['webhook.received'],
      },
    ]);
    expect(registry.resolve('disabled.event')).toBeUndefined();
  });
});
