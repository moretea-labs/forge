import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyMailMessage,
  isOfficialAppleSender,
  redactSensitiveMailCodes,
  resolveStableMailMessageId,
} from '../../src/runtime/plugins/mail-unified';
import { listControllerPluginDiscoveryManifests } from '../../src/runtime/plugins/store';
import {
  clearMailCredentialTestOverrides,
  setMailCredentialTestOverride,
} from '../../src/runtime/plugins/mail/credentials';
import {
  decodeMimeHeaderValue,
  parseRawEmailMessage,
  type MailTransport,
} from '../../src/runtime/plugins/mail/imap-smtp-client';
import {
  executeMailPluginAction,
  mailPluginAdapter,
  setMailTransportForTesting,
} from '../../src/runtime/plugins/mail/mail-adapter';
import type { AssistantPluginActionExecutionInput } from '../../src/runtime/plugins/types';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeActionInput(
  controllerHome: string,
  actionId: string,
  args: Record<string, unknown>,
): AssistantPluginActionExecutionInput {
  return {
    controllerHome,
    repoId: '__controller__',
    repoRoot: controllerHome,
    pluginId: 'mail',
    actionId,
    args,
    requestId: `req-${actionId}-${Date.now()}`,
    origin: 'local_cli',
  } as unknown as AssistantPluginActionExecutionInput;
}

