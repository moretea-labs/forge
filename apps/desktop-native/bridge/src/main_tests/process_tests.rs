use super::*;

#[test]
fn model_http_wait_cancels_without_claiming_a_tool_was_cancelled() {
    use std::{io::Read, net::TcpListener, thread, time::Duration};
    let listener = TcpListener::bind("127.0.0.1:0").expect("mock socket");
    let port = listener.local_addr().expect("mock port").port();
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().expect("request accepted");
        socket.set_read_timeout(Some(Duration::from_secs(3))).expect("timeout");
        let mut buf = [0u8; 2048];
        let received = socket.read(&mut buf).expect("request headers");
        assert!(received > 0);
        // Simulate an API provider that would not reply promptly.
        thread::sleep(Duration::from_millis(300));
    });
    let result = tauri::async_runtime::block_on(async {
        let (tx, mut cancellation) = tokio::sync::watch::channel(false);
        let cancel = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            tx.send(true).expect("cancel receiver active");
        });
        let client = reqwest::Client::builder().timeout(Duration::from_secs(3))
            .build().expect("client");
        let host = RecordingStreamHost::default();
        let endpoint = format!("http://127.0.0.1:{port}/v1");
        let body = json!({"stream":true,"model":"test-model",
            "messages":[{"role":"user","content":"test"}]});
        let result = request_local_api_round_stream_cancellable(
            &host, "conv-cancel", &client, &endpoint, "openai", None,
            &body, &mut cancellation,
        ).await;
        cancel.await.expect("cancel delivered");
        result
    });
    assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TURN_CANCELLED");
    server.join().expect("server joined");
}

#[test]
fn api_turn_errors_keep_completed_effect_identity() {
    assert_eq!(
        contextualize_api_turn_error("FORGE_DESKTOP_API_TURN_CANCELLED".into(),None),
        "FORGE_DESKTOP_API_TURN_CANCELLED"
    );
    assert_eq!(
        contextualize_api_turn_error("FORGE_DESKTOP_API_TURN_CANCELLED".into(),Some("effect-1")),
        "FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:effect-1"
    );
    assert_eq!(
        contextualize_api_turn_error("FORGE_DESKTOP_API_HTTP_503".into(),Some("effect-2")),
        "FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:effect-2:FORGE_DESKTOP_API_HTTP_503"
    );
    assert_eq!(
        contextualize_api_turn_error(
            "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:effect-3".into(),Some("effect-2")
        ),
        "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:effect-3"
    );
}

#[test]
fn effect_acceptance_is_not_completion() {
    assert_eq!(local_effect_outcome("git_commit", &json!({"ok":true,"result":{
        "commit":{"committed":true,"checkoutId":"checkout_a","after":{"head":"abc123"}}
    }})), LocalEffectOutcome::Succeeded);
    assert_eq!(local_effect_outcome("git_commit", &json!({"ok":true,"result":{
        "commit":{"committed":false,"error":{"code":"GIT_NOTHING_STAGED"}}
    }})), LocalEffectOutcome::TerminalFailure);
    assert_eq!(local_effect_outcome("git_commit", &json!({"ok":true,"result":{
        "accepted":true,"status":"running"
    }})), LocalEffectOutcome::Unknown);
    assert_eq!(local_effect_outcome("run_command", &json!({"ok":true,"result":{
        "accepted":true,"status":"succeeded","exitCode":0
    }})), LocalEffectOutcome::Succeeded);
    assert_eq!(local_effect_outcome("run_command", &json!({"ok":false,"result":{
        "status":"succeeded","exitCode":0
    }})), LocalEffectOutcome::TerminalFailure);
    assert_eq!(local_effect_outcome("run_command", &json!({"result":{
        "status":"succeeded","exitCode":0
    }})), LocalEffectOutcome::TerminalFailure);
    assert_eq!(local_effect_outcome("run_command", &json!({"ok":true,"result":{
        "accepted":true,"status":"running"
    }})), LocalEffectOutcome::Unknown);
    assert_eq!(local_effect_outcome("run_command", &json!({"ok":true,"result":{
        "accepted":true,"status":"failed","exitCode":1
    }})), LocalEffectOutcome::TerminalFailure);
    assert_eq!(local_effect_outcome("apply_patch", &json!({"ok":true,"result":{
        "status":"applied"
    }})), LocalEffectOutcome::Succeeded);
    assert_eq!(local_effect_outcome("apply_patch", &json!({"ok":false,"result":{
        "status":"partial","terminal":true
    }})), LocalEffectOutcome::TerminalFailure);
    assert_eq!(local_effect_outcome("apply_patch", &json!({"ok":false,"result":{
        "status":"failed","terminal":true
    }})), LocalEffectOutcome::TerminalFailure);
}

