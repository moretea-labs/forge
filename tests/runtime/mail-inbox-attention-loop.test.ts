import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  claimUserRequest,
  isUserRequestClaimActive,
  listUserRequests,
  recordUserRequest,
  resolveUserRequest,
} from '../../packages/kernel/identity/api/index';
import {
  attachSessionPendingInboxNotice,
  resetSessionInboxNoticeState,
} from '../../adapters/mcp/runtime-gateway/session-inbox-notice';
import type { MultiRepositoryMcpToolContext } from '../../adapters/mcp/multi-repository';
import { classifyMailMessage } from '../../src/runtime/plugins/mail-unified';
import {
  clearMailCredentialTestOverrides,
  setMailCredentialTestOverride,
} from '../../src/runtime/plugins/mail/credentials';
import {
  executeMailPluginAction,
  setMailTransportForTesting,
} from '../../src/runtime/plugins/mail/mail-adapter';
import type { AssistantPluginActionExecutionInput } from '../../src/runtime/plugins/types';
import type { MailTransport } from '../../src/runtime/plugins/mail/imap-smtp-client';

const tempDirs: string[] = [];

function createTempControllerHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-mail-inbox-loop-'));
  tempDirs.push(dir);
  return dir;
}

function makeActionInput(
  controllerHome: string,
  actionId: string,
  args: Record<string, unknown>,
  requestId: string,
): AssistantPluginActionExecutionInput {
  return {
    controllerHome,
    repoId: '__controller__',
    repoRoot: controllerHome,
    pluginId: 'mail',
    actionId,
    args,
    requestId,
    origin: { surface: 'mcp', actor: 'test', correlationId: requestId },
  };
}

