use super::*;

pub(crate) fn is_bot_extension_tool(name: &str) -> bool {
    matches!(
        name,
        "forge_ext_catalog"
            | "forge_ext_query"
            | "forge_ext_invoke"
            | "forge_ext_save_component"
            | "forge_workflow_list"
            | "forge_workflow_get_config"
            | "forge_workflow_save_config"
            | "forge_workflow_lifecycle"
            | "forge_task_list"
            | "forge_task_admit"
            | "forge_task_revise"
    )
}

pub(crate) fn bot_extension_tool_catalog() -> Vec<Value> {
    vec![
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
    ]
}


pub(crate) async fn run_bot_extension_tool(tool_name: &str, mut arguments: Value) -> Result<Value, String> {
    if matches!(tool_name, "forge_task_list" | "forge_task_admit" | "forge_task_revise") {
        return run_bot_task_tool(tool_name, arguments).await;
    }
    let (capability_id, action) = match tool_name {
        "forge_ext_catalog" => ("controller.extensions", "catalog".to_string()),
        "forge_ext_query" => ("controller.extensions", "query_subsystem".to_string()),
        "forge_ext_invoke" => ("controller.extensions", "invoke_subsystem".to_string()),
        "forge_ext_save_component" => ("controller.extensions", "save_component".to_string()),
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
        _ => return Err("FORGE_DESKTOP_LOCAL_TOOL_UNSUPPORTED".to_string()),
    };
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let req_id = format!("bot-ext-{}-{nonce}", std::process::id());
    let receipt = call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": capability_id,
            "action": action,
            "arguments": arguments,
            "request_id": req_id,
        }),
    )
    .await?;
    Ok(json!({ "ok": true, "result": receipt }))
}

