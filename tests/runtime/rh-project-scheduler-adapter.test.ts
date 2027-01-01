import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getToolPolicy } from '../../src/runtime/control-plane/tool-policy';
import type { MultiRepositoryMcpToolContext } from '../../adapters/mcp/multi-repository';
import { ensureControllerHome } from '../../src/effects/controller-home';
import {
  listRepositories,
  registerRepository,
  resolveRepositorySelection,
} from '../../src/runtime/repositories/registry';
import { callRuntimeTool } from '../../adapters/mcp/runtime-gateway/runtime-tools';
import { cronDue } from '../../packages/kernel/scheduler/application/eligibility';
import { getSchedule, saveSchedule } from '../../packages/kernel/scheduler/api/index';
import { evaluateSchedule } from '../../src/runtime/workflow/schedules/engine';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function git(repoRoot: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function fixture() {
  const repoRoot = tempRoot('forge-rh-project-schedule-repo-');
  const controllerHome = tempRoot('forge-rh-project-schedule-home-');
  mkdirSync(join(repoRoot, 'src'), { recursive: true });
  writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ name: 'rh-project-schedule-fixture' }, null, 2));
  writeFileSync(join(repoRoot, 'src', 'index.ts'), 'export const ready = true;\n');
  git(repoRoot, 'init', '-b', 'main');
  git(repoRoot, 'config', 'user.email', 'test@example.com');
  git(repoRoot, 'config', 'user.name', 'Forge Test');
  git(repoRoot, 'add', '.');
  git(repoRoot, 'commit', '-m', 'init');
  ensureControllerHome(controllerHome);
  const repository = registerRepository({ path: repoRoot, controllerHome, displayName: 'rh_project schedule fixture' });
  const workId = 'work-schedule-fixture';
  const ctx = {
    repoRoot: repository.canonicalRoot,
    controllerHome,
    policy: getToolPolicy('controller', { repoRoot: repository.canonicalRoot }),
    toolset: 'full',
    enableChatgptBrowser: false,
    explicitRepository: repository,
    repositoryAccess: { list: listRepositories, resolve: resolveRepositorySelection },
    audit: () => undefined,
  } as unknown as MultiRepositoryMcpToolContext;
  return { controllerHome, repository, ctx, workId };
}

function structured(result: Awaited<ReturnType<typeof callRuntimeTool>>): Record<string, any> {
  expect(result).toBeTruthy();
  return (result!.structuredContent ??
    JSON.parse(result!.content[0] && 'text' in result!.content[0] ? String(result!.content[0].text) : '{}')) as Record<
    string,
    any
  >;
}

async function createShadowKeepalive(ctx: MultiRepositoryMcpToolContext, repoId: string, requestId: string) {
  const created = structured(
    await callRuntimeTool(ctx, 'rh_project', {
      repo_id: repoId,
      operation: 'schedule_create',
      schedule_mode: 'browser_keepalive',
      controller_type: 'chatgpt',
      schedule_name: `Fixture ${requestId}`,
      schedule_request_id: requestId,
      trigger_type: 'manual',
      probe_url: 'https://chatgpt.com/',
      shadow_mode: true,
    }),
  );
  expect(created.status).toBe('ok');
  expect(created.data.schedule.policy.shadowMode).toBe(true);
  return created.data.schedule.scheduleId as string;
}

test('cron schedule eligibility stays correct across consecutive days and DST-independent dates', () => {
  expect(cronDue('0 8 * * *', Date.parse('2026-10-17T00:00:00.000Z'), 'Asia/Shanghai')).toBe(true);
  expect(cronDue('0 8 * * *', Date.parse('2026-10-17T23:59:00.000Z'), 'Asia/Shanghai')).toBe(false);
  expect(cronDue('0 8 * * *', Date.parse('2026-10-18T00:00:00.000Z'), 'Asia/Shanghai')).toBe(true);
  expect(cronDue('0 8 * * *', Date.parse('2026-11-01T00:00:00.000Z'), 'Asia/Shanghai')).toBe(true);
});

