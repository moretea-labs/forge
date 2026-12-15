use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    time::{SystemTime, UNIX_EPOCH},
};

pub(crate) const MCP_PROTOCOL_VERSION: &str = "2025-11-25";

pub(crate) fn request_id(prefix: &str) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    format!("forge-desktop-{prefix}-{}-{millis}", std::process::id())
}

pub(crate) fn parse_mcp_payload(
    body: &str,
    content_type: &str,
    error_prefix: &str,
) -> Result<Value, String> {
    let source = if content_type.contains("text/event-stream") {
        body.lines()
            .filter_map(|line| line.strip_prefix("data:").map(str::trim))
            .find(|data| !data.is_empty() && *data != "[DONE]")
            .ok_or_else(|| format!("{error_prefix}_RESPONSE_INVALID"))?
    } else {
        body.trim()
    };
    serde_json::from_str(source).map_err(|_| format!("{error_prefix}_RESPONSE_INVALID"))
}

async fn read_mcp_payload(
    response: reqwest::Response,
    error_prefix: &str,
) -> Result<Value, String> {
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let payload = response
        .bytes()
        .await
        .map_err(|_| format!("{error_prefix}_RESPONSE_INVALID"))?;
    if payload.len() > 8 * 1024 * 1024 {
        return Err(format!("{error_prefix}_RESPONSE_TOO_LARGE"));
    }
    let body =
        std::str::from_utf8(&payload).map_err(|_| format!("{error_prefix}_RESPONSE_INVALID"))?;
    parse_mcp_payload(body, &content_type, error_prefix)
}

struct PooledMcpSession {
    session_id: String,
    protocol_version: String,
    last_used: std::time::Instant,
}

const MCP_SESSION_POOL_TTL: std::time::Duration = std::time::Duration::from_secs(600);

fn shared_mcp_http_client(error_prefix: &str) -> Result<&'static reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(90))
                .redirect(reqwest::redirect::Policy::none())
                .pool_max_idle_per_host(8)
                .build()
                .map_err(|_| "MCP_CLIENT_FAILED".to_string())
        })
        .as_ref()
        .map_err(|_| format!("{error_prefix}_CLIENT_FAILED"))
}

fn mcp_session_pool() -> &'static tokio::sync::Mutex<HashMap<String, PooledMcpSession>> {
    static POOL: std::sync::OnceLock<tokio::sync::Mutex<HashMap<String, PooledMcpSession>>> =
        std::sync::OnceLock::new();
    POOL.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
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
    if !notified.status().is_success() {
        return Err(format!(
            "{error_prefix}_INITIALIZED_HTTP_{}",
            notified.status().as_u16()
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
    .timeout(std::time::Duration::from_secs(90))
    .send()
    .await
    .map_err(|_| {
        if allow_session_retry {
            McpCallFailure::SessionInvalid
        } else {
            McpCallFailure::Other(format!("{error_prefix}_UNREACHABLE"))
        }
    })?;

    let status = response.status();
    if allow_session_retry && matches!(status.as_u16(), 401 | 403 | 404 | 410) {
        return Err(McpCallFailure::SessionInvalid);
    }
    if !status.is_success() {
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
        if let Some(code) = result
            .pointer("/structuredContent/error/code")
            .and_then(Value::as_str)
        {
            return Err(McpCallFailure::Other(code.to_string()));
        }
        return Err(McpCallFailure::Other(format!("{error_prefix}_TOOL_FAILED")));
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

pub(crate) async fn call_mcp_tool(
    endpoint: &str,
    token: &str,
    name: &str,
    arguments: Value,
    error_prefix: &str,
) -> Result<Value, String> {
    let client = shared_mcp_http_client(error_prefix)?;
    let pool_key = mcp_pool_key(endpoint, token);

    let cached = {
        let mut pool = mcp_session_pool().lock().await;
        if let Some(entry) = pool.get(&pool_key) {
            if entry.last_used.elapsed() < MCP_SESSION_POOL_TTL {
                Some((entry.session_id.clone(), entry.protocol_version.clone()))
            } else {
                pool.remove(&pool_key);
                None
            }
        } else {
            None
        }
    };

    if let Some((session_id, version)) = cached {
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
        handshake_mcp_session(client, endpoint, token, error_prefix).await?;
    if let Some(ref sid) = session_id {
        let mut pool = mcp_session_pool().lock().await;
        pool.insert(
            pool_key,
            PooledMcpSession {
                session_id: sid.clone(),
                protocol_version: negotiated_version.clone(),
                last_used: std::time::Instant::now(),
            },
        );
    }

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
    )
    .await
    .map_err(|failure| match failure {
        McpCallFailure::SessionInvalid => format!("{error_prefix}_SESSION_INVALID"),
        McpCallFailure::Other(err) => err,
    })
}
