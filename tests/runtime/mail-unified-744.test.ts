import { workflowGraphEventSignalFromEnvelope } from '../../src/runtime/workflows/event-wake';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrollBrokeredCredentialConnection } from '../../src/runtime/safe-tooling/brokered-connection-authorization';
import {
  appleSupportCaseKey,
  unifiedMailWatchEventAdapter,
  classifyMailMessage,
  executeAuthorizedMailSend,
  ingestUnifiedMailWatchBatch,
  QQ_MAIL_IMAP_SMTP_PRESET,
  selectMailAccount,
} from '../../src/runtime/plugins/mail-unified';

describe('#744 P1-11: Unified mail capability (QQ IMAP/SMTP + AgentMail/Gmail/Resend)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'forge-744-mail-'));
    dirs.push(dir);
    return dir;
  }

  test('selects accounts by operation capability & scope, failing closed on ambiguity without exposing secrets', () => {
    const controllerHome = home();

    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:mail:qq-main',
      endpoint: QQ_MAIL_IMAP_SMTP_PRESET.endpoint,
      protocol: QQ_MAIL_IMAP_SMTP_PRESET.protocol,
      provider: 'api',
      account: 'dev@qq.com',
      executionNodeId: 'mac-node-1',
      allowedBusinessScopes: ['read', 'draft', 'publish'],
      confirmAuthorization: true,
    });
    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:mail:resend-ops',
      endpoint: 'https://api.resend.com',
      protocol: 'api_key',
      provider: 'api',
      account: 'ops@moretea-lab.tech',
      executionNodeId: 'mac-node-1',
      allowedBusinessScopes: ['draft', 'publish'],
      confirmAuthorization: true,
    });

    // Only QQ IMAP/SMTP supports read/watch (Resend is send/draft only), so read resolves unambiguously.
    const readAcct = selectMailAccount(controllerHome, {
      operation: 'read',
      executionNodeId: 'mac-node-1',
    });
    expect(readAcct.provider).toBe('qq_imap_smtp');
    expect(readAcct.connection.account).toBe('dev@qq.com');

    // Both QQ and Resend support send -> fails closed as ambiguous until caller specifies provider/account.
    expect(() =>
      selectMailAccount(controllerHome, {
        operation: 'send',
        executionNodeId: 'mac-node-1',
      }),
    ).toThrow('MAIL_ACCOUNT_AMBIGUOUS');

    const resendSend = selectMailAccount(controllerHome, {
      operation: 'send',
      preferredProvider: 'resend',
      executionNodeId: 'mac-node-1',
    });
    expect(resendSend.provider).toBe('resend');
    expect(resendSend.connection.credentialRef).toBe('cred:mail:resend-ops');
  });

  test('classifies App Store Connect review, TestFlight, commerce, security, and CI emails deterministically', () => {
    const rejected = classifyMailMessage({
      senderEmail: 'no_reply@email.apple.com',
      subject: 'Your app submission for Avela was rejected (Guideline 2.1)',
    });
    expect(rejected.category).toBe('asc_review_rejected');
    expect(rejected.priority).toBe('high');
    expect(rejected.requiresHumanAttention).toBe(true);

    const approved = classifyMailMessage({
      senderEmail: 'no_reply@email.apple.com',
      subject: 'App Store Connect: Leafspan 1.2.0 is Ready for Distribution',
    });
    expect(approved.category).toBe('asc_review_approved');
    expect(approved.requiresHumanAttention).toBe(false);

    const testflight = classifyMailMessage({
      senderEmail: 'no_reply@email.apple.com',
      subject: 'TestFlight: Build 42 has completed processing for External Testing',
    });
    expect(testflight.category).toBe('asc_testflight');

    const security = classifyMailMessage({
      senderEmail: 'security@github.com',
      subject: 'Your GitHub verification code for two-factor authentication',
    });
    expect(security.category).toBe('security_auth');
    expect(security.requiresHumanAttention).toBe(true);

    const general = classifyMailMessage({
      senderEmail: 'newsletter@example.com',
      subject: 'Weekly digest',
    });
    expect(general.category).toBe('general');
    expect(general.priority).toBe('low');
  });

  test('enforces explicit human approval before sending mail through #288 Credential Broker', async () => {
    const controllerHome = home();
    const smtpSecret = 'qq_auth_code_secret_xyz123';

    enrollBrokeredCredentialConnection({
      controllerHome,
      credentialRef: 'cred:mail:qq-send',
      endpoint: QQ_MAIL_IMAP_SMTP_PRESET.endpoint,
      protocol: QQ_MAIL_IMAP_SMTP_PRESET.protocol,
      provider: 'api',
      account: 'dev@qq.com',
      executionNodeId: 'mac-node-1',
      allowedBusinessScopes: ['read', 'draft', 'publish'],
      confirmAuthorization: true,
    });

    await expect(
      executeAuthorizedMailSend({
        controllerHome,
        credentialRef: 'cred:mail:qq-send',
        endpoint: QQ_MAIL_IMAP_SMTP_PRESET.endpoint,
        executionNodeId: 'mac-node-1',
        account: 'dev@qq.com',
        humanApprovalConfirmed: false,
        resolveSecret: () => smtpSecret,
        send: () => ({ messageId: 'sent-1' }),
      }),
    ).rejects.toThrow('CREDENTIAL_HUMAN_APPROVAL_REQUIRED');

    const sent = await executeAuthorizedMailSend({
      controllerHome,
      credentialRef: 'cred:mail:qq-send',
      endpoint: QQ_MAIL_IMAP_SMTP_PRESET.endpoint,
      executionNodeId: 'mac-node-1',
      account: 'dev@qq.com',
      humanApprovalConfirmed: true,
      resolveSecret: () => smtpSecret,
      send: (secret) => ({ messageId: 'sent-1', authenticated: secret.length > 0 }),
    });
    expect(sent.result.messageId).toBe('sent-1');
    expect(sent.receipt.businessScope).toBe('publish');
    expect(sent.receipt.credentialMaterialReturned).toBe(false);
    expect(JSON.stringify(sent)).not.toContain(smtpSecret);
  });

  test('ingests QQ/IMAP watch batches via #718 event ingress with ASC filtering, dedupe, and zero idle wakeup', () => {
    const controllerHome = home();
    const messages = [
      {
        provider: 'qq_imap_smtp' as const,
        account: 'dev@qq.com',
        providerMessageId: 'imap-uid-501',
        senderEmail: 'no_reply@email.apple.com',
        subject: 'Your app Avela is Ready for Distribution',
        occurredAt: '2026-12-09T05:00:00.000Z',
      },
      {
        provider: 'qq_imap_smtp' as const,
        account: 'dev@qq.com',
        providerMessageId: 'imap-uid-502',
        senderEmail: 'promo@shop.example.com',
        subject: 'Weekend sale',
        occurredAt: '2026-12-09T05:00:05.000Z',
      },
    ];

    // Filter to ASC review updates only -> promo mail is filtered out; ASC mail is ingested.
    const first = ingestUnifiedMailWatchBatch({
      controllerHome,
      messages,
      receivedAt: '2026-12-09T05:00:10.000Z',
      scopeKey: 'qq:dev@qq.com',
      cursor: 'uid:502',
      filterEventTypes: ['mail.asc.review_update'],
    });
    expect(first.ingested.length).toBe(1);
    expect(first.ingested[0]?.value.eventType).toBe('mail.asc.review_update');
    expect(first.filteredCount).toBe(1);
    expect(first.requiresModelWakeup).toBe(true);
    expect(first.checkpoint.value.cursor).toBe('uid:502');

    // Replaying the same batch deduplicates and does not wake any model.
    const replay = ingestUnifiedMailWatchBatch({
      controllerHome,
      messages,
      receivedAt: '2026-12-09T05:01:00.000Z',
      scopeKey: 'qq:dev@qq.com',
      cursor: 'uid:502',
      filterEventTypes: ['mail.asc.review_update'],
    });
    expect(replay.ingested.length).toBe(0);
    expect(replay.duplicates.length).toBe(1);
    expect(replay.skippedUnchanged).toBe(true);
    expect(replay.requiresModelWakeup).toBe(false);
  });
});

test('verified Apple Support mail maps to an account-specific workflow signal without trusting From', () => {
  const receivedAt = '2026-12-17T01:00:00.000Z';
  const message = {
    provider: 'qq_imap_smtp' as const, account: 'dev@qq.com', providerMessageId: '501',
    senderEmail: 'support@apple.com', subject: 'Re: Case ID: 123456789', occurredAt: receivedAt,
  };
  const events = unifiedMailWatchEventAdapter.normalize({ messages: [
    message,
    { ...message, verifiedAppleOrigin: true },
    { ...message, verifiedAppleOrigin: true, snippet: '案例编号：987654321' },
  ] }, { receivedAt });
  expect(events[0]!.correlationId).toBeUndefined();
  expect(events[2]!.correlationId).toBeUndefined();
  const signal = workflowGraphEventSignalFromEnvelope(events[1]!);
  expect(signal.correlationKey).toBe(appleSupportCaseKey(message.provider, message.account, '123456789'));
  expect(signal.correlationKey).not.toBe(appleSupportCaseKey(message.provider, 'other@qq.com', '123456789'));
});
