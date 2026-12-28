use super::*;

pub(crate) fn local_api_config_path() -> Result<PathBuf, String> {
    let root = dirs::config_dir().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    Ok(root.join("com.moretea.forge.desktop").join("local-api.json"))
}

pub(crate) const LOCAL_API_CONFIG_SCHEMA_VERSION: u64 = 2;
pub(crate) const LOCAL_API_PROFILE_LIMIT: usize = 20;

pub(crate) fn default_local_api_config() -> Value {
    json!({
        "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
        "defaultProvider": "api",
        "apiProfiles": []
    })
}

pub(crate) fn valid_api_profile_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 64
        && value.chars().all(|char| char.is_ascii_alphanumeric() || "._-".contains(char))
}

pub(crate) fn api_provider_id(profile_id: &str) -> String {
    format!("api:{profile_id}")
}

pub(crate) fn api_profile_id(provider: &str) -> Option<&str> {
    provider.strip_prefix("api:").filter(|value| valid_api_profile_id(value))
}

pub(crate) fn clear_managed_credential_references(config: &mut Value, credential_ref: &str) -> bool {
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

pub(crate) fn normalize_api_profile(row: &Value) -> Result<Value, String> {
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
    let auth_optional = row.get("authOptional").and_then(Value::as_bool).unwrap_or(false);
    let available_models: Vec<Value> = {
        let mut seen = std::collections::HashSet::new();
        let mut list = Vec::new();
        if let Some(items) = row.get("availableModels").and_then(Value::as_array) {
            for item in items {
                let Some(m) = item.as_str().map(str::trim) else { continue };
                if m.is_empty() || m.len() > 120 { continue; }
                if seen.insert(m.to_string()) {
                    list.push(Value::String(m.to_string()));
                }
                if list.len() >= 200 { break; }
            }
        }
        list
    };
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
        "authOptional": auth_optional,
        "availableModels": available_models,
    }))
}

