import type { RepositoryRecord } from '../../core/repository/types';
import { evaluateSchedule, retiredScheduleReason } from '../../runtime/workflow/schedules/engine';
import {
  getSchedule,
  listOccurrences,
  listSchedules,
  saveSchedule,
} from '../../../packages/kernel/scheduler/api/index';
import type { RepositorySchedule, ScheduleOccurrence } from '../../../packages/kernel/scheduler/api/index';

export type ConsoleAutomationMode = 'browser_watch' | 'browser_keepalive' | 'schedule';

export type ConsoleI18nParams = Record<string, string | number | boolean>;

export interface ConsoleAutomationHistoryView {
  id: string;
  at: string;
  result: string;
  resultKey?: string;
  tone: 'green' | 'amber' | 'red' | 'blue' | 'gray';
  reason?: string;
  reasonKey?: string;
  trigger?: string;
  triggerKey?: string;
}

export interface ConsoleAutomationView {
  id: string;
  source: 'schedule';
  repoId: string;
  repositoryName: string;
  name: string;
  summary?: string;
  summaryKey?: string;
  status: 'enabled' | 'paused' | 'attention' | 'completed' | 'disabled';
  schedule: string;
  scheduleKey?: string;
  scheduleParams?: ConsoleI18nParams;
  timezone?: string;
  delivery?: string;
  mode: ConsoleAutomationMode;
  modeLabel: string;
  modeLabelKey?: string;
  live?: boolean;
  targetLabel?: string;
  observationStatus?: RepositorySchedule['lastObservationStatus'];
  observationAt?: string;
  failureCount?: number;
  policySummary?: string;
  policySummaryKey?: string;
  policySummaryParams?: ConsoleI18nParams;
  agentModel?: string;
  reasoningLevel?: string;
  tabPolicy?: string;
  lastRunAt?: string;
  lastResult?: string;
  lastResultKey?: string;
  nextRunHint?: string;
  pausedReason?: string;
  pausedReasonKey?: string;
  attentionMessage?: string;
  attentionMessageKey?: string;
  history: ConsoleAutomationHistoryView[];
  actions: Array<'run' | 'pause' | 'resume'>;
}