describe('retired autonomous Schedule actions', () => {
  for (const operation of ['external_controller_wake', 'controller_progression']) {
    test(operation + ' stops once without dispatching or creating an occurrence', async () => {
      const { controllerHome, repository, ctx, workId } = fixture();
      const scheduleId = await createShadowKeepalive(ctx, repository.repoId, 'retire-' + operation);
      const old = getSchedule(controllerHome, repository.repoId, scheduleId);
      const candidate = saveSchedule(controllerHome, {
        ...old,
        enabled: true,
        action: { operation, target: 'controller', arguments: { work_id: workId, controller_type: 'chatgpt' } },
      });
      expect(await evaluateSchedule(controllerHome, candidate, true, { source: 'manual' })).toBeUndefined();
      const stopped = getSchedule(controllerHome, repository.repoId, scheduleId);
      expect(stopped.enabled).toBe(false);
      expect(stopped.pausedReason).toBe('RETIRED_AUTONOMOUS_CONTINUATION_SCHEDULE');
      expect(stopped.lastOccurrenceId).toBeUndefined();
      expect(await evaluateSchedule(controllerHome, candidate, true, { source: 'manual' })).toBeUndefined();
      expect(getSchedule(controllerHome, repository.repoId, scheduleId).revision).toBe(stopped.revision);
    });
  }
});

describe('Work-free observe-only Schedule', () => {
  test('creates and manually triggers a browser watcher without Work, Controller binding, or model wake', async () => {
    const { controllerHome, repository, ctx } = fixture();
    const input = {
      repo_id: repository.repoId,
      operation: 'schedule_create',
      schedule_mode: 'browser_watch',
      schedule_name: 'Standalone browser observation',
      schedule_request_id: 'observe-without-work',
      trigger_type: 'manual',
      probe_url: 'https://chatgpt.com/',
      shadow_mode: true,
    };
    const created = structured(await callRuntimeTool(ctx, 'rh_project', input));
    expect(created.status).toBe('ok');
    const scheduleId = created.data.schedule.scheduleId as string;
    const stored = getSchedule(controllerHome, repository.repoId, scheduleId);
    expect(stored.action.operation).toBe('browser_probe');
    expect(stored.action.arguments?.work_id).toBeUndefined();
    expect(stored.action.arguments?.controller_binding_id).toBeUndefined();
    expect(stored.action.arguments?.keepalive_only).toBe(false);

    const unsafe = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        ...input,
        schedule_request_id: 'rejected-auto-turn',
        continuation_prompt: 'CONTINUE',
      }),
    );
    expect(unsafe.status).toBe('blocked');
    expect(unsafe.summary).toContain('SCHEDULE_AUTONOMOUS_MODEL_LAUNCH_FIELDS_RETIRED');

    const replay = structured(await callRuntimeTool(ctx, 'rh_project', input));
    expect(replay.status).toBe('ok');
    expect(replay.data.schedule.scheduleId).toBe(scheduleId);

    const triggered = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_trigger',
        schedule_id: scheduleId,
        request_id: 'observe-once',
      }),
    );
    expect(triggered.status).toBe('ok');
    expect(triggered.data.occurrence).toMatchObject({ decision: 'would_execute', status: 'shadowed' });
  });
});

