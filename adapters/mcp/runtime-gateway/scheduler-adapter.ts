import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import {
  applyScheduleDedupe,
  buildScheduleDedupeReport,
  createSchedule,
  deleteSchedule,
  getSchedule,
  getScheduleDecision,
  listOccurrences,
  listSchedules,
  saveSchedule,
} from '../../../packages/kernel/scheduler/api/index';
import { buildFacadeResult } from '../../../src/runtime/control-plane/facade/facade-result';
import {
  createBrowserObservationSchedule,
  resumeBrowserObservationSchedule,
  triggerBrowserObservationSchedule,
  type BrowserObservationControllerType,
} from '../../../src/runtime/workflow/schedules/browser-observation';
import { createSupervisorHealthSchedule } from '../../../src/runtime/workflow/schedules/supervisor-health';
import { createGithubIssueWatchSchedule } from '../../../src/runtime/workflow/schedules/github-issue-watch';
import { createMailWatchPollSchedule } from '../../../src/runtime/workflow/schedules/mail-watch-poll';
import { evaluateSchedule } from '../../../src/runtime/workflow/schedules/engine';
import { WORKFLOW_SCHEDULE_OPERATION } from '../../../src/runtime/workflows/schedule-invocation';
import { result } from './result-adapter';
import { selected } from './shared-adapter';

export type RhProjectScheduleOperation =
  | 'schedule_create'
  | 'schedule_update'
  | 'schedule_list'
  | 'schedule_get'
  | 'schedule_pause'
  | 'schedule_resume'
  | 'schedule_delete'
  | 'schedule_trigger';

const RH_PROJECT_SCHEDULE_OPERATIONS = new Set<RhProjectScheduleOperation>([
  'schedule_create',
  'schedule_update',
  'schedule_list',
  'schedule_get',
  'schedule_pause',
  'schedule_resume',
  'schedule_delete',
  'schedule_trigger',
]);

const OPERATOR_OBSERVATION_OPERATIONS = new Set([
  'browser_probe',
  'supervisor_healthcheck',
  'github_issue_watch',
  'mail_watch_poll',
  WORKFLOW_SCHEDULE_OPERATION,
]);

function assertOperatorObservationSchedule(operation: string): void {
  if (!OPERATOR_OBSERVATION_OPERATIONS.has(operation)) throw new Error('SCHEDULE_NOT_BROWSER_OBSERVATION');
}

export function isRhProjectScheduleOperation(operation: string): operation is RhProjectScheduleOperation {
  return RH_PROJECT_SCHEDULE_OPERATIONS.has(operation as RhProjectScheduleOperation);
}

/**
 * MCP transport normalization for the rh_project schedule family. Scheduler and schedule
 * application services remain the only lifecycle/persistence authority; this adapter only
 * parses tool arguments and shapes facade output.
 */
