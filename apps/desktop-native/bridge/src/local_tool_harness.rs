use super::*;

pub(crate) const LOCAL_API_TOOL_ROUNDS: usize = 16;
pub(crate) const LOCAL_API_TOOL_CALLS_PER_ROUND: usize = 8;
pub(crate) const LOCAL_API_TOOL_CALL_BUDGET: usize = 40;

pub(crate) const LOCAL_API_HISTORY_MAX_BYTES: usize = 48_000;
pub(crate) const LOCAL_API_TOOL_RESULT_MAX_CHARS: usize = 3_600;
pub(crate) const LOCAL_API_OLD_TOOL_FOLD_BYTES: usize = 16_000;
pub(crate) const LOCAL_API_OLD_TOOL_FOLD_CHARS: usize = 1_200;

pub(crate) fn local_api_history_bytes(messages: &[Value]) -> usize {
    messages.iter().map(|item| item.to_string().len()).sum()
}

fn summarize_folded_tool_text(raw: &str) -> String {
    if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
        let mut parts: Vec<String> = Vec::new();
        if let Some(ok) = parsed.get("ok").and_then(Value::as_bool) {
            parts.push(format!("ok={ok}"));
        }
        if let Some(status) = parsed.pointer("/result/status").and_then(Value::as_str) {
            parts.push(format!("status={status}"));
        }
        if let Some(exit) = parsed.pointer("/result/exitCode").and_then(Value::as_i64) {
            parts.push(format!("exitCode={exit}"));
        }
        if let Some(pid) = parsed.pointer("/result/processId").and_then(Value::as_str) {
            parts.push(format!("processId={pid}"));
        }
        if let Some(path) = parsed.pointer("/result/path").and_then(Value::as_str) {
            parts.push(format!("path={path}"));
        }
        let header = if parts.is_empty() {
            "folded".to_string()
        } else {
            parts.join(" ")
        };
        let preview: String = raw.chars().take(180).collect();
        return format!(
            "[folded older tool result: {header}; original={} chars; preview={preview}...]",
            raw.chars().count()
        );
    }
    let preview: String = raw.chars().take(200).collect();
    format!(
        "[folded older tool result: original={} chars; preview={preview}...]",
        raw.chars().count()
    )
}

// Folds large tool outputs from rounds *prior* to the latest assistant turn
// while keeping the active/latest round completely intact for accurate continuation.
pub(crate) fn fold_older_tool_results(messages: &mut [Value]) -> bool {
    let Some(last_assistant) = messages
        .iter()
        .enumerate()
        .rev()
        .find(|(_, item)| item.get("role").and_then(Value::as_str) == Some("assistant"))
        .map(|(idx, _)| idx)
    else {
        return false;
    };
    let mut folded = false;
    for item in &mut messages[..last_assistant] {
        let role = item.get("role").and_then(Value::as_str);
        if role == Some("tool") {
            if let Some(text) = item.get("content").and_then(Value::as_str) {
                if text.chars().count() > LOCAL_API_OLD_TOOL_FOLD_CHARS
                    && !text.starts_with("[folded older tool result:")
                {
                    item["content"] = Value::String(summarize_folded_tool_text(text));
                    folded = true;
                }
            }
        } else if role == Some("user") {
            if let Some(parts) = item.get_mut("content").and_then(Value::as_array_mut) {
                for part in parts {
                    if part.get("type").and_then(Value::as_str) == Some("tool_result") {
                        if let Some(text) = part.get("content").and_then(Value::as_str) {
                            if text.chars().count() > LOCAL_API_OLD_TOOL_FOLD_CHARS
                                && !text.starts_with("[folded older tool result:")
                            {
                                part["content"] = Value::String(summarize_folded_tool_text(text));
                                folded = true;
                            }
                        }
                    }
                }
            }
        }
    }
    folded
}

