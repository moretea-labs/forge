use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const MCP_PROTOCOL_VERSION: &str = "2025-11-25";
const MCP_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MCP_DEFAULT_REQUEST_TIMEOUT_SECS: u64 = 90;
const MCP_MAX_REQUEST_TIMEOUT_SECS: u64 = 135;
const MCP_REQUEST_TIMEOUT_HEADROOM_MS: u64 = 10_000;
const MCP_ERROR_DETAIL_MAX_CHARS: usize = 512;
static REQUEST_ID_SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) fn request_id(prefix: &str) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let seq = REQUEST_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!(
        "forge-desktop-{prefix}-{}-{millis}-{seq}",
        std::process::id()
    )
}

pub(crate) fn parse_mcp_payload(
    body: &str,
    content_type: &str,
    error_prefix: &str,
) -> Result<Value, String> {
    if content_type
        .to_ascii_lowercase()
        .contains("text/event-stream")
    {
        let mut last_valid: Option<Value> = None;
        let mut event_data_lines: Vec<&str> = Vec::new();
        let flush_event = |lines: &mut Vec<&str>| -> Option<Value> {
            if lines.is_empty() {
                return None;
            }
            let joined = lines.join("\n");
            lines.clear();
            let trimmed = joined.trim();
            if trimmed.is_empty() || trimmed == "[DONE]" {
                return None;
            }
            serde_json::from_str::<Value>(trimmed).ok()
        };

        for raw_line in body.lines() {
            let line = raw_line.trim_end_matches('\r');
            if line.is_empty() {
                if let Some(val) = flush_event(&mut event_data_lines) {
                    if val.get("result").is_some() || val.get("error").is_some() {
                        return Ok(val);
                    }
                    last_valid = Some(val);
                }
            } else if let Some(rest) = line.strip_prefix("data:") {
                event_data_lines.push(rest.trim_start());
            }
        }
        if let Some(val) = flush_event(&mut event_data_lines) {
            if val.get("result").is_some() || val.get("error").is_some() {
                return Ok(val);
            }
            last_valid = Some(val);
        }
        return last_valid.ok_or_else(|| format!("{error_prefix}_RESPONSE_INVALID"));
    }

    serde_json::from_str(body.trim()).map_err(|_| format!("{error_prefix}_RESPONSE_INVALID"))
}

async fn read_mcp_payload(
    mut response: reqwest::Response,
    error_prefix: &str,
) -> Result<Value, String> {
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let mut payload = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| format!("{error_prefix}_RESPONSE_INVALID"))?
    {
        if payload.len().saturating_add(chunk.len()) > MCP_MAX_RESPONSE_BYTES {
            return Err(format!("{error_prefix}_RESPONSE_TOO_LARGE"));
        }
        payload.extend_from_slice(&chunk);
    }
    let body =
        std::str::from_utf8(&payload).map_err(|_| format!("{error_prefix}_RESPONSE_INVALID"))?;
    parse_mcp_payload(body, &content_type, error_prefix)
}

