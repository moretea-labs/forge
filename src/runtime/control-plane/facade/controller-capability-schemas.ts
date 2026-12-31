import { botConductorActionSchemas } from './bot-conductor-schemas';
import type { CapabilityDescriptor } from './types';

const ANY_OBJECT = { type: 'object', additionalProperties: true };

export const CONTROLLER_CAPABILITY_DESCRIPTORS: CapabilityDescriptor[] = [
  {
    capabilityId: 'controller.extensions',
    domain: 'controller',
    group: 'controller',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Manage user-scoped client presentation components, embedded subsystems, and user-authored plugins under one unified entrypoint with CAS versioning, rollback, Bot tool discovery, brokered HTTP execution, and backup/restore.',
  },
  {
    capabilityId: 'controller.backup',
    domain: 'controller',
    group: 'controller',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Inspect Controller Home data domains, export global or domain-scoped disaster-recovery backups with SHA-256 checksums, preview restore diffs, and atomically restore with pre-restore safety snapshots.',
  },
  {
    capabilityId: 'controller.credentials',
    domain: 'controller',
    group: 'controller',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Enroll, import, list, delete, unlock, and lock encrypted local vault credentials (direct input, clipboard, Keychain, Chromium SQLite, or CSV) without returning plaintext secrets.',
  },
  {
    capabilityId: 'bot.control',
    domain: 'controller',
    group: 'controller',
    operationClass: 'execute',
    risk: 'workspace_write',
    exposedVia: 'capability_execute',
    schemaExposure: 'stable_static',
    summary:
      'Opt-in runtime Bot execution profiles, optional Workflow bindings, and mechanical phase-cadence / anti-spin direction-shift sessions. Ships with zero default bots or guidance.',
  },
];

