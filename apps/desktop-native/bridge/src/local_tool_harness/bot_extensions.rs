use super::*;

pub(crate) fn is_bot_extension_tool(name: &str) -> bool {
    matches!(
        name,
        "forge_ext_catalog"
            | "forge_ext_query"
            | "forge_ext_invoke"
            | "forge_ext_save_component"
            | "forge_mcp_servers"
            | "forge_mcp_list_tools"
            | "forge_mcp_call_tool"
            | "forge_workflow_list"
            | "forge_workflow_get_config"
            | "forge_workflow_save_config"
            | "forge_workflow_lifecycle"
            | "forge_task_list"
            | "forge_task_admit"
            | "forge_task_revise"
            | "forge_autopilot_control"
    )
}

pub(crate) fn is_mutating_bot_extension_tool(name: &str) -> bool {
    matches!(
        name,
        "forge_mcp_call_tool"
            | "forge_ext_invoke"
            | "forge_ext_save_component"
            | "forge_workflow_save_config"
            | "forge_workflow_lifecycle"
            | "forge_task_admit"
            | "forge_task_revise"
    )
}

pub(crate) fn bot_extension_error_result(error: impl Into<String>) -> Value {
    json!({ "ok": false, "error": error.into() })
}

pub(crate) fn is_recoverable_bot_extension_runtime_error(error: &str) -> bool {
    let trimmed = error.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed == "FORGE_DESKTOP_RUNTIME_TOOL_FAILED"
        || trimmed.starts_with("FORGE_DESKTOP_RUNTIME_TOOL_FAILED:")
        || trimmed.starts_with("FORGE_DESKTOP_RUNTIME_TOOL_FAILED (")
    {
        return true;
    }
    !trimmed.starts_with("FORGE_DESKTOP_")
}

pub(crate) fn classify_bot_extension_runtime_error(error: String) -> Result<Value, String> {
    if is_recoverable_bot_extension_runtime_error(&error) {
        Ok(bot_extension_error_result(error))
    } else {
        Err(error)
    }
}