#[test]
fn lightweight_process_receipts_preserve_join_and_pause_identity() {
    let id = "lightweight:12345678-1234-4abc-8def-1234567890ab";
    for status in ["starting", "running", "running_recovered"] {
        let pending = json!({"ok":true,"result":{
            "accepted":true,"status":status,"processId":id
        }});
        assert_eq!(local_running_process_id(&pending), Some(id));
    }
    for invalid in ["lightweight:", "lightweight:abc", "lightweight:1234567812344abc8def1234567890ab",
        "lightweight:12345678-1234-4abc-8def-1234567890ag",
        "lightweight:12345678-1234-4abc-8def-1234567890ab/other"] {
        assert!(local_running_process_id(&json!({"ok":true,"result":{
            "accepted":true,"status":"running","processId":invalid
        }})).is_none());
    }
    for receipt in [
        json!({"ok":false,"result":{"accepted":true,"status":"running","processId":id}}),
        json!({"ok":true,"result":{"accepted":false,"status":"running","processId":id}}),
        json!({"ok":true,"result":{"accepted":true,"status":"succeeded","processId":id}}),
    ] {
        assert!(local_running_process_id(&receipt).is_none());
    }
    let events = [json!({"name":"run_command","status":"running","processId":id})];
    let paused = local_api_process_pause(id, 1, &events);
    assert_eq!(paused["incomplete"], true);
    assert_eq!(paused["toolEvents"][0]["processId"], id);
    assert!(paused["output"].as_str().unwrap().contains(id));
    for (status, exit_code, outcome) in [
        ("succeeded", json!(0), LocalEffectOutcome::Succeeded),
        ("failed", json!(1), LocalEffectOutcome::TerminalFailure),
        ("completed_unknown", Value::Null, LocalEffectOutcome::Unknown),
    ] {
        let query = json!({"ok":true,"result":{
            "processId":id,"completed":true,"status":status,"exitCode":exit_code
        }});
        let terminal = local_terminal_process_receipt(id, &query).unwrap();
        assert_eq!(terminal["result"]["processId"], id);
        assert_eq!(local_effect_outcome("run_command", &terminal), outcome);
        assert!(local_terminal_process_receipt("proc_other", &query).is_none());
    }
}

