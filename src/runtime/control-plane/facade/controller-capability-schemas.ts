const ANY_OBJECT = { type: 'object', additionalProperties: true };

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
  return undefined;
}
