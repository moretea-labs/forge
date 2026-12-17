use super::*;

pub(crate) async fn call_recovery_tool(name: &str, arguments: Value) -> Result<Value, String> {
    let connection = recovery_connection()?;
    call_mcp_tool(&connection.endpoint, &connection.token, name, arguments, "FORGE_DESKTOP_RECOVERY").await
}

pub(crate) fn recovery_mutation_arguments(status: &Value, action_prefix: &str) -> Result<Value, String> {
    let identity = status.get("identity").and_then(Value::as_object)
        .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_IDENTITY_UNAVAILABLE".to_string())?;
    let host = identity.get("host").and_then(Value::as_str).filter(|value| !value.is_empty())
        .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_HOST_UNAVAILABLE".to_string())?;
    let platform = identity.get("platform").and_then(Value::as_str).filter(|value| !value.is_empty())
        .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_PLATFORM_UNAVAILABLE".to_string())?;
    let controller_home = identity.get("controllerHome").and_then(Value::as_str).filter(|value| !value.is_empty())
        .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_CONTROLLER_HOME_UNAVAILABLE".to_string())?;
    let recovery_release = identity.get("recovery").and_then(Value::as_object)
        .and_then(|recovery| recovery.get("releaseRevision")).and_then(Value::as_str)
        .filter(|value| !value.is_empty()).unwrap_or("none");
    let target_runtime = identity.get("targetRuntime").and_then(Value::as_object)
        .and_then(|runtime| runtime.get("id")).and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_TARGET_RUNTIME_UNAVAILABLE".to_string())?;
    let mut arguments = json!({
        "request_id": request_id(action_prefix),
        "expected_host": host,
        "expected_platform": platform,
        "expected_controller_home": controller_home,
        "expected_recovery_release": recovery_release,
        "expected_target_runtime": target_runtime
    });
    if action_prefix == "restart-runtime" {
        let target = identity.get("targetRuntime").and_then(Value::as_object)
            .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_TARGET_RUNTIME_UNAVAILABLE".to_string())?;
        let active_release = target.get("activeReleaseId").and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_ACTIVE_RELEASE_UNAVAILABLE".to_string())?;
        let authority_revision = target.get("authorityRevision").and_then(Value::as_u64)
            .filter(|value| *value >= 1)
            .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_AUTHORITY_REVISION_UNAVAILABLE".to_string())?;
        arguments["expected_active_release_id"] = json!(active_release);
        arguments["expected_authority_revision"] = json!(authority_revision);
        if status.get("running").and_then(Value::as_bool) == Some(true)
            && status.get("ready").and_then(Value::as_bool) == Some(true) {
            let instance = status.get("snapshot").and_then(Value::as_object)
                .and_then(|snapshot| snapshot.get("runtimeInstanceId")).and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "FORGE_DESKTOP_RECOVERY_RUNTIME_INSTANCE_UNAVAILABLE".to_string())?;
            arguments["expected_runtime_instance_id"] = json!(instance);
            arguments["force_healthy_restart"] = json!(true);
        }
    }
    Ok(arguments)
}

#[tauri::command]
pub(crate) async fn read_recovery_status() -> Result<Value, String> {
    call_recovery_tool("runtime_status", json!({})).await
}

#[tauri::command]
pub(crate) async fn read_recovery_history() -> Result<Value, String> {
    call_recovery_tool("list_recovery_history", json!({ "limit": 20 })).await
}

#[tauri::command]
pub(crate) async fn verify_recovery_runtime() -> Result<Value, String> {
    call_recovery_tool("verify_stable_runtime", json!({})).await
}

#[tauri::command]
pub(crate) async fn perform_recovery_action(action: String) -> Result<Value, String> {
    let (tool, prefix) = match action.as_str() {
        "restart_runtime" => ("restart_primary_runtime", "restart-runtime"),
        "recover_runtime" => ("recover_primary_runtime", "recover-runtime"),
        _ => return Err("FORGE_DESKTOP_RECOVERY_ACTION_UNSUPPORTED".to_string()),
    };
    let status = call_recovery_tool("runtime_status", json!({})).await?;
    let arguments = recovery_mutation_arguments(&status, prefix)?;
    call_recovery_tool(tool, arguments).await
}
