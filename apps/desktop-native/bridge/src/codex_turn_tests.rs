use super::*;
use std::os::unix::fs::PermissionsExt;
use std::sync::{Mutex as StdMutex, OnceLock};

fn codex_test_env_lock() -> &'static StdMutex<()> {
    static LOCK: OnceLock<StdMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| StdMutex::new(()))
}

struct FakeCodexHarness {
    dir: PathBuf,
    log_path: PathBuf,
    prev_env: Option<String>,
}

impl FakeCodexHarness {
    fn new(tool_name: &str, tool_args: Value) -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = env::temp_dir().join(format!("forge-codex-test-{}-{nonce}", std::process::id()));
        fs::create_dir_all(&dir).expect("create fake codex temp dir");
        let log_path = dir.join("rpc.log");
        let script_path = dir.join("fake-codex.py");
        let args_json = serde_json::to_string(&tool_args).expect("serialize tool args");
        let script = format!(
            r#"#!/usr/bin/env python3
import json, sys

if "login" in sys.argv and "status" in sys.argv:
    print("Logged in using ChatGPT", flush=True)
    sys.exit(0)

log_path = {log_path:?}
tool_name = {tool_name:?}
tool_args = json.loads({args_json:?})

def log(line):
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(line + "\n")
        f.flush()

def send(obj):
    print(json.dumps(obj), flush=True)

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        send({{"id": req_id, "result": {{}}}})
    elif method == "model/list":
        send({{"id": req_id, "result": {{"data": [{{"id": "gpt-5-codex", "isDefault": True}}]}}}})
    elif method == "thread/start":
        log("THREAD_MODEL:" + str(msg.get("params", {{}}).get("model")))
        send({{"id": req_id, "result": {{"thread": {{"id": "thr-test"}}}}}})
    elif method == "turn/start":
        send({{"id": req_id, "result": {{"turn": {{"id": "turn-test"}}}}}})
        send({{
            "id": 9001,
            "method": "item/tool/call",
            "params": {{
                "tool": tool_name,
                "callId": "call-test-1",
                "arguments": tool_args,
            }},
        }})
    elif method is None and req_id == 9001:
        log("TOOL_REPLY:" + json.dumps(msg.get("result")))
        send({{
            "method": "item/completed",
            "params": {{
                "threadId": "thr-test",
                "turnId": "turn-test",
                "item": {{"type": "agentMessage", "text": "Codex handled reply"}},
            }},
        }})
        send({{
            "method": "turn/completed",
            "params": {{
                "threadId": "thr-test",
                "turn": {{"id": "turn-test", "status": "completed"}},
            }},
        }})
"#,
            log_path = log_path.to_string_lossy(),
            tool_name = tool_name,
            args_json = args_json,
        );
        fs::write(&script_path, script).expect("write fake codex script");
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755))
            .expect("chmod fake codex script");
        let prev_env = env::var("FORGE_CODEX_EXECUTABLE").ok();
        env::set_var("FORGE_CODEX_EXECUTABLE", &script_path);
        Self { dir, log_path, prev_env }
    }

    fn read_log(&self) -> String {
        fs::read_to_string(&self.log_path).unwrap_or_default()
    }
}

