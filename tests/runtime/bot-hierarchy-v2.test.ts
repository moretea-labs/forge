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

  test('supports Thin Kernel governance: set_governance CAS, configurable auto-rollback policy, locked rollback guard, readonly+writer concurrency, writer handoff, and stale takeover', async () => {
    const h = tempHome();
    const repoId = 'repo_thin_kernel';

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'tk-mocha',
      arguments: { bot_id: 'mocha', name: 'Mocha', tier: 'assistant', lifecycle: 'pinned' },
    });

    const writerUpsert = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'upsert',
        request_id: 'tk-writer',
        arguments: {
          bot_id: 'writer-spec',
          name: 'Writer Spec',
          tier: 'specialist',
          parent_bot_id: 'mocha',
          lifecycle: 'reusable',
          system_instructions: 'Base v1',
          evolution_policy: { auto_rollback_after_failures: 2, max_snapshots: 3 },
          now: '2026-12-18T10:00:00.000Z',
        },
      }),
    );
    expect((writerUpsert.bot as { revision: number }).revision).toBe(1);

    // set_governance CAS rejects stale revision
    const staleGov = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_governance',
      request_id: 'tk-gov-stale',
      arguments: { bot_id: 'writer-spec', expected_revision: 99, locked: true },
    });
    expect(staleGov?.isError).toBe(true);
    expect(JSON.stringify(staleGov)).toContain('BOT_REVISION_CONFLICT');

    // failuresSinceEvolution protection: 1 failure BEFORE evolve + evolve + 1 failure AFTER evolve must NOT auto-rollback
    const preRun = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'tk-pre-fail-open',
        arguments: { bot_id: 'writer-spec', repo_id: repoId, requirement_id: 'REQ-EVO', now: '2026-12-18T10:01:00.000Z' },
      }),
    );
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_complete',
      request_id: 'tk-pre-fail-done',
      arguments: { run_id: (preRun.run as { runId: string }).runId, outcome: 'failed', now: '2026-12-18T10:02:00.000Z' },
    });

    const evoRes = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'evolve_profile',
        request_id: 'tk-evolve',
        arguments: {
          bot_id: 'writer-spec',
          summary: 'Fix prompt after first failure',
          system_instructions: 'Improved v2',
          now: '2026-12-18T10:03:00.000Z',
        },
      }),
    );
    const rev2 = (evoRes.bot as { revision: number }).revision;

    const postRun = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'tk-post-fail-open',
        arguments: { bot_id: 'writer-spec', repo_id: repoId, requirement_id: 'REQ-EVO-2', now: '2026-12-18T10:04:00.000Z' },
      }),
    );
    const postDone = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_complete',
        request_id: 'tk-post-fail-done',
        arguments: { run_id: (postRun.run as { runId: string }).runId, outcome: 'failed', now: '2026-12-18T10:05:00.000Z' },
      }),
    );
    expect(postDone.autoRolledBackFromRevision).toBeNull();

    // Locking blocks manual rollback_profile
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_governance',
      request_id: 'tk-lock',
      arguments: { bot_id: 'writer-spec', expected_revision: rev2, locked: true },
    });
    const lockedRb = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'rollback_profile',
      request_id: 'tk-locked-rb',
      arguments: { bot_id: 'writer-spec' },
    });
    expect(lockedRb?.isError).toBe(true);
    expect(JSON.stringify(lockedRb)).toContain('BOT_EVOLUTION_LOCKED');

    // Unlock and disable auto-rollback via evolution_policy.auto_rollback_after_failures = 0
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_governance',
      request_id: 'tk-disable-auto-rb',
      arguments: {
        bot_id: 'writer-spec',
        locked: false,
        evolution_policy: { auto_rollback_after_failures: 0 },
      },
    });
    const noRbRun = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'tk-norb-open',
        arguments: { bot_id: 'writer-spec', repo_id: repoId, requirement_id: 'REQ-EVO-3', now: '2026-12-18T10:06:00.000Z' },
      }),
    );
    const noRbDone = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_complete',
        request_id: 'tk-norb-done',
        arguments: { run_id: (noRbRun.run as { runId: string }).runId, outcome: 'failed', now: '2026-12-18T10:07:00.000Z' },
      }),
    );
    expect(noRbDone.autoRolledBackFromRevision).toBeNull();

    // Readonly specialist + active writer on SAME requirement succeed concurrently;
    // transitioning readonly -> scoped while writer is still active is blocked
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'tk-twophase',
      arguments: {
        bot_id: 'audit-then-write',
        name: 'Audit Then Write',
        tier: 'specialist',
        parent_bot_id: 'mocha',
        cadence_policy: {
          schemaVersion: 2,
          phases: [
            { id: 'audit', title: 'Audit', objective: 'Read only', writePolicy: 'readonly', maxTurns: 2 },
            { id: 'write', title: 'Write', objective: 'Mutate', writePolicy: 'scoped', maxTurns: 2 },
          ],
        },
      },
    });

    const activeWriter = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'tk-active-writer',
        arguments: { bot_id: 'writer-spec', repo_id: repoId, requirement_id: 'REQ-CONC', now: '2026-12-18T11:00:00.000Z' },
      }),
    );
    const activeWriterRunId = (activeWriter.run as { runId: string }).runId;

    const concurrentReadonly = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'spawn_specialist',
        request_id: 'tk-readonly-same-req',
        arguments: {
          parent_bot_id: 'mocha',
          specialist_id: 'audit-then-write',
          repo_id: repoId,
          requirement_id: 'REQ-CONC',
          now: '2026-12-18T11:01:00.000Z',
        },
      }),
    );
    const auditRunId = (concurrentReadonly.run as { runId: string }).runId;

    const blockedUpgrade = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_shift',
      request_id: 'tk-upgrade-conflict',
      arguments: { run_id: auditRunId, target_phase_id: 'write', now: '2026-12-18T11:02:00.000Z' },
    });
    expect(blockedUpgrade?.isError).toBe(true);
    expect(JSON.stringify(blockedUpgrade)).toContain('BOT_REQUIREMENT_ALREADY_ACTIVE');

    // Writer-to-writer handoff releases source writer lock cleanly (no self-lock!)
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'tk-writer-2',
      arguments: {
        bot_id: 'writer-spec-2',
        name: 'Writer Spec 2',
        tier: 'specialist',
        parent_bot_id: 'mocha',
      },
    });
    const handedOff = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_handoff',
        request_id: 'tk-writer-handoff',
        arguments: {
          from_run_id: activeWriterRunId,
          target_bot_id: 'writer-spec-2',
          requirement_id: 'REQ-CONC',
          now: '2026-12-18T11:05:00.000Z',
        },
      }),
    );
    expect((handedOff.sourceRun as { activeRequirementId: string | null }).activeRequirementId).toBeNull();
    expect((handedOff.targetRun as { activeRequirementId: string }).activeRequirementId).toBe('REQ-CONC');

    // Stale lock takeover via stale_after_minutes succeeds without manual cleanup
    const takeover = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'tk-stale-takeover',
        arguments: {
          bot_id: 'writer-spec',
          repo_id: repoId,
          requirement_id: 'REQ-CONC',
          new_run: true,
          stale_after_minutes: 30,
          now: '2026-12-18T12:00:00.000Z',
        },
      }),
    );
    expect((takeover.run as { activeRequirementId: string }).activeRequirementId).toBe('REQ-CONC');
  });

  test('verifyEvidenceRefs rejects bare failed/fail evidence values', async () => {
    const { verifyEvidenceRefs } = await import('../../src/runtime/bots/gate-telemetry');
    const result = verifyEvidenceRefs(
      [
        'ok',
        'check:failed',
        'process:failed',
        'check:fail',
        'process:build:failed',
        'check:unit:fail',
        'check:unit-pass',
        'process:build-123:ok',
      ],
      undefined,
    );
    expect(result.verifiedRefs).toEqual(['check:unit-pass', 'process:build-123:ok']);
    expect(result.unverifiedRefs).toEqual([
      'ok',
      'check:failed',
      'process:failed',
      'check:fail',
      'process:build:failed',
      'check:unit:fail',
    ]);
  });
});