pub(crate) fn bot_extension_tool_catalog(allow_effects: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "type": "function",
            "function": {
                "name": "forge_ext_catalog",
                "description": "List installed Forge Subsystems, Components, User Plugins, and their available actions/triggerHints in Bot/Assistant mode (read-only).",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_ext_query",
                "description": "Run a read-only query action on an enabled Forge Subsystem (for example, investment-tracker -> query_recent_summary or list_entries).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "actionName": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "params": {
                            "description": "Positional array or named object parameters for the subsystem action."
                        }
                    },
                    "required": ["id", "actionName"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_ext_invoke",
                "description": "Invoke a mutating or state-updating action on an enabled Forge Subsystem (for example, recording an entry into its isolated SQLite store).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "actionName": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "params": {
                            "description": "Positional array or named object parameters for the subsystem action."
                        }
                    },
                    "required": ["id", "actionName"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_ext_save_component",
                "description": "Create or update a reusable declarative_json, mermaid, or sandboxed_web Component in the Forge Component Library.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "manifest": { "type": "object" },
                        "expectedActiveVersion": { "type": "integer", "minimum": 1 }
                    },
                    "required": ["manifest"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_mcp_servers",
                "description": "List Forge-registered external MCP servers via canonical controller.extensions (read-only).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "enabledOnly": { "type": "boolean" }
                    },
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_mcp_list_tools",
                "description": "List tools exposed by an enabled external MCP server via canonical controller.extensions (read-only).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "filter": { "type": "string", "maxLength": 160 },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                        "timeoutMs": { "type": "integer", "minimum": 250, "maximum": 120000 }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_mcp_call_tool",
                "description": "Invoke a tool on an enabled external MCP server via canonical controller.extensions. Read-only tools execute directly; mutating tools preserve the server's requireHumanConfirmationForMutations gate and require explicit user confirmation before setting humanApprovalConfirmed=true.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "toolName": { "type": "string", "minLength": 1, "maxLength": 200 },
                        "arguments": { "type": "object" },
                        "humanApprovalConfirmed": { "type": "boolean" },
                        "timeoutMs": { "type": "integer", "minimum": 250, "maximum": 120000 }
                    },
                    "required": ["id", "toolName"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_workflow_list",
                "description": "List installed Forge Workflows, their lifecycle status, configSchema, bindings, permissions, and saved config.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "project_id": { "type": "string", "minLength": 1, "maxLength": 128 }
                    },
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_workflow_get_config",
                "description": "Read a Workflow's declared configSchema, configUi, bindingsContract, permissions, and current saved config/bindings.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "workflow_id": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "project_id": { "type": "string", "minLength": 1, "maxLength": 128 }
                    },
                    "required": ["workflow_id"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_workflow_save_config",
                "description": "Update a Workflow's dynamic configuration values or connection/credential bindings (validated against its declared configSchema).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "workflow_id": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "values": { "type": "object" },
                        "bindings": { "type": "object" },
                        "project_id": { "type": "string", "minLength": 1, "maxLength": 128 }
                    },
                    "required": ["workflow_id"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_workflow_lifecycle",
                "description": "Activate or deactivate an installed Forge Workflow.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "workflow_id": { "type": "string", "minLength": 1, "maxLength": 128 },
                        "action": { "type": "string", "enum": ["activate", "deactivate"] },
                        "project_id": { "type": "string", "minLength": 1, "maxLength": 128 }
                    },
                    "required": ["workflow_id", "action"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_task_list",
                "description": "List or search existing canonical Forge Requirements (tasks) in Bot mode (read-only). Always check before admitting a new task so follow-ups reuse or revise the existing Requirement instead of creating duplicates.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "maxLength": 160 },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 }
                    },
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_task_admit",
                "description": "Admit (create or idempotently reuse) a canonical Forge Requirement for an explicit deliverable or ongoing follow-up delegation in Bot mode. Do not call for pure questions, chitchat, or read-only queries.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "requirementId": { "type": "string", "minLength": 3, "maxLength": 128 },
                        "title": { "type": "string", "minLength": 1, "maxLength": 300 },
                        "outcome": { "type": "string", "minLength": 1, "maxLength": 1500 },
                        "acceptanceCriteria": {
                            "type": "array",
                            "items": { "type": "string", "minLength": 1, "maxLength": 300 },
                            "maxItems": 20
                        },
                        "projectId": { "type": "string", "minLength": 1, "maxLength": 160 },
                        "taskStatus": { "type": "string", "enum": ["planned", "active", "waiting_for_user"] },
                        "priority": { "type": "string", "enum": ["urgent", "high", "normal", "low"] }
                    },
                    "required": ["title", "outcome"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_task_revise",
                "description": "Update an existing canonical Forge Requirement (with optimistic expectedRevision) when continuing or refining an already-admitted task.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "requirementId": { "type": "string", "minLength": 1, "maxLength": 160 },
                        "expectedRevision": { "type": "integer", "minimum": 1 },
                        "title": { "type": "string", "minLength": 1, "maxLength": 300 },
                        "outcome": { "type": "string", "minLength": 1, "maxLength": 1500 },
                        "acceptanceCriteria": {
                            "type": "array",
                            "items": { "type": "string", "minLength": 1, "maxLength": 300 },
                            "maxItems": 20
                        },
                        "taskStatus": { "type": "string", "enum": ["planned", "active", "waiting_for_user", "done", "cancelled"] },
                        "priority": { "type": "string", "enum": ["urgent", "high", "normal", "low"] }
                    },
                    "required": ["requirementId", "expectedRevision", "title", "outcome"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "forge_autopilot_control",
                "description": "Inspect or control a Requirement's Autopilot run (status is read-only; authorize/start/pause/resume/revoke mutate and require explicit user intent and authorization confirmation).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "repo_id": { "type": "string", "minLength": 1, "maxLength": 160 },
                        "checkout_id": { "type": "string", "minLength": 1, "maxLength": 160 },
                        "requirement_id": { "type": "string", "minLength": 1, "maxLength": 160 },
                        "operation": { "type": "string", "enum": ["status", "authorize", "start", "pause", "resume", "revoke"] },
                        "confirm_authorization": { "type": "boolean" },
                        "expected_requirement_revision": { "type": "integer", "minimum": 1 },
                        "model": { "type": "string", "maxLength": 128 },
                        "max_total_tokens": { "type": "integer", "minimum": 1 },
                        "max_turns": { "type": "integer", "minimum": 1 },
                        "max_tool_calls": { "type": "integer", "minimum": 1 },
                        "checkpoint_plan_ids": { "type": "array", "items": { "type": "string" } },
                        "approved_checkpoint_run_id": { "type": "string" },
                        "approved_checkpoint_plan_id": { "type": "string" },
                        "expires_in_minutes": { "type": "integer", "minimum": 1 },
                        "reason": { "type": "string", "maxLength": 500 }
                    },
                    "required": ["repo_id", "checkout_id", "requirement_id", "operation"],
                    "additionalProperties": false
                }
            }
        }),
    ];
    if !allow_effects {
        tools.retain(|tool| {
            !tool
                .pointer("/function/name")
                .and_then(Value::as_str)
                .is_some_and(is_mutating_bot_extension_tool)
        });
    }
    tools
}