impl Drop for FakeCodexHarness {
    fn drop(&mut self) {
        if let Some(ref prev) = self.prev_env {
            env::set_var("FORGE_CODEX_EXECUTABLE", prev);
        } else {
            env::remove_var("FORGE_CODEX_EXECUTABLE");
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct CodexLoopTestHost {
    progress: StdMutex<Vec<Value>>,
    response: StdMutex<Result<Value, String>>,
    cancel_on_tool: Option<tokio::sync::watch::Sender<bool>>,
}

impl LocalApiHost for CodexLoopTestHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        Err("unused in test".into())
    }
    fn emit_tool_progress(&self, payload: Value) {
        self.progress.lock().unwrap().push(payload);
    }
    fn emit_model_progress(&self, _payload: Value) {}
    fn execute_test_tool(&self, _payload: &Value) -> Option<Result<Value, String>> {
        if let Some(ref tx) = self.cancel_on_tool {
            let _ = tx.send(true);
        }
        Some(self.response.lock().unwrap().clone())
    }
}

#[test]
fn local_effect_helpers_format_phase_and_reconciliation_errors() {
    assert_eq!(local_effect_progress_phase(Some(LocalEffectOutcome::Succeeded), true), "completed");
    assert_eq!(local_effect_progress_phase(Some(LocalEffectOutcome::TerminalFailure), false), "failed");
    assert_eq!(local_effect_progress_phase(Some(LocalEffectOutcome::Unknown), false), "unknown");
    assert_eq!(local_effect_progress_phase(None, true), "completed");
    assert_eq!(local_effect_progress_phase(None, false), "failed");

    assert_eq!(
        local_effect_reconciliation_error(Some("req-1"), Some("FORGE_DESKTOP_RUNTIME_TIMEOUT")),
        "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:req-1:FORGE_DESKTOP_RUNTIME_TIMEOUT"
    );
    assert_eq!(
        local_effect_reconciliation_error(Some("req-2"), None),
        "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:req-2"
    );
    assert_eq!(
        local_effect_reconciliation_error(None, None),
        "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:unknown"
    );
}

#[test]
fn codex_turn_effectful_err_and_unknown_outcome_abort_with_reconciliation() {
    let _guard = codex_test_env_lock().lock().unwrap();
    tauri::async_runtime::block_on(async {
        shutdown_warm_codex_app_server().await;
        *codex_login_cache().write().await = None;

        // 1. Effectful tool transport Err aborts with FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED
        {
            let harness = FakeCodexHarness::new(
                "forge_mcp_call_tool",
                json!({ "id": "github", "toolName": "create_issue", "arguments": {} }),
            );
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Err("FORGE_DESKTOP_RUNTIME_TIMEOUT".into())),
                cancel_on_tool: None,
            };
            let (_tx, mut cancel) = tokio::sync::watch::channel(false);
            let mut session = None;
            let err = run_codex_chatgpt_turn(
                &host,
                &[json!({ "role": "user", "content": "Create issue" })],
                "system",
                &[],
                &mut session,
                None,
                None,
                "conv-codex-err".into(),
                false,
                true,
                &mut cancel,
            )
            .await
            .unwrap_err();
            assert!(
                err.starts_with("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:forge-desktop-codex-")
                    && err.ends_with(":FORGE_DESKTOP_RUNTIME_TIMEOUT"),
                "unexpected error: {err}"
            );
            assert!(
                host.progress.lock().unwrap().iter().any(|ev| ev["phase"] == "unknown"),
                "timeout Err must emit unknown progress phase"
            );
            assert!(
                !harness.read_log().contains("TOOL_REPLY:"),
                "Codex must not receive tool reply after effectful Err"
            );
            assert!(
                codex_app_server_pool().lock().await.is_none(),
                "aborted Codex child must not be returned to warm pool"
            );
        }

        // 2. Effectful LocalEffectOutcome::Unknown emits "unknown" phase and aborts for reconciliation
        {
            let harness = FakeCodexHarness::new(
                "apply_patch",
                json!({ "path": "README.md", "old_text": "a", "new_text": "b" }),
            );
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Ok(json!({ "ok": true, "result": { "status": "unknown" } }))),
                cancel_on_tool: None,
            };
            let (_tx, mut cancel) = tokio::sync::watch::channel(false);
            let mut session = None;
            let err = run_codex_chatgpt_turn(
                &host,
                &[json!({ "role": "user", "content": "Patch file" })],
                "system",
                &[],
                &mut session,
                Some("repo-1".into()),
                None,
                "conv-codex-unknown".into(),
                true,
                true,
                &mut cancel,
            )
            .await
            .unwrap_err();
            assert!(
                err.starts_with("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:forge-desktop-codex-"),
                "unexpected error: {err}"
            );
            let events = host.progress.lock().unwrap();
            assert!(events.iter().any(|ev| ev["phase"] == "output"));
            assert!(events.iter().any(|ev| ev["phase"] == "unknown"));
            assert!(
                !events.iter().any(|ev| ev["phase"] == "failed"),
                "Unknown outcome must emit unknown, not failed"
            );
            assert!(
                !harness.read_log().contains("TOOL_REPLY:"),
                "Codex must not receive tool reply after Unknown effect outcome"
            );
            assert!(codex_app_server_pool().lock().await.is_none());
        }

        // 3. Recoverable effectful TerminalFailure sends success:false back to Codex and completes
        {
            let harness = FakeCodexHarness::new(
                "forge_mcp_call_tool",
                json!({ "id": "github", "toolName": "create_issue", "arguments": {} }),
            );
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Ok(json!({
                    "ok": false,
                    "error": "EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED"
                }))),
                cancel_on_tool: None,
            };
            let (_tx, mut cancel) = tokio::sync::watch::channel(false);
            let mut session = None;
            let res = run_codex_chatgpt_turn_with_model(
                &host,
                &[json!({ "role": "user", "content": "Create issue" })],
                "system",
                &[],
                &mut session,
                None,
                None,
                "conv-codex-recoverable".into(),
                false,
                true,
                &mut cancel,
                Some("chosen-model"),
            )
            .await
            .expect("recoverable TerminalFailure should continue turn");
            assert_eq!(res["output"], "Codex handled reply");
            assert!(harness.read_log().contains("THREAD_MODEL:chosen-model"));
            assert!(host.progress.lock().unwrap().iter().any(|ev| ev["phase"] == "failed"));
            assert!(harness.read_log().contains("\"success\": false"));
            shutdown_warm_codex_app_server().await;
        }

        // 4. Non-effectful Err continues without reconciliation abort
        {
            let harness = FakeCodexHarness::new("forge_mcp_servers", json!({}));
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Err("FORGE_DESKTOP_RUNTIME_UNREACHABLE".into())),
                cancel_on_tool: None,
            };
            let (_tx, mut cancel) = tokio::sync::watch::channel(false);
            let mut session = None;
            let res = run_codex_chatgpt_turn(
                &host,
                &[json!({ "role": "user", "content": "List servers" })],
                "system",
                &[],
                &mut session,
                None,
                None,
                "conv-codex-readonly-err".into(),
                false,
                false,
                &mut cancel,
            )
            .await
            .expect("non-effectful Err should return success:false to Codex");
            assert_eq!(res["output"], "Codex handled reply");
            assert!(host.progress.lock().unwrap().iter().any(|ev| ev["phase"] == "failed"));
            assert!(harness.read_log().contains("\"success\": false"));
            shutdown_warm_codex_app_server().await;
        }

        // 5. Cancellation during effectful tool aborts before sending reply to Codex
        {
            let harness = FakeCodexHarness::new(
                "apply_patch",
                json!({ "path": "README.md", "old_text": "a", "new_text": "b" }),
            );
            let (tx, mut cancel) = tokio::sync::watch::channel(false);
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Ok(json!({ "ok": true, "result": { "status": "applied" } }))),
                cancel_on_tool: Some(tx),
            };
            let mut session = None;
            let err = run_codex_chatgpt_turn(
                &host,
                &[json!({ "role": "user", "content": "Patch and cancel" })],
                "system",
                &[],
                &mut session,
                Some("repo-1".into()),
                None,
                "conv-codex-cancel".into(),
                true,
                true,
                &mut cancel,
            )
            .await
            .unwrap_err();
            assert!(
                err.starts_with("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:forge-desktop-codex-"),
                "unexpected cancel error: {err}"
            );
            assert!(host.progress.lock().unwrap().iter().any(|ev| ev["phase"] == "completed"));
            assert!(!harness.read_log().contains("TOOL_REPLY:"));
            assert!(codex_app_server_pool().lock().await.is_none());
        }

        shutdown_warm_codex_app_server().await;
        *codex_login_cache().write().await = None;
    });
}