afterEach(() => {
  setMailTransportForTesting(undefined);
  clearMailCredentialTestOverrides();
  resetSessionInboxNoticeState();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('mail classification for real Apple / Chinese developer emails', () => {
  it('classifies AppsCN_Support, chinadev, and Chinese file-upload AppleSupport emails as high-priority asc_developer_support', () => {
    const cnSupport = classifyMailMessage({
      senderEmail: 'AppsCN_Support@apple.com',
      subject: 'Developer Support',
    });
    expect(cnSupport.category).toBe('asc_developer_support');
    expect(cnSupport.priority).toBe('high');
    expect(cnSupport.requiresHumanAttention).toBe(true);

    const chinaDev = classifyMailMessage({
      senderEmail: 'chinadev@apple.com',
      subject: 'Developer Support',
    });
    expect(chinaDev.category).toBe('asc_developer_support');
    expect(chinaDev.priority).toBe('high');
    expect(chinaDev.requiresHumanAttention).toBe(true);

    const fileUploadGuide = classifyMailMessage({
      senderEmail: 'AppleSupport@email.apple.com',
      subject: '以下介绍了向我们发送文件的方法。',
    });
    expect(fileUploadGuide.category).toBe('asc_developer_support');
    expect(fileUploadGuide.priority).toBe('high');
    expect(fileUploadGuide.requiresHumanAttention).toBe(true);
  });

  it('classifies submission-complete Apple notices as normal asc_review_approved and Chinese rejections as high asc_review_rejected', () => {
    const approved = classifyMailMessage({
      senderEmail: 'no_reply@email.apple.com',
      subject: 'Review of your 小小纪念日 · 倒数日提醒 (iOS) submission is complete.',
    });
    expect(approved.category).toBe('asc_review_approved');
    expect(approved.priority).toBe('normal');
    expect(approved.requiresHumanAttention).toBe(false);

    const rejected = classifyMailMessage({
      senderEmail: 'no_reply@email.apple.com',
      subject: '应用审核未通过：需要补充材料',
    });
    expect(rejected.category).toBe('asc_review_rejected');
    expect(rejected.priority).toBe('high');
    expect(rejected.requiresHumanAttention).toBe(true);
  });
});

describe('watch_poll -> rh_inbox UserRequest bridge and MCP session notice with claim lease', () => {
  it('projects high-priority watch_poll hits into rh_inbox UserRequests without duplicating on retry', async () => {
    const controllerHome = createTempControllerHome();
    process.env.FORGE_MAIL_TEST_IN_MEMORY_KEYCHAIN = '1';
    setMailCredentialTestOverride('2583427929@qq.com', 'test-auth-code-16');
    const transport: MailTransport = {
      async verifyConnection() {
        return { ok: true, mailboxes: ['INBOX'] };
      },
      async listMessages() {
        return {
          mailbox: 'INBOX',
          uidValidity: 1001,
          highestUid: 302,
          messages: [
            {
              uid: 301,
              flags: ['\\Seen'],
              messageId: '<msg-301@apple.com>',
              from: 'Apple Support <AppsCN_Support@apple.com>',
              senderEmail: 'appscn_support@apple.com',
              to: ['2583427929@qq.com'],
              cc: [],
              subject: 'Developer Support',
              date: '2026-12-19T07:00:00.000Z',
            },
            {
              uid: 302,
              flags: ['\\Seen'],
              messageId: '<msg-302@email.apple.com>',
              from: 'App Store Connect <no_reply@email.apple.com>',
              senderEmail: 'no_reply@email.apple.com',
              to: ['2583427929@qq.com'],
              cc: [],
              subject: 'Review of your App submission is complete.',
              date: '2026-12-19T07:05:00.000Z',
            },
          ],
        };
      },
      async getMessage() {
        throw new Error('not needed');
      },
      async sendMessage() {
        throw new Error('not needed');
      },
    };

    setMailTransportForTesting(transport);

    await executeMailPluginAction(
      makeActionInput(
        controllerHome,
        'configure_account',
        {
          email: '2583427929@qq.com',
          auth_code: 'test-auth-code-16',
          verify: true,
        },
        'req-cfg-1',
      ),
    );

    await executeMailPluginAction(
      makeActionInput(
        controllerHome,
        'watch_configure',
        {
          rule_id: 'apple-support',
          name: 'Apple Support',
          account: '2583427929@qq.com',
          sender_contains: ['apple.com'],
          enabled: true,
        },
        'req-watch-cfg-1',
      ),
    );

    const poll = (await executeMailPluginAction(
      makeActionInput(controllerHome, 'watch_poll', { account: '2583427929@qq.com' }, 'req-poll-1'),
    )) as Record<string, unknown>;

    const inboxRequestIds = poll.inboxRequestIds as string[];
    expect(Array.isArray(inboxRequestIds)).toBe(true);
    expect(inboxRequestIds).toHaveLength(1);

    const pending = listUserRequests(controllerHome, 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.requestId).toBe(inboxRequestIds[0]);
    expect(pending[0]!.rootCauseKey).toBe('mail:watch:2583427929@qq.com:INBOX:301');
    expect(pending[0]!.title).toBe('[Mail] Developer Support');
  });

  it('notifies each MCP session at most once for unclaimed high-priority requests and suppresses after claim or resolve', () => {
    const controllerHome = createTempControllerHome();
    const request = recordUserRequest(controllerHome, {
      kind: 'user_decision_request',
      rootCauseKey: 'mail:watch:2583427929@qq.com:INBOX:401',
      title: '[Mail] Developer Support',
      summary: 'appscn_support@apple.com — Developer Support',
      actionRequired: 'product_decision',
      presentation: { severity: 'needs_review' },
    });

    const makeCtx = (sessionId: string): MultiRepositoryMcpToolContext =>
      ({
        controllerHome,
        sessionId,
      }) as unknown as MultiRepositoryMcpToolContext;

    const baseResult = () => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ status: 'ok' }) }],
      structuredContent: { status: 'ok' },
    });

    // Session A first call gets notice.
    const a1 = attachSessionPendingInboxNotice(makeCtx('sess-a'), 'rh_status', baseResult());
    const a1Notice = (a1.structuredContent as Record<string, unknown>).pendingInboxNotice as Record<string, unknown>;
    expect(a1Notice).toBeDefined();
    expect(a1Notice.nonBlocking).toBe(true);
    expect(a1Notice.unclaimedCount).toBe(1);

    // Session A second call does not repeat the same notice.
    const a2 = attachSessionPendingInboxNotice(makeCtx('sess-a'), 'rh_status', baseResult());
    expect((a2.structuredContent as Record<string, unknown>).pendingInboxNotice).toBeUndefined();

    // Session B still sees it while unclaimed.
    const b1 = attachSessionPendingInboxNotice(makeCtx('sess-b'), 'rh_context', baseResult());
    expect((b1.structuredContent as Record<string, unknown>).pendingInboxNotice).toBeDefined();

    // Claiming by Session A locks it and suppresses notice for Session C.
    const claimed = claimUserRequest(controllerHome, {
      requestId: request.requestId,
      claimedBy: 'sess-a',
      ttlMs: 60_000,
    });
    expect(isUserRequestClaimActive(claimed)).toBe(true);

    expect(() =>
      claimUserRequest(controllerHome, {
        requestId: request.requestId,
        claimedBy: 'sess-b',
      }),
    ).toThrow('USER_REQUEST_ALREADY_CLAIMED');

    const c1 = attachSessionPendingInboxNotice(makeCtx('sess-c'), 'rh_status', baseResult());
    expect((c1.structuredContent as Record<string, unknown>).pendingInboxNotice).toBeUndefined();

    // Resolving clears pending state permanently.
    resolveUserRequest(controllerHome, {
      requestId: request.requestId,
      decision: 'handled',
      resolvedBy: 'sess-a',
    });
    expect(listUserRequests(controllerHome, 'pending')).toHaveLength(0);
  });
});
