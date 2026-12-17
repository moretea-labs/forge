use super::*;

pub(crate) async fn read_event_rules(limit: Option<u64>) -> Result<Value, String> {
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

pub(crate) const BROKERED_CREDENTIALS_SCHEMA_VERSION: u64 = 1;
pub(crate) const BROKERED_CREDENTIALS_MAX_COUNT: usize = 64;

pub(crate) fn brokered_credentials_path() -> Result<PathBuf, String> {
    let root = dirs::config_dir().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    Ok(root
        .join("com.moretea.forge.desktop")
        .join("brokered-credentials.json"))
}

pub(crate) fn valid_brokered_credential_ref(value: &str) -> bool {
    value.starts_with("cred_conn_")
        && value.len() >= 18
        && value.len() <= 96
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

pub(crate) fn new_brokered_credential_ref(origin: &str, protocol: &str, provider: &str) -> String {
    let seed = format!("{}:{origin}:{protocol}:{provider}", request_id("cred-conn"));
    let digest = Sha256::digest(seed.as_bytes());
    format!("cred_conn_{}", hex::encode(&digest[..12]))
}

pub(crate) fn validated_brokered_origin(origin: &str) -> Result<String, String> {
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

pub(crate) fn valid_brokered_protocol(protocol: &str) -> bool {
    matches!(
        protocol,
        "browser_session" | "oauth2" | "api_key" | "imap_smtp" | "local_vault" | "totp"
    )
}

pub(crate) fn valid_brokered_scope(scope: &str) -> bool {
    matches!(
        scope,
        "read" | "draft" | "write" | "publish" | "delete" | "payment"
    )
}

pub(crate) fn is_high_risk_brokered_scope(scope: &str) -> bool {
    matches!(scope, "publish" | "delete" | "payment")
}

pub(crate) fn load_brokered_credentials_from_path(path: &Path) -> Result<Vec<Value>, String> {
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
pub(crate) fn persist_brokered_credentials_to_path(path: &Path, connections: &[Value]) -> Result<(), String> {
    let _guard = local_json_store_lock()
        .lock()
        .map_err(|_| "FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED")?;
    let _file_lock = acquire_local_json_file_lock(path)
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
        .create_new(true)
        .mode(0o600)
        .open(&temp)
        .map_err(|_| "FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED")?;
    let payload = json!({
        "schemaVersion": BROKERED_CREDENTIALS_SCHEMA_VERSION,
        "connections": connections
    });
    if file.write_all(payload.to_string().as_bytes()).is_err()
        || file.sync_all().is_err()
        || fs::rename(&temp, path).is_err()
    {
        let _ = fs::remove_file(&temp);
        return Err("FORGE_DESKTOP_BROKERED_CREDENTIALS_WRITE_FAILED".into());
    }
    Ok(())
}

#[cfg(not(unix))]
pub(crate) fn persist_brokered_credentials_to_path(
    _path: &Path,
    _connections: &[Value],
) -> Result<(), String> {
    Err("FORGE_DESKTOP_BROKERED_CREDENTIALS_UNSUPPORTED".into())
}

pub(crate) fn read_brokered_credentials_from_path(path: &Path) -> Result<Value, String> {
    let connections = load_brokered_credentials_from_path(path)?;
    Ok(json!({
        "schemaVersion": BROKERED_CREDENTIALS_SCHEMA_VERSION,
        "connections": connections,
        "credentialMaterialReturned": false
    }))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enroll_brokered_credential_to_path(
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

pub(crate) fn refresh_brokered_credential_in_path(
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

pub(crate) fn revoke_brokered_credential_in_path(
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

pub(crate) fn read_brokered_credentials() -> Result<Value, String> {
    let path = brokered_credentials_path()?;
    read_brokered_credentials_from_path(&path)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enroll_brokered_credential(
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

pub(crate) fn refresh_brokered_credential(
    credential_ref: String,
    ttl_days: Option<u64>,
) -> Result<Value, String> {
    let path = brokered_credentials_path()?;
    refresh_brokered_credential_in_path(&path, credential_ref, ttl_days)
}

pub(crate) fn revoke_brokered_credential(
    credential_ref: String,
    reason: Option<String>,
) -> Result<Value, String> {
    let path = brokered_credentials_path()?;
    revoke_brokered_credential_in_path(&path, credential_ref, reason)
}