struct FakeCodexModelListHangHarness {
    dir: PathBuf,
    log_path: PathBuf,
    prev_env: Option<String>,
}

impl FakeCodexModelListHangHarness {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = env::temp_dir().join(format!("forge-codex-cancel-test-{}-{nonce}", std::process::id()));
        fs::create_dir_all(&dir).expect("create fake codex cancel temp dir");
        let log_path = dir.join("rpc.log");
        let script_path = dir.join("fake-codex-hang.py");
        let script = format!(
            r#"#!/usr/bin/env python3
import json, sys, time

if "login" in sys.argv and "status" in sys.argv:
    print("Logged in using ChatGPT", flush=True)
    sys.exit(0)

log_path = {log_path:?}

def log(line):
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(line + "\n")
        f.flush()

def send(obj):
    print(json.dumps(obj), flush=True)

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    method = msg.get("method")
    req_id = msg.get("id")
    if method:
        log("METHOD:" + method)
    if method == "initialize":
        send({{"id": req_id, "result": {{}}}})
    elif method == "model/list":
        # Hang until killed by cancellation
        time.sleep(30)
"#,
            log_path = log_path.to_string_lossy(),
        );
        fs::write(&script_path, script).expect("write fake codex hang script");
        fs::set_permissions(&script_path, fs::Permissions::from_mode(0o755))
            .expect("chmod fake codex hang script");
        let prev_env = env::var("FORGE_CODEX_EXECUTABLE").ok();
        env::set_var("FORGE_CODEX_EXECUTABLE", &script_path);
        Self { dir, log_path, prev_env }
    }

    fn read_log(&self) -> String {
        fs::read_to_string(&self.log_path).unwrap_or_default()
    }
}