pub(crate) fn take_caller_request_id(arguments: &mut Value) -> Option<String> {
    arguments
        .as_object_mut()
        .and_then(|map| map.remove("request_id"))
        .and_then(|value| {
            value
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
}

pub(crate) fn build_bot_extension_capability_envelope(
    tool_name: &str,
    mut arguments: Value,
    caller_request_id: Option<&str>,
) -> Result<Value, String> {
    let (capability_id, action) = match tool_name {
        "forge_ext_catalog" => ("controller.extensions", "catalog".to_string()),
        "forge_ext_query" => ("controller.extensions", "query_subsystem".to_string()),
        "forge_ext_invoke" => ("controller.extensions", "invoke_subsystem".to_string()),
        "forge_ext_save_component" => ("controller.extensions", "save_component".to_string()),
        "forge_mcp_servers" => ("controller.extensions", "list_mcp_servers".to_string()),
        "forge_mcp_list_tools" => ("controller.extensions", "list_mcp_tools".to_string()),
        "forge_mcp_call_tool" => ("controller.extensions", "call_mcp_tool".to_string()),
        "forge_workflow_list" => ("workflow.control", "list".to_string()),
        "forge_workflow_get_config" => ("workflow.control", "get_config".to_string()),
        "forge_workflow_save_config" => ("workflow.control", "save_config".to_string()),
        "forge_workflow_lifecycle" => {
            let act = arguments
                .as_object_mut()
                .and_then(|map| map.remove("action"))
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            if act != "activate" && act != "deactivate" {
                return Err("FORGE_DESKTOP_WORKFLOW_ACTION_UNSUPPORTED".to_string());
            }
            ("workflow.control", act)
        }
        "forge_autopilot_control" => {
            let Some(map) = arguments.as_object_mut() else {
                return Err("FORGE_DESKTOP_AUTOPILOT_ARGUMENT_REQUIRED".to_string());
            };
            let op = map
                .remove("operation")
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            if !matches!(
                op.as_str(),
                "status" | "authorize" | "start" | "pause" | "resume" | "revoke"
            ) {
                return Err("FORGE_DESKTOP_AUTOPILOT_OPERATION_UNSUPPORTED".to_string());
            }
            let non_empty = |key: &str| {
                map.get(key)
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
            };
            if !non_empty("repo_id") || !non_empty("checkout_id") || !non_empty("requirement_id") {
                return Err("FORGE_DESKTOP_AUTOPILOT_ARGUMENT_REQUIRED".to_string());
            }
            if op == "authorize"
                && !map
                    .get("expected_requirement_revision")
                    .and_then(Value::as_u64)
                    .is_some_and(|r| r > 0)
            {
                return Err(
                    "FORGE_DESKTOP_AUTOPILOT_EXPECTED_REQUIREMENT_REVISION_REQUIRED".to_string(),
                );
            }
            let repo_id = map.remove("repo_id");
            let checkout_id = map.remove("checkout_id");
            map.retain(|_, v| !v.is_null());
            let req_id = caller_request_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| request_id("bot-autopilot"));
            let mut env = json!({ "capability_id": "controller.project_semantics", "action": format!("autopilot_{op}"), "arguments": arguments, "request_id": req_id });
            if let Some(v) = repo_id {
                env["repo_id"] = v;
            }
            if let Some(v) = checkout_id {
                env["checkout_id"] = v;
            }
            return Ok(env);
        }
        _ => return Err("FORGE_DESKTOP_LOCAL_TOOL_UNSUPPORTED".to_string()),
    };
    let req_id = caller_request_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| request_id("bot-ext"));
    Ok(json!({
        "capability_id": capability_id,
        "action": action,
        "arguments": arguments,
        "request_id": req_id,
    }))
}

