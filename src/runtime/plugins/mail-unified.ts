import { createHash } from 'node:crypto';
import { createEventEnvelope, type EventEnvelopeV1, type EventSourceAdapter } from '../../../packages/kernel/events';
import {
  executeWithBrokeredCredential,
  listBrokeredCredentialConnections,
  type BrokeredCredentialConnectionMetadata,
  type BrokeredCredentialExecutionResult,
  type CredentialBusinessScope,
} from '../safe-tooling/brokered-connection-authorization';
import {
  ingestPluginEventObservation,
  type IngestPluginEventObservationResult,
} from './plugin-event-contract';

export type UnifiedMailProvider = 'qq_imap_smtp' | 'imap_smtp' | 'agentmail' | 'gmail' | 'resend';
export type UnifiedMailOperation = 'read' | 'draft' | 'send' | 'watch';
export type UnifiedMailCategory =
  | 'asc_review_approved'
  | 'asc_review_rejected'
  | 'asc_review_in_progress'
  | 'asc_developer_support'
  | 'asc_testflight'
  | 'asc_commerce_finance'
  | 'security_auth'
  | 'ci_build'
  | 'general';

export interface UnifiedMailClassification {
  category: UnifiedMailCategory;
  priority: 'high' | 'normal' | 'low';
  requiresHumanAttention: boolean;
  matchedSignals: string[];
}

export interface UnifiedMailMessageSummary {
  provider: UnifiedMailProvider;
  account: string;
  providerMessageId: string;
  senderEmail: string;
  subject: string;
  snippet?: string;
  /** Set by the connector only after origin verification, never from the From header alone. */
  verifiedAppleOrigin?: boolean;
  occurredAt: string;
}

export interface SelectMailAccountInput {
  operation: UnifiedMailOperation;
  preferredProvider?: UnifiedMailProvider;
  preferredAccount?: string;
  executionNodeId?: string;
}

export interface SelectMailAccountResult {
  provider: UnifiedMailProvider;
  connection: BrokeredCredentialConnectionMetadata;
}

export const QQ_MAIL_IMAP_SMTP_PRESET = Object.freeze({
  provider: 'qq_imap_smtp' as const,
  protocol: 'imap_smtp' as const,
  endpoint: 'https://mail.qq.com',
  imapHost: 'imap.qq.com',
  imapPort: 993,
  smtpHost: 'smtp.qq.com',
  smtpPort: 465,
});

const OPERATION_REQUIRED_SCOPE: Record<UnifiedMailOperation, CredentialBusinessScope> = {
  read: 'read',
  watch: 'read',
  draft: 'draft',
  send: 'publish',
};

const PROVIDER_CAPABILITIES: Record<UnifiedMailProvider, ReadonlySet<UnifiedMailOperation>> = {
  qq_imap_smtp: new Set(['read', 'draft', 'send', 'watch']),
  imap_smtp: new Set(['read', 'draft', 'send', 'watch']),
  agentmail: new Set(['read', 'draft', 'send', 'watch']),
  gmail: new Set(['read', 'draft', 'send', 'watch']),
  resend: new Set(['draft', 'send']),
};

export function inferUnifiedMailProvider(connection: BrokeredCredentialConnectionMetadata): UnifiedMailProvider | undefined {
  const origin = connection.origin.toLowerCase();
  const ref = connection.credentialRef.toLowerCase();
  if (origin.includes('mail.qq.com') || origin.includes('qq.com') || ref.includes('qq')) {
    return 'qq_imap_smtp';
  }
  if (connection.protocol === 'imap_smtp') {
    return 'imap_smtp';
  }
  if (origin.includes('agentmail') || ref.includes('agentmail')) {
    return 'agentmail';
  }
  if (origin.includes('gmail') || origin.includes('googleapis.com') || ref.includes('gmail')) {
    return 'gmail';
  }
  if (origin.includes('resend.com') || ref.includes('resend')) {
    return 'resend';
  }
  return undefined;
}

/**
 * Selects one active brokered mail account from #288 Credential Broker metadata
 * without ever exposing secrets. Fails closed on missing or ambiguous accounts.
 */
