import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { recordUserRequest } from '../../../../packages/kernel/identity/api/index';
import {
  readControllerPluginConfig,
  writeControllerPluginConfig,
  type PluginConfigAdapterContext,
} from '../config-store';
import { AssistantPluginError } from '../errors';
import {
  appleSupportCorrelation,
  classifyMailMessage,
  ingestUnifiedMailWatchBatch,
  isOfficialAppleSender,
  QQ_MAIL_IMAP_SMTP_PRESET,
  redactSensitiveMailCodes,
  resolveStableMailMessageId,
  type UnifiedMailMessageSummary,
  type UnifiedMailProvider,
} from '../mail-unified';
import type {
  AssistantPluginActionExecutionInput,
  AssistantPluginBuildContext,
  AssistantPluginManifest,
} from '../types';
import {
  hasMailKeychainSecret,
  MAIL_KEYCHAIN_SERVICE,
  readMailKeychainSecret,
  writeMailKeychainSecret,
} from './credentials';
import {
  defaultImapSmtpTransport,
  type ImapConnectionOptions,
  type MailTransport,
  type SmtpConnectionOptions,
} from './imap-smtp-client';
import { buildMailManifestFromConfig, MAIL_PLUGIN_ID } from './manifest';

const DEFAULT_TIMEOUT_MS = 25_000;

export interface MailAccountConfig {
  email: string;
  displayName?: string;
  provider: Extract<UnifiedMailProvider, 'qq_imap_smtp' | 'imap_smtp'>;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  mailbox: string;
  isDefault?: boolean;
  updatedAt: string;
}

export interface MailWatchRule {
  id: string;
  name: string;
  accountEmail?: string;
  mailbox?: string;
  senderContains?: string[];
  subjectContains?: string[];
  enabled: boolean;
}

export interface MailWatchCursor {
  lastUid: number;
  uidValidity?: number;
  lastPolledAt: string;
}

export interface MailPluginConfig {
  schemaVersion: 1;
  enabled: boolean;
  defaultTimeoutMs: number;
  accounts: MailAccountConfig[];
  watchRules: MailWatchRule[];
  watchCursors: Record<string, MailWatchCursor>;
}

let activeTransport: MailTransport = defaultImapSmtpTransport;

export function setMailTransportForTesting(transport: MailTransport | undefined): void {
  activeTransport = transport ?? defaultImapSmtpTransport;
}

