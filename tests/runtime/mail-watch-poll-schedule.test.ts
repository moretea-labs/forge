import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listUserRequests } from '../../packages/kernel/identity/api/index';
import {
  clearMailCredentialTestOverrides,
  setMailCredentialTestOverride,
} from '../../src/runtime/plugins/mail/credentials';
import {
  executeMailPluginAction,
  setMailTransportForTesting,
} from '../../src/runtime/plugins/mail/mail-adapter';
import type { MailTransport } from '../../src/runtime/plugins/mail/imap-smtp-client';
import {
  createMailWatchPollSchedule,
  executeScheduledMailWatchPoll,
  MAIL_WATCH_POLL_OPERATION,
} from '../../src/runtime/workflow/schedules/mail-watch-poll';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-mail-watch-sched-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setMailTransportForTesting(undefined);
  clearMailCredentialTestOverrides();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('mail_watch_poll native schedule', () => {
  it('creates an interval mail_watch_poll schedule and projects matching high-priority mail into rh_inbox', async () => {
    const controllerHome = createTempHome();
    process.env.FORGE_MAIL_TEST_IN_MEMORY_KEYCHAIN = '1';
    setMailCredentialTestOverride('2583427929@qq.com', 'test-auth-code-16');

    const transport: MailTransport = {
      async verifyConnection() {
        return { ok: true, mailboxes: ['INBOX'] };
      },
      async listMessages() {
        return {
          mailbox: 'INBOX',
          uidValidity: 42,
          highestUid: 501,
          messages: [
            {
              uid: 501,
              flags: [],
              messageId: '<msg-501@apple.com>',
              from: 'Apple Support <AppsCN_Support@apple.com>',
              senderEmail: 'appscn_support@apple.com',
              to: ['2583427929@qq.com'],
              cc: [],
              subject: 'Developer Support',
              date: '2026-12-20T02:00:00.000Z',
            },
          ],
        };
      },
      async getMessage() {
        throw new Error('not used');
      },
      async sendMessage() {
        throw new Error('not used');
      },
    };
    setMailTransportForTesting(transport);

    await executeMailPluginAction({
      controllerHome,
      repoId: '__controller__',
      repoRoot: controllerHome,
      pluginId: 'mail',
      actionId: 'configure_account',
      args: { email: '2583427929@qq.com', auth_code: 'test-auth-code-16', verify: true },
      requestId: 'cfg-1',
      origin: { surface: 'mcp', actor: 'test', correlationId: 'cfg-1' },
    });

    await executeMailPluginAction({
      controllerHome,
      repoId: '__controller__',
      repoRoot: controllerHome,
      pluginId: 'mail',
      actionId: 'watch_configure',
      args: {
        rule_id: 'apple-support',
        name: 'Apple Support',
        account: '2583427929@qq.com',
        sender_contains: ['apple.com'],
        enabled: true,
      },
      requestId: 'watch-cfg-1',
      origin: { surface: 'mcp', actor: 'test', correlationId: 'watch-cfg-1' },
    });

    const { schedule } = createMailWatchPollSchedule(controllerHome, 'repo_test', {
      accountEmail: '2583427929@qq.com',
      everyMinutes: 10,
      scheduleName: 'QQ Mail Apple Support 10m',
    });
    expect(schedule.action.operation).toBe(MAIL_WATCH_POLL_OPERATION);
    expect(schedule.trigger.type).toBe('interval');
    expect(schedule.trigger.everyMinutes).toBe(10);

    const obs = await executeScheduledMailWatchPoll({
      controllerHome,
      repoId: 'repo_test',
      repoRoot: controllerHome,
      args: schedule.action.arguments ?? {},
      requestId: 'sched-run-1',
    });
    expect(obs.status).toBe('changed');
    expect(obs.shouldWake).toBe(true);
    expect(obs.matchedCount).toBe(1);
    expect(obs.inboxRequestIds).toHaveLength(1);

    const pending = listUserRequests(controllerHome, 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.requestId).toBe(obs.inboxRequestIds[0]);
  });
});
