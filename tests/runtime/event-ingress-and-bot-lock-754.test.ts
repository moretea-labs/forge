import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createEventEnvelope } from '../../packages/kernel/events';
import {
  acknowledgeEventIngress,
  readEventIngressReceipt,
  recordEventIngress,
} from '../../src/runtime/events/event-ingress-receipt';
import { processEventIngressWithRules } from '../../src/runtime/events/event-ingress-pipeline';
import { botProfilesPath, mutateProfilesStore } from '../../src/runtime/bots/store';

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempHome(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeEvent(idempotencyKey: string, correlationId?: string) {
  return createEventEnvelope({
    eventId: `evt-${idempotencyKey}`,
    source: 'github.issue_watch',
    provider: 'github',
    eventType: 'github.issue.open_changed',
    ...(correlationId ? { correlationId } : {}),
    occurredAt: '2027-01-01T00:00:00.000Z',
    receivedAt: '2027-01-01T00:00:01.000Z',
    scope: { kind: 'repository', id: 'moretea-labs/forge' },
    subject: { kind: 'github.issue', id: '754' },
    idempotencyKey,
    payloadRef: {
      store: 'forge',
      key: `forge://events/754/${idempotencyKey}`,
      mediaType: 'application/json',
      schemaVersion: 1,
      digest: { algorithm: 'sha256', value: 'c'.repeat(64), bytes: 64 },
    },
  });
}

describe('Refs #754 event ingress singleflight & bot profile lock ownership', () => {
  test('concurrent duplicate ingress calls settle once and return duplicate for waiters', async () => {
    const controllerHome = tempHome('forge-754-ingress-sf-');
    const event = makeEvent('sf-concurrent-1');
    const results = await Promise.all([
      processEventIngressWithRules({ controllerHome, event }),
      processEventIngressWithRules({ controllerHome, event }),
      processEventIngressWithRules({ controllerHome, event }),
    ]);

    const received = results.filter((r) => r.receiptKind === 'received');
    const duplicates = results.filter((r) => r.receiptKind === 'duplicate');
    expect(received.length).toBe(1);
    expect(duplicates.length).toBe(2);
    for (const r of results) {
      expect(r.receipt.value.state).toBe('acknowledged');
    }
  });

  test('external receipt acknowledgement before settlement returns duplicate without revision conflict', async () => {
    const controllerHome = tempHome('forge-754-ingress-conflict-');
    const event = makeEvent('ext-ack-1');
    const ingress = recordEventIngress(controllerHome, event);
    acknowledgeEventIngress(controllerHome, ingress.record.key, ingress.record.revision);

    const res = await processEventIngressWithRules({ controllerHome, event });
    expect(res.receiptKind).toBe('duplicate');
    expect(res.receipt.value.state).toBe('acknowledged');
    expect(readEventIngressReceipt(controllerHome, ingress.record.key)?.value.state).toBe('acknowledged');
  });

  test('mutateProfilesStore reclaims a stale lock file and completes mutation', () => {
    const controllerHome = tempHome('forge-754-lock-stale-');
    const lockPath = `${botProfilesPath(controllerHome)}.lock`;
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, '99999:0:stale\n', 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);

    const out = mutateProfilesStore(controllerHome, (store) => {
      store.updatedAt = '2027-01-01T00:00:00.000Z';
      return { result: 'ok', changed: true };
    });

    expect(out).toBe('ok');
    expect(existsSync(lockPath)).toBe(false);
  });

  test('mutateProfilesStore does not unlink another owner lock file on release', () => {
    const controllerHome = tempHome('forge-754-lock-owner-');
    const lockPath = `${botProfilesPath(controllerHome)}.lock`;
    const foreignToken = '88888:123456:foreign-owner\n';

    mutateProfilesStore(controllerHome, (store) => {
      expect(existsSync(lockPath)).toBe(true);
      // Simulate stale-lock steal by another process while we are inside the critical section.
      writeFileSync(lockPath, foreignToken, 'utf8');
      store.updatedAt = '2027-01-01T00:00:00.000Z';
      return { result: true, changed: false };
    });

    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(foreignToken);
    rmSync(lockPath, { force: true });
  });
});
