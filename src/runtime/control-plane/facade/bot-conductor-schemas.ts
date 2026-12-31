const ANY_OBJECT = { type: 'object', additionalProperties: true };

export function botConductorActionSchemas(): Record<string, unknown> {
  return {
    orchestration_snapshot: {
      readOnly: true,
      risk: 'readonly',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['repo_id'],
        properties: {
          repo_id: { type: 'string', minLength: 1, maxLength: 128 },
          now: { type: 'string', maxLength: 64 },
        },
      },
    },
    list_playbooks: {
      readOnly: true,
      risk: 'readonly',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repo_id: { type: 'string', minLength: 1, maxLength: 128 },
        },
      },
    },
    upsert_playbook: {
      readOnly: false,
      risk: 'workspace_write',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['playbook_id', 'title', 'intent', 'guidance'],
        properties: {
          playbook_id: { type: 'string', minLength: 1, maxLength: 64 },
          title: { type: 'string', minLength: 1, maxLength: 120 },
          intent: { type: 'string', minLength: 1, maxLength: 400 },
          work_mode: {
            type: 'string',
            enum: [
              'discover',
              'design',
              'triage',
              'implement',
              'verify',
              'release',
              'grow_learn',
              'grow_act',
              'maintain',
              'custom',
            ],
          },
          effect_class: { type: 'string', enum: ['readonly', 'workspace_write', 'remote_write'] },
          resource_profile: { type: 'string', enum: ['heavy_local', 'light_write', 'zero_build_readonly'] },
          suitable_when: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 240 } },
          exit_evidence: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 128 } },
          parallelizable_with: { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 64 } },
          default_budget: ANY_OBJECT,
          guidance: { type: 'string', minLength: 1, maxLength: 4000 },
        },
      },
    },
    delete_playbook: {
      readOnly: false,
      risk: 'workspace_write',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['playbook_id'],
        properties: {
          playbook_id: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
    conductor_decide: {
      readOnly: false,
      risk: 'workspace_write',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['repo_id', 'summary', 'units'],
        properties: {
          repo_id: { type: 'string', minLength: 1, maxLength: 128 },
          decided_by: { type: 'string', maxLength: 128 },
          summary: { type: 'string', minLength: 1, maxLength: 1000 },
          review_outcome: { type: 'string', maxLength: 600 },
          units: {
            type: 'array',
            minItems: 1,
            maxItems: 8,
            items: ANY_OBJECT,
          },
          deferred: { type: 'array', maxItems: 16, items: ANY_OBJECT },
          now: { type: 'string', maxLength: 64 },
        },
      },
    },
    conductor_outcome: {
      readOnly: false,
      risk: 'workspace_write',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['repo_id', 'decision_id', 'verdict', 'summary'],
        properties: {
          repo_id: { type: 'string', minLength: 1, maxLength: 128 },
          decision_id: { type: 'string', minLength: 1, maxLength: 128 },
          unit_id: { type: 'string', minLength: 1, maxLength: 128 },
          verdict: { type: 'string', enum: ['delivered', 'progressed', 'no_effect', 'regressed', 'blocked'] },
          summary: { type: 'string', minLength: 1, maxLength: 1000 },
          evidence_refs: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 240 } },
          user_visible_value: { type: 'boolean' },
          now: { type: 'string', maxLength: 64 },
        },
      },
    },
    conductor_history: {
      readOnly: true,
      risk: 'readonly',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['repo_id'],
        properties: {
          repo_id: { type: 'string', minLength: 1, maxLength: 128 },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
    get_delegation_envelope: {
      readOnly: true,
      risk: 'readonly',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['repo_id'],
        properties: {
          repo_id: { type: 'string', minLength: 1, maxLength: 128 },
          now: { type: 'string', maxLength: 64 },
        },
      },
    },
    set_delegation_envelope: {
      readOnly: false,
      risk: 'workspace_write',
      argumentsSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['repo_id', 'delegation_envelope'],
        properties: {
          repo_id: { type: 'string', minLength: 1, maxLength: 128 },
          delegation_envelope: { anyOf: [ANY_OBJECT, { type: 'null' }] },
          now: { type: 'string', maxLength: 64 },
        },
      },
    },
  };
}
