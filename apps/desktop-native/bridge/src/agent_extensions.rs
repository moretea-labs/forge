use super::*;

pub(crate) async fn read_agent_profile_with_host<H: LocalApiHost + Sync>(
    host: &H,
    repo_id: String,
    checkout_id: Option<String>,
    profile_id: String,
) -> Result<Value, String> {
    let valid_profile_id = profile_id.starts_with("agent-profile:")
        && profile_id.len() == 38
        && profile_id.as_bytes()[14..].iter().all(|byte| {
            matches!(byte, b'0'..=b'9' | b'a'..=b'f')
        });
    if repo_id.trim().is_empty() || repo_id.len() > 256 || !valid_profile_id {
        return Err("FORGE_DESKTOP_AGENT_PROFILE_ARGUMENT_INVALID".into());
    }
    let mut session = None;
    let response = run_local_forge_tool_scoped(
        host, &mut session, repo_id, checkout_id,
        "desktop-agent-profile-context".into(),
        "forge_extensions".into(),
        json!({ "selected_agent_profile_id": profile_id }),
        false, true,
    ).await?;
    response.get("result").cloned()
        .ok_or_else(|| "FORGE_DESKTOP_AGENT_PROFILE_RESULT_INVALID".to_string())
}

#[tauri::command]
pub(crate) async fn read_agent_profile(
    app: tauri::AppHandle,
    repo_id: String,
    checkout_id: Option<String>,
    profile_id: String,
) -> Result<Value, String> {
    let host = TauriLocalApiHost {
        app,
        sequence: std::sync::atomic::AtomicU64::new(0),
    };
    read_agent_profile_with_host(&host, repo_id, checkout_id, profile_id).await
}

pub(crate) async fn read_invoked_agent_command_with_host<H: LocalApiHost + Sync>(
    host: &H,
    repo_id: String,
    checkout_id: Option<String>,
    command_name: String,
    invocation_arguments: String,
) -> Result<Value, String> {
    let command_name = command_name.trim().to_string();
    let valid_name = command_name.len() >= 2
        && command_name.len() <= 160
        && command_name.starts_with('/')
        && command_name.as_bytes()[1..].iter().all(|byte| {
            matches!(byte,
                b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9'
                | b'.' | b'_' | b'/' | b'-')
        })
        && command_name[1..].split('/').all(|segment| !segment.is_empty() && segment != "..");
    if repo_id.trim().is_empty() || repo_id.len() > 256 || !valid_name
        || invocation_arguments.len() > 16 * 1024
    {
        return Err("FORGE_DESKTOP_AGENT_COMMAND_ARGUMENT_INVALID".into());
    }
    let mut session = None;
    let response = run_local_forge_tool_scoped(
        host, &mut session, repo_id, checkout_id,
        "desktop-invoked-agent-command".into(),
        "forge_extensions".into(),
        json!({
            "invoked_command": {
                "name": command_name,
                "arguments": invocation_arguments,
            }
        }),
        false, true,
    ).await?;
    response.get("result").cloned()
        .ok_or_else(|| "FORGE_DESKTOP_AGENT_COMMAND_RESULT_INVALID".to_string())
}

#[tauri::command]
pub(crate) async fn read_invoked_agent_command(
    app: tauri::AppHandle,
    repo_id: String,
    checkout_id: Option<String>,
    command_name: String,
    invocation_arguments: String,
) -> Result<Value, String> {
    let host = TauriLocalApiHost {
        app,
        sequence: std::sync::atomic::AtomicU64::new(0),
    };
    read_invoked_agent_command_with_host(&host, repo_id, checkout_id, command_name, invocation_arguments).await
}

pub(crate) async fn read_selected_agent_skills_with_host<H: LocalApiHost + Sync>(
    host: &H,
    repo_id: String,
    checkout_id: Option<String>,
    skill_ids: Vec<String>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() || repo_id.len() > 256 || skill_ids.len() > 4
        || skill_ids.iter().any(|value| {
            !value.starts_with("skill:")
                || value.len() != 30
                || !value.as_bytes()[6..].iter().all(|byte| {
                    matches!(byte, b'0'..=b'9' | b'a'..=b'f')
                })
        })
    {
        return Err("FORGE_DESKTOP_SELECTED_SKILLS_ARGUMENT_INVALID".into());
    }
    let mut session = None;
    let response = run_local_forge_tool_scoped(
        host, &mut session, repo_id, checkout_id,
        "desktop-selected-skill-context".into(),
        "forge_extensions".into(),
        json!({ "selected_skill_ids": skill_ids }), false, true,
    ).await?;
    response.get("result").cloned()
        .ok_or_else(|| "FORGE_DESKTOP_SELECTED_SKILLS_RESULT_INVALID".to_string())
}

#[tauri::command]
pub(crate) async fn read_selected_agent_skills(
    app: tauri::AppHandle,
    repo_id: String,
    checkout_id: Option<String>,
    skill_ids: Vec<String>,
) -> Result<Value, String> {
    let host = TauriLocalApiHost {
        app,
        sequence: std::sync::atomic::AtomicU64::new(0),
    };
    read_selected_agent_skills_with_host(&host, repo_id, checkout_id, skill_ids).await
}

