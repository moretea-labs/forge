import type {
  AssistantPluginActionDescriptor,
  AssistantPluginCapability,
  AssistantPluginHealth,
  AssistantPluginManifest,
  AssistantPluginPermissionScope,
} from '../types';
import { hasMailKeychainSecret, MAIL_KEYCHAIN_SERVICE } from './credentials';
export interface MailManifestConfig {
  enabled: boolean;
  accounts: ReadonlyArray<{ email: string }>;
}

export const MAIL_PLUGIN_ID = 'mail';

function now(): string {
  return new Date().toISOString();
}

function permissions(ready: boolean): AssistantPluginPermissionScope[] {
  return [
    { scope: 'mail.read', mode: 'read', required: true, granted: ready, description: 'Read mailboxes, message headers, bodies, and attachments via IMAP.' },
    { scope: 'mail.watch', mode: 'read', required: false, granted: ready, description: 'Incrementally poll mailboxes and emit Forge mail watch events.' },
    { scope: 'mail.send', mode: 'write', required: false, granted: ready, description: 'Send or reply to email messages via SMTP after explicit confirmation.' },
  ];
}

function capabilities(): AssistantPluginCapability[] {
  return [
    {
      capabilityId: 'mail-read',
      title: 'Read & Search Mail (IMAP / QQ Mail)',
      description: 'List accounts, search messages, read full messages, and download attachments via native IMAP.',
      scopes: ['mail.read'],
      actions: ['list_accounts', 'list_messages', 'get_message', 'download_attachment'],
    },
    {
      capabilityId: 'mail-watch',
      title: 'Monitor & Poll Mail Watch Rules',
      description: 'Configure sender/subject watch rules and incrementally ingest Apple/ASC mail events into Forge.',
      scopes: ['mail.watch'],
      actions: ['watch_configure', 'watch_poll'],
    },
    {
      capabilityId: 'mail-send',
      title: 'Send & Reply to Mail (SMTP)',
      description: 'Send or reply to email messages with optional attachments via SMTP TLS after confirmation.',
      scopes: ['mail.send'],
      actions: ['send_message'],
    },
    {
      capabilityId: 'mail-configure',
      title: 'Configure Mail Accounts & Setup Guide',
      description: 'Configure QQ Mail or generic IMAP/SMTP accounts in macOS Keychain and return browser/computer setup guidance.',
      scopes: ['mail.read'],
      actions: ['configure_account', 'setup_guide'],
    },
  ];
}

