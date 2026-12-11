import type {
  AssistantPluginActionDescriptor,
  AssistantPluginActionExecutionInput,
  AssistantPluginBuildContext,
  AssistantPluginCapability,
  AssistantPluginManifest,
  AssistantPluginPermissionScope,
} from './types';
import { AssistantPluginError } from './errors';
import { importStoredGoogleClientSecretFromClipboard } from '../safe-tooling/google-credential-store';
import {
  type GmailPluginConfig,
  encodeBase64Url,
  googleApiRequest,
  googlePermission,
  loadGmailPluginConfig,
  googleDiscoveryPluginState,
  pluginStateFromGoogleAuth,
  resolveGoogleAuth,
  saveGmailPluginConfig,
  stableMockId,
} from './google-shared';

export const GMAIL_PLUGIN_ID = 'gmail';
export const GMAIL_AUTOMATION_CAPABILITY_ID = 'scheduled-gmail-automation';
export const GMAIL_OWNER_NOTIFICATION_CAPABILITY_ID = 'owner-notification';
const GMAIL_AUTOMATION_GRANT_MINUTES = 90 * 24 * 60;

function gmailAutomationMailbox(config: GmailPluginConfig): string {
  const mailbox = stringValue(config.accountEmail)?.toLowerCase();
  if (!mailbox) {
    throw new AssistantPluginError('GMAIL_AUTOMATION_MAILBOX_NOT_CONFIGURED', 'Set the Gmail plugin accountEmail to the connected mailbox before using scheduled Gmail automation.', { retryable: false });
  }
  return mailbox;
}