pub(crate) async fn read_agent_extensions_with_host<H: LocalApiHost + Sync>(
    host: &H,
    repo_id: String,
    checkout_id: Option<String>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() || repo_id.len() > 256 {
        return Err("FORGE_DESKTOP_AGENT_EXTENSIONS_ARGUMENT_INVALID".into());
    }
    let mut session = None;
    let response = run_local_forge_tool(
        host,
        &mut session,
        repo_id,
        checkout_id,
        "desktop-agent-extension-inventory".into(),
        "forge_extensions".into(),
        json!({}),
        false,
    ).await?;
    response.get("result").cloned()
        .ok_or_else(|| "FORGE_DESKTOP_AGENT_EXTENSIONS_RESULT_INVALID".to_string())
}

#[tauri::command]
pub(crate) async fn read_agent_extensions(
    app: tauri::AppHandle,
    repo_id: String,
    checkout_id: Option<String>,
) -> Result<Value, String> {
    let host = TauriLocalApiHost {
        app,
        sequence: std::sync::atomic::AtomicU64::new(0),
    };
    read_agent_extensions_with_host(&host, repo_id, checkout_id).await
}

#[tauri::command]
pub(crate) async fn read_plugin_management() -> Result<Value, String> {
    call_runtime_tool("capability_execute", json!({
        "capability_id": "controller.plugins",
        "action": "get",
        "arguments": {},
        "request_id": request_id("plugin-management-read")
    })).await
}

#[tauri::command]
pub(crate) async fn read_tool_surface(repo_id: Option<String>, _checkout_id: Option<String>) -> Result<Value, String> {
    let base_request = json!({
        "operation": "get",
        "detail_level": "detail"
    });
    let raw = if let Some(repo_id) = repo_id.filter(|value| !value.trim().is_empty()) {
        let mut scoped_request = base_request.clone();
        scoped_request["repo_id"] = Value::String(repo_id);
        match call_runtime_tool("rh_status", scoped_request).await {
            Ok(value) => value,
            Err(_) => call_runtime_tool("rh_status", base_request).await?,
        }
    } else {
        call_runtime_tool("rh_status", base_request).await?
    };
    let data = raw.get("data").unwrap_or(&raw);
    let surface_status = data.get("toolSurfaceStatus");
    let actual_count = surface_status
        .and_then(|v| v.get("actualToolCount"))
        .and_then(Value::as_u64)
        .or_else(|| data.get("toolSurface").and_then(Value::as_array).map(|a| a.len() as u64))
        .unwrap_or(0);
    let capability_count = data.get("capabilityCount").and_then(Value::as_u64).unwrap_or(0);
    let version = data
        .get("runtimeGeneration")
        .and_then(|v| v.get("revision"))
        .and_then(Value::as_u64)
        .map(|r| format!("rev-{r}"))
        .or_else(|| raw.get("version").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| "canonical".to_string());
    let fingerprint = surface_status
        .and_then(|v| v.get("fingerprint"))
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(json!({
        "toolSurface": "forge_canonical",
        "version": version,
        "toolSurfaceFingerprint": fingerprint,
        "toolArchitecture": {
            "capabilityDescriptorCount": capability_count
        },
        "toolExposure": {
            "exposedToolCount": actual_count
        },
        "staleConnector": false
    }))
}

#[tauri::command]
pub(crate) async fn install_official_plugin(plugin_id: String) -> Result<Value, String> {
    if plugin_id.is_empty() || plugin_id.len() > 64
        || !plugin_id.chars().all(|character| character.is_ascii_lowercase() || character.is_ascii_digit() || character == '_') {
        return Err("FORGE_DESKTOP_PLUGIN_ID_INVALID".into());
    }
    call_runtime_tool("capability_execute", json!({
        "capability_id": "controller.plugins",
        "action": "install_official",
        "arguments": { "plugin_id": plugin_id },
        "request_id": request_id("plugin-management-install")
    })).await
}

#[tauri::command]
pub(crate) async fn read_connection_status() -> Result<Value, String> {
    call_runtime_tool("capability_execute", json!({
        "capability_id": "controller.connection",
        "action": "get",
        "arguments": {},
        "request_id": request_id("connection-status")
    })).await
}

#[tauri::command]
pub(crate) async fn configure_initial_connection(controller: String, tunnel: String) -> Result<Value, String> {
    call_runtime_tool("capability_execute", json!({
        "capability_id": "controller.connection",
        "action": "configure_initial",
        "arguments": {
            "controller": controller,
            "tunnel": tunnel
        },
        "request_id": request_id("connection-configure-initial")
    })).await
}

#[tauri::command]
pub(crate) async fn repair_connection() -> Result<Value, String> {
    call_runtime_tool("capability_execute", json!({
        "capability_id": "controller.connection",
        "action": "repair_connector",
        "arguments": {},
        "request_id": request_id("connection-repair")
    })).await
}