impl Drop for FakeCodexModelListHangHarness {
    fn drop(&mut self) {
        if let Some(ref prev) = self.prev_env {
            env::set_var("FORGE_CODEX_EXECUTABLE", prev);
        } else {
            env::remove_var("FORGE_CODEX_EXECUTABLE");
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn codex_turn_cancellation_during_model_list_and_seen_watch_state_aborts() {
    let _guard = codex_test_env_lock().lock().unwrap();
    tauri::async_runtime::block_on(async {
        shutdown_warm_codex_app_server().await;
        *codex_login_cache().write().await = None;

        // 1. Pre-cancelled watch::Receiver with already-seen true value aborts immediately before spawning
        {
            let harness = FakeCodexModelListHangHarness::new();
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Ok(json!({ "ok": true }))),
                cancel_on_tool: None,
            };
            let (tx, mut cancel) = tokio::sync::watch::channel(false);
            tx.send(true).expect("send pre-cancel");
            let _ = cancel.borrow_and_update(); // mark true as already seen
            let mut session = None;
            let err = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                run_codex_chatgpt_turn(
                    &host,
                    &[json!({ "role": "user", "content": "Already cancelled" })],
                    "system",
                    &[],
                    &mut session,
                    None,
                    None,
                    "conv-codex-precancel".into(),
                    false,
                    false,
                    &mut cancel,
                ),
            )
            .await
            .expect("pre-cancelled turn must not hang")
            .unwrap_err();
            assert_eq!(err, "FORGE_DESKTOP_API_TURN_CANCELLED");
            assert!(
                harness.read_log().is_empty(),
                "pre-cancelled turn must not spawn or message codex app-server: {}",
                harness.read_log()
            );
            assert!(codex_app_server_pool().lock().await.is_none());
        }

        // 2. Cancellation while model/list is in flight propagates FORGE_DESKTOP_API_TURN_CANCELLED
        {
            let harness = FakeCodexModelListHangHarness::new();
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Ok(json!({ "ok": true }))),
                cancel_on_tool: None,
            };
            let (tx, mut cancel) = tokio::sync::watch::channel(false);
            let log_path = harness.log_path.clone();
            let cancel_task = tokio::spawn(async move {
                for _ in 0..100 {
                    if fs::read_to_string(&log_path)
                        .unwrap_or_default()
                        .contains("METHOD:model/list")
                    {
                        let _ = tx.send(true);
                        return;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                let _ = tx.send(true);
            });
            let mut session = None;
            let err = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                run_codex_chatgpt_turn(
                    &host,
                    &[json!({ "role": "user", "content": "Cancel during model/list" })],
                    "system",
                    &[],
                    &mut session,
                    None,
                    None,
                    "conv-codex-cancel-modellist".into(),
                    false,
                    false,
                    &mut cancel,
                ),
            )
            .await
            .expect("cancel during model/list must abort promptly")
            .unwrap_err();
            let _ = cancel_task.await;
            assert_eq!(err, "FORGE_DESKTOP_API_TURN_CANCELLED");
            let log = harness.read_log();
            assert!(log.contains("METHOD:model/list"), "expected model/list to start: {log}");
            assert!(!log.contains("METHOD:thread/start"), "cancelled turn must not proceed to thread/start: {log}");
            assert!(!log.contains("METHOD:turn/start"), "cancelled turn must not proceed to turn/start: {log}");
            assert!(codex_app_server_pool().lock().await.is_none());
        }

        // 3. Subsequent normal turn recovers cleanly on a fresh app-server
        {
            let _harness = FakeCodexHarness::new("forge_mcp_servers", json!({}));
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Ok(json!({ "ok": true, "result": { "servers": [] } }))),
                cancel_on_tool: None,
            };
            let (_tx, mut cancel) = tokio::sync::watch::channel(false);
            let mut session = None;
            let res = run_codex_chatgpt_turn(
                &host,
                &[json!({ "role": "user", "content": "Post-cancel turn" })],
                "system",
                &[],
                &mut session,
                None,
                None,
                "conv-codex-post-cancel".into(),
                false,
                false,
                &mut cancel,
            )
            .await
            .expect("normal turn after model/list cancellation should succeed");
            assert_eq!(res["output"], "Codex handled reply");
            assert!(codex_app_server_pool().lock().await.is_some());
        }

        shutdown_warm_codex_app_server().await;
        *codex_login_cache().write().await = None;
    });
}

