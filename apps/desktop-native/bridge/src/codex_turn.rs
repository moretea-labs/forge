use super::*;

pub(crate) fn resolve_codex_executable() -> Result<String, String> {
    if let Ok(explicit) = env::var("FORGE_CODEX_EXECUTABLE") {
        let trimmed = explicit.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    static CODEX_BIN_CACHE: std::sync::OnceLock<
        std::sync::Mutex<Option<(String, std::time::Instant)>>,
    > = std::sync::OnceLock::new();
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

pub(crate) fn enriched_codex_path(codex_bin: &str) -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && !dirs.iter().any(|d| d == &p) {
            dirs.push(p);
        }
    };
    if let Some(parent) = Path::new(codex_bin).parent() {
        push_unique(parent.to_path_buf());
    }
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            push_unique(dir);
        }
    }
    for fallback in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
    ] {
        push_unique(PathBuf::from(fallback));
    }
    if let Ok(home) = env::var("HOME") {
        let home_dir = PathBuf::from(home);
        for rel in [
            ".volta/bin",
            ".npm-global/bin",
            ".local/bin",
            ".bun/bin",
            ".cargo/bin",
        ] {
            push_unique(home_dir.join(rel));
        }
    }
    env::join_paths(dirs)
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|_| "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin".to_string())
}

