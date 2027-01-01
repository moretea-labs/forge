export function workflowControlCapabilitySchema(): Record<string, unknown> {
  const scopeProperties = {
    project_id: { type: 'string', minLength: 1, maxLength: 128 },
  };
  return {
    capabilityId: 'workflow.control',
    executeWith: 'capability_execute',
    actions: {
      list: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: { type: 'object', additionalProperties: false, properties: scopeProperties },
      },
      get: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
      prepare: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id', 'origin_kind'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            origin_kind: { type: 'string', enum: ['user', 'event', 'model', 'plugin', 'workflow', 'system'] },
            origin_id: { type: 'string', minLength: 1, maxLength: 256 },
            inputs: { type: 'object', additionalProperties: true },
          },
        },
      },
      preview: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            inputs: { type: 'object', additionalProperties: true },
          },
        },
      },
      authoring_preflight: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['proposal'],
          properties: { proposal: { type: 'object', additionalProperties: true } },
        },
      },
      install: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['proposal'],
          properties: { proposal: { type: 'object', additionalProperties: true } },
        },
      },
      resume_due: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            now: { type: 'string', minLength: 1, maxLength: 64 },
            limit: { type: 'number', minimum: 1, maximum: 1000 },
          },
        },
      },
      execute: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id', 'run_id', 'origin_kind'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            run_id: { type: 'string', minLength: 1, maxLength: 256 },
            requirement_id: { type: 'string', minLength: 1, maxLength: 256 },
            origin_kind: { type: 'string', enum: ['user', 'event', 'model', 'plugin', 'workflow', 'system'] },
            origin_id: { type: 'string', minLength: 1, maxLength: 256 },
            inputs: { type: 'object', additionalProperties: true },
            timeout_ms: { type: 'number', minimum: 100, maximum: 86400000 },
          },
        },
      },
      reconcile: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id', 'run_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            run_id: { type: 'string', minLength: 1, maxLength: 256 },
            reconciliation_request_id: { type: 'string', minLength: 1, maxLength: 256 },
            requirement_id: { type: 'string', minLength: 1, maxLength: 256 },
            inputs: { type: 'object', additionalProperties: true },
            timeout_ms: { type: 'number', minimum: 100, maximum: 86400000 },
          },
        },
      },
      activate: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            expected_revision: { type: 'number', minimum: 1 },
          },
        },
      },
      deactivate: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            expected_revision: { type: 'number', minimum: 1 },
          },
        },
      },
      install_package: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['bundle'],
          properties: {
            ...scopeProperties,
            bundle: { type: 'object', additionalProperties: true },
          },
        },
      },
      update_package: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id', 'bundle'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            bundle: { type: 'object', additionalProperties: true },
            expected_revision: { type: 'number', minimum: 1 },
          },
        },
      },
      uninstall: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            expected_revision: { type: 'number', minimum: 1 },
          },
        },
      },
      export_package: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            metadata: { type: 'object', additionalProperties: true },
          },
        },
      },
      get_config: {
        readOnly: true,
        risk: 'readonly',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
      sync_first_party: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            reinstall_uninstalled: { type: 'boolean' },
          },
        },
      },
      save_config: {
        readOnly: false,
        risk: 'workspace_write',
        argumentsSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['workflow_id'],
          properties: {
            ...scopeProperties,
            workflow_id: { type: 'string', minLength: 1, maxLength: 128 },
            values: { type: 'object', additionalProperties: true },
            bindings: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
  };
}