describe('GitHub Issue Watch Scheduler MCP adapter', () => {
  test('creates and triggers a live read-only GitHub watcher with canonical Event Envelope evidence', async () => {
    const { controllerHome, repository, ctx } = fixture();
    const toolRoot = tempRoot('forge-rh-project-github-watch-gh-');
    const fakeGh = join(toolRoot, 'gh');
    writeFileSync(
      fakeGh,
      '#!/bin/sh\nprintf \'%s\\n\' \'[{"number":718,"title":"Event automation acceptance","state":"open","updatedAt":"2026-11-26T14:00:00.000Z","url":"https://github.com/moretea-labs/forge/issues/718"}]\'\n',
    );
    chmodSync(fakeGh, 0o755);
    const previousGh = process.env.FORGE_GH_EXECUTABLE;
    try {
      const created = structured(
        await callRuntimeTool(ctx, 'rh_project', {
          repo_id: repository.repoId,
          operation: 'schedule_create',
          schedule_mode: 'github_issue_watch',
          schedule_name: 'Observe Forge issue changes',
          schedule_request_id: 'github-watch-observe-only-fixture',
          trigger_type: 'manual',
          github_repository: 'moretea-labs/forge',
          issue_limit: 25,
          issue_watch_timeout_ms: 5_000,
          wake_on_first_observation: true,
        }),
      );
      expect(created.status).toBe('ok');
      const schedule = created.data.schedule;
      expect(schedule.action.operation).toBe('github_issue_watch');
      expect(schedule.action.arguments.github_repository).toBe('moretea-labs/forge');
      expect(schedule.policy.shadowMode).toBe(false);
      expect(schedule.action.arguments).not.toHaveProperty('gh_executable');
      process.env.FORGE_GH_EXECUTABLE = fakeGh;

      const triggered = structured(
        await callRuntimeTool(ctx, 'rh_project', {
          repo_id: repository.repoId,
          operation: 'schedule_trigger',
          schedule_id: schedule.scheduleId,
          request_id: 'github-watch-live-observation-fixture',
        }),
      );
      expect(triggered.status).toBe('ok');
      expect(triggered.data.occurrence).toMatchObject({ decision: 'execute', status: 'succeeded' });
      expect(triggered.data.decision?.evidence).toMatchObject({
        githubRepository: 'moretea-labs/forge',
        observationStatus: 'baseline',
        changedIssueNumbers: [718],
      });
      expect(triggered.data.decision.evidence.eventEnvelopes).toHaveLength(1);
      expect(triggered.data.decision.evidence.eventEnvelopes[0]).toMatchObject({
        source: 'github.issue_watch',
        provider: 'github',
        eventType: 'github.issue.open_changed',
        eventId: 'github-issue:moretea-labs/forge#718@2026-11-26T14:00:00.000Z',
      });
      const stored = getSchedule(controllerHome, repository.repoId, schedule.scheduleId);
      expect(stored.action.arguments?.issue_watch_state).toBeDefined();
      expect(stored.lastObservationStatus).toBe('baseline');
    } finally {
      if (previousGh === undefined) delete process.env.FORGE_GH_EXECUTABLE;
      else process.env.FORGE_GH_EXECUTABLE = previousGh;
    }
  });
});