interface GmailProvider {
  listMessages(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  getMessage(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  listLabels(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  getProfile(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  listHistory(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  createDraft(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  sendMessage(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  modifyMessageLabels(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  archiveMessage(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  markMessageRead(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  markMessageUnread(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
  trashMessage(args: Record<string, unknown>, config: GmailPluginConfig): Promise<Record<string, unknown>>;
}

function now(): string {
  return new Date().toISOString();
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value.map((entry) => String(entry).trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function requiredString(value: unknown, name: string): string {
  const normalized = stringValue(value);
  if (!normalized) throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${name} is required.`);
  return normalized;
}

function optionalLabelArray(value: unknown): string[] {
  return stringArray(value) ?? [];
}

function gmailPermissions(ready: boolean): AssistantPluginPermissionScope[] {
  return [
    googlePermission('gmail.readonly', 'read', 'Read Gmail message metadata and content.', ready),
    googlePermission('gmail.compose', 'write', 'Create Gmail drafts without sending mail.', ready),
    googlePermission('gmail.send', 'write', 'Send Gmail messages on behalf of the configured mailbox.', ready),
    googlePermission('gmail.modify', 'write', 'Move or trash Gmail messages.', ready),
  ];
}

function gmailCapabilities(): AssistantPluginCapability[] {
  return [
    {
      capabilityId: 'inbox-read',
      title: 'Inbox Read',
      description: 'Search Gmail messages, read structured message details, and inspect mailbox labels.',
      scopes: ['gmail.readonly'],
      actions: ['list_messages', 'get_message', 'list_labels', 'get_profile', 'list_history'],
    },
    {
      capabilityId: 'mail-compose',
      title: 'Mail Compose',
      description: 'Draft and send Gmail messages with explicit confirmation for consequential delivery.',
      scopes: ['gmail.compose', 'gmail.send'],
      actions: ['create_draft', 'send_message'],
    },
    {
      capabilityId: 'message-triage',
      title: 'Message Triage',
      description: 'Archive messages, mark them read/unread, edit labels, or move messages to trash with destructive confirmation.',
      scopes: ['gmail.modify'],
      actions: ['modify_message_labels', 'archive_message', 'mark_message_read', 'mark_message_unread', 'trash_message'],
    },
    {
      capabilityId: GMAIL_AUTOMATION_CAPABILITY_ID,
      title: 'Scheduled Gmail Automation',
      description: 'After an explicit reusable grant, archive selected messages in the profile-verified mailbox. This does not authorize sending mail, replies or trash.',
      scopes: ['gmail.modify'],
      actions: ['authorize_scheduled_gmail_automation', 'archive_scheduled_message'],
    },
    {
      capabilityId: GMAIL_OWNER_NOTIFICATION_CAPABILITY_ID,
      title: 'Owner Authorization Email',
      description: 'Send Forge authorization/approval notices exclusively to the configured, Google-profile-verified owner mailbox. Does not authorize archive, replies, trash or arbitrary recipients.',
      scopes: ['gmail.send'],
      actions: ['authorize_owner_notifications', 'send_owner_notification'],
    },
  ];
}

function gmailActions(): AssistantPluginActionDescriptor[] {
  return [
    {
      actionId: 'configure',
      title: 'Configure Gmail plugin',
      description: 'Enable Gmail access, choose provider mode, and save non-secret mailbox defaults.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.readonly', 'gmail.compose', 'gmail.send', 'gmail.modify'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
          provider: { type: 'string', enum: ['mock', 'google-workspace'] },
          account_email: { type: 'string' },
          clear_account_email: { type: 'boolean' },
          default_query: { type: 'string' },
          clear_default_query: { type: 'boolean' },
          default_timeout_ms: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'import_oauth_client_secret_from_clipboard',
      title: 'Import Gmail OAuth client secret',
      description: 'Consume the current macOS clipboard once, store the OAuth client secret in Keychain, clear the clipboard, and never return credential material.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10_000,
      cancellable: false,
      idempotent: false,
      scopes: ['gmail.readonly'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_messages',
      title: 'List Gmail messages',
      description: 'List Gmail messages by query, label, and page size.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.readonly'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          label_ids: { type: 'array', items: { type: 'string' } },
          max_results: { type: 'number' },
          page_token: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'get_message',
      title: 'Get Gmail message',
      description: 'Read one Gmail message.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.readonly'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          message_id: { type: 'string' },
          format: { type: 'string', enum: ['metadata', 'full'] },
        },
        required: ['message_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_labels',
      title: 'List Gmail labels',
      description: 'List Gmail system and user labels for the configured mailbox.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.readonly'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'get_profile',
      title: 'Get Gmail profile',
      description: 'Read mailbox identity and the current Gmail history ID.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.readonly'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'list_history',
      title: 'List Gmail history',
      description: 'List incremental Gmail mailbox changes after a history ID.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.readonly'],
      resourceClaims: [{ resource: 'remote', mode: 'read' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          start_history_id: { type: 'string' },
          page_token: { type: 'string' },
          max_results: { type: 'number' },
          label_id: { type: 'string' },
          history_type: { type: 'string', enum: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'] },
        },
        required: ['start_history_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'create_draft',
      title: 'Create Gmail draft',
      description: 'Create a Gmail draft without sending it.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 45_000,
      cancellable: true,
      idempotent: false,
      scopes: ['gmail.compose'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          to: { type: 'array', items: { type: 'string' } },
          cc: { type: 'array', items: { type: 'string' } },
          bcc: { type: 'array', items: { type: 'string' } },
          subject: { type: 'string' },
          body_text: { type: 'string' },
        },
        required: ['to', 'subject', 'body_text'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'send_message',
      title: 'Send Gmail message',
      description: 'Send a Gmail message after strong confirmation.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'send-gmail-message',
      defaultTimeoutMs: 45_000,
      cancellable: true,
      idempotent: false,
      scopes: ['gmail.send'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          to: { type: 'array', items: { type: 'string' } },
          cc: { type: 'array', items: { type: 'string' } },
          bcc: { type: 'array', items: { type: 'string' } },
          subject: { type: 'string' },
          body_text: { type: 'string' },
        },
        required: ['to', 'subject', 'body_text'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'authorize_scheduled_gmail_automation',
      title: 'Authorize scheduled Gmail automation',
      description: 'Explicitly grant Forge up to 90 days to archive selected messages in the configured, profile-verified Gmail mailbox. It does not authorize sending messages or trash.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      requiredConfirmationText: 'authorize-scheduled-gmail-automation',
      defaultTimeoutMs: 30_000,
      cancellable: false,
      idempotent: true,
      scopes: ['gmail.modify'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'archive_scheduled_message',
      title: 'Archive selected Gmail message for scheduled automation',
      description: 'Archive one explicitly selected message in the fixed owner mailbox. Requires the dedicated scheduled Gmail automation grant.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      requiresExplicitCapabilityGrant: true,
      defaultTimeoutMs: 30_000,
      cancellable: false,
      idempotent: true,
      scopes: ['gmail.modify'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: {
        type: 'object',
        properties: { message_id: { type: 'string', minLength: 1, maxLength: 512 } },
        required: ['message_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'authorize_owner_notifications',
      title: 'Authorize owner notification emails',
      description: 'Explicitly allow Forge to send future authorization requests to this verified Gmail account, with links to affected ChatGPT conversations. Does not grant archiving, replies or arbitrary recipients.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      requiredConfirmationText: 'authorize-owner-notifications',
      defaultTimeoutMs: 30_000,
      cancellable: false,
      idempotent: true,
      scopes: ['gmail.send'],
      resourceClaims: [{ resource: 'provider-state', mode: 'write' }],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'send_owner_notification',
      title: 'Send Forge notification to owner mailbox',
      description: 'Send a plain-text Forge/Gmail automation notification only to the configured, profile-verified Gmail mailbox. No recipient, CC, BCC, or attachments can be supplied. Requires the dedicated scheduled Gmail automation grant.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      requiresExplicitCapabilityGrant: true,
      defaultTimeoutMs: 45_000,
      cancellable: false,
      idempotent: false,
      scopes: ['gmail.send'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          subject: { type: 'string', minLength: 1, maxLength: 180 },
          body_text: { type: 'string', minLength: 1, maxLength: 12000 },
        },
        required: ['subject', 'body_text'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'modify_message_labels',
      title: 'Modify Gmail message labels',
      description: 'Add or remove Gmail labels from one message.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.modify'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: {
        type: 'object',
        properties: {
          message_id: { type: 'string' },
          add_label_ids: { type: 'array', items: { type: 'string' } },
          remove_label_ids: { type: 'array', items: { type: 'string' } },
        },
        required: ['message_id'],
        additionalProperties: false,
      },
    },
    {
      actionId: 'archive_message',
      title: 'Archive Gmail message',
      description: 'Archive a Gmail message by removing the INBOX label.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.modify'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: { type: 'object', properties: { message_id: { type: 'string' } }, required: ['message_id'], additionalProperties: false },
    },
    {
      actionId: 'mark_message_read',
      title: 'Mark Gmail message read',
      description: 'Mark a Gmail message as read by removing the UNREAD label.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.modify'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: { type: 'object', properties: { message_id: { type: 'string' } }, required: ['message_id'], additionalProperties: false },
    },
    {
      actionId: 'mark_message_unread',
      title: 'Mark Gmail message unread',
      description: 'Mark a Gmail message as unread by adding the UNREAD label.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.modify'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: { type: 'object', properties: { message_id: { type: 'string' } }, required: ['message_id'], additionalProperties: false },
    },
    {
      actionId: 'trash_message',
      title: 'Trash Gmail message',
      description: 'Move a Gmail message to trash.',
      readOnly: false,
      risk: 'destructive',
      confirmation: 'strong_confirmation',
      requiredConfirmationText: 'trash-gmail-message',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['gmail.modify'],
      resourceClaims: [{ resource: 'remote', mode: 'exclusive' }],
      argumentsSchema: {
        type: 'object',
        properties: { message_id: { type: 'string' } },
        required: ['message_id'],
        additionalProperties: false,
      },
    },
  ];
}

function assertMimeHeaderField(value: string, field: string): string {
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', `${field} contains invalid MIME header control characters.`);
  }
  return value;
}

export function encodeMimeHeaderValue(value: string): string {
  assertMimeHeaderField(value, 'Subject');
  if (/^\p{ASCII}*$/u.test(value)) return value;

  // RFC 2047 encoded-words are limited to 75 characters including wrappers.
  // 45 UTF-8 bytes encode to at most 60 Base64 characters, leaving room for
  // the =?UTF-8?B?...?= wrapper. Split only at Unicode code-point boundaries.
  const chunks: string[] = [];
  let current = '';
  for (const character of value) {
    const candidate = `${current}${character}`;
    if (current && Buffer.byteLength(candidate, 'utf8') > 45) {
      chunks.push(current);
      current = character;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks
    .map((chunk) => `=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`)
    .join('\r\n ');
}

export function buildMimeMessage(args: Record<string, unknown>, config: GmailPluginConfig): string {
  const to = stringArray(args.to);
  const cc = stringArray(args.cc);
  const bcc = stringArray(args.bcc);
  const subject = stringValue(args.subject);
  const bodyText = stringValue(args.body_text);
  if (!to || !subject || !bodyText) {
    throw new AssistantPluginError('PLUGIN_ACTION_ARGUMENT_INVALID', 'to, subject, and body_text are required.');
  }
  const headers = [
    `To: ${to.map((address) => assertMimeHeaderField(address, 'To')).join(', ')}`,
    ...(cc ? [`Cc: ${cc.map((address) => assertMimeHeaderField(address, 'Cc')).join(', ')}`] : []),
    ...(bcc ? [`Bcc: ${bcc.map((address) => assertMimeHeaderField(address, 'Bcc')).join(', ')}`] : []),
    ...(config.accountEmail ? [`From: ${assertMimeHeaderField(config.accountEmail, 'From')}`] : []),
    `Subject: ${encodeMimeHeaderValue(subject)}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'MIME-Version: 1.0',
    '',
    bodyText,
  ];
  return headers.join('\r\n');
}

function mockGmailProvider(): GmailProvider {
  function labelChange(args: Record<string, unknown>, addLabelIds: string[] = optionalLabelArray(args.add_label_ids), removeLabelIds: string[] = optionalLabelArray(args.remove_label_ids)): Record<string, unknown> {
    const messageId = requiredString(args.message_id, 'message_id');
    return {
      provider: 'mock',
      message: {
        id: messageId,
        addLabelIds,
        removeLabelIds,
        changedAt: now(),
      },
    };
  }

  return {
    async listMessages(args, config) {
      const messageId = stableMockId('gmail_msg', { query: args.query, labelIds: args.label_ids, provider: config.provider });
      return {
        provider: 'mock',
        mailbox: config.accountEmail ?? 'mock-user@example.com',
        messages: [{
          id: messageId,
          threadId: `${messageId}_thread`,
          snippet: `Mock Gmail result for ${String(args.query ?? config.defaultQuery ?? 'inbox')}`,
          labelIds: stringArray(args.label_ids) ?? ['INBOX'],
        }],
        nextPageToken: undefined,
      };
    },
    async getMessage(args, config) {
      const messageId = String(args.message_id);
      return {
        provider: 'mock',
        mailbox: config.accountEmail ?? 'mock-user@example.com',
        message: {
          id: messageId,
          threadId: `${messageId}_thread`,
          snippet: `Mock Gmail message ${messageId}`,
          payload: {
            headers: [
              { name: 'From', value: 'sender@example.com' },
              { name: 'To', value: config.accountEmail ?? 'mock-user@example.com' },
              { name: 'Subject', value: 'Mock subject' },
            ],
            body: { size: 32, data: 'Mock body preview' },
          },
        },
      };
    },
    async listLabels(_args, config) {
      return {
        provider: 'mock',
        mailbox: config.accountEmail ?? 'mock-user@example.com',
        labels: [
          { id: 'INBOX', name: 'INBOX', type: 'system' },
          { id: 'UNREAD', name: 'UNREAD', type: 'system' },
          { id: 'STARRED', name: 'STARRED', type: 'system' },
        ],
      };
    },
    async getProfile(_args, config) {
      return { provider: 'mock', emailAddress: config.accountEmail ?? 'mock-user@example.com', messagesTotal: 1, threadsTotal: 1, historyId: '1000' };
    },
    async listHistory(args) {
      const messageId = stableMockId('gmail_history_msg', { startHistoryId: args.start_history_id });
      return { history: [{ id: '1001', messagesAdded: [{ message: { id: messageId, threadId: `${messageId}_thread`, labelIds: ['INBOX'] } }] }], historyId: '1001' };
    },
    async createDraft(args, config) {
      const draftId = stableMockId('gmail_draft', args);
      return {
        provider: 'mock',
        mailbox: config.accountEmail ?? 'mock-user@example.com',
        draft: {
          id: draftId,
          messageId: stableMockId('gmail_msg', { draftId }),
          subject: String(args.subject),
          to: stringArray(args.to) ?? [],
        },
      };
    },
    async sendMessage(args, config) {
      const messageId = stableMockId('gmail_sent', args);
      return {
        provider: 'mock',
        mailbox: config.accountEmail ?? 'mock-user@example.com',
        message: {
          id: messageId,
          threadId: `${messageId}_thread`,
          acceptedAt: now(),
          to: stringArray(args.to) ?? [],
          subject: String(args.subject),
        },
      };
    },
    async modifyMessageLabels(args) {
      return labelChange(args);
    },
    async archiveMessage(args) {
      return labelChange(args, [], ['INBOX']);
    },
    async markMessageRead(args) {
      return labelChange(args, [], ['UNREAD']);
    },
    async markMessageUnread(args) {
      return labelChange(args, ['UNREAD'], []);
    },
    async trashMessage(args) {
      return {
        provider: 'mock',
        message: {
          id: String(args.message_id),
          trashed: true,
          changedAt: now(),
        },
      };
    },
  };
}

function liveGmailProvider(config: GmailPluginConfig, repoRoot?: string): GmailProvider {
  const auth = resolveGoogleAuth('gmail', config, { repoRoot });
  if (!auth.ready || !auth.accessToken) {
    throw new AssistantPluginError('PLUGIN_AUTH_REQUIRED', auth.errors[0] ?? 'Gmail access token is required.', {
      retryable: false,
      details: {
        pluginId: GMAIL_PLUGIN_ID,
        provider: config.provider,
      },
    });
  }
  const accessToken = auth.accessToken;

  function modifyLabels(args: Record<string, unknown>, addLabelIds = optionalLabelArray(args.add_label_ids), removeLabelIds = optionalLabelArray(args.remove_label_ids)): Promise<Record<string, unknown>> {
    const messageId = requiredString(args.message_id, 'message_id');
    return googleApiRequest<Record<string, unknown>>({
      service: 'gmail',
      path: `/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/modify`,
      method: 'POST',
      accessToken,
      body: { addLabelIds, removeLabelIds },
      timeoutMs: config.defaultTimeoutMs,
    });
  }

  return {
    async listMessages(args) {
      return googleApiRequest<Record<string, unknown>>({
        service: 'gmail',
        path: '/gmail/v1/users/me/messages',
        accessToken,
        query: {
          q: stringValue(args.query) ?? config.defaultQuery,
          pageToken: stringValue(args.page_token),
          maxResults: positiveNumber(args.max_results, 20),
          labelIds: stringArray(args.label_ids)?.join(','),
        },
        timeoutMs: config.defaultTimeoutMs,
      });
    },
    async getMessage(args) {
      return googleApiRequest<Record<string, unknown>>({
        service: 'gmail',
        path: `/gmail/v1/users/me/messages/${encodeURIComponent(String(args.message_id))}`,
        accessToken,
        query: {
          format: stringValue(args.format) ?? 'metadata',
        },
        timeoutMs: config.defaultTimeoutMs,
      });
    },
    async listLabels() {
      return googleApiRequest<Record<string, unknown>>({
        service: 'gmail',
        path: '/gmail/v1/users/me/labels',
        accessToken,
        timeoutMs: config.defaultTimeoutMs,
      });
    },
    async getProfile() {
      return googleApiRequest<Record<string, unknown>>({
        service: 'gmail', path: '/gmail/v1/users/me/profile', accessToken, timeoutMs: config.defaultTimeoutMs,
      });
    },
    async listHistory(args) {
      return googleApiRequest<Record<string, unknown>>({
        service: 'gmail',
        path: '/gmail/v1/users/me/history',
        accessToken,
        query: {
          startHistoryId: requiredString(args.start_history_id, 'start_history_id'),
          pageToken: stringValue(args.page_token),
          maxResults: positiveNumber(args.max_results, 100),
          labelId: stringValue(args.label_id),
          historyTypes: stringValue(args.history_type) ?? 'messageAdded',
        },
        timeoutMs: config.defaultTimeoutMs,
      });
    },
    async createDraft(args) {
      return googleApiRequest<Record<string, unknown>>({
        service: 'gmail',
        path: '/gmail/v1/users/me/drafts',
        method: 'POST',
        accessToken,
        body: {
          message: {
            raw: encodeBase64Url(buildMimeMessage(args, config)),
          },
        },
        timeoutMs: config.defaultTimeoutMs,
      });
    },
    async sendMessage(args) {
      return googleApiRequest<Record<string, unknown>>({
        service: 'gmail',
        path: '/gmail/v1/users/me/messages/send',
        method: 'POST',
        accessToken,
        body: {
          raw: encodeBase64Url(buildMimeMessage(args, config)),
        },
        timeoutMs: config.defaultTimeoutMs,
      });
    },
    async modifyMessageLabels(args) {
      return modifyLabels(args);
    },
    async archiveMessage(args) {
      return modifyLabels(args, [], ['INBOX']);
    },
    async markMessageRead(args) {
      return modifyLabels(args, [], ['UNREAD']);
    },
    async markMessageUnread(args) {
      return modifyLabels(args, ['UNREAD'], []);
    },
    async trashMessage(args) {
      return googleApiRequest<Record<string, unknown>>({
        service: 'gmail',
        path: `/gmail/v1/users/me/messages/${encodeURIComponent(String(args.message_id))}/trash`,
        method: 'POST',
        accessToken,
        timeoutMs: config.defaultTimeoutMs,
      });
    },
  };
}

function gmailProvider(config: GmailPluginConfig, repoRoot?: string): GmailProvider {
  return config.provider === 'mock' ? mockGmailProvider() : liveGmailProvider(config, repoRoot);
}

function buildGmailManifestInternal(
  previousRevision = 0,
  previousUpdatedAt?: string,
  repoRoot?: string,
  context?: AssistantPluginBuildContext,
  discoveryOnly = false,
): AssistantPluginManifest {
  const root = repoRoot ?? process.cwd();
  const config = loadGmailPluginConfig(root, context);
  const discovery = discoveryOnly ? googleDiscoveryPluginState(config, 'Gmail') : undefined;
  const auth = discovery ? undefined : resolveGoogleAuth('gmail', config, { repoRoot: root, controllerHome: context?.controllerHome });
  const state = discovery ?? pluginStateFromGoogleAuth(config, auth!);
  return {
    schemaVersion: 1,
    manifestVersion: 1,
    revision: Math.max(1, previousRevision || 1),
    pluginId: GMAIL_PLUGIN_ID,
    provider: 'google',
    displayName: 'Gmail Assistant Plugin',
    pluginVersion: '1.0.0',
    authority: {
      strategy: 'derived',
      duplicateStateAllowed: false,
      sourceOfTruth: ['controller-home:repositories/<repoId>/plugins/config/gmail.json', 'env:FORGE_*_ACCESS_TOKEN'],
    },
    enabled: config.enabled,
    lifecycle: {
      state: state.lifecycleState,
      reason: discovery
        ? discovery.lifecycleReason
        : !config.enabled
          ? 'Gmail plugin is disabled.'
          : auth!.ready
            ? `Gmail plugin is ready via ${auth!.credentialSource}.`
            : auth!.errors[0],
    },
    health: state.health,
    permissions: gmailPermissions(discovery ? false : auth!.ready),
    capabilities: gmailCapabilities(),
    actions: gmailActions(),
    updatedAt: previousUpdatedAt ?? now(),
  };
}

export function buildGmailDiscoveryManifest(previousRevision = 0, previousUpdatedAt?: string, repoRoot?: string, context?: AssistantPluginBuildContext): AssistantPluginManifest {
  return buildGmailManifestInternal(previousRevision, previousUpdatedAt, repoRoot, context, true);
}

export function buildGmailPluginManifest(previousRevision = 0, previousUpdatedAt?: string, repoRoot?: string, context?: AssistantPluginBuildContext): AssistantPluginManifest {
  return buildGmailManifestInternal(previousRevision, previousUpdatedAt, repoRoot, context, false);
}

export async function executeGmailPluginAction(input: AssistantPluginActionExecutionInput): Promise<Record<string, unknown>> {
  const current = loadGmailPluginConfig(input.repoRoot, input);
  switch (input.actionId) {
    case 'configure': {
      const args = input.args;
      const config = saveGmailPluginConfig(input, {
        enabled: typeof args.enabled === 'boolean' ? args.enabled : current.enabled,
        provider: args.provider === 'google-workspace' ? 'google-workspace' : args.provider === 'mock' ? 'mock' : current.provider,
        accountEmail: args.clear_account_email === true ? undefined : stringValue(args.account_email) ?? current.accountEmail,
        defaultQuery: args.clear_default_query === true ? undefined : stringValue(args.default_query) ?? current.defaultQuery,
        defaultTimeoutMs: typeof args.default_timeout_ms === 'number' ? positiveNumber(args.default_timeout_ms, 30_000) : current.defaultTimeoutMs,
      });
      return {
        config,
        auth: resolveGoogleAuth('gmail', config, { repoRoot: input.repoRoot, controllerHome: input.controllerHome }),
      };
    }
    case 'import_oauth_client_secret_from_clipboard':
      return importStoredGoogleClientSecretFromClipboard('gmail');
    case 'list_messages':
      return gmailProvider(current, input.repoRoot).listMessages(input.args, current);
    case 'get_message':
      return gmailProvider(current, input.repoRoot).getMessage(input.args, current);
    case 'list_labels':
      return gmailProvider(current, input.repoRoot).listLabels(input.args, current);
    case 'get_profile':
      return gmailProvider(current, input.repoRoot).getProfile(input.args, current);
    case 'list_history':
      return gmailProvider(current, input.repoRoot).listHistory(input.args, current);
    case 'create_draft':
      return gmailProvider(current, input.repoRoot).createDraft(input.args, current);
    case 'send_message':
      return gmailProvider(current, input.repoRoot).sendMessage(input.args, current);
    case 'authorize_owner_notifications':
      return {
        authorizedMailbox: gmailAutomationMailbox(current),
        capabilityId: GMAIL_OWNER_NOTIFICATION_CAPABILITY_ID,
        scopes: ['gmail.send'],
        grantLifetimeDays: 90,
        sent: false,
      };
    case 'authorize_scheduled_gmail_automation':
      return {
        authorizedMailbox: gmailAutomationMailbox(current),
        capabilityId: GMAIL_AUTOMATION_CAPABILITY_ID,
        scopes: ['gmail.modify'],
        grantLifetimeDays: 90,
        sent: false,
        note: 'The plugin action store records the reusable grant after this explicit authorization action succeeds.',
      };
    case 'archive_scheduled_message':
      return gmailProvider(current, input.repoRoot).archiveMessage(input.args, current);
    case 'send_owner_notification': {
      const subject = stringValue(input.args.subject);
      const bodyText = stringValue(input.args.body_text);
      if (!subject || !/^\[(Forge|Gmail)\]/.test(subject)) {
        throw new AssistantPluginError('GMAIL_OWNER_NOTIFICATION_SUBJECT_INVALID', 'Owner notifications must start with [Forge] or [Gmail].', { retryable: false });
      }
      if (!bodyText) {
        throw new AssistantPluginError('GMAIL_OWNER_NOTIFICATION_BODY_REQUIRED', 'Owner notifications require plain-text body_text.', { retryable: false });
      }
      return gmailProvider(current, input.repoRoot).sendMessage({
        to: [gmailAutomationMailbox(current)],
        subject,
        body_text: bodyText,
      }, current);
    }
    case 'modify_message_labels':
      return gmailProvider(current, input.repoRoot).modifyMessageLabels(input.args, current);
    case 'archive_message':
      return gmailProvider(current, input.repoRoot).archiveMessage(input.args, current);
    case 'mark_message_read':
      return gmailProvider(current, input.repoRoot).markMessageRead(input.args, current);
    case 'mark_message_unread':
      return gmailProvider(current, input.repoRoot).markMessageUnread(input.args, current);
    case 'trash_message':
      return gmailProvider(current, input.repoRoot).trashMessage(input.args, current);
    default:
      throw new AssistantPluginError('PLUGIN_ACTION_NOT_SUPPORTED', `gmail/${input.actionId} is not supported.`, {
        retryable: false,
      });
  }
}

async function resolveGmailAutomationAuthorizationContext(input: AssistantPluginActionExecutionInput) {
  if (![
    'authorize_scheduled_gmail_automation',
    'archive_scheduled_message',
    'authorize_owner_notifications',
    'send_owner_notification',
  ].includes(input.actionId)) return undefined;

  const current = loadGmailPluginConfig(input.repoRoot, input);
  if (!current.enabled) {
    throw new AssistantPluginError('GMAIL_AUTOMATION_DISABLED', 'Enable the Gmail plugin before authorizing scheduled Gmail automation.', { retryable: false });
  }
  const configuredEmail = gmailAutomationMailbox(current);
  const profile = await gmailProvider(current, input.repoRoot).getProfile({}, current);
  const actualEmail = stringValue(profile.emailAddress)?.toLowerCase();
  if (actualEmail !== configuredEmail) {
    throw new AssistantPluginError(
      'GMAIL_AUTOMATION_MAILBOX_MISMATCH',
      'The connected Gmail profile does not match the configured Gmail accountEmail.',
      { retryable: false },
    );
  }
  return {
    target: {
      kind: 'gmail-mailbox' as const,
      id: configuredEmail,
      identityFingerprint: `gmail-profile:${configuredEmail}`,
    },
    expiresInMinutes: GMAIL_AUTOMATION_GRANT_MINUTES,
  };
}

export const gmailPluginAdapter = {
  pluginId: GMAIL_PLUGIN_ID,
  scope: 'controller' as const,
  buildDiscoveryManifest: buildGmailDiscoveryManifest,
  buildManifest: buildGmailPluginManifest,
  executeAction: executeGmailPluginAction,
  resolveAuthorizationContext: resolveGmailAutomationAuthorizationContext,
};
