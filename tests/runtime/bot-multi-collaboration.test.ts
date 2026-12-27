import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callCoreCapabilityAdapter } from '../../adapters/mcp/runtime-gateway/core-capability-adapter';
import {
  assertRequirementExclusive,
  BOT_SCHEMA_VERSION,
  completeBotSessionRun,
  evaluateBotWriteGuard,
  getBotProfile,
  readBotSessionRun,
  writeBotSessionRun,
} from '../../src/runtime/bots';
import { createRequirement } from '../../src/runtime/control-plane/persistence/requirement-store';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const value = mkdtempSync(join(tmpdir(), 'forge-bot-collab-'));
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

describe('multi-bot project collaboration, session_handoff, and concurrent path isolation', () => {
  test('allows readonly planner + scoped builder concurrently, hands off slice cleanly, and isolates overlapping builders', async () => {
    const h = tempHome();
    const repoId = 'repo_multi_demo';

    // 1. Register product-planner (readonly) and feature-builder (scoped)
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-planner',
      arguments: {
        bot_id: 'product-planner',
        name: 'Product Planner',
        bound_workspace_ids: [repoId],
        metadata: { collaborationRole: 'planner' },
        cadence_policy: {
          schemaVersion: 1,
          phases: [
            {
              id: 'plan_handoff',
              title: 'Plan & Handoff',
              objective: 'Freeze slice and hand off',
              writePolicy: 'readonly',
              exitGate: {
                requireSelectedRequirement: true,
                requiredArtifactKeys: ['userGoal', 'minimalSlice', 'verificationPlan'],
              },
              maxTurns: 3,
            },
          ],
        },
      },
    });

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-builder',
      arguments: {
        bot_id: 'feature-builder',
        name: 'Feature Builder',
        bound_workspace_ids: [repoId],
        metadata: { collaborationRole: 'builder' },
        cadence_policy: {
          schemaVersion: 1,
          phases: [
            {
              id: 'core_implementation',
              title: 'Implement',
              objective: 'Ship handed-off slice',
              writePolicy: 'scoped',
              exitGate: { requireSelectedRequirement: true, requireVerifiedEvidence: true },
              maxTurns: 4,
            },
          ],
        },
      },
    });

    // 2. Planner opens a run on repoId and freezes a requirement slice
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-planner',
      arguments: { bot_id: 'product-planner', run_id: 'run-planner-1', repo_id: repoId },
    });

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'cp-planner',
      arguments: {
        run_id: 'run-planner-1',
        summary: 'Froze audio latency slice',
        selected_requirement_id: 'REQ-AUDIO-1',
        allowed_paths: ['Features/Audio/**'],
        artifacts: {
          userGoal: 'Zero jitter on BPM change',
          minimalSlice: 'Isolate click synth scheduling off main actor',
          verificationPlan: 'Run 0-sim clock regression',
        },
      },
    });

    // 3. Planner hands off REQ-AUDIO-1 to feature-builder while planner stays active
    const handoff = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_handoff',
        request_id: 'handoff-1',
        arguments: {
          from_run_id: 'run-planner-1',
          target_bot_id: 'feature-builder',
          target_run_id: 'run-builder-audio',
          note: 'Ready for implementation',
        },
      }),
    );

    const targetRun = handoff.targetRun as {
      runId: string;
      activeRequirementId: string;
      allowedPaths: string[];
      handoffFromRunId: string;
    };
    expect(targetRun.runId).toBe('run-builder-audio');
    expect(targetRun.activeRequirementId).toBe('REQ-AUDIO-1');
    expect(targetRun.allowedPaths).toEqual(['Features/Audio/**']);
    expect(targetRun.handoffFromRunId).toBe('run-planner-1');
    expect(handoff.handedOffKeys).toEqual(['minimalSlice', 'userGoal', 'verificationPlan']);

    // 4. Builder can write inside Features/Audio/** while Planner is still active (readonly never conflicts)
    expect(
      evaluateBotWriteGuard({
        controllerHome: h,
        botRunId: 'run-builder-audio',
        repoId,
        targetPaths: ['Features/Audio/MetronomeEngine.swift'],
        isMutating: true,
        operation: 'direct_edit',
      }).allowed,
    ).toBe(true);

    // 5. Open a second builder on a DISJOINT slice (Features/Courses/**) -> both can write concurrently!
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-2',
      arguments: {
        from_run_id: 'run-planner-1',
        target_bot_id: 'feature-builder',
        target_run_id: 'run-builder-courses',
        requirement_id: 'REQ-COURSE-2',
        allowed_paths: ['Features/Courses/**'],
      },
    });

    expect(
      evaluateBotWriteGuard({
        controllerHome: h,
        botRunId: 'run-builder-courses',
        repoId,
        targetPaths: ['Features/Courses/CourseView.swift'],
        isMutating: true,
        operation: 'direct_edit',
      }).allowed,
    ).toBe(true);

    // 6. Overlapping allowed_paths on a DIFFERENT requirement are allowed at the Bot layer (delegated to Forge CAS/lease),
    // while two writers on the SAME requirement are blocked by BOT_REQUIREMENT_ALREADY_ACTIVE.
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-3',
      arguments: {
        from_run_id: 'run-planner-1',
        target_bot_id: 'feature-builder',
        target_run_id: 'run-builder-overlap',
        requirement_id: 'REQ-AUDIO-3',
        allowed_paths: ['Features/Audio/**'],
      },
    });

    const overlapVerdict = evaluateBotWriteGuard({
      controllerHome: h,
      botRunId: 'run-builder-overlap',
      repoId,
      targetPaths: ['Features/Audio/BeatClock.swift'],
      isMutating: true,
      operation: 'direct_edit',
    });
    expect(overlapVerdict.allowed).toBe(true);

    // Same requirement writer conflict is blocked, whereas readonly planner on the same requirement is allowed
    const duplicateWriter = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'dup-writer-req-1',
      arguments: {
        bot_id: 'feature-builder',
        run_id: 'run-builder-dup',
        repo_id: repoId,
        requirement_id: 'REQ-AUDIO-1',
        new_run: true,
      },
    });
    expect(duplicateWriter?.isError).toBe(true);
    expect(JSON.stringify(duplicateWriter)).toContain('BOT_REQUIREMENT_ALREADY_ACTIVE');

    // 7. project_bots returns the M:N overview of all bots and active runs on repoId
    const overview = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'project_bots',
        request_id: 'project-bots-1',
        arguments: { repo_id: repoId },
      }),
    );
    const bots = overview.bots as Array<{ botId: string; boundToRepo: boolean; activeRunIds: string[] }>;
    const activeRuns = overview.activeRuns as Array<{ runId: string; botId: string; handoffFromRunId: string | null }>;
    expect(bots.length).toBe(2);
    expect(bots.every((b) => b.boundToRepo)).toBe(true);
    expect(activeRuns.length).toBe(4);
    expect(activeRuns.some((r) => r.runId === 'run-builder-audio' && r.handoffFromRunId === 'run-planner-1')).toBe(
      true,
    );
  });

  test('handoffBotSession rejects mismatched or completed targetRunId without releasing sourceRun lock', async () => {
    const h = tempHome();
    const repoId = 'repo_handoff_guard';

    for (const botId of ['writer-a', 'writer-b']) {
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'upsert',
        request_id: `upsert-${botId}`,
        arguments: {
          bot_id: botId,
          name: botId,
          bound_workspace_ids: [repoId],
          cadence_policy: {
            schemaVersion: 2,
            phases: [{ id: 'impl', title: 'Impl', objective: 'impl', writePolicy: 'scoped' }],
          },
        },
      });
    }

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-src',
      arguments: { bot_id: 'writer-a', run_id: 'run-src', repo_id: repoId, requirement_id: 'REQ-LOCK-1' },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-other-owner',
      arguments: { bot_id: 'writer-a', run_id: 'run-other-owner', repo_id: repoId, requirement_id: 'REQ-OTHER' },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-other-repo',
      arguments: {
        bot_id: 'writer-b',
        run_id: 'run-other-repo',
        repo_id: 'repo_different',
        requirement_id: 'REQ-DIFF',
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-completed',
      arguments: { bot_id: 'writer-b', run_id: 'run-completed', repo_id: repoId, requirement_id: 'REQ-DONE' },
    });
    completeBotSessionRun(h, { runId: 'run-completed', outcome: 'clean', summary: 'finished' });

    const beforeCompleted = structuredClone(readBotSessionRun(h, 'run-completed')!);

    // 1. Owner mismatch must fail without clearing sourceRun.activeRequirementId
    const ownerErr = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-owner-mismatch',
      arguments: { from_run_id: 'run-src', target_bot_id: 'writer-b', target_run_id: 'run-other-owner' },
    });
    expect(ownerErr?.isError).toBe(true);
    expect(JSON.stringify(ownerErr)).toContain('BOT_RUN_OWNER_MISMATCH');
    expect(readBotSessionRun(h, 'run-src')?.activeRequirementId).toBe('REQ-LOCK-1');

    // 2. Repo mismatch must fail without clearing sourceRun.activeRequirementId
    const repoErr = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-repo-mismatch',
      arguments: { from_run_id: 'run-src', target_bot_id: 'writer-b', target_run_id: 'run-other-repo' },
    });
    expect(repoErr?.isError).toBe(true);
    expect(JSON.stringify(repoErr)).toContain('BOT_RUN_REPO_MISMATCH');
    expect(readBotSessionRun(h, 'run-src')?.activeRequirementId).toBe('REQ-LOCK-1');

    // 3. Completed targetRunId must fail without releasing sourceRun or mutating completed targetRun
    const completedErr = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-completed',
      arguments: {
        from_run_id: 'run-src',
        target_bot_id: 'writer-b',
        target_run_id: 'run-completed',
        artifacts: { leaked: 'should-not-write' },
      },
    });
    expect(completedErr?.isError).toBe(true);
    expect(JSON.stringify(completedErr)).toContain('BOT_RUN_ALREADY_COMPLETED');
    expect(readBotSessionRun(h, 'run-src')?.activeRequirementId).toBe('REQ-LOCK-1');
    expect(readBotSessionRun(h, 'run-completed')).toEqual(beforeCompleted);
  });

  test('handoffBotSession and spawnSpecialist enforce requirement exclusivity using existing run active phase', async () => {
    const h = tempHome();
    const repoId = 'repo_phase_exclusivity';
    const twoPhaseCadence = {
      schemaVersion: 2,
      phases: [
        { id: 'triage', title: 'Triage', objective: 'readonly triage', writePolicy: 'readonly' },
        { id: 'impl', title: 'Impl', objective: 'scoped implement', writePolicy: 'scoped' },
      ],
    };

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-parent',
      arguments: {
        bot_id: 'parent-assistant',
        name: 'Parent Assistant',
        tier: 'assistant',
        bound_workspace_ids: [repoId],
        cadence_policy: twoPhaseCadence,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-source',
      arguments: {
        bot_id: 'source-writer',
        name: 'Source Writer',
        bound_workspace_ids: [repoId],
        cadence_policy: {
          schemaVersion: 2,
          phases: [{ id: 'impl', title: 'Impl', objective: 'impl', writePolicy: 'scoped' }],
        },
      },
    });

    // Spawn specialist whose phase 0 is readonly and phase 1 is scoped, then shift it into phase 1 (scoped).
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'spawn-spec-initial',
      arguments: {
        parent_bot_id: 'parent-assistant',
        specialist_id: 'spec-two-phase',
        run_id: 'run-spec-scoped',
        repo_id: repoId,
        requirement_id: 'REQ-SPEC-OWN',
        cadence_policy: twoPhaseCadence,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_shift',
      request_id: 'shift-spec-to-impl',
      arguments: { run_id: 'run-spec-scoped', target_phase_id: 'impl' },
    });

    // Open an active writer holding REQ-SHARED.
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-holder',
      arguments: {
        bot_id: 'source-writer',
        run_id: 'run-holder',
        repo_id: repoId,
        requirement_id: 'REQ-SHARED',
        new_run: true,
      },
    });
    // Open a source run holding REQ-HANDOFF.
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-handoff-src',
      arguments: {
        bot_id: 'source-writer',
        run_id: 'run-handoff-src',
        repo_id: repoId,
        requirement_id: 'REQ-HANDOFF',
        new_run: true,
      },
    });

    // 1. spawnSpecialist reusing active scoped run must NOT bypass exclusivity for REQ-SHARED.
    const spawnConflict = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'spawn-conflict',
      arguments: {
        parent_bot_id: 'parent-assistant',
        specialist_id: 'spec-two-phase',
        run_id: 'run-spec-scoped',
        repo_id: repoId,
        requirement_id: 'REQ-SHARED',
      },
    });
    expect(spawnConflict?.isError).toBe(true);
    expect(JSON.stringify(spawnConflict)).toContain('BOT_REQUIREMENT_ALREADY_ACTIVE');

    // 2. handoffBotSession into active scoped run must release sourceRun lock on REQ-HANDOFF.
    const handoffOk = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-release-source',
      arguments: {
        from_run_id: 'run-handoff-src',
        target_bot_id: 'spec-two-phase',
        target_run_id: 'run-spec-scoped',
        requirement_id: 'REQ-HANDOFF',
      },
    });
    expect(handoffOk?.isError).not.toBe(true);
    expect(readBotSessionRun(h, 'run-handoff-src')?.activeRequirementId).toBeNull();
    expect(readBotSessionRun(h, 'run-spec-scoped')?.activeRequirementId).toBe('REQ-HANDOFF');

    // 3. handoffBotSession into active scoped run must reject REQ-SHARED owned by another writer.
    const handoffConflict = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-conflict-scoped',
      arguments: {
        from_run_id: 'run-handoff-src',
        target_bot_id: 'spec-two-phase',
        target_run_id: 'run-spec-scoped',
        requirement_id: 'REQ-SHARED',
      },
    });
    expect(handoffConflict?.isError).toBe(true);
    expect(JSON.stringify(handoffConflict)).toContain('BOT_REQUIREMENT_ALREADY_ACTIVE');
    expect(readBotSessionRun(h, 'run-spec-scoped')?.activeRequirementId).toBe('REQ-HANDOFF');
  });

  test('assertRequirementExclusive scans beyond 100 active runs without silent truncation', async () => {
    const h = tempHome();
    const repoId = 'repo_unbounded_exclusivity';
    const baseMs = Date.parse('2026-12-24T00:00:00.000Z');

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-writer-unbounded',
      arguments: {
        bot_id: 'writer-bot',
        name: 'Writer Bot',
        bound_workspace_ids: [repoId],
        cadence_policy: {
          schemaVersion: 2,
          phases: [{ id: 'impl', title: 'Impl', objective: 'impl', writePolicy: 'scoped' }],
        },
      },
    });

    // Oldest run holds REQ-OLD; 105 newer active runs push it past the old limit: 100 slice.
    writeBotSessionRun(h, {
      schemaVersion: BOT_SCHEMA_VERSION,
      runId: 'run-oldest-conflict',
      botId: 'writer-bot',
      parentRunId: null,
      repoId,
      status: 'active',
      activePhaseIndex: 0,
      activePhaseId: 'impl',
      activeRequirementId: 'REQ-OLD',
      allowedPaths: [],
      phaseArtifacts: {},
      blockedReason: null,
      phaseStartedAt: new Date(baseMs).toISOString(),
      lastShiftAt: new Date(baseMs).toISOString(),
      phaseTurns: 0,
      totalTurns: 0,
      consecutiveSameTargetTurns: 0,
      consecutiveSameFocusTurns: 0,
      consecutiveNoProgressTurns: 0,
      lastTargets: [],
      lastFocusTag: null,
      turns: [],
      shifts: [],
      createdAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString(),
    });

    for (let i = 1; i <= 105; i += 1) {
      const ts = new Date(baseMs + i * 1000).toISOString();
      writeBotSessionRun(h, {
        schemaVersion: BOT_SCHEMA_VERSION,
        runId: `run-newer-${i}`,
        botId: 'writer-bot',
        parentRunId: null,
        repoId,
        status: 'active',
        activePhaseIndex: 0,
        activePhaseId: 'impl',
        activeRequirementId: `REQ-OTHER-${i}`,
        allowedPaths: [],
        phaseArtifacts: {},
        blockedReason: null,
        phaseStartedAt: ts,
        lastShiftAt: ts,
        phaseTurns: 0,
        totalTurns: 0,
        consecutiveSameTargetTurns: 0,
        consecutiveSameFocusTurns: 0,
        consecutiveNoProgressTurns: 0,
        lastTargets: [],
        lastFocusTag: null,
        turns: [],
        shifts: [],
        createdAt: ts,
        updatedAt: ts,
      });
    }

    expect(() =>
      assertRequirementExclusive(h, {
        repoId,
        requirementId: 'REQ-OLD',
        incomingWritePolicy: 'scoped',
      }),
    ).toThrow('BOT_REQUIREMENT_ALREADY_ACTIVE');
  });

  test('handoffBotSession uses activePhaseIndex on non-completed target runs and keeps sourceRun lock if target open fails', async () => {
    const h = tempHome();
    const repoId = 'repo_handoff_non_completed';
    const twoPhaseCadence = {
      schemaVersion: 2,
      phases: [
        { id: 'triage', title: 'Triage', objective: 'readonly triage', writePolicy: 'readonly' },
        { id: 'impl', title: 'Impl', objective: 'scoped implement', writePolicy: 'scoped' },
      ],
    };

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-two-phase-target',
      arguments: {
        bot_id: 'target-two-phase',
        name: 'Target Two Phase',
        bound_workspace_ids: [repoId],
        cadence_policy: twoPhaseCadence,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-src-writer',
      arguments: {
        bot_id: 'src-writer',
        name: 'Source Writer',
        bound_workspace_ids: [repoId],
        cadence_policy: {
          schemaVersion: 2,
          phases: [{ id: 'impl', title: 'Impl', objective: 'impl', writePolicy: 'scoped' }],
        },
      },
    });

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-src-lock',
      arguments: {
        bot_id: 'src-writer',
        run_id: 'run-src-lock',
        repo_id: repoId,
        requirement_id: 'REQ-NON-COMPLETED-LOCK',
        new_run: true,
      },
    });

    const nowIso = new Date().toISOString();
    // Non-active, non-completed run sitting at phase 1 (scoped)
    writeBotSessionRun(h, {
      schemaVersion: BOT_SCHEMA_VERSION,
      runId: 'run-target-paused',
      botId: 'target-two-phase',
      parentRunId: null,
      repoId,
      status: 'paused' as never,
      activePhaseIndex: 1,
      activePhaseId: 'impl',
      activeRequirementId: 'REQ-PREV',
      allowedPaths: [],
      phaseArtifacts: {},
      blockedReason: null,
      phaseStartedAt: nowIso,
      lastShiftAt: nowIso,
      phaseTurns: 0,
      totalTurns: 0,
      consecutiveSameTargetTurns: 0,
      consecutiveSameFocusTurns: 0,
      consecutiveNoProgressTurns: 0,
      lastTargets: [],
      lastFocusTag: null,
      turns: [],
      shifts: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Holder on REQ-BUSY
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-busy-holder',
      arguments: {
        bot_id: 'src-writer',
        run_id: 'run-busy-holder',
        repo_id: repoId,
        requirement_id: 'REQ-BUSY',
        new_run: true,
      },
    });

    // Handing off REQ-BUSY to non-completed phase-1 (scoped) target must fail with exclusivity error.
    const conflict = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-paused-conflict',
      arguments: {
        from_run_id: 'run-src-lock',
        target_bot_id: 'target-two-phase',
        target_run_id: 'run-target-paused',
        requirement_id: 'REQ-BUSY',
      },
    });
    expect(conflict?.isError).toBe(true);
    expect(JSON.stringify(conflict)).toContain('BOT_REQUIREMENT_ALREADY_ACTIVE');
    expect(readBotSessionRun(h, 'run-src-lock')?.activeRequirementId).toBe('REQ-NON-COMPLETED-LOCK');
  });

  test('handoffBotSession clears sourceRun lock when resumed readonly target resets to writable phase 0', async () => {
    const h = tempHome();
    const repoId = 'repo_handoff_reset_policy';
    const writeFirstCadence = {
      schemaVersion: 2,
      phases: [
        { id: 'impl', title: 'Impl', objective: 'scoped implement', writePolicy: 'scoped' },
        { id: 'review', title: 'Review', objective: 'readonly review', writePolicy: 'readonly' },
      ],
    };

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-src-reset',
      arguments: {
        bot_id: 'src-reset-writer',
        name: 'Source Reset Writer',
        bound_workspace_ids: [repoId],
        cadence_policy: writeFirstCadence,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-tgt-reset',
      arguments: {
        bot_id: 'tgt-reset-writer',
        name: 'Target Reset Writer',
        bound_workspace_ids: [repoId],
        cadence_policy: writeFirstCadence,
      },
    });

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-src-reset',
      arguments: {
        bot_id: 'src-reset-writer',
        run_id: 'run-src-reset',
        repo_id: repoId,
        requirement_id: 'REQ-RESET-OWNERSHIP',
        new_run: true,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-tgt-reset',
      arguments: {
        bot_id: 'tgt-reset-writer',
        run_id: 'run-tgt-reset',
        repo_id: repoId,
        requirement_id: 'REQ-OLD-TARGET',
        new_run: true,
      },
    });
    // Move target run into readonly phase 1 before handoff.
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_shift',
      request_id: 'shift-tgt-review',
      arguments: { run_id: 'run-tgt-reset', target_phase_id: 'review' },
    });

    // Create REQ-RESET-OWNERSHIP and activate release policy so resuming the
    // readonly target (currently on REQ-OLD-TARGET) triggers reset to writable phase 0.
    createRequirement(
      { controllerHome: h },
      {
        repoId,
        requirementId: 'REQ-RESET-OWNERSHIP',
        title: 'REQ-RESET-OWNERSHIP',
        status: 'active',
        outcomeStatement: 'verify handoff lock release after reset',
        acceptanceCriteria: ['release source lock'],
      },
    );
    const policyRes = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_repo_policy',
      request_id: 'set-policy-reset-ownership',
      arguments: {
        repo_id: repoId,
        enforcement_mode: 'advisory',
        release_requirement_id: 'REQ-RESET-OWNERSHIP',
      },
    });
    expect(policyRes?.isError).not.toBe(true);

    const handoffRes = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'handoff-reset-to-impl',
      arguments: {
        from_run_id: 'run-src-reset',
        target_bot_id: 'tgt-reset-writer',
        target_run_id: 'run-tgt-reset',
      },
    });
    expect(handoffRes?.isError).not.toBe(true);
    expect(readBotSessionRun(h, 'run-tgt-reset')?.activePhaseId).toBe('impl');
    expect(readBotSessionRun(h, 'run-tgt-reset')?.activeRequirementId).toBe('REQ-RESET-OWNERSHIP');
    // Must release sourceRun lock because opened target run is now in writable phase 0.
    expect(readBotSessionRun(h, 'run-src-reset')?.activeRequirementId).toBeNull();
  });

  test('shiftBotSessionPhase blocks wrap-around to writable phase 0 when another writable run owns release requirement', async () => {
    const h = tempHome();
    const repoId = 'repo_phase0_wrap_exclusivity';
    const writeFirstCadence = {
      schemaVersion: 2,
      phases: [
        { id: 'impl', title: 'Impl', objective: 'scoped implement', writePolicy: 'scoped' },
        { id: 'review', title: 'Review', objective: 'readonly review', writePolicy: 'readonly' },
      ],
    };

    createRequirement(
      { controllerHome: h },
      {
        repoId,
        requirementId: 'REQ-WRAP-EXCL',
        title: 'REQ-WRAP-EXCL',
        status: 'active',
        outcomeStatement: 'verify phase 0 wrap exclusivity',
        acceptanceCriteria: ['block conflicting writable wrap'],
      },
    );
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-wrap-a',
      arguments: {
        bot_id: 'wrap-writer-a',
        name: 'Wrap Writer A',
        bound_workspace_ids: [repoId],
        cadence_policy: writeFirstCadence,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'upsert-wrap-b',
      arguments: {
        bot_id: 'wrap-writer-b',
        name: 'Wrap Writer B',
        bound_workspace_ids: [repoId],
        cadence_policy: writeFirstCadence,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_repo_policy',
      request_id: 'set-policy-wrap-excl',
      arguments: {
        repo_id: repoId,
        enforcement_mode: 'advisory',
        release_requirement_id: 'REQ-WRAP-EXCL',
      },
    });

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-wrap-a',
      arguments: {
        bot_id: 'wrap-writer-a',
        run_id: 'run-wrap-a',
        repo_id: repoId,
        requirement_id: 'REQ-WRAP-EXCL',
        new_run: true,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-wrap-b',
      arguments: {
        bot_id: 'wrap-writer-b',
        run_id: 'run-wrap-b',
        repo_id: repoId,
        requirement_id: 'REQ-WRAP-EXCL',
        new_run: true,
      },
    });
    // Move A into readonly review so B can legally take ownership of REQ-WRAP-EXCL in phase 0.
    const shiftAReview = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_shift',
      request_id: 'shift-wrap-a-review',
      arguments: { run_id: 'run-wrap-a', target_phase_id: 'review' },
    });
    expect(shiftAReview?.isError).not.toBe(true);

    const openB = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'open-wrap-b-again',
      arguments: {
        bot_id: 'wrap-writer-b',
        run_id: 'run-wrap-b',
        repo_id: repoId,
        requirement_id: 'REQ-WRAP-EXCL',
      },
    });
    expect(openB?.isError).not.toBe(true);

    // Wrapping A back to writable phase 0 must fail while B owns REQ-WRAP-EXCL.
    const wrapConflict = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_shift',
      request_id: 'shift-wrap-a-impl-conflict',
      arguments: { run_id: 'run-wrap-a', target_phase_id: 'impl' },
    });
    expect(wrapConflict?.isError).toBe(true);
    expect(JSON.stringify(wrapConflict)).toContain('BOT_REQUIREMENT_ALREADY_ACTIVE');
    expect(readBotSessionRun(h, 'run-wrap-a')?.activePhaseId).toBe('review');
    expect(readBotSessionRun(h, 'run-wrap-b')?.activeRequirementId).toBe('REQ-WRAP-EXCL');
  });

  test('spawnSpecialist rolls back newly created specialist profile when openBotSession fails', async () => {
    const h = tempHome();
    const repoId = 'repo_spawn_rollback';

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'rb-parent',
      arguments: {
        bot_id: 'rb-parent-assistant',
        name: 'Parent Assistant',
        tier: 'assistant',
        default_repo_id: repoId,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'rb-other',
      arguments: {
        bot_id: 'rb-other-bot',
        name: 'Other Bot',
        tier: 'assistant',
        default_repo_id: repoId,
      },
    });
    const openedOther = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'rb-open-other',
      arguments: {
        bot_id: 'rb-other-bot',
        run_id: 'run-owned-by-other',
        repo_id: repoId,
        requirement_id: 'REQ-RB-OTHER',
        new_run: true,
      },
    });
    expect(openedOther?.isError).not.toBe(true);

    const failedSpawn = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'rb-spawn-fail',
      arguments: {
        parent_bot_id: 'rb-parent-assistant',
        specialist_id: 'orphan-specialist',
        run_id: 'run-owned-by-other',
        repo_id: repoId,
        requirement_id: 'REQ-RB-NEW',
      },
    });
    expect(failedSpawn?.isError).toBe(true);
    expect(JSON.stringify(failedSpawn)).toContain('BOT_RUN_OWNER_MISMATCH');
    expect(getBotProfile(h, 'orphan-specialist')).toBeNull();
  });

  test('spawnSpecialist rolls back archived specialist profile when openBotSession fails', async () => {
    const h = tempHome();
    const repoId = 'repo_spawn_arch_rollback';

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'rba-parent',
      arguments: {
        bot_id: 'rba-parent-assistant',
        name: 'Parent Assistant',
        tier: 'assistant',
        default_repo_id: repoId,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'rba-spec',
      arguments: {
        bot_id: 'rba-archived-specialist',
        name: 'Archived Specialist',
        tier: 'specialist',
        parent_bot_id: 'rba-parent-assistant',
        lifecycle: 'archived',
        role_summary: 'Original archived role',
        default_repo_id: repoId,
      },
    });
    const before = getBotProfile(h, 'rba-archived-specialist');
    expect(before?.lifecycle).toBe('archived');

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'rba-other',
      arguments: {
        bot_id: 'rba-other-bot',
        name: 'Other Bot',
        tier: 'assistant',
        default_repo_id: repoId,
      },
    });
    const openedOther = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'rba-open-other',
      arguments: {
        bot_id: 'rba-other-bot',
        run_id: 'run-rba-owned-by-other',
        repo_id: repoId,
        requirement_id: 'REQ-RBA-OTHER',
        new_run: true,
      },
    });
    expect(openedOther?.isError).not.toBe(true);

    const failedSpawn = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'rba-spawn-fail',
      arguments: {
        parent_bot_id: 'rba-parent-assistant',
        specialist_id: 'rba-archived-specialist',
        name: 'Mutated Specialist Name',
        role_summary: 'Mutated role',
        lifecycle: 'ephemeral',
        run_id: 'run-rba-owned-by-other',
        repo_id: repoId,
        requirement_id: 'REQ-RBA-NEW',
      },
    });
    expect(failedSpawn?.isError).toBe(true);
    expect(JSON.stringify(failedSpawn)).toContain('BOT_RUN_OWNER_MISMATCH');
    expect(getBotProfile(h, 'rba-archived-specialist')).toEqual(before);
  });

  test('handoffBotSession resolves archived bot redirect before exclusivity check and returns resolved targetBot', async () => {
    const h = tempHome();
    const repoId = 'repo_handoff_archived_redirect';

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'har-src',
      arguments: {
        bot_id: 'har-source',
        name: 'Source Planner',
        default_repo_id: repoId,
        cadence_policy: {
          schemaVersion: 1,
          phases: [{ id: 'plan', title: 'Plan', objective: 'Plan slice', writePolicy: 'readonly' }],
        },
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'har-archived',
      arguments: {
        bot_id: 'har-archived-readonly',
        name: 'Archived Readonly',
        lifecycle: 'archived',
        default_repo_id: repoId,
        cadence_policy: {
          schemaVersion: 1,
          phases: [{ id: 'inspect', title: 'Inspect', objective: 'Inspect slice', writePolicy: 'readonly' }],
        },
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'har-default-writer',
      arguments: {
        bot_id: 'har-default-writer',
        name: 'Default Writer',
        default_repo_id: repoId,
        cadence_policy: {
          schemaVersion: 1,
          phases: [{ id: 'implement', title: 'Implement', objective: 'Implement slice', writePolicy: 'open' }],
        },
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'har-existing-writer',
      arguments: {
        bot_id: 'har-existing-writer',
        name: 'Existing Writer',
        default_repo_id: repoId,
        cadence_policy: {
          schemaVersion: 1,
          phases: [{ id: 'implement', title: 'Implement', objective: 'Implement slice', writePolicy: 'open' }],
        },
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_repo_policy',
      request_id: 'har-policy',
      arguments: {
        repo_id: repoId,
        enforcement_mode: 'advisory',
        default_bot_id: 'har-default-writer',
      },
    });

    const openedSrc = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'har-open-src',
        arguments: {
          bot_id: 'har-source',
          run_id: 'run-har-src',
          repo_id: repoId,
          requirement_id: 'REQ-HAR-1',
          new_run: true,
        },
      }),
    );
    expect((openedSrc.run as Record<string, unknown>).activeRequirementId).toBe('REQ-HAR-1');

    // Existing writer already holds REQ-HAR-1, so handing off to archived readonly bot
    // (which redirects to open writer har-default-writer) must fail exclusivity check.
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'har-open-writer',
      arguments: {
        bot_id: 'har-existing-writer',
        run_id: 'run-har-existing-writer',
        repo_id: repoId,
        requirement_id: 'REQ-HAR-1',
        new_run: true,
      },
    });

    const blockedHandoff = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'har-handoff-blocked',
      arguments: {
        from_run_id: 'run-har-src',
        target_bot_id: 'har-archived-readonly',
        requirement_id: 'REQ-HAR-1',
      },
    });
    expect(blockedHandoff?.isError).toBe(true);
    expect(JSON.stringify(blockedHandoff)).toContain('BOT_REQUIREMENT_ALREADY_ACTIVE');

    // Complete existing writer so redirect succeeds and returns resolved targetBot + clears source binding.
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_complete',
      request_id: 'har-complete-writer',
      arguments: {
        run_id: 'run-har-existing-writer',
        outcome: 'clean',
      },
    });

    const okHandoff = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_handoff',
        request_id: 'har-handoff-ok',
        arguments: {
          from_run_id: 'run-har-src',
          target_bot_id: 'har-archived-readonly',
          requirement_id: 'REQ-HAR-1',
        },
      }),
    );
    expect((okHandoff.targetBot as Record<string, unknown>).botId).toBe('har-default-writer');
    expect((okHandoff.sourceRun as Record<string, unknown>).activeRequirementId).toBeNull();
    expect((okHandoff.directive as Record<string, unknown>).phaseId).toBe('implement');
    expect((okHandoff.directive as Record<string, unknown>).writePolicy).toBe('open');

    // Re-open competing writer and pass an explicit non-existent target_run_id:
    // redirect must still occur before exclusivity check and when opening the new run.
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'har-open-writer-2',
      arguments: {
        bot_id: 'har-existing-writer',
        run_id: 'run-har-existing-writer-2',
        repo_id: repoId,
        requirement_id: 'REQ-HAR-2',
        new_run: true,
      },
    });
    const blockedExplicitNew = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_handoff',
      request_id: 'har-handoff-explicit-new-blocked',
      arguments: {
        from_run_id: 'run-har-src',
        target_bot_id: 'har-archived-readonly',
        target_run_id: 'run-har-redirect-explicit-blocked',
        requirement_id: 'REQ-HAR-2',
      },
    });
    expect(blockedExplicitNew?.isError).toBe(true);
    expect(JSON.stringify(blockedExplicitNew)).toContain('BOT_REQUIREMENT_ALREADY_ACTIVE');

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_complete',
      request_id: 'har-complete-writer-2',
      arguments: {
        run_id: 'run-har-existing-writer-2',
        outcome: 'clean',
      },
    });
    const okExplicitNew = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_handoff',
        request_id: 'har-handoff-explicit-new-ok',
        arguments: {
          from_run_id: 'run-har-src',
          target_bot_id: 'har-archived-readonly',
          target_run_id: 'run-har-redirect-explicit-ok',
          requirement_id: 'REQ-HAR-2',
        },
      }),
    );
    expect((okExplicitNew.targetBot as Record<string, unknown>).botId).toBe('har-default-writer');
    expect((okExplicitNew.targetRun as Record<string, unknown>).runId).toBe('run-har-redirect-explicit-ok');
    expect((okExplicitNew.targetRun as Record<string, unknown>).botId).toBe('har-default-writer');
    expect((okExplicitNew.directive as Record<string, unknown>).writePolicy).toBe('open');
  });

  test('spawnSpecialist rejects archived parent, lifecycle=archived, and hijacking archived non-owned profiles', async () => {
    const h = tempHome();
    const repoId = 'repo_spawn_arch_guards';

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'sag-active-parent',
      arguments: {
        bot_id: 'sag-active-parent',
        name: 'Active Parent',
        tier: 'assistant',
        default_repo_id: repoId,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'sag-archived-parent',
      arguments: {
        bot_id: 'sag-archived-parent',
        name: 'Archived Parent',
        tier: 'assistant',
        lifecycle: 'archived',
        default_repo_id: repoId,
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'sag-other-spec',
      arguments: {
        bot_id: 'sag-other-archived-spec',
        name: 'Other Archived Specialist',
        tier: 'specialist',
        parent_bot_id: 'sag-archived-parent',
        lifecycle: 'archived',
        default_repo_id: repoId,
      },
    });
    const archivedParentBefore = getBotProfile(h, 'sag-archived-parent');
    const otherSpecBefore = getBotProfile(h, 'sag-other-archived-spec');

    const fromArchivedParent = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'sag-fail-parent-archived',
      arguments: {
        parent_bot_id: 'sag-archived-parent',
        specialist_id: 'sag-new-from-archived',
        repo_id: repoId,
        requirement_id: 'REQ-SAG-1',
      },
    });
    expect(fromArchivedParent?.isError).toBe(true);
    expect(JSON.stringify(fromArchivedParent)).toContain('BOT_PARENT_ARCHIVED');

    const withArchivedLifecycle = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'sag-fail-lifecycle-archived',
      arguments: {
        parent_bot_id: 'sag-active-parent',
        specialist_id: 'sag-new-archived-lc',
        lifecycle: 'archived',
        repo_id: repoId,
        requirement_id: 'REQ-SAG-2',
      },
    });
    expect(withArchivedLifecycle?.isError).toBe(true);
    expect(JSON.stringify(withArchivedLifecycle)).toContain('BOT_SPAWN_LIFECYCLE_ARCHIVED');
    expect(getBotProfile(h, 'sag-new-archived-lc')).toBeNull();

    const hijackAssistant = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'sag-fail-hijack-assistant',
      arguments: {
        parent_bot_id: 'sag-active-parent',
        specialist_id: 'sag-archived-parent',
        repo_id: repoId,
        requirement_id: 'REQ-SAG-3',
      },
    });
    expect(hijackAssistant?.isError).toBe(true);
    expect(JSON.stringify(hijackAssistant)).toContain('BOT_SPECIALIST_OWNER_MISMATCH');
    expect(getBotProfile(h, 'sag-archived-parent')).toEqual(archivedParentBefore);

    const hijackOtherSpecialist = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'spawn_specialist',
      request_id: 'sag-fail-hijack-spec',
      arguments: {
        parent_bot_id: 'sag-active-parent',
        specialist_id: 'sag-other-archived-spec',
        repo_id: repoId,
        requirement_id: 'REQ-SAG-4',
      },
    });
    expect(hijackOtherSpecialist?.isError).toBe(true);
    expect(JSON.stringify(hijackOtherSpecialist)).toContain('BOT_SPECIALIST_OWNER_MISMATCH');
    expect(getBotProfile(h, 'sag-other-archived-spec')).toEqual(otherSpecBefore);
  });
});