// Same bounded-recent-context policy as Autopilot, within the existing native
// model loop. This stores no new state and never treats model text as Git truth.
pub(crate) fn compact_local_api_history(messages: &mut Vec<Value>) -> bool {
    let mut folded_any = false;
    if local_api_history_bytes(messages) > LOCAL_API_OLD_TOOL_FOLD_BYTES {
        folded_any = fold_older_tool_results(messages);
    }
    if messages.len() <= 18 && local_api_history_bytes(messages) <= LOCAL_API_HISTORY_MAX_BYTES {
        return folded_any;
    }
    let assistants: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter(|(_, item)| item.get("role").and_then(Value::as_str) == Some("assistant"))
        .map(|(index, _)| index)
        .collect();
    let Some(last_assistant) = assistants.last().copied() else {
        if messages.len() <= 1 {
            return false;
        }
        let last = messages.last().cloned().unwrap_or(Value::Null);
        messages.clear();
        messages.push(last);
        return true;
    };
    let start = assistants
        .iter()
        .rev()
        .nth(1)
        .copied()
        .unwrap_or(last_assistant);
    if start < 2 {
        return false;
    }
    let first = messages[0].clone();
    // Latest explicit user request (often a task change) is more authoritative
    // than the conversation's original prompt. Keep it when old tool rounds go.
    // Anthropic tool results also use role=user. Do not mistake these for
    // instructions or orphan them from their tool_use on compaction. Real
    // multimodal user prompts (text + image blocks) must still be preserved.
    let latest_task = messages[..start]
        .iter()
        .rev()
        .find(|item| {
            if item.get("role").and_then(Value::as_str) != Some("user") {
                return false;
            }
            let content = item.get("content");
            content.and_then(Value::as_str).is_some()
                || content.and_then(Value::as_array).is_some_and(|parts| {
                    !parts
                        .iter()
                        .any(|part| part.get("type").and_then(Value::as_str) == Some("tool_result"))
                })
        })
        .cloned();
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
        let last = messages
            .iter()
            .enumerate()
            .rev()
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
pub(crate) fn local_verification_command(arguments: &Value) -> bool {
    let Some(argv) = arguments.get("command").and_then(Value::as_array) else {
        return false;
    };
    let parts = argv
        .iter()
        .map(|item| item.as_str())
        .collect::<Option<Vec<_>>>();
    let Some(parts) = parts.filter(|parts| !parts.is_empty()) else {
        return false;
    };
    let executable = parts[0].rsplit('/').next().unwrap_or(parts[0]);
    let suffix = &parts[1..];
    // Listing or describing a check is not validation evidence.
    if suffix.iter().any(|arg| {
        matches!(
            *arg,
            "--help" | "--version" | "--collect-only" | "--list" | "-h" | "-V"
        )
    }) {
        return false;
    }
    let repository_verification_script = || {
        if !parts[0].starts_with("./") {
            return false;
        }
        let path = std::path::Path::new(parts[0]);
        if path.components().any(|component| {
            matches!(
                component,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        }) {
            return false;
        }
        let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
            return false;
        };
        let Some(stem) = file_name.strip_suffix(".sh") else {
            return false;
        };
        ["test", "check", "verify"].iter().any(|prefix| {
            stem == *prefix
                || stem
                    .strip_prefix(prefix)
                    .is_some_and(|rest| rest.starts_with('-') || rest.starts_with('_'))
        })
    };
    match executable {
        _ if repository_verification_script() => true,
        "cargo" => matches!(suffix.first().copied(), Some("test" | "check" | "clippy")),
        "swift" => matches!(suffix.first().copied(), Some("test" | "build")),
        "pytest" | "py.test" => !suffix.iter().any(|arg| {
            matches!(
                *arg,
                "--collect-only" | "--help" | "--version" | "-h" | "-V"
            )
        }),
        "go" => suffix.first() == Some(&"test"),
        "npm" | "pnpm" | "yarn" | "bun" => {
            matches!(suffix.first().copied(), Some("test" | "check" | "build"))
                || (suffix.first() == Some(&"run")
                    && matches!(suffix.get(1).copied(), Some("test" | "check" | "build")))
        }
        "python" | "python3" => {
            suffix.starts_with(&["-m", "pytest"])
                && !suffix.iter().any(|arg| {
                    matches!(
                        *arg,
                        "--collect-only" | "--help" | "--version" | "-h" | "-V"
                    )
                })
        }
        "xcodebuild" => {
            !suffix
                .iter()
                .any(|arg| matches!(*arg, "-showBuildSettings" | "-list" | "-version" | "-help"))
                && suffix.iter().enumerate().any(|(index, part)| {
                    matches!(*part, "test" | "build")
                        && (index == 0
                            || !matches!(
                                suffix[index - 1],
                                "-scheme"
                                    | "-configuration"
                                    | "-project"
                                    | "-workspace"
                                    | "-destination"
                                    | "-derivedDataPath"
                                    | "-resultBundlePath"
                            ))
                })
        }
        "bash" | "zsh" | "sh"
            if suffix.first() == Some(&"-lc") || suffix.first() == Some(&"-c") =>
        {
            if suffix.len() != 2 {
                return false;
            }
            let script = suffix[1];
            // Reject shell forms that can mask a check's exit code. Straight
            // "cd subdir && npm run check" remains valid.
            if script.chars().any(|ch| {
                ";|$<>".contains(ch)
                    || ch == '#'
                    || ch == '"'
                    || ch == char::from(39)
                    || ch == char::from(92)
                    || ch == char::from(96)
                    || ch == '\n'
                    || ch == '\r'
            }) {
                return false;
            }
            let segments: Vec<_> = script.split("&&").map(str::trim).collect();
            let command = match segments.as_slice() {
                [check] => *check,
                [directory, check]
                    if directory.strip_prefix("cd ").is_some_and(|dir| {
                        !dir.is_empty() && !dir.chars().any(char::is_whitespace)
                    }) =>
                {
                    *check
                }
                _ => return false,
            };
            let commands = [
                "cargo test",
                "cargo check",
                "swift test",
                "swift build",
                "pytest",
                "go test",
                "npm test",
                "npm run check",
                "npm run build",
                "bun test",
                "xcodebuild test",
                "xcodebuild build",
            ];
            commands
                .iter()
                .any(|pattern| command == *pattern || command.starts_with(&format!("{pattern} ")))
                && !command.split_whitespace().any(|arg| {
                    matches!(
                        arg,
                        "--help" | "--version" | "--collect-only" | "--list" | "-h" | "-V"
                    )
                })
        }
        _ => false,
    }
}

pub(crate) fn local_api_access_mode_instruction(allow_effects: bool) -> &'static str {
    if allow_effects {
        "Request mode is Full Access for the selected checkout under the repository's persistent Forge AccessPolicy."
    } else {
        "Request mode is read-only; inspect but do not mutate repository content."
    }
}