#[tokio::test]
async fn lightweight_process_wait_queries_only_the_original_bound_handle() {
    struct ProcessHost {
        query: Value,
        calls: std::sync::Mutex<Vec<Value>>,
    }
    impl LocalApiHost for ProcessHost {
        fn packaged_tool_script(&self) -> Result<PathBuf, String> { panic!("test executor only") }
        fn emit_tool_progress(&self, _: Value) {}
        fn emit_model_progress(&self, _: Value) {}
        fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
            self.calls.lock().unwrap().push(payload.clone());
            Some(Ok(self.query.clone()))
        }
    }
    let id = "lightweight:12345678-1234-4abc-8def-1234567890ab";
    let (_, cancel) = tokio::sync::watch::channel(false);
    for (query, expected) in [
        (json!({"ok":true,"result":{"processId":id,"completed":true,
            "status":"succeeded","exitCode":0,"stdoutTail":"done"}}), true),
        (json!({"ok":true,"result":{"processId":id,"completed":true,
            "observationInterrupted":true,"status":"succeeded","exitCode":0,"stdoutTail":"done"}}), true),
        (json!({"ok":false,"error":"PROCESS_HANDLE_PRINCIPAL_MISMATCH"}), false),
        (json!({"ok":false,"error":"LOCAL_FORGE_PROCESS_CHECKOUT_MISMATCH"}), false),
        (json!({"ok":true,"result":{"processId":"proc_other","completed":true,
            "status":"succeeded","exitCode":0}}), false),
    ] {
        let host = ProcessHost { query, calls: Default::default() };
        let result = local_wait_running_process(&host, &mut None, "repo_test",
            Some("checkout_test"), "conversation_test", id, 1_000, &cancel).await;
        assert_eq!(result.is_some(), expected);
        if let Some(receipt) = result {
            assert_eq!(receipt["result"]["processId"], id);
            assert_eq!(receipt["result"]["stdoutTail"], "done");
        }
        let calls = host.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["tool"], "process_status");
        assert_eq!(calls[0]["arguments"]["process_id"], id);
        assert_eq!(calls[0]["repoId"], "repo_test");
        assert_eq!(calls[0]["checkoutId"], "checkout_test");
        assert_eq!(calls[0]["conversationId"], "conversation_test");
        assert_eq!(calls[0]["allowEffects"], false);
    }
}

#[tokio::test]
async fn interrupted_process_observation_pauses_without_reattaching() {
    struct InterruptedHost(std::sync::Mutex<Vec<Value>>);
    impl LocalApiHost for InterruptedHost {
        fn packaged_tool_script(&self) -> Result<PathBuf, String> { panic!("test executor only") }
        fn emit_tool_progress(&self, _: Value) {}
        fn emit_model_progress(&self, _: Value) {}
        fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
            let mut calls = self.0.lock().unwrap();
            calls.push(payload.clone());
            // Bound the RED fixture: an unwanted reattach returns a terminal
            // result immediately instead of spinning until the wait budget.
            Some(Ok(json!({"ok":true,"result":{
                "processId":payload["arguments"]["process_id"],
                "completed":calls.len() > 1,"observationInterrupted":true,
                "status":if calls.len() > 1 { "succeeded" } else { "running" },
                "exitCode":0
            }})))
        }
    }
    for id in ["proc_interrupted_123", "lightweight:12345678-1234-4abc-8def-1234567890ab"] {
        let host = InterruptedHost(Default::default());
        let (_sender, cancel) = tokio::sync::watch::channel(false);
        let result = local_wait_running_process(&host, &mut None, "repo_test",
            Some("checkout_test"), "conversation_test", id, 1_000, &cancel).await;
        let calls = host.0.lock().unwrap();
        assert_eq!(calls.len(), 1, "interrupted observation must not silently reattach");
        assert!(result.is_none(), "caller must pause with the original Process identity");
        assert_eq!(calls[0]["tool"], "process_status");
        assert_eq!(calls[0]["arguments"]["process_id"], id);
        let paused = local_api_process_pause(id, 1, &[]);
        assert_eq!(paused["incomplete"], true);
        assert!(paused["output"].as_str().unwrap().contains(id));
    }
}

#[test]
fn process_output_preserves_json_and_terminal_diagnostics_under_budget() {
    for name in ["run_command", "process_status", "process_cancel"] {
        for text in ["long output".repeat(1_000), "\"\\\n\t\u{0001}中文🫖".repeat(1_000)] {
            let receipt = json!({"ok":true,"result":{
                "processId":"lightweight:12345678-1234-4abc-8def-1234567890ab",
                "status":"failed","completed":true,"accepted":true,"ok":false,
                "exitCode":17,"timedOut":true,"cancelled":false,
                "stdoutTail":text,"stderrTail":format!("stderr: {text}")
            }});
            let output = local_api_tool_output(name, &receipt);
            assert!(output.chars().count() <= 2_000);
            let parsed: Value = serde_json::from_str(&output).expect("bounded output remains valid JSON");
            for key in ["processId", "status", "completed", "accepted", "ok", "exitCode", "timedOut", "cancelled"] {
                assert_eq!(parsed["result"][key], receipt["result"][key], "{key}");
            }
            assert_eq!(parsed["ok"], true);
            assert_eq!(parsed["result"]["outputTruncated"], true);
            assert!(!parsed["result"]["stdoutTail"].as_str().unwrap().is_empty());
            assert!(parsed["result"]["stderrTail"].as_str().unwrap().starts_with("stderr: "));
        }
    }
    let small = json!({"ok":true,"result":{"status":"succeeded","exitCode":0,"stdout":"done","stderr":""}});
    assert_eq!(local_api_tool_output("run_command", &small), small.to_string());
}

