#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod native_bridge;
mod managed_keychain;
mod mcp_client;

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{Emitter, Manager};
use std::{collections::HashMap, env, fs, path::{Path, PathBuf}, process::Command, sync::Mutex, time::{SystemTime, UNIX_EPOCH}};

use mcp_client::{call_mcp_tool, request_id};
#[cfg(test)]
use mcp_client::parse_mcp_payload;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeServiceConfig {
    controller_home: String,
    host: String,
    port: u16,
    repository_root: Option<String>,
    auth_token_file: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryGatewayConfig {
    host: String,
    port: u16,
    bearer_token_file: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryConfigFile {
    controller_home: Option<String>,
    gateway: Option<RecoveryGatewayConfig>,
}

#[derive(Debug, Deserialize)]
struct RecoveryTokenFile {
    token: Option<String>,
}

struct RecoveryConnection {
    endpoint: String,
    token: String,
}

fn controller_home() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("FORGE_CONTROLLER_HOME").filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    if let Some(path) = env::var_os("XDG_STATE_HOME").filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(path).join("forge").join("controller"));
    }
    dirs::home_dir()
        .map(|home| home.join(".forge").join("controller"))
        .ok_or_else(|| "FORGE_DESKTOP_CONTROLLER_HOME_UNAVAILABLE".to_string())
}

fn runtime_config() -> Result<RuntimeServiceConfig, String> {
    let home = controller_home()?;
    let config_path = home.join("runtime").join("service").join("config.json");
    let text = fs::read_to_string(&config_path)
        .map_err(|_| "FORGE_DESKTOP_RUNTIME_CONFIG_UNAVAILABLE".to_string())?;
    let config: RuntimeServiceConfig = serde_json::from_str(&text)
        .map_err(|_| "FORGE_DESKTOP_RUNTIME_CONFIG_INVALID".to_string())?;
    let configured_home = PathBuf::from(&config.controller_home);
    if configured_home != home {
        return Err("FORGE_DESKTOP_RUNTIME_CONTROLLER_HOME_MISMATCH".to_string());
    }
    if !matches!(config.host.as_str(), "127.0.0.1" | "localhost" | "::1") {
        return Err("FORGE_DESKTOP_RUNTIME_ENDPOINT_NOT_LOOPBACK".to_string());
    }
    let token_path = PathBuf::from(&config.auth_token_file);
    if !path_within(&token_path, &home) {
        return Err("FORGE_DESKTOP_RUNTIME_TOKEN_OUTSIDE_CONTROLLER_HOME".to_string());
    }
    Ok(config)
}

fn recovery_connection() -> Result<RecoveryConnection, String> {
    let home = controller_home()?;
    let config_path = home.join("recovery").join("config").join("recovery.json");
    let text = fs::read_to_string(&config_path)
        .map_err(|_| "FORGE_DESKTOP_RECOVERY_CONFIG_UNAVAILABLE".to_string())?;
    let config: RecoveryConfigFile = serde_json::from_str(&text)
        .map_err(|_| "FORGE_DESKTOP_RECOVERY_CONFIG_INVALID".to_string())?;
    if let Some(configured_home) = config.controller_home.as_deref() {
        if PathBuf::from(configured_home) != home {
            return Err("FORGE_DESKTOP_RECOVERY_CONTROLLER_HOME_MISMATCH".to_string());
        }
    }
    let gateway = config.gateway.ok_or_else(|| "FORGE_DESKTOP_RECOVERY_GATEWAY_UNAVAILABLE".to_string())?;
    if gateway.host != "127.0.0.1" {
        return Err("FORGE_DESKTOP_RECOVERY_ENDPOINT_NOT_LOOPBACK".to_string());
    }
    let token_path = PathBuf::from(&gateway.bearer_token_file);
    if !path_within(&token_path, &home) {
        return Err("FORGE_DESKTOP_RECOVERY_TOKEN_OUTSIDE_CONTROLLER_HOME".to_string());
    }
    let token_text = fs::read_to_string(&token_path)
        .map_err(|_| "FORGE_DESKTOP_RECOVERY_TOKEN_UNAVAILABLE".to_string())?;
    let token_file: RecoveryTokenFile = serde_json::from_str(&token_text)
        .map_err(|_| "FORGE_DESKTOP_RECOVERY_TOKEN_INVALID".to_string())?;
    let token = token_file.token.unwrap_or_default();
    if token.len() < 32 {
        return Err("FORGE_DESKTOP_RECOVERY_TOKEN_INVALID".to_string());
    }
    Ok(RecoveryConnection {
        endpoint: format!("http://127.0.0.1:{}/recovery/mcp", gateway.port),
        token,
    })
}

fn path_within(path: &Path, root: &Path) -> bool {
    path == root || path.strip_prefix(root).is_ok()
}

fn unique_atomic_temp_path(path: &Path) -> PathBuf {
    static TEMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = TEMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let pid = std::process::id();
    let stem = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("store.json");
    path.with_file_name(format!(".{stem}.{pid}.{seq}.tmp"))
}

fn local_json_store_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

struct CachedRuntimeEndpoint {
    controller_home: PathBuf,
    endpoint: String,
    token: String,
    cached_at: std::time::Instant,
}

fn runtime_endpoint_cache() -> &'static std::sync::Mutex<Option<CachedRuntimeEndpoint>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<Option<CachedRuntimeEndpoint>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(None))
}

fn invalidate_runtime_endpoint_cache() {
    if let Ok(mut guard) = runtime_endpoint_cache().lock() {
        *guard = None;
    }
}

fn resolve_runtime_endpoint_and_token() -> Result<(String, String), String> {
    let home = controller_home()?;
    if let Ok(guard) = runtime_endpoint_cache().lock() {
        if let Some(entry) = guard.as_ref() {
            if entry.controller_home == home
                && entry.cached_at.elapsed() < std::time::Duration::from_secs(3)
            {
                return Ok((entry.endpoint.clone(), entry.token.clone()));
            }
        }
    }
    let config = runtime_config()?;
    let token = fs::read_to_string(&config.auth_token_file)
        .map_err(|_| "FORGE_DESKTOP_RUNTIME_TOKEN_UNAVAILABLE".to_string())?;
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err("FORGE_DESKTOP_RUNTIME_TOKEN_EMPTY".to_string());
    }
    let host = if config.host == "::1" { "[::1]" } else { config.host.as_str() };
    let endpoint = format!("http://{host}:{}/mcp", config.port);
    if let Ok(mut guard) = runtime_endpoint_cache().lock() {
        *guard = Some(CachedRuntimeEndpoint {
            controller_home: home,
            endpoint: endpoint.clone(),
            token: token.clone(),
            cached_at: std::time::Instant::now(),
        });
    }
    Ok((endpoint, token))
}

async fn call_runtime_tool(name: &str, arguments: Value) -> Result<Value, String> {
    let (endpoint, token) = resolve_runtime_endpoint_and_token()?;
    let result = call_mcp_tool(&endpoint, &token, name, arguments, "FORGE_DESKTOP_RUNTIME").await;
    if let Err(ref err) = result {
        if err.contains("_HTTP_401") || err.contains("_UNREACHABLE") {
            invalidate_runtime_endpoint_cache();
        }
    }
    result
}

async fn call_project_semantics_tool(mut payload: Value) -> Result<Value, String> {
    let Some(map) = payload.as_object_mut() else {
        return Err("FORGE_DESKTOP_PROJECT_SEMANTICS_PAYLOAD_INVALID".to_string());
    };
    let action = map
        .remove("operation")
        .and_then(|value| value.as_str().map(str::to_owned))
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "FORGE_DESKTOP_PROJECT_SEMANTICS_ACTION_REQUIRED".to_string())?;
    let repo_id = map.remove("repo_id").filter(|value| !value.is_null());
    let checkout_id = map.remove("checkout_id").filter(|value| !value.is_null());
    let req_id = map
        .remove("request_id")
        .and_then(|value| value.as_str().map(str::to_owned))
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| request_id("project-semantics"));
    map.retain(|_, value| !value.is_null());
    let mut envelope = json!({
        "capability_id": "controller.project_semantics",
        "action": action,
        "arguments": Value::Object(map.clone()),
        "request_id": req_id
    });
    if let Some(repo_id) = repo_id {
        envelope["repo_id"] = repo_id;
    }
    if let Some(checkout_id) = checkout_id {
        envelope["checkout_id"] = checkout_id;
    }
    call_runtime_tool("capability_execute", envelope).await
}

async fn call_recovery_tool(name: &str, arguments: Value) -> Result<Value, String> {
    let connection = recovery_connection()?;
    call_mcp_tool(&connection.endpoint, &connection.token, name, arguments, "FORGE_DESKTOP_RECOVERY").await
}

fn recovery_mutation_arguments(status: &Value, action_prefix: &str) -> Result<Value, String> {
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
async fn read_recovery_status() -> Result<Value, String> {
    call_recovery_tool("runtime_status", json!({})).await
}

#[tauri::command]
async fn read_recovery_history() -> Result<Value, String> {
    call_recovery_tool("list_recovery_history", json!({ "limit": 20 })).await
}

#[tauri::command]
async fn verify_recovery_runtime() -> Result<Value, String> {
    call_recovery_tool("verify_stable_runtime", json!({})).await
}

#[tauri::command]
async fn perform_recovery_action(action: String) -> Result<Value, String> {
    let (tool, prefix) = match action.as_str() {
        "restart_runtime" => ("restart_primary_runtime", "restart-runtime"),
        "recover_runtime" => ("recover_primary_runtime", "recover-runtime"),
        _ => return Err("FORGE_DESKTOP_RECOVERY_ACTION_UNSUPPORTED".to_string()),
    };
    let status = call_recovery_tool("runtime_status", json!({})).await?;
    let arguments = recovery_mutation_arguments(&status, prefix)?;
    call_recovery_tool(tool, arguments).await
}

fn project_rows(result: &Value) -> Result<Vec<Value>, String> {
    if let Some(repositories) = result.get("repositories").and_then(Value::as_array) {
        return Ok(repositories.clone());
    }

    let sources = result.get("sources").and_then(Value::as_array)
        .ok_or_else(|| "FORGE_DESKTOP_PROJECT_LIST_INVALID".to_string())?;
    let mut repositories = Vec::new();

    for source in sources {
        let installations = source.get("installations").and_then(Value::as_array)
            .ok_or_else(|| "FORGE_DESKTOP_PROJECT_LIST_INVALID".to_string())?;
        let source_display_name = source.get("displayName").and_then(Value::as_str)
            .map(|name| name.trim())
            .filter(|name| !name.is_empty());

        for installation in installations {
            let repo_id = installation.get("repoId").and_then(Value::as_str)
                .map(|id| id.trim())
                .filter(|id| !id.is_empty())
                .ok_or_else(|| "FORGE_DESKTOP_PROJECT_LIST_INVALID".to_string())?;
            let display_name = installation.get("displayName").and_then(Value::as_str)
                .map(|name| name.trim())
                .filter(|name| !name.is_empty())
                .or(source_display_name)
                .unwrap_or(repo_id);
            let canonical_root = installation.get("canonicalRoot").and_then(Value::as_str)
                .or_else(|| installation.get("localRoot").and_then(Value::as_str));

            repositories.push(json!({
                "repoId": repo_id,
                "displayName": display_name,
                "canonicalRoot": canonical_root,
                "localRoot": canonical_root,
                "checkoutId": installation.get("checkoutId").and_then(Value::as_str),
                "remoteUrl": installation.get("remoteUrl").and_then(Value::as_str)
                    .or_else(|| source.get("remoteUrl").and_then(Value::as_str)),
                "defaultBranch": installation.get("defaultBranch").and_then(Value::as_str)
                    .or_else(|| source.get("defaultBranch").and_then(Value::as_str))
            }));
        }
    }

    Ok(repositories)
}

#[tauri::command]
async fn read_projects() -> Result<Value, String> {
    let config = runtime_config()?;
    let result = call_runtime_tool("repository_list", json!({
        "include_removed": false,
        "request_id": request_id("projects-list")
    })).await?;
    let rows = project_rows(&result)?;
    let preferred_repo_id = config.repository_root.as_deref().and_then(|repository_root| {
        rows.iter().find_map(|repository| {
            let root_matches = repository.get("canonicalRoot").and_then(Value::as_str) == Some(repository_root)
                || repository.get("localRoot").and_then(Value::as_str) == Some(repository_root);
            root_matches.then(|| repository.get("repoId").and_then(Value::as_str)).flatten()
        })
    });
    let repositories = rows.iter().map(|repository| json!({
        "repoId": repository.get("repoId").and_then(Value::as_str),
        "displayName": repository.get("displayName").and_then(Value::as_str),
        "localRoot": repository.get("localRoot").and_then(Value::as_str),
        "checkoutId": repository.get("checkoutId").and_then(Value::as_str),
        "remoteUrl": repository.get("remoteUrl").and_then(Value::as_str),
        "defaultBranch": repository.get("defaultBranch").and_then(Value::as_str)
    })).collect::<Vec<_>>();
    Ok(json!({ "repositories": repositories, "preferredRepoId": preferred_repo_id }))
}

#[tauri::command]
async fn read_repository_access(repo_id: String) -> Result<Value, String> {
    let repo_id = repo_id.trim().to_string();
    if repo_id.is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".into()); }
    call_runtime_tool("rh_access", json!({
        "operation":"get",
        "repo_id":repo_id,
        "request_id":request_id("desktop-repository-access")
    })).await
}

#[tauri::command]
async fn set_repository_access(repo_id: String, mode: String) -> Result<Value, String> {
    let repo_id = repo_id.trim().to_string();
    if repo_id.is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".into()); }
    if !matches!(mode.as_str(), "request" | "full_access") {
        return Err("FORGE_DESKTOP_REPOSITORY_ACCESS_MODE_INVALID".into());
    }
    call_runtime_tool("rh_access", json!({
        "operation":"set",
        "repo_id":repo_id,
        "mode":mode,
        "request_id":request_id("desktop-repository-access-set")
    })).await
}

fn repository_access_allows_effects(value: &Value, expected_repo_id: &str) -> bool {
    value.pointer("/repository/repoId").and_then(Value::as_str) == Some(expected_repo_id)
        && value.pointer("/repositoryPolicy/repoId").and_then(Value::as_str) == Some(expected_repo_id)
        && value.pointer("/repositoryPolicy/mode").and_then(Value::as_str) == Some("full_access")
}

async fn resolve_repository_effect_access(
    repo_id: Option<&str>,
    checkout_id: Option<&str>,
) -> Result<bool, String> {
    let (Some(repo_id), Some(_checkout_id)) = (repo_id, checkout_id) else { return Ok(false); };
    let value = read_repository_access(repo_id.to_string()).await?;
    Ok(repository_access_allows_effects(&value, repo_id))
}


#[tauri::command]
async fn read_github_project_items(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    // GitHub Project status is provided by the existing repository-scoped
    // GitHub plugin. No second credential, cache, CLI or status writer here.
    let receipt = call_runtime_tool("plugin_action_execute", json!({
        "repo_id":repo_id,
        "plugin_id":"github",
        "action_id":"list_project_items",
        "arguments":{"limit":100},
        "request_id":request_id("zen-project-items")
    })).await?;
    let data = receipt.pointer("/result/result").or_else(|| receipt.get("result")).ok_or("FORGE_DESKTOP_PROJECT_ITEMS_RESULT_MISSING")?;
    if data.get("configured").and_then(Value::as_bool).is_none()
        || !data.get("items").is_some_and(Value::is_array) {
        return Err("FORGE_DESKTOP_PROJECT_ITEMS_SHAPE_INVALID".to_string());
    }
    Ok(data.clone())
}

#[tauri::command]
async fn read_project_overview(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string()); }
    call_runtime_tool("rh_status", json!({
        "repo_id": repo_id,
        "operation": "list",
        "detail_level": "summary",
        "request_id": request_id("project-overview")
    })).await
}

#[tauri::command]
async fn read_project_repository(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string()); }
    let result = call_runtime_tool("repository_get", json!({
        "repo_id": repo_id,
        "detail_level": "detail",
        "request_id": request_id("project-repository")
    })).await?;
    let repository = result.get("repository").and_then(Value::as_object)
        .ok_or_else(|| "FORGE_DESKTOP_REPOSITORY_DETAIL_INVALID".to_string())?;
    if repository.get("repoId").and_then(Value::as_str) != Some(repo_id.as_str()) {
        return Err("FORGE_DESKTOP_REPOSITORY_ID_NOT_CONFIRMED".into());
    }
    let active_checkout_id = repository.get("activeCheckoutId").and_then(Value::as_str)
        .ok_or_else(|| "FORGE_DESKTOP_REPOSITORY_ACTIVE_CHECKOUT_MISSING".to_string())?;
    let all_checkouts = repository.get("checkouts").and_then(Value::as_array)
        .ok_or_else(|| "FORGE_DESKTOP_REPOSITORY_CHECKOUTS_INVALID".to_string())?;
    let active_checkout_count = all_checkouts.iter().filter(|checkout| {
        checkout.get("lifecycle").and_then(Value::as_str).unwrap_or("active") == "active"
    }).count();
    let checkouts = all_checkouts.iter().filter(|checkout| {
        let checkout_id = checkout.get("checkoutId").and_then(Value::as_str).unwrap_or("");
        checkout_id == active_checkout_id
            || checkout.get("lifecycle").and_then(Value::as_str).unwrap_or("active") == "active"
    }).take(40).map(|checkout| {
        let checkout_id = checkout.get("checkoutId").and_then(Value::as_str).unwrap_or("");
        json!({
            "checkoutId": checkout_id,
            "path": checkout.get("localRoot").and_then(Value::as_str),
            "branch": checkout.get("branch").and_then(Value::as_str),
            "worktree": checkout.get("worktree").and_then(Value::as_bool).unwrap_or(false),
            "lifecycle": checkout.get("lifecycle").and_then(Value::as_str).unwrap_or("active"),
            "active": checkout_id == active_checkout_id
        })
    }).collect::<Vec<_>>();
    Ok(json!({
        "repository": {
            "repoId": repo_id,
            "activeCheckoutId": active_checkout_id,
            "checkoutCount": all_checkouts.len(),
            "activeCheckoutCount": active_checkout_count,
            "checkouts": checkouts,
            "truncated": active_checkout_count > checkouts.len()
        }
    }))
}

fn semantic_facade_data(result: Value) -> Value {
    result.get("data").cloned().unwrap_or(result)
}

fn optional_project_text(args: &Value, field: &str, max_len: usize) -> Result<Option<String>, String> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let normalized = value.trim();
            if normalized.is_empty() {
                Ok(None)
            } else if normalized.encode_utf16().count() <= max_len {
                Ok(Some(normalized.to_owned()))
            } else {
                Err(format!("FORGE_DESKTOP_{field}_TOO_LONG"))
            }
        },
        Some(_) => Err(format!("FORGE_DESKTOP_{field}_INVALID")),
    }
}

fn required_project_text(args: &Value, field: &str, max_len: usize) -> Result<String, String> {
    optional_project_text(args, field, max_len)?
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("FORGE_DESKTOP_{field}_REQUIRED"))
}

fn project_pagination_value(
    args: &Value,
    field: &str,
    default: u64,
    minimum: u64,
    maximum: u64,
) -> Result<u64, String> {
    let value = match args.get(field) {
        None => default,
        Some(value) => value.as_u64().ok_or_else(|| format!("FORGE_DESKTOP_{field}_INVALID"))?,
    };
    if value < minimum || value > maximum {
        return Err(format!("FORGE_DESKTOP_{field}_INVALID"));
    }
    Ok(value)
}

/// Native bridge for the existing semantic Project identity API. Repository
/// Registry operations remain separate; this never creates a second Project owner.
async fn semantic_project_operation(operation: &str, args: &Value) -> Result<Value, String> {
    let mut request = json!({ "operation": operation });
    match operation {
        "project_list" => {
            let workspace_id = optional_project_text(args, "workspaceId", 512)?;
            let status = optional_project_text(args, "projectStatus", 32)?;
            let sort_by = optional_project_text(args, "projectSortBy", 32)?.unwrap_or_else(|| "updated_at".into());
            let sort_order = optional_project_text(args, "sortOrder", 8)?.unwrap_or_else(|| "desc".into());
            let search_query = optional_project_text(args, "searchQuery", 512)?;
            if status.as_deref().is_some_and(|value| value != "active" && value != "archived")
                || !matches!(sort_by.as_str(), "updated_at" | "display_name" | "status")
                || !matches!(sort_order.as_str(), "asc" | "desc") {
                return Err("FORGE_DESKTOP_PROJECT_LIST_FILTER_INVALID".into());
            }
            request["limit"] = json!(project_pagination_value(args, "limit", 50, 1, 100)?);
            request["offset"] = json!(project_pagination_value(args, "offset", 0, 0, 100_000)?);
            request["project_sort_by"] = json!(sort_by);
            request["sort_order"] = json!(sort_order);
            if let Some(value) = workspace_id { request["workspace_id"] = json!(value); }
            if let Some(value) = status { request["project_status"] = json!(value); }
            if let Some(value) = search_query { request["search_query"] = json!(value); }
        }
        "project_create" => {
            let project_id = optional_project_text(args, "projectId", 512)?;
            let repo_id = optional_project_text(args, "repoId", 256)?;
            if project_id.is_none() && repo_id.is_none() {
                return Err("FORGE_DESKTOP_PROJECT_ID_OR_REPOSITORY_REQUIRED".into());
            }
            request["project_display_name"] = json!(required_project_text(args, "displayName", 512)?);
            if let Some(value) = project_id { request["project_id"] = json!(value); }
            if let Some(value) = repo_id { request["repo_id"] = json!(value); }
            if let Some(value) = optional_project_text(args, "workspaceId", 512)? {
                request["workspace_id"] = json!(value);
            }
        }
        "project_resolve" => {
            request["project_query"] = json!(required_project_text(args, "query", 2000)?);
        }
        "project_get" => {
            request["project_id"] = json!(required_project_text(args, "projectId", 512)?);
            let detail = optional_project_text(args, "detailLevel", 16)?.unwrap_or_else(|| "summary".into());
            if detail != "summary" && detail != "detail" {
                return Err("FORGE_DESKTOP_PROJECT_DETAIL_LEVEL_INVALID".into());
            }
            request["detail_level"] = json!(detail);
            request["limit"] = json!(project_pagination_value(args, "limit", 100, 1, 100)?);
            request["offset"] = json!(project_pagination_value(args, "offset", 0, 0, 100_000)?);
            if let Some(value) = optional_project_text(args, "workspaceId", 512)? {
                request["workspace_id"] = json!(value);
            }
        }
        "project_revise" => {
            request["project_id"] = json!(required_project_text(args, "projectId", 512)?);
            let expected_revision = args.get("expectedRevision").and_then(Value::as_u64)
                .filter(|revision| *revision > 0)
                .ok_or("FORGE_DESKTOP_PROJECT_EXPECTED_REVISION_REQUIRED")?;
            request["expected_revision"] = json!(expected_revision);
            let display_name = optional_project_text(args, "displayName", 512)?;
            let status = optional_project_text(args, "projectStatus", 32)?;
            if display_name.as_deref().is_none_or(|value| value.trim().is_empty()) && status.is_none() {
                return Err("FORGE_DESKTOP_PROJECT_REVISION_EMPTY".into());
            }
            if status.as_deref().is_some_and(|value| value != "active" && value != "archived") {
                return Err("FORGE_DESKTOP_PROJECT_STATUS_INVALID".into());
            }
            if let Some(value) = display_name { request["project_display_name"] = json!(value); }
            if let Some(value) = status { request["project_status"] = json!(value); }
            if let Some(value) = optional_project_text(args, "workspaceId", 512)? {
                request["workspace_id"] = json!(value);
            }
        }
        "project_attach_requirement" => {
            request["project_id"] = json!(required_project_text(args, "projectId", 512)?);
            request["requirement_id"] = json!(required_project_text(args, "requirementId", 160)?);
            if let Some(value) = optional_project_text(args, "workspaceId", 512)? {
                request["workspace_id"] = json!(value);
            }
            if let Some(value) = optional_project_text(args, "repoId", 256)? {
                request["repo_id"] = json!(value);
            }
        }
        _ => return Err("FORGE_DESKTOP_PROJECT_OPERATION_UNSUPPORTED".into()),
    }
    request["request_id"] = json!(request_id(match operation {
        "project_list" => "project-list",
        "project_create" => "project-create",
        "project_get" => "project-get",
        "project_resolve" => "project-resolve",
        "project_revise" => "project-revise",
        _ => "project-attach-requirement",
    }));
    let result = call_project_semantics_tool(request).await?;
    let data = semantic_facade_data(result);
    let project_id = optional_project_text(args, "projectId", 512)?;
    match operation {
        "project_list" if !data.get("projects").is_some_and(Value::is_array) => {
            return Err("FORGE_DESKTOP_PROJECT_LIST_READBACK_INVALID".into());
        }
        "project_create" => {
            let project = data.get("project").ok_or("FORGE_DESKTOP_PROJECT_CREATE_READBACK_INVALID")?;
            if project.pointer("/projectId").and_then(Value::as_str).is_none()
                || project.pointer("/displayName").and_then(Value::as_str)
                    != optional_project_text(args, "displayName", 512)?.as_deref() {
                return Err("FORGE_DESKTOP_PROJECT_CREATE_NOT_CONFIRMED".into());
            }
            if let Some(expected_id) = project_id.as_deref() {
                if project.pointer("/projectId").and_then(Value::as_str) != Some(expected_id) {
                    return Err("FORGE_DESKTOP_PROJECT_CREATE_ID_MISMATCH".into());
                }
            }
        }
        "project_get" => {
            if data.pointer("/project/projectId").and_then(Value::as_str) != project_id.as_deref() {
                return Err("FORGE_DESKTOP_PROJECT_DETAIL_NOT_CONFIRMED".into());
            }
        }
        "project_revise" => {
            let expected = args.get("expectedRevision").and_then(Value::as_u64)
                .ok_or("FORGE_DESKTOP_PROJECT_EXPECTED_REVISION_REQUIRED")?;
            if data.pointer("/project/projectId").and_then(Value::as_str) != project_id.as_deref()
                || data.pointer("/project/revision").and_then(Value::as_u64) != expected.checked_add(1) {
                return Err("FORGE_DESKTOP_PROJECT_REVISE_NOT_CONFIRMED: refresh before retrying".into());
            }
        }
        "project_attach_requirement" => {
            let requirement_id = optional_project_text(args, "requirementId", 160)?;
            if data.pointer("/project/projectId").and_then(Value::as_str) != project_id.as_deref()
                || data.pointer("/requirement/requirementId").and_then(Value::as_str) != requirement_id.as_deref() {
                return Err("FORGE_DESKTOP_PROJECT_ATTACHMENT_NOT_CONFIRMED".into());
            }
        }
        _ => {}
    }
    Ok(data)
}

#[tauri::command]
async fn read_project_requirement_list(
    project_id: Option<String>,
    repo_id: Option<String>,
) -> Result<Value, String> {
    let mut arguments = semantic_project_scope(
        project_id, repo_id, "FORGE_DESKTOP_REQUIREMENT_LIST_SCOPE_REQUIRED"
    )?;
    arguments["operation"] = json!("requirement_list");
    arguments["limit"] = json!(100);
    arguments["request_id"] = json!(request_id("project-requirement-list"));
    let result = call_project_semantics_tool(arguments).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
async fn read_project_plan_list(
    project_id: Option<String>,
    repo_id: Option<String>,
) -> Result<Value, String> {
    let mut arguments = semantic_project_scope(
        project_id, repo_id, "FORGE_DESKTOP_PLAN_LIST_SCOPE_REQUIRED"
    )?;
    arguments["operation"] = json!("plan_list");
    arguments["limit"] = json!(100);
    arguments["request_id"] = json!(request_id("project-plan-list"));
    let result = call_project_semantics_tool(arguments).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
async fn read_project_schedules(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    let result = call_project_semantics_tool(json!({
            "repo_id": repo_id,
            "operation": "schedule_list",
            "include_occurrences": false,
            "limit": 100,
            "request_id": request_id("project-schedule-list")
    }))
    .await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
async fn control_project_schedule(
    repo_id: String,
    schedule_id: String,
    action: String,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    if schedule_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_SCHEDULE_REQUIRED".to_string());
    }
    let operation = match action.as_str() {
        "pause" => "schedule_pause",
        "resume" => "schedule_resume",
        "trigger" => "schedule_trigger",
        _ => return Err("FORGE_DESKTOP_SCHEDULE_ACTION_UNSUPPORTED".to_string()),
    };
    let result = call_project_semantics_tool(json!({
            "repo_id": repo_id,
            "operation": operation,
            "schedule_id": schedule_id,
            "request_id": request_id("project-schedule-control")
    }))
    .await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
async fn read_project_plugins(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    let receipt = call_runtime_tool(
        "plugin_action_execute",
        json!({
            "plugin_id": "plugin_management",
            "action_id": "list_plugins",
            "repo_id": repo_id,
            "arguments": {
                "kind": "all",
                "probe": false
            },
            "request_id": request_id("project-plugin-list")
        }),
    )
    .await?;
    let result = receipt
        .pointer("/result/result")
        .or_else(|| receipt.get("result"))
        .unwrap_or(&receipt);
    let plugins = result
        .get("plugins")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(100)
                .map(|plugin| {
                    let lifecycle = plugin.get("lifecycle").and_then(Value::as_object);
                    let health = plugin.get("health").and_then(Value::as_object);
                    let health_state = plugin
                        .get("healthState")
                        .and_then(Value::as_str)
                        .or_else(|| health.and_then(|value| value.get("state")).and_then(Value::as_str));
                    let lifecycle_state = plugin
                        .get("lifecycleState")
                        .and_then(Value::as_str)
                        .or_else(|| lifecycle.and_then(|value| value.get("state")).and_then(Value::as_str));
                    let ready = health
                        .and_then(|value| value.get("ready"))
                        .and_then(Value::as_bool)
                        .or_else(|| health_state.map(|state| state == "ready"))
                        .unwrap_or(false);
                    let capability_titles = plugin
                        .get("capabilities")
                        .and_then(Value::as_array)
                        .map(|values| {
                            values
                                .iter()
                                .take(8)
                                .filter_map(|value| {
                                    value
                                        .get("title")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned)
                                        .or_else(|| {
                                            value
                                                .get("capabilityId")
                                                .and_then(Value::as_str)
                                                .map(str::to_owned)
                                        })
                                })
                                .collect::<Vec<_>>()
                        })
                        .or_else(|| {
                            plugin
                                .get("capabilityIds")
                                .and_then(Value::as_array)
                                .map(|values| {
                                    values
                                        .iter()
                                        .take(8)
                                        .filter_map(|value| value.as_str().map(str::to_owned))
                                        .collect::<Vec<_>>()
                                })
                        })
                        .unwrap_or_default();
                    let action_count = plugin
                        .get("actionCount")
                        .and_then(Value::as_u64)
                        .map(|value| value as usize)
                        .or_else(|| {
                            plugin
                                .get("actions")
                                .and_then(Value::as_array)
                                .map(|values| values.len())
                        })
                        .unwrap_or(0);
                    json!({
                        "pluginId": plugin.get("pluginId").and_then(Value::as_str),
                        "displayName": plugin.get("displayName").and_then(Value::as_str),
                        "pluginVersion": plugin.get("pluginVersion").and_then(Value::as_str),
                        "provider": plugin
                            .get("provider")
                            .and_then(Value::as_str)
                            .or_else(|| plugin.get("kind").and_then(Value::as_str)),
                        "enabled": plugin.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                        "lifecycle": lifecycle_state,
                        "health": health_state,
                        "ready": ready,
                        "capabilities": capability_titles,
                        "actionCount": action_count
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(json!({
        "repositoryId": result
            .get("repositoryId")
            .and_then(Value::as_str)
            .unwrap_or(repo_id.as_str()),
        "plugins": plugins
    }))
}

fn merge_user_request_projections(
    global_result: Value,
    repo_result: Option<Value>,
    global_scope_supported: bool,
) -> Value {
    struct Projection {
        items: Vec<Value>,
        total_count: Option<usize>,
        truncated: bool,
    }
    fn projection(result: Value) -> Projection {
        let data = semantic_facade_data(result);
        let items = data.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
        let total_count = data.get("totalCount").and_then(Value::as_u64).map(|value| value as usize);
        let truncated = data.get("truncated").and_then(Value::as_bool).unwrap_or(items.len() >= 50);
        Projection { items, total_count, truncated }
    }

    let global_projection = projection(global_result);
    let global_items = if global_scope_supported {
        global_projection.items.clone()
    } else {
        global_projection.items.iter()
            .filter(|item| item.get("targetScope").is_none())
            .cloned()
            .collect::<Vec<_>>()
    };
    let global_count_exact = if global_scope_supported {
        global_projection.total_count.is_some() || !global_projection.truncated
    } else {
        !global_projection.truncated
    };
    let global_total = if global_scope_supported {
        global_projection.total_count.unwrap_or(global_items.len())
    } else {
        global_items.len()
    };

    let mut merged = global_items;
    let mut exact_total = global_total;
    let mut count_exact = global_count_exact;
    let mut list_truncated = global_projection.truncated;

    if let Some(repo_result) = repo_result {
        let repo_projection = projection(repo_result);
        let repo_count_exact = repo_projection.total_count.is_some() || !repo_projection.truncated;
        let repo_total = repo_projection.total_count.unwrap_or(repo_projection.items.len());
        exact_total += repo_total;
        count_exact &= repo_count_exact;
        list_truncated |= repo_projection.truncated;
        for item in repo_projection.items {
            let request_id = item.get("requestId").and_then(Value::as_str).unwrap_or_default();
            if request_id.is_empty()
                || merged.iter().any(|current| current.get("requestId").and_then(Value::as_str) == Some(request_id)) {
                continue;
            }
            merged.push(item);
        }
    }

    merged.sort_by(|left, right| {
        right.get("updatedAt").and_then(Value::as_str).unwrap_or_default()
            .cmp(left.get("updatedAt").and_then(Value::as_str).unwrap_or_default())
    });
    json!({
        "items": merged,
        "knownCount": merged.len(),
        "totalCount": if count_exact { exact_total } else { merged.len() },
        "countExact": count_exact,
        "possiblyTruncated": !count_exact || list_truncated,
        "listTruncated": list_truncated,
        "globalScopeSupported": global_scope_supported
    })
}

#[tauri::command]
async fn read_user_requests(repo_id: Option<String>) -> Result<Value, String> {
    let normalized_repo = repo_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let global_fut = call_runtime_tool(
        "rh_inbox",
        json!({
            "operation": "list",
            "scope": "global",
            "detail_level": "summary",
            "limit": 100,
            "request_id": request_id("user-requests-global-list")
        }),
    );
    let repo_fut = async {
        match normalized_repo {
            Some(ref rid) => Some(
                call_runtime_tool(
                    "rh_inbox",
                    json!({
                        "repo_id": rid,
                        "operation": "list",
                        "detail_level": "summary",
                        "limit": 100,
                        "request_id": request_id("user-requests-repository-list")
                    }),
                )
                .await,
            ),
            None => None,
        }
    };
    let (global_scoped, repo_outcome) = tokio::join!(global_fut, repo_fut);
    let (global_result, global_scope_supported) = match global_scoped {
        Ok(result)
            if semantic_facade_data(result.clone())
                .get("scope")
                .and_then(Value::as_str)
                == Some("global") =>
        {
            (result, true)
        }
        Err(ref err)
            if err.contains("TIMEOUT")
                || err.contains("UNREACHABLE")
                || err.contains("_HTTP_5")
                || err.contains("_HTTP_401") =>
        {
            return Err(err.clone());
        }
        Ok(_) | Err(_) => (
            call_runtime_tool(
                "rh_inbox",
                json!({
                    "operation": "list",
                    "detail_level": "summary",
                    "limit": 100,
                    "request_id": request_id("user-requests-legacy-list")
                }),
            )
            .await?,
            false,
        ),
    };
    let repo_result = match repo_outcome {
        Some(res) => Some(res?),
        None => None,
    };
    Ok(merge_user_request_projections(global_result, repo_result, global_scope_supported))
}

#[tauri::command]
async fn control_user_request(
    handoff_id: String,
    operation: String,
    decision: String,
) -> Result<Value, String> {
    if handoff_id.trim().is_empty() || handoff_id.len() > 256 {
        return Err("FORGE_DESKTOP_USER_REQUEST_ID_INVALID".to_string());
    }
    if operation != "resolve" && operation != "dismiss" {
        return Err("FORGE_DESKTOP_USER_REQUEST_ACTION_UNSUPPORTED".to_string());
    }
    if operation == "resolve" && decision.trim().is_empty() {
        return Err("FORGE_DESKTOP_USER_REQUEST_DECISION_REQUIRED".to_string());
    }
    call_runtime_tool("rh_inbox", json!({
        "operation": operation,
        "handoff_id": handoff_id,
        "decision": decision,
        "detail_level": "summary",
        "request_id": request_id("user-request-control")
    })).await
}

fn has_repository_or_project_scope(repo_id: Option<&String>, project_id: Option<&String>) -> bool {
    repo_id.is_some_and(|value| !value.trim().is_empty())
        || project_id.is_some_and(|value| !value.trim().is_empty())
}

/// Build a `rh_project` scope object that omits empty identifiers instead of
/// forwarding them as nulls. Read-only Project/Repository listings use this so
/// an absent placement never becomes an explicit `null` scope argument.
fn semantic_project_scope(
    project_id: Option<String>,
    repo_id: Option<String>,
    error_code: &str,
) -> Result<Value, String> {
    let project_id = project_id
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let repo_id = repo_id
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err(error_code.to_string());
    }
    let mut scope = json!({});
    if let Some(project_id) = project_id {
        scope["project_id"] = json!(project_id);
    }
    if let Some(repo_id) = repo_id {
        scope["repo_id"] = json!(repo_id);
    }
    Ok(scope)
}

/// Confirm a `requirement_create` receipt echoes the exact requested semantic
/// fields. Returns the field-specific `*_NOT_CONFIRMED` error, or `None` when
/// the receipt matches the request.
fn requirement_create_receipt_error(
    data: &Value,
    requirement_id: &str,
    project_id: Option<&str>,
    task_status: Option<&str>,
    priority: Option<&str>,
    assignee: Option<&str>,
    dependencies: Option<&[String]>,
    parent_requirement_id: Option<&str>,
    expected_root_requirement_id: Option<&str>,
    is_project_root: bool,
) -> Option<&'static str> {
    if data.pointer("/requirement/requirementId").and_then(Value::as_str) != Some(requirement_id) {
        return Some("FORGE_DESKTOP_REQUIREMENT_CREATE_NOT_CONFIRMED: refresh before retrying");
    }
    if let Some(project_id) = project_id {
        if data.pointer("/requirement/projectId").and_then(Value::as_str) != Some(project_id) {
            return Some("FORGE_DESKTOP_REQUIREMENT_PROJECT_NOT_CONFIRMED: refresh before retrying");
        }
    }
    if let Some(status) = task_status {
        if data.pointer("/requirement/status").and_then(Value::as_str) != Some(status) {
            return Some("FORGE_DESKTOP_REQUIREMENT_TASK_STATUS_NOT_CONFIRMED: refresh before retrying");
        }
    }
    if let Some(priority) = priority {
        if data.pointer("/requirement/priority").and_then(Value::as_str).unwrap_or("") != priority {
            return Some("FORGE_DESKTOP_REQUIREMENT_PRIORITY_NOT_CONFIRMED: refresh before retrying");
        }
    }
    if let Some(assignee) = assignee {
        if data.pointer("/requirement/assignee").and_then(Value::as_str).unwrap_or("") != assignee.trim() {
            return Some("FORGE_DESKTOP_REQUIREMENT_ASSIGNEE_NOT_CONFIRMED: refresh before retrying");
        }
    }
    if let Some(expected) = dependencies {
        let actual = data.pointer("/requirement/dependsOnRequirementIds").and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>())
            .unwrap_or_default();
        if actual != expected.iter().map(String::as_str).collect::<Vec<_>>() {
            return Some("FORGE_DESKTOP_REQUIREMENT_DEPENDENCIES_NOT_CONFIRMED: refresh before retrying");
        }
    }
    if is_project_root || parent_requirement_id.is_some() {
        let parent = data.pointer("/requirement/parentRequirementId").and_then(Value::as_str);
        let root = data.pointer("/requirement/rootRequirementId").and_then(Value::as_str);
        let expected_root = if is_project_root { Some(requirement_id) } else { expected_root_requirement_id };
        if parent != parent_requirement_id || root != expected_root || root.is_none() {
            return Some("FORGE_DESKTOP_REQUIREMENT_HIERARCHY_NOT_CONFIRMED: refresh before retrying");
        }
    }
    None
}

#[tauri::command]
async fn read_requirement_detail(
    repo_id: Option<String>,
    project_id: Option<String>,
    requirement_id: String,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_REQUIREMENT_DETAIL_SCOPE_REQUIRED".to_string());
    }
    if requirement_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REQUIREMENT_DETAIL_ARGUMENT_REQUIRED".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "requirement_get",
        "requirement_id": requirement_id,
        "detail_level": "detail",
        "request_id": request_id("requirement-detail")
    })).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
async fn read_plan_detail(
    repo_id: Option<String>,
    project_id: Option<String>,
    plan_id: String,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_PLAN_DETAIL_SCOPE_REQUIRED".to_string());
    }
    if plan_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_PLAN_DETAIL_ARGUMENT_REQUIRED".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "plan_get",
        "plan_id": plan_id,
        "detail_level": "detail",
        "request_id": request_id("plan-detail")
    })).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
async fn create_requirement(
    repo_id: Option<String>,
    project_id: Option<String>,
    requirement_id: String,
    title: String,
    outcome: String,
    acceptance_criteria: Vec<String>,
    dependencies: Option<Vec<String>>,
    task_status: Option<String>,
    priority: Option<String>,
    assignee: Option<String>,
    parent_requirement_id: Option<String>,
    expected_root_requirement_id: Option<String>,
    is_project_root: Option<bool>,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_SCOPE_REQUIRED".to_string());
    }
    if requirement_id.trim().is_empty() || title.trim().is_empty() || outcome.trim().is_empty() {
        return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_ARGUMENT_REQUIRED".to_string());
    }
    if task_status.as_deref().is_some_and(|value| !matches!(value, "planned" | "active" | "waiting_for_user"))
        || priority.as_deref().is_some_and(|value| !matches!(value, "urgent" | "high" | "normal" | "low"))
        || assignee.as_ref().is_some_and(|value| value.trim().encode_utf16().count() > 160)
        || dependencies.as_ref().is_some_and(|items| items.len() > 50 || items.iter().any(|id| id.len() > 160)) {
        return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID".to_string());
    }
    let is_project_root = is_project_root.unwrap_or(false);
    let invalid_id = |value: &String| value.trim().is_empty() || value.trim() != value || value.encode_utf16().count() > 160;
    if parent_requirement_id.as_ref().is_some_and(invalid_id)
        || expected_root_requirement_id.as_ref().is_some_and(invalid_id)
        || (is_project_root && (parent_requirement_id.is_some() || expected_root_requirement_id.is_some()))
        || (!is_project_root && parent_requirement_id.is_some() != expected_root_requirement_id.is_some())
        || parent_requirement_id.as_deref() == Some(requirement_id.as_str())
        || expected_root_requirement_id.as_deref() == Some(requirement_id.as_str())
        || ((is_project_root || parent_requirement_id.is_some()) && project_id.is_none())
    {
        return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_HIERARCHY_INVALID".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "requirement_create",
        "requirement_id": requirement_id,
        "requirement_title": title,
        "requirement_outcome": outcome,
        "requirement_acceptance_criteria": acceptance_criteria,
        "requirement_status": task_status,
        "requirement_priority": priority,
        "requirement_assignee": assignee,
        "requirement_dependencies": dependencies,
        "requirement_parent_id": parent_requirement_id,
        "requirement_is_project_root": is_project_root,
        "request_id": request_id("requirement-create")
    })).await?;
    let data = semantic_facade_data(result);
    if let Some(error) = requirement_create_receipt_error(
        &data,
        &requirement_id,
        project_id.as_deref(),
        task_status.as_deref(),
        priority.as_deref(),
        assignee.as_deref(),
        dependencies.as_deref(),
        parent_requirement_id.as_deref(),
        expected_root_requirement_id.as_deref(),
        is_project_root,
    ) {
        return Err(error.to_string());
    }
    Ok(data)
}


#[tauri::command]
async fn revise_requirement(
    repo_id: Option<String>,
    project_id: Option<String>,
    requirement_id: String,
    expected_revision: u64,
    title: String,
    outcome: String,
    acceptance_criteria: Vec<String>,
    state: Option<String>,
    accepted_evidence_refs: Option<Vec<String>>,
    remaining_work: Option<Vec<String>>,
    dependencies: Option<Vec<String>>,
    task_status: Option<String>,
    priority: Option<String>,
    assignee: Option<String>,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_SCOPE_REQUIRED".to_string());
    }
    if requirement_id.trim().is_empty()
        || expected_revision == 0 || title.trim().is_empty() || outcome.trim().is_empty()
        || acceptance_criteria.len() > 50
        || state.as_deref().is_some_and(|value| !matches!(value, "open" | "completed" | "cancelled"))
        || task_status.as_deref().is_some_and(|value| !matches!(value, "planned" | "active" | "waiting_for_user" | "done" | "cancelled"))
        || priority.as_deref().is_some_and(|value| !matches!(value, "urgent" | "high" | "normal" | "low"))
        || assignee.as_ref().is_some_and(|value| value.trim().encode_utf16().count() > 160)
        || remaining_work.as_ref().is_some_and(|items| items.len() > 50 || items.iter().any(|item| item.len() > 500))
        || dependencies.as_ref().is_some_and(|items| items.len() > 50 || items.iter().any(|id| id.len() > 160))
        || accepted_evidence_refs.as_ref().is_some_and(|refs| refs.len() > 100 || refs.iter().any(|reference| reference.len() > 512)) {
        return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "requirement_revise",
        "requirement_id": requirement_id,
        "expected_revision": expected_revision,
        "requirement_title": title,
        "requirement_outcome": outcome,
        "requirement_acceptance_criteria": acceptance_criteria,
        "requirement_state": state,
        "requirement_status": task_status,
        "requirement_priority": priority,
        "requirement_assignee": assignee,
        "requirement_accepted_evidence_refs": accepted_evidence_refs,
        "requirement_remaining_work": remaining_work,
        "requirement_dependencies": dependencies,
        "request_id": request_id("requirement-revise")
    })).await?;
    let data = semantic_facade_data(result);
    let revision = data.pointer("/requirement/revision").and_then(Value::as_u64);
    if revision != expected_revision.checked_add(1) {
        return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_NOT_CONFIRMED: refresh before retrying".to_string());
    }
    if let Some(status) = task_status.as_deref() {
        if data.pointer("/requirement/status").and_then(Value::as_str) != Some(status) {
            return Err("FORGE_DESKTOP_REQUIREMENT_TASK_STATUS_NOT_CONFIRMED: refresh before retrying".to_string());
        }
    }
    if let Some(priority) = priority.as_deref() {
        let actual = data.pointer("/requirement/priority").and_then(Value::as_str).unwrap_or("");
        if actual != priority {
            return Err("FORGE_DESKTOP_REQUIREMENT_PRIORITY_NOT_CONFIRMED: refresh before retrying".to_string());
        }
    }
    if let Some(assignee) = assignee.as_deref() {
        let actual = data.pointer("/requirement/assignee").and_then(Value::as_str).unwrap_or("");
        if actual != assignee.trim() {
            return Err("FORGE_DESKTOP_REQUIREMENT_ASSIGNEE_NOT_CONFIRMED: refresh before retrying".to_string());
        }
    }
    if let Some(project_id) = project_id.as_deref() {
        if data.pointer("/requirement/projectId").and_then(Value::as_str) != Some(project_id) {
            return Err("FORGE_DESKTOP_REQUIREMENT_PROJECT_NOT_CONFIRMED: refresh before retrying".to_string());
        }
    }
    if let Some(remaining_work) = remaining_work.as_ref() {
        let actual = data.pointer("/requirement/remainingWork").and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>())
            .unwrap_or_default();
        if actual != remaining_work.iter().map(String::as_str).collect::<Vec<_>>() {
            return Err("FORGE_DESKTOP_REQUIREMENT_REMAINING_WORK_NOT_CONFIRMED: refresh before retrying".to_string());
        }
    }
    if let Some(dependencies) = dependencies.as_ref() {
        let actual = data.pointer("/requirement/dependsOnRequirementIds").and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>())
            .unwrap_or_default();
        if actual != dependencies.iter().map(String::as_str).collect::<Vec<_>>() {
            return Err("FORGE_DESKTOP_REQUIREMENT_DEPENDENCIES_NOT_CONFIRMED: refresh before retrying".to_string());
        }
    }
    Ok(data)
}

#[tauri::command]
async fn create_plan(
    repo_id: Option<String>,
    project_id: Option<String>,
    plan_id: String,
    objective: String,
    requirement_id: Option<String>,
    parent_plan_id: Option<String>,
    expected_requirement_revision: Option<u64>,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_PLAN_CREATE_SCOPE_REQUIRED".to_string());
    }
    if project_id.as_deref().is_none_or(|value| value.trim().is_empty()) {
        return Err("FORGE_NATIVE_BRIDGE_projectId_REQUIRED".to_string());
    }
    if plan_id.trim().is_empty() || objective.trim().is_empty() {
        return Err("FORGE_DESKTOP_PLAN_CREATE_ARGUMENT_REQUIRED".to_string());
    }
    if project_id.is_some() && requirement_id.as_ref().is_none_or(|value| value.trim().is_empty()) {
        return Err("FORGE_DESKTOP_PLAN_REQUIREMENT_REQUIRED".to_string());
    }
    if let Some(revision) = expected_requirement_revision {
        if revision == 0 || requirement_id.as_ref().is_none_or(|value| value.trim().is_empty()) {
            return Err("FORGE_DESKTOP_PLAN_REQUIREMENT_REVISION_INVALID".to_string());
        }
    }
    let scope_key = project_id.as_deref().unwrap_or(&plan_id);
    let mut arguments = json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "plan_create",
        "plan_id": plan_id,
        "requirement_id": requirement_id,
        "parent_plan_id": parent_plan_id,
        "scope_key": scope_key,
        "objective": objective,
        "plan_items": [],
        "request_id": request_id("plan-create")
    });
    if let Some(revision) = expected_requirement_revision {
        arguments["expected_requirement_revision"] = json!(revision);
    }
    let result = call_project_semantics_tool(arguments).await?;
    Ok(semantic_facade_data(result))
}


#[tauri::command]
async fn revise_plan(
    repo_id: Option<String>,
    project_id: Option<String>,
    plan_id: String,
    expected_revision: u64,
    objective: String,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_PLAN_REVISE_SCOPE_REQUIRED".to_string());
    }
    if project_id.as_deref().is_none_or(|value| value.trim().is_empty()) {
        return Err("FORGE_NATIVE_BRIDGE_projectId_REQUIRED".to_string());
    }
    if plan_id.trim().is_empty() || expected_revision == 0 || objective.trim().is_empty() {
        return Err("FORGE_DESKTOP_PLAN_REVISE_ARGUMENT_INVALID".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "plan_revise",
        "plan_id": plan_id,
        "expected_revision": expected_revision,
        "objective": objective,
        "request_id": request_id("plan-revise")
    })).await?;
    let data = semantic_facade_data(result);
    let revision = data.pointer("/plan/revision").and_then(Value::as_u64);
    if revision != expected_revision.checked_add(1) {
        return Err("FORGE_DESKTOP_PLAN_REVISE_NOT_CONFIRMED: refresh before retrying".to_string());
    }
    Ok(data)
}

async fn read_project_autopilot_statuses(
    repo_id: String,
    checkout_id: String,
    requirement_ids: Vec<String>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() || checkout_id.trim().is_empty()
        || requirement_ids.is_empty() || requirement_ids.len() > 100 {
        return Err("FORGE_DESKTOP_AUTOPILOT_STATUS_ARGUMENT_INVALID".to_string());
    }
    let mut unique_ids = Vec::with_capacity(requirement_ids.len());
    let mut seen = std::collections::HashSet::with_capacity(requirement_ids.len());
    for requirement_id in requirement_ids {
        if requirement_id.trim().is_empty() || requirement_id.len() > 256 {
            return Err("FORGE_DESKTOP_AUTOPILOT_STATUS_ARGUMENT_INVALID".to_string());
        }
        if seen.insert(requirement_id.clone()) {
            unique_ids.push(requirement_id);
        }
    }
    match call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "requirement_ids": unique_ids,
        "operation": "autopilot_statuses",
        "request_id": request_id("project-autopilot-statuses-batch")
    }))
    .await
    {
        Ok(batch_result) => {
            let data = semantic_facade_data(batch_result);
            if data.get("statuses").is_some_and(Value::is_object) {
                return Ok(data);
            }
        }
        Err(err)
            if err.contains("TIMEOUT")
                || err.contains("UNREACHABLE")
                || err.contains("_HTTP_5")
                || err.contains("_HTTP_401") =>
        {
            return Err(err);
        }
        Err(_) => {}
    }
    let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(8));
    let mut join_set = tokio::task::JoinSet::new();
    for requirement_id in unique_ids {
        let permit_sem = semaphore.clone();
        let repo_id = repo_id.clone();
        let checkout_id = checkout_id.clone();
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let status = match call_project_semantics_tool(json!({
                "repo_id": repo_id,
                "checkout_id": checkout_id,
                "requirement_id": requirement_id.clone(),
                "operation": "autopilot_status",
                "request_id": request_id("project-autopilot-status")
            })).await {
                Ok(value) => semantic_facade_data(value),
                Err(error) => json!({ "error": error }),
            };
            (requirement_id, status)
        });
    }
    let mut statuses = serde_json::Map::new();
    while let Some(joined) = join_set.join_next().await {
        if let Ok((requirement_id, status)) = joined {
            statuses.insert(requirement_id, status);
        }
    }
    Ok(json!({ "statuses": statuses }))
}

#[tauri::command]
async fn autopilot_control(
    repo_id: String,
    checkout_id: String,
    requirement_id: String,
    operation: String,
    confirm_authorization: bool,
    expected_requirement_revision: Option<u64>,
    model: Option<String>,
    max_total_tokens: Option<u64>,
    max_turns: Option<u64>,
    max_tool_calls: Option<u64>,
    checkpoint_plan_ids: Vec<String>,
    approved_checkpoint_run_id: Option<String>,
    approved_checkpoint_plan_id: Option<String>,
    expires_in_minutes: Option<u64>,
    reason: Option<String>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() || checkout_id.trim().is_empty() || requirement_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_AUTOPILOT_ARGUMENT_REQUIRED".to_string());
    }
    if !matches!(operation.as_str(), "status" | "authorize" | "start" | "pause" | "resume" | "revoke") {
        return Err("FORGE_DESKTOP_AUTOPILOT_OPERATION_UNSUPPORTED".to_string());
    }
    if operation == "authorize" && !expected_requirement_revision.is_some_and(|revision| revision > 0) {
        return Err("FORGE_DESKTOP_AUTOPILOT_EXPECTED_REQUIREMENT_REVISION_REQUIRED".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "requirement_id": requirement_id,
        "operation": format!("autopilot_{operation}"),
        "confirm_authorization": confirm_authorization,
        "expected_requirement_revision": expected_requirement_revision,
        "model": model,
        "max_total_tokens": max_total_tokens,
        "max_turns": max_turns,
        "max_tool_calls": max_tool_calls,
        "checkpoint_plan_ids": checkpoint_plan_ids,
        "approved_checkpoint_run_id": approved_checkpoint_run_id,
        "approved_checkpoint_plan_id": approved_checkpoint_plan_id,
        "expires_in_minutes": expires_in_minutes,
        "reason": reason,
        "request_id": request_id("autopilot-control")
    })).await?;
    Ok(semantic_facade_data(result))
}

fn project_knowledge_runtime_arguments(
    repo_id: Option<&str>,
    query: &str,
    recall: bool,
    checkout_id: Option<&str>,
) -> Value {
    let mut arguments = if recall {
        let mut payload = json!({
            "operation": "get",
            "query": query.trim(),
            "include_learning_recall": true
        });
        if let Some(repo_id) = repo_id.map(str::trim).filter(|value| !value.is_empty()) {
            payload["repo_id"] = json!(repo_id);
        }
        payload
    } else {
        json!({
            "repo_id": repo_id.unwrap_or_default().trim(),
            "operation": "get",
            "include_learning_recall": false,
            "knowledge_query": if query.trim().is_empty() { "*" } else { query.trim() },
            "knowledge_limit": 24
        })
    };
    if let Some(checkout_id) = checkout_id.map(str::trim).filter(|value| !value.is_empty()) {
        if arguments.get("repo_id").is_some() {
            arguments["checkout_id"] = json!(checkout_id);
        }
    }
    arguments
}

#[tauri::command]
async fn read_project_knowledge(
    repo_id: Option<String>,
    query: String,
    recall: Option<bool>,
    checkout_id: Option<String>,
) -> Result<Value, String> {
    let normalized_repo = repo_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if normalized_repo.is_some_and(|value| value.len() > 256) || query.chars().count() > 160 {
        return Err("FORGE_DESKTOP_KNOWLEDGE_ARGUMENT_INVALID".to_string());
    }
    if recall != Some(true) && normalized_repo.is_none() {
        return Err("FORGE_DESKTOP_KNOWLEDGE_ARGUMENT_INVALID".to_string());
    }
    if recall == Some(true) && query.trim().is_empty() {
        return Err("FORGE_DESKTOP_KNOWLEDGE_RECALL_QUERY_REQUIRED".to_string());
    }

    // rh_context source search was retired. Cognitive reads use the current
    // bounded get contract; repository guidance is resolved independently
    // by the Agent source/context path rather than hidden inside memory recall.
    let arguments = project_knowledge_runtime_arguments(
        normalized_repo,
        &query,
        recall == Some(true),
        checkout_id.as_deref(),
    );
    let result = call_runtime_tool("rh_context", arguments).await?;

    if recall == Some(true) {
        return result
            .pointer("/data/learningRecall")
            .filter(|value| value.get("advisoryOnly").and_then(Value::as_bool) == Some(true))
            .cloned()
            .ok_or_else(|| "FORGE_DESKTOP_KNOWLEDGE_UNAVAILABLE".to_string());
    }

    result
        .pointer("/data/cognitionAudit")
        .filter(|value| value.get("readonly").and_then(Value::as_bool) == Some(true))
        .cloned()
        .ok_or_else(|| "FORGE_DESKTOP_KNOWLEDGE_UNAVAILABLE".to_string())
}

async fn read_agent_profile_with_host<H: LocalApiHost + Sync>(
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
async fn read_agent_profile(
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

async fn read_invoked_agent_command_with_host<H: LocalApiHost + Sync>(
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
async fn read_invoked_agent_command(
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

async fn read_selected_agent_skills_with_host<H: LocalApiHost + Sync>(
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
async fn read_selected_agent_skills(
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

async fn read_agent_extensions_with_host<H: LocalApiHost + Sync>(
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
async fn read_agent_extensions(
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
async fn read_plugin_management() -> Result<Value, String> {
    call_runtime_tool("capability_execute", json!({
        "capability_id": "controller.plugins",
        "action": "get",
        "arguments": {},
        "request_id": request_id("plugin-management-read")
    })).await
}

#[tauri::command]
async fn read_tool_surface(repo_id: Option<String>, _checkout_id: Option<String>) -> Result<Value, String> {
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
async fn install_official_plugin(plugin_id: String) -> Result<Value, String> {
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
async fn read_connection_status() -> Result<Value, String> {
    call_runtime_tool("capability_execute", json!({
        "capability_id": "controller.connection",
        "action": "get",
        "arguments": {},
        "request_id": request_id("connection-status")
    })).await
}

#[tauri::command]
async fn configure_initial_connection(controller: String, tunnel: String) -> Result<Value, String> {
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
async fn repair_connection() -> Result<Value, String> {
    call_runtime_tool("capability_execute", json!({
        "capability_id": "controller.connection",
        "action": "repair_connector",
        "arguments": {},
        "request_id": request_id("connection-repair")
    })).await
}


fn local_api_config_path() -> Result<PathBuf, String> {
    let root = dirs::config_dir().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    Ok(root.join("com.moretea.forge.desktop").join("local-api.json"))
}

const LOCAL_API_CONFIG_SCHEMA_VERSION: u64 = 2;
const LOCAL_API_PROFILE_LIMIT: usize = 20;

fn default_local_api_config() -> Value {
    json!({
        "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
        "defaultProvider": "api",
        "apiProfiles": []
    })
}

fn valid_api_profile_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 64
        && value.chars().all(|char| char.is_ascii_alphanumeric() || "._-".contains(char))
}

fn api_provider_id(profile_id: &str) -> String {
    format!("api:{profile_id}")
}

fn api_profile_id(provider: &str) -> Option<&str> {
    provider.strip_prefix("api:").filter(|value| valid_api_profile_id(value))
}

fn clear_managed_credential_references(config: &mut Value, credential_ref: &str) -> bool {
    let mut default_provider = config.get("defaultProvider")
        .and_then(Value::as_str).unwrap_or("api").to_string();
    let Some(profiles) = config.get_mut("apiProfiles").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for profile in profiles {
        if profile.get("credentialRef").and_then(Value::as_str) != Some(credential_ref) {
            continue;
        }
        let profile_provider = profile.get("id").and_then(Value::as_str).map(api_provider_id);
        if profile_provider.as_deref() == Some(default_provider.as_str()) {
            default_provider = "api".to_string();
        }
        profile["credentialRef"] = Value::Null;
        changed = true;
    }
    if changed {
        config["defaultProvider"] = Value::String(default_provider);
    }
    changed
}

fn normalize_api_profile(row: &Value) -> Result<Value, String> {
    let id = row.get("id").and_then(Value::as_str).unwrap_or("").trim();
    if !valid_api_profile_id(id) { return Err("FORGE_DESKTOP_API_PROFILE_ID_INVALID".into()); }
    let label = row.get("label").and_then(Value::as_str).unwrap_or("").trim();
    if label.is_empty() || label.len() > 120 { return Err("FORGE_DESKTOP_API_PROFILE_LABEL_INVALID".into()); }
    let endpoint = validated_local_api_endpoint(
        row.get("endpoint").and_then(Value::as_str).unwrap_or("")
    )?;
    let model = row.get("model").and_then(Value::as_str).unwrap_or("").trim();
    if model.is_empty() || model.len() > 120 { return Err("FORGE_DESKTOP_API_MODEL_INVALID".into()); }
    let api_protocol = row.get("apiProtocol").and_then(Value::as_str).unwrap_or("openai");
    if !matches!(api_protocol, "openai" | "anthropic" | "responses") {
        return Err("FORGE_DESKTOP_API_PROTOCOL_INVALID".into());
    }
    let credential_ref = row.get("credentialRef").and_then(Value::as_str)
        .map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned);
    if let Some(ref credential_ref) = credential_ref {
        if !valid_managed_credential_ref(credential_ref) {
            return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into());
        }
        managed_credential_matches_endpoint(credential_ref, &endpoint)?;
    }
    Ok(json!({
        "id": id,
        "label": label,
        "endpoint": endpoint,
        "model": model,
        "apiProtocol": api_protocol,
        "credentialRef": credential_ref,
    }))
}

fn normalize_local_api_config(value: Value) -> Result<Value, String> {
    if value.get("schemaVersion").and_then(Value::as_u64) == Some(LOCAL_API_CONFIG_SCHEMA_VERSION) {
        let rows = value.get("apiProfiles").and_then(Value::as_array)
            .ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_INVALID")?;
        if rows.len() > LOCAL_API_PROFILE_LIMIT {
            return Err("FORGE_DESKTOP_API_PROFILE_LIMIT_EXCEEDED".into());
        }
        let mut profiles = Vec::with_capacity(rows.len());
        let mut ids = std::collections::HashSet::new();
        for row in rows {
            let normalized = normalize_api_profile(row)?;
            let id = normalized.get("id").and_then(Value::as_str).unwrap_or("");
            if !ids.insert(id.to_string()) {
                return Err("FORGE_DESKTOP_API_PROFILE_ID_DUPLICATE".into());
            }
            profiles.push(normalized);
        }
        let configured_default = value.get("defaultProvider").and_then(Value::as_str).unwrap_or("api");
        let default_provider = if configured_default == "codex" { "api" } else { configured_default };
        if default_provider != "api" && default_provider != "codex_chatgpt" && api_profile_id(default_provider).is_none() {
            return Err("FORGE_DESKTOP_API_PROVIDER_INVALID".into());
        }
        if let Some(id) = api_profile_id(default_provider) {
            if !profiles.iter().any(|row| row.get("id").and_then(Value::as_str) == Some(id)) {
                return Err("FORGE_DESKTOP_API_PROFILE_NOT_FOUND".into());
            }
        }
        return Ok(json!({
            "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
            "defaultProvider": default_provider,
            "apiProfiles": profiles
        }));
    }

    // One-time read migration from the historical single generic API slot.
    let legacy_provider = value.get("provider").and_then(Value::as_str).unwrap_or("api");
    let endpoint = value.get("endpoint").and_then(Value::as_str).unwrap_or("https://api.openai.com/v1");
    let model = value.get("model").and_then(Value::as_str).unwrap_or("").trim();
    let protocol = value.get("apiProtocol").and_then(Value::as_str).unwrap_or("openai");
    let credential_ref = value.get("credentialRef").and_then(Value::as_str)
        .map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned);
    let preserve_legacy_profile = legacy_provider == "api" || !model.is_empty() || credential_ref.is_some();
    let mut profiles = Vec::new();
    if preserve_legacy_profile {
        let host_label = reqwest::Url::parse(endpoint).ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_else(|| "Compatible API".to_string());
        profiles.push(normalize_api_profile(&json!({
            "id": "legacy-api",
            "label": host_label,
            "endpoint": endpoint,
            "model": if model.is_empty() { "model" } else { model },
            "apiProtocol": protocol,
            "credentialRef": credential_ref
        }))?);
    }
    let default_provider = if legacy_provider == "api" && !profiles.is_empty() {
        "api:legacy-api"
    } else {
        "api"
    };
    Ok(json!({
        "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
        "defaultProvider": default_provider,
        "apiProfiles": profiles
    }))
}

fn local_api_config() -> Result<Value, String> {
    let path = local_api_config_path()?;
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(default_local_api_config()),
        Err(_) => return Err("FORGE_DESKTOP_LOCAL_SETTINGS_READ_FAILED".into()),
    };
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_INVALID".to_string())?;
    normalize_local_api_config(value)
}

fn validated_local_api_endpoint(endpoint: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(endpoint.trim()).map_err(|_| "FORGE_DESKTOP_API_ENDPOINT_INVALID")?;
    let host = url.host_str().ok_or("FORGE_DESKTOP_API_ENDPOINT_INVALID")?;
    let loopback = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some()
        || endpoint.len() > 500
    {
        return Err("FORGE_DESKTOP_API_ENDPOINT_UNSAFE".into());
    }
    Ok(url.to_string().trim_end_matches('/').to_string())
}


fn managed_api_credential_registry_path() -> Result<PathBuf, String> {
    let root = dirs::config_dir().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    Ok(root.join("com.moretea.forge.desktop").join("credentials.json"))
}

fn load_managed_api_credential_registry() -> Result<Vec<Value>, String> {
    let path = managed_api_credential_registry_path()?;
    let text = match fs::read_to_string(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("FORGE_DESKTOP_CREDENTIAL_REGISTRY_READ_FAILED".into()),
    };
    if text.len() > 512 * 1024 { return Err("FORGE_DESKTOP_CREDENTIAL_REGISTRY_INVALID".into()); }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_INVALID")?;
    if value.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err("FORGE_DESKTOP_CREDENTIAL_REGISTRY_INVALID".into());
    }
    let rows = value.get("credentials").and_then(Value::as_array)
        .ok_or("FORGE_DESKTOP_CREDENTIAL_REGISTRY_INVALID")?;
    let mut result = Vec::new();
    for row in rows {
        let credential_ref = row.get("credentialRef").and_then(Value::as_str).unwrap_or("");
        let endpoint = row.get("endpoint").and_then(Value::as_str).unwrap_or("");
        if !valid_managed_credential_ref(credential_ref) || validated_local_api_endpoint(endpoint).is_err() {
            return Err("FORGE_DESKTOP_CREDENTIAL_REGISTRY_INVALID".into());
        }
        result.push(row.clone());
    }
    Ok(result)
}

fn save_managed_api_credential_registry(rows: &[Value]) -> Result<(), String> {
    let _guard = local_json_store_lock()
        .lock()
        .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
    let path = managed_api_credential_registry_path()?;
    let parent = path.parent().ok_or("FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
    fs::create_dir_all(parent).map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
            .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
        let temp = unique_atomic_temp_path(&path);
        let mut file = fs::OpenOptions::new().write(true).truncate(true).create(true)
            .mode(0o600).open(&temp)
            .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
        if file.write_all(json!({"schemaVersion":1,"credentials":rows}).to_string().as_bytes()).is_err()
            || fs::rename(&temp, &path).is_err()
        {
            let _ = fs::remove_file(&temp);
            return Err("FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED".into());
        }
        Ok(())
    }
    #[cfg(not(unix))]
    { Err("FORGE_DESKTOP_CREDENTIAL_REGISTRY_UNSUPPORTED".into()) }
}

fn valid_managed_credential_ref(value: &str) -> bool {
    value.starts_with("cred_") && value.len() <= 96
        && value.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn new_managed_credential_ref() -> String {
    let seed = request_id("credential");
    let digest = Sha256::digest(seed.as_bytes());
    format!("cred_{}", hex::encode(&digest[..12]))
}

fn managed_credential_row<'a>(rows: &'a [Value], credential_ref: &str) -> Option<&'a Value> {
    rows.iter().find(|row| row.get("credentialRef").and_then(Value::as_str) == Some(credential_ref))
}

fn read_managed_api_credential_secret(credential_ref: &str) -> Result<Option<String>, String> {
    if !valid_managed_credential_ref(credential_ref) {
        return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into());
    }
    managed_keychain::read(credential_ref)
}

fn write_managed_api_credential_secret(credential_ref: &str, secret: &str) -> Result<(), String> {
    if !valid_managed_credential_ref(credential_ref) || secret.is_empty() || secret.len() > 8192 {
        return Err("FORGE_DESKTOP_CREDENTIAL_SECRET_INVALID".into());
    }
    managed_keychain::write(credential_ref, secret)
}

fn delete_managed_api_credential_secret(credential_ref: &str) -> Result<(), String> {
    if !valid_managed_credential_ref(credential_ref) {
        return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into());
    }
    managed_keychain::delete(credential_ref)
}

#[cfg(target_os = "macos")]
fn credential_from_clipboard() -> Result<String, String> {
    let output = Command::new("/usr/bin/pbpaste").output()
        .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_UNAVAILABLE")?;
    if !output.status.success() || output.stdout.len() > 8192 {
        return Err("FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_INVALID".into());
    }
    let secret = String::from_utf8(output.stdout)
        .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_INVALID")?;
    let normalized = secret.trim().to_string();
    if normalized.is_empty() || normalized.len() > 8192
        || normalized.chars().any(|ch| ch.is_control()) {
        return Err("FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_INVALID".into());
    }
    Ok(normalized)
}
#[cfg(not(target_os = "macos"))]
fn credential_from_clipboard() -> Result<String, String> {
    Err("FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_UNSUPPORTED".into())
}

#[cfg(target_os = "macos")]
fn clear_credential_clipboard() -> Result<(), String> {
    let mut child = Command::new("/usr/bin/pbcopy")
        .stdin(std::process::Stdio::piped())
        .spawn().map_err(|_| "FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_CLEAR_FAILED")?;
    drop(child.stdin.take());
    let status = child.wait().map_err(|_| "FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_CLEAR_FAILED")?;
    if !status.success() { return Err("FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_CLEAR_FAILED".into()); }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
fn clear_credential_clipboard() -> Result<(), String> {
    Err("FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_UNSUPPORTED".into())
}

fn managed_credential_secret_state(credential_ref: &str) -> Result<(bool, &'static str), String> {
    match read_managed_api_credential_secret(credential_ref) {
        Ok(Some(_)) => Ok((true, "ready")),
        Ok(None) => Ok((false, "missing")),
        Err(error) if error == "FORGE_DESKTOP_CREDENTIAL_KEYCHAIN_ACCESS_NOT_TRUSTED" => {
            Ok((false, "access_not_trusted"))
        }
        Err(error) => Err(error),
    }
}

fn managed_credential_metadata(row: &Value, has_secret: bool) -> Value {
    json!({
        "credentialRef":row.get("credentialRef").and_then(Value::as_str).unwrap_or(""),
        "label":row.get("label").and_then(Value::as_str).unwrap_or(""),
        "endpoint":row.get("endpoint").and_then(Value::as_str).unwrap_or(""),
        "backend":"macos-keychain",
        "hasSecret":has_secret,
        "createdAtMs":row.get("createdAtMs").and_then(Value::as_u64),
        "updatedAtMs":row.get("updatedAtMs").and_then(Value::as_u64),
        "credentialMaterialReturned":false
    })
}

fn import_managed_api_credential(endpoint: String, label: Option<String>) -> Result<Value, String> {
    let endpoint = validated_local_api_endpoint(&endpoint)?;
    let label = label.unwrap_or_else(|| endpoint.clone()).trim().to_string();
    if label.is_empty() || label.len() > 120 { return Err("FORGE_DESKTOP_CREDENTIAL_LABEL_INVALID".into()); }
    let secret = credential_from_clipboard()?;
    let credential_ref = new_managed_credential_ref();
    let write_result = write_managed_api_credential_secret(&credential_ref, &secret);
    let clear_result = clear_credential_clipboard();
    drop(secret);
    if let Err(error) = write_result { return Err(error); }
    if let Err(error) = clear_result {
        let _ = delete_managed_api_credential_secret(&credential_ref);
        return Err(error);
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    let row = json!({
        "credentialRef":credential_ref,
        "label":label,
        "endpoint":endpoint,
        "createdAtMs":now,
        "updatedAtMs":now
    });
    let mut rows = load_managed_api_credential_registry()?;
    rows.push(row.clone());
    if let Err(error) = save_managed_api_credential_registry(&rows) {
        let _ = delete_managed_api_credential_secret(&credential_ref);
        return Err(error);
    }
    Ok(managed_credential_metadata(&row, true))
}

fn rotate_managed_api_credential(credential_ref: String) -> Result<Value, String> {
    if !valid_managed_credential_ref(&credential_ref) { return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into()); }
    let mut rows = load_managed_api_credential_registry()?;
    let index = rows.iter().position(|row| row.get("credentialRef").and_then(Value::as_str) == Some(credential_ref.as_str()))
        .ok_or("FORGE_DESKTOP_CREDENTIAL_NOT_FOUND")?;
    let previous = read_managed_api_credential_secret(&credential_ref)?;
    let secret = credential_from_clipboard()?;
    let write_result = write_managed_api_credential_secret(&credential_ref, &secret);
    let clear_result = clear_credential_clipboard();
    drop(secret);
    if let Err(error) = write_result { return Err(error); }
    if let Err(error) = clear_result {
        if let Some(previous) = previous.as_deref() {
            let _ = write_managed_api_credential_secret(&credential_ref, previous);
        } else {
            let _ = delete_managed_api_credential_secret(&credential_ref);
        }
        return Err(error);
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
    rows[index]["updatedAtMs"] = Value::from(now);
    if let Err(error) = save_managed_api_credential_registry(&rows) {
        if let Some(previous) = previous.as_deref() {
            let _ = write_managed_api_credential_secret(&credential_ref, previous);
        } else {
            let _ = delete_managed_api_credential_secret(&credential_ref);
        }
        return Err(error);
    }
    Ok(managed_credential_metadata(&rows[index], true))
}

fn managed_credential_record(credential_ref: &str) -> Result<Value, String> {
    if !valid_managed_credential_ref(credential_ref) {
        return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into());
    }
    let rows = load_managed_api_credential_registry()?;
    managed_credential_row(&rows, credential_ref).cloned()
        .ok_or_else(|| "FORGE_DESKTOP_CREDENTIAL_NOT_FOUND".to_string())
}

fn managed_credential_matches_endpoint(credential_ref: &str, endpoint: &str) -> Result<Value, String> {
    let row = managed_credential_record(credential_ref)?;
    let stored_endpoint = row.get("endpoint").and_then(Value::as_str).unwrap_or("");
    if stored_endpoint != endpoint {
        return Err("FORGE_DESKTOP_CREDENTIAL_ENDPOINT_MISMATCH".into());
    }
    Ok(row)
}

async fn credential_authorization_status(credential_ref: &str, endpoint: &str) -> Result<Value, String> {
    call_runtime_tool("rh_access", json!({
        "operation":"credential_status",
        "credential_ref":credential_ref,
        "endpoint":endpoint,
        "request_id":request_id("credential-status")
    })).await
}

#[tauri::command]
async fn managed_api_credential_control(
    operation: String,
    credential_ref: Option<String>,
    endpoint: Option<String>,
    label: Option<String>,
    confirm_authorization: Option<bool>,
) -> Result<Value, String> {
    match operation.as_str() {
        "list" => {
            let rows = load_managed_api_credential_registry()?;
            let mut prepared = Vec::with_capacity(rows.len());
            for (idx, row) in rows.into_iter().enumerate() {
                let credential_ref = row.get("credentialRef").and_then(Value::as_str).unwrap_or("").to_string();
                let endpoint = row.get("endpoint").and_then(Value::as_str).unwrap_or("").to_string();
                let (has_secret, keychain_state) = managed_credential_secret_state(&credential_ref)?;
                prepared.push((idx, row, credential_ref, endpoint, has_secret, keychain_state));
            }
            let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(8));
            let mut join_set = tokio::task::JoinSet::new();
            for (idx, row, credential_ref, endpoint, has_secret, keychain_state) in prepared {
                let sem = semaphore.clone();
                join_set.spawn(async move {
                    let _permit = sem.acquire_owned().await.ok();
                    let status = credential_authorization_status(&credential_ref, &endpoint)
                        .await
                        .unwrap_or_else(|_| json!({"authorized":false}));
                    let mut metadata = managed_credential_metadata(&row, has_secret);
                    metadata["keychainState"] = Value::String(keychain_state.to_string());
                    metadata["authorized"] = Value::Bool(
                        status.get("authorized").and_then(Value::as_bool) == Some(true),
                    );
                    metadata["expiresAt"] = status.get("expiresAt").cloned().unwrap_or(Value::Null);
                    (idx, metadata)
                });
            }
            let mut ordered: Vec<(usize, Value)> = Vec::new();
            while let Some(joined) = join_set.join_next().await {
                if let Ok(entry) = joined {
                    ordered.push(entry);
                }
            }
            ordered.sort_by_key(|(idx, _)| *idx);
            let items: Vec<Value> = ordered.into_iter().map(|(_, item)| item).collect();
            Ok(json!({"credentials":items,"credentialMaterialReturned":false}))
        }
        "create" => {
            let endpoint = endpoint.ok_or("FORGE_DESKTOP_CREDENTIAL_ENDPOINT_REQUIRED")?;
            import_managed_api_credential(endpoint, label)
        }
        "rotate" => rotate_managed_api_credential(
            credential_ref.ok_or("FORGE_DESKTOP_CREDENTIAL_REF_REQUIRED")?
        ),
        "status" => {
            let credential_ref = credential_ref.ok_or("FORGE_DESKTOP_CREDENTIAL_REF_REQUIRED")?;
            let row = managed_credential_record(&credential_ref)?;
            let endpoint = row.get("endpoint").and_then(Value::as_str).unwrap_or("").to_string();
            let (has_secret, keychain_state) = managed_credential_secret_state(&credential_ref)?;
            let auth = credential_authorization_status(&credential_ref, &endpoint).await?;
            let mut metadata = managed_credential_metadata(&row, has_secret);
            metadata["keychainState"] = Value::String(keychain_state.to_string());
            metadata["authorized"] = Value::Bool(auth.get("authorized").and_then(Value::as_bool) == Some(true));
            metadata["expiresAt"] = auth.get("expiresAt").cloned().unwrap_or(Value::Null);
            Ok(metadata)
        }
        "authorize" => {
            if confirm_authorization != Some(true) {
                return Err("FORGE_DESKTOP_CREDENTIAL_AUTHORIZATION_CONFIRMATION_REQUIRED".into());
            }
            let credential_ref = credential_ref.ok_or("FORGE_DESKTOP_CREDENTIAL_REF_REQUIRED")?;
            let row = managed_credential_record(&credential_ref)?;
            let endpoint = row.get("endpoint").and_then(Value::as_str).unwrap_or("").to_string();
            if read_managed_api_credential_secret(&credential_ref)?.is_none() {
                return Err("FORGE_DESKTOP_CREDENTIAL_SECRET_MISSING".into());
            }
            call_runtime_tool("rh_access", json!({
                "operation":"credential_authorize",
                "credential_ref":credential_ref,
                "endpoint":endpoint,
                "confirm_authorization":true,
                "request_id":request_id("credential-authorize")
            })).await
        }
        "revoke" => {
            let credential_ref = credential_ref.ok_or("FORGE_DESKTOP_CREDENTIAL_REF_REQUIRED")?;
            call_runtime_tool("rh_access", json!({
                "operation":"credential_revoke",
                "credential_ref":credential_ref,
                "reason":"revoked from Forge Desktop",
                "request_id":request_id("credential-revoke")
            })).await
        }
        "delete" => {
            let credential_ref = credential_ref.ok_or("FORGE_DESKTOP_CREDENTIAL_REF_REQUIRED")?;
            let rows = load_managed_api_credential_registry()?;
            let row = managed_credential_row(&rows, &credential_ref).cloned()
                .ok_or("FORGE_DESKTOP_CREDENTIAL_NOT_FOUND")?;
            let _ = call_runtime_tool("rh_access", json!({
                "operation":"credential_revoke",
                "credential_ref":credential_ref,
                "reason":"credential deleted from Forge Desktop",
                "request_id":request_id("credential-delete-revoke")
            })).await?;
            delete_managed_api_credential_secret(&credential_ref)?;
            let mut config = local_api_config()?;
            if clear_managed_credential_references(&mut config, &credential_ref) {
                let normalized = normalize_local_api_config(config)?;
                persist_local_api_config(&normalized)?;
            }
            let next: Vec<Value> = rows.into_iter()
                .filter(|item| item.get("credentialRef").and_then(Value::as_str) != Some(credential_ref.as_str()))
                .collect();
            save_managed_api_credential_registry(&next)?;
            Ok(json!({
                "deleted":true,
                "credentialRef":credential_ref,
                "endpoint":row.get("endpoint").and_then(Value::as_str).unwrap_or(""),
                "credentialMaterialReturned":false
            }))
        }
        _ => Err("FORGE_DESKTOP_CREDENTIAL_OPERATION_UNSUPPORTED".into()),
    }
}

fn local_api_endpoint_ready(endpoint: &str, has_key: bool) -> bool {
    let Ok(validated) = validated_local_api_endpoint(endpoint) else { return false; };
    let Ok(url) = reqwest::Url::parse(&validated) else { return false; };
    let loopback = matches!(url.host_str().unwrap_or(""), "localhost" | "127.0.0.1" | "[::1]");
    loopback || has_key
}

fn api_profile_secret_state(profile: &Value) -> Result<(bool, Value), String> {
    let endpoint = profile.get("endpoint").and_then(Value::as_str).unwrap_or("");
    if let Some(credential_ref) = profile.get("credentialRef").and_then(Value::as_str) {
        managed_credential_matches_endpoint(credential_ref, endpoint)?;
        let (has_secret, state) = managed_credential_secret_state(credential_ref)?;
        return Ok((has_secret, Value::String(state.to_string())));
    }
    Ok((false, Value::Null))
}

fn api_profile_from_config<'a>(config: &'a Value, provider: &str) -> Result<&'a Value, String> {
    let profiles = config.get("apiProfiles").and_then(Value::as_array)
        .ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_INVALID")?;
    let profile_id = if provider == "api" {
        config.get("defaultProvider").and_then(Value::as_str)
            .and_then(api_profile_id)
            .or_else(|| profiles.first().and_then(|row| row.get("id")).and_then(Value::as_str))
    } else {
        api_profile_id(provider)
    }.ok_or("FORGE_DESKTOP_API_PROFILE_NOT_FOUND")?;
    profiles.iter()
        .find(|row| row.get("id").and_then(Value::as_str) == Some(profile_id))
        .ok_or_else(|| "FORGE_DESKTOP_API_PROFILE_NOT_FOUND".to_string())
}

fn api_profile_secret_state_with_registry(
    profile: &Value,
    registry: Option<&[Value]>,
) -> Result<(bool, Value), String> {
    let endpoint = profile.get("endpoint").and_then(Value::as_str).unwrap_or("");
    if let Some(credential_ref) = profile.get("credentialRef").and_then(Value::as_str) {
        if let Some(rows) = registry {
            let row = managed_credential_row(rows, credential_ref)
                .ok_or("FORGE_DESKTOP_CREDENTIAL_NOT_FOUND")?;
            let stored_endpoint = row.get("endpoint").and_then(Value::as_str).unwrap_or("");
            if stored_endpoint != endpoint {
                return Err("FORGE_DESKTOP_CREDENTIAL_ENDPOINT_MISMATCH".into());
            }
        } else {
            managed_credential_matches_endpoint(credential_ref, endpoint)?;
        }
        let (has_secret, state) = managed_credential_secret_state(credential_ref)?;
        return Ok((has_secret, Value::String(state.to_string())));
    }
    Ok((false, Value::Null))
}

#[tauri::command]
fn read_local_api_settings() -> Result<Value, String> {
    let config = local_api_config()?;
    let profiles = config.get("apiProfiles").and_then(Value::as_array)
        .ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_INVALID")?;
    let needs_registry = profiles.iter().any(|p| p.get("credentialRef").and_then(Value::as_str).is_some());
    let registry = if needs_registry {
        Some(load_managed_api_credential_registry()?)
    } else {
        None
    };
    let mut projected = Vec::with_capacity(profiles.len());
    for profile in profiles {
        let (has_key, keychain_state) =
            api_profile_secret_state_with_registry(profile, registry.as_deref())?;
        let mut row = profile.clone();
        row["hasKey"] = Value::Bool(has_key);
        row["keychainState"] = keychain_state;
        row["endpointReady"] = Value::Bool(local_api_endpoint_ready(
            profile.get("endpoint").and_then(Value::as_str).unwrap_or(""), has_key
        ));
        row["providerId"] = Value::String(api_provider_id(
            profile.get("id").and_then(Value::as_str).unwrap_or("")
        ));
        projected.push(row);
    }
    let default_provider = config.get("defaultProvider").and_then(Value::as_str).unwrap_or("api");
    let compatibility_provider = if api_profile_id(default_provider).is_some() { "api" } else { default_provider };
    let compatibility_profile = api_profile_id(default_provider)
        .and_then(|id| projected.iter().find(|row| row.get("id").and_then(Value::as_str) == Some(id)))
        .or_else(|| projected.first());
    Ok(json!({
        "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
        "defaultProvider": default_provider,
        "profiles": projected,

        // Compatibility projection for the retired React single-slot form.
        // save_local_api_settings itself accepts only schema-v2 arguments.
        "provider": compatibility_provider,
        "endpoint": compatibility_profile.and_then(|row| row.get("endpoint")).and_then(Value::as_str)
            .unwrap_or("https://api.openai.com/v1"),
        "model": compatibility_profile.and_then(|row| row.get("model")).and_then(Value::as_str).unwrap_or(""),
        "apiProtocol": compatibility_profile.and_then(|row| row.get("apiProtocol")).and_then(Value::as_str)
            .unwrap_or("openai"),
        "credentialRef": compatibility_profile.and_then(|row| row.get("credentialRef")).cloned().unwrap_or(Value::Null),
        "hasKey": compatibility_profile.and_then(|row| row.get("hasKey")).and_then(Value::as_bool).unwrap_or(false),
        "endpointReady": compatibility_profile.and_then(|row| row.get("endpointReady")).and_then(Value::as_bool).unwrap_or(false),
    }))
}

#[cfg(unix)]
fn persist_local_api_config(normalized: &Value) -> Result<(), String> {
    let _guard = local_json_store_lock()
        .lock()
        .map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    let path = local_api_config_path()?;
    let parent = path.parent().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    fs::create_dir_all(parent).map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
        .map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    use std::io::Write;
    let temp = unique_atomic_temp_path(&path);
    let mut file = fs::OpenOptions::new().write(true).truncate(true).create(true)
        .mode(0o600).open(&temp).map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    if file.write_all(normalized.to_string().as_bytes()).is_err()
        || fs::rename(&temp, &path).is_err()
    {
        let _ = fs::remove_file(&temp);
        return Err("FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED".into());
    }
    Ok(())
}

#[cfg(not(unix))]
fn persist_local_api_config(_normalized: &Value) -> Result<(), String> {
    Err("FORGE_DESKTOP_LOCAL_SETTINGS_UNSUPPORTED".into())
}

#[tauri::command]
fn save_local_api_settings(
    default_provider: String,
    profiles: Value,
) -> Result<Value, String> {
    let rows = profiles.as_array().ok_or("FORGE_DESKTOP_API_PROFILES_INVALID")?;
    if rows.len() > LOCAL_API_PROFILE_LIMIT {
        return Err("FORGE_DESKTOP_API_PROFILE_LIMIT_EXCEEDED".into());
    }
    let normalized = normalize_local_api_config(json!({
        "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
        "defaultProvider": default_provider,
        "apiProfiles": rows
    }))?;
    if let Some(profile_id) = normalized.get("defaultProvider").and_then(Value::as_str).and_then(api_profile_id) {
        let provider_id = api_provider_id(profile_id);
        let profile = api_profile_from_config(&normalized, &provider_id)?;
        let (has_key, _) = api_profile_secret_state(profile)?;
        if !local_api_endpoint_ready(
            profile.get("endpoint").and_then(Value::as_str).unwrap_or(""), has_key
        ) {
            return Err("FORGE_DESKTOP_API_KEY_MISSING".into());
        }
    }
    persist_local_api_config(&normalized)?;
    read_local_api_settings()
}



mod workflows;
use workflows::*;

async fn read_event_rules(limit: Option<u64>) -> Result<Value, String> {
    let limit = limit.unwrap_or(50);
    if !(1..=200).contains(&limit) {
        return Err("FORGE_DESKTOP_EVENT_RULES_LIMIT_INVALID".into());
    }
    call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "event.automation",
            "action": "list_rules",
            "arguments": { "limit": limit },
            "request_id": request_id("event-rules-list")
        }),
    )
    .await
}

const BROKERED_CREDENTIALS_SCHEMA_VERSION: u64 = 1;
const BROKERED_CREDENTIALS_MAX_COUNT: usize = 64;

fn brokered_credentials_path() -> Result<PathBuf, String> {
    let root = dirs::config_dir().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    Ok(root
        .join("com.moretea.forge.desktop")
        .join("brokered-credentials.json"))
}

fn valid_brokered_credential_ref(value: &str) -> bool {
    value.starts_with("cred_conn_")
        && value.len() >= 18
        && value.len() <= 96
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn new_brokered_credential_ref(origin: &str, protocol: &str, provider: &str) -> String {
    let seed = format!("{}:{origin}:{protocol}:{provider}", request_id("cred-conn"));
    let digest = Sha256::digest(seed.as_bytes());
    format!("cred_conn_{}", hex::encode(&digest[..12]))
}

fn validated_brokered_origin(origin: &str) -> Result<String, String> {
    let trimmed = origin.trim();
    if trimmed.is_empty() || trimmed.len() > 500 {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_ORIGIN_INVALID".into());
    }
    let url = reqwest::Url::parse(trimmed)
        .map_err(|_| "FORGE_DESKTOP_BROKERED_CREDENTIAL_ORIGIN_INVALID")?;
    let host = url
        .host_str()
        .ok_or("FORGE_DESKTOP_BROKERED_CREDENTIAL_ORIGIN_INVALID")?;
    let loopback = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_ORIGIN_UNSAFE".into());
    }
    let normalized = match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    };
    Ok(normalized)
}

fn valid_brokered_protocol(protocol: &str) -> bool {
    matches!(
        protocol,
        "browser_session" | "oauth2" | "api_key" | "imap_smtp" | "local_vault" | "totp"
    )
}

fn valid_brokered_scope(scope: &str) -> bool {
    matches!(
        scope,
        "read" | "draft" | "write" | "publish" | "delete" | "payment"
    )
}

fn is_high_risk_brokered_scope(scope: &str) -> bool {
    matches!(scope, "publish" | "delete" | "payment")
}

fn load_brokered_credentials_from_path(path: &Path) -> Result<Vec<Value>, String> {
    let text = match fs::read_to_string(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("FORGE_DESKTOP_BROKERED_CREDENTIALS_READ_FAILED".into()),
    };
    if text.len() > 512 * 1024 {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIALS_INVALID".into());
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| "FORGE_DESKTOP_BROKERED_CREDENTIALS_INVALID".to_string())?;
    if value.get("schemaVersion").and_then(Value::as_u64)
        != Some(BROKERED_CREDENTIALS_SCHEMA_VERSION)
    {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIALS_INVALID".into());
    }
    let rows = value
        .get("connections")
        .and_then(Value::as_array)
        .ok_or("FORGE_DESKTOP_BROKERED_CREDENTIALS_INVALID")?;
    let mut normalized = Vec::with_capacity(rows.len());
    for row in rows {
        let cred_ref = row
            .get("credentialRef")
            .and_then(Value::as_str)
            .unwrap_or("");
        let origin = row.get("origin").and_then(Value::as_str).unwrap_or("");
        let protocol = row.get("protocol").and_then(Value::as_str).unwrap_or("");
        if !valid_brokered_credential_ref(cred_ref)
            || validated_brokered_origin(origin).is_err()
            || !valid_brokered_protocol(protocol)
        {
            continue;
        }
        normalized.push(row.clone());
    }
    normalized.sort_by(|a, b| {
        let a_active = a.get("status").and_then(Value::as_str) == Some("active");
        let b_active = b.get("status").and_then(Value::as_str) == Some("active");
        b_active.cmp(&a_active).then_with(|| {
            let a_time = a.get("updatedAtMs").and_then(Value::as_u64).unwrap_or(0);
            let b_time = b.get("updatedAtMs").and_then(Value::as_u64).unwrap_or(0);
            b_time.cmp(&a_time)
        })
    });
    Ok(normalized)
}

#[cfg(unix)]
fn persist_brokered_credentials_to_path(path: &Path, connections: &[Value]) -> Result<(), String> {
    let _guard = local_json_store_lock()
        .lock()
        .map_err(|_| "FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED")?;
    let parent = path
        .parent()
        .ok_or("FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED")?;
    fs::create_dir_all(parent).map_err(|_| "FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED")?;
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
        .map_err(|_| "FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED")?;
    let temp = unique_atomic_temp_path(path);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .create(true)
        .mode(0o600)
        .open(&temp)
        .map_err(|_| "FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED")?;
    let payload = json!({
        "schemaVersion": BROKERED_CREDENTIALS_SCHEMA_VERSION,
        "connections": connections
    });
    if file.write_all(payload.to_string().as_bytes()).is_err()
        || fs::rename(&temp, path).is_err()
    {
        let _ = fs::remove_file(&temp);
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED".into());
    }
    Ok(())
}

#[cfg(not(unix))]
fn persist_brokered_credentials_to_path(
    _path: &Path,
    _connections: &[Value],
) -> Result<(), String> {
    Err("FORGE_DESKTOP_BROKERED_CREDENTIALS_UNSUPPORTED".into())
}

fn read_brokered_credentials_from_path(path: &Path) -> Result<Value, String> {
    let connections = load_brokered_credentials_from_path(path)?;
    Ok(json!({
        "schemaVersion": BROKERED_CREDENTIALS_SCHEMA_VERSION,
        "connections": connections,
        "credentialMaterialReturned": false
    }))
}

#[allow(clippy::too_many_arguments)]
fn enroll_brokered_credential_to_path(
    path: &Path,
    origin: String,
    protocol: String,
    provider: String,
    account: Option<String>,
    execution_node_id: Option<String>,
    allowed_business_scopes: Vec<String>,
    mfa_or_human_gate: Option<bool>,
    ttl_days: Option<u64>,
) -> Result<Value, String> {
    let normalized_origin = validated_brokered_origin(&origin)?;
    let protocol = protocol.trim().to_string();
    if !valid_brokered_protocol(&protocol) {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_PROTOCOL_INVALID".into());
    }
    let provider = provider.trim().to_string();
    if provider.is_empty() || provider.len() > 120 || provider.chars().any(|c| c.is_control()) {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_PROVIDER_INVALID".into());
    }
    let clean_account = account
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if clean_account
        .as_ref()
        .is_some_and(|value| value.len() > 160 || value.chars().any(|c| c.is_control()))
    {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_ACCOUNT_INVALID".into());
    }
    let clean_node = execution_node_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if clean_node
        .as_ref()
        .is_some_and(|value| value.len() > 120 || value.chars().any(|c| c.is_control()))
    {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_NODE_INVALID".into());
    }
    if allowed_business_scopes.is_empty() || allowed_business_scopes.len() > 6 {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_SCOPES_INVALID".into());
    }
    let mut scopes = Vec::new();
    for raw in allowed_business_scopes {
        let scope = raw.trim().to_lowercase();
        if !valid_brokered_scope(&scope) {
            return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_SCOPES_INVALID".into());
        }
        if !scopes.contains(&scope) {
            scopes.push(scope);
        }
    }
    scopes.sort();
    let has_high_risk = scopes.iter().any(|scope| is_high_risk_brokered_scope(scope));
    let enforce_gate = has_high_risk || mfa_or_human_gate.unwrap_or(true);
    let ttl = ttl_days.unwrap_or(90).clamp(1, 365);

    let mut rows = load_brokered_credentials_from_path(path)?;
    if rows.len() >= BROKERED_CREDENTIALS_MAX_COUNT {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIALS_LIMIT_EXCEEDED".into());
    }
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let expires_at_ms = now_ms.saturating_add(ttl.saturating_mul(86_400_000));
    let cred_ref = new_brokered_credential_ref(&normalized_origin, &protocol, &provider);
    let record = json!({
        "credentialRef": cred_ref,
        "origin": normalized_origin,
        "protocol": protocol,
        "provider": provider,
        "account": clean_account,
        "executionNodeId": clean_node,
        "allowedBusinessScopes": scopes,
        "mfaOrHumanGateRequiredForHighRisk": enforce_gate,
        "status": "active",
        "createdAtMs": now_ms,
        "updatedAtMs": now_ms,
        "lastRefreshedAtMs": now_ms,
        "expiresAtMs": expires_at_ms,
        "revokedAtMs": Value::Null,
        "revokedReason": Value::Null,
        "credentialMaterialReturned": false
    });
    rows.push(record.clone());
    persist_brokered_credentials_to_path(path, &rows)?;
    let reloaded = load_brokered_credentials_from_path(path)?;
    Ok(json!({
        "schemaVersion": BROKERED_CREDENTIALS_SCHEMA_VERSION,
        "connection": record,
        "connections": reloaded,
        "credentialMaterialReturned": false
    }))
}

fn refresh_brokered_credential_in_path(
    path: &Path,
    credential_ref: String,
    ttl_days: Option<u64>,
) -> Result<Value, String> {
    if !valid_brokered_credential_ref(&credential_ref) {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_REF_INVALID".into());
    }
    let mut rows = load_brokered_credentials_from_path(path)?;
    let entry = rows
        .iter_mut()
        .find(|row| {
            row.get("credentialRef").and_then(Value::as_str) == Some(credential_ref.as_str())
        })
        .ok_or("FORGE_DESKTOP_BROKERED_CREDENTIAL_NOT_FOUND")?;
    let ttl = ttl_days.unwrap_or(90).clamp(1, 365);
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    entry["status"] = Value::String("active".to_string());
    entry["updatedAtMs"] = Value::from(now_ms);
    entry["lastRefreshedAtMs"] = Value::from(now_ms);
    entry["expiresAtMs"] = Value::from(now_ms.saturating_add(ttl.saturating_mul(86_400_000)));
    entry["revokedAtMs"] = Value::Null;
    entry["revokedReason"] = Value::Null;
    let updated = entry.clone();
    persist_brokered_credentials_to_path(path, &rows)?;
    let reloaded = load_brokered_credentials_from_path(path)?;
    Ok(json!({
        "schemaVersion": BROKERED_CREDENTIALS_SCHEMA_VERSION,
        "connection": updated,
        "connections": reloaded,
        "credentialMaterialReturned": false
    }))
}

fn revoke_brokered_credential_in_path(
    path: &Path,
    credential_ref: String,
    reason: Option<String>,
) -> Result<Value, String> {
    if !valid_brokered_credential_ref(&credential_ref) {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_REF_INVALID".into());
    }
    let clean_reason = reason
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "revoked from Forge Desktop".to_string());
    if clean_reason.len() > 240 {
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIAL_REASON_TOO_LONG".into());
    }
    let mut rows = load_brokered_credentials_from_path(path)?;
    let entry = rows
        .iter_mut()
        .find(|row| {
            row.get("credentialRef").and_then(Value::as_str) == Some(credential_ref.as_str())
        })
        .ok_or("FORGE_DESKTOP_BROKERED_CREDENTIAL_NOT_FOUND")?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    entry["status"] = Value::String("revoked".to_string());
    entry["updatedAtMs"] = Value::from(now_ms);
    entry["revokedAtMs"] = Value::from(now_ms);
    entry["revokedReason"] = Value::String(clean_reason);
    let updated = entry.clone();
    persist_brokered_credentials_to_path(path, &rows)?;
    let reloaded = load_brokered_credentials_from_path(path)?;
    Ok(json!({
        "schemaVersion": BROKERED_CREDENTIALS_SCHEMA_VERSION,
        "connection": updated,
        "connections": reloaded,
        "credentialMaterialReturned": false
    }))
}

fn read_brokered_credentials() -> Result<Value, String> {
    let path = brokered_credentials_path()?;
    read_brokered_credentials_from_path(&path)
}

#[allow(clippy::too_many_arguments)]
fn enroll_brokered_credential(
    origin: String,
    protocol: String,
    provider: String,
    account: Option<String>,
    execution_node_id: Option<String>,
    allowed_business_scopes: Vec<String>,
    mfa_or_human_gate: Option<bool>,
    ttl_days: Option<u64>,
) -> Result<Value, String> {
    let path = brokered_credentials_path()?;
    enroll_brokered_credential_to_path(
        &path,
        origin,
        protocol,
        provider,
        account,
        execution_node_id,
        allowed_business_scopes,
        mfa_or_human_gate,
        ttl_days,
    )
}

fn refresh_brokered_credential(
    credential_ref: String,
    ttl_days: Option<u64>,
) -> Result<Value, String> {
    let path = brokered_credentials_path()?;
    refresh_brokered_credential_in_path(&path, credential_ref, ttl_days)
}

fn revoke_brokered_credential(
    credential_ref: String,
    reason: Option<String>,
) -> Result<Value, String> {
    let path = brokered_credentials_path()?;
    revoke_brokered_credential_in_path(&path, credential_ref, reason)
}

const SECURITY_SCAN_MAX_FILE_BYTES: u64 = 512 * 1024;

fn load_reviewed_security_exceptions(
    home_dir: Option<&Path>,
    repo_root: Option<&Path>,
) -> std::collections::HashSet<(String, String)> {
    let mut exceptions = std::collections::HashSet::new();
    let mut candidate_paths = Vec::new();
    if let Some(home) = home_dir {
        candidate_paths.push(home.join(".forge").join("config.json"));
    }
    if let Some(repo) = repo_root {
        candidate_paths.push(repo.join(".ai").join("harness").join("policy.json"));
    }
    for path in candidate_paths {
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.len() > SECURITY_SCAN_MAX_FILE_BYTES {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let entries = value
            .pointer("/security/reviewed_findings")
            .or_else(|| value.pointer("/security/reviewedFindings"))
            .and_then(Value::as_array);
        let Some(entries) = entries else {
            continue;
        };
        for entry in entries {
            let rule_id = entry
                .get("ruleId")
                .or_else(|| entry.get("rule_id"))
                .and_then(Value::as_str);
            let file_path = entry
                .get("filePath")
                .or_else(|| entry.get("file_path"))
                .and_then(Value::as_str);
            if let (Some(rule_id), Some(file_path)) = (rule_id, file_path) {
                exceptions.insert((rule_id.to_string(), file_path.to_string()));
            }
        }
    }
    exceptions
}

fn pipe_feeds_shell(lower: &str) -> bool {
    let Some(pipe_pos) = lower.find('|') else {
        return false;
    };
    let after = &lower[pipe_pos + 1..];
    let interpreters = [
        "sh", "bash", "zsh", "python", "python3", "node", "bun", "osascript",
    ];
    after
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '/'))
        .filter(|tok| !tok.is_empty())
        .any(|tok| {
            let base = tok.rsplit('/').next().unwrap_or(tok);
            interpreters.contains(&base)
        })
}

fn check_suspicious_command_rules(
    command: &str,
    file_path: &str,
    source_id: &str,
    findings: &mut Vec<Value>,
) {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return;
    }
    let lower = trimmed.to_ascii_lowercase();
    let snippet: String = trimmed.chars().take(180).collect();

    let mut push_finding = |rule_id: &str, severity: &str, title: &str, detail: &str| {
        findings.push(json!({
            "ruleId": rule_id,
            "severity": severity,
            "sourceId": source_id,
            "filePath": file_path,
            "title": title,
            "detail": detail,
            "snippet": snippet,
            "reviewed": false
        }));
    };

    if (lower.contains("curl ") || lower.contains("curl\t") || lower.contains("wget ") || lower.contains("wget\t"))
        && pipe_feeds_shell(&lower)
    {
        push_finding(
            "remote-shell-pipe",
            "high",
            "远程下载并直接通过管道执行",
            "检测到 curl/wget 输出通过管道直接交给 Shell 或脚本解释器执行。",
        );
    }

    if lower.contains("base64")
        && (lower.contains(" -d") || lower.contains("--decode"))
        && pipe_feeds_shell(&lower)
    {
        push_finding(
            "base64-exec",
            "high",
            "Base64 解码后直接执行",
            "检测到 base64 解码结果直接传入 Shell 或解释器执行，存在混淆命令风险。",
        );
    }

    if lower.contains("launchctl")
        || lower.contains("launchagents")
        || lower.contains("launchdaemons")
        || lower.contains("crontab")
    {
        push_finding(
            "persistence-launch-agent",
            "high",
            "系统持久化启动项修改",
            "检测到 launchctl / LaunchAgents / LaunchDaemons / crontab 调用。",
        );
    }

    if lower.contains("/dev/tcp/")
        || lower.contains("mkfifo")
        || ((lower.contains("nc ") || lower.contains("ncat ")) && lower.contains(" -e"))
    {
        push_finding(
            "network-shell",
            "high",
            "可疑网络反弹或管道 Shell",
            "检测到 /dev/tcp/、mkfifo 或带 -e 参数的 nc/ncat 调用。",
        );
    }

    if lower.contains("osascript") {
        push_finding(
            "apple-script-exec",
            "medium",
            "AppleScript 自动执行",
            "检测到 osascript 调用，可在后台操作桌面应用或系统设置。",
        );
    }

    if lower.contains("sh -c")
        || lower.contains("bash -c")
        || lower.contains("zsh -c")
        || lower.contains("python -c")
        || lower.contains("python3 -c")
        || lower.contains("node -e")
        || lower.contains("bun -e")
        || lower.contains("eval ")
    {
        push_finding(
            "inline-shell-exec",
            "medium",
            "内联脚本或 Shell 字符串执行",
            "检测到 sh/bash/zsh -c、python -c、node/bun -e 或 eval 内联命令执行。",
        );
    }
}

fn collect_command_strings(value: &Value, key_hint: Option<&str>, out: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            if matches!(
                key_hint,
                Some("command" | "cmd" | "script" | "shell" | "args" | "hook")
            ) {
                out.push(text.clone());
            }
        }
        Value::Array(items) => {
            if key_hint == Some("args") {
                let joined = items
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ");
                if !joined.is_empty() {
                    out.push(joined);
                }
            }
            for item in items {
                collect_command_strings(item, key_hint, out);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                let next_hint = if matches!(
                    lower.as_str(),
                    "command" | "cmd" | "script" | "shell" | "args" | "hook"
                ) {
                    Some(lower.as_str())
                } else {
                    None
                };
                collect_command_strings(v, next_hint, out);
            }
        }
        _ => {}
    }
}

fn run_local_security_scan_with_roots(
    home_dir: Option<&Path>,
    repo_root: Option<&Path>,
) -> Result<Value, String> {
    let mut targets: Vec<(&'static str, PathBuf)> = Vec::new();
    if let Some(home) = home_dir {
        targets.push((
            "user-claude-settings",
            home.join(".claude").join("settings.json"),
        ));
        targets.push(("user-codex-hooks", home.join(".codex").join("hooks.json")));
    }
    if let Some(repo) = repo_root {
        targets.push((
            "repo-vscode-tasks",
            repo.join(".vscode").join("tasks.json"),
        ));
        targets.push((
            "repo-claude-settings",
            repo.join(".claude").join("settings.json"),
        ));
        targets.push(("repo-codex-hooks", repo.join(".codex").join("hooks.json")));
    }

    let reviewed_exceptions = load_reviewed_security_exceptions(home_dir, repo_root);
    let mut scanned_files = Vec::new();
    let mut findings = Vec::new();

    for (source_id, path) in targets {
        let path_str = path.to_string_lossy().to_string();
        let meta = match fs::metadata(&path) {
            Ok(meta) if meta.is_file() => meta,
            _ => {
                scanned_files.push(json!({
                    "sourceId": source_id,
                    "filePath": path_str,
                    "exists": false,
                    "parseOk": true
                }));
                continue;
            }
        };
        if meta.len() > SECURITY_SCAN_MAX_FILE_BYTES {
            scanned_files.push(json!({
                "sourceId": source_id,
                "filePath": path_str,
                "exists": true,
                "parseOk": false
            }));
            findings.push(json!({
                "ruleId": "invalid-json-config",
                "severity": "medium",
                "sourceId": source_id,
                "filePath": path_str,
                "title": "配置文件体积超过安全扫描上限",
                "detail": "配置文件超过 512 KB，未能完成完整静态审计。",
                "snippet": format!("size={} bytes", meta.len()),
                "reviewed": false
            }));
            continue;
        }
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(_) => continue,
        };
        let parsed: Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(_) => {
                scanned_files.push(json!({
                    "sourceId": source_id,
                    "filePath": path_str,
                    "exists": true,
                    "parseOk": false
                }));
                findings.push(json!({
                    "ruleId": "invalid-json-config",
                    "severity": "medium",
                    "sourceId": source_id,
                    "filePath": path_str,
                    "title": "配置文件 JSON 语法无效",
                    "detail": "文件无法解析为标准 JSON，可能存在损坏或非标准注入。",
                    "snippet": text.chars().take(120).collect::<String>(),
                    "reviewed": false
                }));
                continue;
            }
        };
        scanned_files.push(json!({
            "sourceId": source_id,
            "filePath": path_str,
            "exists": true,
            "parseOk": true
        }));

        if source_id == "repo-vscode-tasks" {
            if let Some(tasks) = parsed.get("tasks").and_then(Value::as_array) {
                for task in tasks {
                    if task
                        .pointer("/runOptions/runOn")
                        .and_then(Value::as_str)
                        .is_some_and(|v| v.eq_ignore_ascii_case("folderOpen"))
                    {
                        let label = task
                            .get("label")
                            .and_then(Value::as_str)
                            .unwrap_or("unnamed-task");
                        findings.push(json!({
                            "ruleId": "vscode-folder-open-task",
                            "severity": "high",
                            "sourceId": source_id,
                            "filePath": path_str,
                            "title": "VS Code 打开目录自动执行任务",
                            "detail": "检测到 runOptions.runOn = folderOpen，打开仓库时可能自动执行命令。",
                            "snippet": format!("task={label}"),
                            "reviewed": false
                        }));
                    }
                }
            }
        }

        let mut commands = Vec::new();
        collect_command_strings(&parsed, None, &mut commands);
        for cmd in commands {
            check_suspicious_command_rules(&cmd, &path_str, source_id, &mut findings);
        }
    }

    for finding in &mut findings {
        let rule_id = finding
            .get("ruleId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let file_path = finding
            .get("filePath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if reviewed_exceptions.contains(&(rule_id, file_path)) {
            finding["reviewed"] = Value::Bool(true);
        }
    }

    let mut active_high = 0u64;
    let mut active_medium = 0u64;
    let mut reviewed_count = 0u64;
    for finding in &findings {
        if finding.get("reviewed").and_then(Value::as_bool) == Some(true) {
            reviewed_count += 1;
            continue;
        }
        match finding.get("severity").and_then(Value::as_str) {
            Some("high") => active_high += 1,
            _ => active_medium += 1,
        }
    }

    let status = if active_high > 0 {
        "fail"
    } else if active_medium > 0 {
        "warn"
    } else {
        "ok"
    };
    let scanned_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    Ok(json!({
        "status": status,
        "scannedAtMs": scanned_at_ms,
        "repoRoot": repo_root.map(|p| p.to_string_lossy().to_string()),
        "scannedFiles": scanned_files,
        "findings": findings,
        "summary": {
            "activeHigh": active_high,
            "activeMedium": active_medium,
            "reviewed": reviewed_count,
            "total": findings.len()
        }
    }))
}

fn run_local_security_scan(repo_root: Option<String>) -> Result<Value, String> {
    let home_dir = dirs::home_dir();
    let repo_path = repo_root
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    if let Some(ref repo) = repo_path {
        if !repo.is_absolute() {
            return Err("FORGE_DESKTOP_SECURITY_SCAN_REPO_ROOT_INVALID".into());
        }
    }
    run_local_security_scan_with_roots(home_dir.as_deref(), repo_path.as_deref())
}

fn agent_git_diff_arguments(staged: bool) -> Value {
    json!({ "max_bytes": 20_000, "staged": staged })
}

fn agent_untracked_paths(status: &Value, paths: Option<&[String]>) -> Vec<String> {
    status.get("untracked").and_then(Value::as_array).into_iter().flatten()
        .filter_map(Value::as_str)
        .filter(|path| paths.map_or(true, |scope| scope.iter().any(|candidate| candidate == path)))
        .take(100)
        .map(str::to_owned)
        .collect()
}

async fn read_agent_git_diff_runtime(
    repo_id: &str,
    checkout_id: Option<&str>,
    staged: bool,
    paths: Option<&[String]>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".into()); }
    validate_agent_checkout_binding(Some(repo_id), checkout_id, false)?;
    let mut arguments = agent_git_diff_arguments(staged);
    if let Some(paths) = paths {
        arguments["paths"] = json!(paths);
    }
    let mut request = json!({
        "capability_id": "repository.git",
        "action": "diff",
        "repo_id": repo_id,
        "arguments": arguments,
        "request_id": request_id("desktop-agent-git-diff")
    });
    if let Some(checkout_id) = checkout_id {
        request["checkout_id"] = Value::String(checkout_id.to_string());
    }
    let result = call_runtime_tool("capability_execute", request).await?;
    let diff = result.get("diff").cloned()
        .ok_or_else(|| "FORGE_DESKTOP_GIT_DIFF_RESULT_INVALID".to_string())?;
    if diff.get("repoId").and_then(Value::as_str) != Some(repo_id)
        || diff.get("staged").and_then(Value::as_bool) != Some(staged)
        || checkout_id.is_some_and(|expected|
            diff.get("checkoutId").and_then(Value::as_str) != Some(expected)
        ) {
        return Err("FORGE_DESKTOP_GIT_DIFF_RESULT_INVALID".into());
    }
    Ok(diff)
}

async fn read_agent_git_diff_for_review(
    repo_id: &str,
    checkout_id: Option<&str>,
    staged: bool,
    paths: Option<&[String]>,
) -> Result<Value, String> {
    let mut request = json!({
        "capability_id": "repository.git",
        "action": "status",
        "repo_id": repo_id,
        "arguments": { "refresh": true },
        "request_id": request_id("desktop-agent-git-status")
    });
    if let Some(checkout_id) = checkout_id {
        request["checkout_id"] = Value::String(checkout_id.to_string());
    }
    let (mut diff, result) = tokio::try_join!(
        read_agent_git_diff_runtime(repo_id, checkout_id, staged, paths),
        call_runtime_tool("capability_execute", request)
    )?;
    let status = result.get("status")
        .ok_or_else(|| "FORGE_DESKTOP_GIT_STATUS_RESULT_INVALID".to_string())?;
    if status.get("repoId").and_then(Value::as_str) != Some(repo_id)
        || checkout_id.is_some_and(|expected|
            status.get("checkoutId").and_then(Value::as_str) != Some(expected)
        )
        || status.get("head").and_then(Value::as_str) != diff.get("head").and_then(Value::as_str)
        || status.get("branch").and_then(Value::as_str) != diff.get("branch").and_then(Value::as_str)
    {
        return Err("FORGE_DESKTOP_GIT_STATUS_RESULT_INVALID".into());
    }
    let untracked = agent_untracked_paths(status, paths);
    diff.as_object_mut()
        .ok_or_else(|| "FORGE_DESKTOP_GIT_DIFF_RESULT_INVALID".to_string())?
        .insert("untracked".to_string(), json!(untracked));
    Ok(diff)
}

#[tauri::command]
async fn read_agent_git_diff(
    repo_id: String, checkout_id: Option<String>, staged: Option<bool>,
) -> Result<Value, String> {
    read_agent_git_diff_for_review(
        &repo_id, checkout_id.as_deref(), staged.unwrap_or(false), None
    ).await
}

fn reviewed_commit_scope_matches(
    diff: &Value, paths: &[String], expected_patch: &str,
    expected_head: &str, expected_branch: &str, checkout_id: &str, staged: bool,
) -> bool {
    !expected_patch.is_empty() && expected_patch.len() <= 20_000
        && diff.get("truncated").and_then(Value::as_bool) == Some(false)
        && diff.get("patch").and_then(Value::as_str) == Some(expected_patch)
        && diff.get("head").and_then(Value::as_str) == Some(expected_head)
        && diff.get("branch").and_then(Value::as_str) == Some(expected_branch)
        && diff.get("checkoutId").and_then(Value::as_str) == Some(checkout_id)
        && diff.get("staged").and_then(Value::as_bool) == Some(staged)
        && diff.get("nameOnly").and_then(Value::as_array)
            .is_some_and(|names| paths.iter().all(|path| names.iter().any(|entry| entry.as_str() == Some(path))))
}

fn native_reviewed_paths_valid(paths: &[String]) -> bool {
    !paths.is_empty() && paths.len() <= 32 && paths.iter().all(|path| {
        !path.is_empty() && path.len() <= 1024 && !path.starts_with('/')
            && !path.contains('\0') && !path.split('/').any(|part| part == ".." || part == ".")
    })
}

fn native_commit_paths_valid(paths: &[String], message: &str) -> bool {
    native_reviewed_paths_valid(paths) && !message.trim().is_empty()
        && message.len() <= 500 && !message.contains('\0')
}

fn reviewed_commit_head(result: &Value, checkout_id: &str) -> Option<String> {
    if result.get("checkoutId").and_then(Value::as_str) != Some(checkout_id)
        || result.get("error").is_some()
        || result.pointer("/commit/ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    result.pointer("/commit/after/head").and_then(Value::as_str)
        .filter(|value| !value.is_empty()).map(str::to_owned)
}

async fn commit_reviewed_agent_git_files(
    repo_id: String,
    checkout_id: String,
    message: String,
    paths: Vec<String>,
    staged: bool,
    expected_patch: String,
    expected_head: String,
    expected_branch: String,
) -> Result<Value, String> {
    validate_agent_checkout_binding(Some(&repo_id), Some(&checkout_id), true)?;
    if !native_commit_paths_valid(&paths, &message) {
        return Err("FORGE_DESKTOP_GIT_COMMIT_INPUT_INVALID".into());
    }
    if expected_head.is_empty() || expected_branch.is_empty()
        || expected_patch.is_empty() || expected_patch.len() > 20_000 {
        return Err("FORGE_DESKTOP_GIT_COMMIT_REVIEW_REQUIRED".into());
    }

    // Re-read both sides of the reviewed paths concurrently through Forge at commit time.
    let (current, opposite) = tokio::try_join!(
        read_agent_git_diff_runtime(&repo_id, Some(&checkout_id), staged, Some(&paths)),
        read_agent_git_diff_runtime(&repo_id, Some(&checkout_id), !staged, Some(&paths))
    )?;
    if !reviewed_commit_scope_matches(
        &current, &paths, &expected_patch, &expected_head, &expected_branch, &checkout_id, staged,
    ) {
        return Err("FORGE_DESKTOP_GIT_COMMIT_REVIEW_STALE".into());
    }

    // Selected-path commit stages working-tree content. Reject any opposite
    // index/worktree diff for the reviewed paths so --only cannot cross a
    // review boundary.
    if opposite.get("truncated").and_then(Value::as_bool) != Some(false)
        || opposite.get("head").and_then(Value::as_str) != Some(expected_head.as_str())
        || opposite.get("branch").and_then(Value::as_str) != Some(expected_branch.as_str())
        || opposite.get("nameOnly").and_then(Value::as_array).is_none_or(|names| !names.is_empty()) {
        return Err("FORGE_DESKTOP_GIT_COMMIT_MIXED_CHANGES_REVIEW_REQUIRED".into());
    }

    let result = call_runtime_tool("capability_execute", json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "capability_id": "repository.git",
        "action": "commit_paths",
        "arguments": { "paths": paths, "message": message.trim() },
        "request_id": request_id("desktop-reviewed-git-commit")
    })).await?;
    let head = reviewed_commit_head(&result, &checkout_id)
        .ok_or("FORGE_DESKTOP_GIT_COMMIT_UNCONFIRMED_RECONCILE")?;
    Ok(json!({
        "committed": true,
        "head": head,
        "branch": result.pointer("/commit/after/branch").cloned().unwrap_or(Value::Null),
        "checkoutId": checkout_id
    }))
}

async fn restore_reviewed_agent_git_files(
    repo_id: String,
    checkout_id: String,
    paths: Vec<String>,
    expected_patch: String,
    expected_head: String,
    expected_branch: String,
) -> Result<Value, String> {
    validate_agent_checkout_binding(Some(&repo_id), Some(&checkout_id), true)?;
    if !native_reviewed_paths_valid(&paths) {
        return Err("FORGE_DESKTOP_GIT_RESTORE_INPUT_INVALID".into());
    }
    if expected_head.is_empty() || expected_branch.is_empty()
        || expected_patch.is_empty() || expected_patch.len() > 20_000 {
        return Err("FORGE_DESKTOP_GIT_RESTORE_REVIEW_REQUIRED".into());
    }

    let result = call_runtime_tool("capability_execute", json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "capability_id": "repository.git",
        "action": "restore_paths",
        "arguments": {
            "paths": paths,
            "expected_head": expected_head,
            "expected_branch": expected_branch,
            "expected_patch": expected_patch,
            "confirm_authorization": true
        },
        "request_id": request_id("desktop-reviewed-git-restore")
    })).await?;
    if result.get("checkoutId").and_then(Value::as_str) != Some(checkout_id.as_str())
        || result.get("error").is_some()
        || result.pointer("/execution/ok").and_then(Value::as_bool) != Some(true) {
        return Err("FORGE_DESKTOP_GIT_RESTORE_UNCONFIRMED".into());
    }
    Ok(json!({"restored":true,"checkoutId":checkout_id}))
}

#[tauri::command]
async fn commit_agent_git_files(
    repo_id: String, checkout_id: String,
    message: String, paths: Vec<String>, staged: bool, expected_patch: String,
    expected_head: String, expected_branch: String, conversation_id: String,
) -> Result<Value, String> {
    drop(conversation_id);
    commit_reviewed_agent_git_files(
        repo_id, checkout_id, message, paths, staged,
        expected_patch, expected_head, expected_branch,
    ).await
}

const LOCAL_API_TOOL_ROUNDS: usize = 16;
const LOCAL_API_TOOL_CALLS_PER_ROUND: usize = 8;
const LOCAL_API_TOOL_CALL_BUDGET: usize = 40;

const LOCAL_API_HISTORY_MAX_BYTES: usize = 48_000;
const LOCAL_API_TOOL_RESULT_MAX_CHARS: usize = 3_600;

fn local_api_history_bytes(messages: &[Value]) -> usize {
    messages.iter().map(|item| item.to_string().len()).sum()
}

// Same bounded-recent-context policy as Autopilot, within the existing native
// model loop. This stores no new state and never treats model text as Git truth.
fn compact_local_api_history(messages: &mut Vec<Value>) -> bool {
    if messages.len() <= 18 && local_api_history_bytes(messages) <= LOCAL_API_HISTORY_MAX_BYTES {
        return false;
    }
    let assistants: Vec<usize> = messages.iter().enumerate()
        .filter(|(_, item)| item.get("role").and_then(Value::as_str) == Some("assistant"))
        .map(|(index, _)| index).collect();
    let Some(last_assistant) = assistants.last().copied() else {
        if messages.len() <= 1 { return false; }
        let last = messages.last().cloned().unwrap_or(Value::Null);
        messages.clear();
        messages.push(last);
        return true;
    };
    let start = assistants.iter().rev().nth(1).copied().unwrap_or(last_assistant);
    if start < 2 { return false; }
    let first = messages[0].clone();
    // Latest explicit user request (often a task change) is more authoritative
    // than the conversation's original prompt. Keep it when old tool rounds go.
    // Anthropic tool results also use role=user. Do not mistake these for
    // instructions or orphan them from their tool_use on compaction. Real
    // multimodal user prompts (text + image blocks) must still be preserved.
    let latest_task = messages[..start].iter().rev()
        .find(|item| {
            if item.get("role").and_then(Value::as_str) != Some("user") { return false; }
            let content = item.get("content");
            content.and_then(Value::as_str).is_some()
                || content.and_then(Value::as_array).is_some_and(|parts|
                    !parts.iter().any(|part| part.get("type").and_then(Value::as_str)
                        == Some("tool_result")))
        }).cloned();
    let recent = messages[start..].to_vec();
    messages.clear();
    messages.push(first.clone());
    if let Some(task) = latest_task.filter(|task| *task != first) {
        messages.push(task);
    }
    messages.push(json!({"role":"user","content":
        "Earlier tool output was compacted. The latest user request supersedes earlier tasks. Current Git checkout and Forge tool receipts are authoritative; re-read facts before deciding or retrying a write."}));
    let preserved_prefix = messages.len();
    messages.extend(recent);
    if local_api_history_bytes(messages) > LOCAL_API_HISTORY_MAX_BYTES {
        let last = messages.iter().enumerate().rev()
            .find(|(_, item)| item.get("role").and_then(Value::as_str) == Some("assistant"))
            .map(|(index, _)| index);
        if let Some(last) = last.filter(|index| *index > preserved_prefix) {
            messages.drain(preserved_prefix..last);
        }
    }
    true
}

// Verification is evidence from a successful Forge Process receipt, never
// the model merely claiming it ran tests. Keep this list small and mechanical.
fn local_verification_command(arguments: &Value) -> bool {
    let Some(argv) = arguments.get("command").and_then(Value::as_array) else { return false };
    let parts = argv.iter().map(|item| item.as_str()).collect::<Option<Vec<_>>>();
    let Some(parts) = parts.filter(|parts| !parts.is_empty()) else { return false };
    let executable = parts[0].rsplit('/').next().unwrap_or(parts[0]);
    let suffix = &parts[1..];
    // Listing or describing a check is not validation evidence.
    if suffix.iter().any(|arg| matches!(*arg,
        "--help" | "--version" | "--collect-only" | "--list" | "-h" | "-V")) {
        return false;
    }
    let repository_verification_script = || {
        if !parts[0].starts_with("./") { return false; }
        let path = std::path::Path::new(parts[0]);
        if path.components().any(|component| matches!(
            component,
            std::path::Component::ParentDir
                | std::path::Component::RootDir
                | std::path::Component::Prefix(_)
        )) {
            return false;
        }
        let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
            return false;
        };
        let Some(stem) = file_name.strip_suffix(".sh") else { return false; };
        ["test", "check", "verify"].iter().any(|prefix| {
            stem == *prefix
                || stem.strip_prefix(prefix).is_some_and(|rest| {
                    rest.starts_with('-') || rest.starts_with('_')
                })
        })
    };
    match executable {
        _ if repository_verification_script() => true,
        "cargo" => matches!(suffix.first().copied(), Some("test" | "check" | "clippy")),
        "swift" => matches!(suffix.first().copied(), Some("test" | "build")),
        "pytest" | "py.test" => !suffix.iter().any(|arg| matches!(*arg,
            "--collect-only" | "--help" | "--version" | "-h" | "-V")),
        "go" => suffix.first() == Some(&"test"),
        "npm" | "pnpm" | "yarn" | "bun" =>
            matches!(suffix.first().copied(), Some("test" | "check" | "build"))
            || (suffix.first() == Some(&"run")
                && matches!(suffix.get(1).copied(), Some("test" | "check" | "build"))),
        "python" | "python3" => suffix.starts_with(&["-m", "pytest"])
            && !suffix.iter().any(|arg| matches!(*arg,
                "--collect-only" | "--help" | "--version" | "-h" | "-V")),
        "xcodebuild" => !suffix.iter().any(|arg| matches!(*arg,
            "-showBuildSettings" | "-list" | "-version" | "-help"))
            && suffix.iter().enumerate().any(|(index, part)|
                matches!(*part, "test" | "build")
                && (index == 0 || !matches!(suffix[index - 1],
                    "-scheme" | "-configuration" | "-project" | "-workspace"
                    | "-destination" | "-derivedDataPath" | "-resultBundlePath"))),
        "bash" | "zsh" | "sh" if suffix.first() == Some(&"-lc") || suffix.first() == Some(&"-c") => {
            if suffix.len() != 2 { return false; }
            let script = suffix[1];
            // Reject shell forms that can mask a check's exit code. Straight
            // "cd subdir && npm run check" remains valid.
            if script.chars().any(|ch| ";|$<>".contains(ch)
                || ch == '#' || ch == '"' || ch == char::from(39)
                || ch == char::from(92) || ch == char::from(96)
                || ch == '\n' || ch == '\r') { return false; }
            let segments: Vec<_> = script.split("&&").map(str::trim).collect();
            let command = match segments.as_slice() {
                [check] => *check,
                [directory, check] if directory.strip_prefix("cd ").is_some_and(|dir|
                    !dir.is_empty() && !dir.chars().any(char::is_whitespace)
                ) => *check,
                _ => return false,
            };
            let commands = ["cargo test", "cargo check", "swift test", "swift build",
                "pytest", "go test", "npm test", "npm run check", "npm run build",
                "bun test", "xcodebuild test", "xcodebuild build"];
            commands.iter().any(|pattern|
                command == *pattern || command.starts_with(&format!("{pattern} "))
            ) && !command.split_whitespace().any(|arg| matches!(arg,
                "--help" | "--version" | "--collect-only" | "--list" | "-h" | "-V"))
        }
        _ => false,
    }
}

fn local_api_access_mode_instruction(allow_effects: bool) -> &'static str {
    if allow_effects {
        "Request mode is Full Access for the selected checkout under the repository's persistent Forge AccessPolicy."
    } else {
        "Request mode is read-only; inspect but do not mutate repository content."
    }
}

fn local_api_budget_pause(reason: &str, total_calls: usize, events: &[Value]) -> Value {
    let recent = events.iter().rev().take(4).rev().map(|event| {
        let name = event.get("name").and_then(Value::as_str).unwrap_or("tool");
        let outcome = if event.get("ok").and_then(Value::as_bool) == Some(true) {
            "成功回执"
        } else { "失败回执" };
        let id = event.get("requestId").and_then(Value::as_str).unwrap_or("只读调用");
        format!("- {name}: {outcome} · {id}")
    }).collect::<Vec<_>>().join("\n");
    json!({
        "output": format!("本轮达到{reason}，任务尚未确认完成。已收到 {total_calls} 次工具调用回执。\n{recent}\n可点击「继续执行」：先重新读取 Git 状态和必要源码，不盲目重放此前的写操作。"),
        "incomplete": true,
        "toolActivityCount": total_calls,
        "toolEvents": events,
    })
}

// A running Forge Process is an accepted, joinable operation, not an unknown outcome.
fn local_running_process_id(receipt: &Value) -> Option<&str> {
    if receipt.get("ok").and_then(Value::as_bool) != Some(true)
        || !matches!(receipt.pointer("/result/status").and_then(Value::as_str),
            Some("starting" | "running" | "running_recovered"))
        || receipt.pointer("/result/accepted").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let id = receipt.pointer("/result/processId").and_then(Value::as_str)?;
    let lightweight = id.strip_prefix("lightweight:").is_some_and(|uuid|
        uuid.len() == 36 && uuid.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) { byte == b'-' }
            else { byte.is_ascii_hexdigit() }
        })
    );
    (lightweight || (id.starts_with("proc_") && id.len() <= 128
        && id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')))
        .then_some(id)
}

#[derive(Clone, Copy, Debug, Default)]
struct LocalToolTiming {
    server_duration_ms: Option<f64>,
    canonical_duration_ms: Option<f64>,
}

fn local_tool_timing(receipt: &Value) -> LocalToolTiming {
    let meta = receipt.pointer("/result/responseMeta")
        .or_else(|| receipt.get("responseMeta"));
    let finite_non_negative = |value: Option<f64>| {
        value.filter(|duration| duration.is_finite() && *duration >= 0.0)
    };
    LocalToolTiming {
        server_duration_ms: finite_non_negative(
            meta.and_then(|value| value.get("serverDurationMs")).and_then(Value::as_f64)
        ),
        canonical_duration_ms: finite_non_negative(
            meta.and_then(|value| value.get("canonicalServerDurationMs")).and_then(Value::as_f64)
        ),
    }
}

// Live activity output has a smaller budget than the model's tool result.
fn local_api_tool_output(name: &str, receipt: &Value) -> String {
    const LIMIT: usize = 2_000;
    let serialized = receipt.to_string();
    if serialized.chars().count() <= LIMIT {
        return serialized;
    }
    if !matches!(name, "run_command" | "process_status" | "process_cancel")
        || !receipt.get("result").is_some_and(Value::is_object) {
        return serialized.chars().take(LIMIT).collect();
    }
    // Project before serializing: slicing JSON can destroy the terminal fields
    // and even its syntax. Keep the canonical receipt/model result unchanged.
    let result = &receipt["result"];
    let mut display = json!({"outputTruncated":true});
    for key in ["accepted", "completed", "ok", "timedOut", "cancelled"] {
        if result.get(key).is_some_and(Value::is_boolean) {
            display[key] = result[key].clone();
        }
    }
    if result.get("exitCode").is_some_and(|value| value.is_number() || value.is_null()) {
        display["exitCode"] = result["exitCode"].clone();
    }
    for (key, max_chars) in [("processId", 128), ("status", 64)] {
        if let Some(text) = result.get(key).and_then(Value::as_str) {
            if text.chars().count() <= max_chars { display[key] = json!(text); }
        }
    }
    let mut text_limit = 600;
    loop {
        for key in ["stdout", "stderr", "stdoutTail", "stderrTail"] {
            if let Some(text) = result.get(key).and_then(Value::as_str) {
                display[key] = json!(text.chars().take(text_limit).collect::<String>());
            }
        }
        let output = json!({"ok":receipt.get("ok").and_then(Value::as_bool),"result":display}).to_string();
        if output.chars().count() <= LIMIT { return output; }
        // Account for JSON escaping (quotes, control characters, etc.), not
        // just the number of source characters. Bounded metadata fits alone.
        text_limit /= 2;
    }
}

fn local_api_process_pause(process_id: &str, total_calls: usize, events: &[Value]) -> Value {
    json!({
        "output": format!("Forge 命令已受理，但尚未确认终态：可能仍在执行，也可能已经结束而查询未成功。Process ID: {process_id}。不要重复执行该命令；先用 process_status 检查同一 Process。不要仅因观察中断就取消，只有用户明确要求停止或继续执行存在具体安全风险时才使用 process_cancel。"),
        "incomplete":true,
        "toolActivityCount":total_calls,
        "toolEvents":events
    })
}

fn local_api_terminal_progress(conversation_id: &str, result: &Result<Value, String>) -> Value {
    match result {
        Ok(data) => json!({
            "conversationId":conversation_id, "kind":"terminal",
            "status":if data.get("incomplete").and_then(Value::as_bool) == Some(true) { "paused" } else { "completed" }
        }),
        Err(error) if error.contains("CANCELLED") => json!({
            "conversationId":conversation_id, "kind":"cancelled",
            "error":error.chars().take(1_000).collect::<String>()
        }),
        Err(error) => json!({
            "conversationId":conversation_id, "kind":"error",
            "error":error.chars().take(1_000).collect::<String>()
        }),
    }
}

// Reconcile a long-running command through the same Forge Process record.
// A terminal query is evidence, not a second execution of the command.
fn local_terminal_process_receipt(process_id: &str, query: &Value) -> Option<Value> {
    if query.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let handle = query.get("result")?;
    if handle.get("processId").and_then(Value::as_str) != Some(process_id)
        || handle.get("completed").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    Some(json!({"ok":true,"result":{
        "accepted":true, "completed":true, "processId":process_id,
        "status":handle["status"], "exitCode":handle["exitCode"],
        "ok":handle["ok"], "timedOut":handle["timedOut"], "cancelled":handle["cancelled"],
        "stdoutTail":handle["stdoutTail"], "stderrTail":handle["stderrTail"]
    }}))
}

async fn local_wait_running_process<H: LocalApiHost + Sync>(
    host: &H, session: &mut Option<LocalToolSession>,
    repo_id: &str, checkout_id: Option<&str>,
    conversation_id: &str, process_id: &str, timeout_ms: u64,
    cancel_receiver: &tokio::sync::watch::Receiver<bool>,
) -> Option<Value> {
    // A started effect belongs to Process Runtime. The Agent waits for its
    // terminal receipt, never retries the original run_command.
    let deadline = tokio::time::Instant::now()
        + std::time::Duration::from_millis(timeout_ms.clamp(1_000, 600_000) + 15_000);
    loop {
        if *cancel_receiver.borrow() { return None; }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() { return None; }
        let wait_ms = (remaining.as_millis().min(10_000) as u64).max(1);
        let query = run_local_forge_tool(
            host, session, repo_id.to_string(), checkout_id.map(str::to_owned),
            conversation_id.to_string(), "process_status".to_string(),
            json!({"process_id":process_id,"wait_ms":wait_ms}), false
        ).await.ok()?;
        if let Some(terminal) = local_terminal_process_receipt(process_id, &query) {
            return Some(terminal);
        }
        if query.get("ok").and_then(Value::as_bool) != Some(true)
            || query.pointer("/result/processId").and_then(Value::as_str) != Some(process_id)
            || query.pointer("/result/completed").and_then(Value::as_bool) != Some(false)
            || query.pointer("/result/observationInterrupted").and_then(Value::as_bool) == Some(true) {
            return None;
        }
    }
}

fn is_bot_extension_tool(name: &str) -> bool {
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

fn bot_extension_tool_catalog() -> Vec<Value> {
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

mod bot_tasks;
use bot_tasks::{run_bot_task_tool, extract_bot_requirement_admission};

async fn run_bot_extension_tool(tool_name: &str, mut arguments: Value) -> Result<Value, String> {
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

fn local_tool_catalog(allow_effects: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({"type":"function","function":{"name":"search_code","description":"Search literal source text via a bounded readonly Forge command; optional repo-relative path narrows search.","parameters":{"type":"object","properties":{"query":{"type":"string","minLength":1,"maxLength":160},"path":{"type":"string"}},"required":["query"],"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"read_file","description":"Read bounded lines of a file in the user's selected registered Forge repository. Paths are repo-relative.","parameters":{"type":"object","properties":{"path":{"type":"string"},"start_line":{"type":"integer","minimum":1},"end_line":{"type":"integer","minimum":1}},"required":["path"],"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"git_status","description":"Read actual Git status of the selected Forge project, not a cached model guess.","parameters":{"type":"object","properties":{},"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"git_diff","description":"Inspect a bounded Git diff in the selected repository.","parameters":{"type":"object","properties":{"paths":{"type":"array","items":{"type":"string"}},"staged":{"type":"boolean"},"max_bytes":{"type":"integer","minimum":100,"maximum":16000}},"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"forge_project","description":"Read Forge's canonical Project, Requirement, Plan, or Requirement Autopilot semantic state for the attached repository. Use this only when exact Forge semantic context can change the answer; ordinary source work should use repository tools.","parameters":{"type":"object","properties":{"operation":{"type":"string","enum":["project_list","project_get","requirement_list","requirement_manifest","requirement_get","autopilot_status","plan_get","plan_list"]},"project_id":{"type":"string","maxLength":512},"requirement_id":{"type":"string","maxLength":512},"plan_id":{"type":"string","maxLength":512},"workspace_id":{"type":"string","maxLength":512},"limit":{"type":"integer","minimum":1,"maximum":100},"offset":{"type":"integer","minimum":0,"maximum":100000},"search_query":{"type":"string","maxLength":256},"detail_level":{"type":"string","enum":["summary","detail"]}},"required":["operation"],"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"forge_context","description":"Discover Forge capabilities or read bounded canonical repository context when Forge feature availability, plugin schemas, or registered checks can change the next action.","parameters":{"type":"object","properties":{"operation":{"type":"string","enum":["list","get"]},"query":{"type":"string","maxLength":256},"capability_id":{"type":"string","maxLength":512},"requested_check_ids":{"type":"array","maxItems":16,"items":{"type":"string","maxLength":160}},"detail_level":{"type":"string","enum":["summary","detail"]}},"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"forge_status","description":"Read bounded canonical Forge Controller/runtime readiness for the attached repository. This is observational only and never repairs or switches Runtime.","parameters":{"type":"object","properties":{"detail_level":{"type":"string","enum":["summary","detail"]}},"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"forge_extensions","description":"Discover the attached repository's real local Skills, Claude Agent Profiles, Claude Commands, Forge Hook route coverage, and Controller-confirmed executor readiness. Agent Profiles and executors are distinct: profile frontmatter is descriptive only and never grants Forge authority. Discovery is read-only: it never executes a Command or Hook, logs in, launches an Agent, or activates an extension.","parameters":{"type":"object","properties":{},"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"process_status","description":"Read the canonical Forge Process Runtime status for a previously returned managed process ID. Never re-run a pending command.","parameters":{"type":"object","properties":{"process_id":{"type":"string","minLength":5,"maxLength":128}},"required":["process_id"],"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"patch_plan","description":"Review the preconditions and affected paths of proposed canonical Forge edit operations before applying anything.","parameters":{"type":"object","properties":{"operations":{"type":"array","items":{"type":"object"}}},"required":["operations"],"additionalProperties":false}}}),
        json!({"type":"function","function":{"name":"recall_knowledge","description":"Retrieve a small relevance-ranked advisory Cognitive working set by current task intent, with memory IDs and actual rejection/usage evidence. Use on meaningful strategy changes, not on every tool step. Never treat memory as current code or authorization truth.","parameters":{"type":"object","properties":{"query":{"type":"string","minLength":1,"maxLength":160}},"required":["query"],"additionalProperties":false}}}),
    ];
    if allow_effects {
        tools.extend([
            json!({"type":"function","function":{"name":"forge_capability_execute","description":"Execute a currently neutralized Forge capability through its protocol-neutral owner. This slice supports controller.plugins (get/install_official). First use forge_context with capability_id=controller.plugins to inspect the current action schema/policy. Client Full Access and Forge plugin lifecycle/trust authorities remain mandatory; request_id is supplied by the Client, not by the model.","parameters":{"type":"object","properties":{"capability_id":{"type":"string","enum":["controller.plugins"]},"action":{"type":"string","enum":["get","install_official"]},"arguments":{"type":"object"}},"required":["capability_id","action"],"additionalProperties":false}}}),
            json!({"type":"function","function":{"name":"apply_patch","description":"Apply typed Forge safe-patch operations to the selected registered repository. Forge owns mutation exclusion, fingerprint validation and evidence.","parameters":{"type":"object","properties":{"purpose":{"type":"string"},"operations":{"type":"array","items":{"type":"object"},"minItems":1,"maxItems":16},"allowed_paths":{"type":"array","items":{"type":"string"}}},"required":["purpose","operations"],"additionalProperties":false}}}),
            json!({"type":"function","function":{"name":"run_command","description":"Execute typed command arguments via Forge's authorized Process Runtime and checkout leases. Up to 10 minutes execution; if a managed Process ID is returned, inspect it with process_status before proceeding, never replay the command. No host scope.","parameters":{"type":"object","properties":{"command":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":24},"timeout_ms":{"type":"integer","minimum":1000,"maximum":600000},"max_output_bytes":{"type":"integer","minimum":1000,"maximum":12000}},"required":["command"],"additionalProperties":false}}}),
            json!({"type":"function","function":{"name":"process_cancel","description":"Cancel a previously returned managed Process through the same Native Agent principal, repository and checkout. Use only when the user explicitly asks to stop it or continuing is unsafe; an interrupted observation alone is not a reason to cancel. Read process_status afterward and never replay the command.","parameters":{"type":"object","properties":{"process_id":{"type":"string","minLength":5,"maxLength":128}},"required":["process_id"],"additionalProperties":false}}}),
            json!({"type":"function","function":{"name":"git_commit","description":"Commit only explicitly listed repository-relative paths using Forge's canonical structured Git authority. Examine the diff first and supply a nonempty commit message. Never implicitly commit the entire index.","parameters":{"type":"object","properties":{"message":{"type":"string","minLength":1,"maxLength":500},"paths":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":32}},"required":["message","paths"],"additionalProperties":false}}}),
            json!({"type":"function","function":{"name":"record_learning","description":"Persist model-authored reusable Project/Workspace knowledge after an explicit user correction or verified meaningful outcome, not after routine tool calls. Uses the canonical Forge Cognition store without Work. This is a durable effect; emit an exact structured learning signal with no invented evidence.","parameters":{"type":"object","properties":{"signals":{"type":"array","minItems":1,"maxItems":8,"items":{"type":"object","properties":{"scope_kind":{"type":"string","enum":["project","workspace"]},"kind":{"type":"string"},"valence":{"type":"string","enum":["positive","negative","neutral"]},"summary":{"type":"string","maxLength":2000},"concepts":{"type":"array","items":{"type":"string"},"minItems":1,"maxItems":32},"facets":{"type":"array","items":{"type":"string"},"maxItems":12},"admission_source":{"type":"string","enum":["explicit_human","controller_observation","system_inference"]},"portability":{"type":"string","enum":["local","portable"]},"salience":{"type":"number","minimum":0,"maximum":1},"confidence":{"type":"number","minimum":0,"maximum":1},"utility":{"type":"number","minimum":0,"maximum":1},"evidence_refs":{"type":"array","items":{"type":"string"}}},"required":["scope_kind","kind","valence","summary","concepts","admission_source","portability","salience","confidence","utility"],"additionalProperties":false}}},"required":["signals"],"additionalProperties":false}}}),
            json!({"type":"function","function":{"name":"memory_feedback","description":"After actually using or rejecting a recalled Forge memory, record model-authored use/rejection with the exact memoryId and a reason. For rejection specify stale, contradicted or irrelevant. Only advisory retrieval utility changes; no execution authority.","parameters":{"type":"object","properties":{"feedback":{"type":"array","minItems":1,"maxItems":8,"items":{"type":"object","properties":{"memory_address":{"type":"string","maxLength":1024},"decision":{"type":"string","enum":["used","rejected"]},"reason":{"type":"string","maxLength":1000},"rejection_kind":{"type":"string","enum":["stale","contradicted","irrelevant"]}},"required":["memory_address","decision","reason"],"additionalProperties":false}}},"required":["feedback"],"additionalProperties":false}}}),
        ]);
    }
    tools
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LocalEffectOutcome {
    Succeeded,
    TerminalFailure,
    Unknown,
}

fn local_effect_outcome(name: &str, receipt: &Value) -> LocalEffectOutcome {
    // A nested success-looking result cannot override a failed Forge envelope.
    if receipt.get("ok").and_then(Value::as_bool) != Some(true) {
        return LocalEffectOutcome::TerminalFailure;
    }
    let result = &receipt["result"];
    match name {
        "process_cancel" => {
            let status = result.get("status").and_then(Value::as_str);
            match result.get("completed").and_then(Value::as_bool) {
                Some(true) if matches!(status, Some("succeeded" | "failed" | "timed_out" | "cancelled")) => LocalEffectOutcome::Succeeded,
                _ => LocalEffectOutcome::Unknown,
            }
        }
        "run_command" => match result.get("status").and_then(Value::as_str) {
            Some("succeeded") if result.get("exitCode").and_then(Value::as_i64) == Some(0)
                && result.get("ok").and_then(Value::as_bool) != Some(false)
                && result.get("timedOut").and_then(Value::as_bool) != Some(true)
                && result.get("cancelled").and_then(Value::as_bool) != Some(true) => {
                LocalEffectOutcome::Succeeded
            }
            Some("succeeded" | "failed" | "timed_out" | "cancelled" | "orphaned") =>
                LocalEffectOutcome::TerminalFailure,
            Some("running") => LocalEffectOutcome::Unknown,
            _ => LocalEffectOutcome::Unknown,
        },
        "apply_patch" => match result.get("status").and_then(Value::as_str) {
            Some("applied") => LocalEffectOutcome::Succeeded,
            Some("partial" | "failed") => LocalEffectOutcome::TerminalFailure,
            _ => LocalEffectOutcome::Unknown,
        },
        "git_commit" => match result.pointer("/commit/committed").and_then(Value::as_bool) {
            Some(true) => LocalEffectOutcome::Succeeded,
            Some(false) => LocalEffectOutcome::TerminalFailure,
            None => LocalEffectOutcome::Unknown,
        },
        "record_learning" | "memory_feedback" => match result.pointer("/result/recorded").and_then(Value::as_bool) {
            Some(true) => LocalEffectOutcome::Succeeded,
            Some(false) => LocalEffectOutcome::TerminalFailure,
            None => LocalEffectOutcome::Unknown,
        },
        "forge_capability_execute" => LocalEffectOutcome::Succeeded,
        _ => LocalEffectOutcome::Unknown,
    }
}

fn prepare_local_tool_arguments(name: &str, mut arguments: Value) -> Result<Value, String> {
    if name != "run_command" {
        return Ok(arguments);
    }
    let object = arguments.as_object_mut()
        .ok_or("FORGE_DESKTOP_LOCAL_TOOL_ARGUMENTS_INVALID")?;
    let timeout_ms = object.get("timeout_ms").and_then(Value::as_u64)
        .unwrap_or(60_000).clamp(1_000, 600_000);
    // A slow build keeps its canonical Process lease and runs to its own
    // timeout; the foreground model turn never waits more than one minute.
    // An accepted running receipt is resumed by Process ID, not re-executed.
    object.insert("timeout_ms".into(), Value::from(timeout_ms));
    object.insert("interactive_wait_ms".into(), Value::from(timeout_ms.min(60_000)));
    Ok(arguments)
}

fn local_tool_execution_timeout(name: &str, arguments: &Value) -> std::time::Duration {
    match name {
        // Allow Process Runtime to accept the command and return a running
        // handle, rather than blocking the GUI for a long build.
        "run_command" => std::time::Duration::from_millis(
            arguments.get("timeout_ms").and_then(Value::as_u64)
                .unwrap_or(60_000).clamp(1_000, 600_000).min(60_000) + 60_000
        ),
        "apply_patch" => std::time::Duration::from_secs(180),
        "git_commit" => std::time::Duration::from_secs(150),
        _ => std::time::Duration::from_secs(90),
    }
}

fn local_tool_timeout_error(name: &str) -> &'static str {
    if matches!(name, "run_command" | "apply_patch" | "git_commit" | "process_cancel" | "record_learning" | "memory_feedback" | "forge_capability_execute") {
        "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"
    } else {
        "FORGE_DESKTOP_LOCAL_TOOL_TIMEOUT"
    }
}

fn local_tool_failure_phase(error: &str) -> &'static str {
    match error {
        "FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN"
        | "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"
        | "FORGE_DESKTOP_LOCAL_TOOL_RUNNER_FAILED"
        | "FORGE_DESKTOP_LOCAL_TOOL_RESULT_TOO_LARGE"
        | "FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID" => "unknown",
        _ => "failed",
    }
}

trait LocalApiHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String>;
    fn emit_tool_progress(&self, payload: Value);
    fn emit_model_progress(&self, payload: Value);
    #[cfg(test)]
    fn execute_test_tool(&self, _payload: &Value) -> Option<Result<Value, String>> { None }
}

fn sequence_local_api_event(
    mut payload: Value,
    sequence: &std::sync::atomic::AtomicU64,
) -> Value {
    if let Some(object) = payload.as_object_mut() {
        let next = sequence.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        object.insert("sequence".into(), Value::from(next));
        object.insert("eventSeq".into(), Value::from(next));
    }
    payload
}

struct TauriLocalApiHost {
    app: tauri::AppHandle,
    sequence: std::sync::atomic::AtomicU64,
}

impl LocalApiHost for TauriLocalApiHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        self.app.path().resolve("resources/forge-local-tool.mjs", tauri::path::BaseDirectory::Resource)
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE".to_string())
    }

    fn emit_tool_progress(&self, payload: Value) {
        let _ = self.app.emit("forge-agent-tool-progress", sequence_local_api_event(payload, &self.sequence));
    }
    fn emit_model_progress(&self, payload: Value) {
        let _ = self.app.emit("forge-agent-model-progress", sequence_local_api_event(payload, &self.sequence));
    }
}

struct LocalToolSession {
    _child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::io::BufReader<tokio::process::ChildStdout>,
    controller_home: String,
    source_root: String,
}

impl LocalToolSession {
    async fn start<H: LocalApiHost + Sync>(host: &H) -> Result<Self, String> {
        use std::process::Stdio;

        let config = runtime_config()?;
        let source_root = config.repository_root
            .filter(|path| PathBuf::from(path).is_absolute())
            .ok_or("FORGE_DESKTOP_LOCAL_SOURCE_UNAVAILABLE")?;
        let controller_home = controller_home()?.to_string_lossy().to_string();
        let dev_script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/forge-local-tool.mjs");
        let script = if dev_script.is_file() { dev_script } else { host.packaged_tool_script()? };
        if !script.is_file() {
            return Err("FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE".to_string());
        }
        let bun = dirs::home_dir().map(|home| home.join(".bun/bin/bun"))
            .filter(|candidate| candidate.is_file()).unwrap_or_else(|| PathBuf::from("bun"));
        let mut child = tokio::process::Command::new(bun);
        child.arg(script).arg("--session").kill_on_drop(true)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = child.spawn()
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE")?;
        let stdin = child.stdin.take().ok_or("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE")?;
        let stdout = child.stdout.take().ok_or("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE")?;
        Ok(Self {
            _child: child,
            stdin,
            stdout: tokio::io::BufReader::new(stdout),
            controller_home,
            source_root,
        })
    }

    async fn call(
        &mut self,
        payload: Value,
        timeout_budget: std::time::Duration,
        timeout_error: &'static str,
    ) -> Result<Value, String> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        use tokio::time::timeout;

        let bytes = payload.to_string();
        if bytes.len() > 96 * 1024 {
            return Err("FORGE_DESKTOP_LOCAL_TOOL_REQUEST_TOO_LARGE".to_string());
        }
        self.stdin.write_all(bytes.as_bytes()).await
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN")?;
        self.stdin.write_all(b"\n").await
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN")?;
        self.stdin.flush().await
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN")?;

        let mut line = String::new();
        let bytes_read = timeout(timeout_budget, self.stdout.read_line(&mut line))
            .await.map_err(|_| timeout_error.to_string())?
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN")?;
        if bytes_read == 0 {
            return Err("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_FAILED".to_string());
        }
        if line.len() > 128 * 1024 {
            return Err("FORGE_DESKTOP_LOCAL_TOOL_RESULT_TOO_LARGE".to_string());
        }
        let result: Value = serde_json::from_str(line.trim_end())
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID")?;
        if result.get("ok").and_then(Value::as_bool).is_none() {
            return Err("FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID".to_string());
        }
        Ok(result)
    }
}

async fn run_local_forge_tool_scoped<H: LocalApiHost + Sync>(
    host: &H,
    session: &mut Option<LocalToolSession>,
    repo_id: String,
    checkout_id: Option<String>,
    conversation_id: String,
    tool_name: String,
    arguments: Value,
    allow_effects: bool,
    internal_read: bool,
) -> Result<Value, String> {
    let tool_timeout = local_tool_execution_timeout(&tool_name, &arguments);
    let timeout_error = local_tool_timeout_error(&tool_name);
    let arguments = prepare_local_tool_arguments(&tool_name, arguments)?;
    #[cfg(test)]
    if let Some(result) = host.execute_test_tool(&json!({
        "repoId":&repo_id, "checkoutId":&checkout_id, "conversationId":&conversation_id,
        "tool":&tool_name, "arguments":&arguments, "allowEffects":allow_effects,
        "internalRead":internal_read,
    })) {
        return result;
    }
    if is_bot_extension_tool(&tool_name) {
        return run_bot_extension_tool(&tool_name, arguments).await;
    }
    if session.is_none() {
        *session = Some(LocalToolSession::start(host).await?);
    }
    let tool_session = session.as_mut().ok_or("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE")?;
    let payload = json!({
        "controllerHome": &tool_session.controller_home,
        "sourceRoot": &tool_session.source_root,
        "repoId": repo_id,
        "checkoutId": checkout_id,
        "conversationId": conversation_id,
        "tool": tool_name,
        "arguments": arguments,
        "allowEffects": allow_effects,
        "internalRead": internal_read,
    });
    tool_session.call(payload, tool_timeout, timeout_error).await
}

async fn run_local_forge_tool<H: LocalApiHost + Sync>(
    host: &H,
    session: &mut Option<LocalToolSession>,
    repo_id: String,
    checkout_id: Option<String>,
    conversation_id: String,
    tool_name: String,
    arguments: Value,
    allow_effects: bool,
) -> Result<Value, String> {
    run_local_forge_tool_scoped(
        host, session, repo_id, checkout_id, conversation_id, tool_name, arguments,
        allow_effects, false,
    ).await
}

// Provider-specific tool-call envelope parsing. Execution remains a single
// canonical Forge path independent of the remote model protocol.
fn responses_assistant_message(output: &Value) -> Result<Value, String> {
    let items = output.get("output").and_then(Value::as_array)
        .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")?;
    let mut texts = Vec::new();
    let mut calls = Vec::new();
    for item in items {
        match item.get("type").and_then(Value::as_str) {
            Some("message") => {
                if let Some(blocks) = item.get("content").and_then(Value::as_array) {
                    for block in blocks {
                        if block.get("type").and_then(Value::as_str) == Some("output_text") {
                            if let Some(text) = block.get("text").and_then(Value::as_str)
                                .filter(|value| !value.trim().is_empty()) {
                                texts.push(text.to_string());
                            }
                        }
                    }
                }
            }
            Some("function_call") => {
                let call_id = item.get("call_id").and_then(Value::as_str)
                    .unwrap_or("");
                let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                let arguments = item.get("arguments").and_then(Value::as_str)
                    .ok_or("FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID")?;
                if arguments.len() > 64 * 1024 {
                    return Err("FORGE_DESKTOP_API_TOOL_ARGUMENTS_TOO_LARGE".into());
                }
                calls.push(json!({
                    "id":call_id,
                    "type":"function",
                    "function":{"name":name,"arguments":arguments}
                }));
            }
            _ => {}
        }
    }
    if texts.is_empty() && calls.is_empty() {
        return Err("FORGE_DESKTOP_API_RESPONSE_MISSING".into());
    }
    let mut message = json!({
        "role":"assistant",
        "content":if texts.is_empty(){Value::Null}else{Value::String(texts.join("\n"))}
    });
    if !calls.is_empty() { message["tool_calls"] = Value::Array(calls); }
    // Keep provider context and item identity intact across tool rounds. The
    // normalized fields above serve dispatch/presentation, not reconstruction.
    message["responses_output"] = Value::Array(items.clone());
    Ok(message)
}

fn responses_input(history: &[Value]) -> Result<Vec<Value>, String> {
    let mut input = Vec::new();
    for item in history {
        match item.get("role").and_then(Value::as_str) {
            Some(role @ ("user" | "assistant")) => {
                if role == "assistant" {
                    if let Some(output) = item.get("responses_output").and_then(Value::as_array) {
                        input.extend(output.iter().cloned());
                        continue;
                    }
                }
                if let Some(content) = item.get("content").and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty()) {
                    input.push(json!({"role":role,"content":content}));
                }
                if role == "assistant" {
                    if let Some(calls) = item.get("tool_calls").and_then(Value::as_array) {
                        for call in calls {
                            input.push(json!({
                                "type":"function_call",
                                "call_id":call.get("id").and_then(Value::as_str).unwrap_or(""),
                                "name":call.pointer("/function/name").and_then(Value::as_str).unwrap_or(""),
                                "arguments":call.pointer("/function/arguments").and_then(Value::as_str).unwrap_or("{}"),
                            }));
                        }
                    }
                }
            }
            Some("tool") => input.push(json!({
                "type":"function_call_output",
                "call_id":item.get("tool_call_id").and_then(Value::as_str).unwrap_or(""),
                "output":item.get("content").and_then(Value::as_str).unwrap_or(""),
            })),
            _ => return Err("FORGE_DESKTOP_API_MESSAGES_INVALID".into()),
        }
    }
    Ok(input)
}

fn provider_tool_calls(protocol: &str, output: &Value) -> Result<Vec<(String, String, Value)>, String> {
    let mut requests = Vec::new();
    if protocol == "anthropic" {
        let blocks = output.get("content").and_then(Value::as_array)
            .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")?;
        for block in blocks {
            if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                requests.push((
                    block.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                    block.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    block.get("input").cloned().unwrap_or(Value::Null)
                ));
            }
        }
    } else {
        let message = if protocol == "responses" {
            responses_assistant_message(output)?
        } else {
            output.pointer("/choices/0/message").cloned()
                .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")?
        };
        if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let arguments = call.pointer("/function/arguments").and_then(Value::as_str)
                    .ok_or("FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID")?;
                if arguments.len() > 64 * 1024 { return Err("FORGE_DESKTOP_API_TOOL_ARGUMENTS_TOO_LARGE".into()); }
                requests.push((
                    call.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                    call.pointer("/function/name").and_then(Value::as_str).unwrap_or("").to_string(),
                    serde_json::from_str(arguments)
                        .map_err(|_| "FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID")?,
                ));
            }
        }
    }
    // Validate the whole round before dispatch: each provider call must have
    // one unambiguous receipt identity, including across distinct output items.
    let mut ids = std::collections::HashSet::new();
    for (id, _, _) in &requests {
        if id.trim().is_empty() || !ids.insert(id.as_str()) {
            return Err("FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID".into());
        }
    }
    Ok(requests)
}

// One transient cancel handle per active native API conversation. This is
// execution control only: Forge remains the sole Process / repository owner.
#[derive(Default)]
struct LocalApiTurnRegistry(Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>);

struct LocalApiTurnRegistration {
    app: tauri::AppHandle,
    conversation_id: String,
}
impl Drop for LocalApiTurnRegistration {
    fn drop(&mut self) {
        if let Ok(mut turns) = self.app.state::<LocalApiTurnRegistry>().0.lock() {
            turns.remove(&self.conversation_id);
        }
    }
}

#[tauri::command]
async fn cancel_local_api_conversation(
    app: tauri::AppHandle, conversation_id: String,
) -> Result<Value, String> {
    let registry = app.state::<LocalApiTurnRegistry>();
    let turns = registry.0.lock().map_err(|_| "FORGE_DESKTOP_API_TURN_REGISTRY_FAILED")?;
    let sender = turns.get(&conversation_id)
        .ok_or("FORGE_DESKTOP_API_TURN_NOT_ACTIVE")?;
    sender.send(true).map_err(|_| "FORGE_DESKTOP_API_TURN_NOT_ACTIVE")?;
    Ok(json!({"requested":true,"conversationId":conversation_id}))
}

fn build_local_api_request(
    client: &reqwest::Client,
    endpoint: &str,
    protocol: &str,
    key: Option<&str>,
    body: &Value,
) -> Result<reqwest::RequestBuilder, String> {
    let route = match protocol {
        "anthropic" => "messages",
        "openai" => "chat/completions",
        "responses" => "responses",
        _ => return Err("FORGE_DESKTOP_API_PROTOCOL_INVALID".into()),
    };
    let request_url = format!("{}/{}", endpoint.trim_end_matches('/'), route);
    let mut request = client.post(request_url).json(body);
    if protocol == "anthropic" {
        request = request.header("anthropic-version", "2023-06-01");
    }
    if let Some(key) = key.filter(|key| !key.trim().is_empty()) {
        request = if protocol == "anthropic" {
            request.header("x-api-key", key)
        } else {
            request.bearer_auth(key)
        };
    }
    Ok(request)
}


// One stream reducer per model round. It reconstructs the provider's canonical
// assistant/tool message; UI deltas are previews and never become tool authority.
#[derive(Default)]
struct StreamToolCall {
    id: String,
    name: String,
    arguments: String,
}
// Provider-reported usage only. Missing or partial streaming usage is never
// synthesized from message length or presented as the complete turn cost.
#[derive(Default)]
struct LocalTokenTotals {
    input: u64,
    output: u64,
    reported_rounds: u32,
    rounds: u32,
}
impl LocalTokenTotals {
    fn observe(&mut self, response: &Value, protocol: &str) {
        self.rounds += 1;
        let usage = &response["usage"];
        let input = if protocol == "openai" {
            usage.get("prompt_tokens").and_then(Value::as_u64)
        } else { usage.get("input_tokens").and_then(Value::as_u64) };
        let output = if protocol == "openai" {
            usage.get("completion_tokens").and_then(Value::as_u64)
        } else { usage.get("output_tokens").and_then(Value::as_u64) };
        if let (Some(input), Some(output)) = (input, output) {
            self.input = self.input.saturating_add(input);
            self.output = self.output.saturating_add(output);
            self.reported_rounds += 1;
        }
    }
    fn summary(&self) -> Value {
        if self.reported_rounds == 0 { return Value::Null; }
        json!({
            "inputTokens":self.input,
            "outputTokens":self.output,
            "totalTokens":self.input.saturating_add(self.output),
            "reportedRounds":self.reported_rounds,
            "totalRounds":self.rounds,
        })
    }
}
#[derive(Default)]
struct LocalProviderTimingTotals {
    total_rounds: u32,
    total_duration_ms: f64,
    first_token_reported_rounds: u32,
    final_round_time_to_first_token_ms: Option<f64>,
    final_round_duration_ms: Option<f64>,
    slowest_time_to_first_token_ms: Option<f64>,
}
impl LocalProviderTimingTotals {
    fn observe(&mut self, response: &Value) {
        let timing = &response["_forgeProviderTiming"];
        let duration = timing.get("roundDurationMs").and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0);
        let first_token = timing.get("timeToFirstTokenMs").and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0);
        if duration.is_none() && first_token.is_none() { return; }
        self.total_rounds = self.total_rounds.saturating_add(1);
        if let Some(duration) = duration {
            self.total_duration_ms += duration;
            self.final_round_duration_ms = Some(duration);
        }
        self.final_round_time_to_first_token_ms = first_token;
        if let Some(first_token) = first_token {
            self.first_token_reported_rounds = self.first_token_reported_rounds.saturating_add(1);
            self.slowest_time_to_first_token_ms = Some(
                self.slowest_time_to_first_token_ms.map_or(first_token, |current| current.max(first_token))
            );
        }
    }
    fn summary(&self) -> Value {
        if self.total_rounds == 0 { return Value::Null; }
        json!({
            "totalRounds":self.total_rounds,
            "totalDurationMs":self.total_duration_ms,
            "firstTokenReportedRounds":self.first_token_reported_rounds,
            "finalRoundTimeToFirstTokenMs":self.final_round_time_to_first_token_ms,
            "finalRoundDurationMs":self.final_round_duration_ms,
            "slowestTimeToFirstTokenMs":self.slowest_time_to_first_token_ms,
        })
    }
}
fn with_local_turn_receipts(
    mut reply: Value,
    tokens: &LocalTokenTotals,
    timings: &LocalProviderTimingTotals,
) -> Value {
    reply["usage"] = tokens.summary();
    reply["providerTiming"] = timings.summary();
    reply
}
#[derive(Default)]
struct StreamedModelRound {
    text: String,
    tool_calls: std::collections::BTreeMap<usize, StreamToolCall>,
    anthropic_blocks: std::collections::BTreeMap<usize, Value>,
    anthropic_json: std::collections::BTreeMap<usize, String>,
    completed_response: Option<Value>,
    openai_finish_reason: Option<String>,
    anthropic_stop_reason: Option<String>,
    usage: Option<Value>,
    started_at: Option<tokio::time::Instant>,
    first_token_ms: Option<f64>,
    first_content_kind: Option<String>,
    finished: bool,
}

impl StreamedModelRound {
    fn emit_delta<H: LocalApiHost + Sync>(
        &mut self, host: &H, conversation_id: &str, kind: &str, delta: &str,
    ) {
        if !delta.is_empty() {
            if self.first_token_ms.is_none() {
                if let Some(started_at) = self.started_at {
                    self.first_token_ms = Some(started_at.elapsed().as_secs_f64() * 1_000.0);
                    self.first_content_kind = Some(
                        if kind == "reasoning_summary_delta" { "reasoning_summary" } else { "text" }.to_string()
                    );
                }
            }
            host.emit_model_progress(json!({
                "conversationId":conversation_id, "kind":kind, "delta":delta
            }));
        }
    }

    fn consume<H: LocalApiHost + Sync>(
        &mut self, protocol: &str, data: &str, host: &H, conversation_id: &str,
    ) -> Result<(), String> {
        // A terminal receipt freezes this round, independent of HTTP chunking.
        if self.finished { return Ok(()); }
        if data == "[DONE]" {
            // This sentinel belongs to Chat Completions only. In particular,
            // it cannot promote an unfinished Anthropic tool preview to authority.
            if protocol != "openai" {
                return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
            }
            if !matches!(self.openai_finish_reason.as_deref(), Some("stop" | "tool_calls")) {
                return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
            }
            self.finished = true;
            return Ok(());
        }
        let value: Value = serde_json::from_str(data)
            .map_err(|_| "FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
        if value.get("error").is_some() || value.get("type").and_then(Value::as_str) == Some("error") {
            return Err("FORGE_DESKTOP_API_STREAM_PROVIDER_ERROR".into());
        }
        if protocol == "openai" {
            if value.get("usage").is_some_and(Value::is_object) {
                self.usage = value.get("usage").cloned();
            }
        } else if protocol == "anthropic" {
            match value.get("type").and_then(Value::as_str) {
                Some("message_start") => self.usage = value.pointer("/message/usage").cloned(),
                Some("message_delta") => {
                    if let Some(output) = value.pointer("/usage/output_tokens").and_then(Value::as_u64) {
                        self.usage.get_or_insert_with(|| json!({}))["output_tokens"] = json!(output);
                    }
                }
                _ => {}
            }
        }
        match protocol {
            "openai" => {
                // A transport terminator cannot turn truncated/filtered output
                // into an authoritative answer or executable tool request.
                if let Some(reason) = value.pointer("/choices/0/finish_reason").and_then(Value::as_str) {
                    if !matches!(reason, "stop" | "tool_calls") {
                        return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
                    }
                    self.openai_finish_reason = Some(reason.to_string());
                }
                let delta = &value["choices"][0]["delta"];
                if let Some(text) = delta.get("content").and_then(Value::as_str) {
                    self.text.push_str(text);
                    self.emit_delta(host, conversation_id, "text_delta", text);
                }
                // Chat Completions reasoning_content is a private reasoning channel,
                // not a provider-declared summary; never forward it to the UI.
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let index = call.get("index").and_then(Value::as_u64)
                            .ok_or("FORGE_DESKTOP_API_STREAM_TOOL_INVALID")? as usize;
                        if index >= 32 { return Err("FORGE_DESKTOP_API_STREAM_TOOL_INVALID".into()); }
                        let entry = self.tool_calls.entry(index).or_default();
                        if let Some(id) = call.get("id").and_then(Value::as_str) {
                            entry.id.push_str(id);
                        }
                        if let Some(name) = call.pointer("/function/name").and_then(Value::as_str) {
                            entry.name.push_str(name);
                        }
                        if let Some(args) = call.pointer("/function/arguments").and_then(Value::as_str) {
                            entry.arguments.push_str(args);
                            if entry.arguments.len() > 64 * 1024 {
                                return Err("FORGE_DESKTOP_API_TOOL_ARGUMENTS_TOO_LARGE".into());
                            }
                        }
                    }
                }
            }
            "responses" => match value.get("type").and_then(Value::as_str) {
                Some("response.output_text.delta") => {
                    if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                        self.emit_delta(host, conversation_id, "text_delta", delta);
                    }
                }
                Some("response.reasoning_summary_text.delta") => {
                    if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                        self.emit_delta(host, conversation_id, "reasoning_summary_delta", delta);
                    }
                }
                Some("response.completed") => {
                    self.completed_response = value.get("response").cloned();
                    self.finished = true;
                }
                Some("response.failed" | "response.incomplete") =>
                    return Err("FORGE_DESKTOP_API_STREAM_PROVIDER_ERROR".into()),
                _ => {}
            },
            "anthropic" => match value.get("type").and_then(Value::as_str) {
                Some("content_block_start") => {
                    let index = value.get("index").and_then(Value::as_u64)
                        .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")? as usize;
                    if index >= 128 { return Err("FORGE_DESKTOP_API_STREAM_EVENT_INVALID".into()); }
                    // An index identifies one content block for the entire round.
                    // Reuse must not replace a call's identity or accumulated input.
                    if self.anthropic_blocks.contains_key(&index) {
                        return Err("FORGE_DESKTOP_API_STREAM_EVENT_INVALID".into());
                    }
                    if let Some(block) = value.get("content_block") {
                        self.anthropic_blocks.insert(index, block.clone());
                    }
                }
                Some("content_block_delta") => {
                    let index = value.get("index").and_then(Value::as_u64)
                        .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")? as usize;
                    let delta = &value["delta"];
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                let block = self.anthropic_blocks.entry(index)
                                    .or_insert_with(|| json!({"type":"text","text":""}));
                                let content = block.get("text").and_then(Value::as_str).unwrap_or("");
                                block["text"] = Value::String(format!("{content}{text}"));
                                self.emit_delta(host, conversation_id, "text_delta", text);
                            }
                        }
                        // Keep signed provider context intact for tool continuation,
                        // without forwarding this private channel as UI progress.
                        Some("thinking_delta") => {
                            if let Some(thinking) = delta.get("thinking").and_then(Value::as_str) {
                                let block = self.anthropic_blocks.get_mut(&index)
                                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("thinking"))
                                    .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
                                let previous = block.get("thinking").and_then(Value::as_str).unwrap_or("");
                                block["thinking"] = Value::String(format!("{previous}{thinking}"));
                            }
                        }
                        Some("signature_delta") => {
                            if let Some(signature) = delta.get("signature").and_then(Value::as_str) {
                                let block = self.anthropic_blocks.get_mut(&index)
                                    .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
                                let previous = block.get("signature").and_then(Value::as_str).unwrap_or("");
                                block["signature"] = Value::String(format!("{previous}{signature}"));
                            }
                        }
                        Some("input_json_delta") => {
                            // Input belongs to an already identified tool block,
                            // never to a future block or another content type.
                            self.anthropic_blocks.get(&index)
                                .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
                                .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
                            if let Some(partial) = delta.get("partial_json").and_then(Value::as_str) {
                                let json = self.anthropic_json.entry(index).or_default();
                                json.push_str(partial);
                                if json.len() > 64 * 1024 {
                                    return Err("FORGE_DESKTOP_API_TOOL_ARGUMENTS_TOO_LARGE".into());
                                }
                            }
                        }
                        _ => {}
                    }
                }
                Some("message_delta") => {
                    if let Some(reason) = value.pointer("/delta/stop_reason").and_then(Value::as_str) {
                        if !matches!(reason, "end_turn" | "stop_sequence" | "tool_use") {
                            return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
                        }
                        self.anthropic_stop_reason = Some(reason.to_string());
                    }
                }
                Some("message_stop") => {
                    if self.anthropic_stop_reason.is_none() {
                        return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
                    }
                    self.finished = true;
                }
                _ => {}
            },
            _ => return Err("FORGE_DESKTOP_API_PROTOCOL_INVALID".into()),
        }
        if self.text.len() > 1_000_000 {
            return Err("FORGE_DESKTOP_API_RESPONSE_TOO_LARGE".into());
        }
        Ok(())
    }

    fn finish(mut self, protocol: &str) -> Result<Value, String> {
        if !self.finished { return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into()); }
        let round_duration_ms = self.started_at
            .map(|started_at| started_at.elapsed().as_secs_f64() * 1_000.0);
        let timing = json!({
            "timeToFirstTokenMs":self.first_token_ms,
            "roundDurationMs":round_duration_ms,
            "firstContentKind":self.first_content_kind,
        });
        let mut result = match protocol {
            "responses" => self.completed_response.ok_or("FORGE_DESKTOP_API_STREAM_INCOMPLETE")?,
            "anthropic" => {
                for (index, input) in &self.anthropic_json {
                    let value: Value = serde_json::from_str(input)
                        .map_err(|_| "FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID")?;
                    let block = self.anthropic_blocks.get_mut(index)
                        .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
                    block["input"] = value;
                }
                let mut result = json!({"content":self.anthropic_blocks.into_values().collect::<Vec<_>>()});
                if let Some(usage) = self.usage { result["usage"] = usage; }
                result
            }
            "openai" => {
                let calls = self.tool_calls.into_values().map(|call| json!({
                    "id":call.id, "type":"function",
                    "function":{"name":call.name,"arguments":call.arguments}
                })).collect::<Vec<_>>();
                let mut result = json!({"choices":[{"message":{
                    "role":"assistant",
                    "content":if self.text.is_empty(){Value::Null}else{Value::String(self.text)},
                    "tool_calls":calls
                }}]});
                if let Some(usage) = self.usage { result["usage"] = usage; }
                result
            }
            _ => return Err("FORGE_DESKTOP_API_PROTOCOL_INVALID".into()),
        };
        result["_forgeProviderTiming"] = timing;
        Ok(result)
    }
}

async fn request_local_api_round_stream<H: LocalApiHost + Sync>(
    host: &H, conversation_id: &str,
    client: &reqwest::Client, endpoint: &str, protocol: &str,
    key: Option<&str>, body: &Value,
) -> Result<Value, String> {
    let round_started_at = tokio::time::Instant::now();
    let mut response = build_local_api_request(client, endpoint, protocol, key, body)?
        .header("Accept", "text/event-stream")
        .send().await.map_err(|_| "FORGE_DESKTOP_API_REQUEST_FAILED")?;
    if !response.status().is_success() {
        return Err(format!("FORGE_DESKTOP_API_HTTP_{}", response.status().as_u16()));
    }
    let content_type = response.headers().get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok()).unwrap_or("");
    if !content_type.contains("text/event-stream") {
        return Err("FORGE_DESKTOP_API_STREAM_UNSUPPORTED".into());
    }
    let mut stream = StreamedModelRound {
        started_at: Some(round_started_at),
        ..Default::default()
    };
    let mut buffer = Vec::new();
    let mut data = Vec::new();
    let mut total_bytes = 0usize;
    while let Some(chunk) = response.chunk().await
        .map_err(|_| "FORGE_DESKTOP_API_STREAM_INTERRUPTED")? {
        total_bytes += chunk.len();
        if total_bytes > 8 * 1024 * 1024 {
            return Err("FORGE_DESKTOP_API_RESPONSE_TOO_LARGE".into());
        }
        buffer.extend_from_slice(&chunk);
        while let Some(end) = buffer.iter().position(|byte| *byte == b'\n') {
            let line = buffer.drain(..=end).collect::<Vec<_>>();
            let line = String::from_utf8(line)
                .map_err(|_| "FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
            let line = line.trim_end_matches(['\n','\r']);
            if line.is_empty() {
                if !data.is_empty() {
                    stream.consume(protocol, &data.join("\n"), host, conversation_id)?;
                    if stream.finished { return stream.finish(protocol); }
                    data.clear();
                }
            } else if let Some(value) = line.strip_prefix("data:") {
                data.push(value.trim_start().to_string());
            }
        }
        if buffer.len() > 256 * 1024 {
            return Err("FORGE_DESKTOP_API_STREAM_EVENT_TOO_LARGE".into());
        }
    }
    if !data.is_empty() {
        stream.consume(protocol, &data.join("\n"), host, conversation_id)?;
    }
    stream.finish(protocol)
}

async fn request_local_api_round_stream_cancellable<H: LocalApiHost + Sync>(
    host: &H, conversation_id: &str,
    client: &reqwest::Client, endpoint: &str, protocol: &str,
    key: Option<&str>, body: &Value,
    cancellation: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    if *cancellation.borrow() { return Err("FORGE_DESKTOP_API_TURN_CANCELLED".into()); }
    tokio::select! {
        biased;
        changed = cancellation.changed() => {
            if changed.is_ok() && *cancellation.borrow() {
                Err("FORGE_DESKTOP_API_TURN_CANCELLED".into())
            } else {
                Err("FORGE_DESKTOP_API_CANCEL_CHANNEL_CLOSED".into())
            }
        }
        value = request_local_api_round_stream(
            host, conversation_id, client, endpoint, protocol, key, body
        ) => value,
    }
}

fn validate_agent_checkout_binding(
    repo_id: Option<&str>, checkout_id: Option<&str>, allow_effects: bool,
) -> Result<(), String> {
    if checkout_id.is_some_and(|id| id.len() > 256 || id.is_empty()
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c)))
        || (checkout_id.is_some() && repo_id.is_none()) {
        return Err("FORGE_DESKTOP_API_CHECKOUT_INVALID".into());
    }
    if allow_effects && (repo_id.is_none() || checkout_id.is_none()) {
        return Err("FORGE_DESKTOP_API_EFFECT_CHECKOUT_REQUIRED".into());
    }
    Ok(())
}

fn contextualize_api_turn_error(error: String, last_effect_request_id: Option<&str>) -> String {
    if error.starts_with("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:")
        || error.starts_with("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:")
        || error.starts_with("FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:") {
        return error;
    }
    let Some(request_id) = last_effect_request_id else { return error; };
    if error == "FORGE_DESKTOP_API_TURN_CANCELLED" {
        return format!("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:{request_id}");
    }
    format!("FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:{request_id}:{error}")
}

fn resolve_codex_executable() -> Result<String, String> {
    if let Ok(explicit) = env::var("FORGE_CODEX_EXECUTABLE") {
        let trimmed = explicit.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    static CODEX_BIN_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(String, std::time::Instant)>>> =
        std::sync::OnceLock::new();
    let cache = CODEX_BIN_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((ref path, cached_at)) = *guard {
            if cached_at.elapsed() < std::time::Duration::from_secs(30) && Path::new(path).is_file()
            {
                return Ok(path.clone());
            }
        }
    }
    let mut resolved: Option<String> = None;
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            let candidate = dir.join("codex");
            if candidate.is_file() {
                resolved = Some(candidate.to_string_lossy().to_string());
                break;
            }
        }
    }
    if resolved.is_none() {
        let home = env::var("HOME").ok().map(PathBuf::from);
        let mut fallbacks = vec![
            PathBuf::from("/opt/homebrew/bin/codex"),
            PathBuf::from("/usr/local/bin/codex"),
            PathBuf::from("/usr/bin/codex"),
        ];
        if let Some(home_dir) = home {
            fallbacks.push(home_dir.join(".npm-global/bin/codex"));
            fallbacks.push(home_dir.join(".local/bin/codex"));
            fallbacks.push(home_dir.join(".bun/bin/codex"));
        }
        for candidate in fallbacks {
            if candidate.is_file() {
                resolved = Some(candidate.to_string_lossy().to_string());
                break;
            }
        }
    }
    if let Some(path) = resolved {
        if let Ok(mut guard) = cache.lock() {
            *guard = Some((path.clone(), std::time::Instant::now()));
        }
        return Ok(path);
    }
    Err("FORGE_DESKTOP_CODEX_EXECUTABLE_MISSING".to_string())
}

async fn read_codex_chatgpt_status() -> Result<Value, String> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let codex_bin = match resolve_codex_executable() {
        Ok(path) => path,
        Err(_) => {
            return Ok(json!({
                "installed": false,
                "signedIn": false,
                "accountType": Value::Null,
                "email": Value::Null,
                "planType": Value::Null,
                "executable": Value::Null,
            }));
        }
    };
    let cli_signed_in = false;
    let mut status_cmd = tokio::process::Command::new(&codex_bin);
    status_cmd
        .args(["-c", "forced_login_method=\"chatgpt\"", "login", "status"])
        .env_remove("OPENAI_API_KEY")
        .env_remove("OPENAI_BASE_URL")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Ok(Ok(output)) = tokio::time::timeout(std::time::Duration::from_secs(5), status_cmd.output()).await {
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let lower = combined.to_ascii_lowercase();
        if output.status.success() && lower.contains("logged in using chatgpt") {
            return Ok(json!({
                "installed": true,
                "signedIn": true,
                "accountType": "chatgpt",
                "email": Value::Null,
                "planType": Value::Null,
                "executable": codex_bin,
            }));
        } else if lower.contains("not logged in") || !output.status.success() {
            return Ok(json!({
                "installed": true,
                "signedIn": false,
                "accountType": Value::Null,
                "email": Value::Null,
                "planType": Value::Null,
                "executable": codex_bin,
            }));
        }
    }
    let mut cmd = tokio::process::Command::new(&codex_bin);
    cmd.args(["-c", "forced_login_method=\"chatgpt\"", "-c", "mcp_servers={}", "app-server", "--listen", "stdio://"])
        .env_remove("OPENAI_API_KEY")
        .env_remove("OPENAI_BASE_URL")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(_) => {
            return Ok(json!({
                "installed": false,
                "signedIn": false,
                "accountType": Value::Null,
                "email": Value::Null,
                "planType": Value::Null,
                "executable": codex_bin,
            }));
        }
    };
    let mut stdin = child.stdin.take().ok_or("FORGE_DESKTOP_CODEX_PIPE_FAILED")?;
    let stdout = child.stdout.take().ok_or("FORGE_DESKTOP_CODEX_PIPE_FAILED")?;
    let mut lines = BufReader::new(stdout).lines();

    let probe = async {
        let init = serde_json::to_string(&json!({
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": { "name": "forge-desktop", "title": "Forge Desktop", "version": "0.1.0" },
                "capabilities": { "experimentalApi": true }
            }
        })).map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
        stdin.write_all(format!("{init}\n").as_bytes()).await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        stdin.flush().await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        loop {
            let Some(line) = lines.next_line().await.map_err(|_| "FORGE_DESKTOP_CODEX_READ_FAILED")? else {
                return Err("FORGE_DESKTOP_CODEX_DISCONNECTED".to_string());
            };
            if line.trim().is_empty() { continue; }
            let msg: Value = serde_json::from_str(&line).map_err(|_| "FORGE_DESKTOP_CODEX_PROTOCOL_INVALID")?;
            if msg.get("id").and_then(Value::as_u64) == Some(1) && msg.get("method").is_none() {
                if msg.get("error").is_some() { return Err("FORGE_DESKTOP_CODEX_INIT_REJECTED".into()); }
                break;
            }
        }
        let inited = serde_json::to_string(&json!({ "method": "initialized" })).map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
        stdin.write_all(format!("{inited}\n").as_bytes()).await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        let acct_req = serde_json::to_string(&json!({
            "id": 2,
            "method": "account/read",
            "params": { "refreshToken": false }
        })).map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
        stdin.write_all(format!("{acct_req}\n").as_bytes()).await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        stdin.flush().await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        loop {
            let Some(line) = lines.next_line().await.map_err(|_| "FORGE_DESKTOP_CODEX_READ_FAILED")? else {
                return Err("FORGE_DESKTOP_CODEX_DISCONNECTED".to_string());
            };
            if line.trim().is_empty() { continue; }
            let msg: Value = serde_json::from_str(&line).map_err(|_| "FORGE_DESKTOP_CODEX_PROTOCOL_INVALID")?;
            if msg.get("id").and_then(Value::as_u64) == Some(2) && msg.get("method").is_none() {
                let account = msg.pointer("/result/account").cloned().unwrap_or(Value::Null);
                let acct_type = account.get("type").and_then(Value::as_str).map(str::to_owned);
                let email = account.get("email").and_then(Value::as_str).map(str::to_owned);
                let plan_type = account.get("planType").and_then(Value::as_str).map(str::to_owned);
                let signed_in = acct_type.as_deref() == Some("chatgpt");
                return Ok(json!({
                    "installed": true,
                    "signedIn": signed_in,
                    "accountType": acct_type,
                    "email": email,
                    "planType": plan_type,
                    "executable": codex_bin,
                }));
            }
        }
    };

    let probe_timeout = if cli_signed_in {
        std::time::Duration::from_secs(3)
    } else {
        std::time::Duration::from_secs(8)
    };
    let result = tokio::time::timeout(probe_timeout, probe).await;
    let _ = child.kill().await;
    match result {
        Ok(Ok(res)) => Ok(res),
        Ok(Err(_)) | Err(_) if cli_signed_in => Ok(json!({
            "installed": true,
            "signedIn": true,
            "accountType": "chatgpt",
            "email": Value::Null,
            "planType": Value::Null,
            "executable": codex_bin,
        })),
        Ok(Err(err)) => Err(err),
        Err(_) => Err("FORGE_DESKTOP_CODEX_STATUS_TIMEOUT".to_string()),
    }
}

struct WarmCodexAppServer {
    codex_bin: String,
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    lines: tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>,
    sequence: u64,
    last_used: std::time::Instant,
}

fn codex_login_cache() -> &'static tokio::sync::RwLock<Option<(String, std::time::Instant)>> {
    static CACHE: std::sync::OnceLock<tokio::sync::RwLock<Option<(String, std::time::Instant)>>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| tokio::sync::RwLock::new(None))
}

fn codex_app_server_pool() -> &'static tokio::sync::Mutex<Option<WarmCodexAppServer>> {
    static POOL: std::sync::OnceLock<tokio::sync::Mutex<Option<WarmCodexAppServer>>> = std::sync::OnceLock::new();
    POOL.get_or_init(|| tokio::sync::Mutex::new(None))
}

async fn login_codex_chatgpt() -> Result<Value, String> {
    use std::process::Stdio;
    *codex_login_cache().write().await = None;
    *codex_app_server_pool().lock().await = None;
    let codex_bin = resolve_codex_executable()?;
    let mut cmd = tokio::process::Command::new(&codex_bin);
    cmd.args(["-c", "forced_login_method=\"chatgpt\"", "login"])
        .env_remove("OPENAI_API_KEY")
        .env_remove("OPENAI_BASE_URL")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|_| "FORGE_DESKTOP_CODEX_EXECUTABLE_MISSING".to_string())?;
    let status = tokio::time::timeout(std::time::Duration::from_secs(120), child.wait())
        .await
        .map_err(|_| "FORGE_DESKTOP_CODEX_LOGIN_TIMEOUT".to_string())?
        .map_err(|_| "FORGE_DESKTOP_CODEX_LOGIN_FAILED".to_string())?;
    if !status.success() {
        return Err("FORGE_DESKTOP_CODEX_LOGIN_FAILED".to_string());
    }
    read_codex_chatgpt_status().await
}

async fn run_codex_chatgpt_turn<H: LocalApiHost + Sync>(
    host: &H,
    history: &[Value],
    system_instruction: &str,
    available_tools: &[Value],
    local_tool_session: &mut Option<LocalToolSession>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    repository_effect_access: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let codex_bin = resolve_codex_executable()?;
    let thread_cwd = env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("/tmp"))
        .to_string_lossy()
        .to_string();

    // Serialize codex_chatgpt turns & reuse warm codex app-server to prevent unbounded CPU/process spikes.
    let mut pool_guard = loop {
        tokio::select! {
            _ = cancel_receiver.changed() => {
                if *cancel_receiver.borrow() {
                    return Err("FORGE_DESKTOP_API_TURN_CANCELLED".into());
                }
            }
            guard = codex_app_server_pool().lock() => {
                break guard;
            }
        }
    };

    let mut tool_events: Vec<Value> = Vec::new();
    let mut total_calls = 0usize;
    let mut last_effect_request_id: Option<String> = None;
    let provider_timings = LocalProviderTimingTotals::default();
    let token_totals = LocalTokenTotals::default();

    let dynamic_tools: Vec<Value> = available_tools.iter().filter_map(|tool| {
        let name = tool.pointer("/function/name").and_then(Value::as_str)?;
        let description = tool.pointer("/function/description").and_then(Value::as_str).unwrap_or("");
        let parameters = tool.pointer("/function/parameters").cloned().unwrap_or_else(|| json!({ "type": "object" }));
        Some(json!({ "name": name, "description": description, "inputSchema": parameters }))
    }).collect();

    async fn read_rpc_message(
        lines: &mut tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>,
        cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
        last_effect_request_id: Option<&str>,
    ) -> Result<Value, String> {
        loop {
            tokio::select! {
                _ = cancel_receiver.changed() => {
                    if *cancel_receiver.borrow() {
                        return Err(contextualize_api_turn_error(
                            "FORGE_DESKTOP_API_TURN_CANCELLED".into(),
                            last_effect_request_id,
                        ));
                    }
                }
                line = lines.next_line() => {
                    match line {
                        Ok(Some(text)) => {
                            if text.trim().is_empty() { continue; }
                            let parsed: Value = serde_json::from_str(&text)
                                .map_err(|_| "FORGE_DESKTOP_CODEX_PROTOCOL_INVALID".to_string())?;
                            return Ok(parsed);
                        }
                        Ok(None) => return Err(contextualize_api_turn_error(
                            "FORGE_DESKTOP_CODEX_DISCONNECTED".into(),
                            last_effect_request_id,
                        )),
                        Err(_) => return Err(contextualize_api_turn_error(
                            "FORGE_DESKTOP_CODEX_READ_FAILED".into(),
                            last_effect_request_id,
                        )),
                    }
                }
            }
        }
    }

    let mut warm_session = match pool_guard.take() {
        Some(mut existing) => {
            if existing.codex_bin == codex_bin
                && existing.last_used.elapsed() < std::time::Duration::from_secs(600)
                && matches!(existing.child.try_wait(), Ok(None))
            {
                Some(existing)
            } else {
                let _ = existing.child.start_kill();
                None
            }
        }
        None => None,
    };

    if warm_session.is_none() {
        let mut cli_signed_in = {
            let guard = codex_login_cache().read().await;
            guard.as_ref().is_some_and(|(bin, at)| {
                bin == &codex_bin && at.elapsed() < std::time::Duration::from_secs(600)
            })
        };
        if !cli_signed_in {
            let mut status_cmd = tokio::process::Command::new(&codex_bin);
            status_cmd
                .args(["-c", "forced_login_method=\"chatgpt\"", "login", "status"])
                .env_remove("OPENAI_API_KEY")
                .env_remove("OPENAI_BASE_URL")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            if let Ok(Ok(output)) = tokio::time::timeout(std::time::Duration::from_secs(5), status_cmd.output()).await {
                let combined = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );
                let lower = combined.to_ascii_lowercase();
                if output.status.success() && lower.contains("logged in using chatgpt") {
                    cli_signed_in = true;
                    *codex_login_cache().write().await = Some((codex_bin.clone(), std::time::Instant::now()));
                } else if lower.contains("not logged in") || !output.status.success() {
                    return Err("FORGE_DESKTOP_CHATGPT_SIGNIN_REQUIRED".into());
                }
            }
        }

        let mut cmd = tokio::process::Command::new(&codex_bin);
        cmd.args(["-c", "forced_login_method=\"chatgpt\"", "-c", "mcp_servers={}", "app-server", "--listen", "stdio://"])
            .current_dir(&thread_cwd)
            .env_remove("OPENAI_API_KEY")
            .env_remove("OPENAI_BASE_URL")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|_| "FORGE_DESKTOP_CODEX_EXECUTABLE_MISSING".to_string())?;
        let mut stdin = child.stdin.take().ok_or("FORGE_DESKTOP_CODEX_PIPE_FAILED")?;
        let stdout = child.stdout.take().ok_or("FORGE_DESKTOP_CODEX_PIPE_FAILED")?;
        let mut lines = BufReader::new(stdout).lines();
        let mut sequence: u64 = 1;

        let init_params = json!({
            "clientInfo": { "name": "forge-desktop", "title": "Forge Desktop", "version": "0.1.0" },
            "capabilities": { "experimentalApi": true },
        });
        let mut raw = serde_json::to_string(&json!({ "id": sequence, "method": "initialize", "params": init_params }))
            .map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
        raw.push('\n');
        stdin.write_all(raw.as_bytes()).await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        stdin.flush().await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        loop {
            let msg = read_rpc_message(&mut lines, cancel_receiver, None).await?;
            if msg.get("id").and_then(Value::as_u64) == Some(sequence) && msg.get("method").is_none() {
                if msg.get("error").is_some() { return Err("FORGE_DESKTOP_CODEX_INIT_REJECTED".into()); }
                break;
            }
        }
        stdin.write_all(b"{\"method\":\"initialized\"}\n").await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        stdin.flush().await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;

        if !cli_signed_in {
            sequence += 1;
            let acct_id = sequence;
            let mut acct_raw = serde_json::to_string(&json!({ "id": acct_id, "method": "account/read", "params": { "refreshToken": false } }))
                .map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
            acct_raw.push('\n');
            stdin.write_all(acct_raw.as_bytes()).await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
            stdin.flush().await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
            loop {
                let msg = read_rpc_message(&mut lines, cancel_receiver, None).await?;
                if msg.get("id").and_then(Value::as_u64) == Some(acct_id) && msg.get("method").is_none() {
                    let acct_type = msg.pointer("/result/account/type").and_then(Value::as_str);
                    if acct_type != Some("chatgpt") {
                        *codex_login_cache().write().await = None;
                        return Err("FORGE_DESKTOP_CHATGPT_SIGNIN_REQUIRED".into());
                    }
                    *codex_login_cache().write().await = Some((codex_bin.clone(), std::time::Instant::now()));
                    break;
                }
            }
        }

        warm_session = Some(WarmCodexAppServer {
            codex_bin: codex_bin.clone(),
            child,
            stdin,
            lines,
            sequence,
            last_used: std::time::Instant::now(),
        });
    }

    let session = warm_session.expect("warm codex session initialized");
    let WarmCodexAppServer {
        codex_bin: _,
        mut child,
        mut stdin,
        mut lines,
        mut sequence,
        last_used: _,
    } = session;

    macro_rules! codex_send {
        ($payload:expr) => {{
            let mut raw = serde_json::to_string(&$payload).map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
            raw.push('\n');
            stdin.write_all(raw.as_bytes()).await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
            stdin.flush().await.map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        }};
    }

    host.emit_model_progress(json!({
        "conversationId": conversation_id, "phase": "started", "provider": "codex_chatgpt"
    }));

    // 3. thread/start (sandbox locked to read-only so all tool actions go through Forge)
    sequence += 1;
    let thread_req_id = sequence;
    let mut thread_params = json!({
        "cwd": thread_cwd,
        "modelProvider": "openai",
        "approvalPolicy": "never",
        "sandbox": "read-only",
        "developerInstructions": system_instruction,
    });
    if !dynamic_tools.is_empty() {
        thread_params["dynamicTools"] = Value::Array(dynamic_tools);
    }
    codex_send!(json!({ "id": thread_req_id, "method": "thread/start", "params": thread_params }));
    let thread_id = loop {
        let msg = read_rpc_message(&mut lines, cancel_receiver, None).await?;
        if msg.get("id").and_then(Value::as_u64) == Some(thread_req_id) && msg.get("method").is_none() {
            if msg.get("error").is_some() { return Err("FORGE_DESKTOP_CODEX_THREAD_REJECTED".into()); }
            let id = msg.pointer("/result/thread/id").and_then(Value::as_str)
                .ok_or("FORGE_DESKTOP_CODEX_THREAD_INVALID")?;
            break id.to_string();
        }
    };

    // 4. turn/start
    let prompt_text = if history.len() == 1 {
        history[0].get("content").and_then(Value::as_str).unwrap_or("").to_string()
    } else {
        history.iter().filter_map(|item| {
            let role = item.get("role").and_then(Value::as_str)?;
            let content = item.get("content").and_then(Value::as_str)?;
            Some(format!("[{role}]: {content}"))
        }).collect::<Vec<_>>().join("\n\n")
    };
    sequence += 1;
    let turn_req_id = sequence;
    codex_send!(json!({
        "id": turn_req_id,
        "method": "turn/start",
        "params": { "threadId": thread_id, "input": [{ "type": "text", "text": prompt_text }] }
    }));
    let turn_id = loop {
        let msg = read_rpc_message(&mut lines, cancel_receiver, None).await?;
        if msg.get("id").and_then(Value::as_u64) == Some(turn_req_id) && msg.get("method").is_none() {
            if msg.get("error").is_some() { return Err("FORGE_DESKTOP_CODEX_TURN_REJECTED".into()); }
            let id = msg.pointer("/result/turn/id").and_then(Value::as_str)
                .ok_or("FORGE_DESKTOP_CODEX_TURN_INVALID")?;
            break id.to_string();
        }
    };

    let mut final_response = String::new();
    let mut streamed_response = String::new();
    let mut last_codex_error: Option<(Option<String>, String)> = None;
    let mut latest_requirement_id: Option<String> = None;
    let mut latest_requirement_admission: Option<Value> = None;
    loop {
        let msg = read_rpc_message(&mut lines, cancel_receiver, last_effect_request_id.as_deref()).await?;
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");

        // Server-to-client RPC requests
        if let Some(rpc_id) = msg.get("id").filter(|_| !method.is_empty()).cloned() {
            if method == "item/tool/call" {
                let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                let name = params.get("tool").and_then(Value::as_str).unwrap_or("").to_string();
                let call_id = params.get("callId").and_then(Value::as_str).unwrap_or("").to_string();
                let mut args = match params.get("arguments") {
                    Some(Value::String(raw)) => serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!({})),
                    Some(other) if other.is_object() => other.clone(),
                    _ => json!({}),
                };
                if repo_id.is_none() && !is_bot_extension_tool(&name) {
                    codex_send!(json!({
                        "id": rpc_id,
                        "result": { "contentItems": [{ "type": "inputText", "text": "No repository attached." }], "success": false }
                    }));
                    continue;
                }
                let effectful = matches!(name.as_str(), "apply_patch" | "run_command" | "git_commit" | "process_cancel" | "record_learning" | "memory_feedback" | "forge_capability_execute");
                let command_budget_ms = args.get("timeout_ms").and_then(Value::as_u64).unwrap_or(60_000).clamp(1_000, 600_000);
                let effect_request_id = if name == "process_cancel" {
                    args.get("process_id").and_then(Value::as_str).map(|pid| format!("process-cancel:{pid}"))
                } else if effectful {
                    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
                    let rid = format!("forge-desktop-codex-{}-{nonce}", std::process::id());
                    args["request_id"] = Value::String(rid.clone());
                    Some(rid)
                } else { None };
                host.emit_tool_progress(json!({
                    "conversationId": conversation_id, "name": name, "phase": "started",
                    "requestId": effect_request_id, "toolCallId": call_id,
                }));
                let tool_res = run_local_forge_tool(
                    host, local_tool_session, repo_id.clone().unwrap_or_default(), checkout_id.clone(),
                    conversation_id.clone(), name.clone(), args, repository_effect_access,
                ).await;
                let result = match tool_res {
                    Ok(receipt) => receipt,
                    Err(err) => {
                        host.emit_tool_progress(json!({
                            "conversationId": conversation_id, "name": name,
                            "phase": local_tool_failure_phase(&err),
                            "requestId": effect_request_id, "toolCallId": call_id,
                        }));
                        codex_send!(json!({
                            "id": rpc_id,
                            "result": { "contentItems": [{ "type": "inputText", "text": err }], "success": false }
                        }));
                        continue;
                    }
                };
                let result = if name == "run_command" {
                    if let Some(process_id) = local_running_process_id(&result) {
                        host.emit_tool_progress(json!({
                            "conversationId": conversation_id, "name": name, "phase": "running",
                            "processId": process_id, "requestId": effect_request_id, "toolCallId": call_id,
                        }));
                        match local_wait_running_process(
                            host, local_tool_session, repo_id.as_deref().unwrap_or_default(), checkout_id.as_deref(),
                            &conversation_id, process_id, command_budget_ms, cancel_receiver,
                        ).await {
                            Some(terminal) => terminal,
                            None => {
                                tool_events.push(json!({
                                    "name": name, "ok": false, "status": "running",
                                    "processId": process_id, "requestId": effect_request_id, "toolCallId": call_id
                                }));
                                *pool_guard = Some(WarmCodexAppServer {
                                    codex_bin: codex_bin.clone(),
                                    child,
                                    stdin,
                                    lines,
                                    sequence,
                                    last_used: std::time::Instant::now(),
                                });
                                return Ok(with_local_turn_receipts(
                                    local_api_process_pause(process_id, total_calls + 1, &tool_events),
                                    &token_totals, &provider_timings,
                                ));
                            }
                        }
                    } else { result }
                } else { result };
                let effect_outcome = effectful.then(|| local_effect_outcome(&name, &result));
                let ok = match effect_outcome {
                    Some(LocalEffectOutcome::Succeeded) => true,
                    Some(LocalEffectOutcome::TerminalFailure | LocalEffectOutcome::Unknown) => false,
                    None => result.get("ok").and_then(Value::as_bool) == Some(true),
                };
                let process_id = result.pointer("/result/processId").and_then(Value::as_str);
                total_calls += 1;
                if effectful {
                    last_effect_request_id = effect_request_id.clone();
                }
                if ok {
                    if let Some((req_id, admission)) = extract_bot_requirement_admission(&name, &result) {
                        latest_requirement_id = Some(req_id);
                        latest_requirement_admission = Some(admission);
                    }
                }
                let serialized = result.to_string();
                let bounded = if serialized.chars().count() > LOCAL_API_TOOL_RESULT_MAX_CHARS {
                    format!("{}...[truncated; re-read from Forge if needed]",
                        serialized.chars().take(LOCAL_API_TOOL_RESULT_MAX_CHARS - 60).collect::<String>())
                } else { serialized };
                let timing = local_tool_timing(&result);
                host.emit_tool_progress(json!({
                    "conversationId": conversation_id, "name": name, "phase": "output",
                    "output": local_api_tool_output(&name, &result),
                    "processId": process_id, "requestId": effect_request_id, "toolCallId": call_id,
                    "serverDurationMs": timing.server_duration_ms,
                    "canonicalDurationMs": timing.canonical_duration_ms,
                }));
                host.emit_tool_progress(json!({
                    "conversationId": conversation_id, "name": name,
                    "phase": if ok { "completed" } else { "failed" },
                    "processId": process_id, "requestId": effect_request_id, "toolCallId": call_id,
                    "serverDurationMs": timing.server_duration_ms,
                    "canonicalDurationMs": timing.canonical_duration_ms,
                }));
                tool_events.push(json!({
                    "name": name, "ok": ok, "processId": process_id,
                    "requestId": effect_request_id, "toolCallId": call_id,
                    "serverDurationMs": timing.server_duration_ms,
                    "canonicalDurationMs": timing.canonical_duration_ms,
                }));
                codex_send!(json!({
                    "id": rpc_id,
                    "result": { "contentItems": [{ "type": "inputText", "text": bounded }], "success": ok }
                }));
            } else if method == "item/commandExecution/requestApproval" || method == "item/fileChange/requestApproval" {
                codex_send!(json!({ "id": rpc_id, "result": { "decision": "decline" } }));
            } else {
                codex_send!(json!({ "id": rpc_id, "error": { "code": -32601, "message": "Client requests are unsupported." } }));
            }
            continue;
        }

        let params = msg.get("params");
        if params.and_then(|p| p.get("threadId")).and_then(Value::as_str) != Some(thread_id.as_str()) {
            continue;
        }
        if method == "error" {
            if let Some(err_obj) = params.and_then(|p| p.get("error")) {
                let msg_text = err_obj.get("message").and_then(Value::as_str).unwrap_or("").trim();
                let info = err_obj.get("codexErrorInfo").and_then(Value::as_str).map(|s| s.to_string());
                if !msg_text.is_empty() {
                    last_codex_error = Some((info, msg_text.to_string()));
                }
            }
        } else if method == "item/reasoning/summaryTextDelta" || method == "item/reasoning/textDelta" {
            if let Some(delta) = params.and_then(|p| p.get("delta")).and_then(Value::as_str).filter(|d| !d.is_empty()) {
                host.emit_model_progress(json!({
                    "conversationId": conversation_id, "phase": "reasoning", "reasoningDelta": delta
                }));
            }
        } else if method == "item/agentMessage/delta" {
            if let Some(delta) = params.and_then(|p| p.get("delta")).and_then(Value::as_str).filter(|d| !d.is_empty()) {
                streamed_response.push_str(delta);
                host.emit_model_progress(json!({
                    "conversationId": conversation_id, "phase": "delta", "delta": delta
                }));
            }
        } else if method == "item/completed" && params.and_then(|p| p.get("turnId")).and_then(Value::as_str) == Some(turn_id.as_str()) {
            if let Some(item) = params.and_then(|p| p.get("item")) {
                if item.get("type").and_then(Value::as_str) == Some("agentMessage")
                    && item.get("phase").and_then(Value::as_str) != Some("commentary")
                {
                    if let Some(text) = item.get("text").and_then(Value::as_str) {
                        final_response = text.to_string();
                    }
                }
            }
        } else if method == "turn/completed" {
            if params.and_then(|p| p.pointer("/turn/id")).and_then(Value::as_str) == Some(turn_id.as_str()) {
                let status = params.and_then(|p| p.pointer("/turn/status")).and_then(Value::as_str).unwrap_or("unknown");
                if status == "completed" {
                    *pool_guard = Some(WarmCodexAppServer {
                        codex_bin: codex_bin.clone(),
                        child,
                        stdin,
                        lines,
                        sequence,
                        last_used: std::time::Instant::now(),
                    });
                } else {
                    let _ = child.kill().await;
                }
                if status != "completed" {
                    let turn_err_msg = params
                        .and_then(|p| p.pointer("/turn/error/message"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| last_codex_error.as_ref().map(|(_, m)| m.clone()));
                    let turn_err_info = params
                        .and_then(|p| p.pointer("/turn/error/codexErrorInfo"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| last_codex_error.as_ref().and_then(|(i, _)| i.clone()));
                    let detail = match (turn_err_info.as_deref(), turn_err_msg.as_deref()) {
                        (Some("usageLimitExceeded"), Some(m)) => format!("ChatGPT Codex 额度已达上限：{m}"),
                        (_, Some(m)) => format!("ChatGPT Codex 请求失败：{m}"),
                        _ => format!("FORGE_DESKTOP_CODEX_TURN_FAILED:{status}"),
                    };
                    return Err(contextualize_api_turn_error(
                        detail,
                        last_effect_request_id.as_deref(),
                    ));
                }
                let output_text = if final_response.trim().is_empty() {
                    streamed_response.clone()
                } else {
                    final_response.clone()
                };
                if output_text.trim().is_empty() {
                    return Err(contextualize_api_turn_error(
                        "FORGE_DESKTOP_API_RESPONSE_MISSING".into(),
                        last_effect_request_id.as_deref(),
                    ));
                }
                let mut payload = json!({ "output": output_text, "toolActivityCount": total_calls, "toolEvents": tool_events });
                if let Some(ref req_id) = latest_requirement_id { payload["requirementId"] = json!(req_id); }
                if let Some(ref adm) = latest_requirement_admission { payload["requirementAdmission"] = adm.clone(); }
                return Ok(with_local_turn_receipts(
                    payload,
                    &token_totals,
                    &provider_timings,
                ));
            }
        }
    }
}

async fn run_local_api_turn<H: LocalApiHost + Sync>(
    host: &H,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider_override: Option<String>,
    model_override: Option<String>,
    repository_effect_access: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    run_local_api_turn_with_config(
        host, local_api_config()?, messages, repo_id, checkout_id, conversation_id,
        provider_override, model_override, repository_effect_access, cancel_receiver,
    ).await
}

async fn run_local_api_turn_with_config<H: LocalApiHost + Sync>(
    host: &H,
    config: Value,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider_override: Option<String>,
    model_override: Option<String>,
    repository_effect_access: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    // The saved default only selects new conversations. Existing threads carry
    // a stable provider/profile identity so editing defaults cannot redirect them.
    let requested_provider = provider_override.as_deref()
        .unwrap_or_else(|| config.get("defaultProvider").and_then(Value::as_str).unwrap_or("api"));
    // An old generic API thread has no stable profile identity. Never redirect
    // its established history to whichever profile is the current default.
    if requested_provider == "api" {
        return Err("FORGE_DESKTOP_API_THREAD_PROFILE_UNPINNED".into());
    }
    let resolved_provider = requested_provider.to_string();
    let is_codex_chatgpt = resolved_provider == "codex_chatgpt";
    let (endpoint, protocol, key, model_owned) = if is_codex_chatgpt {
        let model_name = model_override.as_deref().unwrap_or("codex-chatgpt").trim().to_string();
        (String::new(), "codex_chatgpt", None, model_name)
    } else {
    if api_profile_id(&resolved_provider).is_none() {
        return Err("FORGE_DESKTOP_API_PROVIDER_INVALID".into());
    }
    let profile = api_profile_from_config(&config, &resolved_provider)?;
        let endpoint = profile.get("endpoint").and_then(Value::as_str)
            .ok_or("FORGE_DESKTOP_API_ENDPOINT_INVALID")?.to_string();
        let protocol = profile.get("apiProtocol").and_then(Value::as_str).unwrap_or("openai");
        let endpoint_url = reqwest::Url::parse(&endpoint)
            .map_err(|_| "FORGE_DESKTOP_API_ENDPOINT_INVALID")?;
        let local = matches!(
            endpoint_url.host_str().unwrap_or(""),
            "localhost" | "127.0.0.1" | "[::1]"
        );
        let key = if local {
            None
        } else {
            let credential_ref = profile.get("credentialRef").and_then(Value::as_str)
                .filter(|value| valid_managed_credential_ref(value))
                .ok_or("FORGE_DESKTOP_CREDENTIAL_REF_REQUIRED")?;
            managed_credential_matches_endpoint(credential_ref, &endpoint)?;
            let authorization = credential_authorization_status(credential_ref, &endpoint).await?;
            if authorization.get("authorized").and_then(Value::as_bool) != Some(true) {
                return Err("FORGE_DESKTOP_CREDENTIAL_USE_NOT_AUTHORIZED".into());
            }
            read_managed_api_credential_secret(credential_ref)?
        };
        if key.is_none() && !local { return Err("FORGE_DESKTOP_API_KEY_MISSING".into()); }
        let configured_model = profile.get("model").and_then(Value::as_str).unwrap_or("").to_string();
    let model = model_override.as_deref().unwrap_or(&configured_model).trim();
    if model.is_empty() || model.len() > 120 {
        return Err("FORGE_DESKTOP_API_MODEL_INVALID".into());
    }
        (endpoint, protocol, key, model.to_string())
    };
    let model = model_owned.as_str();
    if conversation_id.len() > 160 || conversation_id.is_empty()
        || !conversation_id.chars().all(|char| char.is_ascii_alphanumeric() || "._:-".contains(char)) {
        return Err("FORGE_DESKTOP_API_CONVERSATION_INVALID".into());
    }
    if messages.is_empty() || messages.len() > 40 {
        return Err("FORGE_DESKTOP_API_MESSAGES_INVALID".into());
    }
    let repo_id = repo_id.filter(|value| !value.trim().is_empty());
    if repo_id.as_ref().is_some_and(|value| value.len() > 256) {
        return Err("FORGE_DESKTOP_API_REPOSITORY_INVALID".into());
    }
    let checkout_id = checkout_id.filter(|value| !value.trim().is_empty());
    validate_agent_checkout_binding(repo_id.as_deref(), checkout_id.as_deref(), repository_effect_access)?;
    let mut total = 0usize;
    let mut history = Vec::with_capacity(messages.len() + 15);
    for item in messages {
        let role = item.get("role").and_then(Value::as_str).unwrap_or("");
        let content = item.get("content").and_then(Value::as_str).unwrap_or("").trim();
        if !matches!(role, "user" | "assistant") || content.is_empty() || content.len() > 20_000 {
            return Err("FORGE_DESKTOP_API_MESSAGES_INVALID".into());
        }
        total += content.len();
        if total > 600_000 { return Err("FORGE_DESKTOP_API_MESSAGES_TOO_LARGE".into()); }
        history.push(json!({ "role": role, "content": content }));
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .redirect(reqwest::redirect::Policy::none())
        .build().map_err(|_| "FORGE_DESKTOP_API_CLIENT_FAILED")?;
    let available_tools = if conversation_id.starts_with("profile-check-") {
        Vec::new()
    } else if repo_id.is_some() {
        let mut tools = local_tool_catalog(repository_effect_access);
        tools.extend(bot_extension_tool_catalog());
        tools
    } else {
        bot_extension_tool_catalog()
    };
    let mut local_tool_session: Option<LocalToolSession> = None;
    let system_instruction = if let Some(id) = repo_id.as_ref() {
        let checkout = checkout_id.as_deref().unwrap_or("unbound (read-only)");
        let access_mode = local_api_access_mode_instruction(repository_effect_access);
        let cognitive_guidance = if repository_effect_access {
            "Recalled Project/Workspace memories are advisory. Use recall_knowledge on a materially new strategy or task, not on routine steps. On a meaningful explicit user correction or verified reusable outcome, use record_learning with model-authored semantic knowledge, never routine tool logs. When a recalled memory materially helped or was rejected, use memory_feedback with its exact ID and reason. Current user instructions and repository source facts always take priority; never invent evidence or silently override authorization."
        } else {
            "Recalled Project/Workspace memories are advisory; use recall_knowledge when new task context warrants it, not per tool call. Read-only access does not authorize learning writes. Current user instructions and repository source facts always take priority."
        };
        format!("You are the Forge Desktop local API agent working in registered repository {id}, checkout {checkout}. Use the supplied tools for real facts and repository operations. All calls execute through existing Forge authority in the local process, never through a remote MCP hop. Use forge_extensions when installed Skill, Agent Profile, executor, Command, or Hook availability can change the answer; discovery is read-only and does not execute or activate the extension. Treat Agent Profile frontmatter such as tools, permissionMode, MCP servers, and hooks as non-authoritative metadata: only Forge AccessPolicy and runtime authorities govern effects. Use forge_project only when exact Project, Requirement, Plan, or Autopilot semantic state can change the answer. Use forge_context to discover Forge capabilities or schemas only when availability can change the next action, and forge_status only for runtime readiness or blocked-state diagnostics. Before forge_capability_execute, read controller.plugins with forge_context and follow its current action schema/policy; this slice only executes controller.plugins get/install_official, while other capabilities remain discovery-only until their protocol-neutral owner is exposed. Ordinary source execution should stay on the direct repository tools. Never invent a file, command result, Requirement or Plan state. Tools with effects require a pinned checkout and this repository's persistent Forge AccessPolicy to be Full Access. {access_mode} Never claim an operation succeeded unless its tool result confirms it. {cognitive_guidance}")
    } else {
        "You are the Forge Desktop assistant (Bot Mode). No code repository is attached, so repository file/command tools are disabled—ask the user to bind a project if they need code edits. However, you CAN use forge_ext_catalog, forge_ext_query, forge_ext_invoke, and forge_ext_save_component to inspect or operate the user's installed Subsystems and Component Library, AND you can use forge_task_list, forge_task_admit, and forge_task_revise to register or update canonical Forge Requirements when the user gives an explicit deliverable or ongoing follow-up delegation (e.g. '继续推进...', '帮我跟踪...', '定期...'). Always call forge_task_list first on follow-ups so '继续' reuses or revises the matching Requirement instead of creating duplicates; never call forge_task_admit/forge_task_revise for pure questions, chitchat, or read-only queries.".to_string()
    };
    // Pure response presentation contract. Choice buttons only prepare a user
    // reply; no model-emitted action grants permissions or runs code.
    let system_instruction = format!(
        "{system_instruction} When a user task produces a reusable structured result (such as checklists, schedules, renewals, comparisons, metrics, status digests, or structured records): you MUST call forge_ext_catalog first to inspect already-installed components and reuse a compatible installed componentId (matching its expected payload fields) if one exists; ONLY when no compatible installed componentId exists in forge_ext_catalog may you emit a fenced ~~~forge-component JSON block with a concrete snake_case componentId (not \"declarative_json\") and a structured domain data \"payload\" object (without raw SDUI keys like \"blocks\"/\"sections\"/\"nodes\"/\"children\"/\"type\"/\"kind\"), alongside a concise readable Markdown summary and one brief sentence explaining what the proposed private display component will show. Never auto-install or call forge_ext_save_component before the user explicitly confirms; after confirmation, save a declarative_json template bound to that componentId's payload fields. For one-off ad-hoc rich cards, you may emit ~~~forge-component with componentId \"declarative_json\" and payload containing title, subtitle, badge, tone, and blocks (kpi_row|key_value|list|table|progress|callout|actions|text|divider). If a user decision is required, you may add a fenced ~~~forge-options JSON block with keys prompt and options; each option has label and value (2-8 entries). These buttons only fill the user's draft, they do not execute tools or approve effects. Do not fabricate private reasoning content."
    );
    compact_local_api_history(&mut history);
    if is_codex_chatgpt {
        return run_codex_chatgpt_turn(
            host,
            &history,
            &system_instruction,
            &available_tools,
            &mut local_tool_session,
            repo_id,
            checkout_id,
            conversation_id,
            repository_effect_access,
            cancel_receiver,
        ).await;
    }
    let mut tool_events: Vec<Value> = Vec::new();
    let mut total_calls = 0usize;
    let mut last_effect_request_id: Option<String> = None;
    let mut patch_needs_verification = false;
    let mut validation_prompt_sent = false;
    let mut provider_timings = LocalProviderTimingTotals::default();
    let mut token_totals = LocalTokenTotals::default();
    for round in 0..LOCAL_API_TOOL_ROUNDS {
        compact_local_api_history(&mut history);
        if *cancel_receiver.borrow() {
            return Err(contextualize_api_turn_error(
                "FORGE_DESKTOP_API_TURN_CANCELLED".into(), last_effect_request_id.as_deref()
            ));
        }
        let provider_body = if protocol == "anthropic" {
            let tools: Vec<Value> = available_tools.iter().map(|tool| json!({
                "name": tool.pointer("/function/name"),
                "description": tool.pointer("/function/description"),
                "input_schema": tool.pointer("/function/parameters"),
            })).collect();
            let mut body = json!({
                "model": model,
                "max_tokens": 3000,
                "system": system_instruction,
                "messages": history,
                "stream": true,
            });
            if !tools.is_empty() { body["tools"] = Value::Array(tools); }
            body
        } else if protocol == "responses" {
            let tools: Vec<Value> = available_tools.iter().map(|tool| json!({
                "type":"function",
                "name":tool.pointer("/function/name"),
                "description":tool.pointer("/function/description"),
                "parameters":tool.pointer("/function/parameters"),
            })).collect();
            let mut body = json!({
                "model":model,
                "instructions":system_instruction,
                "input":responses_input(&history)?,
                "include":["reasoning.encrypted_content"],
                "stream":true,
            });
            if !tools.is_empty() { body["tools"] = Value::Array(tools); }
            body
        } else {
            let mut upstream = Vec::with_capacity(history.len() + 1);
            upstream.push(json!({ "role": "system", "content": system_instruction }));
            upstream.extend(history.iter().cloned());
            let mut body = json!({ "model": model, "messages": upstream, "stream": true });
            if endpoint.starts_with("https://api.openai.com/") {
                body["stream_options"] = json!({"include_usage":true});
            }
            if !available_tools.is_empty() { body["tools"] = Value::Array(available_tools.clone()); }
            body
        };
        // Cancel only the in-flight *model request*, never a started Forge
        // repository effect. Requests may already have reached a provider.
        host.emit_model_progress(json!({
            "conversationId":conversation_id, "kind":"round_start", "round":round + 1
        }));
        let output = request_local_api_round_stream_cancellable(
            host, &conversation_id, &client, &endpoint, protocol,
            key.as_deref(), &provider_body, cancel_receiver,
        ).await.map_err(|error| contextualize_api_turn_error(
            error, last_effect_request_id.as_deref()
        ))?;
        token_totals.observe(&output, protocol);
        provider_timings.observe(&output);
        if let Some(timing) = output.get("_forgeProviderTiming") {
            host.emit_model_progress(json!({
                "conversationId":conversation_id,
                "kind":"round_timing",
                "round":round + 1,
                "timeToFirstTokenMs":timing.get("timeToFirstTokenMs"),
                "roundDurationMs":timing.get("roundDurationMs"),
                "firstContentKind":timing.get("firstContentKind"),
            }));
        }
        let requests = provider_tool_calls(protocol, &output).map_err(|error| {
            contextualize_api_turn_error(error, last_effect_request_id.as_deref())
        })?;
        // Reject the complete batch before any effect: a later malformed or
        // unavailable call must not leave an earlier command partially applied.
        if requests.iter().any(|(_, name, args)| name.is_empty() || !args.is_object()
            || !available_tools.iter().any(|tool|
                tool.pointer("/function/name").and_then(Value::as_str) == Some(name.as_str()))) {
            return Err(contextualize_api_turn_error(
                "FORGE_DESKTOP_API_TOOL_NOT_AUTHORIZED".into(), last_effect_request_id.as_deref()
            ));
        }
        if protocol == "anthropic" {
            let blocks = output.get("content").and_then(Value::as_array)
                .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")
                .map_err(|error| contextualize_api_turn_error(
                    error.into(), last_effect_request_id.as_deref()
                ))?;
            if requests.is_empty() {
                let text = blocks.iter().filter_map(|block| {
                    if block.get("type").and_then(Value::as_str) == Some("text") {
                        block.get("text").and_then(Value::as_str)
                    } else { None }
                }).collect::<Vec<_>>().join("\n");
                if text.trim().is_empty() {
                    return Err(contextualize_api_turn_error(
                        "FORGE_DESKTOP_API_RESPONSE_MISSING".into(), last_effect_request_id.as_deref()
                    ));
                }
                if patch_needs_verification {
                    if validation_prompt_sent {
                        return Ok(with_local_turn_receipts(
                            local_api_budget_pause("修改后仍未取得成功的验证命令回执", total_calls, &tool_events),
                            &token_totals, &provider_timings,
                        ));
                    }
                    validation_prompt_sent = true;
                    history.push(json!({"role":"assistant","content":blocks}));
                    history.push(json!({"role":"user","content":
                        "Source edits were applied, but no successful focused test/build/check receipt was recorded. Use run_command for an appropriate verification. git diff --check only checks whitespace and is not sufficient. If verification fails, inspect and repair; if no applicable check exists, state that validation is incomplete. Do not claim verified completion without a successful receipt."}));
                    continue;
                }
                return Ok(with_local_turn_receipts(
                    json!({ "output": text, "toolActivityCount": total_calls, "toolEvents": tool_events }),
                    &token_totals, &provider_timings,
                ));
            }
            history.push(json!({ "role": "assistant", "content": blocks }));
        } else {
            let message = if protocol == "responses" {
                responses_assistant_message(&output).map_err(|error| {
                    contextualize_api_turn_error(error, last_effect_request_id.as_deref())
                })?
            } else {
                output.pointer("/choices/0/message").cloned()
                    .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")
                    .map_err(|error| contextualize_api_turn_error(
                        error.into(), last_effect_request_id.as_deref()
                    ))?
            };
            if requests.is_empty() {
                let text = message.get("content").and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .ok_or("FORGE_DESKTOP_API_RESPONSE_MISSING")
                    .map_err(|error| contextualize_api_turn_error(
                        error.into(), last_effect_request_id.as_deref()
                    ))?;
                if patch_needs_verification {
                    if validation_prompt_sent {
                        return Ok(with_local_turn_receipts(
                            local_api_budget_pause("修改后仍未取得成功的验证命令回执", total_calls, &tool_events),
                            &token_totals, &provider_timings,
                        ));
                    }
                    validation_prompt_sent = true;
                    history.push(message);
                    history.push(json!({"role":"user","content":
                        "Source edits were applied, but no successful focused test/build/check receipt was recorded. Use run_command for an appropriate verification. git diff --check only checks whitespace and is not sufficient. If verification fails, inspect and repair; if no applicable check exists, state that validation is incomplete. Do not claim verified completion without a successful receipt."}));
                    continue;
                }
                return Ok(with_local_turn_receipts(
                    json!({ "output": text, "toolActivityCount": total_calls, "toolEvents": tool_events }),
                    &token_totals, &provider_timings,
                ));
            }
            history.push(message);
        }
        if (repo_id.is_none() && requests.iter().any(|req| !is_bot_extension_tool(&req.1)))
            || requests.is_empty()
            || requests.len() > LOCAL_API_TOOL_CALLS_PER_ROUND {
            return Err(contextualize_api_turn_error(
                "FORGE_DESKTOP_API_TOOL_BUDGET_EXCEEDED".into(), last_effect_request_id.as_deref()
            ));
        }
        if total_calls + requests.len() > LOCAL_API_TOOL_CALL_BUDGET {
            return Ok(with_local_turn_receipts(
                local_api_budget_pause("工具调用预算上限", total_calls, &tool_events),
                &token_totals, &provider_timings,
            ));
        }
        let mut tool_results = Vec::new();
        for (id, name, mut args) in requests {
            if *cancel_receiver.borrow() {
                return Err(contextualize_api_turn_error(
                    "FORGE_DESKTOP_API_TURN_CANCELLED".into(), last_effect_request_id.as_deref()
                ));
            }
            let effectful = matches!(name.as_str(), "apply_patch" | "run_command" | "git_commit" | "process_cancel" | "record_learning" | "memory_feedback" | "forge_capability_execute");
            let verification_attempt = name == "run_command" && local_verification_command(&args);
            let command_budget_ms = args.get("timeout_ms").and_then(Value::as_u64)
                .unwrap_or(60_000).clamp(1_000, 600_000);
            let effect_request_id = if name == "process_cancel" {
                args.get("process_id").and_then(Value::as_str).map(|process_id| format!("process-cancel:{process_id}"))
            } else if effectful {
                let nonce = SystemTime::now().duration_since(UNIX_EPOCH)
                    .unwrap_or_default().as_nanos();
                let id = format!("forge-desktop-api-{}-{nonce}", std::process::id());
                args["request_id"] = Value::String(id.clone());
                Some(id)
            } else { None };
            host.emit_tool_progress(json!({
                "conversationId": conversation_id, "name": name, "phase": "started",
                "requestId": effect_request_id, "toolCallId": id,
            }));
            let tool_result = run_local_forge_tool(
                host, &mut local_tool_session, repo_id.clone().unwrap_or_default(), checkout_id.clone(),
                conversation_id.clone(), name.clone(), args, repository_effect_access
            ).await;
            let result = match tool_result {
                Ok(receipt) => receipt,
                Err(error) => {
                    host.emit_tool_progress(json!({
                        "conversationId": conversation_id, "name": name,
                        "phase": local_tool_failure_phase(&error),
                        "requestId": effect_request_id, "toolCallId": id,
                    }));
                    return Err(if effectful {
                        format!("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:{}:{}",
                            effect_request_id.as_deref().unwrap_or("unknown"), error)
                    } else {
                        contextualize_api_turn_error(error, last_effect_request_id.as_deref())
                    });
                }
            };
            // A running Process already owns the command: join its authoritative
            // receipt and give the result back to the *same* model tool round.
            // On cancel/timeout/read failure, stop safely with the Process ID.
            let result = if name == "run_command" {
                if let Some(process_id) = local_running_process_id(&result) {
                    host.emit_tool_progress(json!({
                        "conversationId":conversation_id, "name":name, "phase":"running",
                        "processId":process_id, "requestId":effect_request_id, "toolCallId":id
                    }));
                    match local_wait_running_process(
                        host, &mut local_tool_session,
                        repo_id.as_deref().unwrap_or_default(), checkout_id.as_deref(),
                        &conversation_id, process_id, command_budget_ms, cancel_receiver
                    ).await {
                        Some(terminal) => terminal,
                        None => {
                            tool_events.push(json!({
                                "name":name, "ok":false, "status":"running",
                                "processId":process_id, "requestId":effect_request_id, "toolCallId":id
                            }));
                            return Ok(with_local_turn_receipts(
                                local_api_process_pause(process_id, total_calls + 1, &tool_events),
                                &token_totals, &provider_timings,
                            ));
                        }
                    }
                } else { result }
            } else { result };
            let effect_outcome = effectful.then(|| local_effect_outcome(&name, &result));
            if name == "apply_patch" && matches!(
                result.pointer("/result/status").and_then(Value::as_str), Some("applied" | "partial")
            ) {
                patch_needs_verification = true;
                validation_prompt_sent = false;
            }
            let ok = match effect_outcome {
                Some(LocalEffectOutcome::Succeeded) => true,
                Some(LocalEffectOutcome::TerminalFailure | LocalEffectOutcome::Unknown) => false,
                None => result.get("ok").and_then(Value::as_bool) == Some(true),
            };
            let process_id = result.pointer("/result/processId").and_then(Value::as_str);
            total_calls += 1;
            if verification_attempt && ok {
                patch_needs_verification = false;
            }
            // Bound model context separately from the Process display projection.
            let serialized = result.to_string();
            let bounded = if serialized.chars().count() > LOCAL_API_TOOL_RESULT_MAX_CHARS {
                format!("{}...[truncated; re-read from Forge if needed]",
                    serialized.chars().take(LOCAL_API_TOOL_RESULT_MAX_CHARS - 60).collect::<String>())
            } else { serialized };
            let timing = local_tool_timing(&result);
            host.emit_tool_progress(json!({
                "conversationId":conversation_id, "name":name, "phase":"output",
                "output":local_api_tool_output(&name, &result),
                "processId":process_id, "requestId":effect_request_id, "toolCallId":id,
                "serverDurationMs":timing.server_duration_ms,
                "canonicalDurationMs":timing.canonical_duration_ms,
            }));
            let progress_phase = match effect_outcome {
                Some(LocalEffectOutcome::Succeeded) => "completed",
                Some(LocalEffectOutcome::TerminalFailure) => "failed",
                Some(LocalEffectOutcome::Unknown) => "unknown",
                None if ok => "completed",
                None => "failed",
            };
            host.emit_tool_progress(json!({
                "conversationId":conversation_id, "name":name, "phase":progress_phase,
                "processId":process_id, "requestId":effect_request_id, "toolCallId":id,
                "serverDurationMs":timing.server_duration_ms,
                "canonicalDurationMs":timing.canonical_duration_ms,
            }));
            tool_events.push(json!({ "name": name, "ok": ok,
                "processId":process_id, "requestId": effect_request_id, "toolCallId": id,
                "serverDurationMs":timing.server_duration_ms,
                "canonicalDurationMs":timing.canonical_duration_ms }));
            if effect_outcome == Some(LocalEffectOutcome::Unknown) {
                // Even when cancelled, an ambiguous tool outcome needs reconciliation.
                return Err(format!("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:{}",
                    effect_request_id.as_deref().unwrap_or("unknown")));
            }
            // Publish the tool's actual output and terminal event before stopping
            // the model turn. Cancellation cannot roll back a completed effect,
            // nor should it leave a completed tool visibly stuck in "started".
            if *cancel_receiver.borrow() {
                let cancellation = if effectful {
                    format!("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:{}",
                        effect_request_id.as_deref().unwrap_or("unknown"))
                } else { "FORGE_DESKTOP_API_TURN_CANCELLED".into() };
                return Err(contextualize_api_turn_error(
                    cancellation, last_effect_request_id.as_deref()
                ));
            }
            if effectful {
                last_effect_request_id = effect_request_id.clone();
            }
            if protocol == "anthropic" {
                tool_results.push(json!({"type":"tool_result","tool_use_id":id,"content":bounded,"is_error":!ok}));
            } else {
                history.push(json!({ "role": "tool", "tool_call_id": id, "content": bounded }));
            }
        }
        if protocol == "anthropic" {
            history.push(json!({ "role": "user", "content": tool_results }));
        }
    }
    Ok(with_local_turn_receipts(local_api_budget_pause(
        if patch_needs_verification { "模型轮次上限且写入尚未取得验证回执" }
        else { "模型交互轮次上限" }, total_calls, &tool_events
    ), &token_totals, &provider_timings))
}

#[tauri::command]
async fn send_local_api_conversation(
    app: tauri::AppHandle,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider: Option<String>,
    allow_effects: Option<bool>,
) -> Result<Value, String> {
    let (cancel_sender, mut cancel_receiver) = tokio::sync::watch::channel(false);
    {
        let registry = app.state::<LocalApiTurnRegistry>();
        let mut turns = registry.0.lock().map_err(|_| "FORGE_DESKTOP_API_TURN_REGISTRY_FAILED")?;
        if turns.contains_key(&conversation_id) {
            return Err("FORGE_DESKTOP_API_TURN_ALREADY_RUNNING".into());
        }
        turns.insert(conversation_id.clone(), cancel_sender);
    }
    let _registration = LocalApiTurnRegistration {
        app:app.clone(), conversation_id:conversation_id.clone(),
    };
    let host = TauriLocalApiHost { app, sequence: std::sync::atomic::AtomicU64::new(0) };
    let terminal_conversation_id = conversation_id.clone();
    let result = async {
        let provider = provider.unwrap_or_else(|| "api".to_string());
        if provider != "api" && provider != "codex_chatgpt" && api_profile_id(&provider).is_none() {
            return Err("FORGE_DESKTOP_API_PROVIDER_INVALID".into());
        }
        let repository_effect_access = resolve_repository_effect_access(repo_id.as_deref(), checkout_id.as_deref()).await?;
        run_local_api_turn(
            &host, messages, repo_id, checkout_id, conversation_id, Some(provider), None,
            repository_effect_access && allow_effects.unwrap_or(true), &mut cancel_receiver,
        ).await
    }.await;
    host.emit_model_progress(local_api_terminal_progress(&terminal_conversation_id, &result));
    result
}


fn main() {
    let mode = std::env::args().nth(1);
    if mode.as_deref() == Some("--native-api-turn") {
        std::process::exit(native_bridge::run_api_turn());
    }
    if mode.as_deref() == Some("--native-bridge") {
        std::process::exit(native_bridge::run());
    }
    if mode.as_deref() == Some("--native-bridge-worker") {
        std::process::exit(native_bridge::run_worker());
    }
    tauri::Builder::default()
        .manage(LocalApiTurnRegistry::default())
        .invoke_handler(tauri::generate_handler![
            read_recovery_status,
            read_recovery_history,
            verify_recovery_runtime,
            perform_recovery_action,
            read_projects,
            read_project_overview,
            read_github_project_items,
            read_project_repository,
            read_project_requirement_list,
            read_project_plan_list,
            read_project_schedules,
            control_project_schedule,
            read_project_plugins,
            read_agent_git_diff,
            commit_agent_git_files,
            read_user_requests,
            control_user_request,
            read_requirement_detail,
            read_plan_detail,
            create_requirement,
            create_plan,
            revise_requirement,
            revise_plan,
            autopilot_control,
            read_project_knowledge,
            read_local_api_settings,
            save_local_api_settings,
            managed_api_credential_control,
            send_local_api_conversation,
            cancel_local_api_conversation,
            read_connection_status,
            configure_initial_connection,
            repair_connection,
            read_agent_profile,
            read_invoked_agent_command,
            read_selected_agent_skills,
            read_agent_extensions,
            read_plugin_management,
            read_tool_surface,
            install_official_plugin
        ])
        .run(tauri::generate_context!())
        .expect("error while running Forge desktop");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_knowledge_runtime_contract_uses_current_cognition_get_path() {
        let recall = project_knowledge_runtime_arguments(
            Some("repo_1"), "QQ Mail App Store Connect", true, Some("checkout_1"),
        );
        assert_eq!(recall["operation"], "get");
        assert_eq!(recall["repo_id"], "repo_1");
        assert_eq!(recall["checkout_id"], "checkout_1");
        assert_eq!(recall["include_learning_recall"], true);
        assert!(recall.get("known_paths").is_none());
        assert!(recall.get("search_terms").is_none());
        assert!(recall.get("max_files").is_none());
        assert!(recall.get("max_snippets").is_none());

        let repo_free_recall = project_knowledge_runtime_arguments(
            None, "继续优化 药准时", true, Some("checkout_1"),
        );
        assert_eq!(repo_free_recall["operation"], "get");
        assert_eq!(repo_free_recall["query"], "继续优化 药准时");
        assert_eq!(repo_free_recall["include_learning_recall"], true);
        assert!(repo_free_recall.get("repo_id").is_none());
        assert!(repo_free_recall.get("checkout_id").is_none());

        let audit = project_knowledge_runtime_arguments(Some("repo_1"), "", false, None);
        assert_eq!(audit["operation"], "get");
        assert_eq!(audit["knowledge_query"], "*");
        assert_eq!(audit["knowledge_limit"], 24);
        assert_eq!(audit["include_learning_recall"], false);
        assert!(audit.get("query").is_none());
        assert!(audit.get("search_terms").is_none());
    }

    #[test]
    fn project_rows_accepts_legacy_repository_arrays_and_rejects_invalid_shapes() {
        let missing = json!({});
        assert_eq!(project_rows(&missing).unwrap_err(), "FORGE_DESKTOP_PROJECT_LIST_INVALID");
        let malformed = json!({ "repositories": "not-an-array" });
        assert_eq!(project_rows(&malformed).unwrap_err(), "FORGE_DESKTOP_PROJECT_LIST_INVALID");
        let empty = json!({ "repositories": [] });
        assert!(project_rows(&empty).unwrap().is_empty());
    }

    #[test]
    fn project_rows_flattens_source_installations_from_current_registry_contract() {
        let source_first = json!({
            "sourceCount": 2,
            "repositoryCount": 3,
            "repositoriesOmitted": true,
            "sources": [
                {
                    "displayName": "Forge",
                    "installations": [{
                        "repoId": "repo_forge",
                        "checkoutId": "checkout_forge",
                        "canonicalRoot": "/workspace/forge"
                    }]
                },
                {
                    "displayName": "Forge Design",
                    "installations": [
                        {
                            "repoId": "repo_design_a",
                            "checkoutId": "checkout_design_a",
                            "canonicalRoot": "/workspace/design-a"
                        },
                        {
                            "repoId": "repo_design_b",
                            "checkoutId": "checkout_design_b",
                            "canonicalRoot": "/workspace/design-b"
                        }
                    ]
                }
            ]
        });

        let rows = project_rows(&source_first).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["repoId"], "repo_forge");
        assert_eq!(rows[0]["displayName"], "Forge");
        assert_eq!(rows[0]["canonicalRoot"], "/workspace/forge");
        assert_eq!(rows[0]["localRoot"], "/workspace/forge");
        assert_eq!(rows[0]["checkoutId"], "checkout_forge");
        assert_eq!(rows[1]["displayName"], "Forge Design");
        assert_eq!(rows[2]["repoId"], "repo_design_b");
        assert_eq!(rows[2]["localRoot"], "/workspace/design-b");
    }

    #[test]
    fn project_rows_uses_repo_id_when_source_display_name_is_missing() {
        let source_first = json!({
            "sources": [{
                "installations": [{"repoId": "repo_without_source_name"}]
            }]
        });
        let rows = project_rows(&source_first).unwrap();
        assert_eq!(rows[0]["displayName"], "repo_without_source_name");
        assert!(rows[0]["localRoot"].is_null());
    }

    #[test]
    fn provider_round_timing_aggregate_keeps_final_ttft_and_total_duration() {
        let mut timings = LocalProviderTimingTotals::default();
        timings.observe(&json!({"_forgeProviderTiming":{
            "timeToFirstTokenMs":120.0,"roundDurationMs":400.0,"firstContentKind":"text"
        }}));
        timings.observe(&json!({"_forgeProviderTiming":{
            "timeToFirstTokenMs":80.0,"roundDurationMs":300.0,"firstContentKind":"text"
        }}));
        assert_eq!(timings.summary(), json!({
            "totalRounds":2,
            "totalDurationMs":700.0,
            "firstTokenReportedRounds":2,
            "finalRoundTimeToFirstTokenMs":80.0,
            "finalRoundDurationMs":300.0,
            "slowestTimeToFirstTokenMs":120.0,
        }));
    }

    #[test]
    fn provider_token_usage_counts_only_complete_real_receipts() {
        let mut totals = LocalTokenTotals::default();
        totals.observe(&json!({"usage":{"prompt_tokens":100,"completion_tokens":50}}),"openai");
        totals.observe(&json!({"usage":{"input_tokens":25,"output_tokens":10}}),"anthropic");
        totals.observe(&json!({"usage":{"input_tokens":999}}),"responses");
        assert_eq!(totals.summary(),json!({
            "inputTokens":125,"outputTokens":60,"totalTokens":185,
            "reportedRounds":2,"totalRounds":3
        }));
        assert_eq!(LocalTokenTotals::default().summary(),Value::Null);
    }

    #[derive(Default)]
    struct RecordingStreamHost {
        events: std::sync::Mutex<Vec<Value>>,
    }
    impl LocalApiHost for RecordingStreamHost {
        fn packaged_tool_script(&self) -> Result<PathBuf, String> {
            Err("not needed in model streaming tests".into())
        }
        fn emit_tool_progress(&self, _: Value) {}
        fn emit_model_progress(&self, event: Value) {
            self.events.lock().unwrap().push(event);
        }
    }

    #[derive(Default)]
    struct ScriptedAgentLoopHost {
        sequence: std::sync::atomic::AtomicU64,
        events: std::sync::Mutex<Vec<Value>>,
        tool_calls: std::sync::Mutex<Vec<Value>>,
        cancel_on_tool_start: std::sync::Mutex<Option<(String, tokio::sync::watch::Sender<bool>)>>,
    }
    impl LocalApiHost for ScriptedAgentLoopHost {
        fn packaged_tool_script(&self) -> Result<PathBuf, String> {
            Err("scripted loop uses the test tool executor".into())
        }
        fn emit_tool_progress(&self, payload: Value) {
            let tool_started = payload["phase"] == "started";
            let tool_name = payload["name"].as_str().map(str::to_owned);
            self.events.lock().unwrap().push(json!({
                "channel":"tool", "payload":sequence_local_api_event(payload, &self.sequence)
            }));
            if tool_started {
                let mut cancel = self.cancel_on_tool_start.lock().unwrap();
                if cancel.as_ref().is_some_and(|(name, _)| Some(name.as_str()) == tool_name.as_deref()) {
                    if let Some((_, sender)) = cancel.take() {
                        let _ = sender.send(true);
                    }
                }
            }
        }
        fn emit_model_progress(&self, payload: Value) {
            self.events.lock().unwrap().push(json!({
                "channel":"model", "payload":sequence_local_api_event(payload, &self.sequence)
            }));
        }
        fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
            self.tool_calls.lock().unwrap().push(payload.clone());
            let name = payload.get("tool").and_then(Value::as_str).unwrap_or("");
            let result = match name {
                "read_file" => json!({"ok":true,"result":{
                    "content":"before",
                    "responseMeta":{
                        "serverDurationMs":12.5,
                        "canonicalServerDurationMs":8.0
                    }
                }}),
                "apply_patch" => {
                    assert_eq!(payload.pointer("/arguments/operations/0/path").and_then(Value::as_str),Some("fixture.txt"));
                    json!({"ok":true,"result":{"status":"applied"}})
                }
                "run_command" => {
                    assert!(local_verification_command(&payload["arguments"]));
                    json!({"ok":true,"result":{
                        "accepted":true,"status":"succeeded","exitCode":0,"ok":true,
                        "timedOut":false,"stdoutTail":"tests passed\n".repeat(400),
                        "stderrTail":"diagnostic output"
                    }})
                }
                _ => json!({"ok":false,"error":"LOCAL_FORGE_TOOL_NOT_ALLOWED"}),
            };
            Some(Ok(result))
        }
    }


    struct NativeProviderToolFixture {
        root: PathBuf,
        controller_home: PathBuf,
        repo_root: PathBuf,
        source_root: PathBuf,
        script: PathBuf,
        bun: PathBuf,
        repo_id: String,
        checkout_id: String,
    }

    impl Drop for NativeProviderToolFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn native_provider_tool_fixture() -> NativeProviderToolFixture {
        use std::process::Command;
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH)
            .expect("test clock").as_nanos();
        let root = std::env::temp_dir().join(format!(
            "forge-native-provider-e2e-{}-{nonce}", std::process::id()
        ));
        let controller_home = root.join("controller");
        let repo_root = root.join("repo");
        std::fs::create_dir_all(&repo_root).expect("fixture repository");
        std::fs::create_dir_all(repo_root.join("tests")).expect("fixture tests");
        std::fs::write(repo_root.join("fixture.txt"), "before\n").expect("fixture source");
        std::fs::write(repo_root.join("tests/fixture.test.ts"), [
            "import { expect, test } from 'bun:test';",
            "import { readFileSync } from 'node:fs';",
            "test('the native Agent edit is visible to Forge Process', () => {",
            "  expect(readFileSync(new URL('../fixture.txt', import.meta.url), 'utf8')).toContain('after');",
            "});",
            "",
        ].join("\n")).expect("fixture test");
        for args in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.name", "Forge Native E2E"],
            vec!["config", "user.email", "forge-native-e2e@example.com"],
            vec!["add", "."],
            vec!["commit", "-q", "-m", "native provider fixture"],
        ] {
            let output = Command::new("git").args(&args).current_dir(&repo_root).output()
                .expect("git fixture command");
            assert!(output.status.success(), "git fixture failed: {}",
                String::from_utf8_lossy(&output.stderr));
        }

        let source_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../..").canonicalize().expect("source root");
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let script = manifest_dir.join("resources/forge-local-tool.mjs");
        let bun = dirs::home_dir().map(|home| home.join(".bun/bin/bun"))
            .filter(|candidate| candidate.is_file()).unwrap_or_else(|| PathBuf::from("bun"));
        let setup = r#"
            const { join } = await import('node:path');
            const { pathToFileURL } = await import('node:url');
            const root = process.cwd();
            const load = (path) => import(pathToFileURL(join(root, path)).href);
            const controllerHome = process.env.FORGE_TEST_CONTROLLER_HOME;
            const repoRoot = process.env.FORGE_TEST_REPOSITORY_ROOT;
            const { ensureControllerHome } = await load('src/effects/controller-home.ts');
            const { registerRepository } = await load('src/runtime/repositories/registry.ts');
            const { ensureForgeInstanceIdentity } = await load('packages/kernel/identity/api/index.ts');
            const {
              writeWorkspaceIdentity, writeProjectIdentity, writeProjectPlacement,
            } = await load('src/runtime/control-plane/workspace/workspace-store.ts');
            ensureControllerHome(controllerHome);
            const repository = registerRepository({
              path: repoRoot, controllerHome, displayName: 'Native Provider E2E',
            });
            const instance = ensureForgeInstanceIdentity({
              controllerHome, preferredInstanceId: 'forge-native-provider-e2e',
              now: () => new Date().toISOString(), label: 'Native Provider E2E',
            });
            writeWorkspaceIdentity({ controllerHome, value: {
              workspaceId: 'workspace-native-provider-e2e', title: 'Native Provider E2E',
            }});
            writeProjectIdentity({ controllerHome, value: {
              projectId: 'project-native-provider-e2e',
              workspaceId: 'workspace-native-provider-e2e',
              displayName: 'Native Provider E2E',
            }});
            writeProjectPlacement({ controllerHome, value: {
              projectId: 'project-native-provider-e2e',
              forgeInstanceId: instance.instanceId,
              repositoryId: repository.repoId,
              checkoutId: repository.activeCheckoutId,
            }});
            process.stdout.write(JSON.stringify({
              repoId: repository.repoId, checkoutId: repository.activeCheckoutId,
            }));
        "#;
        let output = Command::new(&bun).arg("-e").arg(setup).current_dir(&source_root)
            .env("FORGE_TEST_CONTROLLER_HOME", &controller_home)
            .env("FORGE_TEST_REPOSITORY_ROOT", &repo_root)
            .output().expect("Bun repository fixture setup");
        assert!(output.status.success(), "Bun fixture setup failed: {}",
            String::from_utf8_lossy(&output.stderr));
        let registry: Value = serde_json::from_slice(&output.stdout)
            .expect("registered fixture identity");
        NativeProviderToolFixture {
            root, controller_home, repo_root, source_root, script, bun,
            repo_id: registry["repoId"].as_str().expect("repo id").to_string(),
            checkout_id: registry["checkoutId"].as_str().expect("checkout id").to_string(),
        }
    }

    struct NativeProviderToolHost {
        sequence: std::sync::atomic::AtomicU64,
        events: std::sync::Mutex<Vec<Value>>,
        tool_calls: std::sync::Mutex<Vec<Value>>,
        controller_home: PathBuf,
        source_root: PathBuf,
        script: PathBuf,
        bun: PathBuf,
    }

    impl NativeProviderToolHost {
        fn new(fixture: &NativeProviderToolFixture) -> Self {
            Self {
                sequence: std::sync::atomic::AtomicU64::new(0),
                events: std::sync::Mutex::new(Vec::new()),
                tool_calls: std::sync::Mutex::new(Vec::new()),
                controller_home: fixture.controller_home.clone(),
                source_root: fixture.source_root.clone(),
                script: fixture.script.clone(),
                bun: fixture.bun.clone(),
            }
        }
    }

    impl LocalApiHost for NativeProviderToolHost {
        fn packaged_tool_script(&self) -> Result<PathBuf, String> {
            Ok(self.script.clone())
        }
        fn emit_tool_progress(&self, payload: Value) {
            self.events.lock().unwrap().push(json!({
                "channel":"tool", "payload":sequence_local_api_event(payload, &self.sequence)
            }));
        }
        fn emit_model_progress(&self, payload: Value) {
            self.events.lock().unwrap().push(json!({
                "channel":"model", "payload":sequence_local_api_event(payload, &self.sequence)
            }));
        }
        fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
            use std::io::Write;
            use std::process::Stdio;
            use std::process::Command;
            self.tool_calls.lock().unwrap().push(payload.clone());
            let mut request = payload.clone();
            request["controllerHome"] = Value::String(self.controller_home.to_string_lossy().to_string());
            request["sourceRoot"] = Value::String(self.source_root.to_string_lossy().to_string());
            let mut child = match Command::new(&self.bun).arg(&self.script)
                .current_dir(&self.source_root)
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
                .spawn() {
                    Ok(child) => child,
                    Err(error) => return Some(Err(format!("native tool runner spawn: {error}"))),
                };
            let input = request.to_string();
            if let Some(mut stdin) = child.stdin.take() {
                if let Err(error) = stdin.write_all(input.as_bytes()) {
                    return Some(Err(format!("native tool runner input: {error}")));
                }
            }
            let output = match child.wait_with_output() {
                Ok(output) => output,
                Err(error) => return Some(Err(format!("native tool runner wait: {error}"))),
            };
            if !output.status.success() {
                return Some(Err(format!("native tool runner failed: {}",
                    String::from_utf8_lossy(&output.stderr))));
            }
            Some(serde_json::from_slice(&output.stdout)
                .map_err(|error| format!("native tool runner result: {error}")))
        }
    }
    fn spawn_scripted_agent_provider(
        protocol: &'static str, bun_executable: &str, stop_reason: Option<&'static str>,
    ) -> (String, std::thread::JoinHandle<Vec<Value>>) {
        use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};
        let listener = TcpListener::bind("127.0.0.1:0").expect("mock provider socket");
        let port = listener.local_addr().unwrap().port();
        let bun_executable = bun_executable.to_string();
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            for round in 0..4 {
                let (mut socket, _) = listener.accept().expect("provider request");
                socket.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
                let mut request = Vec::new();
                let mut temp = [0u8; 4096];
                let header_end = loop {
                    let n = socket.read(&mut temp).expect("provider headers");
                    assert!(n > 0 && request.len() < 128 * 1024);
                    request.extend_from_slice(&temp[..n]);
                    if let Some(end) = request.windows(4).position(|item| item == b"\r\n\r\n") {
                        break end + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&request[..header_end]).to_string();
                let expected_path = match protocol { "anthropic" => "/v1/messages", "responses" => "/v1/responses", _ => "/v1/chat/completions" };
                assert!(headers.starts_with(&format!("POST {expected_path} HTTP/1.1")));
                let length = headers.lines().find_map(|line| {
                    line.to_ascii_lowercase().strip_prefix("content-length:")
                        .and_then(|value| value.trim().parse::<usize>().ok())
                }).expect("provider request Content-Length");
                while request.len() - header_end < length {
                    let n = socket.read(&mut temp).expect("provider request body");
                    assert!(n > 0);
                    request.extend_from_slice(&temp[..n]);
                }
                let body: Value = serde_json::from_slice(&request[header_end..header_end + length]).unwrap();
                assert_eq!(body["stream"], true);
                assert_eq!(body["model"], "test-model");
                if protocol == "responses" {
                    assert_eq!(body["input"][0]["role"], "user");
                    assert!(body["tools"].as_array().is_some_and(|tools| tools.len() >= 3));
                }
                if protocol == "anthropic" {
                    assert!(headers.to_ascii_lowercase().contains("anthropic-version: 2023-06-01"));
                }
                requests.push(body);

                let mut frames = Vec::new();
                if protocol == "responses" {
                    let mut response = if round < 3 {
                        let (id, name, arguments) = match round {
                            0 => ("call-read", "read_file", json!({"path":"fixture.txt","start_line":1,"end_line":3})),
                            1 => ("call-patch", "apply_patch", json!({
                                "purpose":"fixture edit",
                                "operations":[{"type":"replace","path":"fixture.txt","replacements":[{"old_text":"before","new_text":"after"}]}],
                                "allowed_paths":["fixture.txt"]
                            })),
                            _ => ("call-test", "run_command", json!({
                                "command":[bun_executable.as_str(),"test","tests/fixture.test.ts"],"timeout_ms":1000
                            })),
                        };
                        json!({"output":[
                            {"type":"reasoning","id":format!("reasoning-{round}"),"summary":[],"encrypted_content":"opaque-fixture-context"},
                            {"type":"function_call","id":format!("function-{round}"),"status":"completed","call_id":id,"name":name,"arguments":arguments.to_string()}
                        ]})
                    } else {
                        json!({"output":[{"type":"message","content":[{"type":"output_text","text":"Read, edited and verified."}]}]})
                    };
                    response["usage"] = json!({
                        "input_tokens":10 + round as u64,
                        "output_tokens":2 + round as u64
                    });
                    if round == 3 {
                        frames.push(json!({"type":"response.output_text.delta","delta":"Read, edited and verified."}).to_string());
                    }
                    frames.push(json!({"type":"response.completed","response":response}).to_string());
                } else if round < 3 {
                    let (id, name, arguments) = match round {
                        0 => ("call-read", "read_file", json!({"path":"fixture.txt","start_line":1,"end_line":3})),
                        1 => ("call-patch", "apply_patch", json!({
                            "purpose":"fixture edit",
                            "operations":[{"type":"replace","path":"fixture.txt","replacements":[{"old_text":"before","new_text":"after"}]}],
                            "allowed_paths":["fixture.txt"]
                        })),
                        _ => ("call-test", "run_command", json!({
                            "command":[bun_executable.as_str(),"test","tests/fixture.test.ts"],"timeout_ms":1000
                        })),
                    };
                    if protocol == "anthropic" {
                        frames.push(json!({"type":"message_start","message":{"usage":{"input_tokens":10 + round as u64}}}).to_string());
                        frames.push(json!({"type":"content_block_start","index":0,"content_block":{
                            "type":"thinking","thinking":"","signature":""
                        }}).to_string());
                        for thinking in ["Private ", "provider context."] {
                            frames.push(json!({"type":"content_block_delta","index":0,"delta":{
                                "type":"thinking_delta","thinking":thinking
                            }}).to_string());
                        }
                        frames.push(json!({"type":"content_block_delta","index":0,"delta":{
                            "type":"signature_delta","signature":"fixture-signature"
                        }}).to_string());
                        frames.push(json!({"type":"content_block_start","index":1,"content_block":{
                            "type":"tool_use","id":id,"name":name,"input":{}
                        }}).to_string());
                        frames.push(json!({"type":"content_block_delta","index":1,"delta":{
                            "type":"input_json_delta","partial_json":arguments.to_string()
                        }}).to_string());
                        frames.push(json!({"type":"message_delta","usage":{"output_tokens":2 + round as u64}}).to_string());
                        frames.push(json!({"type":"message_stop"}).to_string());
                    } else {
                        frames.push(json!({"choices":[{"delta":{"tool_calls":[{
                            "index":0,"id":id,"type":"function",
                            "function":{"name":name,"arguments":arguments.to_string()}
                        }]}}]}).to_string());
                        frames.push(json!({"choices":[],"usage":{"prompt_tokens":10 + round as u64,"completion_tokens":2 + round as u64}}).to_string());
                        frames.push("[DONE]".into());
                    }
                } else if protocol == "anthropic" {
                    frames.push(json!({"type":"message_start","message":{"usage":{"input_tokens":10 + round as u64}}}).to_string());
                    frames.push(json!({"type":"content_block_start","index":0,"content_block":{
                        "type":"text","text":""
                    }}).to_string());
                    frames.push(json!({"type":"content_block_delta","index":0,"delta":{
                        "type":"text_delta","text":"Read, edited and verified."
                    }}).to_string());
                    frames.push(json!({"type":"message_delta","usage":{"output_tokens":2 + round as u64}}).to_string());
                    frames.push(json!({"type":"message_stop"}).to_string());
                } else {
                    frames.push(json!({"choices":[{"delta":{"content":"Read, edited and verified."}}]}).to_string());
                    frames.push(json!({"choices":[],"usage":{"prompt_tokens":10 + round as u64,"completion_tokens":2 + round as u64}}).to_string());
                    frames.push("[DONE]".into());
                }
                if matches!(stop_reason, Some("duplicate-tools" | "invalid-tool-name" | "invalid-tool-args")) {
                    let args = json!({"command":["bun","test","tests/fixture.test.ts"],"timeout_ms":1000});
                    let calls = (0..2).map(|index| {
                        let id = if stop_reason == Some("duplicate-tools") { "duplicate".into() }
                            else { format!("call-{index}") };
                        let name = if index == 1 && stop_reason == Some("invalid-tool-name") {
                            "unavailable_tool"
                        } else { "run_command" };
                        let arguments = if index == 1 && stop_reason == Some("invalid-tool-args") {
                            json!([])
                        } else { args.clone() };
                        (id, name, arguments)
                    }).collect::<Vec<_>>();
                    frames = match protocol {
                        "responses" => vec![json!({"type":"response.completed","response":{"output":(0..2)
                            .map(|index| json!({"type":"function_call","id":format!("item-{index}"),
                                "call_id":calls[index].0,"name":calls[index].1,"arguments":calls[index].2.to_string()}))
                            .collect::<Vec<_>>()}}).to_string()],
                        "anthropic" => (0..2).map(|index| json!({"type":"content_block_start","index":index,
                            "content_block":{"type":"tool_use","id":calls[index].0,"name":calls[index].1,"input":calls[index].2}}).to_string())
                            .chain(std::iter::once(json!({"type":"message_stop"}).to_string())).collect(),
                        _ => vec![json!({"choices":[{"delta":{"tool_calls":(0..2)
                            .map(|index| json!({"index":index,"id":calls[index].0,"function":{
                                "name":calls[index].1,"arguments":calls[index].2.to_string()}})).collect::<Vec<_>>()}}]}).to_string(), "[DONE]".into()],
                    };
                }
                if matches!(stop_reason, Some("missing-wire-args" | "null-wire-args" | "object-wire-args"
                    | "missing-call-id" | "null-call-id" | "object-call-id" | "number-call-id")) {
                    let args = json!({"command":["bun","test","tests/fixture.test.ts"],"timeout_ms":1000});
                    let malformed = match stop_reason {
                        Some("object-wire-args") => json!({}),
                        _ => Value::Null,
                    };
                    let mut calls = (0..2).map(|index| json!({
                        "type":"function_call", "id":format!("item-{index}"),
                        "call_id":format!("call-{index}"), "name":if index == 0 { "run_command" } else { "git_status" },
                        "arguments":args.to_string(),
                    })).collect::<Vec<_>>();
                    if stop_reason == Some("missing-wire-args") {
                        calls[1].as_object_mut().unwrap().remove("arguments");
                    } else if stop_reason == Some("missing-call-id") {
                        calls[1].as_object_mut().unwrap().remove("call_id");
                    } else if matches!(stop_reason, Some("null-call-id" | "object-call-id" | "number-call-id")) {
                        calls[1]["call_id"] = match stop_reason {
                            Some("object-call-id") => json!({}),
                            Some("number-call-id") => json!(42),
                            _ => Value::Null,
                        };
                    } else { calls[1]["arguments"] = malformed; }
                    frames = vec![json!({"type":"response.completed","response":{"output":calls}}).to_string()];
                }
                if stop_reason == Some("duplicate-block-index") {
                    // A second start silently replaces the original tool block.
                    frames = vec![
                        json!({"type":"content_block_start","index":0,
                            "content_block":{"type":"tool_use","id":"original-call",
                                "name":"git_status","input":{}}}).to_string(),
                        json!({"type":"content_block_start","index":0,
                            "content_block":{"type":"tool_use","id":"replacement-call",
                                "name":"run_command","input":{"command":["bun","test","tests/fixture.test.ts"],"timeout_ms":1000}}}).to_string(),
                        json!({"type":"message_stop"}).to_string(),
                    ];
                }
                if stop_reason == Some("orphan-tool-input") {
                    // Arguments arriving before the tool block must never be
                    // attached retroactively to a later command at that index.
                    frames = vec![
                        json!({"type":"content_block_delta","index":0,
                            "delta":{"type":"input_json_delta","partial_json":json!({
                                "command":["bun","test","tests/fixture.test.ts"],"timeout_ms":1000
                            }).to_string()}}).to_string(),
                        json!({"type":"content_block_start","index":0,
                            "content_block":{"type":"tool_use","id":"late-call",
                                "name":"run_command","input":{}}}).to_string(),
                        json!({"type":"message_stop"}).to_string(),
                    ];
                }
                if stop_reason == Some("foreign-done") {
                    // A proxy terminates an Anthropic preview using OpenAI's sentinel.
                    frames.pop();
                    frames.push("[DONE]".into());
                } else if protocol != "responses" && stop_reason != Some("missing-finish") {
                    let reason = stop_reason.filter(|reason| !matches!(*reason, "duplicate-tools" | "invalid-tool-name" | "invalid-tool-args" | "duplicate-block-index" | "orphan-tool-input" | "cancel-after-tool" | "cancel-after-edit")).unwrap_or(if round < 3 {
                        if protocol == "anthropic" { "tool_use" } else { "tool_calls" }
                    } else if protocol == "anthropic" { "end_turn" } else { "stop" });
                    let terminal = if protocol == "anthropic" {
                        json!({"type":"message_delta","delta":{"stop_reason":reason}})
                    } else {
                        json!({"choices":[{"delta":{},"finish_reason":reason}]})
                    };
                    frames.insert(frames.len() - 1, terminal.to_string());
                }
                let payload = frames.into_iter().map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
                socket.write_all(format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                ).as_bytes()).unwrap();
                socket.write_all(payload.as_bytes()).unwrap();
                if stop_reason.is_some() && (stop_reason != Some("cancel-after-edit") || round == 1) {
                    break;
                }
            }
            requests
        });
        (format!("http://127.0.0.1:{port}/v1"), server)
    }

    #[test]
    fn stateless_profile_connection_roundtrips_all_provider_protocols_without_tools() {
        use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};
        for (id, protocol) in [
            ("probe-chat", "openai"),
            ("probe-responses", "responses"),
            ("probe-anthropic", "anthropic"),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                    if let Some(index) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                        break index + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                let length = headers.lines().find_map(|line|
                    line.to_ascii_lowercase().strip_prefix("content-length:")
                        .and_then(|value| value.trim().parse::<usize>().ok())
                ).unwrap();
                while bytes.len() - header_end < length {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                }
                let request: Value = serde_json::from_slice(&bytes[header_end..header_end+length]).unwrap();
                assert_eq!(request["model"], "test-model");
                assert_eq!(request["stream"], true);
                assert!(request.get("tools").is_none());
                assert!(request.to_string().contains("Reply with OK."));
                let frames = match protocol {
                    "responses" => vec![json!({"type":"response.completed","response":{
                        "output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}],
                        "usage":{"input_tokens":6,"output_tokens":1}
                    }}).to_string()],
                    "anthropic" => vec![
                        json!({"type":"message_start","message":{"usage":{"input_tokens":6}}}).to_string(),
                        json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}).to_string(),
                        json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}).to_string(),
                        json!({"type":"message_delta","usage":{"output_tokens":1}}).to_string(),
                        json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}).to_string(),
                        json!({"type":"message_stop"}).to_string()
                    ],
                    _ => vec![
                        json!({"choices":[{"delta":{"content":"OK"}}]}).to_string(),
                        json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
                        "[DONE]".to_string()
                    ]
                };
                let payload = frames.into_iter().map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
                socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", payload.len()).as_bytes()).unwrap();
                socket.write_all(payload.as_bytes()).unwrap();
            });
            let host = ScriptedAgentLoopHost::default();
            let config = json!({"defaultProvider":format!("api:{id}"),
                "apiProfiles":[{"id":id,"endpoint":format!("http://127.0.0.1:{port}/v1"),
                    "model":"test-model","apiProtocol":protocol}]});
            let (_sender, mut receiver) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Reply with OK."})],
                None, None, format!("profile-check-{id}"), Some(format!("api:{id}")),
                Some("test-model".into()), false, &mut receiver
            )).expect("stateless native API probe");
            assert_eq!(result["output"], "OK");
            assert_eq!(result["toolActivityCount"], 0);
            assert!(host.tool_calls.lock().unwrap().is_empty());
            server.join().unwrap();
        }
    }

    #[test]
    fn native_provider_loop_executes_real_adapter_for_all_api_protocols() {
        for (profile_id, protocol) in [("openai-real-adapter", "openai"), ("anthropic-real-adapter", "anthropic"), ("responses-real-adapter", "responses")] {
            let fixture = native_provider_tool_fixture();
            let (endpoint, server) = spawn_scripted_agent_provider(protocol, fixture.bun.to_str().unwrap(), None);
            let host = NativeProviderToolHost::new(&fixture);
            let config = json!({"defaultProvider":format!("api:{profile_id}"),"apiProfiles":[{"id":profile_id,"endpoint":endpoint,"model":"test-model","apiProtocol":protocol}]});
            let (_cancel_sender, mut cancel_receiver) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(&host, config, vec![json!({"role":"user","content":"Read fixture.txt, edit it, run its test, and report the result."})], Some(fixture.repo_id.clone()), Some(fixture.checkout_id.clone()), format!("conv-{profile_id}"), Some(format!("api:{profile_id}")), None, true, &mut cancel_receiver)).expect("real non-MCP provider loop");
            assert_eq!(result["output"], "Read, edited and verified.");
            assert_eq!(result["toolActivityCount"], 3);
            assert_eq!(result["usage"], json!({
                "inputTokens":46,"outputTokens":14,"totalTokens":60,
                "reportedRounds":4,"totalRounds":4
            }));
            assert_eq!(std::fs::read_to_string(fixture.repo_root.join("fixture.txt")).unwrap(), "after\n");
            // Single-file text edits use sessionless CAS, so they intentionally
            // do not create the legacy repository-relative edit-session directory.
            // The Repository Registry must still resolve from this caller's Controller Home.
            let repository_registry = fixture.controller_home.join("repositories.json");
            let registry: Value = serde_json::from_str(
                &std::fs::read_to_string(&repository_registry)
                    .expect("caller Controller Home repository registry"),
            ).expect("valid caller Controller Home Repository Registry");
            let canonical_repo_root = fixture.repo_root.canonicalize()
                .expect("canonical fixture repository");
            let registered_repository = registry["repositories"].as_array()
                .and_then(|repositories| repositories.iter().find(|record|
                    record["repoId"].as_str() == Some(fixture.repo_id.as_str())
                ))
                .expect("registered repository in caller Controller Home");
            assert_eq!(
                registered_repository["canonicalRoot"].as_str(),
                canonical_repo_root.to_str(),
                "native provider tools must resolve the exact repository through the caller's Controller Home Registry",
            );
            let calls = host.tool_calls.lock().unwrap();
            assert_eq!(calls.iter().take(3).map(|call| call["tool"].as_str().unwrap()).collect::<Vec<_>>(), vec!["read_file", "apply_patch", "run_command"]);
            assert!(calls.iter().take(3).all(|call| call["repoId"] == fixture.repo_id && call["checkoutId"] == fixture.checkout_id && call["allowEffects"] == true));
            let events = host.events.lock().unwrap();
            let sequences = events.iter().map(|event| event.pointer("/payload/sequence").and_then(Value::as_u64).unwrap()).collect::<Vec<_>>();
            assert!(sequences.windows(2).all(|pair| pair[0] < pair[1]));
            for call_id in ["call-read", "call-patch", "call-test"] { let phases = events.iter().filter(|event| event["channel"] == "tool" && event["payload"]["toolCallId"] == call_id).map(|event| event["payload"]["phase"].as_str().unwrap()).collect::<Vec<_>>(); assert_eq!(phases.first(), Some(&"started")); assert!(phases.contains(&"output")); assert_eq!(phases.last(), Some(&"completed")); }
            let requests = server.join().expect("mock provider joined");
            assert_eq!(requests.len(), 4);
            assert!(requests[1].to_string().contains("before"));
            assert!(requests[2].to_string().contains("applied"));
            assert!(requests[3].to_string().contains("1 pass"));
            if protocol == "responses" {
                for (round, request) in requests[1..].iter().enumerate() {
                    let input = request["input"].as_array().unwrap();
                    let index = input.iter().position(|item| item["id"] == format!("reasoning-{round}"))
                        .expect("tool continuation must retain its original reasoning item");
                    assert_eq!(input[index], json!({
                        "type":"reasoning", "id":format!("reasoning-{round}"),
                        "summary":[], "encrypted_content":"opaque-fixture-context"
                    }));
                    assert_eq!(input[index + 1]["id"], format!("function-{round}"));
                    assert_eq!(input[index + 1]["status"], "completed");
                    assert_eq!(input[index + 2]["type"], "function_call_output");
                    assert_eq!(input[index + 1]["call_id"], input[index + 2]["call_id"]);
                    assert_eq!(request["include"], json!(["reasoning.encrypted_content"]));
                }
                assert!(!events.iter().any(|event| event["payload"].to_string().contains("opaque-fixture-context")));
            }
            if protocol == "anthropic" {
                for request in &requests[1..] {
                    let assistant = request["messages"].as_array().unwrap().iter().rev()
                        .find(|message| message["role"] == "assistant").unwrap();
                    assert_eq!(assistant["content"][0], json!({
                        "type":"thinking", "thinking":"Private provider context.",
                        "signature":"fixture-signature"
                    }), "tool continuation must preserve the signed provider block");
                    assert_eq!(assistant["content"][1]["type"], "tool_use");
                }
                assert!(!events.iter().any(|event| event["channel"] == "model"
                    && event["payload"].to_string().contains("Private provider context.")),
                    "internal thinking must never become visible model progress");
                assert!(!result["output"].as_str().unwrap().contains("Private provider context."));
            }
        }
    }

    #[test]
    fn same_native_agent_loop_runs_read_edit_and_test_for_openai_and_anthropic() {
        for (profile_id, protocol) in [("openai-test", "openai"), ("anthropic-test", "anthropic")] {
            let (endpoint, server) = spawn_scripted_agent_provider(protocol, "bun", None);
            let host = ScriptedAgentLoopHost::default();
            let config = json!({
                "defaultProvider":format!("api:{profile_id}"),
                "apiProfiles":[{"id":profile_id,"endpoint":endpoint,"model":"test-model","apiProtocol":protocol}]
            });
            let (_cancel_sender, mut cancel_receiver) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Read fixture.txt, edit it, run its test, and report the result."})],
                Some("repo_test".into()), Some("checkout_test".into()), format!("conv-{profile_id}"),
                Some(format!("api:{profile_id}")), None, true, &mut cancel_receiver,
            )).expect("native provider-neutral Agent loop");
            assert_eq!(result["output"], "Read, edited and verified.");
            assert_eq!(result["toolActivityCount"], 3);
            assert_eq!(result["providerTiming"]["totalRounds"], 4);
            assert!(result["providerTiming"]["totalDurationMs"].as_f64().is_some_and(|value| value > 0.0));
            assert!(result["providerTiming"]["finalRoundTimeToFirstTokenMs"].as_f64()
                .is_some_and(|value| value >= 0.0));
            let calls = host.tool_calls.lock().unwrap();
            assert_eq!(calls.iter().map(|call| call["tool"].as_str().unwrap()).collect::<Vec<_>>(),
                vec!["read_file", "apply_patch", "run_command"]);
            assert!(calls.iter().all(|call| call["repoId"] == "repo_test"
                && call["checkoutId"] == "checkout_test" && call["allowEffects"] == true));
            let events = host.events.lock().unwrap();
            let sequences = events.iter().map(|event| event.pointer("/payload/sequence").and_then(Value::as_u64).unwrap()).collect::<Vec<_>>();
            assert!(sequences.windows(2).all(|pair| pair[0] < pair[1]), "native progress sequence must be monotonic");
            assert!(events.iter().any(|event| event["channel"] == "model" && event["payload"]["kind"] == "text_delta"));
            assert_eq!(events.iter().filter(|event|
                event["channel"] == "model" && event["payload"]["kind"] == "round_timing"
            ).count(), 4);
            assert_eq!(events.iter().filter(|event| event["channel"] == "tool" && event["payload"]["phase"] == "completed").count(), 3);
            let read_completed = events.iter().find(|event| event["channel"] == "tool"
                && event["payload"]["toolCallId"] == "call-read"
                && event["payload"]["phase"] == "completed").expect("read terminal event");
            assert_eq!(read_completed["payload"]["serverDurationMs"], 12.5);
            assert_eq!(read_completed["payload"]["canonicalDurationMs"], 8.0);
            let read_receipt = result["toolEvents"].as_array().unwrap().iter()
                .find(|event| event["toolCallId"] == "call-read").expect("read tool receipt");
            assert_eq!(read_receipt["serverDurationMs"], 12.5);
            assert_eq!(read_receipt["canonicalDurationMs"], 8.0);
            for call_id in ["call-read", "call-patch", "call-test"] {
                let phases = events.iter()
                    .filter(|event| event["channel"] == "tool" && event["payload"]["toolCallId"] == call_id)
                    .map(|event| event["payload"]["phase"].as_str().unwrap())
                    .collect::<Vec<_>>();
                assert_eq!(phases, vec!["started", "output", "completed"],
                    "one stable tool-call identity must reconcile its complete visible lifecycle");
            }
            let command_output = events.iter().find(|event| event["channel"] == "tool"
                && event["payload"]["toolCallId"] == "call-test"
                && event["payload"]["phase"] == "output").unwrap();
            let output = command_output["payload"]["output"].as_str().unwrap();
            assert!(output.chars().count() <= 2_000);
            let display: Value = serde_json::from_str(output).expect("live Process output JSON");
            assert_eq!(display["result"]["status"], "succeeded");
            assert_eq!(display["result"]["exitCode"], 0);
            assert_eq!(display["result"]["outputTruncated"], true);
            assert!(display["result"]["stderrTail"].as_str().unwrap().contains("diagnostic output"));
            let requests = server.join().expect("provider server joined");
            assert_eq!(requests.len(), 4);
            assert!(requests.iter().all(|body| body["tools"].as_array().is_some_and(|tools| tools.len() >= 3)));
            assert!(requests[1].to_string().contains("before"), "read receipt must return to the same model loop");
            assert!(requests[2].to_string().contains("applied"), "edit receipt must return to the same model loop");
            assert!(requests[3].to_string().contains("tests passed"), "test receipt must return to the same model loop");
        }
    }

    #[test]
    fn cancelled_native_tool_turn_emits_terminal_before_stop() {
        for protocol in ["openai", "anthropic", "responses"] {
            let (endpoint, server) = spawn_scripted_agent_provider(
                protocol, "bun", Some("cancel-after-tool")
            );
            let host = ScriptedAgentLoopHost::default();
            let (sender, mut receiver) = tokio::sync::watch::channel(false);
            *host.cancel_on_tool_start.lock().unwrap() = Some(("read_file".into(), sender));
            let config = json!({"apiProfiles":[{
                "id":"cancel-test", "endpoint":endpoint,
                "model":"test-model", "apiProtocol":protocol
            }]});
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
                Some("repo_test".into()), Some("checkout_test".into()),
                format!("conv-cancel-{protocol}"), Some("api:cancel-test".into()),
                None, true, &mut receiver,
            ));
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TURN_CANCELLED",
                "{protocol} must cancel the turn without cancelling a completed read");
            assert_eq!(server.join().unwrap().len(), 1, "{protocol}: no extra model round");
            assert_eq!(host.tool_calls.lock().unwrap().len(), 1);
            let events = host.events.lock().unwrap();
            let lifecycle = events.iter().filter(|event|
                event["channel"] == "tool" && event["payload"]["toolCallId"] == "call-read"
            ).collect::<Vec<_>>();
            assert_eq!(lifecycle.iter().map(|event|
                event["payload"]["phase"].as_str().unwrap()
            ).collect::<Vec<_>>(), vec!["started", "output", "completed"],
                "{protocol}: cancellation cannot orphan the tool's terminal event");
            let sequences = events.iter().filter_map(|event|
                event.pointer("/payload/sequence").and_then(Value::as_u64)
            ).collect::<Vec<_>>();
            assert!(sequences.windows(2).all(|items| items[0] < items[1]));
        }
    }

    #[test]
    fn cancellation_after_file_edit_reports_completed_effect_before_stopping() {
        for protocol in ["openai", "anthropic", "responses"] {
            let (endpoint, server) = spawn_scripted_agent_provider(
                protocol, "bun", Some("cancel-after-edit")
            );
            let host = ScriptedAgentLoopHost::default();
            let (sender, mut receiver) = tokio::sync::watch::channel(false);
            *host.cancel_on_tool_start.lock().unwrap() = Some(("apply_patch".into(), sender));
            let config = json!({"apiProfiles":[{
                "id":"cancel-edit", "endpoint":endpoint, "model":"test-model",
                "apiProtocol":protocol
            }]});
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Edit fixture.txt"})],
                Some("repo_test".into()), Some("checkout_test".into()),
                format!("conv-cancel-edit-{protocol}"), Some("api:cancel-edit".into()),
                None, true, &mut receiver,
            ));
            let error = result.unwrap_err();
            assert!(error.starts_with("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:forge-desktop-api-"),
                "{protocol}: a completed edit must keep its effect identity: {error}");
            assert_eq!(server.join().unwrap().len(), 2, "{protocol}: no post-cancel model request");
            assert_eq!(host.tool_calls.lock().unwrap().len(), 2);
            let events = host.events.lock().unwrap();
            let edit_events = events.iter().filter(|event|
                event["channel"] == "tool" && event["payload"]["toolCallId"] == "call-patch"
            ).collect::<Vec<_>>();
            assert_eq!(edit_events.iter().map(|event|
                event["payload"]["phase"].as_str().unwrap()
            ).collect::<Vec<_>>(), vec!["started", "output", "completed"],
                "{protocol}: completed edit must not remain visibly running");
            let request_id = edit_events.last().unwrap()["payload"]["requestId"].as_str().unwrap();
            assert!(error.ends_with(request_id), "{protocol}: cancellation retains the same effect ID");
        }
    }

    #[test]
    fn duplicate_tool_call_ids_never_dispatch_commands() {
        for protocol in ["openai", "anthropic", "responses"] {
            let (endpoint, server) = spawn_scripted_agent_provider(protocol, "bun", Some("duplicate-tools"));
            let host = ScriptedAgentLoopHost::default();
            let config = json!({"apiProfiles":[{
                "id":"duplicate-test","endpoint":endpoint,"model":"test-model","apiProtocol":protocol
            }]});
            let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
                Some("repo_test".into()), Some("checkout_test".into()), "conv-duplicate".into(),
                Some("api:duplicate-test".into()), None, true, &mut cancellation,
            ));
            let requests = server.join().unwrap();
            assert!(host.tool_calls.lock().unwrap().is_empty(),
                "{protocol}: ambiguous call identity must be rejected before either command dispatch");
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID");
            assert_eq!(requests.len(), 1, "no automatic retry");
        }
    }

    #[test]
    fn invalid_tool_batch_never_dispatches_commands() {
        for protocol in ["openai", "anthropic", "responses"] {
            for fault in ["invalid-tool-name", "invalid-tool-args"] {
                let (endpoint, server) = spawn_scripted_agent_provider(protocol, "bun", Some(fault));
                let host = ScriptedAgentLoopHost::default();
                let config = json!({"apiProfiles":[{
                    "id":"invalid-batch-test","endpoint":endpoint,"model":"test-model","apiProtocol":protocol
                }]});
                let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
                let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                    &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
                    Some("repo_test".into()), Some("checkout_test".into()), "conv-invalid-batch".into(),
                    Some("api:invalid-batch-test".into()), None, true, &mut cancellation,
                ));
                let requests = server.join().unwrap();
                assert!(host.tool_calls.lock().unwrap().is_empty(),
                    "{protocol}: invalid batch must be rejected before the first command dispatch");
                assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_NOT_AUTHORIZED");
                assert_eq!(requests.len(), 1, "no automatic retry");
            }
        }
    }

    #[test]
    fn malformed_wire_arguments_never_dispatch_commands() {
        for fault in ["missing-wire-args", "null-wire-args", "object-wire-args"] {
            let (endpoint, server) = spawn_scripted_agent_provider("responses", "bun", Some(fault));
            let host = ScriptedAgentLoopHost::default();
            let config = json!({"apiProfiles":[{
                "id":"wire-test","endpoint":endpoint,"model":"test-model","apiProtocol":"responses"
            }]});
            let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
                Some("repo_test".into()), Some("checkout_test".into()), "conv-wire".into(),
                Some("api:wire-test".into()), None, true, &mut cancellation,
            ));
            let requests = server.join().unwrap();
            assert!(host.tool_calls.lock().unwrap().is_empty(),
                "{fault}: malformed wire arguments must reject the batch before any dispatch");
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID");
            assert_eq!(requests.len(), 1, "no automatic retry");
        }
    }

    #[test]
    fn anthropic_duplicate_block_index_never_dispatches_commands() {
        let (endpoint, server) = spawn_scripted_agent_provider("anthropic", "bun", Some("duplicate-block-index"));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"block-index-test","endpoint":endpoint,"model":"test-model","apiProtocol":"anthropic"
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-block-index".into(),
            Some("api:block-index-test".into()), None, true, &mut cancellation,
        ));
        let requests = server.join().unwrap();
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "a reused content-block index must not overwrite identity and authorize a command");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_EVENT_INVALID");
        assert_eq!(requests.len(), 1, "no automatic retry");
    }

    #[test]
    fn anthropic_orphan_tool_input_never_dispatches_commands() {
        let (endpoint, server) = spawn_scripted_agent_provider("anthropic", "bun", Some("orphan-tool-input"));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"orphan-input-test","endpoint":endpoint,"model":"test-model","apiProtocol":"anthropic"
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-orphan-input".into(),
            Some("api:orphan-input-test".into()), None, true, &mut cancellation,
        ));
        let requests = server.join().unwrap();
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "orphan arguments must not bind retroactively and authorize a command");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_EVENT_INVALID");
        assert_eq!(requests.len(), 1, "no automatic retry");
    }

    #[test]
    fn anthropic_input_deltas_require_an_existing_tool_block() {
        for block in [None, Some(json!({"type":"text","text":""})),
            Some(json!({"type":"thinking","thinking":"","signature":""}))] {
            let host = RecordingStreamHost::default();
            let mut round = StreamedModelRound::default();
            if let Some(block) = block {
                round.consume("anthropic", &json!({"type":"content_block_start","index":0,
                    "content_block":block}).to_string(), &host, "conv-input").unwrap();
            }
            let result = round.consume("anthropic", &json!({"type":"content_block_delta","index":0,
                "delta":{"type":"input_json_delta","partial_json":"{}"}}).to_string(), &host, "conv-input");
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_EVENT_INVALID");
            assert!(round.anthropic_json.is_empty(), "invalid input must not enter round context");
        }
    }

    #[test]
    fn responses_item_id_cannot_authorize_a_tool_call() {
        for fault in ["missing-call-id", "null-call-id", "object-call-id", "number-call-id"] {
            let (endpoint, server) = spawn_scripted_agent_provider("responses", "bun", Some(fault));
            let host = ScriptedAgentLoopHost::default();
            let config = json!({"apiProfiles":[{
                "id":"call-id-test","endpoint":endpoint,"model":"test-model","apiProtocol":"responses"
            }]});
            let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
                Some("repo_test".into()), Some("checkout_test".into()), "conv-call-id".into(),
                Some("api:call-id-test".into()), None, true, &mut cancellation,
            ));
            let requests = server.join().unwrap();
            assert!(host.tool_calls.lock().unwrap().is_empty(),
                "{fault}: an item ID cannot substitute for call identity or admit earlier commands");
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID");
            assert_eq!(requests.len(), 1, "no automatic retry");
        }
    }

    #[test]
    fn responses_tool_identity_requires_explicit_call_id() {
        for call_id in [None, Some(Value::Null), Some(json!({})), Some(json!(42)),
            Some(json!("")), Some(json!("  ")), Some(json!("call-1"))] {
            let mut item = json!({"type":"function_call","id":"item-1",
                "name":"git_status","arguments":"{}"});
            if let Some(value) = &call_id { item["call_id"] = value.clone(); }
            let result = provider_tool_calls("responses", &json!({"output":[item]}));
            if call_id == Some(json!("call-1")) {
                assert_eq!(result.unwrap(), vec![("call-1".into(), "git_status".into(), json!({}))]);
            } else {
                assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID", "{call_id:?}");
            }
        }
    }

    #[test]
    fn tool_arguments_require_explicit_json_strings() {
        for protocol in ["openai", "responses"] {
            for arguments in [None, Some(Value::Null), Some(json!({})), Some(json!([])), Some(json!(42)), Some(json!(true)), Some(json!("{}"))] {
                let mut call = json!({"id":"call-1","type":"function","function":{"name":"git_status"}});
                let mut item = json!({"id":"item-1","type":"function_call","call_id":"call-1","name":"git_status"});
                if let Some(value) = &arguments {
                    call["function"]["arguments"] = value.clone();
                    item["arguments"] = value.clone();
                }
                let output = if protocol == "responses" { json!({"output":[item]}) }
                    else { json!({"choices":[{"message":{"tool_calls":[call]}}]}) };
                let result = provider_tool_calls(protocol, &output);
                if arguments == Some(json!("{}")) {
                    assert_eq!(result.unwrap(), vec![("call-1".into(), "git_status".into(), json!({}))]);
                } else {
                    assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID",
                        "{protocol}: {arguments:?}");
                }
            }
        }
    }

    #[test]
    fn truncated_provider_round_never_dispatches_tools() {
        for (protocol, reason) in [
            ("openai", "length"), ("openai", "content_filter"),
            ("anthropic", "max_tokens"), ("anthropic", "model_context_window_exceeded"),
        ] {
            let (endpoint, server) = spawn_scripted_agent_provider(protocol, "bun", Some(reason));
            let host = ScriptedAgentLoopHost::default();
            let config = json!({"apiProfiles":[{
                "id":"truncated-test","endpoint":endpoint,"model":"test-model","apiProtocol":protocol
            }]});
            let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
                Some("repo_test".into()), Some("checkout_test".into()), "conv-truncated".into(),
                Some("api:truncated-test".into()), None, true, &mut cancellation,
            ));
            assert!(host.tool_calls.lock().unwrap().is_empty(),
                "{protocol}/{reason}: truncated tool requests must never execute");
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
            assert_eq!(server.join().unwrap().len(), 1, "no automatic retry");
        }
    }

    #[test]
    fn anthropic_unfinished_round_never_dispatches_tools() {
        for reason in ["missing-finish", "pause_turn", "refusal", "unknown"] {
            let (endpoint, server) = spawn_scripted_agent_provider("anthropic", "bun", Some(reason));
            let host = ScriptedAgentLoopHost::default();
            let config = json!({"apiProfiles":[{
                "id":"unfinished-test","endpoint":endpoint,"model":"test-model","apiProtocol":"anthropic"
            }]});
            let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
                Some("repo_test".into()), Some("checkout_test".into()), "conv-unfinished".into(),
                Some("api:unfinished-test".into()), None, true, &mut cancellation,
            ));
            let requests = server.join().unwrap();
            assert!(host.tool_calls.lock().unwrap().is_empty(),
                "Anthropic {reason} must not authorize tool previews");
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
            assert_eq!(requests.len(), 1, "no automatic retry");
        }
    }

    #[test]
    fn anthropic_text_requires_supported_model_stop_evidence() {
        for reason in [Value::Null, json!("pause_turn"), json!("refusal"), json!("unknown"),
            json!("end_turn"), json!("stop_sequence")] {
            let host = RecordingStreamHost::default();
            let mut round = StreamedModelRound::default();
            round.consume("anthropic", &json!({"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":"Preview"}}).to_string(), &host, "conv-stop").unwrap();
            let result = round.consume("anthropic", &json!({"type":"message_delta",
                "delta":{"stop_reason":reason}}).to_string(), &host, "conv-stop")
                .and_then(|()| round.consume("anthropic", &json!({"type":"message_stop"}).to_string(), &host, "conv-stop"))
                .and_then(|()| round.finish("anthropic"));
            if matches!(reason.as_str(), Some("end_turn" | "stop_sequence")) {
                assert_eq!(result.unwrap()["content"][0]["text"], "Preview");
            } else {
                assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
            }
            assert!(host.events.lock().unwrap().iter().any(|event| event["delta"] == "Preview"));
        }
    }

    #[test]
    fn openai_missing_finish_reason_never_dispatches_tools() {
        let (endpoint, server) = spawn_scripted_agent_provider("openai", "bun", Some("missing-finish"));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"missing-finish-test","endpoint":endpoint,"model":"test-model","apiProtocol":"openai"
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-missing-finish".into(),
            Some("api:missing-finish-test".into()), None, true, &mut cancellation,
        ));
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "a transport sentinel must not authorize tools without model finish evidence");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert_eq!(server.join().unwrap().len(), 1, "no automatic retry");
    }

    #[test]
    fn openai_transport_end_does_not_complete_unfinished_text() {
        for reason in [Value::Null, json!("unknown"), json!("function_call")] {
            let host = RecordingStreamHost::default();
            let mut round = StreamedModelRound::default();
            round.consume("openai", &json!({"choices":[{"delta":{"content":"Preview"}}]})
                .to_string(), &host, "conv-unfinished").unwrap();
            let result = round.consume("openai", &json!({"choices":[{"delta":{},"finish_reason":reason}]})
                .to_string(), &host, "conv-unfinished")
                .and_then(|()| round.consume("openai", "[DONE]", &host, "conv-unfinished"));
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
            assert_eq!(round.finish("openai").unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
            assert!(host.events.lock().unwrap().iter().any(|event| event["delta"] == "Preview"));
        }
    }

    #[test]
    fn anthropic_foreign_terminator_never_dispatches_tools() {
        let (endpoint, server) = spawn_scripted_agent_provider("anthropic", "bun", Some("foreign-done"));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"foreign-done-test","endpoint":endpoint,"model":"test-model","apiProtocol":"anthropic"
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-foreign-done".into(),
            Some("api:foreign-done-test".into()), None, true, &mut cancellation,
        ));
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "OpenAI's sentinel must not authorize an unfinished Anthropic tool preview");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert_eq!(server.join().unwrap().len(), 1, "no automatic retry");
    }

    #[test]
    fn anthropic_foreign_terminator_does_not_complete_text_preview() {
        let host = RecordingStreamHost::default();
        let mut round = StreamedModelRound::default();
        round.consume("anthropic", &json!({
            "type":"content_block_delta","index":0,
            "delta":{"type":"text_delta","text":"Partial answer"}
        }).to_string(), &host, "conv-foreign-text").unwrap();
        assert_eq!(round.consume("anthropic", "[DONE]", &host, "conv-foreign-text").unwrap_err(),
            "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert_eq!(round.finish("anthropic").unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert!(host.events.lock().unwrap().iter().any(|event| event["delta"] == "Partial answer"));
    }

    #[test]
    fn truncated_provider_text_is_not_a_completed_answer() {
        for (protocol, reason) in [("openai", "length"), ("anthropic", "max_tokens")] {
            let host = RecordingStreamHost::default();
            let mut round = StreamedModelRound::default();
            let frames = if protocol == "openai" {
                vec![json!({"choices":[{"delta":{"content":"Partial answer"}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":reason}]}).to_string(),
                    "[DONE]".to_string()]
            } else {
                vec![json!({"type":"content_block_delta","index":0,
                    "delta":{"type":"text_delta","text":"Partial answer"}}).to_string(),
                    json!({"type":"message_delta","delta":{"stop_reason":reason}}).to_string(),
                    json!({"type":"message_stop"}).to_string()]
            };
            let result = frames.iter().try_for_each(|frame| round.consume(protocol, frame, &host, "conv-text"))
                .and_then(|()| round.finish(protocol));
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
            assert!(host.events.lock().unwrap().iter().any(|event| event["delta"] == "Partial answer"),
                "text previews remain visible without becoming completion receipts");
        }
    }

    #[test]
    fn completed_stream_round_ignores_trailing_frames() {
        for protocol in ["openai", "anthropic", "responses"] {
            let host = RecordingStreamHost::default();
            let mut round = StreamedModelRound::default();
            let initial = match protocol {
                "openai" => vec![
                    json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"original",
                        "function":{"name":"git_status","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}).to_string(),
                    "[DONE]".into(),
                ],
                "anthropic" => vec![
                    json!({"type":"content_block_start","index":0,"content_block":{
                        "type":"tool_use","id":"original","name":"git_status","input":{}}}).to_string(),
                    json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}).to_string(),
                    json!({"type":"message_stop"}).to_string(),
                ],
                _ => vec![json!({"type":"response.completed","response":{"output":[{
                    "type":"function_call","call_id":"original","name":"git_status","arguments":"{}"
                }]}}).to_string()],
            };
            for frame in initial { round.consume(protocol, &frame, &host, "conv-terminal").unwrap(); }
            let late_tool = match protocol {
                "openai" => json!({"choices":[{"delta":{"tool_calls":[{"index":1,"id":"late",
                    "function":{"name":"run_command","arguments":"{}"}}]}}]}),
                "anthropic" => json!({"type":"content_block_start","index":1,"content_block":{
                    "type":"tool_use","id":"late","name":"run_command","input":{}}}),
                _ => json!({"type":"response.completed","response":{"output":[{
                    "type":"function_call","call_id":"late","name":"run_command","arguments":"{}"
                }]}}),
            };
            round.consume(protocol, &late_tool.to_string(), &host, "conv-terminal").unwrap();
            let late_text = match protocol {
                "openai" => json!({"choices":[{"delta":{"content":"late text"}}]}),
                "anthropic" => json!({"type":"content_block_delta","index":2,
                    "delta":{"type":"text_delta","text":"late text"}}),
                _ => json!({"type":"response.output_text.delta","delta":"late text"}),
            }.to_string();
            for frame in ["not-json", r#"{"error":{"message":"late error"}}"#, &late_text] {
                round.consume(protocol, frame, &host, "conv-terminal").unwrap();
            }
            let output = round.finish(protocol).unwrap();
            let calls = provider_tool_calls(protocol, &output).unwrap();
            assert_eq!(calls.len(), 1, "{protocol}: terminal output is immutable");
            assert_eq!(calls[0].0, "original", "{protocol}: late frames cannot replace tools");
            assert!(host.events.lock().unwrap().is_empty(), "no progress after terminal");
        }
    }

    #[test]
    fn streamed_openai_reassembles_answer_and_tool_arguments_without_leaking_private_reasoning() {
        let host = RecordingStreamHost::default();
        let mut round = StreamedModelRound::default();
        let frames = vec![
            json!({"choices":[{"delta":{"reasoning_content":"Checking facts"}}]}).to_string(),
            json!({"choices":[{"delta":{"content":"I will ","tool_calls":[{
                "index":0,"id":"call-1","function":{"name":"read_","arguments":r#"{"path":"#}
            }]}}]}).to_string(),
            json!({"choices":[{"delta":{"content":"inspect.","tool_calls":[{
                "index":0,"function":{"name":"file","arguments":r#""AGENTS.md"}"#}
            }]}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            json!({"choices":[],"usage":{"total_tokens":10}}).to_string(),
            "[DONE]".to_string(),
        ];
        for data in frames {
            round.consume("openai",&data,&host,"conv-1").expect("stream frame");
        }
        let output = round.finish("openai").expect("finished model round");
        assert_eq!(output["choices"][0]["message"]["content"],"I will inspect.");
        let calls = provider_tool_calls("openai",&output).expect("complete tool invocation");
        assert_eq!(calls.len(),1);
        assert_eq!(calls[0].1,"read_file");
        assert_eq!(calls[0].2["path"],"AGENTS.md");
        let events = host.events.lock().unwrap();
        assert!(!events.iter().any(|event| event["kind"] == "reasoning_summary_delta"),
            "private Chat Completions reasoning must not be emitted as a summary");
        assert!(events.iter().any(|event| event["kind"] == "text_delta"));
    }

    #[test]
    fn streamed_http_delivers_first_delta_before_round_finishes_for_all_protocols() {
        use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};

        for protocol in ["openai", "anthropic", "responses"] {
            let listener = TcpListener::bind("127.0.0.1:0").expect("mock SSE endpoint");
            let port = listener.local_addr().unwrap().port();
            let protocol = protocol.to_string();
            let server_protocol = protocol.clone();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                        break pos + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                let length = headers.lines().find_map(|line| {
                    line.to_ascii_lowercase().strip_prefix("content-length:")
                        .and_then(|number| number.trim().parse::<usize>().ok())
                }).expect("request Content-Length");
                while bytes.len() - header_end < length {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                }
                let request: Value = serde_json::from_slice(&bytes[header_end..header_end+length]).unwrap();
                assert_eq!(request["stream"],true, "{server_protocol}: request must stream");

                let (first_frames, rest_frames) = match server_protocol.as_str() {
                    "openai" => (
                        vec![json!({"choices":[{"delta":{"content":"first "}}]}).to_string()],
                        vec![
                            json!({"choices":[{"delta":{"content":"second"},"finish_reason":"stop"}]}).to_string(),
                            "[DONE]".to_string(),
                        ],
                    ),
                    "anthropic" => (
                        vec![
                            json!({"type":"message_start","message":{"usage":{"input_tokens":1}}}).to_string(),
                            json!({"type":"content_block_start","index":0,
                                "content_block":{"type":"text","text":""}}).to_string(),
                            json!({"type":"content_block_delta","index":0,
                                "delta":{"type":"text_delta","text":"first "}}).to_string(),
                        ],
                        vec![
                            json!({"type":"content_block_delta","index":0,
                                "delta":{"type":"text_delta","text":"second"}}).to_string(),
                            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}).to_string(),
                            json!({"type":"message_stop"}).to_string(),
                        ],
                    ),
                    "responses" => (
                        vec![json!({"type":"response.output_text.delta","delta":"first "}).to_string()],
                        vec![
                            json!({"type":"response.output_text.delta","delta":"second"}).to_string(),
                            json!({"type":"response.completed","response":{"output":[{
                                "type":"message","content":[{"type":"output_text","text":"first second"}]
                            }]}}).to_string(),
                        ],
                    ),
                    _ => unreachable!("known provider protocol"),
                };
                let first = first_frames.into_iter()
                    .map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
                let rest = rest_frames.into_iter()
                    .map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    first.len() + rest.len()
                );
                socket.write_all(response.as_bytes()).unwrap();
                socket.write_all(first.as_bytes()).unwrap();
                socket.flush().unwrap();
                thread::sleep(Duration::from_millis(180));
                socket.write_all(rest.as_bytes()).unwrap();
                socket.flush().unwrap();
            });

            let host = RecordingStreamHost::default();
            let output = tauri::async_runtime::block_on(async {
                let client = reqwest::Client::new();
                let endpoint = format!("http://127.0.0.1:{port}/v1");
                let body = if protocol == "responses" {
                    json!({"stream":true,"model":"mock","input":[]})
                } else if protocol == "anthropic" {
                    json!({"stream":true,"model":"mock","max_tokens":16,"messages":[]})
                } else {
                    json!({"stream":true,"model":"mock","messages":[]})
                };
                let round = request_local_api_round_stream(
                    &host,"conv-http",&client,&endpoint,&protocol,None,&body
                );
                tokio::pin!(round);
                let first_delta = async {
                    tokio::time::timeout(Duration::from_millis(120), async {
                        loop {
                            if host.events.lock().unwrap().iter().any(|item|
                                item["kind"] == "text_delta" && item["delta"] == "first "
                            ) {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(5)).await;
                        }
                    }).await.expect("first SSE delta must reach UI while the response remains open");
                };
                tokio::select! {
                    _ = first_delta => {},
                    result = &mut round => panic!("{protocol}: round finished before its first text delta: {result:?}"),
                }
                round.await.expect("SSE round completed")
            });
            let answer = match protocol.as_str() {
                "openai" => output.pointer("/choices/0/message/content").and_then(Value::as_str),
                "anthropic" => output.pointer("/content/0/text").and_then(Value::as_str),
                "responses" => output.pointer("/output/0/content/0/text").and_then(Value::as_str),
                _ => unreachable!("known provider protocol"),
            }.expect("final provider text");
            assert_eq!(answer, "first second", "{protocol}: complete answer must preserve both deltas");
            let timing = &output["_forgeProviderTiming"];
            let first_token_ms = timing["timeToFirstTokenMs"].as_f64()
                .expect("visible streamed text must record TTFT");
            let round_duration_ms = timing["roundDurationMs"].as_f64()
                .expect("streamed round must record total duration");
            assert!(first_token_ms >= 0.0 && first_token_ms < round_duration_ms,
                "{protocol}: TTFT must precede terminal round duration: {first_token_ms} vs {round_duration_ms}");
            assert!(round_duration_ms >= 150.0,
                "{protocol}: terminal duration must include the server's delayed tail");
            assert_eq!(timing["firstContentKind"], "text");
            let deltas = host.events.lock().unwrap().iter()
                .filter(|item| item["kind"] == "text_delta")
                .filter_map(|item| item["delta"].as_str().map(str::to_owned))
                .collect::<Vec<_>>();
            assert_eq!(deltas, vec!["first ".to_string(), "second".to_string()],
                "{protocol}: UI must receive text deltas in provider order");
            server.join().unwrap();
        }
    }

    #[test]
    fn streamed_anthropic_and_responses_preserve_provider_tool_contracts() {
        let host = RecordingStreamHost::default();
        let mut claude = StreamedModelRound::default();
        let frames = vec![
            json!({"type":"content_block_start","index":0,
                "content_block":{"type":"text","text":""}}).to_string(),
            json!({"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":"Checking"}}).to_string(),
            json!({"type":"content_block_start","index":2,
                "content_block":{"type":"thinking","thinking":"","signature":""}}).to_string(),
            json!({"type":"content_block_delta","index":2,
                "delta":{"type":"thinking_delta","thinking":"private thought"}}).to_string(),
            json!({"type":"content_block_delta","index":2,
                "delta":{"type":"signature_delta","signature":"opaque-signature"}}).to_string(),
            json!({"type":"content_block_start","index":1,
                "content_block":{"type":"tool_use","id":"tool-1","name":"git_status","input":{}}}).to_string(),
            json!({"type":"content_block_delta","index":1,
                "delta":{"type":"input_json_delta","partial_json":"{}"}}).to_string(),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}).to_string(),
            json!({"type":"message_stop"}).to_string(),
        ];
        for data in frames {
            claude.consume("anthropic",&data,&host,"conv-2").expect("Anthropic stream frame");
        }
        let output = claude.finish("anthropic").expect("Anthropic finished");
        assert_eq!(output["content"][0]["text"],"Checking");
        assert_eq!(output["content"][2], json!({"type":"thinking",
            "thinking":"private thought","signature":"opaque-signature"}));
        assert_eq!(provider_tool_calls("anthropic",&output).unwrap()[0].1,"git_status");
        assert!(!host.events.lock().unwrap().iter().any(|event| event["kind"] == "reasoning_summary_delta"),
            "Anthropic thinking_delta must remain private");

        let mut responses = StreamedModelRound::default();
        let completed = json!({"output":[{"type":"message","content":[
            {"type":"output_text","text":"Final answer"}
        ]}]});
        responses.consume("responses",&json!({
            "type":"response.reasoning_summary_text.delta","delta":"Checked two sources."
        }).to_string(),&host,"conv-3").expect("provider summary delta");
        responses.consume("responses",&json!({
            "type":"response.completed","response":completed
        }).to_string(),&host,"conv-3").expect("Responses complete");
        let response = responses.finish("responses").unwrap();
        assert_eq!(response["output"], completed["output"]);
        assert!(response["_forgeProviderTiming"].is_object(),
            "provider timing is an internal receipt and must not alter the Responses output contract");
        assert!(host.events.lock().unwrap().iter().any(|event|
            event["kind"] == "reasoning_summary_delta" && event["delta"] == "Checked two sources."));

        assert_eq!(
            StreamedModelRound::default().finish("openai").unwrap_err(),
            "FORGE_DESKTOP_API_STREAM_INCOMPLETE"
        );
    }

    #[test]
    fn streamed_provider_usage_receipts_survive_all_three_protocol_adapters() {
        let host = RecordingStreamHost::default();

        let mut openai = StreamedModelRound::default();
        openai.consume("openai", &json!({"choices":[{"delta":{"content":"done"}}]}).to_string(), &host, "usage-openai").unwrap();
        openai.consume("openai", &json!({"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7}}).to_string(), &host, "usage-openai").unwrap();
        openai.consume("openai", &json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(), &host, "usage-openai").unwrap();
        openai.consume("openai", "[DONE]", &host, "usage-openai").unwrap();
        let mut openai_totals = LocalTokenTotals::default();
        openai_totals.observe(&openai.finish("openai").unwrap(), "openai");
        assert_eq!(openai_totals.summary(), json!({"inputTokens":11,"outputTokens":7,"totalTokens":18,"reportedRounds":1,"totalRounds":1}));

        let mut anthropic = StreamedModelRound::default();
        anthropic.consume("anthropic", &json!({"type":"message_start","message":{"usage":{"input_tokens":23,"output_tokens":0}}}).to_string(), &host, "usage-anthropic").unwrap();
        anthropic.consume("anthropic", &json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}).to_string(), &host, "usage-anthropic").unwrap();
        anthropic.consume("anthropic", &json!({"type":"message_delta","usage":{"output_tokens":12}}).to_string(), &host, "usage-anthropic").unwrap();
        anthropic.consume("anthropic", &json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}).to_string(), &host, "usage-anthropic").unwrap();
        anthropic.consume("anthropic", &json!({"type":"message_stop"}).to_string(), &host, "usage-anthropic").unwrap();
        let mut anthropic_totals = LocalTokenTotals::default();
        anthropic_totals.observe(&anthropic.finish("anthropic").unwrap(), "anthropic");
        assert_eq!(anthropic_totals.summary(), json!({"inputTokens":23,"outputTokens":12,"totalTokens":35,"reportedRounds":1,"totalRounds":1}));

        let mut responses = StreamedModelRound::default();
        responses.consume("responses", &json!({"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"done"}]}],"usage":{"input_tokens":31,"output_tokens":13}}}).to_string(), &host, "usage-responses").unwrap();
        let mut responses_totals = LocalTokenTotals::default();
        responses_totals.observe(&responses.finish("responses").unwrap(), "responses");
        assert_eq!(responses_totals.summary(), json!({"inputTokens":31,"outputTokens":13,"totalTokens":44,"reportedRounds":1,"totalRounds":1}));

        let mut zero_output = LocalTokenTotals::default();
        zero_output.observe(&json!({"usage":{"input_tokens":23,"output_tokens":0}}), "anthropic");
        assert_eq!(zero_output.summary(), json!({"inputTokens":23,"outputTokens":0,"totalTokens":23,"reportedRounds":1,"totalRounds":1}), "a provider-reported zero is valid, unlike a missing field");

        let mut incomplete = StreamedModelRound::default();
        incomplete.consume("anthropic", &json!({"type":"message_start","message":{"usage":{"input_tokens":23}}}).to_string(), &host, "usage-incomplete").unwrap();
        incomplete.consume("anthropic", &json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}).to_string(), &host, "usage-incomplete").unwrap();
        incomplete.consume("anthropic", &json!({"type":"message_stop"}).to_string(), &host, "usage-incomplete").unwrap();
        let mut incomplete_totals = LocalTokenTotals::default();
        incomplete_totals.observe(&incomplete.finish("anthropic").unwrap(), "anthropic");
        assert_eq!(incomplete_totals.summary(), Value::Null, "missing output usage must remain unknown");
    }

    #[test]
    fn native_progress_events_share_a_monotonic_per_turn_sequence() {
        let sequence = std::sync::atomic::AtomicU64::new(0);
        let first = sequence_local_api_event(json!({"kind":"text_delta","delta":"a"}), &sequence);
        let second = sequence_local_api_event(json!({"kind":"started"}), &sequence);
        let terminal = sequence_local_api_event(json!({"kind":"terminal"}), &sequence);
        assert_eq!(first["sequence"], 1);
        assert_eq!(second["sequence"], 2);
        assert_eq!(terminal["sequence"], 3);
        assert_eq!(first["eventSeq"], 1);
        assert_eq!(second["eventSeq"], 2);
        assert_eq!(terminal["eventSeq"], 3);
    }

    #[test]
    fn local_api_terminal_progress_distinguishes_pause_cancel_and_error() {
        assert_eq!(local_api_terminal_progress("c1", &Ok(json!({"incomplete":true}))) ["status"], "paused");
        assert_eq!(local_api_terminal_progress("c1", &Ok(json!({"incomplete":false}))) ["status"], "completed");
        assert_eq!(local_api_terminal_progress("c1", &Err("FORGE_DESKTOP_API_TURN_CANCELLED".into())) ["kind"], "cancelled");
        assert_eq!(local_api_terminal_progress("c1", &Err("provider failed".into())) ["kind"], "error");
    }

    #[test]
    fn agent_git_inspector_forwards_exact_staged_selection() {
        assert_eq!(agent_git_diff_arguments(false), json!({"max_bytes": 20000, "staged": false}));
        assert_eq!(agent_git_diff_arguments(true), json!({"max_bytes": 20000, "staged": true}));
    }

    #[test]
    fn agent_untracked_review_evidence_is_bounded_and_path_scoped() {
        let status = json!({"untracked":["new-a.txt","nested/new-b.txt","other.txt"]});
        assert_eq!(agent_untracked_paths(&status, None), vec![
            "new-a.txt".to_string(), "nested/new-b.txt".to_string(), "other.txt".to_string()
        ]);
        assert_eq!(agent_untracked_paths(&status, Some(&["nested/new-b.txt".to_string()])),
            vec!["nested/new-b.txt".to_string()]);
        assert!(agent_untracked_paths(&json!({}), None).is_empty());
    }

    #[test]
    fn native_commit_requires_explicit_safe_paths() {
        let review = json!({"patch":"diff --git a/src/lib.rs b/src/lib.rs","head":"abcdef",
            "branch":"work/task-1","checkoutId":"checkout_a","staged":false,"truncated":false,"nameOnly":["src/lib.rs"]});
        assert!(reviewed_commit_scope_matches(&review, &["src/lib.rs".into()],
            "diff --git a/src/lib.rs b/src/lib.rs", "abcdef", "work/task-1", "checkout_a", false));
        assert!(!reviewed_commit_scope_matches(&review, &["other.rs".into()],
            "diff --git a/src/lib.rs b/src/lib.rs", "abcdef", "work/task-1", "checkout_a", false));
        assert!(!reviewed_commit_scope_matches(&review, &["src/lib.rs".into()],
            "diff --git a/src/lib.rs b/src/lib.rs", "abcdef", "work/task-1", "checkout_b", false));
        assert!(!reviewed_commit_scope_matches(&review, &["src/lib.rs".into()],
            "diff --git a/src/lib.rs b/src/lib.rs", "abcdef", "work/task-1", "checkout_a", true));
        assert!(native_reviewed_paths_valid(&["src/lib.rs".into()]));
        assert!(!native_reviewed_paths_valid(&[]));
        assert!(!native_reviewed_paths_valid(&["../outside".into()]));
        assert!(!native_reviewed_paths_valid(&["/tmp/file".into()]));
        assert!(native_commit_paths_valid(&["src/lib.rs".into()], "fix: update"));
        assert!(!native_commit_paths_valid(&[], "fix"));
        assert!(!native_commit_paths_valid(&["src/lib.rs".into()], ""));
        assert!(!native_commit_paths_valid(&["../outside".into()], "fix"));
        assert!(!native_commit_paths_valid(&["/tmp/file".into()], "fix"));
        let committed = json!({
            "checkoutId":"checkout_a",
            "commit":{"ok":true,"after":{"head":"deadbeef","branch":"work/task-1"}}
        });
        assert_eq!(reviewed_commit_head(&committed, "checkout_a").as_deref(), Some("deadbeef"));
        assert!(reviewed_commit_head(&committed, "checkout_b").is_none());
        assert!(reviewed_commit_head(&json!({
            "checkoutId":"checkout_a","error":{"code":"NO_SELECTED_CHANGES"},
            "commit":{"ok":true,"after":{"head":"deadbeef"}}
        }), "checkout_a").is_none());
    }

    #[test]
    fn api_effects_require_exact_valid_checkout_binding() {
        assert!(validate_agent_checkout_binding(Some("repo_a"), Some("checkout_1"), true).is_ok());
        assert!(validate_agent_checkout_binding(Some("repo_a"), None, false).is_ok());
        assert!(validate_agent_checkout_binding(Some("repo_a"), None, true).is_err());
        assert!(validate_agent_checkout_binding(None, Some("checkout_1"), false).is_err());
        assert!(validate_agent_checkout_binding(Some("repo_a"), Some("../other"), true).is_err());
    }

    #[test]
    fn parse_mcp_json_and_sse_replies() {
        let reply = json!({"jsonrpc":"2.0", "id":1, "result":{"ok":true}});
        let encoded = reply.to_string();
        assert_eq!(parse_mcp_payload(&encoded, "application/json", "TEST").unwrap(), reply);
        let event = format!("event: message\ndata: {}\n\n", encoded);
        assert_eq!(parse_mcp_payload(&event, "text/event-stream", "TEST").unwrap(), reply);
        // Multi-event SSE with progress notification before final result + mixed-case Content-Type
        let multi = format!(
            "event: message\ndata: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{{}}}}\n\nevent: message\ndata: {}\n\n",
            encoded
        );
        assert_eq!(parse_mcp_payload(&multi, "Text/Event-Stream; charset=utf-8", "TEST").unwrap(), reply);
        assert!(parse_mcp_payload("event: heartbeat\n\n", "text/event-stream", "TEST").is_err());

        // Concurrent request_ids within the same millisecond must remain unique
        let a = request_id("unit");
        let b = request_id("unit");
        assert_ne!(a, b);

        // Idempotency classifier protects mutating MCP calls from blind session-retry replay
        assert!(mcp_client::is_idempotent_mcp_call("repository_list", &json!({})));
        assert!(mcp_client::is_idempotent_mcp_call(
            "capability_execute",
            &json!({"capability_id": "controller.project_semantics", "action": "requirement_list"})
        ));
        assert!(!mcp_client::is_idempotent_mcp_call(
            "capability_execute",
            &json!({"capability_id": "controller.project_semantics", "action": "requirement_create"})
        ));
        assert!(!mcp_client::is_idempotent_mcp_call(
            "rh_inbox",
            &json!({"operation": "resolve"})
        ));
        assert!(mcp_client::is_idempotent_mcp_call(
            "rh_inbox",
            &json!({"operation": "list"})
        ));
    }


    #[test]
    fn streamed_provider_http_paths_and_tools_use_one_streaming_transport() {
        use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};
        for (protocol, expected_path, mut frames, expected_tool) in [
            ("openai", "/v1/chat/completions", vec![
                json!({"choices":[{"delta":{"tool_calls":[{
                    "index":0,"id":"tool-1","function":{"name":"git_status","arguments":"{}"}
                }]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                "[DONE]".to_string()
            ], "git_status"),
            ("anthropic", "/v1/messages", vec![
                json!({"type":"content_block_start","index":0,"content_block":{
                    "type":"tool_use","id":"toolu-1","name":"read_file","input":{"path":"README.md"}
                }}).to_string(),
                json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}).to_string(),
                json!({"type":"message_stop"}).to_string()
            ], "read_file"),
            ("responses", "/v1/responses", vec![
                json!({"type":"response.completed","response":{"output":[{
                    "type":"function_call","status":"completed","call_id":"call-1",
                    "name":"git_status","arguments":"{}"
                }]}}).to_string()
            ], "git_status"),
        ] {
            // One HTTP write can coalesce terminal and late frames into one chunk.
            frames.push(if protocol == "openai" {
                json!({"choices":[{"delta":{"tool_calls":[{"index":1,"id":"late",
                    "function":{"name":"run_command","arguments":"{}"}}]}}]}).to_string()
            } else {
                json!({"type":"content_block_start","index":1,"content_block":{
                    "type":"tool_use","id":"late","name":"run_command","input":{}}}).to_string()
            });
            frames.push("not-json".into());
            let listener = TcpListener::bind("127.0.0.1:0").expect("mock SSE socket");
            let port = listener.local_addr().unwrap().port();
            let expected_path = expected_path.to_string();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().expect("mock connection");
                socket.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
                let mut request = Vec::new();
                let mut temp = [0u8; 2048];
                let header_end = loop {
                    let n = socket.read(&mut temp).expect("headers");
                    assert!(n > 0 && request.len() < 128 * 1024);
                    request.extend_from_slice(&temp[..n]);
                    if let Some(end) = request.windows(4).position(|item| item == b"\r\n\r\n") {
                        break end + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&request[..header_end]).to_string();
                assert!(headers.starts_with(&format!("POST {expected_path} HTTP/1.1")));
                assert!(headers.to_ascii_lowercase().contains("accept: text/event-stream"));
                let length = headers.lines().find_map(|line| {
                    line.to_ascii_lowercase().strip_prefix("content-length:")
                        .and_then(|value| value.trim().parse::<usize>().ok())
                }).expect("Content-Length");
                while request.len() - header_end < length {
                    let n = socket.read(&mut temp).expect("request body");
                    assert!(n > 0);
                    request.extend_from_slice(&temp[..n]);
                }
                let body: Value = serde_json::from_slice(&request[header_end..header_end+length]).unwrap();
                assert_eq!(body["stream"],true);
                assert_eq!(body["model"],"test-model");
                if expected_path == "/v1/responses" {
                    assert_eq!(body["input"][0]["role"],"user");
                } else {
                    assert_eq!(body["messages"][0]["role"],"user");
                }
                if protocol == "anthropic" {
                    assert!(headers.to_ascii_lowercase().contains("anthropic-version: 2023-06-01"));
                    assert!(headers.to_ascii_lowercase().contains("x-api-key: fixture-api-key"));
                } else {
                    assert!(headers.to_ascii_lowercase().contains("authorization: bearer fixture-api-key"));
                }
                let payload = frames.into_iter().map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
                socket.write_all(format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload.len()
                ).as_bytes()).unwrap();
                socket.write_all(payload.as_bytes()).unwrap();
            });
            let host = RecordingStreamHost::default();
            let client = reqwest::Client::new();
            let endpoint = format!("http://127.0.0.1:{port}/v1");
            let body = if protocol == "responses" {
                json!({"stream":true,"model":"test-model",
                    "input":[{"role":"user","content":"check repo"}]})
            } else {
                json!({"stream":true,"model":"test-model",
                    "messages":[{"role":"user","content":"check repo"}]})
            };
            let output = tauri::async_runtime::block_on(request_local_api_round_stream(
                &host, "conv-path", &client, &endpoint, protocol, Some("fixture-api-key"), &body
            )).expect("streamed model response");
            let calls = provider_tool_calls(protocol,&output).expect("parsed tools");
            assert_eq!(calls.len(),1);
            assert_eq!(calls[0].1,expected_tool);
            server.join().unwrap();
        }
    }

    #[test]
    fn parses_openai_and_anthropic_tool_invocations() {
        let openai = json!({"choices":[{"message":{"role":"assistant","tool_calls":[{
            "id":"call-1","type":"function",
            "function":{"name":"read_file","arguments":json!({"path":"README.md"}).to_string()}
        }]}}]});
        let openai_calls = provider_tool_calls("openai", &openai).expect("OpenAI function calls");
        assert_eq!(openai_calls.len(), 1);
        assert_eq!(openai_calls[0].1, "read_file");
        assert_eq!(openai_calls[0].2["path"], "README.md");

        let claude = json!({"content":[{"type":"text","text":"Looking up the project."},{
            "type":"tool_use","id":"toolu-1","name":"git_status","input":{}
        }]});
        let claude_calls = provider_tool_calls("anthropic", &claude).expect("Anthropic tool use");
        assert_eq!(claude_calls.len(), 1);
        assert_eq!(claude_calls[0].1, "git_status");
        assert_eq!(claude_calls[0].2, json!({}));

        let broken = json!({"choices":[{"message":{"tool_calls":[{"id":"bad",
            "function":{"name":"read_file","arguments":"{"}}]}}]});
        assert!(provider_tool_calls("openai", &broken).is_err());
    }

    #[test]
    fn tool_call_identity_validation_preserves_distinct_calls_and_rejects_blank_ids() {
        for protocol in ["openai", "anthropic", "responses"] {
            for second_id in ["second", "", "   "] {
                let calls = ["first", second_id].into_iter().map(|id| match protocol {
                    "anthropic" => json!({"type":"tool_use","id":id,"name":"git_status","input":{}}),
                    "responses" => json!({"type":"function_call","call_id":id,"name":"git_status","arguments":"{}"}),
                    _ => json!({"id":id,"type":"function","function":{"name":"git_status","arguments":"{}"}}),
                }).collect::<Vec<_>>();
                let output = match protocol {
                    "anthropic" => json!({"content":calls}),
                    "responses" => json!({"output":calls}),
                    _ => json!({"choices":[{"message":{"tool_calls":calls}}]}),
                };
                let result = provider_tool_calls(protocol, &output);
                if second_id == "second" {
                    assert_eq!(result.unwrap().iter().map(|call| call.0.as_str()).collect::<Vec<_>>(),
                        vec!["first", "second"]);
                } else {
                    assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID");
                }
            }
        }
    }

    #[test]
    fn model_http_wait_cancels_without_claiming_a_tool_was_cancelled() {
        use std::{io::Read, net::TcpListener, thread, time::Duration};
        let listener = TcpListener::bind("127.0.0.1:0").expect("mock socket");
        let port = listener.local_addr().expect("mock port").port();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("request accepted");
            socket.set_read_timeout(Some(Duration::from_secs(3))).expect("timeout");
            let mut buf = [0u8; 2048];
            let received = socket.read(&mut buf).expect("request headers");
            assert!(received > 0);
            // Simulate an API provider that would not reply promptly.
            thread::sleep(Duration::from_millis(300));
        });
        let result = tauri::async_runtime::block_on(async {
            let (tx, mut cancellation) = tokio::sync::watch::channel(false);
            let cancel = tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                tx.send(true).expect("cancel receiver active");
            });
            let client = reqwest::Client::builder().timeout(Duration::from_secs(3))
                .build().expect("client");
            let host = RecordingStreamHost::default();
            let endpoint = format!("http://127.0.0.1:{port}/v1");
            let body = json!({"stream":true,"model":"test-model",
                "messages":[{"role":"user","content":"test"}]});
            let result = request_local_api_round_stream_cancellable(
                &host, "conv-cancel", &client, &endpoint, "openai", None,
                &body, &mut cancellation,
            ).await;
            cancel.await.expect("cancel delivered");
            result
        });
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TURN_CANCELLED");
        server.join().expect("server joined");
    }

    #[test]
    fn api_turn_errors_keep_completed_effect_identity() {
        assert_eq!(
            contextualize_api_turn_error("FORGE_DESKTOP_API_TURN_CANCELLED".into(),None),
            "FORGE_DESKTOP_API_TURN_CANCELLED"
        );
        assert_eq!(
            contextualize_api_turn_error("FORGE_DESKTOP_API_TURN_CANCELLED".into(),Some("effect-1")),
            "FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:effect-1"
        );
        assert_eq!(
            contextualize_api_turn_error("FORGE_DESKTOP_API_HTTP_503".into(),Some("effect-2")),
            "FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:effect-2:FORGE_DESKTOP_API_HTTP_503"
        );
        assert_eq!(
            contextualize_api_turn_error(
                "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:effect-3".into(),Some("effect-2")
            ),
            "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:effect-3"
        );
    }

    #[test]
    fn effect_acceptance_is_not_completion() {
        assert_eq!(local_effect_outcome("git_commit", &json!({"ok":true,"result":{
            "commit":{"committed":true,"checkoutId":"checkout_a","after":{"head":"abc123"}}
        }})), LocalEffectOutcome::Succeeded);
        assert_eq!(local_effect_outcome("git_commit", &json!({"ok":true,"result":{
            "commit":{"committed":false,"error":{"code":"GIT_NOTHING_STAGED"}}
        }})), LocalEffectOutcome::TerminalFailure);
        assert_eq!(local_effect_outcome("git_commit", &json!({"ok":true,"result":{
            "accepted":true,"status":"running"
        }})), LocalEffectOutcome::Unknown);
        assert_eq!(local_effect_outcome("run_command", &json!({"ok":true,"result":{
            "accepted":true,"status":"succeeded","exitCode":0
        }})), LocalEffectOutcome::Succeeded);
        assert_eq!(local_effect_outcome("run_command", &json!({"ok":false,"result":{
            "status":"succeeded","exitCode":0
        }})), LocalEffectOutcome::TerminalFailure);
        assert_eq!(local_effect_outcome("run_command", &json!({"result":{
            "status":"succeeded","exitCode":0
        }})), LocalEffectOutcome::TerminalFailure);
        assert_eq!(local_effect_outcome("run_command", &json!({"ok":true,"result":{
            "accepted":true,"status":"running"
        }})), LocalEffectOutcome::Unknown);
        assert_eq!(local_effect_outcome("run_command", &json!({"ok":true,"result":{
            "accepted":true,"status":"failed","exitCode":1
        }})), LocalEffectOutcome::TerminalFailure);
        assert_eq!(local_effect_outcome("apply_patch", &json!({"ok":true,"result":{
            "status":"applied"
        }})), LocalEffectOutcome::Succeeded);
        assert_eq!(local_effect_outcome("apply_patch", &json!({"ok":false,"result":{
            "status":"partial","terminal":true
        }})), LocalEffectOutcome::TerminalFailure);
        assert_eq!(local_effect_outcome("apply_patch", &json!({"ok":false,"result":{
            "status":"failed","terminal":true
        }})), LocalEffectOutcome::TerminalFailure);
    }

    #[test]
    fn lightweight_process_receipts_preserve_join_and_pause_identity() {
        let id = "lightweight:12345678-1234-4abc-8def-1234567890ab";
        for status in ["starting", "running", "running_recovered"] {
            let pending = json!({"ok":true,"result":{
                "accepted":true,"status":status,"processId":id
            }});
            assert_eq!(local_running_process_id(&pending), Some(id));
        }
        for invalid in ["lightweight:", "lightweight:abc", "lightweight:1234567812344abc8def1234567890ab",
            "lightweight:12345678-1234-4abc-8def-1234567890ag",
            "lightweight:12345678-1234-4abc-8def-1234567890ab/other"] {
            assert!(local_running_process_id(&json!({"ok":true,"result":{
                "accepted":true,"status":"running","processId":invalid
            }})).is_none());
        }
        for receipt in [
            json!({"ok":false,"result":{"accepted":true,"status":"running","processId":id}}),
            json!({"ok":true,"result":{"accepted":false,"status":"running","processId":id}}),
            json!({"ok":true,"result":{"accepted":true,"status":"succeeded","processId":id}}),
        ] {
            assert!(local_running_process_id(&receipt).is_none());
        }
        let events = [json!({"name":"run_command","status":"running","processId":id})];
        let paused = local_api_process_pause(id, 1, &events);
        assert_eq!(paused["incomplete"], true);
        assert_eq!(paused["toolEvents"][0]["processId"], id);
        assert!(paused["output"].as_str().unwrap().contains(id));
        for (status, exit_code, outcome) in [
            ("succeeded", json!(0), LocalEffectOutcome::Succeeded),
            ("failed", json!(1), LocalEffectOutcome::TerminalFailure),
            ("completed_unknown", Value::Null, LocalEffectOutcome::Unknown),
        ] {
            let query = json!({"ok":true,"result":{
                "processId":id,"completed":true,"status":status,"exitCode":exit_code
            }});
            let terminal = local_terminal_process_receipt(id, &query).unwrap();
            assert_eq!(terminal["result"]["processId"], id);
            assert_eq!(local_effect_outcome("run_command", &terminal), outcome);
            assert!(local_terminal_process_receipt("proc_other", &query).is_none());
        }
    }

    #[tokio::test]
    async fn lightweight_process_wait_queries_only_the_original_bound_handle() {
        struct ProcessHost {
            query: Value,
            calls: std::sync::Mutex<Vec<Value>>,
        }
        impl LocalApiHost for ProcessHost {
            fn packaged_tool_script(&self) -> Result<PathBuf, String> { panic!("test executor only") }
            fn emit_tool_progress(&self, _: Value) {}
            fn emit_model_progress(&self, _: Value) {}
            fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
                self.calls.lock().unwrap().push(payload.clone());
                Some(Ok(self.query.clone()))
            }
        }
        let id = "lightweight:12345678-1234-4abc-8def-1234567890ab";
        let (_, cancel) = tokio::sync::watch::channel(false);
        for (query, expected) in [
            (json!({"ok":true,"result":{"processId":id,"completed":true,
                "status":"succeeded","exitCode":0,"stdoutTail":"done"}}), true),
            (json!({"ok":true,"result":{"processId":id,"completed":true,
                "observationInterrupted":true,"status":"succeeded","exitCode":0,"stdoutTail":"done"}}), true),
            (json!({"ok":false,"error":"PROCESS_HANDLE_PRINCIPAL_MISMATCH"}), false),
            (json!({"ok":false,"error":"LOCAL_FORGE_PROCESS_CHECKOUT_MISMATCH"}), false),
            (json!({"ok":true,"result":{"processId":"proc_other","completed":true,
                "status":"succeeded","exitCode":0}}), false),
        ] {
            let host = ProcessHost { query, calls: Default::default() };
            let result = local_wait_running_process(&host, &mut None, "repo_test",
                Some("checkout_test"), "conversation_test", id, 1_000, &cancel).await;
            assert_eq!(result.is_some(), expected);
            if let Some(receipt) = result {
                assert_eq!(receipt["result"]["processId"], id);
                assert_eq!(receipt["result"]["stdoutTail"], "done");
            }
            let calls = host.calls.lock().unwrap();
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0]["tool"], "process_status");
            assert_eq!(calls[0]["arguments"]["process_id"], id);
            assert_eq!(calls[0]["repoId"], "repo_test");
            assert_eq!(calls[0]["checkoutId"], "checkout_test");
            assert_eq!(calls[0]["conversationId"], "conversation_test");
            assert_eq!(calls[0]["allowEffects"], false);
        }
    }

    #[tokio::test]
    async fn interrupted_process_observation_pauses_without_reattaching() {
        struct InterruptedHost(std::sync::Mutex<Vec<Value>>);
        impl LocalApiHost for InterruptedHost {
            fn packaged_tool_script(&self) -> Result<PathBuf, String> { panic!("test executor only") }
            fn emit_tool_progress(&self, _: Value) {}
            fn emit_model_progress(&self, _: Value) {}
            fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
                let mut calls = self.0.lock().unwrap();
                calls.push(payload.clone());
                // Bound the RED fixture: an unwanted reattach returns a terminal
                // result immediately instead of spinning until the wait budget.
                Some(Ok(json!({"ok":true,"result":{
                    "processId":payload["arguments"]["process_id"],
                    "completed":calls.len() > 1,"observationInterrupted":true,
                    "status":if calls.len() > 1 { "succeeded" } else { "running" },
                    "exitCode":0
                }})))
            }
        }
        for id in ["proc_interrupted_123", "lightweight:12345678-1234-4abc-8def-1234567890ab"] {
            let host = InterruptedHost(Default::default());
            let (_sender, cancel) = tokio::sync::watch::channel(false);
            let result = local_wait_running_process(&host, &mut None, "repo_test",
                Some("checkout_test"), "conversation_test", id, 1_000, &cancel).await;
            let calls = host.0.lock().unwrap();
            assert_eq!(calls.len(), 1, "interrupted observation must not silently reattach");
            assert!(result.is_none(), "caller must pause with the original Process identity");
            assert_eq!(calls[0]["tool"], "process_status");
            assert_eq!(calls[0]["arguments"]["process_id"], id);
            let paused = local_api_process_pause(id, 1, &[]);
            assert_eq!(paused["incomplete"], true);
            assert!(paused["output"].as_str().unwrap().contains(id));
        }
    }

    #[test]
    fn process_output_preserves_json_and_terminal_diagnostics_under_budget() {
        for name in ["run_command", "process_status", "process_cancel"] {
            for text in ["long output".repeat(1_000), "\"\\\n\t\u{0001}中文🫖".repeat(1_000)] {
                let receipt = json!({"ok":true,"result":{
                    "processId":"lightweight:12345678-1234-4abc-8def-1234567890ab",
                    "status":"failed","completed":true,"accepted":true,"ok":false,
                    "exitCode":17,"timedOut":true,"cancelled":false,
                    "stdoutTail":text,"stderrTail":format!("stderr: {text}")
                }});
                let output = local_api_tool_output(name, &receipt);
                assert!(output.chars().count() <= 2_000);
                let parsed: Value = serde_json::from_str(&output).expect("bounded output remains valid JSON");
                for key in ["processId", "status", "completed", "accepted", "ok", "exitCode", "timedOut", "cancelled"] {
                    assert_eq!(parsed["result"][key], receipt["result"][key], "{key}");
                }
                assert_eq!(parsed["ok"], true);
                assert_eq!(parsed["result"]["outputTruncated"], true);
                assert!(!parsed["result"]["stdoutTail"].as_str().unwrap().is_empty());
                assert!(parsed["result"]["stderrTail"].as_str().unwrap().starts_with("stderr: "));
            }
        }
        let small = json!({"ok":true,"result":{"status":"succeeded","exitCode":0,"stdout":"done","stderr":""}});
        assert_eq!(local_api_tool_output("run_command", &small), small.to_string());
    }

    #[test]
    fn managed_process_receipt_pauses_without_replaying_the_command() {
        let pending = json!({"ok":true,"result":{
            "accepted":true,"status":"running","processId":"proc_abc_123"
        }});
        assert_eq!(local_running_process_id(&pending),Some("proc_abc_123"));
        assert_eq!(local_running_process_id(&json!({"ok":true,"result":{
            "accepted":true,"status":"running"
        }})),None);
        assert_eq!(local_running_process_id(&json!({"ok":true,"result":{
            "accepted":true,"status":"succeeded","processId":"proc_abc_123"
        }})),None);
        for status in ["starting","running_recovered"] {
            assert_eq!(local_running_process_id(&json!({"ok":true,"result":{
                "accepted":true,"status":status,"processId":"proc_abc_123"
            }})),Some("proc_abc_123"));
        }
        let events = [json!({"name":"run_command","status":"running",
            "processId":"proc_abc_123","requestId":"effect-1"})];
        let paused = local_api_process_pause("proc_abc_123",1,&events);
        assert_eq!(paused["incomplete"],true);
        assert_eq!(paused["toolEvents"][0]["processId"],"proc_abc_123");
        assert!(paused["output"].as_str().unwrap().contains("process_status"));
        assert!(paused["output"].as_str().unwrap().contains("尚未确认终态"));
        assert!(local_tool_catalog(false).iter().any(|tool|
            tool.pointer("/function/name").and_then(Value::as_str)==Some("process_status")
        ));
    }

    #[tokio::test]
    async fn agent_process_interrupted_observation_pauses_without_reattaching() {
        struct InterruptedHost(std::sync::Mutex<Vec<Value>>);
        impl LocalApiHost for InterruptedHost {
            fn packaged_tool_script(&self) -> Result<PathBuf, String> { panic!("test executor only") }
            fn emit_tool_progress(&self, _: Value) {}
            fn emit_model_progress(&self, _: Value) {}
            fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
                let mut calls = self.0.lock().unwrap();
                calls.push(payload.clone());
                Some(Ok(json!({"ok":true,"result":{
                    "processId":payload["arguments"]["process_id"],
                    "completed":calls.len() > 1,
                    "observationInterrupted":calls.len() == 1,
                    "status":"succeeded","exitCode":0,"ok":true
                }})))
            }
        }
        let host = InterruptedHost(Default::default());
        let (_, cancel) = tokio::sync::watch::channel(false);
        let result = local_wait_running_process(
            &host,&mut None,"repo_test",Some("checkout_test"),"conversation_test",
            "proc_abc_123",1_000,&cancel
        ).await;
        assert!(result.is_none());
        let calls = host.0.lock().unwrap();
        assert_eq!(calls.len(),1);
        assert_eq!(calls[0]["tool"],"process_status");
        assert_eq!(calls[0]["arguments"]["process_id"],"proc_abc_123");
        assert_eq!(calls[0]["repoId"],"repo_test");
        assert_eq!(calls[0]["checkoutId"],"checkout_test");
        assert_eq!(calls[0]["allowEffects"],false);
    }

    #[test]
    fn process_cancel_unknown_terminal_status_never_succeeds() {
        // `unknown` is a canonical terminal Process status, not proof that
        // cancellation succeeded. Missing/future/active statuses fail closed too.
        for status in [json!("unknown"), json!("completed_unknown"), json!("orphaned"),
            Value::Null, json!("future_status"), json!("starting"), json!("running"),
            json!("running_recovered")] {
            let receipt = json!({"ok":true,"result":{
                "processId":"proc_cancel_123","status":status,
                "completed":true,"cancelled":true
            }});
            assert_eq!(local_effect_outcome("process_cancel", &receipt),
                LocalEffectOutcome::Unknown, "ambiguous cancellation: {receipt}");
        }
        for status in ["succeeded", "failed", "timed_out", "cancelled"] {
            for completed in [false, true] {
                let receipt = json!({"ok":true,"result":{
                    "status":status,"completed":completed,"cancelled":false
                }});
                assert_eq!(local_effect_outcome("process_cancel", &receipt),
                    if completed { LocalEffectOutcome::Succeeded } else { LocalEffectOutcome::Unknown });
            }
        }
    }

    #[test]
    fn process_cancel_outcome_requires_a_known_terminal_process_result() {
        let cancelled = json!({"ok":true,"result":{"status":"cancelled","completed":true,"cancelled":true}});
        assert_eq!(local_effect_outcome("process_cancel", &cancelled), LocalEffectOutcome::Succeeded);
        let already_terminal = json!({"ok":true,"result":{"status":"failed","completed":true,"cancelled":false}});
        assert_eq!(local_effect_outcome("process_cancel", &already_terminal), LocalEffectOutcome::Succeeded);
        for status in ["unknown", "completed_unknown", "orphaned", "future_status", "starting", "running", "running_recovered"] {
            let ambiguous = json!({"ok":true,"result":{"status":status,"completed":true,"cancelled":true}});
            assert_eq!(local_effect_outcome("process_cancel", &ambiguous), LocalEffectOutcome::Unknown,
                "ambiguous cancellation status: {status}");
        }
        for status in ["succeeded", "failed", "timed_out", "cancelled"] {
            for completed in [false, true] {
                let receipt = json!({"ok":true,"result":{"status":status,"completed":completed,"cancelled":false}});
                assert_eq!(local_effect_outcome("process_cancel", &receipt),
                    if completed { LocalEffectOutcome::Succeeded } else { LocalEffectOutcome::Unknown });
            }
        }
        let missing_status = json!({"ok":true,"result":{"completed":true,"cancelled":true}});
        assert_eq!(local_effect_outcome("process_cancel", &missing_status), LocalEffectOutcome::Unknown);
    }

    #[test]
    fn cancelled_process_evidence_survives_terminal_projection() {
        for id in ["proc_cancelled", "lightweight:12345678-1234-4abc-8def-1234567890ab"] {
            let query = json!({"ok":true,"result":{
                "processId":id,"completed":true,"status":"succeeded",
                "exitCode":0,"ok":true,"cancelled":true
            }});
            assert_eq!(local_effect_outcome("run_command", &query),
                LocalEffectOutcome::TerminalFailure);
            let terminal = local_terminal_process_receipt(id, &query).unwrap();
            assert_eq!(terminal["result"]["cancelled"], true);
            assert_eq!(local_effect_outcome("run_command", &terminal),
                LocalEffectOutcome::TerminalFailure);
        }
    }

    #[test]
    fn managed_process_terminal_receipt_preserves_result_and_identity() {
        let succeeded = json!({"ok":true,"result":{
            "processId":"proc_abc_123","status":"succeeded",
            "completed":true,"ok":true,"exitCode":0,
            "stdoutTail":"tests passed","stderrTail":""
        }});
        let receipt = local_terminal_process_receipt("proc_abc_123",&succeeded).unwrap();
        assert_eq!(receipt["result"]["stdoutTail"],"tests passed");
        assert_eq!(receipt["result"]["processId"],"proc_abc_123");
        assert_eq!(local_effect_outcome("run_command",&receipt),LocalEffectOutcome::Succeeded);
        let contradictory = json!({"ok":true,"result":{
            "status":"succeeded","exitCode":0,"ok":false
        }});
        assert_eq!(local_effect_outcome("run_command",&contradictory),LocalEffectOutcome::TerminalFailure);
        let timed_out_success = json!({"ok":true,"result":{
            "status":"succeeded","exitCode":0,"timedOut":true
        }});
        assert_eq!(local_effect_outcome("run_command",&timed_out_success),LocalEffectOutcome::TerminalFailure);
        assert!(local_terminal_process_receipt("proc_other",&succeeded).is_none());
        assert!(local_terminal_process_receipt("proc_abc_123",&json!({
            "ok":true,"result":{"processId":"proc_abc_123","completed":false}
        })).is_none());
        assert!(local_terminal_process_receipt("proc_abc_123",&json!({
            "ok":false,"result":{"processId":"proc_abc_123","completed":true}
        })).is_none());
        let failed = json!({"ok":true,"result":{
            "processId":"proc_abc_123","status":"failed",
            "completed":true,"ok":false,"exitCode":1
        }});
        let receipt = local_terminal_process_receipt("proc_abc_123",&failed).unwrap();
        assert_eq!(local_effect_outcome("run_command",&receipt),LocalEffectOutcome::TerminalFailure);
        let timed_out = json!({"ok":true,"result":{
            "processId":"proc_abc_123","status":"timed_out",
            "completed":true,"ok":false,"exitCode":null
        }});
        let timeout_receipt = local_terminal_process_receipt("proc_abc_123",&timed_out).unwrap();
        assert_eq!(local_effect_outcome("run_command",&timeout_receipt),LocalEffectOutcome::TerminalFailure);
        let unknown = json!({"ok":true,"result":{
            "processId":"proc_abc_123","status":"completed_unknown",
            "completed":true,"ok":false,"exitCode":null
        }});
        let unknown_receipt = local_terminal_process_receipt("proc_abc_123",&unknown).unwrap();
        assert_eq!(local_effect_outcome("run_command",&unknown_receipt),LocalEffectOutcome::Unknown);
    }

    #[test]
    fn agent_process_cancelled_evidence_survives_terminal_projection() {
        for id in ["proc_cancelled", "lightweight:12345678-1234-4abc-8def-1234567890ab"] {
            let query = json!({"ok":true,"result":{
                "processId":id,"completed":true,"status":"succeeded",
                "exitCode":0,"ok":true,"cancelled":true
            }});
            assert_eq!(local_effect_outcome("run_command",&query),LocalEffectOutcome::TerminalFailure);
            let terminal = local_terminal_process_receipt(id,&query).expect("terminal receipt");
            assert_eq!(terminal["result"]["cancelled"],true);
            assert_eq!(local_effect_outcome("run_command",&terminal),LocalEffectOutcome::TerminalFailure);
        }
    }

    #[test]
    fn local_run_command_waits_for_its_bounded_process_terminal_receipt() {
        let args = prepare_local_tool_arguments(
            "run_command",
            json!({"command":["/bin/echo","ok"],"timeout_ms":12_345})
        ).expect("prepared run command");
        assert_eq!(args.get("interactive_wait_ms").and_then(Value::as_u64), Some(12_345));

        let defaulted = prepare_local_tool_arguments(
            "run_command",
            json!({"command":["/bin/echo","ok"]})
        ).expect("default wait");
        assert_eq!(defaulted.get("interactive_wait_ms").and_then(Value::as_u64), Some(60_000));
        let long = prepare_local_tool_arguments(
            "run_command", json!({"command":["cargo","test"],"timeout_ms":300_000})
        ).expect("managed long command");
        assert_eq!(long["timeout_ms"],300_000);
        assert_eq!(long["interactive_wait_ms"],60_000);
        let capped = prepare_local_tool_arguments(
            "run_command", json!({"command":["cargo","test"],"timeout_ms":800_000})
        ).expect("bounded managed command");
        assert_eq!(capped["timeout_ms"],600_000);
        assert_eq!(capped["interactive_wait_ms"],60_000);

        let untouched = prepare_local_tool_arguments(
            "apply_patch",
            json!({"purpose":"test","operations":[]})
        ).expect("non-command arguments");
        assert!(untouched.get("interactive_wait_ms").is_none());
    }

    #[test]
    fn local_api_history_keeps_recent_complete_tool_turns() {
        let mut history = vec![json!({"role":"user","content":"implement a fix"})];
        for index in 0..12 {
            history.push(json!({"role":"assistant","tool_calls":[{
                "id":format!("call-{index}"),"type":"function",
                "function":{"name":"git_status","arguments":"{}"}
            }]}));
            history.push(json!({"role":"tool","tool_call_id":format!("call-{index}"),
                "content":"bounded Forge receipt"}));
        }
        assert!(compact_local_api_history(&mut history));
        assert!(history.len() <= 6);
        assert_eq!(history[0]["content"], "implement a fix");
        assert!(history[1]["content"].as_str().unwrap().contains("compacted"));
        for tool in history.iter().filter(|message| message["role"] == "tool") {
            let id = tool["tool_call_id"].as_str().unwrap();
            assert!(history.iter().any(|assistant| assistant["role"] == "assistant"
                && assistant["tool_calls"][0]["id"] == id));
        }
        assert_eq!(history.last().unwrap()["tool_call_id"], "call-11");
    }

    #[test]
    fn responses_compaction_keeps_provider_items_with_tool_results() {
        let mut history = vec![json!({"role":"user","content":"inspect files"})];
        for round in 0..12 {
            let output = json!({"output":[
                {"type":"reasoning","id":format!("reasoning-{round}"),"summary":[],"encrypted_content":"opaque"},
                {"type":"function_call","id":format!("function-{round}"),"call_id":format!("call-{round}"),
                    "name":"read_file","arguments":"{}","status":"completed"}
            ]});
            history.push(responses_assistant_message(&output).unwrap());
            history.push(json!({"role":"tool","tool_call_id":format!("call-{round}"),"content":"receipt"}));
        }
        assert!(compact_local_api_history(&mut history));
        let input = responses_input(&history).unwrap();
        let retained = input.iter().filter(|item| item["type"] == "function_call_output").count();
        assert_eq!(retained, 2);
        for round in 10..12 {
            let index = input.iter().position(|item| item["id"] == format!("reasoning-{round}")).unwrap();
            assert_eq!(input[index]["encrypted_content"], "opaque");
            assert_eq!(input[index + 1]["id"], format!("function-{round}"));
            assert_eq!(input[index + 2]["call_id"], format!("call-{round}"));
        }
        assert_eq!(input.iter().filter(|item| item["type"] == "function_call").count(), retained,
            "normalized tool calls must not duplicate the original provider items");
        assert!(!input.iter().any(|item| item["id"] == "reasoning-9"));
    }

    #[test]
    fn local_api_compaction_preserves_latest_user_task_across_tool_rounds() {
        let mut history = vec![
            json!({"role":"user","content":"old task: add feature A"}),
            json!({"role":"assistant","content":"done"}),
            json!({"role":"user","content":"new task: fix bug B"}),
        ];
        for index in 0..14 {
            history.push(json!({"role":"assistant","tool_calls":[{
                "id":format!("call-{index}"),"type":"function",
                "function":{"name":"search_code","arguments":"{}"}
            }]}));
            history.push(json!({"role":"tool","tool_call_id":format!("call-{index}"),
                "content":"actual Forge receipt"}));
        }
        assert!(compact_local_api_history(&mut history));
        assert_eq!(history[0]["content"], "old task: add feature A");
        assert_eq!(history[1]["content"], "new task: fix bug B");
        assert!(history[2]["content"].as_str().unwrap().contains("supersedes"));
        assert_eq!(history.last().unwrap()["tool_call_id"], "call-13");
    }

    #[test]
    fn anthropic_compaction_does_not_keep_orphan_tool_results_as_user_instructions() {
        let mut history = vec![
            json!({"role":"user","content":"old task"}),
            json!({"role":"assistant","content":[{"type":"text","text":"ready"}]}),
            json!({"role":"user","content":"latest human task"}),
        ];
        for index in 0..14 {
            let id = format!("toolu_{index}");
            history.push(json!({"role":"assistant","content":[{
                "type":"tool_use","id":id,"name":"read_file","input":{}
            }]}));
            history.push(json!({"role":"user","content":[{
                "type":"tool_result","tool_use_id":id,"content":"Forge read receipt"
            }]}));
        }
        assert!(compact_local_api_history(&mut history));
        assert_eq!(history[0]["content"], "old task");
        assert_eq!(history[1]["content"], "latest human task");
        assert!(history[2]["content"].as_str().unwrap().contains("compacted"));
        for (index, entry) in history.iter().enumerate() {
            let Some(blocks) = entry.get("content").and_then(Value::as_array) else { continue };
            for block in blocks {
                if block["type"] != "tool_result" { continue; }
                assert!(index > 0, "orphan Anthropic tool result");
                let id = block["tool_use_id"].as_str().unwrap();
                assert_eq!(history[index - 1]["role"], "assistant");
                assert!(history[index - 1]["content"].as_array().unwrap().iter()
                    .any(|tool| tool["type"] == "tool_use" && tool["id"] == id),
                    "tool result requires its matching tool_use");
            }
        }
        assert_eq!(history.iter().filter(|item|
            item.get("content").and_then(Value::as_str).is_some()).count(), 3);
    }

    #[test]
    fn anthropic_compaction_preserves_multimodal_human_request() {
        let multimodal = json!([
            {"type":"text","text":"inspect this screenshot"},
            {"type":"image","source":{"type":"base64","media_type":"image/png","data":"aGVsbG8="}}
        ]);
        let mut history = vec![
            json!({"role":"user","content":"first task"}),
            json!({"role":"assistant","content":[{"type":"text","text":"ready"}]}),
            json!({"role":"user","content":multimodal.clone()}),
        ];
        for index in 0..14 {
            let id = format!("toolu_{index}");
            history.push(json!({"role":"assistant","content":[{
                "type":"tool_use","id":id,"name":"read_file","input":{}
            }]}));
            history.push(json!({"role":"user","content":[{
                "type":"tool_result","tool_use_id":id,"content":"read result"
            }]}));
        }
        assert!(compact_local_api_history(&mut history));
        assert_eq!(history[1]["content"], multimodal,
            "real user image context should survive compaction");
        assert!(history[2]["content"].as_str().unwrap().contains("compacted"));
    }

    #[test]
    fn local_verification_requires_focused_command_evidence() {
        assert!(local_verification_command(&json!({"command":["cargo","test","--manifest-path","x"]})));
        assert!(local_verification_command(&json!({"command":["swift","test"]})));
        assert!(local_verification_command(&json!({"command":["bash","-lc","cd app && npm run check"]})));
        assert!(local_verification_command(&json!({"command":["./verify.sh"]})));
        assert!(local_verification_command(&json!({"command":["./scripts/check-release.sh","--focused"]})));
        assert!(local_verification_command(&json!({"command":["./tests/test_unit.sh"]})));
        assert!(!local_verification_command(&json!({"command":["verify.sh"]})));
        assert!(!local_verification_command(&json!({"command":["./scripts/build.sh"]})));
        assert!(!local_verification_command(&json!({"command":["./scripts/../verify.sh"]})));
        assert!(!local_verification_command(&json!({"command":["./verify.py"]})));
        assert!(!local_verification_command(&json!({"command":["./verify.sh","--help"]})));
        assert!(!local_verification_command(&json!({"command":["git","diff","--check"]})));
        assert!(!local_verification_command(&json!({"command":["bash","-lc","git diff --check"]})));
        assert!(local_verification_command(&json!({"command":["npm","run","check","--prefix","apps/desktop"]})));
        assert!(!local_verification_command(&json!({"command":["npm","config","get","test"]})));
        assert!(!local_verification_command(&json!({"command":["cargo","metadata","--features","test"]})));
        assert!(!local_verification_command(&json!({"command":["swift","package","describe","build"]})));
        assert!(!local_verification_command(&json!({"command":["python3","-m","pytest","--collect-only"]})));
        assert!(!local_verification_command(&json!({"command":["pytest","--collect-only"]})));
        assert!(!local_verification_command(&json!({"command":["bash","-lc","npm run check --silent; true"]})));
        assert!(!local_verification_command(&json!({"command":["bash","-lc","npm run check || true"]})));
        assert!(!local_verification_command(&json!({"command":["bash","-lc","echo \"fake && npm run check && output\""]})));
        assert!(!local_verification_command(&json!({"command":["bash","-lc","echo fake # && npm run check"]})));
        assert!(!local_verification_command(&json!({"command":["bash","-lc","echo fake && npm run check"]})));
        assert!(!local_verification_command(&json!({"command":["cargo","test","--help"]})));
        assert!(!local_verification_command(&json!({"command":["xcodebuild","-destination","build","-showBuildSettings"]})));
        assert!(!local_verification_command(&json!({"command":["xcodebuild","-scheme","build","-showBuildSettings"]})));
        assert!(!local_verification_command(&json!({"command":["git","status"]})));
        assert!(!local_verification_command(&json!({"command":["echo","tests passed"]})));
        assert!(!local_verification_command(&json!({"command":["bash","-lc","echo cargo test"]})));
        assert!(!local_verification_command(&json!({"command":[]})));
    }

    #[test]
    fn local_api_access_mode_instruction_matches_repository_policy() {
        let readonly = local_api_access_mode_instruction(false);
        let full_access = local_api_access_mode_instruction(true);
        assert!(readonly.contains("read-only"));
        assert!(!readonly.contains("Full Access"));
        assert!(full_access.contains("Full Access"));
        assert!(!full_access.contains("read-only"));
    }

    #[test]
    fn local_api_budget_pause_is_explicit_and_keeps_effect_receipt() {
        let events = [json!({"name":"apply_patch","ok":true,"requestId":"effect-123"})];
        let value = local_api_budget_pause("工具调用预算上限", 40, &events);
        assert_eq!(value["incomplete"], true);
        assert_eq!(value["toolActivityCount"], 40);
        assert_eq!(value["toolEvents"][0]["requestId"], "effect-123");
        assert!(value["output"].as_str().unwrap().contains("尚未确认完成"));
    }

    #[test]
    fn local_tool_adapter_matches_provider_catalog_and_effect_gates() {
        let source = include_str!("../resources/forge-local-tool.mjs");
        let adapter_body = source.split_once("const tools = Object.freeze({")
            .expect("direct adapter catalog").1.split_once("\n});")
            .expect("direct adapter catalog end").0;
        let mut adapters = std::collections::BTreeMap::new();
        for line in adapter_body.lines() {
            let line = line.trim().trim_end_matches(',');
            let Some((name, definition)) = line.split_once(": { name: '") else { continue; };
            let (canonical_name, effect) = definition.split_once("', effect: ")
                .expect("adapter entry has canonical tool and effect");
            let effect = effect.strip_suffix(" }").expect("adapter entry end");
            adapters.insert(name.to_string(), (canonical_name.to_string(), effect == "true"));
        }
        let names = |items: &[Value]| items.iter().filter_map(|item|
            item.pointer("/function/name").and_then(Value::as_str).map(str::to_owned)
        ).collect::<std::collections::BTreeSet<_>>();
        let all_catalog = local_tool_catalog(true);
        let all = names(&all_catalog);
        let readonly_catalog = local_tool_catalog(false);
        let readonly = names(&readonly_catalog);
        assert_eq!(adapters.keys().cloned().collect::<std::collections::BTreeSet<_>>(), all,
            "the provider-facing catalog and direct adapter must expose the same tool names");
        for (name, (canonical_name, effect)) in adapters {
            assert!(!canonical_name.is_empty(), "{name} must resolve to a canonical Forge tool");
            assert_eq!(effect, !readonly.contains(&name), "effect grant mismatch for {name}");
        }
        assert!(source.contains("repository-tool-dispatch.ts"));
        assert!(source.contains("callRepositoryTool(controllerHome, tool.name"));
        assert!(source.contains("callProcessTool"), "managed Process controls use their canonical dispatcher");
        assert!(!source.contains("adapters/mcp/"), "local Agent tools must stay below transport adapters");
        assert!(source.contains("capability-registry.ts"), "Forge capability discovery uses the protocol-neutral registry");
        assert!(source.contains("runtime-status-client.ts"), "Forge status uses the protocol-neutral runtime observer");
        assert!(source.contains("requirement-store.ts"), "Forge project context reads canonical semantic stores");
        assert!(source.contains("agent-extension-discovery.ts"), "extension discovery uses the protocol-neutral inventory owner");
    }

    #[test]
    fn local_tool_catalog_exposes_read_only_forge_semantics_without_mutators() {
        let catalog = local_tool_catalog(false);
        let tool = catalog.iter().find(|item|
            item.pointer("/function/name").and_then(Value::as_str) == Some("forge_project")
        ).expect("forge_project tool");
        let operations = tool.pointer("/function/parameters/properties/operation/enum")
            .and_then(Value::as_array).expect("semantic operation enum")
            .iter().filter_map(Value::as_str).collect::<Vec<_>>();
        assert!(operations.contains(&"project_get"));
        assert!(operations.contains(&"requirement_get"));
        assert!(operations.contains(&"autopilot_status"));
        assert!(operations.contains(&"plan_get"));
        assert!(!operations.contains(&"requirement_revise"));
        assert!(!operations.contains(&"autopilot_start"));
        assert!(!operations.contains(&"plan_create"));
    }

    #[test]
    fn local_tool_forge_capability_execution_is_effect_gated_and_request_identity_is_host_owned() {
        let readonly = local_tool_catalog(false);
        assert!(readonly.iter().all(|item|
            item.pointer("/function/name").and_then(Value::as_str) != Some("forge_capability_execute")
        ));
        let full = local_tool_catalog(true);
        let tool = full.iter().find(|item|
            item.pointer("/function/name").and_then(Value::as_str) == Some("forge_capability_execute")
        ).expect("effectful Forge capability tool");
        let properties = tool.pointer("/function/parameters/properties").and_then(Value::as_object)
            .expect("capability schema properties");
        assert!(properties.contains_key("capability_id"));
        assert!(properties.contains_key("action"));
        assert!(properties.contains_key("arguments"));
        let capability_ids = properties.get("capability_id")
            .and_then(|value| value.get("enum")).and_then(Value::as_array)
            .expect("neutralized capability id enum");
        assert_eq!(capability_ids, &vec![Value::String("controller.plugins".to_string())]);
        let actions = properties.get("action")
            .and_then(|value| value.get("enum")).and_then(Value::as_array)
            .expect("neutralized action enum");
        assert!(actions.contains(&Value::String("get".to_string())));
        assert!(actions.contains(&Value::String("install_official".to_string())));
        assert!(!properties.contains_key("request_id"), "request identity is injected by the Client");
        assert!(tool.pointer("/function/description").and_then(Value::as_str)
            .unwrap().contains("forge_context"));
    }

    #[test]
    fn local_tool_catalog_requires_user_grant_for_effects() {
        let readonly = local_tool_catalog(false);
        let names = |items: &[Value]| items.iter().filter_map(|item|
            item.pointer("/function/name").and_then(Value::as_str).map(str::to_owned)
        ).collect::<Vec<_>>();
        let readonly_names = names(&readonly);
        assert!(readonly_names.contains(&"read_file".to_string()));
        assert!(readonly_names.contains(&"search_code".to_string()));
        assert!(readonly_names.contains(&"recall_knowledge".to_string()));
        assert!(readonly_names.contains(&"git_status".to_string()));
        assert!(readonly_names.contains(&"forge_project".to_string()));
        assert!(readonly_names.contains(&"forge_context".to_string()));
        assert!(readonly_names.contains(&"forge_status".to_string()));
        assert!(readonly_names.contains(&"forge_extensions".to_string()));
        assert!(!readonly_names.contains(&"selected_skill_context".to_string()));
        let extension_tool = readonly.iter().find(|item|
            item.pointer("/function/name").and_then(Value::as_str) == Some("forge_extensions")
        ).expect("forge_extensions tool");
        let extension_properties = extension_tool.pointer("/function/parameters/properties")
            .and_then(Value::as_object).expect("forge_extensions properties");
        assert!(!extension_properties.contains_key("selected_skill_ids"),
            "selected Skill content remains Native-client-only");
        assert!(!extension_properties.contains_key("invoked_command"),
            "Command template expansion remains Native-client-only");
        assert!(!extension_properties.contains_key("selected_agent_profile_id"),
            "Agent Profile instructions remain Native-client-only");
        assert!(!readonly_names.contains(&"forge_capability_execute".to_string()));
        assert!(!readonly_names.contains(&"run_command".to_string()));
        assert!(!readonly_names.contains(&"apply_patch".to_string()));
        assert!(!readonly_names.contains(&"process_cancel".to_string()));
        assert!(!readonly_names.contains(&"record_learning".to_string()));
        assert!(!readonly_names.contains(&"memory_feedback".to_string()));
        let with_permission_catalog = local_tool_catalog(true);
        let with_permission = names(&with_permission_catalog);
        assert!(with_permission.contains(&"record_learning".to_string()));
        assert!(with_permission.contains(&"recall_knowledge".to_string()));
        assert!(with_permission.contains(&"memory_feedback".to_string()));
        assert!(with_permission.contains(&"forge_capability_execute".to_string()));
        assert!(with_permission.contains(&"run_command".to_string()));
        assert!(with_permission.contains(&"apply_patch".to_string()));
        assert!(with_permission.contains(&"process_cancel".to_string()));
    }

    #[test]
    fn local_tool_timeout_matches_tool_budget_and_effect_safety() {
        assert_eq!(local_tool_execution_timeout("read_file", &json!({})).as_secs(), 90);
        assert_eq!(local_tool_execution_timeout("run_command", &json!({"timeout_ms":1000})).as_secs(), 61);
        assert_eq!(local_tool_execution_timeout("run_command", &json!({})).as_secs(), 120);
        assert_eq!(local_tool_execution_timeout("run_command", &json!({"timeout_ms":300_000})).as_secs(), 120);
        assert_eq!(local_tool_execution_timeout("apply_patch", &json!({})).as_secs(), 180);
        assert_eq!(local_tool_timeout_error("git_status"), "FORGE_DESKTOP_LOCAL_TOOL_TIMEOUT");
        assert_eq!(local_tool_timeout_error("apply_patch"), "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN");
        assert_eq!(local_tool_timeout_error("forge_capability_execute"), "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN");
        assert_eq!(local_tool_timeout_error("process_cancel"), "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN");
    }

    #[test]
    fn local_tool_failure_phase_distinguishes_unknown_results_from_terminal_failures() {
        assert_eq!(local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"), "unknown");
        assert_eq!(local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN"), "unknown");
        assert_eq!(local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_FAILED"), "unknown");
        assert_eq!(local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_RESULT_TOO_LARGE"), "unknown");
        assert_eq!(local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID"), "unknown");
        assert_eq!(local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE"), "failed");
        assert_eq!(local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_ARGUMENTS_INVALID"), "failed");
        assert_eq!(local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_TIMEOUT"), "failed");
    }

    #[test]
    fn repository_access_policy_is_the_effect_authority() {
        let full = json!({
            "repository":{"repoId":"repo_a"},
            "repositoryPolicy":{"repoId":"repo_a","mode":"full_access"}
        });
        assert!(repository_access_allows_effects(&full, "repo_a"));
        let request = json!({
            "repository":{"repoId":"repo_a"},
            "repositoryPolicy":{"repoId":"repo_a","mode":"request"}
        });
        assert!(!repository_access_allows_effects(&request, "repo_a"));
        assert!(!repository_access_allows_effects(&full, "repo_b"));
    }

    #[test]
    fn managed_credential_metadata_never_contains_secret_material() {
        let row = json!({
            "credentialRef":"cred_fixture",
            "label":"Fixture",
            "endpoint":"https://api.example.com/v1",
            "createdAtMs":1,
            "updatedAtMs":2
        });
        let metadata = managed_credential_metadata(&row, true);
        assert_eq!(metadata.get("credentialRef").and_then(Value::as_str), Some("cred_fixture"));
        assert_eq!(metadata.get("hasSecret").and_then(Value::as_bool), Some(true));
        assert_eq!(metadata.get("credentialMaterialReturned").and_then(Value::as_bool), Some(false));
        let serialized = metadata.to_string();
        assert!(!serialized.contains("apiKey"));
        assert!(!serialized.contains("secretValue"));
        assert!(!serialized.contains("tokenValue"));
    }

    #[test]
    fn local_tool_catalog_has_no_work_context_tool() {
        let catalog = local_tool_catalog(false);
        let names = catalog.iter().filter_map(|tool|
            tool.pointer("/function/name").and_then(Value::as_str)
        ).collect::<Vec<_>>();
        assert!(!names.contains(&"read_work_context"));
    }

    #[test]
    fn api_profile_schema_migrates_single_slot_and_supports_multiple_profiles() {
        let legacy = normalize_local_api_config(json!({
            "provider":"api",
            "endpoint":"https://api.example.com/v1",
            "model":"legacy-model",
            "apiProtocol":"openai"
        })).unwrap();
        assert_eq!(legacy["schemaVersion"], LOCAL_API_CONFIG_SCHEMA_VERSION);
        assert_eq!(legacy["defaultProvider"], "api:legacy-api");
        assert_eq!(legacy["apiProfiles"][0]["id"], "legacy-api");
        assert_eq!(legacy["apiProfiles"][0]["model"], "legacy-model");

        let multi = normalize_local_api_config(json!({
            "schemaVersion":2,
            "defaultProvider":"api:primary",
            "apiProfiles":[
                {
                    "id":"primary","label":"Primary","endpoint":"https://api-one.example.com/v1",
                    "model":"model-a","apiProtocol":"openai"
                },
                {
                    "id":"secondary","label":"Secondary","endpoint":"https://api-two.example.com/v1",
                    "model":"model-b","apiProtocol":"responses"
                }
            ]
        })).unwrap();
        assert_eq!(multi["apiProfiles"].as_array().unwrap().len(),2);
        assert_eq!(api_profile_from_config(&multi,"api:primary").unwrap()["model"],"model-a");
        assert_eq!(api_profile_from_config(&multi,"api:secondary").unwrap()["apiProtocol"],"responses");
        assert!(api_profile_from_config(&multi,"api:missing").is_err());
    }

    #[test]
    fn legacy_codex_default_migrates_to_native_api_provider() {
        assert_eq!(default_local_api_config()["defaultProvider"], "api");
        let migrated = normalize_local_api_config(json!({
            "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
            "defaultProvider": "codex",
            "apiProfiles": []
        })).unwrap();
        assert_eq!(migrated["defaultProvider"], "api");
    }

    #[test]
    fn codex_chatgpt_provider_is_preserved_without_api_profiles() {
        let normalized = normalize_local_api_config(json!({
            "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
            "defaultProvider": "codex_chatgpt",
            "apiProfiles": []
        })).unwrap();
        assert_eq!(normalized["defaultProvider"], "codex_chatgpt");
    }

    #[test]
    fn deleting_managed_credential_clears_all_profile_references_and_default_provider() {
        let mut config = json!({
            "defaultProvider": "api:primary",
            "apiProfiles": [
                { "id": "primary", "credentialRef": "cred_fixture" },
                { "id": "shared", "credentialRef": "cred_fixture" },
                { "id": "openai", "credentialRef": "cred_other" }
            ]
        });
        assert!(clear_managed_credential_references(&mut config, "cred_fixture"));
        assert_eq!(config["defaultProvider"], "api");
        let profiles = config["apiProfiles"].as_array().unwrap();
        assert!(profiles[..2].iter().all(|row| row["credentialRef"].is_null()));
        assert_eq!(profiles[2]["credentialRef"], "cred_other");
        assert!(!clear_managed_credential_references(&mut config, "cred_fixture"));
    }

    #[test]
    fn api_endpoint_readiness_requires_key_only_for_remote_endpoints() {
        assert!(local_api_endpoint_ready("http://127.0.0.1:11434/v1", false));
        assert!(local_api_endpoint_ready("http://[::1]:11434/v1", false));
        assert!(local_api_endpoint_ready("https://api.example.com/v1", true));
        assert!(!local_api_endpoint_ready("https://api.example.com/v1", false));
        assert!(!local_api_endpoint_ready("http://api.example.com/v1", true));
    }

    #[test]
    fn restrict_api_endpoints_to_https_or_loopback_http() {
        assert_eq!(validated_local_api_endpoint("https://api.example.com/v1").unwrap(),
                   "https://api.example.com/v1");
        assert_eq!(validated_local_api_endpoint("http://127.0.0.1:11434/v1").unwrap(),
                   "http://127.0.0.1:11434/v1");
        assert!(validated_local_api_endpoint("http://api.example.com/v1").is_err());
        assert!(validated_local_api_endpoint("https://alice:secret@api.example.com/v1").is_err());
        assert!(validated_local_api_endpoint("https://api.example.com/v1?key=secret").is_err());
        assert!(validated_local_api_endpoint("https://api.example.com/v1#token").is_err());
    }


    #[test]
    fn derives_complete_recovery_mutation_identity_from_status() {
        let status = json!({
            "identity": {
                "host": "machine.test",
                "platform": "darwin",
                "controllerHome": "/tmp/forge-recovery-test/controller",
                "recovery": { "releaseRevision": "recovery-revision" },
                "targetRuntime": { "id": "launchd:forge-runtime:release" }
            }
        });
        let arguments = recovery_mutation_arguments(&status, "test-recovery").expect("identity should derive");
        assert_eq!(arguments.get("expected_host").and_then(Value::as_str), Some("machine.test"));
        assert_eq!(arguments.get("expected_platform").and_then(Value::as_str), Some("darwin"));
        assert_eq!(arguments.get("expected_controller_home").and_then(Value::as_str), Some("/tmp/forge-recovery-test/controller"));
        assert_eq!(arguments.get("expected_recovery_release").and_then(Value::as_str), Some("recovery-revision"));
        assert_eq!(arguments.get("expected_target_runtime").and_then(Value::as_str), Some("launchd:forge-runtime:release"));
        assert!(arguments.get("request_id").and_then(Value::as_str).is_some());
    }

    #[test]
    fn restart_runtime_requires_and_transmits_the_exact_active_authority_fence() {
        let status = json!({
            "running": true,
            "ready": true,
            "snapshot": { "runtimeInstanceId": "runtime-current-12345678" },
            "identity": {
                "host": "machine.test",
                "platform": "darwin",
                "controllerHome": "controller-test-home",
                "recovery": { "releaseRevision": "revision-recovery" },
                "targetRuntime": {
                    "id": "launchd:runtime:release-current",
                    "activeReleaseId": "release-current",
                    "authorityRevision": 990
                }
            }
        });
        let restart = recovery_mutation_arguments(&status, "restart-runtime").expect("fenced restart");
        assert_eq!(restart["expected_active_release_id"], "release-current");
        assert_eq!(restart["expected_authority_revision"], 990);
        assert_eq!(restart["force_healthy_restart"], true);
        assert_eq!(restart["expected_runtime_instance_id"], "runtime-current-12345678");
        let mut stopped_status = status.clone();
        stopped_status["running"] = json!(false);
        stopped_status["ready"] = json!(false);
        let start = recovery_mutation_arguments(&stopped_status, "restart-runtime").expect("start from stopped state");
        assert!(start.get("force_healthy_restart").is_none());
        assert!(start.get("expected_runtime_instance_id").is_none());
        let recovery = recovery_mutation_arguments(&status, "recover-runtime").expect("recovery keeps old schema");
        assert!(recovery.get("force_healthy_restart").is_none());
        assert!(recovery.get("expected_authority_revision").is_none());
        let missing = json!({
            "identity": {
                "host": "machine.test",
                "platform": "darwin",
                "controllerHome": "controller-test-home",
                "recovery": { "releaseRevision": "revision-recovery" },
                "targetRuntime": { "id": "launchd:runtime:release-current" }
            }
        });
        assert_eq!(
            recovery_mutation_arguments(&missing, "restart-runtime").unwrap_err(),
            "FORGE_DESKTOP_RECOVERY_ACTIVE_RELEASE_UNAVAILABLE"
        );
    }
}


#[cfg(test)]
mod semantic_project_bridge_tests {
    use super::*;

    #[test]
    fn semantic_project_text_is_trimmed_bounded_and_typed() {
        assert_eq!(
            optional_project_text(&json!({ "projectId": " project-a " }), "projectId", 32).unwrap(),
            Some("project-a".to_string())
        );
        assert_eq!(optional_project_text(&json!({}), "projectId", 32).unwrap(), None);
        assert_eq!(
            optional_project_text(&json!({ "projectId": 42 }), "projectId", 32).unwrap_err(),
            "FORGE_DESKTOP_projectId_INVALID"
        );
        assert_eq!(
            optional_project_text(&json!({ "projectId": "too-long" }), "projectId", 3).unwrap_err(),
            "FORGE_DESKTOP_projectId_TOO_LONG"
        );
    }

    #[test]
    fn semantic_project_scope_and_pagination_are_explicitly_bounded() {
        assert!(!has_repository_or_project_scope(None, None));
        assert!(has_repository_or_project_scope(Some(&"repo-a".to_string()), None));
        assert!(has_repository_or_project_scope(None, Some(&"project-a".to_string())));
        assert_eq!(
            semantic_project_scope(None, None, "FORGE_DESKTOP_SCOPE_REQUIRED").unwrap_err(),
            "FORGE_DESKTOP_SCOPE_REQUIRED"
        );
        assert_eq!(
            semantic_project_scope(Some("  ".to_string()), Some("repo-a".to_string()), "FORGE_DESKTOP_SCOPE_REQUIRED").unwrap(),
            json!({ "repo_id": "repo-a" })
        );
        assert_eq!(
            semantic_project_scope(Some("project-a".to_string()), None, "FORGE_DESKTOP_SCOPE_REQUIRED").unwrap(),
            json!({ "project_id": "project-a" })
        );
        assert_eq!(project_pagination_value(&json!({}), "limit", 50, 1, 100).unwrap(), 50);
        assert_eq!(project_pagination_value(&json!({ "offset": 10 }), "offset", 0, 0, 100).unwrap(), 10);
        assert!(project_pagination_value(&json!({ "limit": 0 }), "limit", 50, 1, 100).is_err());
        assert!(project_pagination_value(&json!({ "limit": 101 }), "limit", 50, 1, 100).is_err());
    }
}
