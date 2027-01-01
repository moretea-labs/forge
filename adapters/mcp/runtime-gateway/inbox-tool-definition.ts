import type { McpToolDefinition } from '../../../packages/protocols/mcp/tool-contract';

export function buildRhInboxToolDefinition(
  repoId: { type: string; description: string },
  definition: (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required?: string[],
    readOnly?: boolean,
  ) => McpToolDefinition,
): McpToolDefinition {
  return definition(
    'rh_inbox',
    'Preferred ChatGPT facade: instance-level UserRequest inbox for genuine human actions/decisions. Repository-scoped handoff_id remains a legacy compatibility lookup.',
    {
      repo_id: {
        ...repoId,
        description: 'Optional legacy repository context. Omit for canonical instance-level UserRequest operations.',
      },
      scope: {
        type: 'string',
        enum: ['all', 'global'],
        description:
          'List-only scope filter. global returns only unscoped instance-level UserRequests; omit/all preserves the existing canonical list.',
      },
      operation: {
        type: 'string',
        enum: ['list', 'get', 'ack', 'accept', 'resolve', 'dismiss', 'create'],
        description: 'Defaults to list (pending).',
      },
      user_request_id: {
        type: 'string',
        description:
          'Canonical instance-level UserRequest id (preferred for get/ack/accept/resolve/dismiss and optional explicit id on create).',
      },
      handoff_id: {
        type: 'string',
        description: 'Canonical UserRequest id or legacy compatibility handoff_id alias.',
      },
      request_id: {
        type: 'string',
        description:
          'Idempotency key for retry deduplication only (never selects a UserRequest; pass user_request_id or handoff_id).',
      },
      title: { type: 'string' },
      reason: { type: 'string' },
      summary: { type: 'string' },
      recommended_decision: { type: 'string' },
      recommended_prompt: { type: 'string' },
      action_required: {
        type: 'string',
        enum: ['login', 'grant_permission', 'confirm_destructive', 'product_decision'],
      },
      request_kind: { type: 'string', enum: ['user_action_request', 'user_decision_request'] },
      root_cause_key: { type: 'string' },
      decision: { type: 'string', description: 'Recorded on resolve/dismiss.' },
      resolver: { type: 'string', description: 'Who resolved or dismissed the handoff.' },
      detail_level: { type: 'string', enum: ['summary', 'detail'] },
      limit: { type: 'number' },
    },
  );
}