export function selectMailAccount(
  controllerHome: string,
  input: SelectMailAccountInput,
): SelectMailAccountResult {
  const requiredScope = OPERATION_REQUIRED_SCOPE[input.operation];
  const activeConnections = listBrokeredCredentialConnections(controllerHome, {
    includeInactive: false,
    ...(input.executionNodeId ? { executionNodeId: input.executionNodeId } : {}),
    ...(input.preferredAccount ? { account: input.preferredAccount } : {}),
  });

  const candidates: SelectMailAccountResult[] = [];
  for (const connection of activeConnections) {
    const provider = inferUnifiedMailProvider(connection);
    if (!provider) continue;
    if (input.preferredProvider && provider !== input.preferredProvider) continue;
    if (!PROVIDER_CAPABILITIES[provider].has(input.operation)) continue;
    if (!connection.allowedBusinessScopes.includes(requiredScope)) continue;
    candidates.push({ provider, connection });
  }

  if (candidates.length === 0) {
    throw new Error(
      `MAIL_ACCOUNT_NOT_FOUND: no active brokered mail account satisfies operation=${input.operation}` +
        (input.preferredProvider ? ` provider=${input.preferredProvider}` : '') +
        (input.preferredAccount ? ` account=${input.preferredAccount}` : ''),
    );
  }
  if (candidates.length > 1) {
    const accounts = candidates.map((c) => `${c.provider}:${c.connection.account ?? c.connection.credentialRef}`).join(', ');
    throw new Error(`MAIL_ACCOUNT_AMBIGUOUS: multiple mail accounts match (${accounts}); specify preferredProvider or preferredAccount`);
  }
  return candidates[0]!;
}

/**
 * Deterministic, zero-model-call mail classifier prioritizing App Store Connect (ASC)
 * review/TestFlight/commerce notifications, security alerts, and CI notifications.
 */

const OFFICIAL_APPLE_DOMAIN_PATTERN = /@(?:[a-z0-9-]+\.)*apple\.com$/i;

/**
 * Verifies official Apple sender domains using strict domain boundaries so
 * attacker-controlled domains containing "appstoreconnect" or "itunesconnect"
 * can never spoof ASC or Apple Support mail classifications.
 */
export function isOfficialAppleSender(senderEmail: string): boolean {
  const normalized = senderEmail.trim().toLowerCase();
  if (!normalized || normalized.includes(" ")) return false;
  return OFFICIAL_APPLE_DOMAIN_PATTERN.test(normalized);
}

/**
 * Redacts transient 4-8 digit verification/OTP codes before persisting mail
 * metadata in durable inbox requests or event digests.
 */