export async function callRhProjectScheduleAdapter(
  ctx: MultiRepositoryMcpToolContext,
  repository: ReturnType<typeof selected>,
  operation: RhProjectScheduleOperation,
  args: Record<string, unknown>,
  options: { scheduleIdOverride?: string } = {},
): Promise<CallToolResult> {
  try {
    const scheduleId = options.scheduleIdOverride?.trim() || String(args.schedule_id ?? '').trim();
    if (operation === 'schedule_create') {
      const retiredAutonomousFields = [
        'continuation_prompt',
        'controller_binding_id',
        'launch_args',
        'launch_reservation_ms',
        'lease_ms',
        'transport_conversation',
        'conversation_url',
        'browser_session_id',
      ].filter((field) => args[field] !== undefined);
      if (retiredAutonomousFields.length > 0) {
        throw new Error(`SCHEDULE_AUTONOMOUS_MODEL_LAUNCH_FIELDS_RETIRED: ${retiredAutonomousFields.join(',')}`);
      }
      const controllerType = String(args.controller_type ?? 'chatgpt').trim();
      if (!['chatgpt', 'codex', 'claude', 'grok'].includes(controllerType)) throw new Error('CONTROLLER_TYPE_INVALID');
      const triggerTypeRaw = String(args.trigger_type ?? '').trim();
      const triggerType = [
        'interval',
        'cron',
        'calendar',
        'condition',
        'repository-event',
        'dependency-checkpoint',
        'manual',
      ].includes(triggerTypeRaw)
        ? (triggerTypeRaw as
            | 'interval'
            | 'cron'
            | 'calendar'
            | 'condition'
            | 'repository-event'
            | 'dependency-checkpoint'
            | 'manual')
        : undefined;
      const scheduleModeRaw = String(args.schedule_mode ?? 'browser_watch').trim();
      if (
        ![
          'browser_watch',
          'browser_keepalive',
          'supervisor_healthcheck',
          'github_issue_watch',
          'mail_watch_poll',
          'workflow_invoke',
        ].includes(scheduleModeRaw)
      )
        throw new Error('SCHEDULE_MODE_INVALID');
      if (scheduleModeRaw === 'supervisor_healthcheck') {
        if (args.trigger_type !== undefined && args.trigger_type !== 'interval')
          throw new Error('SUPERVISOR_HEALTH_INTERVAL_ONLY');
        const forbidden = [
          'probe_url',
          'probe_browser_session_id',
          'launch_args',
          'continuation_prompt',
          'stop_conditions',
        ].filter((key) => args[key] !== undefined);
        if (forbidden.length) throw new Error('SUPERVISOR_HEALTH_ARGUMENTS_NOT_ALLOWED: ' + forbidden.join(','));
        const created = createSupervisorHealthSchedule(ctx.controllerHome, repository.repoId, {
          requestId: String(args.schedule_request_id ?? 'forge-supervisor-rescue-3h-v1'),
          scheduleName: typeof args.schedule_name === 'string' ? args.schedule_name : undefined,
          everyMinutes: typeof args.every_minutes === 'number' ? args.every_minutes : undefined,
          shadowMode: args.shadow_mode === false ? false : true,
        });
        return result(
          buildFacadeResult({
            summary: `Supervisor rescue schedule ${created.schedule.scheduleId} configured.`,
            data: { schedule: created.schedule },
          }) as unknown as Record<string, unknown>,
        );
      }
      if (scheduleModeRaw === 'workflow_invoke') {
        const workflowId = String(args.workflow_id ?? '').trim();
        if (!workflowId || workflowId.length > 128) throw new Error('WORKFLOW_SCHEDULE_WORKFLOW_ID_REQUIRED');
        const projectId =
          typeof args.project_id === 'string' && args.project_id.trim() ? args.project_id.trim() : undefined;
        const inputs =
          args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs)
            ? (args.inputs as Record<string, unknown>)
            : undefined;
        const cronExpression =
          typeof args.cron_expression === 'string' && args.cron_expression.trim()
            ? args.cron_expression.trim()
            : undefined;
        if (triggerTypeRaw && !['interval', 'cron', 'manual'].includes(triggerTypeRaw)) {
          throw new Error('SCHEDULE_TRIGGER_TYPE_UNSUPPORTED');
        }
        const resolvedTriggerType =
          (triggerTypeRaw as 'interval' | 'cron' | 'manual' | '') || (cronExpression ? 'cron' : 'interval');
        let everyMinutes = 60;
        if (resolvedTriggerType === 'interval') {
          if (args.every_minutes !== undefined) {
            if (
              typeof args.every_minutes !== 'number' ||
              !Number.isFinite(args.every_minutes) ||
              args.every_minutes <= 0
            ) {
              throw new Error('SCHEDULE_INTERVAL_MINUTES_REQUIRED');
            }
            everyMinutes = Math.trunc(args.every_minutes);
          }
        } else if (resolvedTriggerType === 'cron' && !cronExpression) {
          throw new Error('SCHEDULE_CRON_EXPRESSION_REQUIRED');
        }
        const scheduleName =
          typeof args.schedule_name === 'string' && args.schedule_name.trim()
            ? args.schedule_name.trim()
            : `Workflow: ${workflowId}`;
        const explicitRequestId = typeof args.schedule_request_id === 'string' ? args.schedule_request_id.trim() : '';
        const fallbackRequestId = scheduleId
          ? `workflow-schedule:${scheduleId}`
          : `workflow-schedule:${repository.repoId}:${workflowId}:${resolvedTriggerType}:${resolvedTriggerType === 'interval' ? everyMinutes : (cronExpression ?? 'manual')}`;
        const saved = createSchedule(ctx.controllerHome, {
          requestId: explicitRequestId || fallbackRequestId,
          repoId: repository.repoId,
          name: scheduleName,
          enabled: args.enabled !== false,
          trigger: {
            type: resolvedTriggerType,
            ...(resolvedTriggerType === 'interval' ? { everyMinutes } : {}),
            ...(resolvedTriggerType === 'cron' && cronExpression ? { cronExpression } : {}),
            ...(typeof args.schedule_timezone === 'string' && args.schedule_timezone.trim()
              ? { timezone: args.schedule_timezone.trim() }
              : {}),
          },
          policy: {
            maxActiveOccurrences: 1,
            maxFailures: typeof args.max_failures === 'number' ? Math.max(1, Math.trunc(args.max_failures)) : 3,
            cooldownMinutes:
              typeof args.cooldown_minutes === 'number' ? Math.max(0, Math.trunc(args.cooldown_minutes)) : 5,
            dailyBudgetMinutes:
              typeof args.daily_budget_minutes === 'number' ? Math.max(1, Math.trunc(args.daily_budget_minutes)) : 120,
            shadowMode: args.shadow_mode === true,
          },
          action: {
            operation: WORKFLOW_SCHEDULE_OPERATION,
            target: 'controller',
            arguments: {
              workflow_id: workflowId,
              ...(projectId ? { project_id: projectId } : {}),
              ...(inputs ? { inputs } : {}),
            },
          },
          stopConditions: Array.isArray(args.stop_conditions) ? args.stop_conditions.map(String) : [],
        });
        return result(
          buildFacadeResult({
            summary: `Workflow schedule ${saved.scheduleId} configured for ${workflowId}.`,
            data: { schedule: saved },
          }) as unknown as Record<string, unknown>,
        );
      }
      if (scheduleModeRaw === 'mail_watch_poll') {
        const created = createMailWatchPollSchedule(ctx.controllerHome, repository.repoId, {
          accountEmail: String(args.mail_account ?? ''),
          mailbox: typeof args.mail_mailbox === 'string' ? args.mail_mailbox : undefined,
          scheduleName: typeof args.schedule_name === 'string' ? args.schedule_name : undefined,
          requestId: typeof args.schedule_request_id === 'string' ? args.schedule_request_id : undefined,
          triggerType,
          everyMinutes: typeof args.every_minutes === 'number' ? args.every_minutes : undefined,
          cronExpression: typeof args.cron_expression === 'string' ? args.cron_expression : undefined,
          timezone: typeof args.schedule_timezone === 'string' ? args.schedule_timezone : undefined,
          catchUpMinutes: typeof args.catch_up_minutes === 'number' ? args.catch_up_minutes : undefined,
          maxFailures: typeof args.max_failures === 'number' ? args.max_failures : undefined,
          cooldownMinutes: typeof args.cooldown_minutes === 'number' ? args.cooldown_minutes : undefined,
          dailyBudgetMinutes: typeof args.daily_budget_minutes === 'number' ? args.daily_budget_minutes : undefined,
          shadowMode: typeof args.shadow_mode === 'boolean' ? args.shadow_mode : undefined,
          backoffBaseMinutes: typeof args.backoff_base_minutes === 'number' ? args.backoff_base_minutes : undefined,
          backoffMaxMinutes: typeof args.backoff_max_minutes === 'number' ? args.backoff_max_minutes : undefined,
          stopConditions: Array.isArray(args.stop_conditions) ? args.stop_conditions.map(String) : undefined,
        });
        return result(
          buildFacadeResult({
            summary: `Mail watch poll schedule ${created.schedule.scheduleId} is configured.`,
            data: { schedule: created.schedule },
          }) as unknown as Record<string, unknown>,
        );
      }
      if (scheduleModeRaw === 'github_issue_watch') {
        const forbidden = [
          'probe_url',
          'probe_browser_session_id',
          'probe_selector',
          'probe_max_chars',
          'probe_timeout_ms',
          'include_terms',
          'ignore_patterns',
          'login_url_terms',
          'login_text_terms',
        ].filter((key) => args[key] !== undefined);
        if (forbidden.length) throw new Error('GITHUB_ISSUE_WATCH_ARGUMENTS_NOT_ALLOWED: ' + forbidden.join(','));
        const created = createGithubIssueWatchSchedule(ctx.controllerHome, repository.repoId, {
          githubRepository: String(args.github_repository ?? ''),
          issueLimit: typeof args.issue_limit === 'number' ? args.issue_limit : undefined,
          timeoutMs: typeof args.issue_watch_timeout_ms === 'number' ? args.issue_watch_timeout_ms : undefined,
          wakeOnFirstObservation: args.wake_on_first_observation === true,
          issueWatchSince: typeof args.issue_watch_since === 'string' ? args.issue_watch_since : undefined,
          scheduleName: typeof args.schedule_name === 'string' ? args.schedule_name : undefined,
          requestId: typeof args.schedule_request_id === 'string' ? args.schedule_request_id : undefined,
          triggerType,
          everyMinutes: typeof args.every_minutes === 'number' ? args.every_minutes : undefined,
          cronExpression: typeof args.cron_expression === 'string' ? args.cron_expression : undefined,
          timezone: typeof args.schedule_timezone === 'string' ? args.schedule_timezone : undefined,
          catchUpMinutes: typeof args.catch_up_minutes === 'number' ? args.catch_up_minutes : undefined,
          calendarAt: typeof args.calendar_at === 'string' ? args.calendar_at : undefined,
          condition:
            args.condition && typeof args.condition === 'object' && !Array.isArray(args.condition)
              ? (args.condition as never)
              : undefined,
          eventName: typeof args.event_name === 'string' ? args.event_name : undefined,
          dependencyJobIds: Array.isArray(args.dependency_job_ids) ? args.dependency_job_ids.map(String) : undefined,
          maxFailures: typeof args.max_failures === 'number' ? args.max_failures : undefined,
          cooldownMinutes: typeof args.cooldown_minutes === 'number' ? args.cooldown_minutes : undefined,
          dailyBudgetMinutes: typeof args.daily_budget_minutes === 'number' ? args.daily_budget_minutes : undefined,
          shadowMode: typeof args.shadow_mode === 'boolean' ? args.shadow_mode : undefined,
          backoffBaseMinutes: typeof args.backoff_base_minutes === 'number' ? args.backoff_base_minutes : undefined,
          backoffMaxMinutes: typeof args.backoff_max_minutes === 'number' ? args.backoff_max_minutes : undefined,
          stopConditions: Array.isArray(args.stop_conditions) ? args.stop_conditions.map(String) : undefined,
        });
        return result(
          buildFacadeResult({
            summary: `GitHub issue observation schedule ${created.schedule.scheduleId} is configured.`,
            data: { schedule: created.schedule },
          }) as unknown as Record<string, unknown>,
        );
      }
      const created = createBrowserObservationSchedule(ctx.controllerHome, repository.repoId, {
        scheduleMode: scheduleModeRaw as 'browser_watch' | 'browser_keepalive',
        controllerType: controllerType as BrowserObservationControllerType,
        authorizationGrantRefs: Array.isArray(args.authorization_grant_refs)
          ? args.authorization_grant_refs.map(String)
          : undefined,
        probeUrl: typeof args.probe_url === 'string' ? args.probe_url : undefined,
        probeBrowserSessionId:
          typeof args.probe_browser_session_id === 'string' ? args.probe_browser_session_id : undefined,
        probeSelector: typeof args.probe_selector === 'string' ? args.probe_selector : undefined,
        probeMaxChars: typeof args.probe_max_chars === 'number' ? args.probe_max_chars : undefined,
        probeTimeoutMs: typeof args.probe_timeout_ms === 'number' ? args.probe_timeout_ms : undefined,
        includeTerms: Array.isArray(args.include_terms) ? args.include_terms.map(String) : undefined,
        ignorePatterns: Array.isArray(args.ignore_patterns) ? args.ignore_patterns.map(String) : undefined,
        loginUrlTerms: Array.isArray(args.login_url_terms) ? args.login_url_terms.map(String) : undefined,
        loginTextTerms: Array.isArray(args.login_text_terms) ? args.login_text_terms.map(String) : undefined,
        wakeOnFirstObservation: args.wake_on_first_observation === true,
        scheduleName: typeof args.schedule_name === 'string' ? args.schedule_name : undefined,
        requestId: typeof args.schedule_request_id === 'string' ? args.schedule_request_id : undefined,
        triggerType,
        everyMinutes: typeof args.every_minutes === 'number' ? args.every_minutes : undefined,
        cronExpression: typeof args.cron_expression === 'string' ? args.cron_expression : undefined,
        timezone: typeof args.schedule_timezone === 'string' ? args.schedule_timezone : undefined,
        catchUpMinutes: typeof args.catch_up_minutes === 'number' ? args.catch_up_minutes : undefined,
        calendarAt: typeof args.calendar_at === 'string' ? args.calendar_at : undefined,
        condition:
          args.condition && typeof args.condition === 'object' && !Array.isArray(args.condition)
            ? (args.condition as never)
            : undefined,
        eventName: typeof args.event_name === 'string' ? args.event_name : undefined,
        dependencyJobIds: Array.isArray(args.dependency_job_ids) ? args.dependency_job_ids.map(String) : undefined,
        maxFailures: typeof args.max_failures === 'number' ? args.max_failures : undefined,
        cooldownMinutes: typeof args.cooldown_minutes === 'number' ? args.cooldown_minutes : undefined,
        dailyBudgetMinutes: typeof args.daily_budget_minutes === 'number' ? args.daily_budget_minutes : undefined,
        shadowMode: typeof args.shadow_mode === 'boolean' ? args.shadow_mode : undefined,
        backoffBaseMinutes: typeof args.backoff_base_minutes === 'number' ? args.backoff_base_minutes : undefined,
        backoffMaxMinutes: typeof args.backoff_max_minutes === 'number' ? args.backoff_max_minutes : undefined,
        stopConditions: Array.isArray(args.stop_conditions) ? args.stop_conditions.map(String) : undefined,
      });
      return result(
        buildFacadeResult({
          summary: `Browser observation schedule ${created.schedule.scheduleId} is configured.`,
          data: { schedule: created.schedule },
        }) as unknown as Record<string, unknown>,
      );
    }
    if (operation === 'schedule_list') {
      const scheduled = listSchedules(ctx.controllerHome, repository.repoId).filter((s) =>
        OPERATOR_OBSERVATION_OPERATIONS.has(s.action.operation),
      );
      const schedules = {
        schedules: scheduled,
        occurrences:
          args.include_occurrences === true
            ? listOccurrences(ctx.controllerHome, repository.repoId, undefined, 100).filter((o) =>
                scheduled.some((s) => s.scheduleId === o.scheduleId),
              )
            : [],
      };
      // A list is discovery, not a transport for archived controller prompts.
      // Return compact, bounded entries; schedule_get retains the exact contract.
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.min(100, Math.max(1, Math.trunc(args.limit)))
          : 30;
      const visible = [...schedules.schedules]
        .sort(
          (left, right) =>
            Number(right.enabled) - Number(left.enabled) ||
            right.updatedAt.localeCompare(left.updatedAt) ||
            left.scheduleId.localeCompare(right.scheduleId),
        )
        .slice(0, limit)
        .map(
          ({
            scheduleId,
            revision,
            name,
            enabled,
            trigger,
            action,
            updatedAt,
            lastTriggeredAt,
            nextEligibleAt,
            pausedReason,
            lastOccurrenceId,
            consecutiveFailures,
            lastObservationStatus,
          }) => {
            const rawArgs =
              action.arguments && typeof action.arguments === 'object' && !Array.isArray(action.arguments)
                ? (action.arguments as Record<string, unknown>)
                : undefined;
            const wfId =
              action.operation === WORKFLOW_SCHEDULE_OPERATION && typeof rawArgs?.workflow_id === 'string'
                ? rawArgs.workflow_id
                : undefined;
            const projId =
              action.operation === WORKFLOW_SCHEDULE_OPERATION && typeof rawArgs?.project_id === 'string'
                ? rawArgs.project_id
                : undefined;
            const wfInputs =
              action.operation === WORKFLOW_SCHEDULE_OPERATION &&
              rawArgs?.inputs &&
              typeof rawArgs.inputs === 'object' &&
              !Array.isArray(rawArgs.inputs)
                ? (rawArgs.inputs as Record<string, unknown>)
                : undefined;
            return {
              scheduleId,
              revision,
              name,
              enabled,
              trigger,
              operation: action.operation,
              ...(wfId ? { workflowId: wfId } : {}),
              ...(projId ? { projectId: projId } : {}),
              ...(wfInputs ? { inputs: wfInputs } : {}),
              updatedAt,
              lastTriggeredAt,
              nextEligibleAt,
              pausedReason,
              lastOccurrenceId,
              consecutiveFailures,
              lastObservationStatus,
            };
          },
        );
      const visibleIds = new Set(visible.map((entry) => entry.scheduleId));
      const data = {
        schedules: visible,
        totalCount: schedules.schedules.length,
        truncated: schedules.schedules.length > visible.length,
        ...(args.include_occurrences === true
          ? { occurrences: (schedules.occurrences ?? []).filter((entry) => visibleIds.has(entry.scheduleId)) }
          : {}),
      };
      return result(
        buildFacadeResult({
          summary: `Found ${schedules.schedules.length} schedule(s); returned ${visible.length}.`,
          data,
        }) as unknown as Record<string, unknown>,
      );
    }
    if (!scheduleId) throw new Error('SCHEDULE_ID_REQUIRED');
    if (operation === 'schedule_get') {
      const schedule = getSchedule(ctx.controllerHome, repository.repoId, scheduleId);
      assertOperatorObservationSchedule(schedule.action.operation);
      const data = {
        schedule,
        ...(args.include_occurrences === true
          ? { occurrences: listOccurrences(ctx.controllerHome, repository.repoId, scheduleId, 50) }
          : {}),
      };
      return result(
        buildFacadeResult({ summary: `Schedule ${scheduleId}.`, data }) as unknown as Record<string, unknown>,
      );
    }
    if (operation === 'schedule_update') {
      const existing = getSchedule(ctx.controllerHome, repository.repoId, scheduleId);
      assertOperatorObservationSchedule(existing.action.operation);
      const nextName =
        typeof args.schedule_name === 'string' && args.schedule_name.trim() ? args.schedule_name.trim() : existing.name;
      const nextEnabled = typeof args.enabled === 'boolean' ? args.enabled : existing.enabled;
      const nextTriggerTypeRaw = typeof args.trigger_type === 'string' ? args.trigger_type.trim() : '';
      if (nextTriggerTypeRaw && !['interval', 'cron', 'manual'].includes(nextTriggerTypeRaw)) {
        throw new Error('SCHEDULE_TRIGGER_TYPE_UNSUPPORTED');
      }
      const nextTriggerType = nextTriggerTypeRaw
        ? (nextTriggerTypeRaw as 'interval' | 'cron' | 'manual')
        : existing.trigger.type;
      const nextTrigger = { ...existing.trigger, type: nextTriggerType };
      if (nextTriggerType === 'interval') {
        if (args.every_minutes !== undefined) {
          if (
            typeof args.every_minutes !== 'number' ||
            !Number.isFinite(args.every_minutes) ||
            args.every_minutes <= 0
          ) {
            throw new Error('SCHEDULE_INTERVAL_MINUTES_REQUIRED');
          }
          nextTrigger.everyMinutes = Math.trunc(args.every_minutes);
        } else if (
          existing.trigger.type !== 'interval' ||
          typeof nextTrigger.everyMinutes !== 'number' ||
          !Number.isFinite(nextTrigger.everyMinutes) ||
          nextTrigger.everyMinutes <= 0
        ) {
          throw new Error('SCHEDULE_INTERVAL_MINUTES_REQUIRED');
        }
        delete nextTrigger.cronExpression;
        delete nextTrigger.calendarAt;
        delete nextTrigger.condition;
        delete nextTrigger.eventName;
        delete nextTrigger.dependencyJobIds;
      } else if (nextTriggerType === 'cron') {
        if (args.cron_expression !== undefined) {
          if (typeof args.cron_expression !== 'string' || !args.cron_expression.trim()) {
            throw new Error('SCHEDULE_CRON_EXPRESSION_REQUIRED');
          }
          nextTrigger.cronExpression = args.cron_expression.trim();
        } else if (
          existing.trigger.type !== 'cron' ||
          typeof nextTrigger.cronExpression !== 'string' ||
          !nextTrigger.cronExpression.trim()
        ) {
          throw new Error('SCHEDULE_CRON_EXPRESSION_REQUIRED');
        }
        delete nextTrigger.everyMinutes;
        delete nextTrigger.calendarAt;
        delete nextTrigger.condition;
        delete nextTrigger.eventName;
        delete nextTrigger.dependencyJobIds;
      } else if (nextTriggerType === 'manual') {
        delete nextTrigger.everyMinutes;
        delete nextTrigger.cronExpression;
        delete nextTrigger.calendarAt;
        delete nextTrigger.condition;
        delete nextTrigger.eventName;
        delete nextTrigger.dependencyJobIds;
      }
      if (typeof args.schedule_timezone === 'string') {
        nextTrigger.timezone = args.schedule_timezone.trim() || undefined;
      }
      const triggerChanged = JSON.stringify(nextTrigger) !== JSON.stringify(existing.trigger);
      const reenabling = !existing.enabled && nextEnabled;
      const nextAction = { ...existing.action };
      if (existing.action.operation === WORKFLOW_SCHEDULE_OPERATION) {
        const prevArgs =
          existing.action.arguments &&
          typeof existing.action.arguments === 'object' &&
          !Array.isArray(existing.action.arguments)
            ? { ...(existing.action.arguments as Record<string, unknown>) }
            : {};
        if (typeof args.workflow_id === 'string' && args.workflow_id.trim()) {
          prevArgs.workflow_id = args.workflow_id.trim();
        }
        if (typeof args.project_id === 'string') {
          if (args.project_id.trim()) prevArgs.project_id = args.project_id.trim();
          else delete prevArgs.project_id;
        }
        if (args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs)) {
          prevArgs.inputs = args.inputs;
        }
        nextAction.arguments = prevArgs;
      }
      const saved = saveSchedule(ctx.controllerHome, {
        ...existing,
        name: nextName,
        enabled: nextEnabled,
        trigger: nextTrigger,
        action: nextAction,
        updatedAt: new Date().toISOString(),
        ...(nextEnabled ? { pausedReason: undefined } : {}),
        ...(reenabling ? { consecutiveFailures: 0, nextEligibleAt: undefined } : {}),
        ...(!reenabling && nextEnabled && triggerChanged ? { nextEligibleAt: undefined } : {}),
      });
      return result(
        buildFacadeResult({
          summary: `Schedule ${scheduleId} is updated.`,
          data: { schedule: saved },
        }) as unknown as Record<string, unknown>,
      );
    }
    if (operation === 'schedule_pause') {
      const schedule = getSchedule(ctx.controllerHome, repository.repoId, scheduleId);
      assertOperatorObservationSchedule(schedule.action.operation);
      const saved = saveSchedule(ctx.controllerHome, {
        ...schedule,
        enabled: false,
        pausedReason: String(args.reason ?? 'Paused through Scheduler.'),
      });
      return result(
        buildFacadeResult({
          summary: `Schedule ${scheduleId} is paused.`,
          data: { schedule: saved },
        }) as unknown as Record<string, unknown>,
      );
    }
    if (operation === 'schedule_resume') {
      const schedule = getSchedule(ctx.controllerHome, repository.repoId, scheduleId);
      assertOperatorObservationSchedule(schedule.action.operation);
      const saved =
        schedule.action.operation === 'browser_probe'
          ? resumeBrowserObservationSchedule(ctx.controllerHome, repository.repoId, scheduleId)
          : saveSchedule(ctx.controllerHome, {
              ...schedule,
              enabled: true,
              pausedReason: undefined,
              consecutiveFailures: 0,
              nextEligibleAt: undefined,
            });
      return result(
        buildFacadeResult({
          summary: `Schedule ${scheduleId} is resumed.`,
          data: { schedule: saved },
        }) as unknown as Record<string, unknown>,
      );
    }
    if (operation === 'schedule_delete') {
      const schedule = getSchedule(ctx.controllerHome, repository.repoId, scheduleId);
      assertOperatorObservationSchedule(schedule.action.operation);
      deleteSchedule(ctx.controllerHome, repository.repoId, scheduleId);
      return result(
        buildFacadeResult({
          summary: `Schedule ${scheduleId} is deleted; historical occurrences and evidence are retained.`,
          data: { scheduleId, deleted: true, requestId: schedule.requestId },
        }) as unknown as Record<string, unknown>,
      );
    }
    const repositoryEvent = typeof args.event_name === 'string' && args.event_name.trim().length > 0;
    const explicitEventId = typeof args.event_id === 'string' ? args.event_id.trim() : '';
    const manualRequestId = !repositoryEvent && typeof args.request_id === 'string' ? args.request_id.trim() : '';
    const schedule = getSchedule(ctx.controllerHome, repository.repoId, scheduleId);
    if (!OPERATOR_OBSERVATION_OPERATIONS.has(schedule.action.operation))
      throw new Error('SCHEDULE_NOT_BROWSER_OBSERVATION');
    const context = {
      source: (repositoryEvent ? 'repository-event' : 'manual') as 'repository-event' | 'manual',
      eventName: typeof args.event_name === 'string' ? args.event_name : undefined,
      eventId: explicitEventId || manualRequestId || undefined,
      data:
        args.event_data && typeof args.event_data === 'object' && !Array.isArray(args.event_data)
          ? (args.event_data as Record<string, unknown>)
          : undefined,
    };
    const occurrence =
      schedule.action.operation === 'browser_probe'
        ? await triggerBrowserObservationSchedule(ctx.controllerHome, repository.repoId, scheduleId, context)
        : await evaluateSchedule(ctx.controllerHome, schedule, true, context);
    return result(
      buildFacadeResult({
        summary: occurrence
          ? `Schedule ${scheduleId} produced ${occurrence.decision}.`
          : `Schedule ${scheduleId} produced no occurrence.`,
        data: {
          occurrence,
          decision:
            occurrence?.decisionId !== undefined
              ? getScheduleDecision(ctx.controllerHome, repository.repoId, occurrence.decisionId)
              : undefined,
        },
      }) as unknown as Record<string, unknown>,
    );
  } catch (error) {
    return result(
      buildFacadeResult({
        status: 'blocked',
        summary: error instanceof Error ? error.message : 'Schedule operation failed.',
        data: {},
      }) as unknown as Record<string, unknown>,
      true,
    );
  }
}

export async function callSchedulerAdapter(
  ctx: MultiRepositoryMcpToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult | undefined> {
  try {
    switch (name) {
      case 'schedule_dedupe_report': {
        const repository = selected(ctx, args);
        return result({ report: buildScheduleDedupeReport(ctx.controllerHome, repository.repoId) });
      }
      case 'schedule_dedupe_apply': {
        const repository = selected(ctx, args);
        return result({
          dedupe: applyScheduleDedupe(ctx.controllerHome, repository.repoId, {
            dryRun: args.dry_run,
            confirmAuthorization: args.confirm_authorization,
          }),
        });
      }
      default:
        return undefined;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const structuredCode = /^([A-Z][A-Z0-9_]+)(?::|$)/.exec(message)?.[1];
    return result({ error: { code: structuredCode ?? 'RUNTIME_TOOL_FAILED', message } }, true);
  }
}
