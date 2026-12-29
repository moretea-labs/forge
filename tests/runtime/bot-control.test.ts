import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkflowAssetDraft } from '../../packages/workflow-runtime/api/index';
import {
  getCoreCapabilityExecutionSchema,
  listCapabilityDescriptors,
} from '../../src/runtime/control-plane/facade/capability-registry';
import { writeWorkflowAssetContent } from '../../src/runtime/control-plane/persistence/workflow-content-store';
import {
  recordWorkflowBindings,
  registerWorkflowFeatureAsset,
} from '../../src/runtime/control-plane/persistence/workflow-registry-store';
import { botProfilesPath } from '../../src/runtime/bots';
import { callCoreCapabilityAdapter } from '../../adapters/mcp/runtime-gateway/core-capability-adapter';
import { enforceBotWriteGuard, evaluateBotWriteGuard } from '../../src/runtime/bots';
import {
  createRequirement,
  readRequirement,
  reviseRequirementSemantic,
} from '../../src/runtime/control-plane/persistence/requirement-store';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const value = mkdtempSync(join(tmpdir(), 'forge-bot-control-'));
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

describe('bot.control opt-in capability', () => {
  test('is registered in capability registry with zero default bots or guidance', async () => {
    const descriptors = listCapabilityDescriptors();
    expect(descriptors.some((d) => d.capabilityId === 'bot.control')).toBe(true);
    const schema = getCoreCapabilityExecutionSchema('bot.control') as { actions?: Record<string, unknown> };
    expect(schema?.actions?.upsert).toBeDefined();
    expect(schema?.actions?.session_checkpoint).toBeDefined();
    expect(schema?.actions?.session_shift).toBeDefined();

    const h = tempHome();
    const listed = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'list',
        request_id: 'bot-list-empty',
        arguments: {},
      }),
    );
    expect(listed.bots).toEqual([]);
  });

  test('supports pure bot without cadence policy and binds optional workflow metadata', async () => {
    const h = tempHome();
    const draft: WorkflowAssetDraft = {
      schemaVersion: 1,
      workflowId: 'custom.echo-workflow',
      version: '1',
      title: 'Custom Echo Workflow',
      inputContract: { note: { type: 'string', required: false } },
      steps: [{ stepId: 'step-1', capabilityId: 'noop', input: {} }],
    };
    const written = writeWorkflowAssetContent({ kind: 'controller', controllerHome: h }, draft);
    const registered = registerWorkflowFeatureAsset({
      controllerHome: h,
      scope: { kind: 'controller' },
      asset: written.asset,
      contentLocation: { kind: 'controller', path: written.path },
      status: 'active',
    });
    recordWorkflowBindings({
      controllerHome: h,
      scope: { kind: 'controller' },
      expectedIdentity: registered.value,
      bindings: [{ capabilityId: 'noop', pluginId: 'test', actionId: 'noop' }],
    });

    const upserted = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'upsert',
        request_id: 'bot-upsert-1',
        arguments: {
          bot_id: 'minimal-bot',
          name: 'Minimal Bot',
          system_instructions: 'Follow user instructions only.',
          workflow_id: 'custom.echo-workflow',
        },
      }),
    );
    expect(existsSync(botProfilesPath(h))).toBe(true);
    expect((upserted.boundWorkflow as { found: boolean; status: string }).found).toBe(true);
    expect((upserted.boundWorkflow as { status: string }).status).toBe('active');

    const opened = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'bot-open-1',
        arguments: { bot_id: 'minimal-bot', run_id: 'run-minimal-1' },
      }),
    );
    expect(opened.directive).toBeNull();
  });

  test('enforces turn budget, time interval, anti-spin, and explicit schedule_tick phase shifts', async () => {
    const h = tempHome();
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'bot-upsert-cadence',
      arguments: {
        bot_id: 'cadence-bot',
        name: 'Cadence Bot',
        cadence_policy: {
          schemaVersion: 1,
          cadenceIntervalMinutes: 30,
          antiSpin: { maxConsecutiveSameTargetTurns: 2, requireRequirementProgress: true },
          phases: [
            { id: 'audit', title: 'Audit', objective: 'Review requirements and blockers', maxTurns: 2 },
            { id: 'implement', title: 'Implement', objective: 'Deliver scoped changes', maxTurns: 3, maxMinutes: 45 },
            { id: 'optimize', title: 'Optimize', objective: 'Review outcomes and improve', maxTurns: 2 },
          ],
        },
      },
    });

    const t0 = '2026-12-17T10:00:00.000Z';
    const opened = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'bot-open-cadence',
        arguments: { bot_id: 'cadence-bot', run_id: 'run-cadence-1', now: t0 },
      }),
    );
    expect((opened.directive as { phaseId: string }).phaseId).toBe('audit');

    // Turn 1 in audit: stays in audit
    const cp1 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'bot-cp-1',
        arguments: {
          run_id: 'run-cadence-1',
          summary: 'Reviewed open backlog',
          touched_targets: ['docs/roadmap.md'],
          now: '2026-12-17T10:05:00.000Z',
        },
      }),
    );
    expect(cp1.shifted).toBe(false);
    expect((cp1.directive as { phaseId: string }).phaseId).toBe('audit');

    // Turn 2 in audit: hits maxTurns=2 -> automatically shifts to implement
    const cp2 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'bot-cp-2',
        arguments: {
          run_id: 'run-cadence-1',
          summary: 'Selected P0 requirement',
          touched_targets: ['docs/spec.md'],
          now: '2026-12-17T10:10:00.000Z',
        },
      }),
    );
    expect(cp2.shifted).toBe(true);
    expect(cp2.shiftReason).toBe('turn_budget_exhausted');
    expect((cp2.directive as { phaseId: string }).phaseId).toBe('implement');

    // Anti-spin test in implement: touching same file twice without closing a requirement forces shift to optimize
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'bot-cp-3',
      arguments: {
        run_id: 'run-cadence-1',
        summary: 'Tweaked widget styling',
        touched_targets: ['src/widget.ts'],
        now: '2026-12-17T10:15:00.000Z',
      },
    });
    const cp4 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'bot-cp-4',
        arguments: {
          run_id: 'run-cadence-1',
          summary: 'Tweaked same widget styling again',
          touched_targets: ['src/widget.ts'],
          now: '2026-12-17T10:20:00.000Z',
        },
      }),
    );
    expect(cp4.shifted).toBe(true);
    expect(cp4.shiftReason).toBe('anti_spin_triggered');
    expect((cp4.directive as { phaseId: string }).phaseId).toBe('optimize');

    // Time interval check: 35 minutes later without turns -> directive flags cadence_interval_elapsed
    const dirLater = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_directive',
        request_id: 'bot-dir-later',
        arguments: { run_id: 'run-cadence-1', now: '2026-12-17T10:55:00.000Z' },
      }),
    );
    expect((dirLater.directive as { shiftRequired: boolean }).shiftRequired).toBe(true);
    expect((dirLater.directive as { shiftReason: string }).shiftReason).toBe('cadence_interval_elapsed');

    // Explicit Scheduler-style forced shift wraps optimize -> audit
    const shifted = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_shift',
        request_id: 'bot-shift-tick',
        arguments: {
          run_id: 'run-cadence-1',
          reason: 'schedule_tick',
          note: 'Periodic forced direction shift',
          now: '2026-12-17T11:00:00.000Z',
        },
      }),
    );
    expect(shifted.shifted).toBe(true);
    expect(shifted.shiftReason).toBe('schedule_tick');
    expect((shifted.directive as { phaseId: string }).phaseId).toBe('audit');
  });

  test('auto-resumes stateless callers, auto-shifts after elapsed window, catches cross-file focus spin, and pins active requirement', async () => {
    const h = tempHome();
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'bot-upsert-hardened',
      arguments: {
        bot_id: 'product-dev',
        name: 'Product Dev Bot',
        cadence_policy: {
          schemaVersion: 1,
          cadenceIntervalMinutes: 45,
          antiSpin: {
            maxConsecutiveSameTargetTurns: 2,
            maxConsecutiveSameFocusTurns: 2,
            requireRequirementProgress: true,
          },
          phases: [
            { id: 'requirement_audit', title: 'Audit', objective: 'Pick P0 requirement', maxTurns: 1 },
            { id: 'design_slice', title: 'Design', objective: 'Frame root cause', maxTurns: 2 },
            { id: 'core_implementation', title: 'Implement', objective: 'Ship requirement slice', maxTurns: 4 },
          ],
        },
      },
    });

    // Stateless open creates a run for repo_demo
    const opened1 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'bot-stateless-open-1',
        arguments: { bot_id: 'product-dev', repo_id: 'repo_demo', now: '2026-12-17T10:00:00.000Z' },
      }),
    );
    const runId = (opened1.run as { runId: string }).runId;
    expect(opened1.resumed).toBe(false);
    expect(opened1.autoShifted).toBe(false);

    // Stateless second open without run_id automatically resumes the exact same run
    const opened2 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'bot-stateless-open-2',
        arguments: { bot_id: 'product-dev', repo_id: 'repo_demo', now: '2026-12-17T10:05:00.000Z' },
      }),
    );
    expect(opened2.resumed).toBe(true);
    expect((opened2.run as { runId: string }).runId).toBe(runId);

    // Checkpoint pins REQ-DEMO-P0 and shifts requirement_audit -> design_slice
    const cpAudit = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'bot-cp-audit',
        arguments: {
          run_id: runId,
          summary: 'Audited backlog and selected P0 medication hero requirement',
          selected_requirement_id: 'REQ-DEMO-P0',
          now: '2026-12-17T10:10:00.000Z',
        },
      }),
    );
    expect(cpAudit.shifted).toBe(true);
    expect((cpAudit.directive as { phaseId: string; activeRequirementId: string | null }).phaseId).toBe('design_slice');
    expect((cpAudit.directive as { activeRequirementId: string | null }).activeRequirementId).toBe('REQ-DEMO-P0');

    // Auto-shift on session_open after cadenceIntervalMinutes (45m) has elapsed: design_slice -> core_implementation
    const openedAfterWindow = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'bot-stateless-open-elapsed',
        arguments: { bot_id: 'product-dev', repo_id: 'repo_demo', now: '2026-12-17T11:00:00.000Z' },
      }),
    );
    expect(openedAfterWindow.resumed).toBe(true);
    expect(openedAfterWindow.autoShifted).toBe(true);
    expect(openedAfterWindow.shiftReason).toBe('cadence_interval_elapsed');
    expect((openedAfterWindow.directive as { phaseId: string; activeRequirementId: string | null }).phaseId).toBe(
      'core_implementation',
    );
    expect((openedAfterWindow.directive as { activeRequirementId: string | null }).activeRequirementId).toBe(
      'REQ-DEMO-P0',
    );

    // Cross-file same-focus_tag anti-spin (e.g. touching different files all for i18n polish) wraps back to requirement_audit and clears activeRequirementId
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'bot-cp-i18n-1',
      arguments: {
        run_id: runId,
        summary: 'Polished i18n strings in HomeHDScene',
        focus_tag: 'i18n',
        touched_targets: ['Features/Home/HomeHDScene.swift'],
        now: '2026-12-17T11:05:00.000Z',
      },
    });
    const cpSpin = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'bot-cp-i18n-2',
        arguments: {
          run_id: runId,
          summary: 'Polished i18n strings in HomePDScene',
          focus_tag: 'I18N',
          touched_targets: ['Features/Home/HomePDScene.swift'],
          now: '2026-12-17T11:10:00.000Z',
        },
      }),
    );
    expect(cpSpin.shifted).toBe(true);
    expect(cpSpin.shiftReason).toBe('anti_spin_triggered');
    expect((cpSpin.directive as { phaseId: string; activeRequirementId: string | null }).phaseId).toBe(
      'requirement_audit',
    );
    expect((cpSpin.directive as { activeRequirementId: string | null }).activeRequirementId).toBeNull();

    // new_run=true explicitly creates a distinct run even when an active run exists
    const openedNew = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'bot-stateless-open-new',
        arguments: { bot_id: 'product-dev', repo_id: 'repo_demo', new_run: true, now: '2026-12-17T11:15:00.000Z' },
      }),
    );
    expect(openedNew.resumed).toBe(false);
    expect((openedNew.run as { runId: string }).runId).not.toBe(runId);
  });

  test('catches topic-hopping no-progress busywork, records evidence_refs, and manages session_complete + delete_run lifecycle', async () => {
    const h = tempHome();
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'bot-upsert-v3',
      arguments: {
        bot_id: 'strict-dev',
        name: 'Strict Dev Bot',
        cadence_policy: {
          schemaVersion: 1,
          cadenceIntervalMinutes: 40,
          antiSpin: {
            maxConsecutiveNoProgressTurns: 3,
            requireRequirementProgress: true,
          },
          phases: [
            { id: 'implement', title: 'Implement', objective: 'Deliver requirement', maxTurns: 6, maxMinutes: 30 },
            { id: 'audit', title: 'Audit', objective: 'Re-audit backlog', maxTurns: 2 },
          ],
        },
      },
    });

    const opened = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'v3-open',
        arguments: { bot_id: 'strict-dev', repo_id: 'repo_x', now: '2026-12-17T10:00:00.000Z' },
      }),
    );
    const runId = (opened.run as { runId: string }).runId;
    expect((opened.directive as { remainingTurns: number; remainingMinutes: number }).remainingTurns).toBe(6);
    expect((opened.directive as { remainingMinutes: number }).remainingMinutes).toBe(30);

    // 3 consecutive turns touching different files & different focus_tags with 0 closed requirements -> anti_spin_triggered
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'v3-cp-1',
      arguments: {
        run_id: runId,
        summary: 'Refactored helper A',
        focus_tag: 'refactor',
        touched_targets: ['src/a.ts'],
        evidence_refs: ['commit:aaa111', 'test:unit-pass'],
        now: '2026-12-17T10:05:00.000Z',
      },
    });
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'v3-cp-2',
      arguments: {
        run_id: runId,
        summary: 'Tweaked copy B',
        focus_tag: 'i18n',
        touched_targets: ['src/b.ts'],
        now: '2026-12-17T10:10:00.000Z',
      },
    });
    const cp3 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'v3-cp-3',
        arguments: {
          run_id: runId,
          summary: 'Added comments C',
          focus_tag: 'docs',
          touched_targets: ['src/c.ts'],
          now: '2026-12-17T10:15:00.000Z',
        },
      }),
    );
    expect(cp3.shifted).toBe(true);
    expect(cp3.shiftReason).toBe('anti_spin_triggered');
    expect((cp3.directive as { phaseId: string; lastShiftReason: string }).phaseId).toBe('audit');
    expect((cp3.directive as { lastShiftReason: string }).lastShiftReason).toBe('anti_spin_triggered');
    expect((cp3.run as { turns: Array<{ evidenceRefs?: string[] }> }).turns[0]?.evidenceRefs).toEqual([
      'commit:aaa111',
      'test:unit-pass',
    ]);

    // Complete the run and verify list_runs filtering + fresh run on next session_open + delete_run
    const completed = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_complete',
        request_id: 'v3-complete',
        arguments: { run_id: runId, summary: 'Milestone closed cleanly', now: '2026-12-17T10:20:00.000Z' },
      }),
    );
    expect(completed.completed).toBe(true);
    expect((completed.run as { status: string }).status).toBe('completed');

    const completedRuns = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'list_runs',
        request_id: 'v3-list-completed',
        arguments: { bot_id: 'strict-dev', repo_id: 'repo_x', status: 'completed' },
      }),
    );
    expect((completedRuns.runs as Array<{ runId: string }>).map((r) => r.runId)).toEqual([runId]);

    const reopened = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'v3-open-after-complete',
        arguments: { bot_id: 'strict-dev', repo_id: 'repo_x', now: '2026-12-17T10:25:00.000Z' },
      }),
    );
    expect(reopened.resumed).toBe(false);
    expect((reopened.run as { runId: string }).runId).not.toBe(runId);

    const deleted = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'delete_run',
        request_id: 'v3-delete',
        arguments: { run_id: runId },
      }),
    );
    expect(deleted.deleted).toBe(true);
  });

  test('enforces phase exitGate (required artifacts, verified evidence, denied paths, scoped bounds) and autoFocusRules hidden spin detection', async () => {
    const h = tempHome();
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'bot-upsert-v4-gates',
      arguments: {
        bot_id: 'gated-dev',
        name: 'Gated Dev Bot',
        cadence_policy: {
          schemaVersion: 1,
          cadenceIntervalMinutes: 45,
          antiSpin: {
            maxConsecutiveSameFocusTurns: 2,
            requireRequirementProgress: true,
            autoFocusRules: [{ focusTag: 'i18n', pathPatterns: ['*.xcstrings', '*.strings', '*Localizable*'] }],
          },
          phases: [
            {
              id: 'design_slice',
              title: 'Design Slice',
              objective: 'Define user goal, state machine, and slice bounds',
              writePolicy: 'readonly',
              exitGate: {
                requireSelectedRequirement: true,
                requiredArtifactKeys: ['userGoal', 'minimalSlice', 'verificationPlan'],
                denyPathPatterns: ['**/TODO*.md', '**/ROADMAP*.md'],
              },
              maxTurns: 3,
            },
            {
              id: 'core_implementation',
              title: 'Core Implementation',
              objective: 'Ship scoped slice with verified evidence',
              writePolicy: 'scoped',
              exitGate: {
                requireVerifiedEvidence: true,
                denyPathPatterns: ['**/TODO*.md'],
              },
              maxTurns: 4,
            },
          ],
        },
      },
    });

    const opened = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'v4-open',
        arguments: { bot_id: 'gated-dev', run_id: 'run-v4-1', now: '2026-12-17T10:00:00.000Z' },
      }),
    );
    expect((opened.directive as { writePolicy: string; missingArtifactKeys: string[] }).writePolicy).toBe('readonly');
    expect((opened.directive as { missingArtifactKeys: string[] }).missingArtifactKeys).toEqual([
      'userGoal',
      'minimalSlice',
      'verificationPlan',
    ]);

    // Attempting manual exit without requirement or artifacts is BLOCKED
    const blockedDesign = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'v4-cp-blocked-design',
      arguments: {
        run_id: 'run-v4-1',
        summary: 'Try to jump straight into coding',
        force_shift: true,
        now: '2026-12-17T10:05:00.000Z',
      },
    });
    expect(blockedDesign?.isError).toBe(true);
    expect(JSON.stringify(blockedDesign)).toContain('BOT_PHASE_EXIT_GATE_BLOCKED');

    // Providing requirement + all required artifacts + allowed_paths passes design_slice exit gate cleanly
    const passedDesign = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'v4-cp-pass-design',
        arguments: {
          run_id: 'run-v4-1',
          summary: 'Completed slice design for home hero medication flow',
          selected_requirement_id: 'REQ-P0-HERO',
          allowed_paths: ['Features/Home/**'],
          artifacts: {
            userGoal: 'Show next medication task first on Home Hero',
            minimalSlice: 'Decouple management perspective from medication card',
            verificationPlan: 'Run HomeHeroViewModelTests',
          },
          force_shift: true,
          now: '2026-12-17T10:10:00.000Z',
        },
      }),
    );
    expect(passedDesign.shifted).toBe(true);
    expect((passedDesign.directive as { phaseId: string; allowedPaths: string[] }).phaseId).toBe('core_implementation');
    expect((passedDesign.directive as { allowedPaths: string[] }).allowedPaths).toEqual(['Features/Home/**']);

    // In core_implementation: unverified evidence is BLOCKED on manual exit (out-of-bounds is soft advisory)
    const blockedImpl = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'v4-cp-blocked-impl',
      arguments: {
        run_id: 'run-v4-1',
        summary: 'Touched unrelated settings file without verified evidence',
        touched_targets: ['Features/Settings/ProfileView.swift'],
        evidence_refs: ['looks-good-to-me'],
        force_shift: true,
        now: '2026-12-17T10:15:00.000Z',
      },
    });
    expect(blockedImpl?.isError).toBe(true);
    expect(JSON.stringify(blockedImpl)).toContain('MISSING_VERIFIED_EVIDENCE');
    expect(JSON.stringify(blockedImpl)).toContain('accepted prefixes: process:<id>, check:<id>, requirement:<id>');

    // Auto-focus hidden spin detection: caller OMITS focus_tag, touches two different .xcstrings files -> inferredFocusTag='i18n' triggers anti_spin_triggered!
    const spin1 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'v4-cp-spin-1',
        arguments: {
          run_id: 'run-v4-1',
          summary: 'Updated strings A',
          touched_targets: ['Features/Home/HomeHD.xcstrings'],
          now: '2026-12-17T10:20:00.000Z',
        },
      }),
    );
    expect(spin1.inferredFocusTag).toBe('i18n');
    expect(spin1.shifted).toBe(false);

    const spin2 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'v4-cp-spin-2',
        arguments: {
          run_id: 'run-v4-1',
          summary: 'Updated strings B',
          touched_targets: ['Features/Home/HomePD.xcstrings'],
          now: '2026-12-17T10:25:00.000Z',
        },
      }),
    );
    expect(spin2.inferredFocusTag).toBe('i18n');
    expect(spin2.shifted).toBe(false);
    expect(spin2.blocked).toBe(true);
    expect(spin2.shiftReason).toBe('anti_spin_triggered');
    expect((spin2.directive as { blockedReason: string | null }).blockedReason).toBe('anti_spin_triggered');
  });

  test('opt-in execution-layer write guard enforces readonly, scoped, denyPathPatterns, and zero-overhead no-op', async () => {
    const h = tempHome();

    // 1. No botRunId -> zero-overhead no-op
    expect(
      evaluateBotWriteGuard({
        controllerHome: h,
        targetPaths: ['ROADMAP.md'],
        isMutating: true,
        operation: 'direct_edit',
      }).allowed,
    ).toBe(true);

    // 2. Create a bot with readonly design_slice and scoped core_implementation
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'wg-upsert',
      arguments: {
        bot_id: 'wg-dev',
        name: 'Write Guard Dev',
        cadence_policy: {
          schemaVersion: 1,
          cadenceIntervalMinutes: 30,
          phases: [
            {
              id: 'design_slice',
              title: 'Design',
              objective: 'Design slice first',
              writePolicy: 'readonly',
              exitGate: { denyPathPatterns: ['**/ROADMAP*.md'] },
              maxTurns: 2,
            },
            {
              id: 'core_implementation',
              title: 'Implement',
              objective: 'Implement inside allowed paths',
              writePolicy: 'scoped',
              exitGate: { denyPathPatterns: ['**/ROADMAP*.md', '**/TODO*.md'] },
              maxTurns: 3,
            },
          ],
        },
      },
    });

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'wg-open',
      arguments: { bot_id: 'wg-dev', run_id: 'wg-run-1', repo_id: 'repo_test_1' },
    });

    // Readonly phase blocks direct_edit and mutating execute_command, allows readonly execute_command
    const roDirectEdit = evaluateBotWriteGuard({
      controllerHome: h,
      botRunId: 'wg-run-1',
      repoId: 'repo_test_1',
      targetPaths: ['Features/Home/HomeView.swift'],
      isMutating: true,
      operation: 'direct_edit',
    });
    expect(roDirectEdit.allowed).toBe(false);
    expect(roDirectEdit.reasons.join('|')).toContain('READONLY_PHASE');

    expect(() =>
      enforceBotWriteGuard({
        controllerHome: h,
        botRunId: 'wg-run-1',
        repoId: 'repo_test_1',
        targetPaths: ['Features/Home/HomeView.swift'],
        isMutating: true,
        operation: 'direct_edit',
      }),
    ).toThrow('BOT_WRITE_GUARD_BLOCKED');

    const roReadCommand = evaluateBotWriteGuard({
      controllerHome: h,
      botRunId: 'wg-run-1',
      repoId: 'repo_test_1',
      targetPaths: [],
      isMutating: false,
      operation: 'execute_command',
    });
    expect(roReadCommand.allowed).toBe(true);

    // Repo mismatch fails closed
    const repoMismatch = evaluateBotWriteGuard({
      controllerHome: h,
      botRunId: 'wg-run-1',
      repoId: 'repo_other',
      targetPaths: ['Features/Home/HomeView.swift'],
      isMutating: true,
      operation: 'direct_edit',
    });
    expect(repoMismatch.allowed).toBe(false);
    expect(repoMismatch.reasons.join('|')).toContain('BOT_WRITE_GUARD_REPO_MISMATCH');

    // Shift into core_implementation with allowed_paths
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'wg-shift',
      arguments: {
        run_id: 'wg-run-1',
        summary: 'Ready to implement',
        allowed_paths: ['Features/Home/**'],
        force_shift: true,
      },
    });

    // In-bounds write is allowed
    expect(
      evaluateBotWriteGuard({
        controllerHome: h,
        botRunId: 'wg-run-1',
        repoId: 'repo_test_1',
        targetPaths: ['Features/Home/HomeView.swift'],
        isMutating: true,
        operation: 'direct_edit',
      }).allowed,
    ).toBe(true);

    // Out-of-bounds write is allowed with soft advisory warning (delegated to Forge CAS/lease)
    const oob = evaluateBotWriteGuard({
      controllerHome: h,
      botRunId: 'wg-run-1',
      repoId: 'repo_test_1',
      targetPaths: ['Features/Settings/ProfileView.swift'],
      isMutating: true,
      operation: 'direct_edit',
    });
    expect(oob.allowed).toBe(true);
    expect(oob.warnings.join('|')).toContain('SCOPED_SCOPE_ADVISORY');

    // Denied path even inside allowed_paths is blocked
    const deniedInside = evaluateBotWriteGuard({
      controllerHome: h,
      botRunId: 'wg-run-1',
      repoId: 'repo_test_1',
      targetPaths: ['Features/Home/TODO.md'],
      isMutating: true,
      operation: 'execute_command',
    });
    expect(deniedInside.allowed).toBe(false);
    expect(deniedInside.reasons.join('|')).toContain('DENIED_PATH_MUTATION');

    // Completed run fails closed
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_complete',
      request_id: 'wg-complete',
      arguments: { run_id: 'wg-run-1', summary: 'Done' },
    });
    const inactive = evaluateBotWriteGuard({
      controllerHome: h,
      botRunId: 'wg-run-1',
      repoId: 'repo_test_1',
      targetPaths: ['Features/Home/HomeView.swift'],
      isMutating: true,
      operation: 'direct_edit',
    });
    expect(inactive.allowed).toBe(false);
    expect(inactive.reasons.join('|')).toContain('BOT_WRITE_GUARD_RUN_INACTIVE');
  });

  test('adaptive budget extends on verified progress, scales by allowedPaths, penalizes violations, blocks manual session_shift bypass, and preserves readonly gate on idle resume', async () => {
    const h = tempHome();
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'ab-upsert',
      arguments: {
        bot_id: 'adaptive-dev',
        name: 'Adaptive Dev Bot',
        cadence_policy: {
          schemaVersion: 1,
          cadenceIntervalMinutes: 30,
          antiSpin: {
            maxConsecutiveSameTargetTurns: 3,
            maxConsecutiveNoProgressTurns: 3,
            requireRequirementProgress: true,
          },
          phases: [
            {
              id: 'design_slice',
              title: 'Design',
              objective: 'Design slice',
              writePolicy: 'readonly',
              exitGate: { requireSelectedRequirement: true, requiredArtifactKeys: ['userGoal'] },
              maxTurns: 2,
              maxMinutes: 20,
            },
            {
              id: 'core_implementation',
              title: 'Implement',
              objective: 'Ship slice',
              writePolicy: 'scoped',
              exitGate: { requireVerifiedEvidence: true, denyPathPatterns: ['**/ROADMAP*.md'] },
              adaptiveBudget: {
                hardMaxTurns: 6,
                hardMaxMinutes: 90,
                extendTurnsOnProgress: 1,
                extendMinutesOnProgress: 15,
                penaltyTurnsOnSpin: 1,
                scopeScaleByAllowedPaths: true,
              },
              maxTurns: 2,
              maxMinutes: 30,
            },
          ],
        },
      },
    });

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'ab-open-1',
      arguments: { bot_id: 'adaptive-dev', run_id: 'ab-run-1', now: '2026-12-17T10:00:00.000Z' },
    });

    // Gap 5: Resuming after 2 hours idle in unfinished readonly design_slice must NOT skip into core_implementation
    const idleResume = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'ab-open-idle',
        arguments: { bot_id: 'adaptive-dev', run_id: 'ab-run-1', now: '2026-12-17T12:00:00.000Z' },
      }),
    );
    expect(idleResume.autoShifted).toBe(false);
    expect((idleResume.directive as { phaseId: string }).phaseId).toBe('design_slice');

    // Gap 2: Manual session_shift cannot bypass design_slice exitGate
    const blockedManualShift = await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_shift',
      request_id: 'ab-shift-bypass',
      arguments: { run_id: 'ab-run-1', reason: 'manual' },
    });
    expect(blockedManualShift?.isError).toBe(true);
    expect(JSON.stringify(blockedManualShift)).toContain('BOT_PHASE_EXIT_GATE_BLOCKED');

    // Complete design_slice with 2 allowed_paths -> enters core_implementation with scope_scale +1 (base 2 -> effective 3)
    const enteredImpl = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'ab-enter-impl',
        arguments: {
          run_id: 'ab-run-1',
          summary: 'Design ready across Home and Tests',
          selected_requirement_id: 'REQ-1',
          artifacts: { userGoal: 'Fast medication check-in' },
          allowed_paths: ['Features/Home/**', 'Tests/Home/**'],
          force_shift: true,
          now: '2026-12-17T12:05:00.000Z',
        },
      }),
    );
    expect((enteredImpl.directive as { phaseId: string; effectiveMaxTurns: number }).phaseId).toBe(
      'core_implementation',
    );
    expect((enteredImpl.directive as { effectiveMaxTurns: number }).effectiveMaxTurns).toBe(3);

    // Verified progress turn (check:unit-tests) extends budget +1 (effective 3 -> 4) AND resets consecutiveNoProgressTurns to 0
    const prog1 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'ab-prog-1',
        arguments: {
          run_id: 'ab-run-1',
          summary: 'Implemented card and passed unit tests',
          touched_targets: ['Features/Home/HomeCard.swift'],
          evidence_refs: ['check:unit-tests-pass'],
          now: '2026-12-17T12:15:00.000Z',
        },
      }),
    );
    expect(prog1.shifted).toBe(false);
    expect(
      (prog1.directive as { effectiveMaxTurns: number; consecutiveNoProgressTurns: number }).effectiveMaxTurns,
    ).toBe(4);
    expect((prog1.directive as { consecutiveNoProgressTurns: number }).consecutiveNoProgressTurns).toBe(0);

    // Out-of-bounds target emits soft scopeWarnings without penalizing Agent Loop budget (stays 4)
    const softOob = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'ab-soft-oob',
        arguments: {
          run_id: 'ab-run-1',
          summary: 'Read and adjusted shared settings helper',
          touched_targets: ['Features/Settings/Other.swift'],
          now: '2026-12-17T12:20:00.000Z',
        },
      }),
    );
    expect((softOob.scopeWarnings as string[]).join('|')).toContain('SCOPED_SCOPE_ADVISORY');
    expect((softOob.directive as { effectiveMaxTurns: number }).effectiveMaxTurns).toBe(4);

    // Hard violation (denied path ROADMAP.md) penalizes budget -1 (effective 4 -> 3)
    const viol1 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'ab-viol-1',
        arguments: {
          run_id: 'ab-run-1',
          summary: 'Touched denied roadmap file',
          touched_targets: ['Features/Home/ROADMAP.md'],
          now: '2026-12-17T12:22:00.000Z',
        },
      }),
    );
    expect((viol1.directive as { effectiveMaxTurns: number }).effectiveMaxTurns).toBe(3);
  });

  test('treats new readonly audit artifacts as progress, preserves phaseArtifacts across same-phase resets, and reports broadcastStatus', async () => {
    const h = tempHome();
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'ro-prog-upsert',
      arguments: {
        bot_id: 'bug-hunter-test',
        name: 'Readonly Auditor',
        cadence_policy: {
          schemaVersion: 2,
          antiSpin: {
            maxConsecutiveNoProgressTurns: 2,
            requireRequirementProgress: true,
          },
          phases: [
            {
              id: 'bug_design_audit',
              title: 'Bug & Design Audit',
              objective: 'Audit for real defects without mutating code',
              writePolicy: 'readonly',
              maxTurns: 4,
            },
          ],
        },
      },
    });

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_open',
      request_id: 'ro-prog-open',
      arguments: {
        bot_id: 'bug-hunter-test',
        run_id: 'ro-prog-run-1',
        repo_id: 'repo_test_ro',
        now: '2026-12-21T00:00:00.000Z',
      },
    });

    const cp1 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'ro-prog-cp-1',
        arguments: {
          run_id: 'ro-prog-run-1',
          summary: 'Turn 1 audit found sheet conflict',
          artifacts: {
            auditScope: 'Settings export sheet',
            discoveredIssues: 'Issue A: silent sheet drop',
          },
          now: '2026-12-21T00:05:00.000Z',
        },
      }),
    );
    expect((cp1.broadcastStatus as { status: string }).status).toBe('skipped');
    expect((cp1.run as { consecutiveNoProgressTurns: number }).consecutiveNoProgressTurns).toBe(0);

    const cp2 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'ro-prog-cp-2',
        arguments: {
          run_id: 'ro-prog-run-1',
          summary: 'Turn 2 audit found alarm leak',
          artifacts: {
            auditScope: 'AlarmKit reconcile',
            discoveredIssues: 'Issue B: orphan alarm on cancel error',
          },
          now: '2026-12-21T00:10:00.000Z',
        },
      }),
    );
    expect((cp2.run as { consecutiveNoProgressTurns: number }).consecutiveNoProgressTurns).toBe(0);
    expect(cp2.shifted as boolean).toBe(false);

    // Same-phase readonly shift preserves phaseArtifacts for downstream handoff
    const shifted = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_shift',
        request_id: 'ro-prog-shift',
        arguments: {
          run_id: 'ro-prog-run-1',
          reason: 'manual',
          now: '2026-12-21T00:12:00.000Z',
        },
      }),
    );
    const preserved = (shifted.run as { phaseArtifacts?: Record<string, Record<string, string>> }).phaseArtifacts;
    expect(preserved?.bug_design_audit?.discoveredIssues).toBe('Issue B: orphan alarm on cancel error');
    expect(preserved?.bug_design_audit?.auditScope).toBe('AlarmKit reconcile');

    // Handoff recovers latest non-empty artifacts from turn history even if phaseArtifacts were wiped
    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'ro-prog-target-upsert',
      arguments: {
        bot_id: 'feature-builder-test',
        name: 'Builder',
        cadence_policy: {
          schemaVersion: 2,
          phases: [
            {
              id: 'build',
              title: 'Build',
              objective: 'Fix discovered defects',
              writePolicy: 'scoped',
              maxTurns: 4,
            },
          ],
        },
      },
    });
    const handedOff = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_handoff',
        request_id: 'ro-prog-handoff',
        arguments: {
          from_run_id: 'ro-prog-run-1',
          target_bot_id: 'feature-builder-test',
          requirement_id: 'req-ro-audit-1',
          note: 'Fix discovered defects',
          now: '2026-12-21T00:15:00.000Z',
        },
      }),
    );
    expect(handedOff.error).toBeUndefined();
    expect((handedOff.broadcastStatus as { status: string }).status).toBe('skipped');
    const handedOffKeys = handedOff.handedOffKeys as string[];
    expect(handedOffKeys).toContain('discoveredIssues');
    expect(handedOffKeys).toContain('auditScope');
    const targetRun = handedOff.targetRun as {
      phaseArtifacts?: Record<string, Record<string, string>>;
      activePhaseId?: string;
    };
    const targetArtifacts = targetRun.phaseArtifacts?.[targetRun.activePhaseId ?? ''] ?? {};
    expect(targetArtifacts.discoveredIssues).toBe('Issue B: orphan alarm on cancel error');
  });

  test('single closure authority: session_checkpoint closed_requirement_ids closes canonical requirement-store idempotently', async () => {
    const h = tempHome();
    createRequirement(
      { controllerHome: h },
      {
        requirementId: 'REQ-SINGLE-CLOSE-1',
        title: 'Single closure authority regression',
        outcomeStatement: 'Bot checkpoint closure must transition canonical requirement to done',
        status: 'active',
      },
    );

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'single-close-upsert',
      arguments: {
        bot_id: 'single-close-bot',
        name: 'Single Close Bot',
        cadence_policy: {
          schemaVersion: 2,
          phases: [{ id: 'implement', title: 'Implement', objective: 'Deliver and close', maxTurns: 4 }],
        },
      },
    });

    const opened = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'single-close-open',
        arguments: { bot_id: 'single-close-bot', repo_id: 'repo_single_close', now: '2026-12-21T09:00:00.000Z' },
      }),
    );
    const runId = (opened.run as { runId: string }).runId;

    reviseRequirementSemantic({ controllerHome: h }, 'REQ-SINGLE-CLOSE-1', {
      expectedRevision: 1,
      acceptedEvidenceRefs: ['artifact:approved-unit-result'],
    });
    const cp1 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'single-close-cp-1',
        arguments: {
          run_id: runId,
          summary: 'Fixed root cause and verified with unit tests',
          closed_requirement_ids: ['REQ-SINGLE-CLOSE-1', 'REQ-DOES-NOT-EXIST'],
          evidence_refs: ['commit:deadbeef', 'test:bun-pass'],
          now: '2026-12-21T09:05:00.000Z',
        },
      }),
    );
    const receipts1 = cp1.requirementClosureStatus as Array<{
      requirementId: string;
      status: string;
      state?: string;
      revision?: number;
    }>;
    expect(receipts1).toEqual([
      { requirementId: 'REQ-SINGLE-CLOSE-1', status: 'closed', state: 'done', revision: 3 },
      { requirementId: 'REQ-DOES-NOT-EXIST', status: 'not_found' },
    ]);

    const stored = readRequirement({ controllerHome: h }, 'REQ-SINGLE-CLOSE-1');
    expect(stored?.value.state).toBe('done');
    expect(stored?.value.revision).toBe(3);
    expect(stored?.value.remainingWork).toEqual([]);
    expect(stored?.value.acceptedEvidenceRefs).toEqual(['artifact:approved-unit-result']);

    // Idempotent replay: closing the same requirement again reports already_closed without error or revision bump
    const cp2 = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'single-close-cp-2',
        arguments: {
          run_id: runId,
          summary: 'Replay closure checkpoint',
          closed_requirement_ids: ['REQ-SINGLE-CLOSE-1'],
          now: '2026-12-21T09:10:00.000Z',
        },
      }),
    );
    const receipts2 = cp2.requirementClosureStatus as Array<{
      requirementId: string;
      status: string;
      state?: string;
      revision?: number;
    }>;
    expect(receipts2).toEqual([
      { requirementId: 'REQ-SINGLE-CLOSE-1', status: 'already_closed', state: 'done', revision: 3 },
    ]);
  });

  test('failed canonical closure restores activeRequirementId, allowedPaths, and phaseArtifacts', async () => {
    const h = tempHome();
    createRequirement(
      { controllerHome: h },
      {
        requirementId: 'REQ-CLOSE-FAIL-KEEP-BIND',
        title: 'Closure failure preserves active binding',
        outcomeStatement: 'When canonical closure fails without verified evidence, BotRun keeps binding and scope',
        status: 'active',
      },
    );

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: 'close-fail-upsert',
      arguments: {
        bot_id: 'close-fail-bot',
        name: 'Close Fail Bot',
        cadence_policy: {
          schemaVersion: 2,
          phases: [{ id: 'implement', title: 'Implement', objective: 'Deliver and close', maxTurns: 4 }],
        },
      },
    });

    const opened = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'close-fail-open',
        arguments: {
          bot_id: 'close-fail-bot',
          repo_id: 'repo_close_fail',
          requirement_id: 'REQ-CLOSE-FAIL-KEEP-BIND',
          allowed_paths: ['src/runtime/bots/'],
          now: '2026-12-27T04:00:00.000Z',
        },
      }),
    );
    const runId = (opened.run as { runId: string }).runId;

    await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_checkpoint',
      request_id: 'close-fail-seed-artifact',
      arguments: {
        run_id: runId,
        summary: 'Implemented slice awaiting verified evidence',
        artifacts: { sliceNote: 'keep-me' },
        now: '2026-12-27T04:01:00.000Z',
      },
    });

    const cpFail = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'close-fail-attempt',
        arguments: {
          run_id: runId,
          summary: 'Attempt close without verified evidence',
          closed_requirement_ids: ['REQ-CLOSE-FAIL-KEEP-BIND'],
          now: '2026-12-27T04:02:00.000Z',
        },
      }),
    );
    expect(cpFail.requirementClosureStatus).toEqual([
      {
        requirementId: 'REQ-CLOSE-FAIL-KEEP-BIND',
        status: 'failed',
        reason: 'BOT_VERIFIED_EVIDENCE_REQUIRED',
      },
    ]);
    const runAfterFail = cpFail.run as {
      activeRequirementId: string | null;
      allowedPaths: string[];
      phaseArtifacts?: Record<string, Record<string, string>>;
    };
    expect(runAfterFail.activeRequirementId).toBe('REQ-CLOSE-FAIL-KEEP-BIND');
    expect(runAfterFail.allowedPaths).toEqual(['src/runtime/bots/']);
    expect(runAfterFail.phaseArtifacts?.implement?.sliceNote).toBe('keep-me');
    expect((cpFail.directive as { activeRequirementId: string | null }).activeRequirementId).toBe(
      'REQ-CLOSE-FAIL-KEEP-BIND',
    );
    expect(readRequirement({ controllerHome: h }, 'REQ-CLOSE-FAIL-KEEP-BIND')?.value.state).toBe('active');

    // Now supply accepted evidence and verify closure succeeds + unbinds cleanly
    reviseRequirementSemantic({ controllerHome: h }, 'REQ-CLOSE-FAIL-KEEP-BIND', {
      expectedRevision: 1,
      acceptedEvidenceRefs: ['artifact:verified-close-fail'],
    });
    const cpOk = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'close-fail-retry-ok',
        arguments: {
          run_id: runId,
          summary: 'Close after verified evidence attached',
          closed_requirement_ids: ['REQ-CLOSE-FAIL-KEEP-BIND'],
          now: '2026-12-27T04:03:00.000Z',
        },
      }),
    );
    expect(cpOk.requirementClosureStatus).toEqual([
      { requirementId: 'REQ-CLOSE-FAIL-KEEP-BIND', status: 'closed', state: 'done', revision: 3 },
    ]);
    const runAfterOk = cpOk.run as { activeRequirementId: string | null; allowedPaths: string[] };
    expect(runAfterOk.activeRequirementId).toBeNull();
    expect(runAfterOk.allowedPaths).toEqual([]);
  });

  test('session_steer persists steering notes, surfaces pendingSteeringNotes on directive, and acknowledges on checkpoint', async () => {
    const h = tempHome();
    parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'upsert',
        request_id: 'steer-upsert',
        arguments: {
          bot_id: 'steer-bot',
          name: 'Steer Bot',
          cadence_policy: {
            phases: [
              { id: 'implement', title: 'Implement', objective: 'Ship UI slice', writePolicy: 'open', maxTurns: 5 },
            ],
          },
        },
      }),
    );
    const opened = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'steer-open',
        arguments: { bot_id: 'steer-bot', repo_id: 'repo_demo', now: '2026-12-29T01:00:00.000Z' },
      }),
    );
    const runId = (opened.run as { runId: string }).runId;

    const steered = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_steer',
        request_id: 'steer-send-1',
        arguments: {
          run_id: runId,
          text: '  Prioritize keyboard navigation in the diff pane  ',
          source: 'user',
          now: '2026-12-29T01:01:00.000Z',
        },
      }),
    );
    const note = steered.steeringNote as {
      noteId: string;
      text: string;
      source: string;
      acknowledgedAt: string | null;
    };
    expect(note.noteId.startsWith('steer_')).toBe(true);
    expect(note.text).toBe('Prioritize keyboard navigation in the diff pane');
    expect(note.source).toBe('user');
    expect(note.acknowledgedAt).toBeNull();
    const directivePending =
      (steered.directive as { pendingSteeringNotes?: Array<{ noteId: string }> }).pendingSteeringNotes ?? [];
    expect(directivePending.map((n) => n.noteId)).toEqual([note.noteId]);

    const cp = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
        request_id: 'steer-ack-cp',
        arguments: {
          run_id: runId,
          summary: 'Acknowledged live steering note',
          acknowledged_steering_note_ids: [note.noteId],
          now: '2026-12-29T01:02:00.000Z',
        },
      }),
    );
    expect(cp).toBeDefined();

    const refreshed = parseResult(
      await callCoreCapabilityAdapter(ctx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_directive',
        request_id: 'steer-dir-after',
        arguments: { run_id: runId, now: '2026-12-29T01:03:00.000Z' },
      }),
    );
    expect((refreshed.directive as { pendingSteeringNotes?: unknown[] }).pendingSteeringNotes).toBeUndefined();
    const storedNotes =
      (refreshed.run as { steeringNotes?: Array<{ noteId: string; acknowledgedAt?: string | null }> }).steeringNotes ??
      [];
    expect(storedNotes[0]?.noteId).toBe(note.noteId);
    expect(storedNotes[0]?.acknowledgedAt).toBe('2026-12-29T01:02:00.000Z');
  });
});