afterEach(() => {
  setMailTransportForTesting(undefined);
  clearMailCredentialTestOverrides();
  delete process.env.FORGE_MAIL_TEST_IN_MEMORY_KEYCHAIN;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('First-party Forge Mail Plugin (IMAP/SMTP)', () => {
  test('is registered in first-party plugin registry with discovery-only manifest', () => {
    const home = makeTempDir('forge-mail-manifest-');
    const manifests = listControllerPluginDiscoveryManifests(home);
    const discovery = manifests.find((m) => m.pluginId === 'mail')!;
    expect(discovery).toBeDefined();
    expect(discovery.pluginId).toBe('mail');
    expect(discovery.health.probed).toBe(false);
    expect(discovery.actions.map((a) => a.actionId)).toEqual(
      expect.arrayContaining([
        'list_accounts',
        'configure_account',
        'list_messages',
        'get_message',
        'download_attachment',
        'send_message',
        'watch_configure',
        'watch_poll',
        'setup_guide',
      ]),
    );
    const sendAction = discovery.actions.find((a) => a.actionId === 'send_message');
    expect(sendAction?.confirmation).toBe('strong_confirmation');
  });

  test('decodes RFC 2047 UTF-8 headers and multipart MIME message with attachment', () => {
    const subjectB64 = Buffer.from('关于您的 App 备案豁免申请 Case 103045278961', 'utf8').toString('base64');
    expect(decodeMimeHeaderValue(`=?UTF-8?B?${subjectB64}?=`)).toBe(
      '关于您的 App 备案豁免申请 Case 103045278961',
    );

    const attachmentBytes = Buffer.from('%PDF-1.4\nhello-icp', 'utf8');
    const raw = Buffer.from(
      [
        'From: Apple Developer Support <AppsCN_Support@apple.com>',
        'To: 2583427929@qq.com',
        `Subject: =?UTF-8?B?${subjectB64}?=`,
        'Date: Fri, 18 Dec 2026 09:39:00 +0000',
        'Message-ID: <case-103045278961@apple.com>',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="BOUND42"',
        '',
        '--BOUND42',
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('请签署并回复附件中的承诺书。', 'utf8').toString('base64'),
        '--BOUND42',
        'Content-Type: application/pdf; name="declaration.pdf"',
        'Content-Disposition: attachment; filename="declaration.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        attachmentBytes.toString('base64'),
        '--BOUND42--',
        '',
      ].join('\r\n'),
      'utf8',
    );

    const parsed = parseRawEmailMessage(raw, { uid: 42, flags: ['\\Seen'] });
    expect(parsed.uid).toBe(42);
    expect(parsed.senderEmail).toBe('appscn_support@apple.com');
    expect(parsed.subject).toBe('关于您的 App 备案豁免申请 Case 103045278961');
    expect(parsed.textBody).toContain('请签署并回复附件中的承诺书');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe('declaration.pdf');
    expect(parsed.attachments[0]?.content?.toString('utf8')).toBe('%PDF-1.4\nhello-icp');
  });

  test('executes QQ Mail configure, list, get, download_attachment, watch_poll, send_message, and setup_guide', async () => {
    const home = makeTempDir('forge-mail-e2e-');
    process.env.FORGE_MAIL_TEST_IN_MEMORY_KEYCHAIN = '1';

    const attachmentContent = Buffer.from('signed-pdf-bytes', 'utf8');
    let sentCapture: { to: string[]; subject: string } | undefined;

    const mockTransport: MailTransport = {
      async verifyConnection(opts) {
        expect(opts.host).toBe('imap.qq.com');
        expect(opts.port).toBe(993);
        expect(opts.username).toBe('2583427929@qq.com');
        expect(opts.password).toBe('abcdefghijklmnop');
        return { ok: true, mailboxes: ['INBOX', 'Sent Messages'] };
      },
      async listMessages(_opts, query) {
        const all = [
          {
            uid: 101,
            flags: [],
            messageId: '<msg-101@apple.com>',
            from: 'Apple Support <AppsCN_Support@apple.com>',
            senderEmail: 'appscn_support@apple.com',
            to: ['2583427929@qq.com'],
            cc: [],
            subject: 'App Review Action Required - Case 103045278961',
            date: '2026-12-19T05:00:00.000Z',
          },
          {
            uid: 102,
            flags: ['\\Seen'],
            messageId: '<msg-102@news.example.com>',
            from: 'Newsletter <news@example.com>',
            senderEmail: 'news@example.com',
            to: ['2583427929@qq.com'],
            cc: [],
            subject: 'Weekly Digest',
            date: '2026-12-19T05:05:00.000Z',
          },
        ].filter((m) => (typeof query.sinceUid === 'number' ? m.uid > query.sinceUid : true));
        return { mailbox: query.mailbox ?? 'INBOX', uidValidity: 1, highestUid: 102, messages: all };
      },
      async getMessage(_opts, _mailbox, uid) {
        return {
          uid,
          flags: [],
          messageId: '<msg-101@apple.com>',
          from: 'Apple Support <AppsCN_Support@apple.com>',
          senderEmail: 'appscn_support@apple.com',
          to: ['2583427929@qq.com'],
          cc: [],
          subject: 'App Review Action Required - Case 103045278961',
          date: '2026-12-19T05:00:00.000Z',
          textBody: 'Please reply with signed declaration.',
          htmlBody: '',
          snippet: 'Please reply with signed declaration.',
          attachments: [
            {
              index: 0,
              filename: 'declaration.pdf',
              contentType: 'application/pdf',
              sizeBytes: attachmentContent.length,
              content: attachmentContent,
            },
          ],
        };
      },
      async sendMessage(opts, msg) {
        expect(opts.host).toBe('smtp.qq.com');
        expect(opts.port).toBe(465);
        sentCapture = { to: msg.to, subject: msg.subject };
        return { messageId: '<sent-1@qq.com>', acceptedAt: '2026-12-19T05:10:00.000Z' };
      },
    };
    setMailTransportForTesting(mockTransport);
    setMailCredentialTestOverride('2583427929@qq.com', 'placeholder');

    const configured = await executeMailPluginAction(
      makeActionInput(home, 'configure_account', {
        email: '2583427929@qq.com',
        auth_code: 'abcdefghijklmnop',
        verify: true,
      }),
    );
    expect(configured.configured).toBe(true);
    expect((configured.account as Record<string, unknown>).provider).toBe('qq_imap_smtp');
    expect((configured.account as Record<string, unknown>).credentialConfigured).toBe(true);
    expect(JSON.stringify(configured)).not.toContain('abcdefghijklmnop');

    const listed = await executeMailPluginAction(makeActionInput(home, 'list_messages', { limit: 10 }));
    expect(listed.count).toBe(2);

    const full = await executeMailPluginAction(makeActionInput(home, 'get_message', { uid: 101 }));
    expect(((full.message as Record<string, unknown>).attachments as unknown[]).length).toBe(1);

    const outPath = join(home, 'downloaded-declaration.pdf');
    const downloaded = await executeMailPluginAction(
      makeActionInput(home, 'download_attachment', { uid: 101, filename: 'declaration.pdf', output_path: outPath }),
    );
    expect(downloaded.saved).toBe(true);
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath, 'utf8')).toBe('signed-pdf-bytes');

    await executeMailPluginAction(
      makeActionInput(home, 'watch_configure', {
        rule_id: 'apple-support',
        name: 'Apple Support & ICP',
        sender_contains: ['appscn_support@apple.com', 'applesupport@email.apple.com'],
      }),
    );

    const poll1 = await executeMailPluginAction(makeActionInput(home, 'watch_poll', {}));
    expect(poll1.matchedCount).toBe(1);
    expect(poll1.highestUid).toBe(102);
    expect((poll1.ingested as Record<string, unknown>).acceptedCount).toBe(1);

    const poll2 = await executeMailPluginAction(makeActionInput(home, 'watch_poll', {}));
    expect(poll2.previousUid).toBe(102);
    expect(poll2.matchedCount).toBe(0);

    const sent = await executeMailPluginAction(
      makeActionInput(home, 'send_message', {
        to: ['AppsCN_Support@apple.com'],
        subject: 'Re: Case 103045278961',
        text: 'Attached signed declaration.',
      }),
    );
    expect(sent.status).toBe('sent');
    expect(sentCapture?.to).toEqual(['AppsCN_Support@apple.com']);

    const guide = await executeMailPluginAction(
      makeActionInput(home, 'setup_guide', { email: '2583427929@qq.com' }),
    );
    expect(guide.provider).toBe('qq_imap_smtp');
    expect(Array.isArray(guide.automationSteps)).toBe(true);
  });

  test('rejects spoofed Apple sender domains and redacts transient OTP verification codes', () => {
    expect(isOfficialAppleSender('no_reply@email.apple.com')).toBe(true);
    expect(isOfficialAppleSender('AppsCN_Support@apple.com')).toBe(true);
    expect(isOfficialAppleSender('appstoreconnect@evil.example')).toBe(false);
    expect(isOfficialAppleSender('fake-itunesconnect@phish.io')).toBe(false);

    const spoofed = classifyMailMessage({
      senderEmail: 'appstoreconnect@evil.example',
      subject: 'Your submission has been approved',
    });
    expect(spoofed.matchedSignals).not.toContain('apple_sender');
    expect(spoofed.category).toBe('general');

    const otpEn = redactSensitiveMailCodes('Your verification code is 482913 for sign-in');
    expect(otpEn.redacted).toBe(false);
    const otpColon = redactSensitiveMailCodes('Your verification code: 482913');
    expect(otpColon.redacted).toBe(true);
    expect(otpColon.text).toBe('Your verification code: [REDACTED_CODE]');
    const otpZh = redactSensitiveMailCodes('您的验证码：739104，5分钟内有效');
    expect(otpZh.redacted).toBe(true);
    expect(otpZh.text).toBe('您的验证码：[REDACTED_CODE]，5分钟内有效');

    expect(resolveStableMailMessageId({ messageId: '<ABC@email.apple.com>', uid: 10, uidValidity: 99 })).toBe(
      'rfc:abc@email.apple.com',
    );
    expect(resolveStableMailMessageId({ uid: 10, uidValidity: 99 })).toBe('uid:99:10');
  });

  test('resets cursor on IMAP UIDVALIDITY change, deduplicates by RFC Message-ID, updates lastPolledAt on empty polls, and redacts OTPs', async () => {
    const home = makeTempDir('forge-mail-uidvalidity-');
    process.env.FORGE_MAIL_TEST_IN_MEMORY_KEYCHAIN = '1';

    let currentUidValidity = 100;
    let currentMessages = [
      {
        uid: 10,
        flags: [],
        messageId: '<case-103045278961@apple.com>',
        from: 'Apple Support <AppsCN_Support@apple.com>',
        senderEmail: 'appscn_support@apple.com',
        to: ['2583427929@qq.com'],
        cc: [],
        subject: 'App Review Action Required - Case 103045278961',
        date: '2027-01-01T01:00:00.000Z',
      },
      {
        uid: 11,
        flags: [],
        messageId: '<otp-11@apple.com>',
        from: 'Apple <noreply@email.apple.com>',
        senderEmail: 'noreply@email.apple.com',
        to: ['2583427929@qq.com'],
        cc: [],
        subject: 'Your verification code: 654321',
        date: '2027-01-01T01:01:00.000Z',
      },
    ];

    setMailTransportForTesting({
      async verifyConnection() {
        return { ok: true, mailboxes: ['INBOX'] };
      },
      async listMessages(_opts, query) {
        const filtered = currentMessages.filter((m) => (typeof query.sinceUid === 'number' ? m.uid > query.sinceUid : true));
        return {
          mailbox: query.mailbox ?? 'INBOX',
          uidValidity: currentUidValidity,
          highestUid: Math.max(0, ...currentMessages.map((m) => m.uid)),
          messages: filtered,
        };
      },
      async getMessage() {
        throw new Error('unused');
      },
      async sendMessage() {
        throw new Error('unused');
      },
    });
    setMailCredentialTestOverride('2583427929@qq.com', 'placeholder');

    await executeMailPluginAction(
      makeActionInput(home, 'configure_account', {
        email: '2583427929@qq.com',
        auth_code: 'abcdefghijklmnop',
        verify: false,
      }),
    );

    const poll1 = await executeMailPluginAction(makeActionInput(home, 'watch_poll', {}));
    expect(poll1.matchedCount).toBe(2);
    expect((poll1.ingested as Record<string, unknown>).acceptedCount).toBe(2);
    const msgs1 = poll1.matchedMessages as Array<Record<string, unknown>>;
    expect(msgs1[0]?.stableMessageId).toBe('rfc:case-103045278961@apple.com');
    expect(typeof msgs1[0]?.correlationId).toBe('string');
    expect(msgs1[1]?.ephemeralCodeRedacted).toBe(true);
    expect(String(msgs1[1]?.subject)).toContain('[REDACTED_CODE]');
    expect(String(msgs1[1]?.subject)).not.toContain('654321');

    const acctsAfter1 = await executeMailPluginAction(makeActionInput(home, 'list_accounts', {}));
    const polledAt1 = ((acctsAfter1.watchCursors as Record<string, { lastPolledAt: string }>)['2583427929@qq.com:INBOX'])!.lastPolledAt;

    // Empty poll must still advance lastPolledAt
    await new Promise((r) => setTimeout(r, 10));
    const poll2 = await executeMailPluginAction(makeActionInput(home, 'watch_poll', {}));
    expect(poll2.matchedCount).toBe(0);
    const acctsAfter2 = await executeMailPluginAction(makeActionInput(home, 'list_accounts', {}));
    const polledAt2 = ((acctsAfter2.watchCursors as Record<string, { lastPolledAt: string }>)['2583427929@qq.com:INBOX'])!.lastPolledAt;
    expect(polledAt2 >= polledAt1).toBe(true);
    expect(polledAt2).not.toBe(polledAt1);

    // Simulate IMAP UIDVALIDITY reset with reassigned UIDs (same RFC Message-ID!)
    currentUidValidity = 200;
    currentMessages = [
      {
        ...currentMessages[0]!,
        uid: 1,
      },
    ];
    const poll3 = await executeMailPluginAction(makeActionInput(home, 'watch_poll', {}));
    expect(poll3.uidValidityReset).toBe(true);
    expect(poll3.matchedCount).toBe(1);
    expect((poll3.ingested as Record<string, unknown>).acceptedCount).toBe(0);
    expect((poll3.ingested as Record<string, unknown>).deduplicatedCount).toBe(1);
    const acctsAfter3 = await executeMailPluginAction(makeActionInput(home, 'list_accounts', {}));
    const cursor3 = (acctsAfter3.watchCursors as Record<string, { lastUid: number; uidValidity: number }>)['2583427929@qq.com:INBOX']!;
    expect(cursor3.uidValidity).toBe(200);
    expect(cursor3.lastUid).toBe(1);
  });
});
