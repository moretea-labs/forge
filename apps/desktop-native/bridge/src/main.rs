#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod native_bridge;
mod local_vault; mod managed_keychain;
mod mcp_client;

mod recovery;
mod semantic_projects;
mod agent_extensions;
mod local_api_config;
mod workflows;
mod brokered_credentials;
mod security_scan;
mod git_tools;
mod bot_tasks;
mod local_tool_harness;
mod llm_stream;
mod llm_stream_receipts;
mod codex_turn;
#[cfg(test)]
mod codex_turn_tests;
mod local_api_turn;

pub(crate) use agent_extensions::*;
pub(crate) use bot_tasks::{attach_bot_requirement_admission, extract_bot_requirement_admission, run_bot_task_tool};
pub(crate) use brokered_credentials::*;
pub(crate) use codex_turn::*;
pub(crate) use git_tools::*;
pub(crate) use llm_stream::*;
pub(crate) use llm_stream_receipts::*;
pub(crate) use local_api_config::*;
pub(crate) use local_api_turn::*;
pub(crate) use local_tool_harness::*;
pub(crate) use recovery::*;
pub(crate) use security_scan::*;
pub(crate) use semantic_projects::*;
pub(crate) use workflows::*;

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
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return false;
    }
    if let (Ok(canonical_path), Ok(canonical_root)) = (fs::canonicalize(path), fs::canonicalize(root)) {
        if !canonical_path.starts_with(&canonical_root) {
            return false;
        }
        if let Ok(meta) = fs::metadata(&canonical_path) {
            if !meta.is_file() && canonical_path != canonical_root {
                return false;
            }
        }
        return true;
    }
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

pub(crate) struct LocalJsonFileLock {
    path: PathBuf,
}

impl Drop for LocalJsonFileLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub(crate) fn acquire_local_json_file_lock(path: &Path) -> Result<LocalJsonFileLock, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "FORGE_DESKTOP_LOCAL_STORE_LOCK_FAILED")?;
    }
    let stem = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("store.json");
    let lock_path = path.with_file_name(format!(".{stem}.lock"));
    for _ in 0..200 {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&lock_path) {
            Ok(_) => return Ok(LocalJsonFileLock { path: lock_path }),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Ok(meta) = fs::metadata(&lock_path) {
                    if let Ok(modified) = meta.modified() {
                        if modified
                            .elapsed()
                            .is_ok_and(|age| age > std::time::Duration::from_secs(30))
                        {
                            let _ = fs::remove_file(&lock_path);
                            continue;
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(_) => return Err("FORGE_DESKTOP_LOCAL_STORE_LOCK_FAILED".into()),
        }
    }
    Err("FORGE_DESKTOP_LOCAL_STORE_LOCK_TIMEOUT".into())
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


fn main() -> std::process::ExitCode {
    let mode = std::env::args().nth(1);
    if mode.as_deref() == Some("--native-api-turn") {
        return std::process::ExitCode::from(native_bridge::run_api_turn().clamp(0, 255) as u8);
    }
    if mode.as_deref() == Some("--native-bridge") {
        return std::process::ExitCode::from(native_bridge::run().clamp(0, 255) as u8);
    }
    if mode.as_deref() == Some("--native-bridge-worker") {
        return std::process::ExitCode::from(native_bridge::run_worker().clamp(0, 255) as u8);
    }
    if mode.as_deref() == Some("--resolve-managed-credential") {
        return std::process::ExitCode::from(
            local_api_config::run_resolve_managed_credential().clamp(0, 255) as u8,
        );
    }
    tauri::Builder::default()
        .manage(LocalApiTurnRegistry::default())
        .invoke_handler(tauri::generate_handler![
            recovery::read_recovery_status,
            recovery::read_recovery_history,
            recovery::verify_recovery_runtime,
            recovery::perform_recovery_action,
            semantic_projects::read_projects,
            semantic_projects::read_project_overview,
            semantic_projects::read_github_project_items,
            semantic_projects::read_project_repository,
            semantic_projects::read_project_requirement_list,
            semantic_projects::read_project_plan_list,
            semantic_projects::read_project_schedules,
            semantic_projects::control_project_schedule,
            semantic_projects::create_project_schedule,
            semantic_projects::update_project_schedule,
            semantic_projects::read_project_plugins,
            git_tools::read_agent_git_diff,
            git_tools::commit_agent_git_files,
            semantic_projects::read_user_requests,
            semantic_projects::control_user_request,
            semantic_projects::records::read_requirement_detail,
            semantic_projects::records::read_plan_detail,
            semantic_projects::records::create_requirement,
            semantic_projects::records::create_plan,
            semantic_projects::records::revise_requirement,
            semantic_projects::records::revise_plan,
            semantic_projects::records::autopilot_control,
            semantic_projects::records::read_project_knowledge,
            local_api_config::read_local_api_settings,
            local_api_config::save_local_api_settings,
            local_api_config::managed_api_credential_control,
            local_api_turn::send_local_api_conversation,
            llm_stream::cancel_local_api_conversation,
            llm_stream::steer_local_api_conversation,
            agent_extensions::read_connection_status,
            agent_extensions::configure_initial_connection,
            agent_extensions::repair_connection,
            agent_extensions::read_agent_profile,
            agent_extensions::read_invoked_agent_command,
            agent_extensions::read_selected_agent_skills,
            agent_extensions::read_agent_extensions,
            agent_extensions::read_plugin_management,
            agent_extensions::read_tool_surface,
            agent_extensions::install_official_plugin
        ])
        .run(tauri::generate_context!())
        .expect("error while running Forge desktop");
    std::process::ExitCode::SUCCESS
}

#[cfg(test)]
mod main_tests;
#[cfg(test)]
mod main_extra_tests;
