import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callCoreCapabilityAdapter } from '../../adapters/mcp/runtime-gateway/core-capability-adapter';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const value = mkdtempSync(join(tmpdir(), 'forge-bot-v2-'));
  roots.push(value);
  return value;
}

function ctx(controllerHome: string) {
  return {
    controllerHome,
    sessionId: 'test-session',
    principalId: 'test-principal',
    controllerInstanceId: 'test-controller',
    repositories: [],
  } as never;
}

function parseResult(res: Awaited<ReturnType<typeof callCoreCapabilityAdapter>>) {
  const item = res?.content?.[0];
  if (!item || item.type !== 'text') throw new Error('Expected text content');
  return JSON.parse(item.text) as Record<string, unknown>;
}

describe('bot.control v2: Assistant (mocha) + evolvable Specialists', () => {
  test('spawns, reuses, evolves with snapshot security boundary, auto-rollbacks, GCs, and enforces requirement exclusivity', async () => {
    const h = tempHome();
    const repoId = 'repo_demo_v2';

    // 1. Create primary assistant: mocha
    const mocha = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'upsert',
        request_id: 'upsert-mocha',
        arguments: {
          bot_id: 'mocha',
          name: 'Mocha',
          tier: 'assistant',
          lifecycle: 'pinned',
          bound_workspace_ids: [repoId],
          role_summary: 'Primary Detailless assistant',
          now: '2026-12-18T00:00:00.000Z',
        },
      }),
    );
    expect((mocha.bot as { tier: string; lifecycle: string }).tier).toBe('assistant');
    expect((mocha.bot as { lifecycle: string }).lifecycle).toBe('pinned');

    // 2. Spawn reusable specialist under mocha for REQ-1
    const spawned1 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'spawn_specialist',
        request_id: 'spawn-1',
        arguments: {
          parent_bot_id: 'mocha',
          specialist_id: 'feature-builder',
          name: '特性开发专员',
          lifecycle: 'reusable',
          repo_id: repoId,
          requirement_id: 'REQ-1',
          allowed_paths: ['src/features/a/**'],
          system_instructions: 'Initial rule v1',
          cadence_policy: {
            schemaVersion: 2,
            phases: [
              {
                id: 'core_implementation',
                title: 'Implement',
                objective: 'Deliver REQ-1',
                writePolicy: 'scoped',
                exitGate: { requireSelectedRequirement: true, requireVerifiedEvidence: true },
                maxTurns: 3,
                maxMinutes: 45,
              },
            ],
          },
          now: '2026-12-18T01:00:00.000Z',
        },
      }),
    );
    expect(spawned1.reusedSpecialist).toBe(false);
    expect((spawned1.specialist as { tier: string; parentBotId: string }).tier).toBe('specialist');
    expect((spawned1.specialist as { parentBotId: string }).parentBotId).toBe('mocha');
    const run1Id = (spawned1.run as { runId: string }).runId;

    // 3. Exclusivity: cannot spawn another writer on REQ-1 in the same repo
    const conflict = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'spawn-conflict',
      arguments: {
        parent_bot_id: 'mocha',
        specialist_id: 'other-builder',
        repo_id: repoId,
        requirement_id: 'REQ-1',
        allowed_paths: ['src/features/b/**'],
      },
    });
    expect(conflict?.isError).toBe(true);
    expect(parseResult(conflict)).toMatchObject({
      error: { message: expect.stringContaining('BOT_REQUIREMENT_ALREADY_ACTIVE') },
    });

    // 4. Complete run1 cleanly -> reuse specialist for REQ-2
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_complete',
      request_id: 'complete-1',
      arguments: { run_id: run1Id, outcome: 'clean', now: '2026-12-18T02:00:00.000Z' },
    });

    // 5. Evolve specialist: snapshots v1, keeps exitGate intact even if patch tries to drop it
    const evolved = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'evolve_profile',
        request_id: 'evolve-1',
        arguments: {
          bot_id: 'feature-builder',
          summary: 'Tighten instructions after REQ-1',
          system_instructions: 'Evolved rule v2',
          cadence_patch: {
            phases: [
              {
                id: 'core_implementation',
                maxTurns: 5,
                exitGate: { requireVerifiedEvidence: false },
              },
            ],
          },
          now: '2026-12-18T02:05:00.000Z',
        },
      }),
    );
    const evolvedBot = evolved.bot as {
      systemInstructions: string;
      cadencePolicy: { phases: Array<{ maxTurns: number; exitGate: { requireVerifiedEvidence: boolean } }> };
      evolution: { snapshots: unknown[] };
    };
    expect(evolvedBot.systemInstructions).toBe('Evolved rule v2');
    expect(evolvedBot.cadencePolicy.phases[0]!.maxTurns).toBe(5);
    expect(evolvedBot.cadencePolicy.phases[0]!.exitGate.requireVerifiedEvidence).toBe(true);
    expect(evolvedBot.evolution.snapshots.length).toBe(1);

    // 6. Two consecutive failed runs trigger auto-rollback to v1 snapshot
    const run2 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'spawn_specialist',
        request_id: 'spawn-2',
        arguments: {
          parent_bot_id: 'mocha',
          specialist_id: 'feature-builder',
          repo_id: repoId,
          requirement_id: 'REQ-2',
          allowed_paths: ['src/features/a/**'],
          now: '2026-12-18T03:00:00.000Z',
        },
      }),
    );
    expect(run2.reusedSpecialist).toBe(true);
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_complete',
      request_id: 'complete-2-fail',
      arguments: { run_id: (run2.run as { runId: string }).runId, outcome: 'failed', now: '2026-12-18T03:10:00.000Z' },
    });

    const run3 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'spawn_specialist',
        request_id: 'spawn-3',
        arguments: {
          parent_bot_id: 'mocha',
          specialist_id: 'feature-builder',
          repo_id: repoId,
          requirement_id: 'REQ-3',
          allowed_paths: ['src/features/a/**'],
          now: '2026-12-18T04:00:00.000Z',
        },
      }),
    );
    const complete3 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_complete',
        request_id: 'complete-3-fail',
        arguments: { run_id: (run3.run as { runId: string }).runId, outcome: 'failed', now: '2026-12-18T04:10:00.000Z' },
      }),
    );
    expect(complete3.autoRolledBackFromRevision).toBe(1);

    const afterRollback = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'get',
        request_id: 'get-after-rb',
        arguments: { bot_id: 'feature-builder' },
      }),
    );
    expect((afterRollback.bot as { systemInstructions: string }).systemInstructions).toBe('Initial rule v1');

    // 7. GC deletes expired ephemeral specialists and archives idle reusable ones
    const gcSpawn = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'spawn_specialist',
        request_id: 'spawn-eph',
        arguments: {
          parent_bot_id: 'mocha',
          specialist_id: 'temp-audit',
          lifecycle: 'ephemeral',
          ttl_hours: 12,
          repo_id: repoId,
          requirement_id: 'REQ-TMP',
          now: '2026-12-18T05:00:00.000Z',
        },
      }),
    );
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_complete',
      request_id: 'complete-eph',
      arguments: { run_id: (gcSpawn.run as { runId: string }).runId, outcome: 'clean', now: '2026-12-18T05:05:00.000Z' },
    });

    const gc = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'gc_specialists',
        request_id: 'gc-run',
        arguments: {
          parent_bot_id: 'mocha',
          archive_after_days: 30,
          now: '2027-01-25T00:00:00.000Z',
        },
      }),
    );
    expect(gc.deletedBotIds).toEqual(['temp-audit']);
    expect(gc.archivedBotIds).toEqual(['feature-builder']);
  });
});