pub(crate) async fn read_codex_chatgpt_status() -> Result<Value, String> {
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
                "models": [],
                "defaultModel": Value::Null,
            }));
        }
    };
    let codex_path = enriched_codex_path(&codex_bin);
    let mut cli_signed_in = false;
    let mut status_cmd = tokio::process::Command::new(&codex_bin);
    status_cmd
        .args(["-c", "forced_login_method=\"chatgpt\"", "login", "status"])
        .env("PATH", &codex_path)
        .env_remove("OPENAI_API_KEY")
        .env_remove("OPENAI_BASE_URL")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Ok(Ok(output)) =
        tokio::time::timeout(std::time::Duration::from_secs(5), status_cmd.output()).await
    {
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let lower = combined.to_ascii_lowercase();
        if output.status.success() && lower.contains("logged in using chatgpt") {
            cli_signed_in = true;
        } else if lower.contains("not logged in") || !output.status.success() {
            return Ok(json!({
                "installed": true,
                "signedIn": false,
                "accountType": Value::Null,
                "email": Value::Null,
                "planType": Value::Null,
                "executable": codex_bin,
                "models": [],
                "defaultModel": Value::Null,
            }));
        }
    }
    let mut cmd = tokio::process::Command::new(&codex_bin);
    cmd.args([
        "-c",
        "forced_login_method=\"chatgpt\"",
        "-c",
        "mcp_servers={}",
        "app-server",
        "--listen",
        "stdio://",
    ])
    .env("PATH", &codex_path)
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
                "models": [],
                "defaultModel": Value::Null,
            }));
        }
    };
    let mut stdin = child
        .stdin
        .take()
        .ok_or("FORGE_DESKTOP_CODEX_PIPE_FAILED")?;
    let stdout = child
        .stdout
        .take()
        .ok_or("FORGE_DESKTOP_CODEX_PIPE_FAILED")?;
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
        stdin
            .write_all(format!("{init}\n").as_bytes())
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        stdin
            .flush()
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        loop {
            let Some(line) = lines
                .next_line()
                .await
                .map_err(|_| "FORGE_DESKTOP_CODEX_READ_FAILED")?
            else {
                return Err("FORGE_DESKTOP_CODEX_DISCONNECTED".to_string());
            };
            if line.trim().is_empty() {
                continue;
            }
            let msg: Value =
                serde_json::from_str(&line).map_err(|_| "FORGE_DESKTOP_CODEX_PROTOCOL_INVALID")?;
            if msg.get("id").and_then(Value::as_u64) == Some(1) && msg.get("method").is_none() {
                if msg.get("error").is_some() {
                    return Err("FORGE_DESKTOP_CODEX_INIT_REJECTED".into());
                }
                break;
            }
        }
        let inited = serde_json::to_string(&json!({ "method": "initialized" }))
            .map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
        stdin
            .write_all(format!("{inited}\n").as_bytes())
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        let acct_req = serde_json::to_string(&json!({
            "id": 2,
            "method": "account/read",
            "params": { "refreshToken": false }
        }))
        .map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
        stdin
            .write_all(format!("{acct_req}\n").as_bytes())
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        stdin
            .flush()
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        loop {
            let Some(line) = lines
                .next_line()
                .await
                .map_err(|_| "FORGE_DESKTOP_CODEX_READ_FAILED")?
            else {
                return Err("FORGE_DESKTOP_CODEX_DISCONNECTED".to_string());
            };
            if line.trim().is_empty() {
                continue;
            }
            let msg: Value =
                serde_json::from_str(&line).map_err(|_| "FORGE_DESKTOP_CODEX_PROTOCOL_INVALID")?;
            if msg.get("id").and_then(Value::as_u64) == Some(2) && msg.get("method").is_none() {
                let account = msg
                    .pointer("/result/account")
                    .cloned()
                    .unwrap_or(Value::Null);
                let acct_type = account
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let email = account
                    .get("email")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let plan_type = account
                    .get("planType")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let signed_in = acct_type.as_deref() == Some("chatgpt");
                let mut models_out: Vec<Value> = Vec::new();
                let mut default_model: Option<String> = None;
                if signed_in {
                    if let Ok(list_req) = serde_json::to_string(&json!({
                        "id": 3,
                        "method": "model/list",
                        "params": { "limit": 50 }
                    })) {
                        if stdin
                            .write_all(format!("{list_req}\n").as_bytes())
                            .await
                            .is_ok()
                            && stdin.flush().await.is_ok()
                        {
                            while let Ok(Some(ml_line)) = lines.next_line().await {
                                if ml_line.trim().is_empty() {
                                    continue;
                                }
                                let Ok(ml_msg) = serde_json::from_str::<Value>(&ml_line) else {
                                    continue;
                                };
                                if ml_msg.get("id").and_then(Value::as_u64) == Some(3)
                                    && ml_msg.get("method").is_none()
                                {
                                    if let Some(items) =
                                        ml_msg.pointer("/result/data").and_then(Value::as_array)
                                    {
                                        for item in items {
                                            let Some(id) = item
                                                .get("id")
                                                .or_else(|| item.get("model"))
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|s| !s.is_empty())
                                            else {
                                                continue;
                                            };
                                            let display_name = item
                                                .get("displayName")
                                                .or_else(|| item.get("name"))
                                                .and_then(Value::as_str)
                                                .map(str::trim)
                                                .filter(|s| !s.is_empty())
                                                .unwrap_or(id);
                                            let is_default =
                                                item.get("isDefault").and_then(Value::as_bool)
                                                    == Some(true);
                                            if is_default && default_model.is_none() {
                                                default_model = Some(id.to_string());
                                            }
                                            models_out.push(json!({
                                                "id": id,
                                                "displayName": display_name,
                                                "isDefault": is_default,
                                            }));
                                        }
                                        if default_model.is_none() {
                                            default_model = models_out
                                                .first()
                                                .and_then(|m| m.get("id"))
                                                .and_then(Value::as_str)
                                                .map(str::to_string);
                                        }
                                    }
                                    break;
                                }
                            }
                        }
                    }
                }
                return Ok(json!({
                    "installed": true,
                    "signedIn": signed_in,
                    "accountType": acct_type,
                    "email": email,
                    "planType": plan_type,
                    "executable": codex_bin,
                    "models": models_out,
                    "defaultModel": default_model,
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
            "models": [],
            "defaultModel": Value::Null,
        })),
        Ok(Err(err)) => Err(err),
        Err(_) => Err("FORGE_DESKTOP_CODEX_STATUS_TIMEOUT".to_string()),
    }
}

pub(crate) struct WarmCodexAppServer {
    pub(crate) codex_bin: String,
    pub(crate) child: tokio::process::Child,
    pub(crate) stdin: tokio::process::ChildStdin,
    pub(crate) lines: tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>,
    pub(crate) sequence: u64,
    pub(crate) default_model: Option<String>,
    pub(crate) last_used: std::time::Instant,
}

pub(crate) fn codex_login_cache(
) -> &'static tokio::sync::RwLock<Option<(String, std::time::Instant)>> {
    static CACHE: std::sync::OnceLock<tokio::sync::RwLock<Option<(String, std::time::Instant)>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| tokio::sync::RwLock::new(None))
}

pub(crate) fn codex_app_server_pool() -> &'static tokio::sync::Mutex<Option<WarmCodexAppServer>> {
    static POOL: std::sync::OnceLock<tokio::sync::Mutex<Option<WarmCodexAppServer>>> =
        std::sync::OnceLock::new();
    POOL.get_or_init(|| tokio::sync::Mutex::new(None))
}