pub(crate) fn is_idempotent_mcp_call(name: &str, arguments: &Value) -> bool {
    match name {
        "repository_list"
        | "repository_get"
        | "read_repository_file"
        | "rh_status"
        | "rh_context"
        | "result_read"
        | "result_search"
        | "process_get"
        | "process_logs"
        | "process_wait"
        | "runtime_cleanup_preview"
        | "recovery_status"
        | "recovery_verify" => true,
        "rh_inbox" => arguments.get("operation").and_then(Value::as_str) == Some("list"),
        "rh_access" => matches!(
            arguments.get("operation").and_then(Value::as_str),
            Some("status" | "credential_status" | "get")
        ),
        "plugin_action_execute" => matches!(
            arguments.get("action_id").and_then(Value::as_str),
            Some("list_plugins" | "list_capability_authorizations" | "get_plugin" | "status")
        ),
        "capability_execute" => {
            let cap = arguments
                .get("capability_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            let action = arguments
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("");
            matches!(
                action,
                "list"
                    | "get"
                    | "status"
                    | "diff"
                    | "overview"
                    | "catalog"
                    | "subsystem_ui"
                    | "requirement_list"
                    | "requirement_get"
                    | "requirement_manifest"
                    | "plan_list"
                    | "plan_get"
                    | "project_list"
                    | "project_get"
                    | "project_resolve"
                    | "autopilot_status"
                    | "autopilot_statuses"
                    | "list_schedules"
                    | "list_plugins"
                    | "list_event_rules"
                    | "get_config"
            ) || (cap == "controller.cognition" && matches!(action, "get" | "recall" | "audit"))
                || (cap == "controller.extensions"
                    && matches!(
                        action,
                        "list_mcp_servers"
                            | "list_mcp_tools"
                            | "probe_mcp_server"
                            | "query_subsystem"
                    ))
        }
        _ => false,
    }
}

pub(crate) fn resolve_mcp_request_timeout(arguments: &Value) -> std::time::Duration {
    let default_ms = MCP_DEFAULT_REQUEST_TIMEOUT_SECS * 1_000;
    let max_ms = MCP_MAX_REQUEST_TIMEOUT_SECS * 1_000;
    let requested_ms = [
        "/arguments/timeoutMs",
        "/arguments/timeout_ms",
        "/timeoutMs",
        "/timeout_ms",
        "/wait_ms",
        "/arguments/wait_ms",
    ]
    .iter()
    .find_map(|pointer| arguments.pointer(pointer).and_then(Value::as_u64));
    match requested_ms {
        Some(ms) => {
            let with_headroom = ms.saturating_add(MCP_REQUEST_TIMEOUT_HEADROOM_MS);
            std::time::Duration::from_millis(with_headroom.clamp(default_ms, max_ms))
        }
        None => std::time::Duration::from_secs(MCP_DEFAULT_REQUEST_TIMEOUT_SECS),
    }
}

fn extract_content_text(value: &Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        let trimmed = text.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    let items = value.as_array()?;
    let mut parts = Vec::new();
    for item in items {
        let text = if let Some(raw) = item.as_str() {
            Some(raw)
        } else if matches!(item.get("type").and_then(Value::as_str), None | Some("text")) {
            item.get("text").and_then(Value::as_str)
        } else {
            None
        };
        if let Some(trimmed) = text.map(str::trim).filter(|s| !s.is_empty()) {
            parts.push(trimmed);
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("; "))
    }
}

fn bound_diagnostic_text(raw: &str, max_chars: usize) -> String {
    let normalized = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = normalized.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}...")
    } else {
        prefix
    }
}