function cronLabel(expression?: string): string | undefined {
  const value = expression?.trim() ?? '';
  const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(value);
  if (daily) {
    const minute = Number(daily[1]);
    const hour = Number(daily[2]);
    if (minute <= 59 && hour <= 23) return `每天 ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }
  const hourly = /^(\d{1,2})\s+\*\s+\*\s+\*\s+\*$/.exec(value);
  if (hourly) {
    const minute = Number(hourly[1]);
    if (minute <= 59) return minute === 0 ? '每小时整点' : `每小时 ${String(minute).padStart(2, '0')} 分`;
  }
  const everyMinutes = /^\*\/(\d{1,2})\s+\*\s+\*\s+\*\s+\*$/.exec(value);
  if (everyMinutes && Number(everyMinutes[1]) > 0) return `每 ${Number(everyMinutes[1])} 分钟`;
  return undefined;
}

function triggerLabel(schedule: RepositorySchedule): string {
  const trigger = schedule.trigger;
  switch (trigger.type) {
    case 'interval':
      return `每 ${trigger.everyMinutes ?? '?'} 分钟`;
    case 'cron':
      return cronLabel(trigger.cronExpression) ?? '自定义时间计划';
    case 'calendar':
      return trigger.calendarAt ? `单次 · ${trigger.calendarAt}` : '指定时间';
    case 'condition':
      return `条件满足时 · ${trigger.condition?.kind ?? 'condition'}`;
    case 'repository-event':
      return `仓库事件 · ${trigger.eventName ?? 'repository event'}`;
    case 'dependency-checkpoint':
      return '依赖完成时';
    case 'manual':
      return '仅手动运行';
  }
}

function nextScheduleHint(schedule: RepositorySchedule): string | undefined {
  if (!schedule.enabled) return undefined;
  if (schedule.nextEligibleAt) return schedule.nextEligibleAt;
  if (schedule.trigger.type === 'calendar') return schedule.trigger.calendarAt;
  if (schedule.trigger.type === 'interval' && schedule.trigger.everyMinutes) {
    const base = Date.parse(schedule.lastTriggeredAt ?? schedule.createdAt);
    if (Number.isFinite(base)) {
      const next = base + schedule.trigger.everyMinutes * 60_000;
      return next > Date.now() ? new Date(next).toISOString() : '下一次调度周期';
    }
  }
  if (schedule.trigger.type === 'cron') return cronLabel(schedule.trigger.cronExpression) ?? '按自定义时间计划';
  if (schedule.trigger.type === 'condition') return '等待条件满足';
  return undefined;
}

function occurrenceResult(occurrence?: ScheduleOccurrence): string | undefined {
  if (!occurrence) return undefined;
  if (occurrence.decision === 'nothing_to_do') return '无变化';
  if (occurrence.decision === 'would_execute') return '预演完成';
  if (occurrence.decision === 'stopped') return '已停止';
  if (occurrence.status === 'failed') return '失败';
  if (occurrence.status === 'succeeded') return '执行成功';
  if (occurrence.status === 'running' || occurrence.status === 'queued' || occurrence.status === 'created')
    return '运行中';
  if (occurrence.status === 'skipped') return '已跳过';
  return occurrence.status;
}

function occurrenceTone(occurrence: ScheduleOccurrence): ConsoleAutomationHistoryView['tone'] {
  if (occurrence.status === 'failed' || occurrence.decision === 'operation_blocked') return 'red';
  if (occurrence.decision === 'stopped' || occurrence.decision === 'budget_exhausted') return 'amber';
  if (occurrence.status === 'succeeded') return 'green';
  if (occurrence.status === 'running' || occurrence.status === 'queued' || occurrence.status === 'created')
    return 'blue';
  return 'gray';
}

function displayOccurrenceReason(reason?: string): string | undefined {
  const value = reason?.trim();
  if (!value) return undefined;
  if (value === 'Browser session keepalive refreshed successfully.') return '登录会话刷新成功，未发现认证问题。';
  if (value === 'Browser watcher baseline recorded; no Controller wake was emitted.')
    return '已建立观察基线；没有唤醒 ChatGPT。';
  if (value === 'Browser watcher observation is unchanged; no Controller wake was emitted.')
    return '页面没有变化；保持静默。';
  if (value.startsWith('Browser watcher requires authentication:')) return '目标登录状态已失效，需要重新认证。';
  return value;
}

export function resolveAutomationTriggerI18n(schedule: RepositorySchedule): {
  key: string;
  params?: ConsoleI18nParams;
} {
  const trigger = schedule.trigger;
  switch (trigger.type) {
    case 'interval':
      return { key: 'console.automation.trigger.interval', params: { minutes: trigger.everyMinutes ?? '?' } };
    case 'cron': {
      const value = trigger.cronExpression?.trim() ?? '';
      const daily = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(value);
      if (daily && Number(daily[1]) <= 59 && Number(daily[2]) <= 23) {
        return {
          key: 'console.automation.trigger.cronDaily',
          params: {
            hour: String(Number(daily[2])).padStart(2, '0'),
            minute: String(Number(daily[1])).padStart(2, '0'),
          },
        };
      }
      const hourly = /^(\d{1,2})\s+\*\s+\*\s+\*\s+\*$/.exec(value);
      if (hourly && Number(hourly[1]) <= 59) {
        return Number(hourly[1]) === 0
          ? { key: 'console.automation.trigger.cronHourlyTop' }
          : {
              key: 'console.automation.trigger.cronHourlyMinute',
              params: { minute: String(Number(hourly[1])).padStart(2, '0') },
            };
      }
      const everyMinutes = /^\*\/(\d{1,2})\s+\*\s+\*\s+\*\s+\*$/.exec(value);
      if (everyMinutes && Number(everyMinutes[1]) > 0) {
        return { key: 'console.automation.trigger.interval', params: { minutes: Number(everyMinutes[1]) } };
      }
      return { key: 'console.automation.trigger.cronCustom' };
    }
    case 'calendar':
      return trigger.calendarAt
        ? { key: 'console.automation.trigger.calendarAt', params: { at: trigger.calendarAt } }
        : { key: 'console.automation.trigger.calendar' };
    case 'condition':
      return { key: 'console.automation.trigger.condition', params: { kind: trigger.condition?.kind ?? 'condition' } };
    case 'repository-event':
      return {
        key: 'console.automation.trigger.repositoryEvent',
        params: { eventName: trigger.eventName ?? 'repository event' },
      };
    case 'dependency-checkpoint':
      return { key: 'console.automation.trigger.dependencyCheckpoint' };
    case 'manual':
      return { key: 'console.automation.trigger.manual' };
  }
}

export function resolveOccurrenceResultKey(occurrence?: ScheduleOccurrence): string | undefined {
  if (!occurrence) return undefined;
  if (occurrence.decision === 'nothing_to_do') return 'console.automation.result.unchanged';
  if (occurrence.decision === 'would_execute') return 'console.automation.result.dryRun';
  if (occurrence.decision === 'stopped') return 'console.automation.result.stopped';
  if (occurrence.status === 'failed') return 'console.automation.result.failed';
  if (occurrence.status === 'succeeded') return 'console.automation.result.succeeded';
  if (occurrence.status === 'running' || occurrence.status === 'queued' || occurrence.status === 'created')
    return 'console.automation.result.running';
  if (occurrence.status === 'skipped') return 'console.automation.result.skipped';
  return undefined;
}

function occurrenceReasonKey(reason?: string): string | undefined {
  const value = reason?.trim();
  if (!value) return undefined;
  if (value === 'Browser session keepalive refreshed successfully.') return 'console.automation.reason.keepaliveOk';
  if (value === 'Browser watcher baseline recorded; no Controller wake was emitted.')
    return 'console.automation.reason.watcherBaseline';
  if (value === 'Browser watcher observation is unchanged; no Controller wake was emitted.')
    return 'console.automation.reason.watcherUnchanged';
  if (value.startsWith('Browser watcher requires authentication:')) return 'console.automation.reason.authRequired';
  return undefined;
}

function observationResultKey(schedule: RepositorySchedule, fallback?: ScheduleOccurrence): string | undefined {
  switch (schedule.lastObservationStatus) {
    case 'baseline':
      return 'console.automation.observation.baseline';
    case 'unchanged':
      return 'console.automation.observation.unchanged';
    case 'changed':
      return 'console.automation.observation.changed';
    case 'keepalive':
      return 'console.automation.observation.keepalive';
    case 'auth_required':
      return 'console.automation.observation.authRequired';
    default:
      return resolveOccurrenceResultKey(fallback);
  }
}

function pauseReasonKey(schedule: RepositorySchedule): string | undefined {
  if (/is terminal \(completed\)/i.test(schedule.pausedReason ?? ''))
    return 'console.automation.pause.terminalCompleted';
  if (schedule.lastObservationStatus === 'auth_required') return 'console.automation.pause.authRequired';
  if (
    schedule.consecutiveFailures >= schedule.policy.maxFailures ||
    /maximum consecutive failures/i.test(schedule.pausedReason ?? '')
  )
    return 'console.automation.pause.maxFailures';
  if (/canary completed/i.test(schedule.pausedReason ?? '')) return 'console.automation.pause.canaryCompleted';
  return undefined;
}

function attentionMessageKey(schedule: RepositorySchedule): string | undefined {
  if (schedule.lastObservationStatus === 'auth_required') return 'console.automation.attention.authRequired';
  if (schedule.consecutiveFailures >= schedule.policy.maxFailures) return 'console.automation.attention.maxFailures';
  return undefined;
}

function occurrenceHistory(occurrences: ScheduleOccurrence[]): ConsoleAutomationHistoryView[] {
  return occurrences.slice(0, 8).map((occurrence) => ({
    id: occurrence.occurrenceId,
    at: occurrence.updatedAt,
    result: occurrenceResult(occurrence) ?? '已记录',
    resultKey: resolveOccurrenceResultKey(occurrence) ?? 'console.automation.result.recorded',
    tone: occurrenceTone(occurrence),
    reason: displayOccurrenceReason(occurrence.reason),
    reasonKey: occurrenceReasonKey(occurrence.reason),
    trigger:
      occurrence.triggerContext?.source === 'manual'
        ? '手动'
        : occurrence.triggerContext?.source === 'timer'
          ? '定时'
          : occurrence.triggerContext?.source,
    triggerKey:
      occurrence.triggerContext?.source === 'manual'
        ? 'console.automation.historyTrigger.manual'
        : occurrence.triggerContext?.source === 'timer'
          ? 'console.automation.historyTrigger.timer'
          : undefined,
  }));
}

function scheduleMode(schedule: RepositorySchedule): ConsoleAutomationMode {
  if (schedule.action.operation === 'browser_probe')
    return schedule.action.arguments?.keepalive_only === true ? 'browser_keepalive' : 'browser_watch';
  return 'schedule';
}

function modeLabel(mode: ConsoleAutomationMode): string {
  if (mode === 'browser_watch') return '网页变更监听';
  if (mode === 'browser_keepalive') return '登录保活';
  return '自动任务';
}

function scheduleSummary(mode: ConsoleAutomationMode): string {
  if (mode === 'browser_watch') return '静默观察目标页面；只有内容发生变化时才恢复 ChatGPT。';
  if (mode === 'browser_keepalive') return '静默刷新登录态；正常时不打扰，认证失效时再恢复 ChatGPT。';
  return '由 Forge Schedule Engine 管理的持久自动任务。';
}

function scheduleDelivery(schedule: RepositorySchedule, mode: ConsoleAutomationMode): string | undefined {
  const controller =
    typeof schedule.action.arguments?.controller_type === 'string'
      ? schedule.action.arguments.controller_type
      : 'chatgpt';
  if (mode === 'browser_watch') return `变化时唤醒 ${controller === 'chatgpt' ? 'ChatGPT' : controller}`;
  if (mode === 'browser_keepalive') return `登录失效时唤醒 ${controller === 'chatgpt' ? 'ChatGPT' : controller}`;
  return undefined;
}

function scheduleTarget(schedule: RepositorySchedule, mode: ConsoleAutomationMode): string | undefined {
  const args = schedule.action.arguments ?? {};
  if (typeof args.probe_url === 'string') {
    try {
      return new URL(args.probe_url).hostname;
    } catch {
      return '网页目标';
    }
  }
  if (typeof args.probe_session_id === 'string')
    return mode === 'browser_keepalive' ? '已绑定登录会话' : '已绑定浏览器会话';
  if (typeof args.browser_session_id === 'string') return '已绑定 ChatGPT 会话';
  return undefined;
}

function observationResult(schedule: RepositorySchedule, fallback?: ScheduleOccurrence): string | undefined {
  switch (schedule.lastObservationStatus) {
    case 'baseline':
      return '已建立基线';
    case 'unchanged':
      return '无变化';
    case 'changed':
      return '检测到变化';
    case 'keepalive':
      return '登录保持正常';
    case 'auth_required':
      return '需要重新登录';
    default:
      return occurrenceResult(fallback);
  }
}

function scheduleNeedsAttention(schedule: RepositorySchedule): boolean {
  if (schedule.lastObservationStatus === 'auth_required') return true;
  if (schedule.consecutiveFailures >= schedule.policy.maxFailures) return true;
  return Boolean(
    schedule.pausedReason && /(?:fail|error|auth|login|block|attention|maximum)/i.test(schedule.pausedReason),
  );
}

function scheduleStatus(schedule: RepositorySchedule): ConsoleAutomationView['status'] {
  if (/is terminal \(completed\)/i.test(schedule.pausedReason ?? '')) return 'completed';
  if (schedule.enabled) return scheduleNeedsAttention(schedule) ? 'attention' : 'enabled';
  return scheduleNeedsAttention(schedule) ? 'attention' : 'paused';
}

function displayPauseReason(schedule: RepositorySchedule): string | undefined {
  if (/is terminal \(completed\)/i.test(schedule.pausedReason ?? ''))
    return '历史 continuation 已终止，这个自动任务不会再触发。';
  if (schedule.lastObservationStatus === 'auth_required') return '目标登录状态已失效，完成重新登录后即可恢复。';
  if (
    schedule.consecutiveFailures >= schedule.policy.maxFailures ||
    /maximum consecutive failures/i.test(schedule.pausedReason ?? '')
  )
    return '连续执行失败达到上限，已自动暂停。修复问题后可以恢复任务。';
  if (/canary completed/i.test(schedule.pausedReason ?? '')) return '验收任务已经完成。';
  return schedule.pausedReason;
}

function attentionMessage(schedule: RepositorySchedule): string | undefined {
  if (schedule.lastObservationStatus === 'auth_required') return '需要重新登录后才能继续自动执行。';
  if (schedule.consecutiveFailures >= schedule.policy.maxFailures) return '连续执行失败达到上限，任务已自动暂停。';
  return undefined;
}

function policySummary(schedule: RepositorySchedule): string {
  return `连续失败 ${schedule.consecutiveFailures}/${schedule.policy.maxFailures} · 冷却 ${schedule.policy.cooldownMinutes} 分钟 · 每日预算 ${schedule.policy.dailyBudgetMinutes} 分钟`;
}

export function listConsoleAutomations(
  controllerHome: string,
  repositories: RepositoryRecord[],
): ConsoleAutomationView[] {
  const items: ConsoleAutomationView[] = [];
  for (const repository of repositories.filter((entry) => entry.enabled && !entry.removedAt)) {
    for (const schedule of listSchedules(controllerHome, repository.repoId)) {
      if (retiredScheduleReason(schedule)) continue;
      const occurrences = listOccurrences(controllerHome, repository.repoId, schedule.scheduleId, 8);
      const last = occurrences[0];
      const mode = scheduleMode(schedule);
      const triggerI18n = resolveAutomationTriggerI18n(schedule);
      items.push({
        id: schedule.scheduleId,
        source: 'schedule',
        repoId: repository.repoId,
        repositoryName: repository.displayName,
        name: schedule.name,
        summary: scheduleSummary(mode),
        summaryKey: `console.automation.summary.${mode}`,
        status: scheduleStatus(schedule),
        schedule: triggerLabel(schedule),
        scheduleKey: triggerI18n.key,
        ...(triggerI18n.params ? { scheduleParams: triggerI18n.params } : {}),
        timezone: schedule.trigger.timezone,
        delivery: scheduleDelivery(schedule, mode),
        mode,
        modeLabel: modeLabel(mode),
        modeLabelKey: `console.automation.mode.${mode}`,
        live: !schedule.policy.shadowMode,
        targetLabel: scheduleTarget(schedule, mode),
        observationStatus: schedule.lastObservationStatus,
        observationAt: schedule.lastObservationAt,
        failureCount: schedule.consecutiveFailures,
        policySummary: policySummary(schedule),
        policySummaryKey: 'console.automation.policySummary',
        policySummaryParams: {
          consecutiveFailures: schedule.consecutiveFailures,
          maxFailures: schedule.policy.maxFailures,
          cooldownMinutes: schedule.policy.cooldownMinutes,
          dailyBudgetMinutes: schedule.policy.dailyBudgetMinutes,
          shadowMode: schedule.policy.shadowMode ? 'on' : 'off',
        },
        lastRunAt: last?.updatedAt ?? schedule.lastTriggeredAt,
        lastResult: observationResult(schedule, last),
        lastResultKey: observationResultKey(schedule, last),
        nextRunHint: nextScheduleHint(schedule),
        pausedReason: displayPauseReason(schedule),
        pausedReasonKey: pauseReasonKey(schedule),
        attentionMessage: attentionMessage(schedule),
        attentionMessageKey: attentionMessageKey(schedule),
        history: occurrenceHistory(occurrences),
        actions: scheduleStatus(schedule) === 'completed' ? [] : schedule.enabled ? ['run', 'pause'] : ['resume'],
      });
    }
  }
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

export function summarizeConsoleAutomations(items: ConsoleAutomationView[]) {
  return {
    total: items.length,
    enabled: items.filter((item) => item.status === 'enabled').length,
    paused: items.filter((item) => item.status === 'paused' || item.status === 'disabled').length,
    completed: items.filter((item) => item.status === 'completed').length,
    needsAttention: items.filter((item) => item.status === 'attention').length,
  };
}

export async function applyConsoleAutomationAction(
  controllerHome: string,
  repositories: RepositoryRecord[],
  source: string,
  repoId: string,
  id: string,
  action: string,
): Promise<unknown> {
  const repository = repositories.find((entry) => entry.repoId === repoId && entry.enabled && !entry.removedAt);
  if (!repository) throw new Error(`REPOSITORY_NOT_FOUND: ${repoId}`);
  if (source === 'schedule') {
    const schedule = getSchedule(controllerHome, repoId, id);
    const retirementReason = retiredScheduleReason(schedule);
    if (retirementReason) throw new Error(retirementReason);
    if (action === 'pause')
      return saveSchedule(controllerHome, { ...schedule, enabled: false, pausedReason: undefined });
    if (action === 'resume')
      return saveSchedule(controllerHome, {
        ...schedule,
        enabled: true,
        pausedReason: undefined,
        consecutiveFailures: 0,
        consecutiveNoops: 0,
        nextEligibleAt: undefined,
      });
    if (action === 'run') return evaluateSchedule(controllerHome, schedule, true, { source: 'manual' });
    throw new Error(`AUTOMATION_ACTION_UNSUPPORTED: schedule/${action}`);
  }
  throw new Error(`AUTOMATION_SOURCE_UNSUPPORTED: ${source}`);
}
