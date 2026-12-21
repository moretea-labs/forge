use super::{
    enqueue_steer_message, local_api_terminal_progress, new_local_api_steer_queue, required,
    resolve_repository_effect_access, run_local_api_turn_with_steer, sequence_local_api_event,
    LocalApiHost,
};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

pub(super) struct NativeApiTurnRequest {
    pub(super) messages: Vec<Value>,
    pub(super) repo_id: Option<String>,
    pub(super) checkout_id: Option<String>,
    pub(super) conversation_id: String,
    pub(super) provider: String,
    pub(super) model: Option<String>,
    // Request-scoped ceiling only; the canonical repository AccessPolicy
    // remains the sole source of write authority.
    pub(super) allow_effects: bool,
}

pub(super) fn parse_api_turn_request(value: &Value) -> Result<NativeApiTurnRequest, String> {
    let messages = value
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .ok_or("FORGE_NATIVE_API_MESSAGES_REQUIRED")?;
    let conversation_id = required(value, "conversationId")?;
    let repo_id = value
        .get("repoId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned);
    let checkout_id = value
        .get("checkoutId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned);
    let provider = value
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("api");
    let valid_api_profile = provider.strip_prefix("api:").is_some_and(|profile_id| {
        !profile_id.is_empty()
            && profile_id.len() <= 64
            && profile_id
                .chars()
                .all(|char| char.is_ascii_alphanumeric() || "._-".contains(char))
    });
    if provider != "api" && provider != "codex_chatgpt" && !valid_api_profile {
        return Err("FORGE_NATIVE_API_PROVIDER_INVALID".into());
    }
    let allow_effects = match value.get("allowEffects") {
        None => true, // Old clients still receive no more than canonical Forge policy.
        Some(Value::Bool(enabled)) => *enabled,
        Some(_) => return Err("FORGE_NATIVE_API_EFFECTS_INVALID".into()),
    };
    Ok(NativeApiTurnRequest {
        messages,
        repo_id,
        checkout_id,
        conversation_id,
        provider: provider.to_string(),
        model: value
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        allow_effects,
    })
}

pub(super) fn native_tool_script_for_executable(executable: &Path) -> Result<PathBuf, String> {
    let macos = executable
        .parent()
        .ok_or("FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE")?;
    let contents = macos
        .parent()
        .ok_or("FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE")?;
    Ok(contents.join("Resources/forge-local-tool.mjs"))
}

fn write_api_turn_event(value: Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{value}");
    let _ = stdout.flush();
}

pub(super) struct SilentNativeApiHost;
impl LocalApiHost for SilentNativeApiHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        let executable =
            std::env::current_exe().map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE")?;
        native_tool_script_for_executable(&executable)
    }
    fn emit_tool_progress(&self, _payload: Value) {}
    fn emit_model_progress(&self, _payload: Value) {}
}

struct NativeApiHost {
    sequence: std::sync::atomic::AtomicU64,
}
impl LocalApiHost for NativeApiHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        let executable =
            std::env::current_exe().map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE")?;
        native_tool_script_for_executable(&executable)
    }

    fn emit_tool_progress(&self, payload: Value) {
        write_api_turn_event(
            json!({ "type":"progress", "data":sequence_local_api_event(payload, &self.sequence) }),
        );
    }
    fn emit_model_progress(&self, payload: Value) {
        write_api_turn_event(
            json!({ "type":"progress", "data":sequence_local_api_event(payload, &self.sequence) }),
        );
    }
}

fn read_bounded_first_line(max_bytes: usize) -> Result<String, String> {
    let stdin = std::io::stdin();
    let mut reader = std::io::BufReader::new(stdin.lock());
    let mut buf = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .map_err(|_| "FORGE_NATIVE_API_READ_FAILED")?;
        if available.is_empty() {
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..pos];
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                reader.consume(pos + 1);
                return Err("FORGE_NATIVE_API_REQUEST_INVALID".into());
            }
            buf.extend_from_slice(chunk);
            reader.consume(pos + 1);
            break;
        }
        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            reader.consume(len);
            return Err("FORGE_NATIVE_API_REQUEST_INVALID".into());
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    if buf.is_empty() {
        return Err("FORGE_NATIVE_API_REQUEST_INVALID".into());
    }
    String::from_utf8(buf).map_err(|_| "FORGE_NATIVE_API_JSON_INVALID".into())
}

pub fn run_api_turn() -> i32 {
    let request = (|| -> Result<NativeApiTurnRequest, String> {
        let first = read_bounded_first_line(1_048_576)?;
        let value: Value =
            serde_json::from_str(first.trim_end()).map_err(|_| "FORGE_NATIVE_API_JSON_INVALID")?;
        parse_api_turn_request(&value)
    })();
    let request = match request {
        Ok(request) => request,
        Err(error) => {
            write_api_turn_event(json!({ "type":"result", "ok":false, "error":error }));
            return 0;
        }
    };

    let (cancel_sender, mut cancel_receiver) = tokio::sync::watch::channel(false);
    let steer_queue = new_local_api_steer_queue();
    let cancel_reader = cancel_sender.clone();
    let steer_reader = std::sync::Arc::clone(&steer_queue);
    let steer_conversation_id = request.conversation_id.clone();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else {
                break;
            };
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match value.get("action").and_then(Value::as_str) {
                Some("cancel") => {
                    let _ = cancel_reader.send(true);
                    break;
                }
                Some("steer") => {
                    if let Some(content) = value.get("content").and_then(Value::as_str) {
                        if let Ok(queued) = enqueue_steer_message(&steer_reader, content) {
                            write_api_turn_event(json!({
                                "type": "progress",
                                "data": {
                                    "conversationId": steer_conversation_id,
                                    "kind": "steer_queued",
                                    "queuedCount": queued,
                                }
                            }));
                        }
                    }
                }
                _ => {}
            }
        }
    });

    // Keep one sender owned by the turn itself. EOF on the parent pipe means
    // "no more control frames", not "cancel channel failed".
    let _cancel_channel_lifetime = cancel_sender;
    let host = NativeApiHost {
        sequence: std::sync::atomic::AtomicU64::new(0),
    };
    let terminal_conversation_id = request.conversation_id.clone();
    let result = tauri::async_runtime::block_on(async {
        let repository_effect_access = resolve_repository_effect_access(
            request.repo_id.as_deref(),
            request.checkout_id.as_deref(),
        )
        .await?;
        let turn_result = run_local_api_turn_with_steer(
            &host,
            request.messages,
            request.repo_id,
            request.checkout_id,
            request.conversation_id,
            Some(request.provider),
            request.model,
            repository_effect_access && request.allow_effects,
            request.allow_effects,
            &mut cancel_receiver,
            Some(&steer_queue),
        )
        .await;
        crate::codex_turn::shutdown_warm_codex_app_server().await;
        turn_result
    });
    host.emit_model_progress(local_api_terminal_progress(
        &terminal_conversation_id,
        &result,
    ));
    match result {
        Ok(data) => write_api_turn_event(json!({ "type":"result", "ok":true, "data":data })),
        Err(error) => write_api_turn_event(json!({ "type":"result", "ok":false, "error":error })),
    }
    0
}
