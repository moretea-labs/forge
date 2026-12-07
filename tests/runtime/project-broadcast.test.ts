import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  publishProjectBroadcast,
  queryProjectBroadcasts,
  recordProjectBroadcastConsumption,
  supersedeProjectBroadcast,
} from '../../src/runtime/control-plane/project-broadcast';

const roots: string[] = [];

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-project-broadcast-'));
  roots.push(dir);
  return dir;
}

describe('project broadcast & context synchronization (#740)', () => {
  test('isolates projects, deduplicates idempotent retries, and rejects conflicting reuse', () => {
    const controllerHome = home();
    const first = publishProjectBroadcast(controllerHome, {
      projectId: 'proj_alpha',
      idempotencyKey: 'audit-1',
      type: 'fact',
      epistemicKind: 'fact',
      severity: 'important',
      title: 'Leafspan baseline audit',
      summary: 'iOS build succeeds on commit abc123.',
      author: { kind: 'agent', id: 'agent-a' },
      provenance: { source: 'ci', runId: 'run-1' },
      observedAt: '2026-12-07T06:00:00.000Z',
    });
    expect(first.kind).toBe('published');
    expect(first.record.value.grantsExecutionPermission).toBe(false);

    const dup = publishProjectBroadcast(controllerHome, {
      projectId: 'proj_alpha',
      idempotencyKey: 'audit-1',
      type: 'fact',
      epistemicKind: 'fact',
      severity: 'important',
      title: 'Leafspan baseline audit',
      summary: 'iOS build succeeds on commit abc123.',
      author: { kind: 'agent', id: 'agent-a' },
      provenance: { source: 'ci', runId: 'run-1' },
      observedAt: '2026-12-07T06:00:00.000Z',
    });
    expect(dup.kind).toBe('duplicate');

    expect(() =>
      publishProjectBroadcast(controllerHome, {
        projectId: 'proj_alpha',
        idempotencyKey: 'audit-1',
        type: 'fact',
        epistemicKind: 'fact',
        title: 'Changed title',
        summary: 'Conflicting summary',
        author: { kind: 'agent', id: 'agent-a' },
        provenance: { source: 'ci' },
        observedAt: '2026-12-07T06:00:00.000Z',
      }),
    ).toThrow('PROJECT_BROADCAST_IDEMPOTENCY_CONFLICT');

    const otherProject = queryProjectBroadcasts(controllerHome, { projectId: 'proj_beta' });
    expect(otherProject.items).toHaveLength(0);
  });

  test('supports supersession, expiry filtering, bounded context, and multi-agent consumption cursors', () => {
    const controllerHome = home();
    const oldDecision = publishProjectBroadcast(controllerHome, {
      projectId: 'proj_alpha',
      idempotencyKey: 'priority-1',
      type: 'priority',
      epistemicKind: 'user_authorized_decision',
      severity: 'urgent',
      title: 'Priority v1',
      summary: 'Focus on UI polish first.',
      author: { kind: 'user', id: 'user-1' },
      provenance: { source: 'user_instruction' },
      observedAt: '2026-12-07T05:00:00.000Z',
    });

    const expiredFact = publishProjectBroadcast(controllerHome, {
      projectId: 'proj_alpha',
      idempotencyKey: 'temp-blocker',
      type: 'blocker',
      epistemicKind: 'fact',
      title: 'Temporary CI outage',
      summary: 'Runner offline.',
      author: { kind: 'system', id: 'monitor' },
      provenance: { source: 'ci' },
      observedAt: '2026-12-07T05:30:00.000Z',
      expiresAt: '2026-12-07T06:00:00.000Z',
    });
    expect(expiredFact.kind).toBe('published');

    const newDecision = publishProjectBroadcast(controllerHome, {
      projectId: 'proj_alpha',
      idempotencyKey: 'priority-2',
      type: 'priority',
      epistemicKind: 'user_authorized_decision',
      severity: 'critical',
      title: 'Priority v2',
      summary: 'Fix release blocker before UI polish.',
      author: { kind: 'user', id: 'user-1' },
      provenance: { source: 'user_instruction' },
      observedAt: '2026-12-07T06:30:00.000Z',
      supersedes: [oldDecision.record.key],
    });
    expect(newDecision.supersededIds).toContain(oldDecision.record.value.broadcastId);

    const activeView = queryProjectBroadcasts(controllerHome, {
      projectId: 'proj_alpha',
      nowIso: '2026-12-07T07:00:00.000Z',
    });
    expect(activeView.items.map((item) => item.value.title)).toEqual(['Priority v2']);

    recordProjectBroadcastConsumption(controllerHome, {
      projectId: 'proj_alpha',
      consumerId: 'agent-a',
      broadcastKey: newDecision.record.key,
      action: 'apply',
      nowIso: '2026-12-07T07:01:00.000Z',
    });
    recordProjectBroadcastConsumption(controllerHome, {
      projectId: 'proj_alpha',
      consumerId: 'agent-b',
      broadcastKey: newDecision.record.key,
      action: 'defer',
      note: 'Waiting for current atomic edit to finish',
      nowIso: '2026-12-07T07:01:30.000Z',
    });

    const agentAView = queryProjectBroadcasts(controllerHome, {
      projectId: 'proj_alpha',
      consumerId: 'agent-a',
      nowIso: '2026-12-07T07:02:00.000Z',
    });
    expect(agentAView.items[0]?.consumerState?.state).toBe('applied');
    expect(agentAView.consumerCursor?.cursorObservedAt).toBe('2026-12-07T06:30:00.000Z');

    const agentBView = queryProjectBroadcasts(controllerHome, {
      projectId: 'proj_alpha',
      consumerId: 'agent-b',
      nowIso: '2026-12-07T07:02:00.000Z',
    });
    expect(agentBView.items[0]?.consumerState?.state).toBe('deferred');

    const manualSupersede = supersedeProjectBroadcast(controllerHome, {
      projectId: 'proj_alpha',
      broadcastKey: newDecision.record.key,
      supersededById: 'bcast_manual_next',
      expectedRevision: newDecision.record.revision,
    });
    expect(manualSupersede.value.status).toBe('superseded');
  });
});