pub(crate) async fn run_bot_extension_tool(
    tool_name: &str,
    mut arguments: Value,
    allow_effects: bool,
) -> Result<Value, String> {
    if !allow_effects && is_mutating_bot_extension_tool(tool_name) {
        return Ok(bot_extension_error_result(
            "LOCAL_FORGE_TOOL_REQUIRES_USER_APPROVAL",
        ));
    }
    if tool_name == "forge_autopilot_control"
        && !allow_effects
        && arguments
            .get("operation")
            .and_then(Value::as_str)
            .map(str::trim)
            != Some("status")
    {
        return Ok(bot_extension_error_result(
            "LOCAL_FORGE_TOOL_REQUIRES_USER_APPROVAL",
        ));
    }
    let caller_request_id = take_caller_request_id(&mut arguments);
    if matches!(
        tool_name,
        "forge_task_list" | "forge_task_admit" | "forge_task_revise"
    ) {
        return run_bot_task_tool(tool_name, arguments, caller_request_id.as_deref()).await;
    }
    let envelope = match build_bot_extension_capability_envelope(
        tool_name,
        arguments,
        caller_request_id.as_deref(),
    ) {
        Ok(envelope) => envelope,
        Err(error) => return Ok(bot_extension_error_result(error)),
    };
    match call_runtime_tool("capability_execute", envelope).await {
        Ok(receipt) => Ok(json!({ "ok": true, "result": receipt })),
        Err(error) => classify_bot_extension_runtime_error(error),
    }
}

#[cfg(test)]
#[path = "bot_extensions_tests.rs"]
mod extra_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_extension_catalog_exposes_external_mcp_passthrough_tools() {
        for name in [
            "forge_mcp_servers",
            "forge_mcp_list_tools",
            "forge_mcp_call_tool",
        ] {
            assert!(
                is_bot_extension_tool(name),
                "expected {name} to be a bot extension tool"
            );
        }
        let catalog = bot_extension_tool_catalog(true);
        let find = |tool_name: &str| {
            catalog
                .iter()
                .find(|item| item["function"]["name"] == tool_name)
                .unwrap_or_else(|| panic!("missing tool {tool_name}"))
        };

        let servers = find("forge_mcp_servers");
        assert_eq!(
            servers["function"]["parameters"]["properties"]["enabledOnly"]["type"],
            "boolean"
        );

        let list_tools = find("forge_mcp_list_tools");
        assert_eq!(
            list_tools["function"]["parameters"]["required"],
            json!(["id"])
        );
        assert_eq!(
            list_tools["function"]["parameters"]["properties"]["timeoutMs"]["type"],
            "integer"
        );

        let call_tool = find("forge_mcp_call_tool");
        assert_eq!(
            call_tool["function"]["parameters"]["required"],
            json!(["id", "toolName"])
        );
        assert_eq!(
            call_tool["function"]["parameters"]["properties"]["humanApprovalConfirmed"]["type"],
            "boolean"
        );
        assert_eq!(
            call_tool["function"]["parameters"]["properties"]["timeoutMs"]["type"],
            "integer"
        );
    }
}