pub(crate) fn extract_mcp_error_detail(result: &Value, error_prefix: &str) -> String {
    if let Some(code) = result
        .pointer("/structuredContent/error/code")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
    {
        return code.to_string();
    }

    let detail = result
        .pointer("/structuredContent/content")
        .and_then(extract_content_text)
        .or_else(|| {
            result
                .pointer("/structuredContent/error/message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .or_else(|| {
            result
                .pointer("/structuredContent/message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .or_else(|| result.get("content").and_then(extract_content_text))
        .map(|text| bound_diagnostic_text(&text, MCP_ERROR_DETAIL_MAX_CHARS))
        .filter(|text| !text.is_empty());

    let server_id = result
        .pointer("/structuredContent/id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let tool_name = result
        .pointer("/structuredContent/toolName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target = match (server_id, tool_name) {
        (Some(id), Some(tool)) => Some(format!("{id}.{tool}")),
        (Some(id), None) => Some(id.to_string()),
        (None, Some(tool)) => Some(tool.to_string()),
        (None, None) => None,
    };

    match (target, detail) {
        (Some(ctx), Some(msg)) => format!("{error_prefix}_TOOL_FAILED ({ctx}): {msg}"),
        (None, Some(msg)) => format!("{error_prefix}_TOOL_FAILED: {msg}"),
        (Some(ctx), None) => format!("{error_prefix}_TOOL_FAILED ({ctx})"),
        (None, None) => format!("{error_prefix}_TOOL_FAILED"),
    }
}

struct PooledMcpSession {
    session_id: String,
    protocol_version: String,
    last_used: std::time::Instant,
}

const MCP_SESSION_POOL_TTL: std::time::Duration = std::time::Duration::from_secs(600);

fn shared_mcp_http_client(error_prefix: &str) -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(MCP_MAX_REQUEST_TIMEOUT_SECS))
                .redirect(reqwest::redirect::Policy::none())
                .pool_max_idle_per_host(12)
                .build()
                .map_err(|_| "MCP_CLIENT_FAILED".to_string())
        })
        .as_ref()
        .map_err(|_| format!("{error_prefix}_CLIENT_FAILED"))
}

fn mcp_session_pool() -> &'static tokio::sync::Mutex<HashMap<String, PooledMcpSession>> {
    static POOL: OnceLock<tokio::sync::Mutex<HashMap<String, PooledMcpSession>>> = OnceLock::new();
    POOL.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

fn mcp_handshake_locks() -> &'static tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>
{
    static LOCKS: OnceLock<tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    LOCKS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

async fn handshake_lock_for(pool_key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut map = mcp_handshake_locks().lock().await;
    if map.len() > 32 {
        map.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    map.entry(pool_key.to_string())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn mcp_pool_key(endpoint: &str, token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(endpoint.as_bytes());
    hasher.update(b"\n");
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

fn build_mcp_post(
    client: &reqwest::Client,
    endpoint: &str,
    token: &str,
    body: Value,
    version: &str,
    session: Option<&str>,
) -> reqwest::RequestBuilder {
    let mut request = client
        .post(endpoint)
        .bearer_auth(token)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", version)
        .json(&body);
    if let Some(session) = session {
        request = request.header("Mcp-Session-Id", session);
    }
    request
}

enum McpCallFailure {
    SessionInvalid,
    Other(String),
}

async fn handshake_mcp_session(
    client: &reqwest::Client,
    endpoint: &str,
    token: &str,
    error_prefix: &str,
) -> Result<(Option<String>, String), String> {
    let initialized = build_mcp_post(
        client,
        endpoint,
        token,
        json!({
            "jsonrpc": "2.0",
            "id": request_id("mcp-init"),
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "forge-desktop", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
        MCP_PROTOCOL_VERSION,
        None,
    )
    .send()
    .await
    .map_err(|_| format!("{error_prefix}_UNREACHABLE"))?;

    let session_id = initialized
        .headers()
        .get("mcp-session-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let initialized_status = initialized.status();
    if !initialized_status.is_success() {
        return Err(format!(
            "{error_prefix}_HTTP_{}",
            initialized_status.as_u16()
        ));
    }
    let reply = read_mcp_payload(initialized, error_prefix).await?;
    if let Some(error) = reply.get("error") {
        return Err(format!(
            "{error_prefix}_INITIALIZE_RPC_ERROR:{}",
            error
                .get("code")
                .and_then(Value::as_i64)
                .unwrap_or_default()
        ));
    }
    let negotiated_version = reply
        .pointer("/result/protocolVersion")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{error_prefix}_PROTOCOL_VERSION_MISSING"))?
        .to_string();
    if !matches!(negotiated_version.as_str(), "2025-11-25" | "2025-06-18") {
        return Err(format!("{error_prefix}_PROTOCOL_VERSION_UNSUPPORTED"));
    }
    let notified = build_mcp_post(
        client,
        endpoint,
        token,
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
        &negotiated_version,
        session_id.as_deref(),
    )
    .send()
    .await
    .map_err(|_| format!("{error_prefix}_UNREACHABLE"))?;
    let notified_status = notified.status();
    let _ = notified.bytes().await;
    if !notified_status.is_success() {
        return Err(format!(
            "{error_prefix}_INITIALIZED_HTTP_{}",
            notified_status.as_u16()
        ));
    }
    Ok((session_id, negotiated_version))
}

async fn invoke_mcp_tools_call(
    client: &reqwest::Client,
    endpoint: &str,
    token: &str,
    name: &str,
    arguments: &Value,
    version: &str,
    session_id: Option<&str>,
    error_prefix: &str,
    allow_session_retry: bool,
    idempotent: bool,
) -> Result<Value, McpCallFailure> {
    let response = build_mcp_post(
        client,
        endpoint,
        token,
        json!({
            "jsonrpc": "2.0",
            "id": request_id("mcp-tool"),
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        }),
        version,
        session_id,
    )
    .timeout(resolve_mcp_request_timeout(arguments))
    .send()
    .await
    .map_err(|err| {
        // Never replay non-idempotent writes or timed-out calls on transport failure.
        if allow_session_retry && idempotent && !err.is_timeout() && err.is_connect() {
            McpCallFailure::SessionInvalid
        } else if err.is_timeout() {
            McpCallFailure::Other(format!("{error_prefix}_TIMEOUT"))
        } else {
            McpCallFailure::Other(format!("{error_prefix}_UNREACHABLE"))
        }
    })?;

    let status = response.status();
    // Only 404/410 indicate an expired/unknown MCP session; never treat 401/403 as session retry.
    if allow_session_retry && matches!(status.as_u16(), 404 | 410) {
        let _ = response.bytes().await;
        return Err(McpCallFailure::SessionInvalid);
    }
    if !status.is_success() {
        let _ = response.bytes().await;
        return Err(McpCallFailure::Other(format!(
            "{error_prefix}_HTTP_{}",
            status.as_u16()
        )));
    }
    let rpc = read_mcp_payload(response, error_prefix)
        .await
        .map_err(McpCallFailure::Other)?;
    if let Some(error) = rpc.get("error") {
        let code = error
            .get("code")
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        if allow_session_retry && message.contains("session") {
            return Err(McpCallFailure::SessionInvalid);
        }
        return Err(McpCallFailure::Other(format!(
            "{error_prefix}_RPC_ERROR:{code}"
        )));
    }
    let result = rpc
        .get("result")
        .ok_or_else(|| McpCallFailure::Other(format!("{error_prefix}_RESULT_MISSING")))?;
    if result.get("isError").and_then(Value::as_bool) == Some(true) {
        return Err(McpCallFailure::Other(extract_mcp_error_detail(
            result,
            error_prefix,
        )));
    }
    if let Some(structured) = result.get("structuredContent") {
        return Ok(structured.clone());
    }
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.get("type").and_then(Value::as_str) == Some("text"))
        })
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
        .ok_or_else(|| {
            McpCallFailure::Other(format!("{error_prefix}_STRUCTURED_CONTENT_MISSING"))
        })?;
    serde_json::from_str(text)
        .map_err(|_| McpCallFailure::Other(format!("{error_prefix}_TOOL_RESULT_INVALID")))
}

async fn lookup_pooled_session(pool_key: &str) -> Option<(String, String)> {
    let mut pool = mcp_session_pool().lock().await;
    if let Some(entry) = pool.get(pool_key) {
        if entry.last_used.elapsed() < MCP_SESSION_POOL_TTL {
            return Some((entry.session_id.clone(), entry.protocol_version.clone()));
        }
        pool.remove(pool_key);
    }
    None
}

async fn ensure_pooled_session(
    client: &reqwest::Client,
    endpoint: &str,
    token: &str,
    pool_key: &str,
    error_prefix: &str,
) -> Result<(Option<String>, String), String> {
    let lock = handshake_lock_for(pool_key).await;
    let _guard = lock.lock().await;
    if let Some((sid, version)) = lookup_pooled_session(pool_key).await {
        return Ok((Some(sid), version));
    }
    let (session_id, negotiated_version) =
        handshake_mcp_session(client, endpoint, token, error_prefix).await?;
    if let Some(ref sid) = session_id {
        let mut pool = mcp_session_pool().lock().await;
        pool.retain(|_, entry| entry.last_used.elapsed() < MCP_SESSION_POOL_TTL);
        pool.insert(
            pool_key.to_string(),
            PooledMcpSession {
                session_id: sid.clone(),
                protocol_version: negotiated_version.clone(),
                last_used: std::time::Instant::now(),
            },
        );
    }
    Ok((session_id, negotiated_version))
}

pub(crate) async fn call_mcp_tool(
    endpoint: &str,
    token: &str,
    name: &str,
    arguments: Value,
    error_prefix: &str,
) -> Result<Value, String> {
    let client = shared_mcp_http_client(error_prefix)?;
    let pool_key = mcp_pool_key(endpoint, token);
    let idempotent = is_idempotent_mcp_call(name, &arguments);

    if let Some((session_id, version)) = lookup_pooled_session(&pool_key).await {
        match invoke_mcp_tools_call(
            client,
            endpoint,
            token,
            name,
            &arguments,
            &version,
            Some(&session_id),
            error_prefix,
            true,
            idempotent,
        )
        .await
        {
            Ok(result) => {
                let mut pool = mcp_session_pool().lock().await;
                if let Some(entry) = pool.get_mut(&pool_key) {
                    if entry.session_id == session_id {
                        entry.last_used = std::time::Instant::now();
                    }
                }
                return Ok(result);
            }
            Err(McpCallFailure::Other(err)) => return Err(err),
            Err(McpCallFailure::SessionInvalid) => {
                let mut pool = mcp_session_pool().lock().await;
                if pool
                    .get(&pool_key)
                    .is_some_and(|entry| entry.session_id == session_id)
                {
                    pool.remove(&pool_key);
                }
            }
        }
    }

    let (session_id, negotiated_version) =
        ensure_pooled_session(client, endpoint, token, &pool_key, error_prefix).await?;

    invoke_mcp_tools_call(
        client,
        endpoint,
        token,
        name,
        &arguments,
        &negotiated_version,
        session_id.as_deref(),
        error_prefix,
        false,
        idempotent,
    )
    .await
    .map_err(|failure| match failure {
        McpCallFailure::SessionInvalid => format!("{error_prefix}_SESSION_INVALID"),
        McpCallFailure::Other(err) => err,
    })
}
