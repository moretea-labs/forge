import { describe, expect, test } from 'bun:test';
import {
  PRIMARY_CLIENT_SURFACES,
  projectActivityAndProjects,
  projectBotDelegation,
  projectClientInbox,
} from '../../src/runtime/projections/client-mainline-projection';
import {
  deriveDeliveryIdentityChain,
  summarizeDeliveryIdentityChain,
} from '../../src/runtime/release/delivery-identity-chain';

describe('Forge Client Mainline Projection (#649)', () => {
  test('enforces Bot · Activity · Project · Inbox primary IA and Bot delegation without forced project/model', () => {
    expect(PRIMARY_CLIENT_SURFACES).toEqual(['bot', 'activity', 'project', 'inbox']);

    const defaultDelegation = projectBotDelegation({
      taskId: 'task_1',
      goal: 'Audit latest release status',
      status: 'running',
      conciseSummary: 'Checking delivery identity chain',
      onDemand: {
        planSteps: ['Step 1', 'Step 2'],
        toolLogs: ['raw log 1'],
      },
    });
    expect(defaultDelegation.isProjection).toBe(true);
    expect(defaultDelegation.projectSelectionRequired).toBe(false);
    expect(defaultDelegation.modelSelectionRequired).toBe(false);
    expect(defaultDelegation.modelRouting.mode).toBe('auto');
    expect(defaultDelegation.taskRef.projectId).toBeUndefined();
    expect(defaultDelegation.onDemandDetails.disclosed).toBe(false);
    expect(defaultDelegation.onDemandDetails.toolLogs).toBeUndefined();

    const expanded = projectBotDelegation({
      taskId: 'task_1',
      goal: 'Audit latest release status',
      temporaryModelOverride: { providerId: 'provider_b', modelId: 'model-beta' },
      onDemand: {
        planSteps: ['Step 1'],
        toolLogs: ['raw log 1'],
      },
      includeOnDemandDetails: true,
    });
    expect(expanded.modelRouting).toEqual({
      mode: 'temporary_override',
      providerId: 'provider_b',
      modelId: 'model-beta',
    });
    expect(expanded.onDemandDetails.disclosed).toBe(true);
    expect(expanded.onDemandDetails.planSteps).toEqual(['Step 1']);
  });

  test('projects Activity & Project bidirectionally and distinguishes active Requirement from running work', () => {
    const chain = deriveDeliveryIdentityChain({
      targetApp: 'Avela',
      platform: 'macos',
      expectedBundleId: 'com.moretea.avela',
      expectedDeviceId: 'mac-1',
      source: { repoId: 'repo_avela', checkoutId: 'chk_1', commitSha: 'sha_1', dirty: false },
      build: 'unknown',
      artifact: 'unknown',
      install: 'unknown',
      running: 'unknown',
    });
    const deliveryStatus = summarizeDeliveryIdentityChain(chain);

    const { activity, projects } = projectActivityAndProjects([
      {
        requirementId: 'req_running',
        projectId: 'proj_avela',
        projectName: 'Avela',
        title: 'Build macOS release',
        state: 'open',
        runId: 'run_1',
        runStatus: 'running',
        deliveryStatus,
        updatedAt: '2026-12-07T08:00:00.000Z',
      },
      {
        requirementId: 'req_idle',
        projectId: 'proj_avela',
        projectName: 'Avela',
        title: 'Pending backlog item',
        state: 'open',
        updatedAt: '2026-12-07T07:00:00.000Z',
      },
    ]);

    expect(activity[0]?.isActuallyRunning).toBe(true);
    expect(activity[0]?.executionState).toBe('running');
    expect(activity[0]?.deliveryStatus?.status).toBe('not_built');
    expect(activity[1]?.requirementActive).toBe(true);
    expect(activity[1]?.isActuallyRunning).toBe(false);
    expect(activity[1]?.executionState).toBe('idle_open');

    expect(projects).toHaveLength(1);
    expect(projects[0]?.activeRequirementCount).toBe(2);
    expect(projects[0]?.runningWorkCount).toBe(1);
    expect(projects[0]?.linkedRequirementIds).toEqual(['req_running', 'req_idle']);
  });

  test('projects Inbox for delivery/decision/real_failure with dedupe while suppressing tool logs & retries', () => {
    const inbox = projectClientInbox([
      {
        eventId: 'e1',
        dedupeKey: 'tool:1',
        kind: 'tool_log',
        title: 'Read file',
        summary: 'Read src/a.ts',
        createdAt: '2026-12-07T08:00:00.000Z',
      },
      {
        eventId: 'e2',
        dedupeKey: 'retry:1',
        kind: 'retry_trace',
        title: 'Retrying',
        summary: 'Attempt 2',
        createdAt: '2026-12-07T08:00:01.000Z',
      },
      {
        eventId: 'e3',
        dedupeKey: 'fail:build',
        kind: 'real_failure',
        title: 'Build failed',
        summary: 'Exit 1',
        createdAt: '2026-12-07T08:00:02.000Z',
      },
      {
        eventId: 'e4',
        dedupeKey: 'fail:build',
        kind: 'real_failure',
        title: 'Build failed again',
        summary: 'Exit 1 (reoccurred)',
        createdAt: '2026-12-07T08:00:05.000Z',
      },
      {
        eventId: 'e5',
        dedupeKey: 'decision:cp1',
        kind: 'decision_required',
        title: 'Checkpoint approval',
        summary: 'Approve plan_1',
        createdAt: '2026-12-07T08:00:10.000Z',
      },
    ]);

    expect(inbox).toHaveLength(2);
    expect(inbox[0]?.kind).toBe('decision_required');
    expect(inbox[1]?.dedupeKey).toBe('fail:build');
    expect(inbox[1]?.occurrenceCount).toBe(2);
    expect(inbox[1]?.title).toBe('Build failed again');
  });
});
