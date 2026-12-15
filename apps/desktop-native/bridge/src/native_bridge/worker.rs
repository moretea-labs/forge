use super::*;

/// Long-lived NDJSON stdio worker for `ForgeBridgePersistentWorker`.
/// Multiplexes concurrent requests by `id` on a single shared Tokio runtime
/// and exits cleanly on stdin EOF.
pub fn run_worker() -> i32 {
    let writer = std::sync::Arc::new(std::sync::Mutex::new(std::io::BufWriter::new(
        std::io::stdout(),
    )));
    tauri::async_runtime::block_on(async move {
        let stdin = std::io::stdin();
        let reader = std::io::BufReader::new(stdin.lock());
        let mut handles = Vec::new();
        for line_result in reader.lines() {
            let line = match line_result {
                Ok(l) => l,
                Err(_) => break,
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if trimmed.len() > 1_048_576 {
                let err = json!({ "id": "", "ok": false, "error": "FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE" });
                if let Ok(mut out) = writer.lock() {
                    let _ = writeln!(out, "{err}");
                    let _ = out.flush();
                }
                continue;
            }
            let parsed: Result<Value, _> = serde_json::from_str(trimmed);
            let value = match parsed {
                Ok(v) => v,
                Err(_) => {
                    let err = json!({ "id": "", "ok": false, "error": "FORGE_NATIVE_BRIDGE_JSON_INVALID" });
                    if let Ok(mut out) = writer.lock() {
                        let _ = writeln!(out, "{err}");
                        let _ = out.flush();
                    }
                    continue;
                }
            };
            let req_id = value
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let writer_clone = writer.clone();
            let handle = tokio::spawn(async move {
                let result = match required(&value, "operation") {
                    Ok(operation) => {
                        let args = value.get("arguments").unwrap_or(&Value::Null);
                        dispatch(&operation, args).await
                    }
                    Err(e) => Err(e),
                };
                let envelope = match result {
                    Ok(data) => json!({ "id": req_id, "ok": true, "data": data }),
                    Err(error) => json!({ "id": req_id, "ok": false, "error": error }),
                };
                if let Ok(mut out) = writer_clone.lock() {
                    let _ = writeln!(out, "{envelope}");
                    let _ = out.flush();
                }
            });
            handles.push(handle);
            if handles.len() > 64 {
                handles.retain(|h| !h.is_finished());
            }
        }
        for h in handles {
            let _ = h.await;
        }
    });
    0
}