export function redactSensitiveMailCodes(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  const next = text.replace(
    /((?:verification\s+code|one-time\s+(?:code|passcode|password)|passcode|otp|验证码|动态码|校验码)\s*[:：#\s-]*)(\d{4,8})(?!\d)/gi,
    (_match, prefix: string) => {
      redacted = true;
      return `${prefix}[REDACTED_CODE]`;
    },
  );
  return { text: next, redacted };
}

/**
 * Computes a stable, UIDVALIDITY-safe message identity for deduplication.
 * Prefers RFC 5322 Message-ID when available; otherwise binds UID to UIDVALIDITY.
 */
export function resolveStableMailMessageId(input: {
  messageId?: string;
  uid: number;
  uidValidity?: number;
}): string {
  const rawMessageId = input.messageId?.trim().toLowerCase();
  if (rawMessageId) {
    const cleaned = rawMessageId.replace(/^<+|>+$/g, "").trim();
    if (cleaned) return `rfc:${cleaned}`;
  }
  return typeof input.uidValidity === "number" && Number.isFinite(input.uidValidity)
    ? `uid:${Math.trunc(input.uidValidity)}:${input.uid}`
    : `uid:${input.uid}`;
}

export function classifyMailMessage(input: {
  senderEmail: string;
  subject: string;
  snippet?: string;
}): UnifiedMailClassification {
  const sender = input.senderEmail.trim().toLowerCase();
  const text = `${input.subject} ${input.snippet ?? ''}`.toLowerCase();
  const signals: string[] = [];

  const isAppleSender = isOfficialAppleSender(sender);
  if (isAppleSender) signals.push('apple_sender');

  const isAscContext =
    isAppleSender ||
    /\b(app store connect|app review|testflight|itunes connect)\b/.test(text) ||
    /(开发者支持|应用审核|icp|备案)/.test(text);

  if (isAscContext) {
    if (
      /\b(rejected|issue found|action required|guideline|metadata rejected|binary rejected)\b/.test(text) ||
      /(被拒|审核未通过|未通过审核|需要操作|补充材料|违规|下架|退回)/.test(text)
    ) {
      signals.push('asc_rejection_keyword');
      return {
        category: 'asc_review_rejected',
        priority: 'high',
        requiresHumanAttention: true,
        matchedSignals: signals,
      };
    }
    if (
      /\b(ready for distribution|ready for sale|approved|pending developer release)\b/.test(text) ||
      /review of your .+ submission is complete/.test(text) ||
      /(审核已完成|已通过审核|可供销售|可供分发)/.test(text)
    ) {
      signals.push('asc_approved_keyword');
      return {
        category: 'asc_review_approved',
        priority: 'normal',
        requiresHumanAttention: false,
        matchedSignals: signals,
      };
    }
    if (/\b(testflight|beta app review|external testing|build processing)\b/.test(text)) {
      signals.push('asc_testflight_keyword');
      return {
        category: 'asc_testflight',
        priority: 'normal',
        requiresHumanAttention: false,
        matchedSignals: signals,
      };
    }
    if (/\b(in review|waiting for review|status.*changed)\b/.test(text)) {
      signals.push('asc_review_progress_keyword');
      return {
        category: 'asc_review_in_progress',
        priority: 'normal',
        requiresHumanAttention: false,
        matchedSignals: signals,
      };
    }
    if (/\b(payment|invoice|tax|agreement|paid applications|banking|settlement)\b/.test(text)) {
      signals.push('asc_commerce_keyword');
      return {
        category: 'asc_commerce_finance',
        priority: 'high',
        requiresHumanAttention: true,
        matchedSignals: signals,
      };
    }
    if (
      sender === 'appscn_support@apple.com' ||
      sender === 'chinadev@apple.com' ||
      sender === 'applesupport@email.apple.com' ||
      /\bdeveloper support\b/.test(text) ||
      /(向我们发送文件|备案|icp|提交材料|申诉)/.test(text)
    ) {
      signals.push('asc_developer_support');
      return {
        category: 'asc_developer_support',
        priority: 'high',
        requiresHumanAttention: true,
        matchedSignals: signals,
      };
    }
  }

  if (/\b(verification code|one-time|2fa|two-factor|security alert|password reset|suspicious sign-in)\b/.test(text)) {
    signals.push('security_auth_keyword');
    return {
      category: 'security_auth',
      priority: 'high',
      requiresHumanAttention: true,
      matchedSignals: signals,
    };
  }

  if (/\b(workflow run|github actions|ci failed|build failed|pull request|pipeline failed)\b/.test(text)) {
    signals.push('ci_build_keyword');
    return {
      category: 'ci_build',
      priority: 'normal',
      requiresHumanAttention: false,
      matchedSignals: signals,
    };
  }

  return {
    category: 'general',
    priority: 'low',
    requiresHumanAttention: false,
    matchedSignals: signals,
  };
}

/**
 * Executes an authorized mail send exclusively through #288 Credential Broker with
 * businessScope='publish'. Never sends without explicit humanApprovalConfirmed=true.
 */
export async function executeAuthorizedMailSend<TResult>(input: {
  controllerHome: string;
  credentialRef: string;
  endpoint: string;
  executionNodeId: string;
  account?: string;
  humanApprovalConfirmed: boolean;
  resolveSecret: () => Promise<string> | string;
  send: (secretMaterial: string) => Promise<TResult> | TResult;
}): Promise<BrokeredCredentialExecutionResult<TResult>> {
  return executeWithBrokeredCredential({
    controllerHome: input.controllerHome,
    credentialRef: input.credentialRef,
    endpoint: input.endpoint,
    executionNodeId: input.executionNodeId,
    businessScope: 'publish',
    account: input.account,
    executionChannel: 'direct_api',
    humanApprovalConfirmed: input.humanApprovalConfirmed,
    resolveSecret: input.resolveSecret,
    execute: (secret) => input.send(secret),
  });
}

export function appleSupportCaseKey(provider: UnifiedMailProvider, account: string, caseId: string): string {
  if (!account.trim() || !/^\d{6,24}$/.test(caseId)) throw new Error('INVALID_APPLE_SUPPORT_CASE');
  const mailbox = createHash('sha256').update(JSON.stringify([provider, account.trim()])).digest('hex');
  return `apple-support:${mailbox}:${caseId}`;
}

export function appleSupportCorrelation(message: UnifiedMailMessageSummary): string | undefined {
  if (!message.verifiedAppleOrigin) return;
  const text = [message.subject, message.snippet].join('\n');
  const pattern = /(?:\bcase(?:\s+(?:id|number))?\b|案例编号|案件编号)\s*[:：#]?\s*(\d{6,24})(?![\w-])/gi;
  const ids = new Set(Array.from(text.matchAll(pattern), match => match[1]));
  if (ids.size !== 1) return;
  return appleSupportCaseKey(message.provider, message.account, [...ids][0]!);
}

export interface UnifiedMailWatchObservation {
  messages: readonly UnifiedMailMessageSummary[];
}

const mailWatchDescriptor = Object.freeze({
  source: 'mail.unified.watch',
  provider: 'mail',
  eventTypes: Object.freeze(['mail.message.received', 'mail.asc.review_update']),
});

export const unifiedMailWatchEventAdapter: EventSourceAdapter<UnifiedMailWatchObservation> = {
  descriptor: mailWatchDescriptor,
  normalize(observation, context): readonly EventEnvelopeV1[] {
    const envelopes: EventEnvelopeV1[] = [];
    for (const msg of observation.messages) {
      const classification = classifyMailMessage({
        senderEmail: msg.senderEmail,
        subject: msg.subject,
        snippet: msg.snippet,
      });
      const correlationId = appleSupportCorrelation(msg);
      const isAscEvent = classification.category.startsWith('asc_');
      const eventType = isAscEvent ? 'mail.asc.review_update' : 'mail.message.received';
      const stableIdentity = `${msg.provider}|${msg.account}|${msg.providerMessageId}`;
      const idempotencyKey = createHash('sha256').update(stableIdentity).digest('hex');
      const eventId = `mail:${msg.provider}:${createHash('sha256').update(stableIdentity).digest('hex').slice(0, 16)}`;
      const canonical = JSON.stringify({
        provider: msg.provider,
        account: msg.account,
        providerMessageId: msg.providerMessageId,
        senderEmail: msg.senderEmail,
        subject: msg.subject,
        category: classification.category,
        priority: classification.priority,
        requiresHumanAttention: classification.requiresHumanAttention,
      });
      const digest = createHash('sha256').update(canonical).digest('hex');

      envelopes.push(
        createEventEnvelope({
          eventId,
          ...(correlationId ? { correlationId } : {}),
          source: mailWatchDescriptor.source,
          provider: msg.provider,
          eventType,
          occurredAt: msg.occurredAt,
          receivedAt: context.receivedAt,
          scope: { kind: 'account', id: `${msg.provider}:${msg.account}` },
          subject: { kind: 'mail.message', id: msg.providerMessageId },
          idempotencyKey,
          payloadRef: {
            store: 'provider',
            key: `mail://${msg.provider}/${encodeURIComponent(msg.account)}/messages/${encodeURIComponent(msg.providerMessageId)}`,
            mediaType: 'application/json',
            schemaVersion: 1,
            digest: {
              algorithm: 'sha256',
              value: digest,
              bytes: Buffer.byteLength(canonical, 'utf8'),
            },
          },
        }),
      );
    }
    return envelopes;
  },
};

export function ingestUnifiedMailWatchBatch(input: {
  controllerHome: string;
  messages: readonly UnifiedMailMessageSummary[];
  receivedAt: string;
  scopeKey: string;
  cursor?: string;
  filterEventTypes?: readonly string[];
  requiredScopes?: readonly string[];
  allowedScopes?: readonly string[];
}): IngestPluginEventObservationResult {
  return ingestPluginEventObservation({
    controllerHome: input.controllerHome,
    adapter: unifiedMailWatchEventAdapter,
    observation: { messages: input.messages },
    receivedAt: input.receivedAt,
    scopeKey: input.scopeKey,
    cursor: input.cursor,
    filterEventTypes: input.filterEventTypes,
    requiredScopes: input.requiredScopes,
    allowedScopes: input.allowedScopes,
  });
}