#[test]
fn managed_process_receipt_pauses_without_replaying_the_command() {
    let pending = json!({"ok":true,"result":{
        "accepted":true,"status":"running","processId":"proc_abc_123"
    }});
    assert_eq!(local_running_process_id(&pending),Some("proc_abc_123"));
    assert_eq!(local_running_process_id(&json!({"ok":true,"result":{
        "accepted":true,"status":"running"
    }})),None);
    assert_eq!(local_running_process_id(&json!({"ok":true,"result":{
        "accepted":true,"status":"succeeded","processId":"proc_abc_123"
    }})),None);
    for status in ["starting","running_recovered"] {
        assert_eq!(local_running_process_id(&json!({"ok":true,"result":{
            "accepted":true,"status":status,"processId":"proc_abc_123"
        }})),Some("proc_abc_123"));
    }
    let events = [json!({"name":"run_command","status":"running",
        "processId":"proc_abc_123","requestId":"effect-1"})];
    let paused = local_api_process_pause("proc_abc_123",1,&events);
    assert_eq!(paused["incomplete"],true);
    assert_eq!(paused["toolEvents"][0]["processId"],"proc_abc_123");
    assert!(paused["output"].as_str().unwrap().contains("process_status"));
    assert!(paused["output"].as_str().unwrap().contains("terminal state is not confirmed yet"));
    assert!(local_tool_catalog(false).iter().any(|tool|
        tool.pointer("/function/name").and_then(Value::as_str)==Some("process_status")
    ));
}

#[tokio::test]
async fn await_with_cancel_aborts_pending_wait_immediately_and_ignores_dropped_sender() {
    // 1. Pre-cancelled (including already-seen) receiver returns None without polling future.
    let (tx, mut rx) = tokio::sync::watch::channel(false);
    tx.send(true).unwrap();
    let _ = *rx.borrow_and_update();
    let polled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let polled_clone = polled.clone();
    let res = await_with_cancel(&rx, async move {
        polled_clone.store(true, std::sync::atomic::Ordering::SeqCst);
        42
    }).await;
    assert_eq!(res, None);
    assert!(!polled.load(std::sync::atomic::Ordering::SeqCst));

    // 2. In-flight wait cancels promptly when receiver flips true (well under 10s).
    let (tx, rx) = tokio::sync::watch::channel(false);
    let started = tokio::time::Instant::now();
    let cancel_task = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        let _ = tx.send(true);
    });
    let res = await_with_cancel(&rx, async {
        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        99
    }).await;
    cancel_task.await.unwrap();
    assert_eq!(res, None);
    assert!(started.elapsed() < std::time::Duration::from_secs(1));

    // 3. Dropped sender does not spuriously cancel or busy-spin a completing wait.
    let (tx, rx) = tokio::sync::watch::channel(false);
    drop(tx);
    let res = await_with_cancel(&rx, async {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        "done"
    }).await;
    assert_eq!(res, Some("done"));
}