pub(crate) fn local_api_budget_pause_fallback_reason(reason_code: &str) -> &str {
    match reason_code {
        "tool_call_budget_limit" => "tool call budget limit",
        "missing_verification_receipt" => "missing successful verification receipt after edits",
        "model_round_limit_unverified_edits" => "model round limit with unverified edits",
        "model_round_limit" => "model interaction round limit",
        other => other,
    }
}

pub(crate) fn local_api_budget_pause(
    reason_code: &str,
    total_calls: usize,
    events: &[Value],
) -> Value {
    let reason = local_api_budget_pause_fallback_reason(reason_code);
    let recent = events
        .iter()
        .rev()
        .take(4)
        .rev()
        .map(|event| {
            let name = event.get("name").and_then(Value::as_str).unwrap_or("tool");
            let outcome = if event.get("ok").and_then(Value::as_bool) == Some(true) {
                "ok"
            } else {
                "failed"
            };
            let id = event
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("read-only");
            format!("- {name}: {outcome} · {id}")
        })
        .collect::<Vec<_>>()
        .join("\n");
    json!({
        "output": format!("Turn paused after reaching {reason}; task completion is not confirmed yet. Received {total_calls} tool receipts.\n{recent}\nSelect Resume Execution to inspect current Git status and required source files before deciding—do not blindly replay earlier write operations."),
        "pauseCode": reason_code,
        "pauseParams": {
            "totalCalls": total_calls,
        },
        "incomplete": true,
        "toolActivityCount": total_calls,
        "toolEvents": events,
    })
}

