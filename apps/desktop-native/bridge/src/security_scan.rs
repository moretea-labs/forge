use super::*;

pub(crate) const SECURITY_SCAN_MAX_FILE_BYTES: u64 = 512 * 1024;

pub(crate) fn load_reviewed_security_exceptions(
    home_dir: Option<&Path>,
    _repo_root: Option<&Path>,
) -> std::collections::HashSet<(String, String)> {
    let mut exceptions = std::collections::HashSet::new();
    let mut candidate_paths = Vec::new();
    if let Some(home) = home_dir {
        candidate_paths.push(home.join(".forge").join("config.json"));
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

pub(crate) fn pipe_feeds_shell(lower: &str) -> bool {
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

pub(crate) fn check_suspicious_command_rules(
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
            "titleKey": format!("securityScan.rule.{rule_id}.title"),
            "detailKey": format!("securityScan.rule.{rule_id}.detail"),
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
            "Remote download piped directly to shell",
            "Detected curl/wget output piped directly into a shell or script interpreter.",
        );
    }

    if lower.contains("base64")
        && (lower.contains(" -d") || lower.contains("--decode"))
        && pipe_feeds_shell(&lower)
    {
        push_finding(
            "base64-exec",
            "high",
            "Base64-decoded payload executed directly",
            "Detected base64-decoded output piped directly into a shell or interpreter (possible obfuscation).",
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
            "Persistent startup item modification",
            "Detected launchctl, LaunchAgents, LaunchDaemons, or crontab invocation.",
        );
    }

    if lower.contains("/dev/tcp/")
        || lower.contains("mkfifo")
        || ((lower.contains("nc ") || lower.contains("ncat ")) && lower.contains(" -e"))
    {
        push_finding(
            "network-shell",
            "high",
            "Suspicious reverse or piped network shell",
            "Detected /dev/tcp/, mkfifo, or nc/ncat with -e flag.",
        );
    }

    if lower.contains("osascript") {
        push_finding(
            "apple-script-exec",
            "medium",
            "AppleScript automation execution",
            "Detected osascript invocation, which can control desktop apps or system settings in the background.",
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
            "Inline script or shell string execution",
            "Detected inline execution via sh/bash/zsh -c, python -c, node/bun -e, or eval.",
        );
    }
}

pub(crate) fn collect_command_strings(value: &Value, key_hint: Option<&str>, out: &mut Vec<String>) {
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

pub(crate) fn run_local_security_scan_with_roots(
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
                "titleKey": "securityScan.rule.config-size-limit.title",
                "detailKey": "securityScan.rule.config-size-limit.detail",
                "severity": "medium",
                "sourceId": source_id,
                "filePath": path_str,
                "title": "Config file exceeds security scan size limit",
                "detail": "Config file exceeds 512 KB and could not be fully audited statically.",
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
                    "titleKey": "securityScan.rule.invalid-json-config.title",
                    "detailKey": "securityScan.rule.invalid-json-config.detail",
                    "severity": "medium",
                    "sourceId": source_id,
                    "filePath": path_str,
                    "title": "Invalid JSON syntax in config file",
                    "detail": "File could not be parsed as standard JSON and may be corrupted or contain non-standard injection.",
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
                            "titleKey": "securityScan.rule.vscode-folder-open-task.title",
                            "detailKey": "securityScan.rule.vscode-folder-open-task.detail",
                            "severity": "high",
                            "sourceId": source_id,
                            "filePath": path_str,
                            "title": "VS Code folder-open auto-run task",
                            "detail": "Detected runOptions.runOn = folderOpen, which may run commands automatically when opening the repository.",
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

pub(crate) fn run_local_security_scan(repo_root: Option<String>) -> Result<Value, String> {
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