#[tokio::test]
async fn agent_process_interrupted_observation_pauses_without_reattaching() {
    struct InterruptedHost(std::sync::Mutex<Vec<Value>>);
    impl LocalApiHost for InterruptedHost {
        fn packaged_tool_script(&self) -> Result<PathBuf, String> { panic!("test executor only") }
        fn emit_tool_progress(&self, _: Value) {}
        fn emit_model_progress(&self, _: Value) {}
        fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
            let mut calls = self.0.lock().unwrap();
            calls.push(payload.clone());
            Some(Ok(json!({"ok":true,"result":{
                "processId":payload["arguments"]["process_id"],
                "completed":calls.len() > 1,
                "observationInterrupted":calls.len() == 1,
                "status":"succeeded","exitCode":0,"ok":true
            }})))
        }
    }
    let host = InterruptedHost(Default::default());
    let (_, cancel) = tokio::sync::watch::channel(false);
    let result = local_wait_running_process(
        &host,&mut None,"repo_test",Some("checkout_test"),"conversation_test",
        "proc_abc_123",1_000,&cancel
    ).await;
    assert!(result.is_none());
    let calls = host.0.lock().unwrap();
    assert_eq!(calls.len(),1);
    assert_eq!(calls[0]["tool"],"process_status");
    assert_eq!(calls[0]["arguments"]["process_id"],"proc_abc_123");
    assert_eq!(calls[0]["repoId"],"repo_test");
    assert_eq!(calls[0]["checkoutId"],"checkout_test");
    assert_eq!(calls[0]["allowEffects"],false);
}

#[test]
fn process_cancel_unknown_terminal_status_never_succeeds() {
    // `unknown` is a canonical terminal Process status, not proof that
    // cancellation succeeded. Missing/future/active statuses fail closed too.
    for status in [json!("unknown"), json!("completed_unknown"), json!("orphaned"),
        Value::Null, json!("future_status"), json!("starting"), json!("running"),
        json!("running_recovered")] {
        let receipt = json!({"ok":true,"result":{
            "processId":"proc_cancel_123","status":status,
            "completed":true,"cancelled":true
        }});
        assert_eq!(local_effect_outcome("process_cancel", &receipt),
            LocalEffectOutcome::Unknown, "ambiguous cancellation: {receipt}");
    }
    for status in ["succeeded", "failed", "timed_out", "cancelled"] {
        for completed in [false, true] {
            let receipt = json!({"ok":true,"result":{
                "status":status,"completed":completed,"cancelled":false
            }});
            assert_eq!(local_effect_outcome("process_cancel", &receipt),
                if completed { LocalEffectOutcome::Succeeded } else { LocalEffectOutcome::Unknown });
        }
    }
}

#[test]
fn process_cancel_outcome_requires_a_known_terminal_process_result() {
    let cancelled = json!({"ok":true,"result":{"status":"cancelled","completed":true,"cancelled":true}});
    assert_eq!(local_effect_outcome("process_cancel", &cancelled), LocalEffectOutcome::Succeeded);
    let already_terminal = json!({"ok":true,"result":{"status":"failed","completed":true,"cancelled":false}});
    assert_eq!(local_effect_outcome("process_cancel", &already_terminal), LocalEffectOutcome::Succeeded);
    for status in ["unknown", "completed_unknown", "orphaned", "future_status", "starting", "running", "running_recovered"] {
        let ambiguous = json!({"ok":true,"result":{"status":status,"completed":true,"cancelled":true}});
        assert_eq!(local_effect_outcome("process_cancel", &ambiguous), LocalEffectOutcome::Unknown,
            "ambiguous cancellation status: {status}");
    }
    for status in ["succeeded", "failed", "timed_out", "cancelled"] {
        for completed in [false, true] {
            let receipt = json!({"ok":true,"result":{"status":status,"completed":completed,"cancelled":false}});
            assert_eq!(local_effect_outcome("process_cancel", &receipt),
                if completed { LocalEffectOutcome::Succeeded } else { LocalEffectOutcome::Unknown });
        }
    }
    let missing_status = json!({"ok":true,"result":{"completed":true,"cancelled":true}});
    assert_eq!(local_effect_outcome("process_cancel", &missing_status), LocalEffectOutcome::Unknown);
}

