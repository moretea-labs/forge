import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEventEnvelope } from '../../packages/kernel/events';
import { processEventIngressWithRules } from '../../src/runtime/events/event-ingress-pipeline';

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
  test('acknowledges unmatched events with zero model calls and deduplicates replays', async () => {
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

    const replay = await processEventIngressWithRules({ controllerHome, event });
    expect(replay.receiptKind).toBe('duplicate');
    expect(replay.receipt.value.state).toBe('acknowledged');
    expect(replay.requiresModelCall).toBe(false);
  });
});