pub(crate) fn normalize_local_api_config(value: Value) -> Result<Value, String> {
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

pub(crate) fn local_api_config() -> Result<Value, String> {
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

pub(crate) fn is_local_or_private_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if matches!(h.as_str(), "localhost" | "127.0.0.1" | "::1") || h.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = h.parse::<std::net::Ipv4Addr>() {
        let octets = ip.octets();
        return ip.is_loopback()
            || ip.is_private()
            || (octets[0] == 100 && (64..=127).contains(&octets[1]));
    }
    if let Ok(ip) = h.parse::<std::net::Ipv6Addr>() {
        return ip.is_loopback();
    }
    false
}

pub(crate) fn is_local_or_private_endpoint(endpoint: &str) -> bool {
    reqwest::Url::parse(endpoint.trim())
        .ok()
        .and_then(|u| u.host_str().map(is_local_or_private_host))
        .unwrap_or(false)
}

pub(crate) fn endpoint_origin_key(endpoint: &str) -> Option<String> {
    let url = reqwest::Url::parse(endpoint.trim()).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let scheme = url.scheme().to_ascii_lowercase();
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{scheme}://{host}{port}"))
}

pub(crate) fn validated_local_api_endpoint(endpoint: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(endpoint.trim()).map_err(|_| "FORGE_DESKTOP_API_ENDPOINT_INVALID")?;
    let host = url.host_str().ok_or("FORGE_DESKTOP_API_ENDPOINT_INVALID")?;
    let local_or_private = is_local_or_private_host(host);
    if !(url.scheme() == "https" || (url.scheme() == "http" && local_or_private))
        || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some()
        || endpoint.len() > 500
    {
        return Err("FORGE_DESKTOP_API_ENDPOINT_UNSAFE".into());
    }
    Ok(url.to_string().trim_end_matches('/').to_string())
}


pub(crate) fn managed_api_credential_registry_path() -> Result<PathBuf, String> {
    let root = dirs::config_dir().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    Ok(root.join("com.moretea.forge.desktop").join("credentials.json"))
}

pub(crate) fn load_managed_api_credential_registry() -> Result<Vec<Value>, String> {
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

pub(crate) fn save_managed_api_credential_registry(rows: &[Value]) -> Result<(), String> {
    let _guard = local_json_store_lock()
        .lock()
        .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
    let path = managed_api_credential_registry_path()?;
    let _file_lock = acquire_local_json_file_lock(&path)
        .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
    let parent = path.parent().ok_or("FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
    fs::create_dir_all(parent).map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
            .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
        let temp = unique_atomic_temp_path(&path);
        let mut file = fs::OpenOptions::new().write(true).create_new(true)
            .mode(0o600).open(&temp)
            .map_err(|_| "FORGE_DESKTOP_CREDENTIAL_REGISTRY_WRITE_FAILED")?;
        if file.write_all(json!({"schemaVersion":1,"credentials":rows}).to_string().as_bytes()).is_err()
            || file.sync_all().is_err()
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

pub(crate) fn valid_managed_credential_ref(value: &str) -> bool {
    value.starts_with("cred_") && value.len() <= 96
        && value.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

pub(crate) fn new_managed_credential_ref() -> String {
    let seed = request_id("credential");
    let digest = Sha256::digest(seed.as_bytes());
    format!("cred_{}", hex::encode(&digest[..12]))
}

pub(crate) fn managed_credential_row<'a>(rows: &'a [Value], credential_ref: &str) -> Option<&'a Value> {
    rows.iter().find(|row| row.get("credentialRef").and_then(Value::as_str) == Some(credential_ref))
}

pub(crate) fn read_managed_api_credential_secret(credential_ref: &str) -> Result<Option<String>, String> {
    if !valid_managed_credential_ref(credential_ref) {
        return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into());
    }
    managed_keychain::read(credential_ref)
}

pub(crate) fn write_managed_api_credential_secret(credential_ref: &str, secret: &str) -> Result<(), String> {
    if !valid_managed_credential_ref(credential_ref) || secret.is_empty() || secret.len() > 8192 {
        return Err("FORGE_DESKTOP_CREDENTIAL_SECRET_INVALID".into());
    }
    managed_keychain::write(credential_ref, secret)
}

pub(crate) fn delete_managed_api_credential_secret(credential_ref: &str) -> Result<(), String> {
    if !valid_managed_credential_ref(credential_ref) {
        return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into());
    }
    managed_keychain::delete(credential_ref)
}

#[cfg(target_os = "macos")]
pub(crate) fn credential_from_clipboard() -> Result<String, String> {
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
pub(crate) fn credential_from_clipboard() -> Result<String, String> {
    Err("FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_UNSUPPORTED".into())
}

#[cfg(target_os = "macos")]
pub(crate) fn clear_credential_clipboard() -> Result<(), String> {
    let mut child = Command::new("/usr/bin/pbcopy")
        .stdin(std::process::Stdio::piped())
        .spawn().map_err(|_| "FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_CLEAR_FAILED")?;
    drop(child.stdin.take());
    let status = child.wait().map_err(|_| "FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_CLEAR_FAILED")?;
    if !status.success() { return Err("FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_CLEAR_FAILED".into()); }
    Ok(())
}
#[cfg(not(target_os = "macos"))]
pub(crate) fn clear_credential_clipboard() -> Result<(), String> {
    Err("FORGE_DESKTOP_CREDENTIAL_CLIPBOARD_UNSUPPORTED".into())
}

pub(crate) fn managed_credential_secret_state(credential_ref: &str) -> Result<(bool, &'static str), String> {
    match read_managed_api_credential_secret(credential_ref) {
        Ok(Some(_)) => Ok((true, "ready")),
        Ok(None) => Ok((false, "missing")),
        Err(error) if error == "FORGE_DESKTOP_CREDENTIAL_KEYCHAIN_ACCESS_NOT_TRUSTED" => {
            Ok((false, "access_not_trusted"))
        }
        Err(error) => Err(error),
    }
}

pub(crate) fn managed_credential_metadata(row: &Value, has_secret: bool) -> Value {
    json!({
        "credentialRef":row.get("credentialRef").and_then(Value::as_str).unwrap_or(""),
        "label":row.get("label").and_then(Value::as_str).unwrap_or(""),
        "endpoint":row.get("endpoint").and_then(Value::as_str).unwrap_or(""),
        "backend": if cfg!(target_os = "macos") { "macos-keychain" } else { "unsupported" },
        "hasSecret":has_secret,
        "createdAtMs":row.get("createdAtMs").and_then(Value::as_u64),
        "updatedAtMs":row.get("updatedAtMs").and_then(Value::as_u64),
        "credentialMaterialReturned":false
    })
}

pub(crate) fn validate_provided_credential_secret(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().to_string();
    if normalized.is_empty() || normalized.len() > 8192 || normalized.chars().any(|ch| ch.is_control()) {
        return Err("FORGE_DESKTOP_CREDENTIAL_SECRET_INVALID".into());
    }
    Ok(normalized)
}

pub(crate) fn import_managed_api_credential(endpoint: String, label: Option<String>, direct_secret: Option<String>) -> Result<Value, String> {
    let endpoint = validated_local_api_endpoint(&endpoint)?;
    let label = label.unwrap_or_else(|| endpoint.clone()).trim().to_string();
    if label.is_empty() || label.len() > 120 { return Err("FORGE_DESKTOP_CREDENTIAL_LABEL_INVALID".into()); }
    let from_clipboard = direct_secret.as_deref().map(str::trim).unwrap_or("").is_empty();
    let secret = if let Some(raw) = direct_secret.filter(|v| !v.trim().is_empty()) {
        validate_provided_credential_secret(&raw)?
    } else {
        credential_from_clipboard()?
    };
    let credential_ref = new_managed_credential_ref();
    let write_result = write_managed_api_credential_secret(&credential_ref, &secret);
    let clear_result = if from_clipboard { clear_credential_clipboard() } else { Ok(()) };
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

pub(crate) fn rotate_managed_api_credential(credential_ref: String, direct_secret: Option<String>) -> Result<Value, String> {
    if !valid_managed_credential_ref(&credential_ref) { return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into()); }
    let mut rows = load_managed_api_credential_registry()?;
    let index = rows.iter().position(|row| row.get("credentialRef").and_then(Value::as_str) == Some(credential_ref.as_str()))
        .ok_or("FORGE_DESKTOP_CREDENTIAL_NOT_FOUND")?;
    let previous = read_managed_api_credential_secret(&credential_ref)?;
    let from_clipboard = direct_secret.as_deref().map(str::trim).unwrap_or("").is_empty();
    let secret = if let Some(raw) = direct_secret.filter(|v| !v.trim().is_empty()) {
        validate_provided_credential_secret(&raw)?
    } else {
        credential_from_clipboard()?
    };
    let write_result = write_managed_api_credential_secret(&credential_ref, &secret);
    let clear_result = if from_clipboard { clear_credential_clipboard() } else { Ok(()) };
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

pub(crate) fn managed_credential_record(credential_ref: &str) -> Result<Value, String> {
    if !valid_managed_credential_ref(credential_ref) {
        return Err("FORGE_DESKTOP_CREDENTIAL_REF_INVALID".into());
    }
    let rows = load_managed_api_credential_registry()?;
    managed_credential_row(&rows, credential_ref).cloned()
        .ok_or_else(|| "FORGE_DESKTOP_CREDENTIAL_NOT_FOUND".to_string())
}

pub(crate) fn managed_credential_matches_endpoint(credential_ref: &str, endpoint: &str) -> Result<Value, String> {
    let row = managed_credential_record(credential_ref)?;
    let stored_endpoint = row.get("endpoint").and_then(Value::as_str).unwrap_or("");
    let same_origin = match (endpoint_origin_key(stored_endpoint), endpoint_origin_key(endpoint)) {
        (Some(a), Some(b)) => a == b,
        _ => stored_endpoint == endpoint,
    };
    if !same_origin {
        return Err("FORGE_DESKTOP_CREDENTIAL_ENDPOINT_MISMATCH".into());
    }
    Ok(row)
}

pub(crate) async fn credential_authorization_status(credential_ref: &str, endpoint: &str) -> Result<Value, String> {
    call_runtime_tool("rh_access", json!({
        "operation":"credential_status",
        "credential_ref":credential_ref,
        "endpoint":endpoint,
        "request_id":request_id("credential-status")
    })).await
}

#[tauri::command]
pub(crate) async fn managed_api_credential_control(
    operation: String,
    credential_ref: Option<String>,
    endpoint: Option<String>,
    label: Option<String>,
    confirm_authorization: Option<bool>,
    secret: Option<String>,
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
            import_managed_api_credential(endpoint, label, secret)
        }
        "rotate" => rotate_managed_api_credential(
            credential_ref.ok_or("FORGE_DESKTOP_CREDENTIAL_REF_REQUIRED")?,
            secret,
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
            let initial_rows = load_managed_api_credential_registry()?;
            let row = managed_credential_row(&initial_rows, &credential_ref).cloned()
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
            let latest_rows = load_managed_api_credential_registry()?;
            let next: Vec<Value> = latest_rows.into_iter()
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

pub(crate) fn local_api_endpoint_ready(endpoint: &str, has_key: bool, auth_optional: bool) -> bool {
    let Ok(validated) = validated_local_api_endpoint(endpoint) else { return false; };
    auth_optional || is_local_or_private_endpoint(&validated) || has_key
}

pub(crate) fn api_profile_secret_state(profile: &Value) -> Result<(bool, Value), String> {
    let endpoint = profile.get("endpoint").and_then(Value::as_str).unwrap_or("");
    if let Some(credential_ref) = profile.get("credentialRef").and_then(Value::as_str) {
        managed_credential_matches_endpoint(credential_ref, endpoint)?;
        let (has_secret, state) = managed_credential_secret_state(credential_ref)?;
        return Ok((has_secret, Value::String(state.to_string())));
    }
    Ok((false, Value::Null))
}

pub(crate) fn api_profile_from_config<'a>(config: &'a Value, provider: &str) -> Result<&'a Value, String> {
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

pub(crate) fn api_profile_secret_state_with_registry(
    profile: &Value,
    registry: Option<&[Value]>,
) -> Result<(bool, Value), String> {
    let endpoint = profile.get("endpoint").and_then(Value::as_str).unwrap_or("");
    if let Some(credential_ref) = profile.get("credentialRef").and_then(Value::as_str) {
        if let Some(rows) = registry {
            let row = managed_credential_row(rows, credential_ref)
                .ok_or("FORGE_DESKTOP_CREDENTIAL_NOT_FOUND")?;
            let stored_endpoint = row.get("endpoint").and_then(Value::as_str).unwrap_or("");
            let same_origin = match (endpoint_origin_key(stored_endpoint), endpoint_origin_key(endpoint)) {
                (Some(a), Some(b)) => a == b,
                _ => stored_endpoint == endpoint,
            };
            if !same_origin {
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
pub(crate) fn read_local_api_settings() -> Result<Value, String> {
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
        let auth_optional = profile.get("authOptional").and_then(Value::as_bool).unwrap_or(false);
        let mut row = profile.clone();
        row["hasKey"] = Value::Bool(has_key);
        row["keychainState"] = keychain_state;
        row["authOptional"] = Value::Bool(auth_optional);
        row["endpointReady"] = Value::Bool(local_api_endpoint_ready(
            profile.get("endpoint").and_then(Value::as_str).unwrap_or(""),
            has_key,
            auth_optional,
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
pub(crate) fn persist_local_api_config(normalized: &Value) -> Result<(), String> {
    let _guard = local_json_store_lock()
        .lock()
        .map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    let path = local_api_config_path()?;
    let _file_lock = acquire_local_json_file_lock(&path)
        .map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    let parent = path.parent().ok_or("FORGE_DESKTOP_LOCAL_SETTINGS_DIR_UNAVAILABLE")?;
    fs::create_dir_all(parent).map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
        .map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    use std::io::Write;
    let temp = unique_atomic_temp_path(&path);
    let mut file = fs::OpenOptions::new().write(true).create_new(true)
        .mode(0o600).open(&temp).map_err(|_| "FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED")?;
    if file.write_all(normalized.to_string().as_bytes()).is_err()
        || file.sync_all().is_err()
        || fs::rename(&temp, &path).is_err()
    {
        let _ = fs::remove_file(&temp);
        return Err("FORGE_DESKTOP_LOCAL_SETTINGS_WRITE_FAILED".into());
    }
    Ok(())
}

#[cfg(not(unix))]
pub(crate) fn persist_local_api_config(_normalized: &Value) -> Result<(), String> {
    Err("FORGE_DESKTOP_LOCAL_SETTINGS_UNSUPPORTED".into())
}

#[tauri::command]
pub(crate) fn save_local_api_settings(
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
        let auth_optional = profile.get("authOptional").and_then(Value::as_bool).unwrap_or(false);
        if !local_api_endpoint_ready(
            profile.get("endpoint").and_then(Value::as_str).unwrap_or(""),
            has_key,
            auth_optional,
        ) {
            return Err("FORGE_DESKTOP_API_KEY_MISSING".into());
        }
    }
    persist_local_api_config(&normalized)?;
    read_local_api_settings()
}

pub(crate) async fn list_provider_models(
    provider_id: Option<String>,
    endpoint: Option<String>,
    api_protocol: Option<String>,
    credential_ref: Option<String>,
    api_key: Option<String>,
    auth_optional: Option<bool>,
) -> Result<Value, String> {
    let (resolved_endpoint, resolved_protocol, resolved_cred_ref, resolved_auth_optional) =
        if let Some(pid) = provider_id.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            let config = local_api_config()?;
            let profile = api_profile_from_config(&config, pid)?;
            (
                profile.get("endpoint").and_then(Value::as_str).unwrap_or("").to_string(),
                profile.get("apiProtocol").and_then(Value::as_str).unwrap_or("openai").to_string(),
                profile.get("credentialRef").and_then(Value::as_str).map(str::to_owned),
                profile.get("authOptional").and_then(Value::as_bool).unwrap_or(false),
            )
        } else {
            (
                endpoint.unwrap_or_default(),
                api_protocol.unwrap_or_else(|| "openai".to_string()),
                credential_ref.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
                auth_optional.unwrap_or(false),
            )
        };

    let base_endpoint = validated_local_api_endpoint(&resolved_endpoint)?;
    let endpoint_url = reqwest::Url::parse(&base_endpoint)
        .map_err(|_| "FORGE_DESKTOP_API_ENDPOINT_INVALID")?;
    let local = is_local_or_private_host(endpoint_url.host_str().unwrap_or(""));
    let direct_key = api_key.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned);

    let key = if let Some(k) = direct_key {
        Some(k)
    } else if let Some(cred_ref) = resolved_cred_ref.as_deref().filter(|v| valid_managed_credential_ref(v)) {
        managed_credential_matches_endpoint(cred_ref, &base_endpoint)?;
        read_managed_api_credential_secret(cred_ref)?
    } else if local || resolved_auth_optional {
        None
    } else {
        return Err("FORGE_DESKTOP_API_KEY_MISSING".into());
    };

    let models_url = if resolved_protocol == "anthropic" {
        if base_endpoint.ends_with("/v1") {
            format!("{base_endpoint}/models")
        } else {
            format!("{base_endpoint}/v1/models")
        }
    } else {
        format!("{base_endpoint}/models")
    };

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "FORGE_DESKTOP_API_CLIENT_FAILED".to_string())?;

    let mut req = client.get(&models_url);
    if let Some(ref k) = key {
        if resolved_protocol == "anthropic" {
            req = req.header("x-api-key", k).header("anthropic-version", "2023-06-01");
        } else {
            req = req.bearer_auth(k);
        }
    }

    let resp = req.send().await.map_err(|_| "FORGE_DESKTOP_API_MODELS_FETCH_FAILED".to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("FORGE_DESKTOP_API_MODELS_HTTP_{}", status.as_u16()));
    }
    let body: Value = resp.json().await.map_err(|_| "FORGE_DESKTOP_API_MODELS_INVALID_JSON".to_string())?;

    let mut seen = std::collections::HashSet::new();
    let mut models: Vec<String> = Vec::new();
    let items = body.get("data").and_then(Value::as_array).or_else(|| body.as_array());
    if let Some(items) = items {
        for item in items {
            let Some(id) = item.get("id").and_then(Value::as_str).map(str::trim) else { continue };
            if id.is_empty() || id.len() > 120 { continue; }
            if seen.insert(id.to_string()) {
                models.push(id.to_string());
            }
            if models.len() >= 200 { break; }
        }
    }
    models.sort();
    Ok(json!({ "models": models, "endpoint": models_url, "count": models.len() }))
}

pub(crate) fn run_resolve_managed_credential() -> i32 {
    use std::io::Read;
    let mut raw = Vec::new();
    if std::io::stdin().take(4097).read_to_end(&mut raw).is_err() || raw.len() > 4096 {
        println!("{}", json!({ "ok": false, "code": "FORGE_DESKTOP_CREDENTIAL_INPUT_INVALID" }));
        return 1;
    }
    let payload: Value = match serde_json::from_slice(&raw) {
        Ok(value) => value,
        Err(_) => {
            println!("{}", json!({ "ok": false, "code": "FORGE_DESKTOP_CREDENTIAL_INPUT_INVALID" }));
            return 1;
        }
    };
    let credential_ref = payload
        .get("credentialRef")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let endpoint = payload
        .get("endpoint")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !valid_managed_credential_ref(credential_ref) || endpoint.is_empty() {
        println!("{}", json!({ "ok": false, "code": "FORGE_DESKTOP_CREDENTIAL_REF_INVALID" }));
        return 1;
    }
    let normalized_endpoint = match validated_local_api_endpoint(endpoint) {
        Ok(value) => value,
        Err(code) => {
            println!("{}", json!({ "ok": false, "code": code }));
            return 1;
        }
    };
    if let Err(code) = managed_credential_matches_endpoint(credential_ref, &normalized_endpoint) {
        println!("{}", json!({ "ok": false, "code": code }));
        return 1;
    }
    match read_managed_api_credential_secret(credential_ref) {
        Ok(Some(secret)) if !secret.is_empty() => {
            println!("{}", json!({ "ok": true, "secret": secret }));
            0
        }
        Ok(_) => {
            println!("{}", json!({ "ok": false, "code": "FORGE_DESKTOP_CREDENTIAL_NOT_FOUND" }));
            0
        }
        Err(code) => {
            println!("{}", json!({ "ok": false, "code": code }));
            1
        }
    }
}