#[test]
fn cancelled_process_evidence_survives_terminal_projection() {
    for id in ["proc_cancelled", "lightweight:12345678-1234-4abc-8def-1234567890ab"] {
        let query = json!({"ok":true,"result":{
            "processId":id,"completed":true,"status":"succeeded",
            "exitCode":0,"ok":true,"cancelled":true
        }});
        assert_eq!(local_effect_outcome("run_command", &query),
            LocalEffectOutcome::TerminalFailure);
        let terminal = local_terminal_process_receipt(id, &query).unwrap();
        assert_eq!(terminal["result"]["cancelled"], true);
        assert_eq!(local_effect_outcome("run_command", &terminal),
            LocalEffectOutcome::TerminalFailure);
    }
}

#[test]
fn managed_process_terminal_receipt_preserves_result_and_identity() {
    let succeeded = json!({"ok":true,"result":{
        "processId":"proc_abc_123","status":"succeeded",
        "completed":true,"ok":true,"exitCode":0,
        "stdoutTail":"tests passed","stderrTail":""
    }});
    let receipt = local_terminal_process_receipt("proc_abc_123",&succeeded).unwrap();
    assert_eq!(receipt["result"]["stdoutTail"],"tests passed");
    assert_eq!(receipt["result"]["processId"],"proc_abc_123");
    assert_eq!(local_effect_outcome("run_command",&receipt),LocalEffectOutcome::Succeeded);
    let contradictory = json!({"ok":true,"result":{
        "status":"succeeded","exitCode":0,"ok":false
    }});
    assert_eq!(local_effect_outcome("run_command",&contradictory),LocalEffectOutcome::TerminalFailure);
    let timed_out_success = json!({"ok":true,"result":{
        "status":"succeeded","exitCode":0,"timedOut":true
    }});
    assert_eq!(local_effect_outcome("run_command",&timed_out_success),LocalEffectOutcome::TerminalFailure);
    assert!(local_terminal_process_receipt("proc_other",&succeeded).is_none());
    assert!(local_terminal_process_receipt("proc_abc_123",&json!({
        "ok":true,"result":{"processId":"proc_abc_123","completed":false}
    })).is_none());
    assert!(local_terminal_process_receipt("proc_abc_123",&json!({
        "ok":false,"result":{"processId":"proc_abc_123","completed":true}
    })).is_none());
    let failed = json!({"ok":true,"result":{
        "processId":"proc_abc_123","status":"failed",
        "completed":true,"ok":false,"exitCode":1
    }});
    let receipt = local_terminal_process_receipt("proc_abc_123",&failed).unwrap();
    assert_eq!(local_effect_outcome("run_command",&receipt),LocalEffectOutcome::TerminalFailure);
    let timed_out = json!({"ok":true,"result":{
        "processId":"proc_abc_123","status":"timed_out",
        "completed":true,"ok":false,"exitCode":null
    }});
    let timeout_receipt = local_terminal_process_receipt("proc_abc_123",&timed_out).unwrap();
    assert_eq!(local_effect_outcome("run_command",&timeout_receipt),LocalEffectOutcome::TerminalFailure);
    let unknown = json!({"ok":true,"result":{
        "processId":"proc_abc_123","status":"completed_unknown",
        "completed":true,"ok":false,"exitCode":null
    }});
    let unknown_receipt = local_terminal_process_receipt("proc_abc_123",&unknown).unwrap();
    assert_eq!(local_effect_outcome("run_command",&unknown_receipt),LocalEffectOutcome::Unknown);
}

#[test]
fn agent_process_cancelled_evidence_survives_terminal_projection() {
    for id in ["proc_cancelled", "lightweight:12345678-1234-4abc-8def-1234567890ab"] {
        let query = json!({"ok":true,"result":{
            "processId":id,"completed":true,"status":"succeeded",
            "exitCode":0,"ok":true,"cancelled":true
        }});
        assert_eq!(local_effect_outcome("run_command",&query),LocalEffectOutcome::TerminalFailure);
        let terminal = local_terminal_process_receipt(id,&query).expect("terminal receipt");
        assert_eq!(terminal["result"]["cancelled"],true);
        assert_eq!(local_effect_outcome("run_command",&terminal),LocalEffectOutcome::TerminalFailure);
    }
}

