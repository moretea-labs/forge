use super::*;
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex, Semaphore};

const WORKER_MAX_LINE_BYTES: usize = 1_048_576;
const WORKER_MAX_CONCURRENCY: usize = 24;

pub(crate) fn is_supported_push_event(event: &str) -> bool {
    matches!(
        event,
        "task.updated" | "decision.created" | "autopilot.changed"
    )
}

pub(crate) fn format_push_event_frame(event: &str, payload: &Value) -> Option<String> {
    if !is_supported_push_event(event) {
        return None;
    }
    Some(json!({ "event": event, "payload": payload }).to_string())
}

fn push_event_for_operation(operation: &str, args: &Value) -> Option<&'static str> {
    match operation {
        "control_user_request" => Some("decision.created"),
        "autopilot_control" => {
            let action = args
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            if action == "status" {
                None
            } else {
                Some("autopilot.changed")
            }
        }
        "create_requirement"
        | "revise_requirement"
        | "archive_requirement"
        | "unarchive_requirement"
        | "delete_requirement"
        | "control_project_schedule"
        | "create_project_schedule"
        | "update_project_schedule" => Some("task.updated"),
        _ => None,
    }
}

fn is_cancellable_operation(op: &str) -> bool {
    op.starts_with("read_")
        || matches!(
            op,
            "project_list" | "project_get" | "project_resolve" | "ext_catalog" | "ext_subsystem_ui"
        )
}

fn read_bounded_line_sync<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> std::io::Result<Option<Result<String, ()>>> {
    let mut buf = Vec::new();
    let mut exceeded = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if buf.is_empty() && !exceeded {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..pos];
            if !exceeded && buf.len().saturating_add(chunk.len()) <= max_bytes {
                buf.extend_from_slice(chunk);
            } else {
                exceeded = true;
            }
            reader.consume(pos + 1);
            break;
        } else {
            let len = available.len();
            if !exceeded && buf.len().saturating_add(len) <= max_bytes {
                buf.extend_from_slice(available);
            } else {
                exceeded = true;
                buf.clear();
            }
            reader.consume(len);
        }
    }
    if exceeded {
        return Ok(Some(Err(())));
    }
    match String::from_utf8(buf) {
        Ok(text) => Ok(Some(Ok(text))),
        Err(_) => Ok(Some(Err(()))),
    }
}

/// Long-lived NDJSON stdio worker for `ForgeBridgePersistentWorker`.
/// Isolates blocking stdin/stdout I/O onto dedicated OS threads (never stalling
/// Tokio workers), bounds concurrency, supports read-only cancel frames, and
/// guarantees panic-safe error envelopes.
pub fn run_worker() -> i32 {
    let (in_tx, mut in_rx) = mpsc::channel::<Result<String, ()>>(64);
    let (out_tx, mut out_rx) = mpsc::channel::<String>(64);

    let reader_thread = std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut reader = std::io::BufReader::new(stdin.lock());
        while let Ok(Some(line_res)) = read_bounded_line_sync(&mut reader, WORKER_MAX_LINE_BYTES) {
            if in_tx.blocking_send(line_res).is_err() {
                break;
            }
        }
    });

    let writer_thread = std::thread::spawn(move || {
        let stdout = std::io::stdout();
        let mut writer = std::io::BufWriter::new(stdout.lock());
        while let Some(line) = out_rx.blocking_recv() {
            if writeln!(writer, "{line}").is_err() {
                break;
            }
            if out_rx.is_empty() && writer.flush().is_err() {
                break;
            }
        }
        let _ = writer.flush();
    });

    tauri::async_runtime::block_on(async move {
        let semaphore = Arc::new(Semaphore::new(WORKER_MAX_CONCURRENCY));
        let cancellable_tasks: Arc<Mutex<HashMap<String, tokio::task::AbortHandle>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let mut handles = Vec::new();

        while let Some(line_result) = in_rx.recv().await {
            let line = match line_result {
                Ok(l) => l,
                Err(()) => {
                    let err = json!({ "id": "", "ok": false, "error": "FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE" });
                    let _ = out_tx.send(err.to_string()).await;
                    continue;
                }
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let value: Value = match serde_json::from_str(trimmed) {
                Ok(v) => v,
                Err(_) => {
                    let err = json!({ "id": "", "ok": false, "error": "FORGE_NATIVE_BRIDGE_JSON_INVALID" });
                    let _ = out_tx.send(err.to_string()).await;
                    continue;
                }
            };
            if let Some(cancel_id) = value.get("cancel").and_then(Value::as_str) {
                if let Some(abort_handle) = cancellable_tasks.lock().await.remove(cancel_id) {
                    abort_handle.abort();
                }
                continue;
            }
            let req_id = value
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let timeout_ms = value
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .map(|ms| ms.clamp(500, 180_000));
            let op_cancellable = value
                .get("operation")
                .and_then(Value::as_str)
                .is_some_and(is_cancellable_operation);

            let tx_clone = out_tx.clone();
            let event_tx = out_tx.clone();
            let sem_clone = semaphore.clone();
            let cancel_map = cancellable_tasks.clone();
            let req_id_outer = req_id.clone();

            let inner = tokio::spawn(async move {
                let _permit = match sem_clone.acquire_owned().await {
                    Ok(permit) => permit,
                    Err(_) => return Err("FORGE_NATIVE_BRIDGE_WORKER_CLOSED".to_string()),
                };
                let operation = required(&value, "operation")?;
                let args = value.get("arguments").unwrap_or(&Value::Null);
                let event_to_emit = push_event_for_operation(&operation, args);
                let fut = dispatch(&operation, args);
                let res = if let Some(ms) = timeout_ms {
                    if op_cancellable {
                        match tokio::time::timeout(std::time::Duration::from_millis(ms), fut).await
                        {
                            Ok(res) => res,
                            Err(_) => Err("FORGE_NATIVE_BRIDGE_TIMEOUT".to_string()),
                        }
                    } else {
                        fut.await
                    }
                } else {
                    fut.await
                };
                if res.is_ok() {
                    if let Some(event_name) = event_to_emit {
                        if let Some(frame) =
                            format_push_event_frame(event_name, &json!({ "operation": operation }))
                        {
                            let _ = event_tx.try_send(frame);
                        }
                    }
                }
                res
            });

            if op_cancellable && !req_id_outer.is_empty() {
                cancellable_tasks
                    .lock()
                    .await
                    .insert(req_id_outer.clone(), inner.abort_handle());
            }

            let monitor = tokio::spawn(async move {
                let outcome = inner.await;
                if op_cancellable && !req_id_outer.is_empty() {
                    cancel_map.lock().await.remove(&req_id_outer);
                }
                let envelope = match outcome {
                    Ok(Ok(data)) => json!({ "id": req_id_outer, "ok": true, "data": data }),
                    Ok(Err(error)) => json!({ "id": req_id_outer, "ok": false, "error": error }),
                    Err(join_err) if join_err.is_cancelled() => return,
                    Err(_) => json!({
                        "id": req_id_outer,
                        "ok": false,
                        "error": "FORGE_NATIVE_BRIDGE_WORKER_PANIC"
                    }),
                };
                let _ = tx_clone.send(envelope.to_string()).await;
            });
            handles.push(monitor);
            if handles.len() > 64 {
                handles.retain(|h| !h.is_finished());
            }
        }
        for h in handles {
            let _ = h.await;
        }
        crate::codex_turn::shutdown_warm_codex_app_server().await;
        drop(out_tx);
    });
    let _ = reader_thread.join();
    let _ = writer_thread.join();
    0
}