struct CodexSequenceTestHost {
    progress: StdMutex<Vec<Value>>,
    responses: StdMutex<std::collections::VecDeque<Result<Value, String>>>,
}

impl LocalApiHost for CodexSequenceTestHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        Err("unused in test".into())
    }
    fn emit_tool_progress(&self, payload: Value) {
        self.progress.lock().unwrap().push(payload);
    }
    fn emit_model_progress(&self, _payload: Value) {}
    fn execute_test_tool(&self, _payload: &Value) -> Option<Result<Value, String>> {
        Some(
            self.responses
                .lock()
                .unwrap()
                .pop_front()
                .expect("expected queued test tool response"),
        )
    }
}

#[test]
fn codex_turn_run_command_pause_terminates_child_without_poisoning_warm_pool() {
    let _guard = codex_test_env_lock().lock().unwrap();
    tauri::async_runtime::block_on(async {
        shutdown_warm_codex_app_server().await;
        *codex_login_cache().write().await = None;

        // 1. run_command pauses while waiting on a running managed process
        {
            let harness = FakeCodexHarness::new(
                "run_command",
                json!({ "command": ["sleep", "60"], "timeout_ms": 1000 }),
            );
            let host = CodexSequenceTestHost {
                progress: StdMutex::new(Vec::new()),
                responses: StdMutex::new(std::collections::VecDeque::from([
                    Ok(json!({
                        "ok": true,
                        "result": {
                            "accepted": true,
                            "completed": false,
                            "status": "running",
                            "processId": "proc_pause_766"
                        }
                    })),
                    Ok(json!({
                        "ok": true,
                        "result": {
                            "processId": "proc_pause_766",
                            "completed": false,
                            "observationInterrupted": true
                        }
                    })),
                    // Read-only git_status probe run on process pause for workspace fingerprint
                    Ok(json!({
                        "ok": true,
                        "result": {}
                    })),
                ])),
            };
            let (_tx, mut cancel) = tokio::sync::watch::channel(false);
            let mut session = None;
            let res = run_codex_chatgpt_turn(
                &host,
                &[json!({ "role": "user", "content": "Run long command" })],
                "system",
                &[],
                &mut session,
                Some("repo-1".into()),
                None,
                "conv-codex-pause".into(),
                true,
                true,
                &mut cancel,
            )
            .await
            .expect("run_command pause should return local_api_process_pause payload");

            assert!(
                res["output"]
                    .as_str()
                    .is_some_and(|text| text.contains("proc_pause_766")),
                "pause output should reference running processId: {res}"
            );
            assert_eq!(res["toolEvents"][0]["name"], "run_command");
            assert_eq!(res["toolEvents"][0]["status"], "running");
            assert_eq!(res["toolEvents"][0]["processId"], "proc_pause_766");
            assert!(
                host.progress
                    .lock()
                    .unwrap()
                    .iter()
                    .any(|ev| ev["phase"] == "running" && ev["processId"] == "proc_pause_766"),
                "running progress event should be emitted before pause"
            );
            assert!(
                !harness.read_log().contains("TOOL_REPLY:"),
                "paused Codex process must not receive a spurious tool reply"
            );
            assert!(
                codex_app_server_pool().lock().await.is_none(),
                "mid-turn paused Codex child must not be returned to warm pool"
            );
        }

        // 2. Follow-up turn spawns a fresh app-server cleanly without stale mid-turn state
        {
            let harness = FakeCodexHarness::new("forge_mcp_servers", json!({}));
            let host = CodexLoopTestHost {
                progress: StdMutex::new(Vec::new()),
                response: StdMutex::new(Ok(json!({ "ok": true, "result": { "servers": [] } }))),
                cancel_on_tool: None,
            };
            let (_tx, mut cancel) = tokio::sync::watch::channel(false);
            let mut session = None;
            let res = run_codex_chatgpt_turn(
                &host,
                &[json!({ "role": "user", "content": "Follow-up turn" })],
                "system",
                &[],
                &mut session,
                None,
                None,
                "conv-codex-followup".into(),
                false,
                false,
                &mut cancel,
            )
            .await
            .expect("follow-up turn after run_command pause should succeed cleanly");
            assert_eq!(res["output"], "Codex handled reply");
            assert!(harness.read_log().contains("\"success\": true"));
            assert!(
                codex_app_server_pool().lock().await.is_some(),
                "completed follow-up turn should populate warm pool cleanly"
            );
        }

        shutdown_warm_codex_app_server().await;
        *codex_login_cache().write().await = None;
    });
}
