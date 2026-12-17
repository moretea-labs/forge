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
});