function now(): string {
  return new Date().toISOString();
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.map((item) => String(item).trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
}

function requiredString(value: unknown, field: string): string {
  const normalized = stringValue(value);
  if (!normalized) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${field} is required.`);
  }
  return normalized;
}

function resolveProviderPreset(email: string, explicitProvider?: string): {
  provider: Extract<UnifiedMailProvider, 'qq_imap_smtp' | 'imap_smtp'>;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
} {
  const domain = email.toLowerCase().split('@')[1] ?? '';
  if (explicitProvider === 'qq_imap_smtp' || domain === 'qq.com' || domain === 'foxmail.com') {
    return {
      provider: 'qq_imap_smtp',
      imapHost: QQ_MAIL_IMAP_SMTP_PRESET.imapHost,
      imapPort: QQ_MAIL_IMAP_SMTP_PRESET.imapPort,
      smtpHost: QQ_MAIL_IMAP_SMTP_PRESET.smtpHost,
      smtpPort: QQ_MAIL_IMAP_SMTP_PRESET.smtpPort,
    };
  }
  if (domain === '163.com') {
    return { provider: 'imap_smtp', imapHost: 'imap.163.com', imapPort: 993, smtpHost: 'smtp.163.com', smtpPort: 465 };
  }
  if (domain === 'gmail.com') {
    return { provider: 'imap_smtp', imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 };
  }
  return {
    provider: 'imap_smtp',
    imapHost: domain ? `imap.${domain}` : '',
    imapPort: 993,
    smtpHost: domain ? `smtp.${domain}` : '',
    smtpPort: 465,
  };
}

function normalizeConfig(raw: Partial<MailPluginConfig> | undefined): MailPluginConfig {
  return {
    schemaVersion: 1,
    enabled: raw?.enabled !== false,
    defaultTimeoutMs:
      typeof raw?.defaultTimeoutMs === 'number' && Number.isFinite(raw.defaultTimeoutMs) && raw.defaultTimeoutMs > 0
        ? Math.min(120_000, Math.trunc(raw.defaultTimeoutMs))
        : DEFAULT_TIMEOUT_MS,
    accounts: Array.isArray(raw?.accounts) ? raw.accounts : [],
    watchRules: Array.isArray(raw?.watchRules) ? raw.watchRules : [],
    watchCursors:
      raw?.watchCursors && typeof raw.watchCursors === 'object' && !Array.isArray(raw.watchCursors)
        ? raw.watchCursors
        : {},
  };
}

function loadConfig(context?: Pick<PluginConfigAdapterContext, 'controllerHome'>): MailPluginConfig {
  const persisted = context
    ? readControllerPluginConfig<Partial<MailPluginConfig>>(context.controllerHome, MAIL_PLUGIN_ID)
    : undefined;
  return normalizeConfig(persisted);
}

function saveConfig(
  context: Pick<PluginConfigAdapterContext, 'controllerHome'>,
  next: MailPluginConfig,
): MailPluginConfig {
  return writeControllerPluginConfig(context.controllerHome, MAIL_PLUGIN_ID, next);
}

function selectConfiguredAccount(config: MailPluginConfig, requestedEmail?: string): MailAccountConfig {
  const email = requestedEmail?.trim().toLowerCase();
  if (email) {
    const match = config.accounts.find((acc) => acc.email.toLowerCase() === email);
    if (!match) {
      throw new AssistantPluginError(
        'PLUGIN_RESOURCE_NOT_FOUND',
        `Mail account ${email} is not configured. Call plugin.mail.configure_account first.`,
      );
    }
    return match;
  }
  const preferred = config.accounts.find((acc) => acc.isDefault) ?? config.accounts[0];
  if (!preferred) {
    throw new AssistantPluginError(
      'PLUGIN_CONFIGURATION_INVALID',
      'No mail account is configured. Call plugin.mail.configure_account (or plugin.mail.setup_guide) first.',
    );
  }
  return preferred;
}

function buildImapOptions(account: MailAccountConfig, timeoutMs: number): ImapConnectionOptions {
  const secret = readMailKeychainSecret(account.email);
  if (!secret) {
    throw new AssistantPluginError(
      'PLUGIN_AUTHORIZATION_REQUIRED',
      `No Keychain authorization code found for ${account.email} (service ${MAIL_KEYCHAIN_SERVICE}). Configure it via plugin.mail.configure_account or follow plugin.mail.setup_guide.`,
    );
  }
  return {
    host: account.imapHost,
    port: account.imapPort,
    username: account.email,
    password: secret,
    timeoutMs,
  };
}

function buildSmtpOptions(account: MailAccountConfig, timeoutMs: number): SmtpConnectionOptions {
  const secret = readMailKeychainSecret(account.email);
  if (!secret) {
    throw new AssistantPluginError(
      'PLUGIN_AUTHORIZATION_REQUIRED',
      `No Keychain authorization code found for ${account.email} (service ${MAIL_KEYCHAIN_SERVICE}).`,
    );
  }
  return {
    host: account.smtpHost,
    port: account.smtpPort,
    username: account.email,
    password: secret,
    timeoutMs,
  };
}

export function buildMailPluginManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  _repoRoot?: string,
  context?: AssistantPluginBuildContext,
): AssistantPluginManifest {
  return buildMailManifestFromConfig(loadConfig(context), {
    previousRevision,
    previousUpdatedAt,
    probed: true,
  });
}

export function buildMailPluginDiscoveryManifest(
  previousRevision = 0,
  previousUpdatedAt?: string,
  _repoRoot?: string,
  context?: AssistantPluginBuildContext,
): AssistantPluginManifest {
  return buildMailManifestFromConfig(loadConfig(context), {
    previousRevision,
    previousUpdatedAt,
    probed: false,
  });
}

function matchesWatchRule(
  rule: MailWatchRule,
  accountEmail: string,
  mailbox: string,
  msg: { senderEmail: string; from: string; subject: string },
): boolean {
  if (!rule.enabled) return false;
  if (rule.accountEmail && rule.accountEmail.toLowerCase() !== accountEmail.toLowerCase()) return false;
  if (rule.mailbox && rule.mailbox.toLowerCase() !== mailbox.toLowerCase()) return false;
  if (rule.senderContains && rule.senderContains.length > 0) {
    const hay = `${msg.senderEmail} ${msg.from}`.toLowerCase();
    if (!rule.senderContains.some((needle) => hay.includes(needle.toLowerCase()))) return false;
  }
  if (rule.subjectContains && rule.subjectContains.length > 0) {
    const hay = msg.subject.toLowerCase();
    if (!rule.subjectContains.some((needle) => hay.includes(needle.toLowerCase()))) return false;
  }
  return true;
}

export async function executeMailPluginAction(
  input: AssistantPluginActionExecutionInput,
): Promise<Record<string, unknown>> {
  const config = loadConfig(input);

  switch (input.actionId) {
    case 'list_accounts': {
      return {
        accounts: config.accounts.map((acc) => ({
          email: acc.email,
          displayName: acc.displayName,
          provider: acc.provider,
          imapHost: acc.imapHost,
          imapPort: acc.imapPort,
          smtpHost: acc.smtpHost,
          smtpPort: acc.smtpPort,
          mailbox: acc.mailbox,
          isDefault: Boolean(acc.isDefault),
          credentialConfigured: hasMailKeychainSecret(acc.email),
          updatedAt: acc.updatedAt,
        })),
        watchRules: config.watchRules,
        watchCursors: config.watchCursors,
      };
    }

    case 'configure_account': {
      const email = requiredString(input.args.email, 'email').toLowerCase();
      const preset = resolveProviderPreset(email, stringValue(input.args.provider));
      const existingIndex = config.accounts.findIndex((acc) => acc.email.toLowerCase() === email);
      const existing = existingIndex >= 0 ? config.accounts[existingIndex] : undefined;
      const isDefault =
        typeof input.args.is_default === 'boolean'
          ? input.args.is_default
          : existing?.isDefault ?? config.accounts.length === 0;

      const updated: MailAccountConfig = {
        email,
        displayName: stringValue(input.args.display_name) ?? existing?.displayName,
        provider: preset.provider,
        imapHost: stringValue(input.args.imap_host) ?? existing?.imapHost ?? preset.imapHost,
        imapPort:
          typeof input.args.imap_port === 'number' && Number.isFinite(input.args.imap_port)
            ? Math.trunc(input.args.imap_port)
            : (existing?.imapPort ?? preset.imapPort),
        smtpHost: stringValue(input.args.smtp_host) ?? existing?.smtpHost ?? preset.smtpHost,
        smtpPort:
          typeof input.args.smtp_port === 'number' && Number.isFinite(input.args.smtp_port)
            ? Math.trunc(input.args.smtp_port)
            : (existing?.smtpPort ?? preset.smtpPort),
        mailbox: stringValue(input.args.mailbox) ?? existing?.mailbox ?? 'INBOX',
        isDefault,
        updatedAt: now(),
      };

      if (!updated.imapHost || !updated.smtpHost) {
        throw new AssistantPluginError(
          'PLUGIN_ACTION_ARGUMENT_INVALID',
          'imap_host and smtp_host are required when provider preset cannot be inferred.',
        );
      }

      const authCode = stringValue(input.args.auth_code);
      if (authCode) {
        writeMailKeychainSecret(email, authCode);
      }

      const nextAccounts = config.accounts.map((acc) =>
        isDefault ? { ...acc, isDefault: acc.email.toLowerCase() === email } : acc,
      );
      if (existingIndex >= 0) {
        nextAccounts[existingIndex] = updated;
      } else {
        nextAccounts.push(updated);
      }
      saveConfig(input, { ...config, accounts: nextAccounts });

      const shouldVerify = typeof input.args.verify === 'boolean' ? input.args.verify : Boolean(authCode);
      let verification: { ok: boolean; mailboxes: string[] } | undefined;
      if (shouldVerify) {
        verification = await activeTransport.verifyConnection(buildImapOptions(updated, config.defaultTimeoutMs));
      }

      return {
        configured: true,
        account: {
          ...updated,
          credentialConfigured: hasMailKeychainSecret(email),
          credentialStore: `macos-keychain:${MAIL_KEYCHAIN_SERVICE}`,
        },
        ...(verification ? { verification } : {}),
      };
    }

    case 'list_messages': {
      const account = selectConfiguredAccount(config, stringValue(input.args.account));
      const mailbox = stringValue(input.args.mailbox) ?? account.mailbox;
      const result = await activeTransport.listMessages(buildImapOptions(account, config.defaultTimeoutMs), {
        mailbox,
        limit: typeof input.args.limit === 'number' ? input.args.limit : 20,
        unseenOnly: input.args.unseen_only === true,
        sinceUid: typeof input.args.since_uid === 'number' ? input.args.since_uid : undefined,
        senderContains: stringValue(input.args.sender),
        subjectContains: stringValue(input.args.subject),
        query: stringValue(input.args.query),
      });
      return {
        account: account.email,
        provider: account.provider,
        mailbox: result.mailbox,
        uidValidity: result.uidValidity,
        highestUid: result.highestUid,
        count: result.messages.length,
        messages: result.messages.map((msg) => ({
          ...msg,
          classification: classifyMailMessage({ senderEmail: msg.senderEmail, subject: msg.subject }),
        })),
      };
    }

    case 'get_message': {
      const account = selectConfiguredAccount(config, stringValue(input.args.account));
      const mailbox = stringValue(input.args.mailbox) ?? account.mailbox;
      const uid = Number(input.args.uid);
      if (!Number.isFinite(uid) || uid <= 0) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'uid must be a positive integer.');
      }
      const message = await activeTransport.getMessage(buildImapOptions(account, config.defaultTimeoutMs), mailbox, uid);
      return {
        account: account.email,
        provider: account.provider,
        mailbox,
        message: {
          uid: message.uid,
          flags: message.flags,
          messageId: message.messageId,
          from: message.from,
          senderEmail: message.senderEmail,
          to: message.to,
          cc: message.cc,
          subject: message.subject,
          date: message.date,
          inReplyTo: message.inReplyTo,
          references: message.references,
          textBody: message.textBody,
          ...(input.args.include_html === true ? { htmlBody: message.htmlBody } : {}),
          snippet: message.snippet,
          classification: classifyMailMessage({
            senderEmail: message.senderEmail,
            subject: message.subject,
            snippet: message.snippet,
          }),
          attachments: message.attachments.map((att) => ({
            index: att.index,
            filename: att.filename,
            contentType: att.contentType,
            sizeBytes: att.sizeBytes,
          })),
        },
      };
    }

    case 'download_attachment': {
      const account = selectConfiguredAccount(config, stringValue(input.args.account));
      const mailbox = stringValue(input.args.mailbox) ?? account.mailbox;
      const uid = Number(input.args.uid);
      if (!Number.isFinite(uid) || uid <= 0) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'uid must be a positive integer.');
      }
      const message = await activeTransport.getMessage(buildImapOptions(account, config.defaultTimeoutMs), mailbox, uid);
      const filenameArg = stringValue(input.args.filename)?.toLowerCase();
      const indexArg = typeof input.args.attachment_index === 'number' ? Math.trunc(input.args.attachment_index) : undefined;
      const target =
        filenameArg !== undefined
          ? message.attachments.find((att) => att.filename.toLowerCase() === filenameArg)
          : message.attachments[indexArg ?? 0];
      if (!target || !target.content) {
        throw new AssistantPluginError(
          'PLUGIN_RESOURCE_NOT_FOUND',
          `Attachment not found on message UID ${uid}. Available: ${message.attachments.map((a) => `${a.index}:${a.filename}`).join(', ') || 'none'}`,
        );
      }
      const safeName = target.filename.replace(/[/\\]/g, '_');
      const outputPath = stringValue(input.args.output_path)
        ? resolve(stringValue(input.args.output_path)!)
        : join(homedir(), '.forge', 'mail-attachments', `${uid}-${safeName}`);
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, target.content);
      return {
        saved: true,
        uid,
        filename: target.filename,
        contentType: target.contentType,
        sizeBytes: target.content.length,
        outputPath,
      };
    }

    case 'send_message': {
      const account = selectConfiguredAccount(config, stringValue(input.args.account));
      const to = stringArray(input.args.to);
      if (!to) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'to must contain at least one recipient.');
      }
      const subject = requiredString(input.args.subject, 'subject');
      const text = stringValue(input.args.text);
      const html = stringValue(input.args.html);
      if (!text && !html) {
        throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'text or html is required.');
      }
      const attachments = Array.isArray(input.args.attachments)
        ? input.args.attachments
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
            .map((item) => ({
              path: requiredString(item.path, 'attachments[].path'),
              filename: stringValue(item.filename),
              contentType: stringValue(item.content_type),
            }))
        : undefined;
      const sent = await activeTransport.sendMessage(buildSmtpOptions(account, config.defaultTimeoutMs), {
        from: account.displayName ? `${account.displayName} <${account.email}>` : account.email,
        to,
        cc: stringArray(input.args.cc),
        bcc: stringArray(input.args.bcc),
        subject,
        text,
        html,
        inReplyTo: stringValue(input.args.in_reply_to),
        references: stringValue(input.args.references),
        attachments,
      });
      return {
        provider: account.provider,
        account: account.email,
        status: 'sent',
        messageId: sent.messageId,
        acceptedAt: sent.acceptedAt,
        attachmentCount: attachments?.length ?? 0,
      };
    }

    case 'watch_configure': {
      const ruleId = requiredString(input.args.rule_id, 'rule_id');
      const name = requiredString(input.args.name, 'name');
      const rule: MailWatchRule = {
        id: ruleId,
        name,
        accountEmail: stringValue(input.args.account)?.toLowerCase(),
        mailbox: stringValue(input.args.mailbox),
        senderContains: stringArray(input.args.sender_contains),
        subjectContains: stringArray(input.args.subject_contains),
        enabled: input.args.enabled !== false,
      };
      const nextRules = [...config.watchRules.filter((r) => r.id !== ruleId), rule];
      saveConfig(input, { ...config, watchRules: nextRules });
      return { configured: true, rule, totalRules: nextRules.length };
    }

    case 'watch_poll': {
      const account = selectConfiguredAccount(config, stringValue(input.args.account));
      const mailbox = stringValue(input.args.mailbox) ?? account.mailbox;
      const cursorKey = `${account.email}:${mailbox}`;
      const existingCursor = config.watchCursors[cursorKey];
      const limit = typeof input.args.limit === 'number' ? input.args.limit : 20;
      let listed = await activeTransport.listMessages(buildImapOptions(account, config.defaultTimeoutMs), {
        mailbox,
        limit,
        sinceUid: existingCursor?.lastUid,
      });
      const uidValidityReset =
        existingCursor?.uidValidity !== undefined &&
        listed.uidValidity !== undefined &&
        listed.uidValidity !== existingCursor.uidValidity;
      if (uidValidityReset) {
        // RFC 3501: UIDs from a prior UIDVALIDITY epoch are invalid; re-scan bounded window cleanly.
        listed = await activeTransport.listMessages(buildImapOptions(account, config.defaultTimeoutMs), {
          mailbox,
          limit,
        });
      }
      const activeRules = config.watchRules.filter((rule) => rule.enabled);
      const matched = listed.messages.filter((msg) =>
        activeRules.length === 0
          ? true
          : activeRules.some((rule) => matchesWatchRule(rule, account.email, mailbox, msg)),
      );
      const receivedAt = now();
      const enrichedMatched = matched.map((msg) => {
        const classification = classifyMailMessage({ senderEmail: msg.senderEmail, subject: msg.subject });
        const stableMessageId = resolveStableMailMessageId({
          messageId: msg.messageId,
          uid: msg.uid,
          uidValidity: listed.uidValidity,
        });
        const verifiedAppleOrigin = isOfficialAppleSender(msg.senderEmail);
        const sanitized =
          classification.category === 'security_auth'
            ? redactSensitiveMailCodes(msg.subject)
            : { text: msg.subject, redacted: false };
        const summary: UnifiedMailMessageSummary = {
          provider: account.provider,
          account: account.email,
          providerMessageId: stableMessageId,
          senderEmail: msg.senderEmail,
          subject: sanitized.text,
          verifiedAppleOrigin,
          occurredAt: msg.date,
        };
        return {
          msg,
          classification,
          stableMessageId,
          verifiedAppleOrigin,
          sanitizedSubject: sanitized.text,
          ephemeralCodeRedacted: sanitized.redacted,
          correlationId: appleSupportCorrelation(summary),
          summary,
        };
      });
      const summaries = enrichedMatched.map((entry) => entry.summary);

      let ingested: Record<string, unknown> | undefined;
      const inboxRequestIds: string[] = [];
      if (input.args.dry_run !== true && summaries.length > 0) {
        const batch = ingestUnifiedMailWatchBatch({
          controllerHome: input.controllerHome,
          messages: summaries,
          receivedAt,
          scopeKey: `mail:${cursorKey}`,
          cursor: String(listed.highestUid),
        });
        ingested = {
          acceptedCount: batch.ingested.length,
          deduplicatedCount: batch.duplicates.length,
          filteredCount: batch.filteredCount,
          requiresModelWakeup: batch.requiresModelWakeup,
        };
        for (const entry of enrichedMatched) {
          const { msg, classification, stableMessageId, sanitizedSubject, ephemeralCodeRedacted, correlationId } = entry;
          if (!classification.requiresHumanAttention) continue;
          const userRequest = recordUserRequest(input.controllerHome, {
            kind: 'user_decision_request',
            rootCauseKey: `mail:watch:${account.email}:${mailbox}:${stableMessageId}`,
            title: `[Mail] ${sanitizedSubject || '(no subject)'}`,
            summary: `${msg.senderEmail} — ${sanitizedSubject || '(no subject)'}`,
            actionRequired: 'product_decision',
            presentation: {
              severity: 'needs_review',
              creationReason: 'mail_watch_high_priority',
              reason: `High-priority mail (${classification.category}) from ${msg.senderEmail}`,
              currentState: {
                account: account.email,
                mailbox,
                uid: msg.uid,
                stableMessageId,
                ...(correlationId ? { correlationId } : {}),
                ...(ephemeralCodeRedacted ? { ephemeralCodeRedacted: true } : {}),
                senderEmail: msg.senderEmail,
                subject: sanitizedSubject,
                date: msg.date,
                classification,
              },
              suggestedNextActions: [
                {
                  label: 'Read full message',
                  tool: 'plugin_action_execute',
                  payload: {
                    plugin_id: 'mail',
                    action_id: 'get_message',
                    arguments: {
                      account: account.email,
                      mailbox,
                      uid: msg.uid,
                    },
                  },
                  risk: 'readonly',
                },
              ],
            },
          });
          inboxRequestIds.push(userRequest.requestId);
        }
      }

      if (input.args.dry_run !== true) {
        const nextLastUid = uidValidityReset
          ? listed.highestUid
          : Math.max(listed.highestUid, existingCursor?.lastUid ?? 0);
        saveConfig(input, {
          ...config,
          watchCursors: {
            ...config.watchCursors,
            [cursorKey]: {
              lastUid: nextLastUid,
              uidValidity: listed.uidValidity ?? existingCursor?.uidValidity,
              lastPolledAt: receivedAt,
            },
          },
        });
      }

      return {
        account: account.email,
        mailbox,
        previousUid: existingCursor?.lastUid ?? 0,
        highestUid: listed.highestUid,
        ...(uidValidityReset ? { uidValidityReset: true } : {}),
        scannedCount: listed.messages.length,
        matchedCount: matched.length,
        ...(ingested ? { ingested } : {}),
        ...(inboxRequestIds.length > 0 ? { inboxRequestIds } : {}),
        matchedMessages: enrichedMatched.map(
          ({ msg, classification, stableMessageId, correlationId, sanitizedSubject, ephemeralCodeRedacted }) => ({
            uid: msg.uid,
            stableMessageId,
            ...(correlationId ? { correlationId } : {}),
            ...(ephemeralCodeRedacted ? { ephemeralCodeRedacted: true } : {}),
            senderEmail: msg.senderEmail,
            subject: sanitizedSubject,
            date: msg.date,
            classification,
          }),
        ),
      };
    }

    case 'setup_guide': {
      const email = stringValue(input.args.email)?.toLowerCase() ?? '2583427929@qq.com';
      const preset = resolveProviderPreset(email, stringValue(input.args.provider));
      return {
        provider: preset.provider,
        email,
        preset,
        automationSteps: [
          '1. Use plugin.browser or plugin.computer to open https://wx.mail.qq.com (reuse signed-in Chrome session if available).',
          '2. Navigate to 设置 (Settings) -> 账号 (Account) -> POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV服务.',
          '3. Click 开启服务 (Enable IMAP/SMTP) or 生成授权码 (Generate Authorization Code).',
          '4. Pause for human handoff when Tencent prompts for mobile SMS / WeChat / QQ QR verification.',
          '5. Capture the generated 16-character authorization code and call plugin.mail.configure_account({ email, auth_code, verify: true }).',
          '6. Call plugin.mail.watch_configure to monitor AppsCN_Support@apple.com and AppleSupport@email.apple.com, then schedule plugin.mail.watch_poll.',
        ],
      };
    }

    default:
      throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `mail/${input.actionId} is not supported.`, {
        retryable: false,
      });
  }
}

export const mailPluginAdapter = {
  pluginId: MAIL_PLUGIN_ID,
  scope: 'controller' as const,
  buildManifest: buildMailPluginManifest,
  buildDiscoveryManifest: buildMailPluginDiscoveryManifest,
  executeAction: executeMailPluginAction,
};