pub(crate) async fn shutdown_warm_codex_app_server() {
    if let Some(mut existing) = codex_app_server_pool().lock().await.take() {
        let _ = existing.child.kill().await;
    }
}

pub(crate) async fn login_codex_chatgpt() -> Result<Value, String> {
    use std::process::Stdio;
    *codex_login_cache().write().await = None;
    *codex_app_server_pool().lock().await = None;
    let codex_bin = resolve_codex_executable()?;
    let codex_path = enriched_codex_path(&codex_bin);
    let mut cmd = tokio::process::Command::new(&codex_bin);
    cmd.args(["-c", "forced_login_method=\"chatgpt\"", "login"])
        .env("PATH", &codex_path)
        .env_remove("OPENAI_API_KEY")
        .env_remove("OPENAI_BASE_URL")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|_| "FORGE_DESKTOP_CODEX_EXECUTABLE_MISSING".to_string())?;
    let status = tokio::time::timeout(std::time::Duration::from_secs(120), child.wait())
        .await
        .map_err(|_| "FORGE_DESKTOP_CODEX_LOGIN_TIMEOUT".to_string())?
        .map_err(|_| "FORGE_DESKTOP_CODEX_LOGIN_FAILED".to_string())?;
    if !status.success() {
        return Err("FORGE_DESKTOP_CODEX_LOGIN_FAILED".to_string());
    }
    read_codex_chatgpt_status().await
}

#[cfg(test)]
pub(crate) async fn run_codex_chatgpt_turn<H: LocalApiHost + Sync>(
    host: &H,
    history: &[Value],
    system_instruction: &str,
    available_tools: &[Value],
    local_tool_session: &mut Option<LocalToolSession>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    repository_effect_access: bool,
    allow_bot_effects: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    run_codex_chatgpt_turn_with_model(
        host,
        history,
        system_instruction,
        available_tools,
        local_tool_session,
        repo_id,
        checkout_id,
        conversation_id,
        repository_effect_access,
        allow_bot_effects,
        cancel_receiver,
        None,
    )
    .await
}

