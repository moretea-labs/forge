import type { McpToolDefinition } from '../../../packages/protocols/mcp/tool-contract';

export const credentialToolDefinition: McpToolDefinition = {
  name: 'rh_credential',
  description:
    'Authorize or revoke use of one Forge-managed credential reference. This tool never creates, reads, returns, or transports secret material; macOS Keychain/browser password manager remains the secret authority. Authorization is a canonical Identity AuthorizationGrant and is reused until expiry or revocation.',
  inputSchema: {
    type: 'object',
    properties: {
      operation: {
        type: 'string',
        enum: ['list', 'status', 'authorize', 'refresh', 'revoke'],
        description: 'Defaults to status.',
      },
      credential_ref: {
        type: 'string',
        description: 'Opaque stable credential binding reference. Never secret material.',
      },
      endpoint: {
        type: 'string',
        description:
          'Exact non-secret endpoint/origin bound to this credential authorization. Required for status/authorize/refresh.',
      },
      provider: {
        type: 'string',
        enum: ['api', 'browser_password_manager', 'forge_local_vault'],
        description: 'Credential provider binding. Defaults to api.',
      },
      account: {
        type: 'string',
        maxLength: 512,
        description:
          'Exact non-secret account identifier. Required when provider=browser_password_manager or forge_local_vault; stored only in the canonical Grant constraint.',
      },
      include_inactive: {
        type: 'boolean',
        description: 'Include expired or revoked grants and brokered connections in list.',
      },
      confirm_authorization: { type: 'boolean', description: 'Must be true for authorize.' },
      expires_in_minutes: {
        type: 'number',
        minimum: 1,
        description: 'Authorization TTL; canonical Grant limits apply.',
      },
      reason: { type: 'string', description: 'Optional revoke reason.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: false },
};