// A running Forge Process is an accepted, joinable operation, not an unknown outcome.
pub(crate) fn local_running_process_id(receipt: &Value) -> Option<&str> {
    if receipt.get("ok").and_then(Value::as_bool) != Some(true)
        || !matches!(
            receipt.pointer("/result/status").and_then(Value::as_str),
            Some("starting" | "running" | "running_recovered")
        )
        || receipt.pointer("/result/accepted").and_then(Value::as_bool) != Some(true)
    {
        return None;
    }
    let id = receipt
        .pointer("/result/processId")
        .and_then(Value::as_str)?;
    let lightweight = id.strip_prefix("lightweight:").is_some_and(|uuid| {
        uuid.len() == 36
            && uuid.bytes().enumerate().all(|(index, byte)| {
                if matches!(index, 8 | 13 | 18 | 23) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
    });
    (lightweight
        || (id.starts_with("proc_")
            && id.len() <= 128
            && id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')))
    .then_some(id)
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct LocalToolTiming {
    pub(crate) server_duration_ms: Option<f64>,
    pub(crate) canonical_duration_ms: Option<f64>,
}

pub(crate) fn local_tool_timing(receipt: &Value) -> LocalToolTiming {
    let meta = receipt
        .pointer("/result/responseMeta")
        .or_else(|| receipt.get("responseMeta"));
    let finite_non_negative =
        |value: Option<f64>| value.filter(|duration| duration.is_finite() && *duration >= 0.0);
    LocalToolTiming {
        server_duration_ms: finite_non_negative(
            meta.and_then(|value| value.get("serverDurationMs"))
                .and_then(Value::as_f64),
        ),
        canonical_duration_ms: finite_non_negative(
            meta.and_then(|value| value.get("canonicalServerDurationMs"))
                .and_then(Value::as_f64),
        ),
    }
}

// Live activity output has a smaller budget than the model's tool result.
pub(crate) fn local_api_tool_output(name: &str, receipt: &Value) -> String {
    const LIMIT: usize = 2_000;
    let serialized = receipt.to_string();
    if serialized.chars().count() <= LIMIT {
        return serialized;
    }
    if !matches!(name, "run_command" | "process_status" | "process_cancel")
        || !receipt.get("result").is_some_and(Value::is_object)
    {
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
    if result
        .get("exitCode")
        .is_some_and(|value| value.is_number() || value.is_null())
    {
        display["exitCode"] = result["exitCode"].clone();
    }
    for (key, max_chars) in [("processId", 128), ("status", 64)] {
        if let Some(text) = result.get(key).and_then(Value::as_str) {
            if text.chars().count() <= max_chars {
                display[key] = json!(text);
            }
        }
    }
    let mut text_limit = 600;
    loop {
        for key in ["stdout", "stderr", "stdoutTail", "stderrTail"] {
            if let Some(text) = result.get(key).and_then(Value::as_str) {
                display[key] = json!(text.chars().take(text_limit).collect::<String>());
            }
        }
        let output =
            json!({"ok":receipt.get("ok").and_then(Value::as_bool),"result":display}).to_string();
        if output.chars().count() <= LIMIT {
            return output;
        }
        // Account for JSON escaping (quotes, control characters, etc.), not
        // just the number of source characters. Bounded metadata fits alone.
        text_limit /= 2;
    }
}

pub(crate) fn summarize_readonly_workspace_status(receipt: &Value) -> Option<String> {
    if receipt.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let result = receipt.get("result")?;
    let status = result
        .get("status")
        .filter(|v| v.is_object())
        .unwrap_or(result);
    if !status.is_object() {
        return None;
    }
    let branch = status
        .get("branch")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let head = status
        .get("head")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|h| h.chars().take(9).collect::<String>());
    let collect_paths = |keys: &[&str]| -> Vec<String> {
        let mut out = Vec::new();
        for key in keys {
            if let Some(arr) = status.get(*key).and_then(Value::as_array) {
                for item in arr {
                    let entry = item
                        .as_str()
                        .or_else(|| item.get("path").and_then(Value::as_str))
                        .map(str::trim)
                        .filter(|v| !v.is_empty());
                    if let Some(path) = entry {
                        if !out.iter().any(|existing| existing == path) {
                            out.push(path.to_string());
                        }
                    }
                }
            }
        }
        out
    };
    let staged = collect_paths(&["staged"]);
    let modified = collect_paths(&["modified", "unstaged", "changed"]);
    let untracked = collect_paths(&["untracked"]);
    let deleted = collect_paths(&["deleted"]);
    let mut parts = Vec::new();
    if let Some(b) = branch {
        parts.push(format!("branch={b}"));
    }
    if let Some(h) = head {
        parts.push(format!("head={h}"));
    }
    let total_changes = staged.len() + modified.len() + untracked.len() + deleted.len();
    let explicit_dirty = status
        .get("dirty")
        .and_then(Value::as_bool)
        .or_else(|| status.get("clean").and_then(Value::as_bool).map(|c| !c));
    if total_changes == 0 && explicit_dirty != Some(true) {
        if parts.is_empty() && explicit_dirty.is_none() {
            return None;
        }
        parts.push("clean".to_string());
    } else if total_changes == 0 {
        parts.push("dirty".to_string());
    } else {
        let mut counts = Vec::new();
        if !staged.is_empty() {
            counts.push(format!("staged={}", staged.len()));
        }
        if !modified.is_empty() {
            counts.push(format!("modified={}", modified.len()));
        }
        if !deleted.is_empty() {
            counts.push(format!("deleted={}", deleted.len()));
        }
        if !untracked.is_empty() {
            counts.push(format!("untracked={}", untracked.len()));
        }
        let mut sample = Vec::new();
        for p in staged
            .iter()
            .chain(modified.iter())
            .chain(deleted.iter())
            .chain(untracked.iter())
        {
            if !sample.contains(p) {
                sample.push(p.clone());
                if sample.len() >= 6 {
                    break;
                }
            }
        }
        let suffix = if sample.is_empty() {
            String::new()
        } else {
            format!(": {}", sample.join(", "))
        };
        parts.push(format!("dirty ({}{})", counts.join(" "), suffix));
    }
    let summary = parts.join(" ");
    if summary.is_empty() {
        None
    } else {
        Some(summary.chars().take(400).collect())
    }
}

pub(crate) async fn local_readonly_workspace_fingerprint<H: LocalApiHost + Sync>(
    host: &H,
    session: &mut Option<LocalToolSession>,
    repo_id: &str,
    checkout_id: Option<&str>,
    conversation_id: &str,
) -> Option<String> {
    if repo_id.trim().is_empty() {
        return None;
    }
    let receipt = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        run_local_forge_tool(
            host,
            session,
            repo_id.to_string(),
            checkout_id.map(str::to_owned),
            conversation_id.to_string(),
            "git_status".to_string(),
            json!({}),
            false,
        ),
    )
    .await
    .ok()?
    .ok()?;
    summarize_readonly_workspace_status(&receipt)
}

#[cfg(test)]
pub(crate) fn local_api_process_pause(
    process_id: &str,
    total_calls: usize,
    events: &[Value],
) -> Value {
    local_api_process_pause_with_workspace(process_id, total_calls, events, None)
}

pub(crate) fn local_api_process_pause_with_workspace(
    process_id: &str,
    total_calls: usize,
    events: &[Value],
    workspace_fingerprint: Option<&str>,
) -> Value {
    let fp = workspace_fingerprint
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let mut output = format!("Forge command was accepted, but its terminal state is not confirmed yet: it may still be running, or it may have finished while status observation failed. Process ID: {process_id}. Do not replay this command; inspect the same Process with process_status first. Do not cancel solely because observation was interrupted—use process_cancel only if the user explicitly asks to stop or continuing poses a concrete safety risk.");
    let mut pause_params = json!({
        "processId": process_id,
        "totalCalls": total_calls,
    });
    if let Some(fingerprint) = fp {
        output.push_str(&format!(
            "
Workspace snapshot (read-only): {fingerprint}"
        ));
        pause_params["workspaceFingerprint"] = json!(fingerprint);
    }
    json!({
        "output": output,
        "pauseCode": "process_terminal_unconfirmed",
        "pauseParams": pause_params,
        "incomplete":true,
        "toolActivityCount":total_calls,
        "toolEvents":events
    })
}

pub(crate) fn local_api_terminal_progress(
    conversation_id: &str,
    result: &Result<Value, String>,
) -> Value {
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
pub(crate) fn local_terminal_process_receipt(process_id: &str, query: &Value) -> Option<Value> {
    if query.get("ok").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let handle = query.get("result")?;
    if handle.get("processId").and_then(Value::as_str) != Some(process_id)
        || handle.get("completed").and_then(Value::as_bool) != Some(true)
    {
        return None;
    }
    Some(json!({"ok":true,"result":{
        "accepted":true, "completed":true, "processId":process_id,
        "status":handle["status"], "exitCode":handle["exitCode"],
        "ok":handle["ok"], "timedOut":handle["timedOut"], "cancelled":handle["cancelled"],
        "stdoutTail":handle["stdoutTail"], "stderrTail":handle["stderrTail"]
    }}))
}

pub(crate) async fn await_with_cancel<T>(
    cancel_receiver: &tokio::sync::watch::Receiver<bool>,
    future: impl std::future::Future<Output = T>,
) -> Option<T> {
    let mut cancel_rx = cancel_receiver.clone();
    if *cancel_rx.borrow_and_update() {
        return None;
    }
    let cancelled = async move {
        loop {
            if cancel_rx.changed().await.is_err() {
                std::future::pending::<()>().await;
                return;
            }
            if *cancel_rx.borrow_and_update() {
                return;
            }
        }
    };
    tokio::select! {
        biased;
        _ = cancelled => None,
        value = future => Some(value),
    }
}

pub(crate) async fn local_wait_running_process<H: LocalApiHost + Sync>(
    host: &H,
    session: &mut Option<LocalToolSession>,
    repo_id: &str,
    checkout_id: Option<&str>,
    conversation_id: &str,
    process_id: &str,
    timeout_ms: u64,
    cancel_receiver: &tokio::sync::watch::Receiver<bool>,
) -> Option<Value> {
    // A started effect belongs to Process Runtime. The Agent waits for its
    // terminal receipt, never retries the original run_command.
    let deadline = tokio::time::Instant::now()
        + std::time::Duration::from_millis(timeout_ms.clamp(1_000, 600_000) + 15_000);
    loop {
        if *cancel_receiver.borrow() {
            return None;
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let wait_ms = (remaining.as_millis().min(10_000) as u64).max(1);
        let Some(query_result) = await_with_cancel(
            cancel_receiver,
            run_local_forge_tool(
                host,
                session,
                repo_id.to_string(),
                checkout_id.map(str::to_owned),
                conversation_id.to_string(),
                "process_status".to_string(),
                json!({"process_id":process_id,"wait_ms":wait_ms}),
                false,
            ),
        )
        .await
        else {
            if let Some(mut in_flight) = session.take() {
                let _ = in_flight._child.kill().await;
            }
            return None;
        };
        let query = query_result.ok()?;
        if let Some(terminal) = local_terminal_process_receipt(process_id, &query) {
            return Some(terminal);
        }
        if query.get("ok").and_then(Value::as_bool) != Some(true)
            || query.pointer("/result/processId").and_then(Value::as_str) != Some(process_id)
            || query.pointer("/result/completed").and_then(Value::as_bool) != Some(false)
            || query
                .pointer("/result/observationInterrupted")
                .and_then(Value::as_bool)
                == Some(true)
        {
            return None;
        }
    }
}

mod bot_extensions;
pub(crate) use bot_extensions::*;
mod readonly_command;
pub(crate) use readonly_command::*;

pub(crate) fn local_tool_catalog(allow_effects: bool) -> Vec<Value> {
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
pub(crate) enum LocalEffectOutcome {
    Succeeded,
    TerminalFailure,
    Unknown,
}

pub(crate) fn local_effect_outcome(name: &str, receipt: &Value) -> LocalEffectOutcome {
    // A nested success-looking result cannot override a failed Forge envelope.
    if receipt.get("ok").and_then(Value::as_bool) != Some(true) {
        return LocalEffectOutcome::TerminalFailure;
    }
    let result = &receipt["result"];
    match name {
        "process_cancel" => {
            let status = result.get("status").and_then(Value::as_str);
            match result.get("completed").and_then(Value::as_bool) {
                Some(true)
                    if matches!(
                        status,
                        Some("succeeded" | "failed" | "timed_out" | "cancelled")
                    ) =>
                {
                    LocalEffectOutcome::Succeeded
                }
                _ => LocalEffectOutcome::Unknown,
            }
        }
        "run_command" => match result.get("status").and_then(Value::as_str) {
            Some("succeeded")
                if result.get("exitCode").and_then(Value::as_i64) == Some(0)
                    && result.get("ok").and_then(Value::as_bool) != Some(false)
                    && result.get("timedOut").and_then(Value::as_bool) != Some(true)
                    && result.get("cancelled").and_then(Value::as_bool) != Some(true) =>
            {
                LocalEffectOutcome::Succeeded
            }
            Some("succeeded" | "failed" | "timed_out" | "cancelled" | "orphaned") => {
                LocalEffectOutcome::TerminalFailure
            }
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
        "record_learning" | "memory_feedback" => {
            match result.pointer("/result/recorded").and_then(Value::as_bool) {
                Some(true) => LocalEffectOutcome::Succeeded,
                Some(false) => LocalEffectOutcome::TerminalFailure,
                None => LocalEffectOutcome::Unknown,
            }
        }
        "forge_capability_execute" => LocalEffectOutcome::Succeeded,
        _ if is_mutating_bot_extension_tool(name) => LocalEffectOutcome::Succeeded,
        _ => LocalEffectOutcome::Unknown,
    }
}

pub(crate) fn is_effectful_local_tool(name: &str) -> bool {
    matches!(
        name,
        "apply_patch"
            | "run_command"
            | "git_commit"
            | "process_cancel"
            | "record_learning"
            | "memory_feedback"
            | "forge_capability_execute"
    ) || is_mutating_bot_extension_tool(name)
}

pub(crate) fn prepare_local_tool_arguments(
    name: &str,
    mut arguments: Value,
) -> Result<Value, String> {
    if name != "run_command" {
        return Ok(arguments);
    }
    let object = arguments
        .as_object_mut()
        .ok_or("FORGE_DESKTOP_LOCAL_TOOL_ARGUMENTS_INVALID")?;
    let timeout_ms = object
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .unwrap_or(60_000)
        .clamp(1_000, 600_000);
    // A slow build keeps its canonical Process lease and runs to its own
    // timeout; the foreground model turn never waits more than one minute.
    // An accepted running receipt is resumed by Process ID, not re-executed.
    object.insert("timeout_ms".into(), Value::from(timeout_ms));
    object.insert(
        "interactive_wait_ms".into(),
        Value::from(timeout_ms.min(60_000)),
    );
    Ok(arguments)
}

pub(crate) fn local_tool_execution_timeout(name: &str, arguments: &Value) -> std::time::Duration {
    match name {
        // Allow Process Runtime to accept the command and return a running
        // handle, rather than blocking the GUI for a long build.
        "run_command" => std::time::Duration::from_millis(
            arguments
                .get("timeout_ms")
                .and_then(Value::as_u64)
                .unwrap_or(60_000)
                .clamp(1_000, 600_000)
                .min(60_000)
                + 60_000,
        ),
        "apply_patch" => std::time::Duration::from_secs(180),
        "git_commit" => std::time::Duration::from_secs(150),
        _ => std::time::Duration::from_secs(90),
    }
}

pub(crate) fn local_tool_timeout_error(name: &str) -> &'static str {
    if is_effectful_local_tool(name) {
        "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"
    } else {
        "FORGE_DESKTOP_LOCAL_TOOL_TIMEOUT"
    }
}

pub(crate) fn local_tool_failure_phase(error: &str) -> &'static str {
    match error {
        "FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN"
        | "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"
        | "FORGE_DESKTOP_LOCAL_TOOL_RUNNER_FAILED"
        | "FORGE_DESKTOP_LOCAL_TOOL_RESULT_TOO_LARGE"
        | "FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID"
        | "FORGE_DESKTOP_RUNTIME_TIMEOUT"
        | "FORGE_DESKTOP_RUNTIME_RESPONSE_INVALID"
        | "FORGE_DESKTOP_RUNTIME_RESPONSE_TOO_LARGE"
        | "FORGE_DESKTOP_RUNTIME_RESULT_MISSING"
        | "FORGE_DESKTOP_RUNTIME_STRUCTURED_CONTENT_MISSING"
        | "FORGE_DESKTOP_RUNTIME_TOOL_RESULT_INVALID"
        | "FORGE_DESKTOP_BOT_TASK_ADMIT_NOT_CONFIRMED"
        | "FORGE_DESKTOP_BOT_TASK_REVISE_NOT_CONFIRMED" => "unknown",
        _ => "failed",
    }
}

pub(crate) fn local_effect_progress_phase(
    effect_outcome: Option<LocalEffectOutcome>,
    ok: bool,
) -> &'static str {
    match effect_outcome {
        Some(LocalEffectOutcome::Succeeded) => "completed",
        Some(LocalEffectOutcome::TerminalFailure) => "failed",
        Some(LocalEffectOutcome::Unknown) => "unknown",
        None if ok => "completed",
        None => "failed",
    }
}

pub(crate) fn local_effect_reconciliation_error(
    effect_request_id: Option<&str>,
    error: Option<&str>,
) -> String {
    let request_id = effect_request_id.unwrap_or("unknown");
    match error {
        Some(err) => {
            format!("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:{request_id}:{err}")
        }
        None => format!("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:{request_id}"),
    }
}

pub(crate) fn local_turn_cancelled_after_tool_error(
    effectful: bool,
    effect_request_id: Option<&str>,
    last_effect_request_id: Option<&str>,
) -> String {
    let cancellation = if effectful {
        format!(
            "FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:{}",
            effect_request_id.unwrap_or("unknown")
        )
    } else {
        "FORGE_DESKTOP_API_TURN_CANCELLED".into()
    };
    contextualize_api_turn_error(cancellation, last_effect_request_id)
}

pub(crate) trait LocalApiHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String>;
    fn emit_tool_progress(&self, payload: Value);
    fn emit_model_progress(&self, payload: Value);
    #[cfg(test)]
    fn execute_test_tool(&self, _payload: &Value) -> Option<Result<Value, String>> {
        None
    }
}

pub(crate) fn sequence_local_api_event(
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

pub(crate) struct TauriLocalApiHost {
    pub(crate) app: tauri::AppHandle,
    pub(crate) sequence: std::sync::atomic::AtomicU64,
}

impl LocalApiHost for TauriLocalApiHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        self.app
            .path()
            .resolve(
                "resources/forge-local-tool.mjs",
                tauri::path::BaseDirectory::Resource,
            )
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE".to_string())
    }

    fn emit_tool_progress(&self, payload: Value) {
        let _ = self.app.emit(
            "forge-agent-tool-progress",
            sequence_local_api_event(payload, &self.sequence),
        );
    }
    fn emit_model_progress(&self, payload: Value) {
        let _ = self.app.emit(
            "forge-agent-model-progress",
            sequence_local_api_event(payload, &self.sequence),
        );
    }
}

pub(crate) struct LocalToolSession {
    pub(crate) _child: tokio::process::Child,
    pub(crate) stdin: tokio::process::ChildStdin,
    pub(crate) stdout: tokio::io::BufReader<tokio::process::ChildStdout>,
    pub(crate) controller_home: String,
    pub(crate) source_root: String,
}

impl LocalToolSession {
    pub(crate) async fn start<H: LocalApiHost + Sync>(host: &H) -> Result<Self, String> {
        use std::process::Stdio;

        let config = runtime_config()?;
        let source_root = config
            .repository_root
            .filter(|path| PathBuf::from(path).is_absolute())
            .ok_or("FORGE_DESKTOP_LOCAL_SOURCE_UNAVAILABLE")?;
        let controller_home = controller_home()?.to_string_lossy().to_string();
        let script = {
            #[cfg(debug_assertions)]
            {
                let dev_script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("resources/forge-local-tool.mjs");
                if dev_script.is_file() {
                    dev_script
                } else {
                    host.packaged_tool_script()?
                }
            }
            #[cfg(not(debug_assertions))]
            {
                host.packaged_tool_script()?
            }
        };
        if !script.is_file() {
            return Err("FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE".to_string());
        }
        let bun = dirs::home_dir()
            .map(|home| home.join(".bun/bin/bun"))
            .filter(|candidate| candidate.is_file())
            .unwrap_or_else(|| PathBuf::from("bun"));
        let mut child = tokio::process::Command::new(bun);
        child
            .arg(script)
            .arg("--session")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        child.process_group(0);
        let mut child = child
            .spawn()
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE")?;
        let stdin = child
            .stdin
            .take()
            .ok_or("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE")?;
        Ok(Self {
            _child: child,
            stdin,
            stdout: tokio::io::BufReader::new(stdout),
            controller_home,
            source_root,
        })
    }

    pub(crate) async fn call(
        &mut self,
        payload: Value,
        timeout_budget: std::time::Duration,
        timeout_error: &'static str,
    ) -> Result<Value, String> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
        use tokio::time::timeout;

        const MAX_RESPONSE_BYTES: usize = 128 * 1024;
        let expected_call_id = payload.get("callId").and_then(Value::as_u64);
        let bytes = payload.to_string();
        if bytes.len() > 96 * 1024 {
            return Err("FORGE_DESKTOP_LOCAL_TOOL_REQUEST_TOO_LARGE".to_string());
        }
        self.stdin
            .write_all(bytes.as_bytes())
            .await
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN")?;
        self.stdin
            .write_all(b"\n")
            .await
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN")?;
        self.stdin
            .flush()
            .await
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN")?;

        let read_bounded = async {
            let mut buf = Vec::new();
            loop {
                let chunk = self
                    .stdout
                    .fill_buf()
                    .await
                    .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN".to_string())?;
                if chunk.is_empty() {
                    return if buf.is_empty() {
                        Err("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_FAILED".to_string())
                    } else {
                        Ok(buf)
                    };
                }
                if let Some(pos) = chunk.iter().position(|b| *b == b'\n') {
                    if buf.len() + pos > MAX_RESPONSE_BYTES {
                        return Err("FORGE_DESKTOP_LOCAL_TOOL_RESULT_TOO_LARGE".to_string());
                    }
                    buf.extend_from_slice(&chunk[..pos]);
                    self.stdout.consume(pos + 1);
                    return Ok(buf);
                }
                if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
                    return Err("FORGE_DESKTOP_LOCAL_TOOL_RESULT_TOO_LARGE".to_string());
                }
                buf.extend_from_slice(chunk);
                let len = chunk.len();
                self.stdout.consume(len);
            }
        };

        let raw_line = timeout(timeout_budget, read_bounded)
            .await
            .map_err(|_| timeout_error.to_string())??;
        let text = std::str::from_utf8(&raw_line)
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID")?;
        let result: Value = serde_json::from_str(text.trim_end())
            .map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID")?;
        if let (Some(expected), Some(actual)) = (
            expected_call_id,
            result.get("callId").and_then(Value::as_u64),
        ) {
            if expected != actual {
                return Err("FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID".to_string());
            }
        }
        if result.get("ok").and_then(Value::as_bool).is_none() {
            return Err("FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID".to_string());
        }
        Ok(result)
    }
}

pub(crate) async fn run_local_forge_tool_scoped<H: LocalApiHost + Sync>(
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
        return run_bot_extension_tool(&tool_name, arguments, allow_effects).await;
    }
    if session.is_none() {
        *session = Some(LocalToolSession::start(host).await?);
    }
    static CALL_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let call_id = CALL_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tool_session = session
        .as_mut()
        .ok_or("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE")?;
    let payload = json!({
        "callId": call_id,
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
    let outcome = tool_session
        .call(payload, tool_timeout, timeout_error)
        .await;
    if outcome.is_err() {
        if let Some(mut broken) = session.take() {
            let _ = broken._child.kill().await;
        }
    }
    outcome
}

pub(crate) async fn run_local_forge_tool<H: LocalApiHost + Sync>(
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
        host,
        session,
        repo_id,
        checkout_id,
        conversation_id,
        tool_name,
        arguments,
        allow_effects,
        false,
    )
    .await
}