#[test]
fn local_run_command_waits_for_its_bounded_process_terminal_receipt() {
    let args = prepare_local_tool_arguments(
        "run_command",
        json!({"command":["/bin/echo","ok"],"timeout_ms":12_345})
    ).expect("prepared run command");
    assert_eq!(args.get("interactive_wait_ms").and_then(Value::as_u64), Some(12_345));

    let defaulted = prepare_local_tool_arguments(
        "run_command",
        json!({"command":["/bin/echo","ok"]})
    ).expect("default wait");
    assert_eq!(defaulted.get("interactive_wait_ms").and_then(Value::as_u64), Some(60_000));
    let long = prepare_local_tool_arguments(
        "run_command", json!({"command":["cargo","test"],"timeout_ms":300_000})
    ).expect("managed long command");
    assert_eq!(long["timeout_ms"],300_000);
    assert_eq!(long["interactive_wait_ms"],60_000);
    let capped = prepare_local_tool_arguments(
        "run_command", json!({"command":["cargo","test"],"timeout_ms":800_000})
    ).expect("bounded managed command");
    assert_eq!(capped["timeout_ms"],600_000);
    assert_eq!(capped["interactive_wait_ms"],60_000);

    let untouched = prepare_local_tool_arguments(
        "apply_patch",
        json!({"purpose":"test","operations":[]})
    ).expect("non-command arguments");
    assert!(untouched.get("interactive_wait_ms").is_none());
}

#[test]
fn local_api_history_keeps_recent_complete_tool_turns() {
    let mut history = vec![json!({"role":"user","content":"implement a fix"})];
    for index in 0..12 {
        history.push(json!({"role":"assistant","tool_calls":[{
            "id":format!("call-{index}"),"type":"function",
            "function":{"name":"git_status","arguments":"{}"}
        }]}));
        history.push(json!({"role":"tool","tool_call_id":format!("call-{index}"),
            "content":"bounded Forge receipt"}));
    }
    assert!(compact_local_api_history(&mut history));
    assert!(history.len() <= 6);
    assert_eq!(history[0]["content"], "implement a fix");
    assert!(history[1]["content"].as_str().unwrap().contains("compacted"));
    for tool in history.iter().filter(|message| message["role"] == "tool") {
        let id = tool["tool_call_id"].as_str().unwrap();
        assert!(history.iter().any(|assistant| assistant["role"] == "assistant"
            && assistant["tool_calls"][0]["id"] == id));
    }
    assert_eq!(history.last().unwrap()["tool_call_id"], "call-11");
}

#[test]
fn responses_compaction_keeps_provider_items_with_tool_results() {
    let mut history = vec![json!({"role":"user","content":"inspect files"})];
    for round in 0..12 {
        let output = json!({"output":[
            {"type":"reasoning","id":format!("reasoning-{round}"),"summary":[],"encrypted_content":"opaque"},
            {"type":"function_call","id":format!("function-{round}"),"call_id":format!("call-{round}"),
                "name":"read_file","arguments":"{}","status":"completed"}
        ]});
        history.push(responses_assistant_message(&output).unwrap());
        history.push(json!({"role":"tool","tool_call_id":format!("call-{round}"),"content":"receipt"}));
    }
    assert!(compact_local_api_history(&mut history));
    let input = responses_input(&history).unwrap();
    let retained = input.iter().filter(|item| item["type"] == "function_call_output").count();
    assert_eq!(retained, 2);
    for round in 10..12 {
        let index = input.iter().position(|item| item["id"] == format!("reasoning-{round}")).unwrap();
        assert_eq!(input[index]["encrypted_content"], "opaque");
        assert_eq!(input[index + 1]["id"], format!("function-{round}"));
        assert_eq!(input[index + 2]["call_id"], format!("call-{round}"));
    }
    assert_eq!(input.iter().filter(|item| item["type"] == "function_call").count(), retained,
        "normalized tool calls must not duplicate the original provider items");
    assert!(!input.iter().any(|item| item["id"] == "reasoning-9"));
}

