import { describe, expect, test } from 'bun:test';
import {
  resolveAutomationTriggerI18n,
  resolveOccurrenceResultKey,
} from '../../src/cli/local-bridge/console-automations';
import type { RepositorySchedule, ScheduleOccurrence } from '../../packages/kernel/scheduler/api/index';

function mockSchedule(trigger: RepositorySchedule['trigger']): RepositorySchedule {
  return {
    scheduleId: 'sched-test',
    repoId: 'repo-test',
    name: 'Test Schedule',
    enabled: true,
    trigger,
    action: { operation: 'browser_probe', arguments: {} },
    policy: { shadowMode: false, maxFailures: 3, cooldownMinutes: 5, dailyBudgetMinutes: 30 },
    consecutiveFailures: 0,
    consecutiveNoops: 0,
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
  } as unknown as RepositorySchedule;
}

describe('console-automations i18n protocol', () => {
  test('resolves stable trigger keys and structured params', () => {
    expect(resolveAutomationTriggerI18n(mockSchedule({ type: 'interval', everyMinutes: 15 }))).toEqual({
      key: 'console.automation.trigger.interval',
      params: { minutes: 15 },
    });
    expect(resolveAutomationTriggerI18n(mockSchedule({ type: 'cron', cronExpression: '30 9 * * *' }))).toEqual({
      key: 'console.automation.trigger.cronDaily',
      params: { hour: '09', minute: '30' },
    });
    expect(resolveAutomationTriggerI18n(mockSchedule({ type: 'cron', cronExpression: '0 * * * *' }))).toEqual({
      key: 'console.automation.trigger.cronHourlyTop',
    });
    expect(resolveAutomationTriggerI18n(mockSchedule({ type: 'cron', cronExpression: '*/10 * * * *' }))).toEqual({
      key: 'console.automation.trigger.interval',
      params: { minutes: 10 },
    });
    expect(resolveAutomationTriggerI18n(mockSchedule({ type: 'manual' }))).toEqual({
      key: 'console.automation.trigger.manual',
    });
  });

  test('resolves stable occurrence result keys', () => {
    const base = { occurrenceId: 'occ-1' } as unknown as ScheduleOccurrence;
    expect(resolveOccurrenceResultKey({ ...base, decision: 'nothing_to_do', status: 'succeeded' })).toBe(
      'console.automation.result.unchanged',
    );
    expect(resolveOccurrenceResultKey({ ...base, decision: 'would_execute', status: 'succeeded' })).toBe(
      'console.automation.result.dryRun',
    );
    expect(resolveOccurrenceResultKey({ ...base, status: 'failed' })).toBe('console.automation.result.failed');
    expect(resolveOccurrenceResultKey({ ...base, status: 'running' })).toBe('console.automation.result.running');
    expect(resolveOccurrenceResultKey(undefined)).toBeUndefined();
  });
});