export function controllerCapabilitySchemaFor(capabilityId: string): Record<string, unknown> | undefined {
  if (capabilityId === 'controller.extensions') {
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        catalog: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        get_subsystem_ui: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        query_subsystem: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        invoke_subsystem: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        install_preset: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        save_component: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        save_subsystem: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        pin_component_as_subsystem: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        scaffold_plugin: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        save_plugin: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        query_plugin: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        invoke_plugin: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        query_bot_tool: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        invoke_bot_tool: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        extension_status: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        ingest_plugin_webhook: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        check_subsystem_permission: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        set_enabled: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        rollback_component: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        rollback_subsystem: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        rollback_plugin: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        revoke_subsystem_capabilities: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        uninstall_extension: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        export_backup: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        import_backup: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        list_mcp_servers: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        upsert_mcp_server: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        set_mcp_server_enabled: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        remove_mcp_server: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        probe_mcp_server: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        list_mcp_tools: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        call_mcp_tool: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
      },
    };
  }
  if (capabilityId === 'controller.backup') {
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        inspect: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        export: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        preview_restore: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        restore: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
      },
    };
  }
  if (capabilityId === 'controller.credentials') {
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        status: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        list_entries: { readOnly: true, risk: 'readonly', argumentsSchema: ANY_OBJECT },
        enroll: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: true,
            properties: {
              source: {
                type: 'string',
                enum: ['direct', 'clipboard', 'apple_keychain', 'browser_sqlite', 'csv_file'],
              },
              origin: { type: 'string' },
              account: { type: 'string' },
              kind: { type: 'string', enum: ['password', 'totp_seed', 'api_token'] },
              value: { type: 'string' },
              clear_clipboard: { type: 'boolean' },
              keychain_kind: { type: 'string', enum: ['internet', 'generic'] },
              service: { type: 'string' },
              server: { type: 'string' },
              browser: { type: 'string', enum: ['chrome', 'vivaldi', 'edge', 'brave', 'arc', 'auto'] },
              profile_name: { type: 'string' },
              login_data_path: { type: 'string' },
              csv_path: { type: 'string' },
              delete_source_file: { type: 'boolean' },
              authorize: { type: 'boolean' },
              credential_ref: { type: 'string' },
              expires_in_minutes: { type: 'number', minimum: 1 },
            },
          },
        },
        delete_entry: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
        unlock: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ttl_minutes: { type: 'number', minimum: 1, maximum: 60 },
            },
          },
        },
        lock: { readOnly: false, risk: 'workspace_write', argumentsSchema: ANY_OBJECT },
      },
    };
  }
  if (capabilityId === 'bot.control') {
    const idField = { type: 'string', minLength: 1, maxLength: 128 };
    const runIdField = { type: 'string', minLength: 1, maxLength: 192 };
    return {
      capabilityId,
      executeWith: 'capability_execute',
      actions: {
        list: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              tier: { type: 'string', enum: ['assistant', 'specialist'] },
              parent_bot_id: idField,
              include_archived: { type: 'boolean' },
            },
          },
        },
        get: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['bot_id'],
            properties: { bot_id: idField },
          },
        },
        upsert: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['bot_id', 'name'],
            properties: {
              bot_id: idField,
              name: { type: 'string', minLength: 1, maxLength: 160 },
              tier: { type: 'string', enum: ['assistant', 'specialist'] },
              parent_bot_id: idField,
              lifecycle: { type: 'string', enum: ['ephemeral', 'reusable', 'pinned', 'archived'] },
              ttl_hours: { type: 'integer', minimum: 1, maximum: 8760 },
              locked: { type: 'boolean' },
              evolution_policy: ANY_OBJECT,
              expected_revision: { type: 'integer', minimum: 1 },
              role_summary: { type: 'string', maxLength: 1000 },
              system_instructions: { type: 'string', maxLength: 32000 },
              default_repo_id: { type: 'string', maxLength: 128 },
              bound_workspace_ids: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 128 } },
              playbooks: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 64 } },
              workflow_id: { type: 'string', maxLength: 128 },
              cadence_policy: ANY_OBJECT,
              metadata: ANY_OBJECT,
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        set_governance: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['bot_id'],
            properties: {
              bot_id: idField,
              expected_revision: { type: 'integer', minimum: 1 },
              name: { type: 'string', minLength: 1, maxLength: 160 },
              role_summary: { type: 'string', maxLength: 1000 },
              system_instructions: { type: 'string', maxLength: 32000 },
              lifecycle: { type: 'string', enum: ['ephemeral', 'reusable', 'pinned', 'archived'] },
              ttl_hours: { type: 'integer', minimum: 1, maximum: 8760 },
              locked: { type: 'boolean' },
              evolution_policy: ANY_OBJECT,
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        delete: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['bot_id'],
            properties: { bot_id: idField, now: { type: 'string', maxLength: 64 } },
          },
        },
        spawn_specialist: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['parent_bot_id', 'specialist_id', 'requirement_id'],
            properties: {
              parent_bot_id: idField,
              parent_run_id: runIdField,
              specialist_id: idField,
              name: { type: 'string', minLength: 1, maxLength: 160 },
              role_summary: { type: 'string', maxLength: 1000 },
              system_instructions: { type: 'string', maxLength: 32000 },
              lifecycle: { type: 'string', enum: ['ephemeral', 'reusable', 'pinned', 'archived'] },
              ttl_hours: { type: 'integer', minimum: 1, maximum: 8760 },
              cadence_policy: ANY_OBJECT,
              repo_id: { type: 'string', maxLength: 128 },
              requirement_id: { type: 'string', minLength: 1, maxLength: 192 },
              allowed_paths: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 512 } },
              run_id: runIdField,
              artifacts: { type: 'object', additionalProperties: { type: 'string', maxLength: 2000 } },
              note: { type: 'string', maxLength: 1000 },
              force_takeover: { type: 'boolean' },
              stale_after_minutes: { type: 'integer', minimum: 1, maximum: 10080 },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        evolve_profile: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['bot_id', 'summary'],
            properties: {
              bot_id: idField,
              summary: { type: 'string', minLength: 1, maxLength: 1000 },
              expected_revision: { type: 'integer', minimum: 1 },
              system_instructions: { type: 'string', maxLength: 32000 },
              cadence_patch: ANY_OBJECT,
              promote_lifecycle: { type: 'string', enum: ['ephemeral', 'reusable', 'pinned', 'archived'] },
              evolution_policy: ANY_OBJECT,
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        rollback_profile: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['bot_id'],
            properties: {
              bot_id: idField,
              target_revision: { type: 'integer', minimum: 1 },
              expected_revision: { type: 'integer', minimum: 1 },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        gc_specialists: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              parent_bot_id: idField,
              archive_after_days: { type: 'integer', minimum: 1, maximum: 365 },
              dry_run: { type: 'boolean' },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        session_open: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['bot_id'],
            properties: {
              bot_id: idField,
              run_id: runIdField,
              parent_run_id: runIdField,
              repo_id: { type: 'string', maxLength: 128 },
              requirement_id: { type: 'string', minLength: 1, maxLength: 192 },
              allowed_paths: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 512 } },
              new_run: { type: 'boolean' },
              force_takeover: { type: 'boolean' },
              stale_after_minutes: { type: 'integer', minimum: 1, maximum: 10080 },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        session_directive: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['run_id'],
            properties: {
              run_id: runIdField,
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        session_checkpoint: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['run_id', 'summary'],
            properties: {
              run_id: runIdField,
              summary: { type: 'string', minLength: 1, maxLength: 4000 },
              focus_tag: { type: 'string', minLength: 1, maxLength: 128 },
              selected_requirement_id: { type: 'string', minLength: 1, maxLength: 192 },
              touched_targets: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 512 } },
              allowed_paths: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 512 } },
              closed_requirement_ids: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 128 } },
              acknowledged_steering_note_ids: {
                type: 'array',
                maxItems: 64,
                items: { type: 'string', maxLength: 128 },
              },
              evidence_refs: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 512 } },
              artifacts: { type: 'object', additionalProperties: { type: 'string', maxLength: 2000 } },
              force_shift: { type: 'boolean' },
              next_phase_id: idField,
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        session_steer: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['run_id', 'text'],
            properties: {
              run_id: runIdField,
              text: { type: 'string', minLength: 1, maxLength: 2000 },
              source: { type: 'string', enum: ['user', 'operator', 'system'] },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        session_shift: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['run_id'],
            properties: {
              run_id: runIdField,
              reason: {
                type: 'string',
                enum: [
                  'turn_budget_exhausted',
                  'time_budget_exhausted',
                  'cadence_interval_elapsed',
                  'anti_spin_triggered',
                  'schedule_tick',
                  'manual',
                ],
              },
              target_phase_id: idField,
              note: { type: 'string', maxLength: 1000 },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        session_complete: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['run_id'],
            properties: {
              run_id: runIdField,
              summary: { type: 'string', maxLength: 4000 },
              outcome: { type: 'string', enum: ['clean', 'failed', 'cancelled'] },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        list_runs: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              bot_id: idField,
              parent_run_id: runIdField,
              repo_id: { type: 'string', maxLength: 128 },
              status: { type: 'string', enum: ['active', 'completed'] },
              limit: { type: 'integer', minimum: 1, maximum: 200 },
            },
          },
        },
        list_workflow_memories: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              bot_id: idField,
              repo_id: { type: 'string', maxLength: 128 },
              workflow_id: idField,
              limit: { type: 'integer', minimum: 1, maximum: 200 },
            },
          },
        },
        get_run: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['run_id'],
            properties: { run_id: runIdField },
          },
        },
        delete_run: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['run_id'],
            properties: { run_id: runIdField },
          },
        },
        session_handoff: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['from_run_id', 'target_bot_id'],
            properties: {
              from_run_id: runIdField,
              target_bot_id: idField,
              target_run_id: runIdField,
              requirement_id: { type: 'string', minLength: 1, maxLength: 192 },
              allowed_paths: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 512 } },
              artifacts: { type: 'object', additionalProperties: { type: 'string', maxLength: 2000 } },
              note: { type: 'string', maxLength: 1000 },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        project_bots: {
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
        get_repo_policy: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['repo_id'],
            properties: {
              repo_id: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
        },
        set_repo_policy: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['repo_id', 'enforcement_mode'],
            properties: {
              repo_id: { type: 'string', minLength: 1, maxLength: 128 },
              enforcement_mode: { type: 'string', enum: ['off', 'advisory', 'strict'] },
              default_bot_id: { anyOf: [idField, { type: 'null' }] },
              release_requirement_id: { anyOf: [idField, { type: 'null' }] },
              expected_release_requirement_id: { anyOf: [idField, { type: 'null' }] },
              stage: {
                anyOf: [
                  {
                    type: 'string',
                    enum: ['build', 'harden', 'release_converge', 'discovery', 'beta_hardening', 'maintenance'],
                  },
                  { type: 'null' },
                ],
              },
              auto_transition: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
              release_submit_policy: {
                anyOf: [
                  { type: 'string', enum: ['manual_only', 'auto_testflight', 'auto_submit_patch'] },
                  { type: 'null' },
                ],
              },
              focus_scopes: {
                anyOf: [
                  { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 128 } },
                  { type: 'null' },
                ],
              },
              wip_cap: { anyOf: [{ type: 'integer', minimum: 1, maximum: 50 }, { type: 'null' }] },
              discovery_backlog_cap: { anyOf: [{ type: 'integer', minimum: 1, maximum: 50 }, { type: 'null' }] },
              journey_coverage: {
                anyOf: [
                  {
                    type: 'array',
                    maxItems: 24,
                    items: {
                      anyOf: [
                        { type: 'string', minLength: 1, maxLength: 128 },
                        {
                          type: 'object',
                          additionalProperties: false,
                          required: ['journey'],
                          properties: {
                            journey: { type: 'string', minLength: 1, maxLength: 128 },
                            label: { type: 'string', minLength: 1, maxLength: 160 },
                            lastAuditedAt: { type: 'string', maxLength: 64 },
                            lastDeliveredVersion: { type: 'string', maxLength: 64 },
                          },
                        },
                      ],
                    },
                  },
                  { type: 'null' },
                ],
              },
              stage_directive: { anyOf: [{ type: 'string', maxLength: 500 }, { type: 'null' }] },
              release_facts: {
                anyOf: [
                  {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      version: { type: 'string', maxLength: 64 },
                      build: { type: 'string', maxLength: 64 },
                      status: { type: 'string', maxLength: 64 },
                      source: { type: 'string', maxLength: 64 },
                      observedAt: { type: 'string', maxLength: 64 },
                    },
                  },
                  { type: 'null' },
                ],
              },
              delegation_envelope: { anyOf: [ANY_OBJECT, { type: 'null' }] },
              release_task_ids: { type: 'array', maxItems: 100, items: idField },
              release_bug_ids: { type: 'array', maxItems: 100, items: idField },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        reconcile_stage: {
          readOnly: false,
          risk: 'workspace_write',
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
        ...botConductorActionSchemas(),
        growth_mode: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              requested_mode: { type: 'string', enum: ['learn', 'act', 'evaluate'] },
              has_due_evaluation: { type: 'boolean' },
              allow_external_action: { type: 'boolean' },
            },
          },
        },
        growth_keywords_upsert: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['scope_id', 'keywords'],
            properties: {
              scope_id: { type: 'string', minLength: 1, maxLength: 128 },
              keywords: {
                type: 'array',
                minItems: 1,
                maxItems: 200,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['keyword', 'storefront'],
                  properties: {
                    keyword: { type: 'string', minLength: 1, maxLength: 160 },
                    storefront: { type: 'string', minLength: 2, maxLength: 16 },
                    locale: { type: 'string', maxLength: 32 },
                    cluster: { type: 'string', maxLength: 64 },
                    status: { type: 'string', enum: ['active', 'paused'] },
                  },
                },
              },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        growth_ranks_record: {
          readOnly: false,
          risk: 'workspace_write',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['scope_id', 'snapshots'],
            properties: {
              scope_id: { type: 'string', minLength: 1, maxLength: 128 },
              snapshots: {
                type: 'array',
                minItems: 1,
                maxItems: 500,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['keyword', 'storefront', 'observed_date', 'app_id', 'rank'],
                  properties: {
                    keyword: { type: 'string', minLength: 1, maxLength: 160 },
                    storefront: { type: 'string', minLength: 2, maxLength: 16 },
                    observed_date: { type: 'string', minLength: 10, maxLength: 32 },
                    app_id: { type: 'string', minLength: 1, maxLength: 128 },
                    rank: { type: 'integer', minimum: 1, maximum: 500 },
                    is_own_app: { type: 'boolean' },
                    source: { type: 'string', maxLength: 64 },
                    title_snippet: { type: 'string', maxLength: 160 },
                  },
                },
              },
              now: { type: 'string', maxLength: 64 },
            },
          },
        },
        growth_rank_history: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['scope_id', 'storefront', 'keyword'],
            properties: {
              scope_id: { type: 'string', minLength: 1, maxLength: 128 },
              storefront: { type: 'string', minLength: 2, maxLength: 16 },
              keyword: { type: 'string', minLength: 1, maxLength: 160 },
              limit_days: { type: 'integer', minimum: 1, maximum: 365 },
            },
          },
        },
        growth_competitor_keywords: {
          readOnly: true,
          risk: 'readonly',
          argumentsSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['scope_id', 'storefront'],
            properties: {
              scope_id: { type: 'string', minLength: 1, maxLength: 128 },
              storefront: { type: 'string', minLength: 2, maxLength: 16 },
              competitor_app_id: { type: 'string', minLength: 1, maxLength: 128 },
              since_date: { type: 'string', minLength: 10, maxLength: 32 },
              top_rank_cutoff: { type: 'integer', minimum: 1, maximum: 200 },
              limit_competitors: { type: 'integer', minimum: 1, maximum: 50 },
              limit_keywords: { type: 'integer', minimum: 1, maximum: 100 },
            },
          },
        },
      },
    };
  }
  return undefined;
}