export function buildMailActions(): AssistantPluginActionDescriptor[] {
  return [
    {
      actionId: 'list_accounts',
      title: 'List configured mail accounts',
      description: 'List configured first-party IMAP/SMTP mail accounts, credential readiness (never returning secrets), and watch cursors.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['mail.read'],
      resourceClaims: [],
      argumentsSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      actionId: 'configure_account',
      title: 'Configure mail account',
      description: 'Add or update an IMAP/SMTP mail account (auto-detects QQ Mail preset), store its authorization code in macOS Keychain, and optionally verify IMAP connectivity.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 25_000,
      cancellable: true,
      idempotent: true,
      scopes: ['mail.read'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', description: 'Email address (e.g. 2583427929@qq.com).' },
          display_name: { type: 'string' },
          provider: { type: 'string', enum: ['qq_imap_smtp', 'imap_smtp'] },
          imap_host: { type: 'string' },
          imap_port: { type: 'number' },
          smtp_host: { type: 'string' },
          smtp_port: { type: 'number' },
          mailbox: { type: 'string', description: 'Default mailbox (defaults to INBOX).' },
          is_default: { type: 'boolean' },
          auth_code: { type: 'string', description: 'IMAP/SMTP authorization code or app password; written directly to macOS Keychain and never stored in config.' },
          verify: { type: 'boolean', description: 'Verify live IMAP login after saving (default true when auth_code is provided).' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'list_messages',
      title: 'List or search mail messages',
      description: 'List or filter recent messages from an IMAP mailbox with automatic Apple/ASC classification.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 25_000,
      cancellable: true,
      idempotent: true,
      scopes: ['mail.read'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: 'Account email; defaults to the primary configured account.' },
          mailbox: { type: 'string', description: 'IMAP mailbox name (default INBOX).' },
          limit: { type: 'number', minimum: 1, maximum: 50 },
          unseen_only: { type: 'boolean' },
          since_uid: { type: 'number' },
          sender: { type: 'string' },
          subject: { type: 'string' },
          query: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'get_message',
      title: 'Get full mail message',
      description: 'Fetch and parse one full email message by IMAP UID including decoded text/HTML body and attachment list.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 25_000,
      cancellable: true,
      idempotent: true,
      scopes: ['mail.read'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        required: ['uid'],
        properties: {
          account: { type: 'string' },
          mailbox: { type: 'string' },
          uid: { type: 'number' },
          include_html: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'download_attachment',
      title: 'Download mail attachment',
      description: 'Download one attachment from an email message by UID and attachment index or filename to disk.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['mail.read'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        required: ['uid'],
        properties: {
          account: { type: 'string' },
          mailbox: { type: 'string' },
          uid: { type: 'number' },
          attachment_index: { type: 'number' },
          filename: { type: 'string' },
          output_path: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'send_message',
      title: 'Send or reply to email via SMTP',
      description: 'Send one email or reply (with optional local file attachments) via SMTP TLS after explicit strong confirmation.',
      readOnly: false,
      risk: 'remote_write',
      confirmation: 'strong_confirmation',
      defaultTimeoutMs: 30_000,
      cancellable: false,
      idempotent: false,
      scopes: ['mail.send'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        required: ['to', 'subject'],
        properties: {
          account: { type: 'string' },
          to: { type: 'array', items: { type: 'string' }, minItems: 1 },
          cc: { type: 'array', items: { type: 'string' } },
          bcc: { type: 'array', items: { type: 'string' } },
          subject: { type: 'string' },
          text: { type: 'string' },
          html: { type: 'string' },
          in_reply_to: { type: 'string' },
          references: { type: 'string' },
          attachments: {
            type: 'array',
            items: {
              type: 'object',
              required: ['path'],
              properties: {
                path: { type: 'string' },
                filename: { type: 'string' },
                content_type: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'watch_configure',
      title: 'Configure mail watch rules',
      description: 'Create or update declarative watch rules (sender/subject filters) used by plugin.mail.watch_poll.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'authorization',
      defaultTimeoutMs: 10_000,
      cancellable: true,
      idempotent: true,
      scopes: ['mail.watch'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        required: ['rule_id', 'name'],
        properties: {
          rule_id: { type: 'string' },
          name: { type: 'string' },
          account: { type: 'string' },
          mailbox: { type: 'string' },
          sender_contains: { type: 'array', items: { type: 'string' } },
          subject_contains: { type: 'array', items: { type: 'string' } },
          enabled: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'watch_poll',
      title: 'Poll mailbox for watched mail events',
      description: 'Incrementally fetch new messages since last UID cursor, match active watch rules, classify Apple/ASC emails, and ingest Event Envelopes into Forge.',
      readOnly: false,
      risk: 'workspace_write',
      confirmation: 'none',
      defaultTimeoutMs: 30_000,
      cancellable: true,
      idempotent: true,
      scopes: ['mail.watch'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        properties: {
          account: { type: 'string' },
          mailbox: { type: 'string' },
          limit: { type: 'number', minimum: 1, maximum: 50 },
          dry_run: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    {
      actionId: 'setup_guide',
      title: 'Get browser/computer bootstrap guide for mail setup',
      description: 'Return the exact browser/computer automation steps to obtain an IMAP/SMTP authorization code (e.g. QQ Mail) and store it into Forge Keychain.',
      readOnly: true,
      risk: 'readonly',
      confirmation: 'none',
      defaultTimeoutMs: 5_000,
      cancellable: true,
      idempotent: true,
      scopes: ['mail.read'],
      resourceClaims: [],
      argumentsSchema: {
        type: 'object',
        properties: {
          provider: { type: 'string', enum: ['qq_imap_smtp', 'imap_smtp'] },
          email: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  ];
}

function buildHealth(config: MailManifestConfig, probed: boolean): AssistantPluginHealth {
  if (!config.enabled) {
    return {
      state: 'disabled',
      checkedAt: now(),
      ready: false,
      probed,
      errors: [],
      warnings: ['First-party mail plugin is disabled.'],
    };
  }
  if (!probed) {
    return {
      state: 'degraded',
      checkedAt: now(),
      ready: false,
      probed: false,
      errors: [],
      warnings: ['Discovery-only mail manifest; live Keychain/IMAP readiness is verified on demand.'],
      details: { discoveryOnly: true, readinessDeferred: true, accountCount: config.accounts.length },
    };
  }
  const readyAccounts = config.accounts.filter((acc) => hasMailKeychainSecret(acc.email));
  const ready = readyAccounts.length > 0;
  return {
    state: ready ? 'ready' : 'degraded',
    checkedAt: now(),
    ready,
    probed: true,
    errors: [],
    warnings: ready
      ? []
      : ['No mail account with a Keychain authorization code is configured yet. Call plugin.mail.configure_account or plugin.mail.setup_guide.'],
    details: { configuredAccounts: config.accounts.length, readyAccounts: readyAccounts.length },
  };
}

export function buildMailManifestFromConfig(
  config: MailManifestConfig,
  opts: { previousRevision: number; previousUpdatedAt?: string; probed: boolean },
): AssistantPluginManifest {
  const pluginHealth = buildHealth(config, opts.probed);
  return {
    schemaVersion: 1,
    manifestVersion: 1,
    revision: Math.max(1, opts.previousRevision || 1),
    pluginId: MAIL_PLUGIN_ID,
    provider: 'forge-mail',
    displayName: 'Forge Mail Plugin (IMAP/SMTP)',
    pluginVersion: '1.0.0',
    authority: {
      strategy: 'derived',
      duplicateStateAllowed: false,
      sourceOfTruth: [
        'controller-home:plugins/config/mail.json',
        `macos-keychain:${MAIL_KEYCHAIN_SERVICE}`,
      ],
    },
    enabled: config.enabled,
    lifecycle: {
      state: config.enabled ? 'enabled' : 'disabled',
      reason: !config.enabled
        ? 'First-party mail plugin is disabled.'
        : opts.probed
          ? pluginHealth.ready
            ? 'First-party IMAP/SMTP mail plugin is ready.'
            : 'First-party mail plugin is enabled; configure an account authorization code to activate live IMAP/SMTP.'
          : 'Discovery-only Forge Mail manifest; Keychain and IMAP readiness are verified on demand.',
    },
    health: pluginHealth,
    permissions: permissions(opts.probed ? pluginHealth.ready : false),
    capabilities: capabilities(),
    actions: buildMailActions(),
    updatedAt: opts.previousUpdatedAt ?? now(),
  };
}