#[cfg(test)]
mod semantic_project_bridge_tests {
    use crate::*;

    #[test]
    fn semantic_project_text_is_trimmed_bounded_and_typed() {
        assert_eq!(
            optional_project_text(&json!({ "projectId": " project-a " }), "projectId", 32).unwrap(),
            Some("project-a".to_string())
        );
        assert_eq!(optional_project_text(&json!({}), "projectId", 32).unwrap(), None);
        assert_eq!(
            optional_project_text(&json!({ "projectId": 42 }), "projectId", 32).unwrap_err(),
            "FORGE_DESKTOP_projectId_INVALID"
        );
        assert_eq!(
            optional_project_text(&json!({ "projectId": "too-long" }), "projectId", 3).unwrap_err(),
            "FORGE_DESKTOP_projectId_TOO_LONG"
        );
    }

    #[test]
    fn semantic_project_scope_and_pagination_are_explicitly_bounded() {
        assert!(!has_repository_or_project_scope(None, None));
        assert!(has_repository_or_project_scope(Some(&"repo-a".to_string()), None));
        assert!(has_repository_or_project_scope(None, Some(&"project-a".to_string())));
        assert_eq!(
            semantic_project_scope(None, None, "FORGE_DESKTOP_SCOPE_REQUIRED").unwrap_err(),
            "FORGE_DESKTOP_SCOPE_REQUIRED"
        );
        assert_eq!(
            semantic_project_scope(Some("  ".to_string()), Some("repo-a".to_string()), "FORGE_DESKTOP_SCOPE_REQUIRED").unwrap(),
            json!({ "repo_id": "repo-a" })
        );
        assert_eq!(
            semantic_project_scope(Some("project-a".to_string()), None, "FORGE_DESKTOP_SCOPE_REQUIRED").unwrap(),
            json!({ "project_id": "project-a" })
        );
        assert_eq!(project_pagination_value(&json!({}), "limit", 50, 1, 100).unwrap(), 50);
        assert_eq!(project_pagination_value(&json!({ "offset": 10 }), "offset", 0, 0, 100).unwrap(), 10);
        assert!(project_pagination_value(&json!({ "limit": 0 }), "limit", 50, 1, 100).is_err());
        assert!(project_pagination_value(&json!({ "limit": 101 }), "limit", 50, 1, 100).is_err());
    }
}

#[test]
fn summarize_readonly_workspace_status_and_pause_payload_include_fingerprint() {
    let clean = json!({"ok":true,"result":{"status":{"branch":"main","head":"4ed384046abcdef","clean":true}}});
    assert_eq!(summarize_readonly_workspace_status(&clean).as_deref(), Some("branch=main head=4ed384046 clean"));

    let dirty = json!({"ok":true,"result":{"status":{
        "branch":"main",
        "head":"4ed384046abcdef",
        "staged":["a.rs"],
        "modified":["b.rs","c.rs"],
        "untracked":["d.txt"]
    }}});
    let summary = summarize_readonly_workspace_status(&dirty).expect("dirty summary");
    assert!(summary.contains("branch=main head=4ed384046 dirty"));
    assert!(summary.contains("staged=1"));
    assert!(summary.contains("modified=2"));
    assert!(summary.contains("untracked=1"));
    assert!(summary.contains("a.rs"));

    assert_eq!(summarize_readonly_workspace_status(&json!({"ok":false})), None);

    let paused = local_api_process_pause_with_workspace("proc_fp_1", 2, &[], Some(&summary));
    assert_eq!(paused["pauseParams"]["workspaceFingerprint"], summary);
    assert!(paused["output"].as_str().unwrap().contains("Workspace snapshot (read-only): branch=main"));
}
