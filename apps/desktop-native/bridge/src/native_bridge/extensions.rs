use super::{call_runtime_tool, request_id, required_bounded};
use serde_json::{json, Value};

pub(super) async fn dispatch(operation: &str, args: &Value) -> Result<Value, String> {
    match operation {
        "ext_catalog" => {
            let arguments = if let Some(origin) = args.get("componentPreviewRequest") {
                let index = origin
                    .get("blockIndex")
                    .and_then(Value::as_u64)
                    .filter(|value| *value <= 100_000)
                    .ok_or("FORGE_NATIVE_COMPONENT_BLOCK_INDEX_INVALID")?;
                json!({
                    "componentPreviewRequest": {
                        "messageId": required_bounded(origin, "messageId", 160)?,
                        "blockIndex": index,
                        "componentId": required_bounded(origin, "componentId", 64)?,
                        "structuredBlockKind": required_bounded(origin, "structuredBlockKind", 32)?
                    }
                })
            } else {
                json!({})
            };
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.extensions",
                    "action": "catalog",
                    "arguments": arguments,
                    "request_id": request_id("native-ext-catalog")
                }),
            )
            .await
        }
        "ext_subsystem_ui" => {
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.extensions",
                    "action": "get_subsystem_ui",
                    "arguments": args,
                    "request_id": request_id("native-ext-subsystem-ui")
                }),
            )
            .await
        }
        "ext_invoke" => {
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.extensions",
                    "action": "invoke_subsystem",
                    "arguments": args,
                    "request_id": request_id("native-ext-invoke")
                }),
            )
            .await
        }
        "ext_mcp_read" => {
            let ext_action = required_bounded(args, "action", 64)?;
            match ext_action.as_str() {
                "list_mcp_servers" | "probe_mcp_server" | "list_mcp_tools" => {
                    call_runtime_tool(
                        "capability_execute",
                        json!({
                            "capability_id": "controller.extensions",
                            "action": ext_action,
                            "arguments": args,
                            "request_id": request_id("native-ext-mcp-read")
                        }),
                    )
                    .await
                }
                _ => Err("FORGE_NATIVE_BRIDGE_EXT_MCP_READ_UNSUPPORTED".into()),
            }
        }
        "ext_mutate_def" => {
            let ext_action = required_bounded(args, "action", 64)?;
            match ext_action.as_str() {
                "save_component"
                | "save_subsystem"
                | "save_plugin"
                | "pin_component_as_subsystem"
                | "set_enabled"
                | "rollback_component"
                | "rollback_subsystem"
                | "rollback_plugin"
                | "revoke_subsystem_capabilities"
                | "uninstall_extension"
                | "install_preset"
                | "upsert_mcp_server"
                | "set_mcp_server_enabled"
                | "remove_mcp_server" => {
                    call_runtime_tool(
                        "capability_execute",
                        json!({
                            "capability_id": "controller.extensions",
                            "action": ext_action,
                            "arguments": args,
                            "request_id": request_id("native-ext-mutate")
                        }),
                    )
                    .await
                }
                _ => Err("FORGE_NATIVE_BRIDGE_EXT_MUTATION_UNSUPPORTED".into()),
            }
        }
        "ext_backup" => {
            let ext_action = required_bounded(args, "action", 64)?;
            match ext_action.as_str() {
                "export_backup" | "import_backup" => {
                    call_runtime_tool(
                        "capability_execute",
                        json!({
                            "capability_id": "controller.extensions",
                            "action": ext_action,
                            "arguments": args,
                            "request_id": request_id("native-ext-backup")
                        }),
                    )
                    .await
                }
                _ => Err("FORGE_NATIVE_BRIDGE_EXT_BACKUP_UNSUPPORTED".into()),
            }
        }
        "global_backup" => {
            let backup_action = required_bounded(args, "action", 64)?;
            match backup_action.as_str() {
                "inspect" | "export" | "preview_restore" | "restore" => {
                    call_runtime_tool(
                        "capability_execute",
                        json!({
                            "capability_id": "controller.backup",
                            "action": backup_action,
                            "arguments": args,
                            "request_id": request_id("native-global-backup")
                        }),
                    )
                    .await
                }
                _ => Err("FORGE_NATIVE_BRIDGE_GLOBAL_BACKUP_UNSUPPORTED".into()),
            }
        }
        _ => Err("FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED".into()),
    }
}