describe('rh_project Scheduler MCP adapter', () => {
  test('bounds browser Schedule listing and rejects retired controller schedule detail', async () => {
    const { controllerHome, repository, ctx, workId } = fixture();
    const first = await createShadowKeepalive(ctx, repository.repoId, 'bounded-list-first');
    const second = await createShadowKeepalive(ctx, repository.repoId, 'bounded-list-second');
    const retired = await createShadowKeepalive(ctx, repository.repoId, 'bounded-list-retired');
    const stored = getSchedule(controllerHome, repository.repoId, retired);
    saveSchedule(controllerHome, {
      ...stored,
      enabled: false,
      action: {
        operation: 'external_controller_wake',
        target: 'runtime',
        arguments: { work_id: workId, continuation_prompt: 'CONTINUE'.repeat(10_000) },
      },
    });

    const bounded = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_list',
        limit: 2,
        include_occurrences: true,
      }),
    );
    expect(bounded.status).toBe('ok');
    expect(bounded.data.totalCount).toBe(2);
    expect(bounded.data.truncated).toBe(false);
    expect(bounded.data.schedules).toHaveLength(2);
    expect(bounded.data.schedules.every((schedule: { enabled: boolean }) => schedule.enabled)).toBe(true);
    expect(bounded.data.schedules.map((schedule: { scheduleId: string }) => schedule.scheduleId).sort()).toEqual(
      [first, second].sort(),
    );
    expect(JSON.stringify(bounded.data)).not.toContain('CONTINUE');
    expect(bounded.data.occurrences).toEqual([]);

    const all = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_list',
        limit: 100,
      }),
    );
    expect(all.data.totalCount).toBe(2);
    expect(all.data.truncated).toBe(false);
    expect(all.data.schedules).toHaveLength(2);
    expect(JSON.stringify(all.data)).not.toContain('CONTINUE');

    const detail = await callRuntimeTool(ctx, 'rh_project', {
      repo_id: repository.repoId,
      operation: 'schedule_get',
      schedule_id: retired,
    });
    expect(detail?.isError).toBe(true);
    expect(detail?.content[0]?.text ?? '').toContain('SCHEDULE_NOT_BROWSER_OBSERVATION');
    expect(detail?.content[0]?.text ?? '').not.toContain('CONTINUE');
  });

  test('configures one bounded 3-hour internal Supervisor rescue schedule without model continuation', async () => {
    const { repository, ctx } = fixture();
    const created = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_create',
        schedule_mode: 'supervisor_healthcheck',
        schedule_request_id: 'supervisor-health-schedule-fixture',
        every_minutes: 180,
        shadow_mode: true,
      }),
    );
    expect(created.status).toBe('ok');
    const schedule = created.data.schedule;
    expect(schedule.action.operation).toBe('supervisor_healthcheck');
    expect(schedule.trigger).toMatchObject({ type: 'interval', everyMinutes: 180 });
    expect(schedule.action.arguments).toEqual({});
    expect(schedule.policy.shadowMode).toBe(true);
    expect(schedule.stopConditions).toEqual([]);
    const listed = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_list',
      }),
    );
    expect(listed.data.schedules.some((s: { scheduleId: string }) => s.scheduleId === schedule.scheduleId)).toBe(true);
    const occurrence = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_trigger',
        schedule_id: schedule.scheduleId,
        request_id: 'supervisor-health-shadow-occurrence',
      }),
    );
    expect(occurrence.data.occurrence).toMatchObject({ status: 'shadowed', decision: 'would_execute' });
    const tooFrequent = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_create',
        schedule_mode: 'supervisor_healthcheck',
        schedule_request_id: 'supervisor-health-too-frequent',
        every_minutes: 1,
      }),
    );
    expect(tooFrequent.status).toBe('blocked');
    expect(tooFrequent.summary).toContain('SUPERVISOR_HEALTH_CADENCE_MINIMUM_180_MINUTES');
  });

  test('routes the complete schedule lifecycle through the Scheduler adapter without external effects', async () => {
    const { controllerHome, repository, ctx, workId } = fixture();
    const scheduleId = await createShadowKeepalive(ctx, repository.repoId, 'schedule-lifecycle-fixture');

    const retired = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_create',
        schedule_mode: 'continuation',
        controller_type: 'chatgpt',
        schedule_name: 'Retired autonomous schedule',
        schedule_request_id: 'schedule-autonomous-creation-denied-fixture',
        trigger_type: 'manual',
      }),
    );
    expect(retired.status).toBe('blocked');
    expect(retired.summary).toContain('SCHEDULE_MODE_INVALID');

    const listed = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_list',
      }),
    );
    expect(listed.status).toBe('ok');
    expect(listed.data.schedules.some((schedule: { scheduleId: string }) => schedule.scheduleId === scheduleId)).toBe(
      true,
    );

    const fetched = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_get',
        schedule_id: scheduleId,
      }),
    );
    expect(fetched.status).toBe('ok');
    expect(fetched.data.schedule.scheduleId).toBe(scheduleId);

    const paused = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_pause',
        schedule_id: scheduleId,
        reason: 'fixture pause',
      }),
    );
    expect(paused.status).toBe('ok');
    expect(paused.data.schedule.enabled).toBe(false);

    const resumed = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_resume',
        schedule_id: scheduleId,
      }),
    );
    expect(resumed.status).toBe('ok');
    expect(resumed.data.schedule.enabled).toBe(true);

    const triggered = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_trigger',
        schedule_id: scheduleId,
        request_id: 'manual-shadow-occurrence',
      }),
    );
    expect(triggered.status).toBe('ok');
    expect(triggered.data.occurrence).toMatchObject({ decision: 'would_execute', status: 'shadowed' });

    const pausedForDelete = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_pause',
        schedule_id: scheduleId,
        reason: 'fixture delete precondition',
      }),
    );
    expect(pausedForDelete.status).toBe('ok');

    const deleted = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_delete',
        schedule_id: scheduleId,
      }),
    );
    expect(deleted.status).toBe('ok');
    expect(deleted.data).toMatchObject({ scheduleId, deleted: true });

    const missing = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_get',
        schedule_id: scheduleId,
      }),
    );
    expect(missing.status).toBe('blocked');
  });

  test('deletes a paused schedule through the canonical Scheduler operation', async () => {
    const { repository, ctx } = fixture();
    const scheduleId = await createShadowKeepalive(ctx, repository.repoId, 'schedule-delete-fixture');

    const paused = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_pause',
        schedule_id: scheduleId,
        reason: 'fixture canonical delete precondition',
      }),
    );
    expect(paused.status).toBe('ok');

    const deleted = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_delete',
        schedule_id: scheduleId,
      }),
    );
    expect(deleted.status).toBe('ok');
    expect(deleted.data).toMatchObject({ scheduleId, deleted: true });

    const missing = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_get',
        schedule_id: scheduleId,
      }),
    );
    expect(missing.status).toBe('blocked');
  });

  test('creates workflow_invoke schedules idempotently via createSchedule and exposes diagnostic health fields in schedule_list', async () => {
    const { controllerHome, repository, ctx } = fixture();
    const invalidCron = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_create',
        schedule_mode: 'workflow_invoke',
        workflow_id: 'appstore.observe-release',
        trigger_type: 'cron',
      }),
    );
    expect(invalidCron.status).toBe('blocked');
    expect(invalidCron.summary).toContain('SCHEDULE_CRON_EXPRESSION_REQUIRED');

    const invalidInterval = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_create',
        schedule_mode: 'workflow_invoke',
        workflow_id: 'appstore.observe-release',
        trigger_type: 'interval',
        every_minutes: 0,
      }),
    );
    expect(invalidInterval.status).toBe('blocked');
    expect(invalidInterval.summary).toContain('SCHEDULE_INTERVAL_MINUTES_REQUIRED');

    const created = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_create',
        schedule_mode: 'workflow_invoke',
        schedule_name: 'Release Observation Hourly',
        schedule_request_id: 'workflow-schedule-create-fixture',
        workflow_id: 'appstore.observe-release',
        project_id: 'forge',
        trigger_type: 'interval',
        every_minutes: 60,
        inputs: { app_id: '6771288893' },
      }),
    );
    expect(created.status).toBe('ok');
    const schedule = created.data.schedule;
    expect(schedule.action.operation).toBe('workflow.invoke');
    expect(schedule.trigger).toEqual({ type: 'interval', everyMinutes: 60 });
    expect(schedule.revision).toBe(1);

    const replay = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_create',
        schedule_mode: 'workflow_invoke',
        schedule_name: 'Release Observation Hourly',
        schedule_request_id: 'workflow-schedule-create-fixture',
        workflow_id: 'appstore.observe-release',
        project_id: 'forge',
        trigger_type: 'interval',
        every_minutes: 60,
        inputs: { app_id: '6771288893' },
      }),
    );
    expect(replay.status).toBe('ok');
    expect(replay.data.schedule.scheduleId).toBe(schedule.scheduleId);

    const stored = getSchedule(controllerHome, repository.repoId, schedule.scheduleId);
    const updated = saveSchedule(controllerHome, {
      ...stored,
      lastOccurrenceId: 'OCC-diag-001',
      consecutiveFailures: 2,
      lastObservationStatus: 'changed',
      nextEligibleAt: '2027-01-02T00:00:00.000Z',
    });

    const listed = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_list',
      }),
    );
    expect(listed.status).toBe('ok');
    const row = listed.data.schedules.find((s: { scheduleId: string }) => s.scheduleId === schedule.scheduleId);
    expect(row).toMatchObject({
      scheduleId: schedule.scheduleId,
      revision: updated.revision,
      lastOccurrenceId: 'OCC-diag-001',
      consecutiveFailures: 2,
      lastObservationStatus: 'changed',
      nextEligibleAt: '2027-01-02T00:00:00.000Z',
      workflowId: 'appstore.observe-release',
      projectId: 'forge',
    });
  });

  test('schedule_resume and schedule_update clear nextEligibleAt backoff and validate trigger type switches', async () => {
    const { controllerHome, repository, ctx } = fixture();
    const created = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_create',
        schedule_mode: 'workflow_invoke',
        schedule_name: 'Backoff Recovery Fixture',
        schedule_request_id: 'workflow-backoff-recovery-fixture',
        workflow_id: 'x.observe-post-metrics',
        trigger_type: 'interval',
        every_minutes: 30,
      }),
    );
    expect(created.status).toBe('ok');
    const scheduleId = created.data.schedule.scheduleId as string;

    // Simulate exponential backoff and failure pause
    const backedOff = saveSchedule(controllerHome, {
      ...getSchedule(controllerHome, repository.repoId, scheduleId),
      enabled: false,
      pausedReason: 'MAX_FAILURES_EXCEEDED',
      consecutiveFailures: 3,
      nextEligibleAt: '2027-01-03T12:00:00.000Z',
    });
    expect(backedOff.nextEligibleAt).toBe('2027-01-03T12:00:00.000Z');

    // Resuming non-browser_probe schedule clears nextEligibleAt, consecutiveFailures, pausedReason
    const resumed = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_resume',
        schedule_id: scheduleId,
      }),
    );
    expect(resumed.status).toBe('ok');
    expect(resumed.data.schedule.enabled).toBe(true);
    expect(resumed.data.schedule.consecutiveFailures).toBe(0);
    expect(resumed.data.schedule.pausedReason).toBeUndefined();
    expect(resumed.data.schedule.nextEligibleAt).toBeUndefined();

    // Switching trigger type without required parameter fails closed
    const badCronSwitch = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_update',
        schedule_id: scheduleId,
        trigger_type: 'cron',
      }),
    );
    expect(badCronSwitch.status).toBe('blocked');
    expect(badCronSwitch.summary).toContain('SCHEDULE_CRON_EXPRESSION_REQUIRED');

    const badUnsupportedSwitch = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_update',
        schedule_id: scheduleId,
        trigger_type: 'bogus',
      }),
    );
    expect(badUnsupportedSwitch.status).toBe('blocked');
    expect(badUnsupportedSwitch.summary).toContain('SCHEDULE_TRIGGER_TYPE_UNSUPPORTED');

    // Simulate paused + backed off + foreign trigger field, then re-enable and switch to cron via schedule_update
    saveSchedule(controllerHome, {
      ...getSchedule(controllerHome, repository.repoId, scheduleId),
      enabled: false,
      pausedReason: 'BACKOFF_PAUSE',
      consecutiveFailures: 2,
      nextEligibleAt: '2027-01-04T00:00:00.000Z',
      trigger: { type: 'calendar', calendarAt: '2027-01-05T00:00:00.000Z' },
    });

    const missingIntervalOnSwitch = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_update',
        schedule_id: scheduleId,
        trigger_type: 'interval',
      }),
    );
    expect(missingIntervalOnSwitch.status).toBe('blocked');
    expect(missingIntervalOnSwitch.summary).toContain('SCHEDULE_INTERVAL_MINUTES_REQUIRED');

    const switchedToCron = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_update',
        schedule_id: scheduleId,
        enabled: true,
        trigger_type: 'cron',
        cron_expression: '15 9 * * *',
      }),
    );
    expect(switchedToCron.status).toBe('ok');
    expect(switchedToCron.data.schedule.enabled).toBe(true);
    expect(switchedToCron.data.schedule.pausedReason).toBeUndefined();
    expect(switchedToCron.data.schedule.consecutiveFailures).toBe(0);
    expect(switchedToCron.data.schedule.nextEligibleAt).toBeUndefined();
    expect(switchedToCron.data.schedule.trigger).toEqual({ type: 'cron', cronExpression: '15 9 * * *' });

    // Updating cadence while already enabled also clears stale nextEligibleAt
    saveSchedule(controllerHome, {
      ...getSchedule(controllerHome, repository.repoId, scheduleId),
      nextEligibleAt: '2027-01-05T00:00:00.000Z',
    });
    const switchedToManual = structured(
      await callRuntimeTool(ctx, 'rh_project', {
        repo_id: repository.repoId,
        operation: 'schedule_update',
        schedule_id: scheduleId,
        trigger_type: 'manual',
      }),
    );
    expect(switchedToManual.status).toBe('ok');
    expect(switchedToManual.data.schedule.trigger).toEqual({ type: 'manual' });
    expect(switchedToManual.data.schedule.nextEligibleAt).toBeUndefined();
  });
});