pub(crate) async fn run_codex_chatgpt_turn_with_model<H: LocalApiHost + Sync>(
    host: &H,
    history: &[Value],
    system_instruction: &str,
    available_tools: &[Value],
    local_tool_session: &mut Option<LocalToolSession>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    repository_effect_access: bool,
    allow_bot_effects: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
    requested_model: Option<&str>,
) -> Result<Value, String> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let codex_bin = resolve_codex_executable()?;
    let thread_cwd = env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("/tmp"))
        .to_string_lossy()
        .to_string();

    // Serialize codex_chatgpt turns & reuse warm codex app-server to prevent unbounded CPU/process spikes.
    if *cancel_receiver.borrow() {
        return Err("FORGE_DESKTOP_API_TURN_CANCELLED".into());
    }
    let mut pool_guard = loop {
        tokio::select! {
            biased;
            changed = cancel_receiver.changed() => {
                if *cancel_receiver.borrow() { return Err("FORGE_DESKTOP_API_TURN_CANCELLED".into()); }
                if changed.is_err() { break codex_app_server_pool().lock().await; }
            }
            guard = codex_app_server_pool().lock() => break guard,
        }
    };

    let mut tool_events: Vec<Value> = Vec::new();
    let mut total_calls = 0usize;
    let mut last_effect_request_id: Option<String> = None;
    let mut provider_timings = LocalProviderTimingTotals::default();
    let mut token_totals = LocalTokenTotals::default();

    let dynamic_tools: Vec<Value> = available_tools
        .iter()
        .filter_map(|tool| {
            let name = tool.pointer("/function/name").and_then(Value::as_str)?;
            let description = tool
                .pointer("/function/description")
                .and_then(Value::as_str)
                .unwrap_or("");
            let parameters = tool
                .pointer("/function/parameters")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object" }));
            Some(json!({ "name": name, "description": description, "inputSchema": parameters }))
        })
        .collect();

    async fn read_rpc_message(
        lines: &mut tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>,
        cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
        last_effect_request_id: Option<&str>,
    ) -> Result<Value, String> {
        let mut cancel_closed = false;
        loop {
            if *cancel_receiver.borrow() {
                return Err(contextualize_api_turn_error(
                    "FORGE_DESKTOP_API_TURN_CANCELLED".into(),
                    last_effect_request_id,
                ));
            }
            let line = if cancel_closed {
                lines.next_line().await
            } else {
                tokio::select! {
                    biased;
                    changed = cancel_receiver.changed() => {
                        if *cancel_receiver.borrow() {
                            return Err(contextualize_api_turn_error("FORGE_DESKTOP_API_TURN_CANCELLED".into(), last_effect_request_id));
                        }
                        if changed.is_err() { cancel_closed = true; }
                        continue;
                    }
                    line = lines.next_line() => line,
                }
            };
            match line {
                Ok(Some(text)) if text.trim().is_empty() => continue,
                Ok(Some(text)) => {
                    return serde_json::from_str(&text)
                        .map_err(|_| "FORGE_DESKTOP_CODEX_PROTOCOL_INVALID".to_string())
                }
                Ok(None) => {
                    return Err(contextualize_api_turn_error(
                        "FORGE_DESKTOP_CODEX_DISCONNECTED".into(),
                        last_effect_request_id,
                    ))
                }
                Err(_) => {
                    return Err(contextualize_api_turn_error(
                        "FORGE_DESKTOP_CODEX_READ_FAILED".into(),
                        last_effect_request_id,
                    ))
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
                let _ = existing.child.kill().await;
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
        let codex_path = enriched_codex_path(&codex_bin);
        if !cli_signed_in {
            let mut status_cmd = tokio::process::Command::new(&codex_bin);
            status_cmd
                .args(["-c", "forced_login_method=\"chatgpt\"", "login", "status"])
                .env("PATH", &codex_path)
                .env_remove("OPENAI_API_KEY")
                .env_remove("OPENAI_BASE_URL")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            if let Ok(Ok(output)) =
                tokio::time::timeout(std::time::Duration::from_secs(5), status_cmd.output()).await
            {
                let combined = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );
                let lower = combined.to_ascii_lowercase();
                if output.status.success() && lower.contains("logged in using chatgpt") {
                    cli_signed_in = true;
                    *codex_login_cache().write().await =
                        Some((codex_bin.clone(), std::time::Instant::now()));
                } else if lower.contains("not logged in") || !output.status.success() {
                    return Err("FORGE_DESKTOP_CHATGPT_SIGNIN_REQUIRED".into());
                }
            }
        }

        let mut cmd = tokio::process::Command::new(&codex_bin);
        cmd.args([
            "-c",
            "forced_login_method=\"chatgpt\"",
            "-c",
            "mcp_servers={}",
            "app-server",
            "--listen",
            "stdio://",
        ])
        .current_dir(&thread_cwd)
        .env("PATH", &codex_path)
        .env_remove("OPENAI_API_KEY")
        .env_remove("OPENAI_BASE_URL")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd
            .spawn()
            .map_err(|_| "FORGE_DESKTOP_CODEX_EXECUTABLE_MISSING".to_string())?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or("FORGE_DESKTOP_CODEX_PIPE_FAILED")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("FORGE_DESKTOP_CODEX_PIPE_FAILED")?;
        let mut lines = BufReader::new(stdout).lines();
        let mut sequence: u64 = 1;

        let init_params = json!({
            "clientInfo": { "name": "forge-desktop", "title": "Forge Desktop", "version": "0.1.0" },
            "capabilities": { "experimentalApi": true },
        });
        let mut raw = serde_json::to_string(
            &json!({ "id": sequence, "method": "initialize", "params": init_params }),
        )
        .map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
        raw.push('\n');
        stdin
            .write_all(raw.as_bytes())
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        stdin
            .flush()
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        loop {
            let msg = read_rpc_message(&mut lines, cancel_receiver, None).await?;
            if msg.get("id").and_then(Value::as_u64) == Some(sequence)
                && msg.get("method").is_none()
            {
                if msg.get("error").is_some() {
                    return Err("FORGE_DESKTOP_CODEX_INIT_REJECTED".into());
                }
                break;
            }
        }
        stdin
            .write_all(b"{\"method\":\"initialized\"}\n")
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        stdin
            .flush()
            .await
            .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;

        if !cli_signed_in {
            sequence += 1;
            let acct_id = sequence;
            let mut acct_raw = serde_json::to_string(&json!({ "id": acct_id, "method": "account/read", "params": { "refreshToken": false } }))
                .map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
            acct_raw.push('\n');
            stdin
                .write_all(acct_raw.as_bytes())
                .await
                .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
            stdin
                .flush()
                .await
                .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
            loop {
                let msg = read_rpc_message(&mut lines, cancel_receiver, None).await?;
                if msg.get("id").and_then(Value::as_u64) == Some(acct_id)
                    && msg.get("method").is_none()
                {
                    let acct_type = msg.pointer("/result/account/type").and_then(Value::as_str);
                    if acct_type != Some("chatgpt") {
                        *codex_login_cache().write().await = None;
                        return Err("FORGE_DESKTOP_CHATGPT_SIGNIN_REQUIRED".into());
                    }
                    *codex_login_cache().write().await =
                        Some((codex_bin.clone(), std::time::Instant::now()));
                    break;
                }
            }
        }

        sequence += 1;
        let model_list_id = sequence;
        let mut default_model: Option<String> = None;
        if let Ok(mut list_raw) = serde_json::to_string(&json!({
            "id": model_list_id,
            "method": "model/list",
            "params": { "limit": 50 }
        })) {
            list_raw.push('\n');
            if stdin.write_all(list_raw.as_bytes()).await.is_ok() && stdin.flush().await.is_ok() {
                loop {
                    let msg = match read_rpc_message(&mut lines, cancel_receiver, None).await {
                        Ok(msg) => msg,
                        Err(err) if err.starts_with("FORGE_DESKTOP_API_TURN_CANCELLED") => {
                            let _ = child.kill().await;
                            return Err(err);
                        }
                        Err(_) => break,
                    };
                    if msg.get("id").and_then(Value::as_u64) == Some(model_list_id)
                        && msg.get("method").is_none()
                    {
                        if let Some(items) = msg.pointer("/result/data").and_then(Value::as_array) {
                            let preferred = items
                                .iter()
                                .find(|m| m.get("isDefault").and_then(Value::as_bool) == Some(true))
                                .or_else(|| items.first());
                            default_model = preferred
                                .and_then(|m| {
                                    m.get("id")
                                        .or_else(|| m.get("model"))
                                        .and_then(Value::as_str)
                                })
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string);
                        }
                        break;
                    }
                }
            }
        }

        warm_session = Some(WarmCodexAppServer {
            codex_bin: codex_bin.clone(),
            child,
            stdin,
            lines,
            sequence,
            default_model,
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
        default_model,
        last_used: _,
    } = session;

    macro_rules! codex_send {
        ($payload:expr) => {{
            let mut raw =
                serde_json::to_string(&$payload).map_err(|_| "FORGE_DESKTOP_CODEX_JSON_ERROR")?;
            raw.push('\n');
            stdin
                .write_all(raw.as_bytes())
                .await
                .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
            stdin
                .flush()
                .await
                .map_err(|_| "FORGE_DESKTOP_CODEX_WRITE_FAILED")?;
        }};
    }

    host.emit_model_progress(json!({
        "conversationId": conversation_id, "kind": "round_start", "phase": "started", "provider": "codex_chatgpt"
    }));
    let turn_started_at = tokio::time::Instant::now();
    let mut first_token_ms: Option<f64> = None;
    let mut last_codex_usage: Option<(u64, u64)> = None;

    // 3. thread/start (sandbox locked to read-only so all tool actions go through Forge)
    sequence += 1;
    let thread_req_id = sequence;
    let execution_layer_note = if repository_effect_access {
        "\n\n[Forge Execution Layer]\nYour built-in Codex shell sandbox is intentionally set to read-only because all authorized repository reads, edits, commands, git commits, and Forge capabilities MUST run through Forge's dynamic tools provided to this session. Under the active Forge policy (Full Access), you DO have authorized write/command/commit access via Forge's dynamic tools (`apply_patch`, `run_command`, `git_commit`, `forge_capability_execute`, etc.)—never tell the user the workspace is read-only or restricted just because Codex's internal shell sandbox is read-only."
    } else {
        "\n\n[Forge Execution Layer]\nYour built-in Codex shell sandbox is intentionally set to read-only because all repository actions route through Forge's dynamic tools. Under the active Forge policy (Ask Confirm / Read-Only), read tools execute directly while write/command/commit tools require explicit confirmation or switching to Full Access in Forge."
    };
    let developer_instructions = format!("{system_instruction}{execution_layer_note}");
    let mut thread_params = json!({
        "cwd": thread_cwd,
        "modelProvider": "openai",
        "approvalPolicy": "never",
        "sandbox": "read-only",
        "developerInstructions": developer_instructions,
    });
    let selected_model = requested_model
        .map(str::trim)
        .filter(|model| !model.is_empty() && *model != "codex-chatgpt")
        .or(default_model.as_deref());
    if let Some(model_id) = selected_model {
        thread_params["model"] = Value::String(model_id.to_string());
    }
    if !dynamic_tools.is_empty() {
        thread_params["dynamicTools"] = Value::Array(dynamic_tools);
    }
    codex_send!(json!({ "id": thread_req_id, "method": "thread/start", "params": thread_params }));
    let thread_id = loop {
        let msg = read_rpc_message(&mut lines, cancel_receiver, None).await?;
        if msg.get("id").and_then(Value::as_u64) == Some(thread_req_id)
            && msg.get("method").is_none()
        {
            if msg.get("error").is_some() {
                return Err("FORGE_DESKTOP_CODEX_THREAD_REJECTED".into());
            }
            let id = msg
                .pointer("/result/thread/id")
                .and_then(Value::as_str)
                .ok_or("FORGE_DESKTOP_CODEX_THREAD_INVALID")?;
            break id.to_string();
        }
    };

    // 4. turn/start
    let prompt_text = if history.len() == 1 {
        history[0]
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        history
            .iter()
            .filter_map(|item| {
                let role = item.get("role").and_then(Value::as_str)?;
                let content = item.get("content").and_then(Value::as_str)?;
                Some(format!("[{role}]: {content}"))
            })
            .collect::<Vec<_>>()
            .join("\n\n")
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
        if msg.get("id").and_then(Value::as_u64) == Some(turn_req_id) && msg.get("method").is_none()
        {
            if msg.get("error").is_some() {
                return Err("FORGE_DESKTOP_CODEX_TURN_REJECTED".into());
            }
            let id = msg
                .pointer("/result/turn/id")
                .and_then(Value::as_str)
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
        let msg = read_rpc_message(
            &mut lines,
            cancel_receiver,
            last_effect_request_id.as_deref(),
        )
        .await?;
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");

        // Server-to-client RPC requests
        if let Some(rpc_id) = msg.get("id").filter(|_| !method.is_empty()).cloned() {
            if method == "item/tool/call" {
                let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                let name = params
                    .get("tool")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let call_id = params
                    .get("callId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let mut args = match params.get("arguments") {
                    Some(Value::String(raw)) => {
                        serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!({}))
                    }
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
                let effectful = is_effectful_local_tool(&name);
                let records_write_effect =
                    effectful && !(name == "run_command" && is_readonly_run_command(&args));
                let command_budget_ms = args
                    .get("timeout_ms")
                    .and_then(Value::as_u64)
                    .unwrap_or(60_000)
                    .clamp(1_000, 600_000);
                let effect_request_id = if name == "process_cancel" {
                    args.get("process_id")
                        .and_then(Value::as_str)
                        .map(|pid| format!("process-cancel:{pid}"))
                } else if effectful {
                    let nonce = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_nanos();
                    let rid = format!("forge-desktop-codex-{}-{nonce}", std::process::id());
                    args["request_id"] = Value::String(rid.clone());
                    Some(rid)
                } else {
                    None
                };
                host.emit_tool_progress(json!({
                    "conversationId": conversation_id, "name": name, "phase": "started",
                    "requestId": effect_request_id, "toolCallId": call_id,
                }));
                let tool_res = run_local_forge_tool(
                    host,
                    local_tool_session,
                    repo_id.clone().unwrap_or_default(),
                    checkout_id.clone(),
                    conversation_id.clone(),
                    name.clone(),
                    args,
                    if is_bot_extension_tool(&name) {
                        allow_bot_effects
                    } else {
                        repository_effect_access
                    },
                )
                .await;
                let result = match tool_res {
                    Ok(receipt) => receipt,
                    Err(err) => {
                        host.emit_tool_progress(json!({
                            "conversationId": conversation_id, "name": name, "phase": local_tool_failure_phase(&err),
                            "requestId": effect_request_id, "toolCallId": call_id,
                        }));
                        if effectful {
                            let _ = child.kill().await;
                            return Err(local_effect_reconciliation_error(
                                effect_request_id.as_deref(),
                                Some(&err),
                            ));
                        }
                        codex_send!(
                            json!({ "id": rpc_id, "result": { "contentItems": [{ "type": "inputText", "text": err }], "success": false } })
                        );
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
                            host,
                            local_tool_session,
                            repo_id.as_deref().unwrap_or_default(),
                            checkout_id.as_deref(),
                            &conversation_id,
                            process_id,
                            command_budget_ms,
                            cancel_receiver,
                        )
                        .await
                        {
                            Some(terminal) => terminal,
                            None => {
                                let workspace_fp = local_readonly_workspace_fingerprint(
                                    host,
                                    local_tool_session,
                                    repo_id.as_deref().unwrap_or_default(),
                                    checkout_id.as_deref(),
                                    &conversation_id,
                                )
                                .await;
                                tool_events.push(json!({
                                    "name": name, "ok": false, "status": "running",
                                    "processId": process_id, "requestId": effect_request_id, "toolCallId": call_id
                                }));
                                let _ = child.kill().await;
                                return Ok(with_local_turn_receipts(
                                    attach_bot_requirement_admission(
                                        local_api_process_pause_with_workspace(
                                            process_id,
                                            total_calls + 1,
                                            &tool_events,
                                            workspace_fp.as_deref(),
                                        ),
                                        latest_requirement_id.as_deref(),
                                        latest_requirement_admission.as_ref(),
                                    ),
                                    &token_totals,
                                    &provider_timings,
                                ));
                            }
                        }
                    } else {
                        result
                    }
                } else {
                    result
                };
                let effect_outcome = effectful.then(|| local_effect_outcome(&name, &result));
                let ok = match effect_outcome {
                    Some(LocalEffectOutcome::Succeeded) => true,
                    Some(LocalEffectOutcome::TerminalFailure | LocalEffectOutcome::Unknown) => {
                        false
                    }
                    None => result.get("ok").and_then(Value::as_bool) == Some(true),
                };
                let process_id = result.pointer("/result/processId").and_then(Value::as_str);
                total_calls += 1;
                if ok {
                    if let Some((req_id, admission)) =
                        extract_bot_requirement_admission(&name, &result)
                    {
                        latest_requirement_id = Some(req_id);
                        latest_requirement_admission = Some(admission);
                    }
                }
                let serialized = result.to_string();
                let bounded = if serialized.chars().count() > LOCAL_API_TOOL_RESULT_MAX_CHARS {
                    format!(
                        "{}...[truncated; re-read from Forge if needed]",
                        serialized
                            .chars()
                            .take(LOCAL_API_TOOL_RESULT_MAX_CHARS - 60)
                            .collect::<String>()
                    )
                } else {
                    serialized
                };
                let timing = local_tool_timing(&result);
                host.emit_tool_progress(json!({
                    "conversationId": conversation_id, "name": name, "phase": "output", "output": local_api_tool_output(&name, &result),
                    "processId": process_id, "requestId": effect_request_id, "toolCallId": call_id,
                    "serverDurationMs": timing.server_duration_ms, "canonicalDurationMs": timing.canonical_duration_ms,
                }));
                let progress_phase = local_effect_progress_phase(effect_outcome, ok);
                host.emit_tool_progress(json!({
                    "conversationId": conversation_id, "name": name, "phase": progress_phase,
                    "processId": process_id, "requestId": effect_request_id, "toolCallId": call_id,
                    "serverDurationMs": timing.server_duration_ms, "canonicalDurationMs": timing.canonical_duration_ms,
                }));
                tool_events.push(json!({
                    "name": name, "ok": ok, "processId": process_id, "requestId": effect_request_id, "toolCallId": call_id,
                    "serverDurationMs": timing.server_duration_ms, "canonicalDurationMs": timing.canonical_duration_ms,
                }));
                if effect_outcome == Some(LocalEffectOutcome::Unknown) {
                    let _ = child.kill().await;
                    return Err(local_effect_reconciliation_error(
                        effect_request_id.as_deref(),
                        None,
                    ));
                }
                if *cancel_receiver.borrow() {
                    let _ = child.kill().await;
                    return Err(local_turn_cancelled_after_tool_error(
                        records_write_effect,
                        effect_request_id.as_deref(),
                        last_effect_request_id.as_deref(),
                    ));
                }
                if records_write_effect {
                    last_effect_request_id = effect_request_id.clone();
                }
                codex_send!(
                    json!({ "id": rpc_id, "result": { "contentItems": [{ "type": "inputText", "text": bounded }], "success": ok } })
                );
            } else if method == "item/commandExecution/requestApproval"
                || method == "item/fileChange/requestApproval"
            {
                codex_send!(json!({ "id": rpc_id, "result": { "decision": "decline" } }));
            } else {
                codex_send!(
                    json!({ "id": rpc_id, "error": { "code": -32601, "message": "Client requests are unsupported." } })
                );
            }
            continue;
        }

        let params = msg.get("params");
        if params
            .and_then(|p| p.get("threadId"))
            .and_then(Value::as_str)
            != Some(thread_id.as_str())
        {
            continue;
        }
        if method == "thread/tokenUsage/updated" {
            let usage_obj = params
                .and_then(|p| p.pointer("/tokenUsage/total"))
                .or_else(|| params.and_then(|p| p.pointer("/tokenUsage/last")));
            if let Some(u) = usage_obj {
                let input = u.get("inputTokens").and_then(Value::as_u64);
                let output = u.get("outputTokens").and_then(Value::as_u64);
                if let (Some(i), Some(o)) = (input, output) {
                    last_codex_usage = Some((i, o));
                }
            }
        } else if method == "error" {
            if let Some(err_obj) = params.and_then(|p| p.get("error")) {
                let msg_text = err_obj
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let info = err_obj
                    .get("codexErrorInfo")
                    .and_then(Value::as_str)
                    .map(|s| s.to_string());
                if !msg_text.is_empty() {
                    last_codex_error = Some((info, msg_text.to_string()));
                }
            }
        } else if method == "item/reasoning/summaryTextDelta"
            || method == "item/reasoning/textDelta"
        {
            if let Some(delta) = params
                .and_then(|p| p.get("delta"))
                .and_then(Value::as_str)
                .filter(|d| !d.is_empty())
            {
                if first_token_ms.is_none() {
                    first_token_ms = Some(turn_started_at.elapsed().as_secs_f64() * 1_000.0);
                }
                host.emit_model_progress(json!({
                    "conversationId": conversation_id, "kind": "reasoning_delta", "delta": delta
                }));
            }
        } else if method == "item/agentMessage/delta" {
            if let Some(delta) = params
                .and_then(|p| p.get("delta"))
                .and_then(Value::as_str)
                .filter(|d| !d.is_empty())
            {
                if first_token_ms.is_none() {
                    let ttft = turn_started_at.elapsed().as_secs_f64() * 1_000.0;
                    first_token_ms = Some(ttft);
                    host.emit_model_progress(json!({
                        "conversationId": conversation_id,
                        "kind": "round_timing",
                        "timeToFirstTokenMs": ttft,
                    }));
                }
                streamed_response.push_str(delta);
                host.emit_model_progress(json!({
                    "conversationId": conversation_id, "kind": "text_delta", "delta": delta
                }));
            }
        } else if method == "item/completed"
            && params.and_then(|p| p.get("turnId")).and_then(Value::as_str)
                == Some(turn_id.as_str())
        {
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
            if params
                .and_then(|p| p.pointer("/turn/id"))
                .and_then(Value::as_str)
                == Some(turn_id.as_str())
            {
                let status = params
                    .and_then(|p| p.pointer("/turn/status"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                if status == "completed" {
                    *pool_guard = Some(WarmCodexAppServer {
                        codex_bin: codex_bin.clone(),
                        child,
                        stdin,
                        lines,
                        sequence,
                        default_model: default_model.clone(),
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
                        (Some("usageLimitExceeded"), Some(m)) => {
                            format!("FORGE_DESKTOP_CODEX_USAGE_LIMIT_EXCEEDED: {m}")
                        }
                        (_, Some(m)) => format!("FORGE_DESKTOP_CODEX_TURN_FAILED: {m}"),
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
                let round_duration_ms = turn_started_at.elapsed().as_secs_f64() * 1_000.0;
                provider_timings.observe(&json!({
                    "_forgeProviderTiming": {
                        "roundDurationMs": round_duration_ms,
                        "timeToFirstTokenMs": first_token_ms,
                    }
                }));
                if let Some((input_tokens, output_tokens)) = last_codex_usage {
                    token_totals.observe(
                        &json!({
                            "usage": {
                                "input_tokens": input_tokens,
                                "output_tokens": output_tokens,
                            }
                        }),
                        "responses",
                    );
                }
                let payload = attach_bot_requirement_admission(
                    json!({ "output": output_text, "toolActivityCount": total_calls, "toolEvents": tool_events }),
                    latest_requirement_id.as_deref(),
                    latest_requirement_admission.as_ref(),
                );
                return Ok(with_local_turn_receipts(
                    payload,
                    &token_totals,
                    &provider_timings,
                ));
            }
        }
    }
}
