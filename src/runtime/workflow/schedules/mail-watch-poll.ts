import { createHash } from 'crypto';
import { createSchedule } from '../../../../packages/kernel/scheduler/api/index';
import type {
  RepositorySchedule,
  ScheduleCondition,
  ScheduleTrigger,
  ScheduleTriggerType,
} from '../../../../packages/kernel/scheduler/api/index';
import { assertAutomatedOperationAllowed } from '../../control-plane/governance/external-effects';
import { executeMailPluginAction } from '../../plugins/mail/mail-adapter';

export const MAIL_WATCH_POLL_OPERATION = 'mail_watch_poll';

export interface MailWatchPollScheduleInput {
  accountEmail: string;
  mailbox?: string;
  scheduleName?: string;
  requestId?: string;
  triggerType?: ScheduleTriggerType;
  everyMinutes?: number;
  cronExpression?: string;
  timezone?: string;
  catchUpMinutes?: number;
  calendarAt?: string;
  condition?: ScheduleCondition;
  eventName?: string;
  dependencyJobIds?: string[];
  maxFailures?: number;
  cooldownMinutes?: number;
  dailyBudgetMinutes?: number;
  shadowMode?: boolean;
  backoffBaseMinutes?: number;
  backoffMaxMinutes?: number;
  stopConditions?: string[];
}

export interface MailWatchPollObservation {
  account: string;
  mailbox: string;
  previousUid: number;
  highestUid: number;
  scannedCount: number;
  matchedCount: number;
  inboxRequestIds: string[];
  shouldWake: boolean;
  status: 'unchanged' | 'changed';
}

function normalizedMailWatchPollTrigger(input: MailWatchPollScheduleInput): ScheduleTrigger {
  const type = input.triggerType ?? 'interval';
  return {
    type,
    everyMinutes:
      type === 'interval' ? Math.max(1, Math.trunc(input.everyMinutes ?? 10)) : input.everyMinutes,
    cronExpression: input.cronExpression,
    timezone: input.timezone,
    catchUpMinutes: input.catchUpMinutes !== undefined ? Math.max(0, Math.trunc(input.catchUpMinutes)) : undefined,
    calendarAt: input.calendarAt,
    condition: input.condition,
    eventName: input.eventName,
    dependencyJobIds: input.dependencyJobIds,
  };
}

export function createMailWatchPollSchedule(
  controllerHome: string,
  repoId: string,
  input: MailWatchPollScheduleInput,
): { schedule: RepositorySchedule } {
  const accountEmail = input.accountEmail.trim().toLowerCase();
  if (!accountEmail || !accountEmail.includes('@')) {
    throw new Error('MAIL_WATCH_POLL_ACCOUNT_INVALID');
  }
  const mailbox = input.mailbox?.trim() || 'INBOX';
  const trigger = normalizedMailWatchPollTrigger(input);
  const actionArguments: Record<string, unknown> = {
    mail_account: accountEmail,
    mail_mailbox: mailbox,
  };
  assertAutomatedOperationAllowed(MAIL_WATCH_POLL_OPERATION, actionArguments);
  const name = input.scheduleName?.trim() || `Poll mail watch rules for ${accountEmail}`;
  const policy = {
    maxActiveOccurrences: 1,
    maxFailures: input.maxFailures !== undefined ? Math.max(1, Math.trunc(input.maxFailures)) : 3,
    cooldownMinutes: input.cooldownMinutes !== undefined ? Math.max(0, Math.trunc(input.cooldownMinutes)) : 0,
    dailyBudgetMinutes:
      input.dailyBudgetMinutes !== undefined ? Math.max(1, Math.trunc(input.dailyBudgetMinutes)) : 180,
    shadowMode: input.shadowMode === true,
    backoffBaseMinutes: input.backoffBaseMinutes !== undefined ? Math.max(1, Math.trunc(input.backoffBaseMinutes)) : 5,
    backoffMaxMinutes:
      input.backoffMaxMinutes !== undefined ? Math.max(1, Math.trunc(input.backoffMaxMinutes)) : 24 * 60,
  };
  const stopConditions = input.stopConditions ?? ['human_review_required', 'external_blocker'];
  const semantic = JSON.stringify({ repoId, accountEmail, mailbox, trigger, name, policy, stopConditions });
  const requestId =
    input.requestId?.trim() ||
    `mail-watch-poll:${repoId}:${createHash('sha256').update(semantic).digest('hex').slice(0, 16)}`;
  const schedule = createSchedule(controllerHome, {
    requestId,
    repoId,
    name,
    enabled: true,
    trigger,
    policy,
    action: {
      operation: MAIL_WATCH_POLL_OPERATION,
      target: 'runtime',
      arguments: actionArguments,
      resourceClaims: [],
    },
    stopConditions,
  });
  return { schedule };
}

export async function executeScheduledMailWatchPoll(input: {
  controllerHome: string;
  repoId: string;
  repoRoot: string;
  args: Record<string, unknown>;
  requestId: string;
}): Promise<MailWatchPollObservation> {
  const account = typeof input.args.mail_account === 'string' ? input.args.mail_account.trim().toLowerCase() : '';
  if (!account || !account.includes('@')) {
    throw new Error('SCHEDULE_MAIL_WATCH_POLL_ACCOUNT_REQUIRED');
  }
  const mailbox = typeof input.args.mail_mailbox === 'string' && input.args.mail_mailbox.trim()
    ? input.args.mail_mailbox.trim()
    : 'INBOX';
  const result = (await executeMailPluginAction({
    controllerHome: input.controllerHome,
    repoId: input.repoId,
    repoRoot: input.repoRoot,
    pluginId: 'mail',
    actionId: 'watch_poll',
    args: { account, mailbox },
    requestId: input.requestId,
    origin: { surface: 'schedule', actor: 'mail_watch_poll', correlationId: input.requestId },
  })) as Record<string, unknown>;
  const inboxRequestIds = Array.isArray(result.inboxRequestIds)
    ? result.inboxRequestIds.filter((id): id is string => typeof id === 'string')
    : [];
  const matchedCount = typeof result.matchedCount === 'number' ? result.matchedCount : 0;
  const scannedCount = typeof result.scannedCount === 'number' ? result.scannedCount : 0;
  const previousUid = typeof result.previousUid === 'number' ? result.previousUid : 0;
  const highestUid = typeof result.highestUid === 'number' ? result.highestUid : 0;
  const shouldWake = inboxRequestIds.length > 0 || matchedCount > 0;
  return {
    account,
    mailbox,
    previousUid,
    highestUid,
    scannedCount,
    matchedCount,
    inboxRequestIds,
    shouldWake,
    status: shouldWake ? 'changed' : 'unchanged',
  };
}
