import type { CapabilityRisk } from './types';

export interface RepositoryGitActionSchema {
  readOnly: boolean;
  risk: CapabilityRisk;
  argumentsSchema: Record<string, unknown>;
}

export const REPOSITORY_GIT_PATH_ACTIONS: Record<string, RepositoryGitActionSchema> = {
  stage_paths: {
    readOnly: false,
    risk: 'local_repo_write',
    argumentsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['paths'],
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string' } },
      },
    },
  },
  unstage_paths: {
    readOnly: false,
    risk: 'local_repo_write',
    argumentsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['paths'],
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string' } },
      },
    },
  },
  commit_paths: {
    readOnly: false,
    risk: 'local_repo_write',
    argumentsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['paths', 'message'],
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string' } },
        message: { type: 'string', minLength: 1 },
        staged_only: { type: 'boolean' },
      },
    },
  },
  restore_paths: {
    readOnly: false,
    risk: 'destructive',
    argumentsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['paths', 'expected_head', 'expected_branch', 'expected_patch', 'confirm_authorization'],
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: 128, items: { type: 'string' } },
        expected_head: { type: 'string', minLength: 1, maxLength: 128 },
        expected_branch: { type: 'string', minLength: 1, maxLength: 512 },
        expected_patch: { type: 'string', minLength: 1, maxLength: 524288 },
        confirm_authorization: { type: 'boolean', const: true },
      },
    },
  },
};
