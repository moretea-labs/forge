use super::*;

#[test]
fn bot_extension_catalog_gates_mutating_tools_when_allow_effects_false() {
    let full = bot_extension_tool_catalog(true);
    let readonly = bot_extension_tool_catalog(false);
    let names = |list: &[Value]| -> Vec<String> {
        list.iter()
            .filter_map(|item| {
                item.pointer("/function/name")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect()
    };
    let full_names = names(&full);
    let readonly_names = names(&readonly);

    let mutating = [
        "forge_mcp_call_tool",
        "forge_ext_invoke",
        "forge_ext_save_component",
        "forge_workflow_save_config",
        "forge_workflow_lifecycle",
        "forge_task_admit",
        "forge_task_revise",
    ];
    let read_only = [
        "forge_ext_catalog",
        "forge_ext_query",
        "forge_mcp_servers",
        "forge_mcp_list_tools",
        "forge_workflow_list",
        "forge_workflow_get_config",
        "forge_task_list",
    ];
    for name in mutating {
        assert!(is_mutating_bot_extension_tool(name));
        assert!(is_effectful_local_tool(name));
        assert_eq!(
            local_tool_timeout_error(name),
            "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"
        );
        assert!(
            full_names.iter().any(|n| n == name),
            "expected {name} in full catalog"
        );
        assert!(
            !readonly_names.iter().any(|n| n == name),
            "expected {name} omitted when allow_effects=false"
        );
    }
    for name in read_only {
        assert!(!is_mutating_bot_extension_tool(name));
        assert!(!is_effectful_local_tool(name));
        assert!(full_names.iter().any(|n| n == name));
        assert!(
            readonly_names.iter().any(|n| n == name),
            "expected read-only {name} preserved"
        );
    }
}

#[test]
fn bot_extension_error_classification_separates_recoverable_and_transport_errors() {
    for recoverable in [
        "EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED",
        "EXTERNAL_MCP_SERVER_NOT_FOUND",
        "REQUIREMENT_REVISION_CONFLICT",
        "FORGE_DESKTOP_RUNTIME_TOOL_FAILED",
        "FORGE_DESKTOP_RUNTIME_TOOL_FAILED: bad input",
        "FORGE_DESKTOP_RUNTIME_TOOL_FAILED (github.create_issue): validation failed",
    ] {
        assert!(
            is_recoverable_bot_extension_runtime_error(recoverable),
            "expected {recoverable} to be recoverable"
        );
        let mapped = classify_bot_extension_runtime_error(recoverable.to_string())
            .expect("recoverable error should become structured tool result");
        assert_eq!(mapped, json!({ "ok": false, "error": recoverable }));
    }

    for non_recoverable in [
        "FORGE_DESKTOP_RUNTIME_TIMEOUT",
        "FORGE_DESKTOP_RUNTIME_UNREACHABLE",
        "FORGE_DESKTOP_RUNTIME_HTTP_500",
        "FORGE_DESKTOP_RUNTIME_RPC_ERROR:-32603",
        "FORGE_DESKTOP_RUNTIME_RESPONSE_INVALID",
        "FORGE_DESKTOP_RUNTIME_RESULT_MISSING",
        "FORGE_DESKTOP_RUNTIME_TOOL_RESULT_INVALID",
        "FORGE_DESKTOP_RUNTIME_SESSION_INVALID",
        "FORGE_DESKTOP_RUNTIME_TOKEN_UNAVAILABLE",
        "FORGE_DESKTOP_BOT_TASK_ADMIT_NOT_CONFIRMED",
        "FORGE_DESKTOP_BOT_TASK_REVISE_NOT_CONFIRMED",
    ] {
        assert!(
            !is_recoverable_bot_extension_runtime_error(non_recoverable),
            "expected {non_recoverable} to remain Err"
        );
        assert_eq!(
            classify_bot_extension_runtime_error(non_recoverable.to_string()).unwrap_err(),
            non_recoverable
        );
    }

    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_RUNTIME_TIMEOUT"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_RUNTIME_RESPONSE_INVALID"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_BOT_TASK_ADMIT_NOT_CONFIRMED"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_BOT_TASK_REVISE_NOT_CONFIRMED"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_RUNTIME_UNREACHABLE"),
        "failed"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_RUNTIME_HTTP_500"),
        "failed"
    );
}

#[test]
fn bot_extension_envelope_propagates_request_id_without_leaking_and_maps_outcomes() {
    let mut args = json!({
        "id": "github",
        "toolName": "create_issue",
        "arguments": { "title": "hi" },
        "request_id": "forge-desktop-api-77-999"
    });
    let caller_req_id = take_caller_request_id(&mut args);
    assert_eq!(caller_req_id.as_deref(), Some("forge-desktop-api-77-999"));
    assert!(
        args.get("request_id").is_none(),
        "request_id must be stripped from action arguments"
    );

    let envelope = build_bot_extension_capability_envelope(
        "forge_mcp_call_tool",
        args,
        caller_req_id.as_deref(),
    )
    .expect("valid capability envelope");
    assert_eq!(envelope["capability_id"], "controller.extensions");
    assert_eq!(envelope["action"], "call_mcp_tool");
    assert_eq!(envelope["request_id"], "forge-desktop-api-77-999");
    assert!(envelope["arguments"].get("request_id").is_none());

    assert_eq!(
        local_effect_outcome(
            "forge_mcp_call_tool",
            &json!({ "ok": true, "result": { "data": 1 } })
        ),
        LocalEffectOutcome::Succeeded
    );
    assert_eq!(
        local_effect_outcome(
            "forge_mcp_call_tool",
            &json!({ "ok": false, "error": "EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED" })
        ),
        LocalEffectOutcome::TerminalFailure
    );

    let blocked = tauri::async_runtime::block_on(run_bot_extension_tool(
        "forge_mcp_call_tool",
        json!({ "id": "github", "toolName": "create_issue" }),
        false,
    ))
    .expect("allow_effects=false should block without runtime call");
    assert_eq!(
        blocked,
        json!({ "ok": false, "error": "LOCAL_FORGE_TOOL_REQUIRES_USER_APPROVAL" })
    );

    let bad_wf = tauri::async_runtime::block_on(run_bot_extension_tool(
        "forge_workflow_lifecycle",
        json!({ "workflow_id": "wf1", "action": "restart" }),
        true,
    ))
    .expect("invalid workflow action should return recoverable tool error");
    assert_eq!(
        bad_wf,
        json!({ "ok": false, "error": "FORGE_DESKTOP_WORKFLOW_ACTION_UNSUPPORTED" })
    );

    let bad_task = tauri::async_runtime::block_on(run_bot_extension_tool(
        "forge_task_admit",
        json!({ "title": "   ", "outcome": "ship it" }),
        true,
    ))
    .expect("invalid bot task args should return recoverable tool error");
    assert_eq!(
        bad_task,
        json!({ "ok": false, "error": "FORGE_DESKTOP_BOT_TASK_TITLE_REQUIRED" })
    );

    assert!(is_bot_extension_tool("forge_autopilot_control"));
    let autopilot_env = build_bot_extension_capability_envelope(
        "forge_autopilot_control",
        json!({
            "repo_id": "repo_1",
            "checkout_id": "chk_1",
            "requirement_id": "req_1",
            "operation": "status"
        }),
        Some("req-ap-1"),
    )
    .expect("valid autopilot status envelope");
    assert_eq!(
        autopilot_env["capability_id"],
        "controller.project_semantics"
    );
    assert_eq!(autopilot_env["action"], "autopilot_status");
    assert_eq!(autopilot_env["repo_id"], "repo_1");
    assert_eq!(autopilot_env["checkout_id"], "chk_1");
    assert_eq!(autopilot_env["arguments"]["requirement_id"], "req_1");
    assert!(autopilot_env["arguments"].get("repo_id").is_none());

    let autopilot_blocked = tauri::async_runtime::block_on(run_bot_extension_tool(
        "forge_autopilot_control",
        json!({
            "repo_id": "repo_1",
            "checkout_id": "chk_1",
            "requirement_id": "req_1",
            "operation": "start"
        }),
        false,
    ))
    .expect("mutating autopilot operation should be blocked when allow_effects=false");
    assert_eq!(
        autopilot_blocked,
        json!({ "ok": false, "error": "LOCAL_FORGE_TOOL_REQUIRES_USER_APPROVAL" })
    );

    let autopilot_auth_missing_rev = tauri::async_runtime::block_on(run_bot_extension_tool(
        "forge_autopilot_control",
        json!({
            "repo_id": "repo_1",
            "checkout_id": "chk_1",
            "requirement_id": "req_1",
            "operation": "authorize"
        }),
        true,
    ))
    .expect("authorize without expected_requirement_revision should return recoverable error");
    assert_eq!(
        autopilot_auth_missing_rev,
        json!({ "ok": false, "error": "FORGE_DESKTOP_AUTOPILOT_EXPECTED_REQUIREMENT_REVISION_REQUIRED" })
    );
}

#[test]
fn local_api_turn_bot_ext_recoverable_error_transport_reconciliation_and_allow_effects_gating() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::Mutex,
        thread,
        time::Duration,
    };

    struct BotExtLoopHost {
        tool_calls: Mutex<Vec<Value>>,
        progress: Mutex<Vec<Value>>,
        tool_response: Mutex<Result<Value, String>>,
    }

    impl LocalApiHost for BotExtLoopHost {
        fn packaged_tool_script(&self) -> Result<PathBuf, String> {
            Err("unused".into())
        }
        fn emit_tool_progress(&self, payload: Value) {
            self.progress.lock().unwrap().push(payload);
        }
        fn emit_model_progress(&self, _payload: Value) {}
        fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
            self.tool_calls.lock().unwrap().push(payload.clone());
            Some(self.tool_response.lock().unwrap().clone())
        }
    }

    fn spawn_openai_rounds(rounds: Vec<Vec<String>>) -> (String, thread::JoinHandle<Vec<Value>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let mut seen = Vec::new();
            for frames in rounds {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                    if let Some(index) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        break index + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                let length = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|v| v.trim().parse::<usize>().ok())
                    })
                    .unwrap();
                while bytes.len() - header_end < length {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                }
                let req: Value =
                    serde_json::from_slice(&bytes[header_end..header_end + length]).unwrap();
                seen.push(req);
                let payload = frames
                    .into_iter()
                    .map(|f| format!("data: {f}\r\n\r\n"))
                    .collect::<String>();
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            payload.len()
                        )
                        .as_bytes(),
                    )
                    .unwrap();
                socket.write_all(payload.as_bytes()).unwrap();
            }
            seen
        });
        (format!("http://127.0.0.1:{port}/v1"), handle)
    }

    let tool_call_round = vec![
        json!({
            "choices": [{
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_ext_1",
                        "type": "function",
                        "function": {
                            "name": "forge_mcp_call_tool",
                            "arguments": "{\"id\":\"github\",\"toolName\":\"create_issue\",\"arguments\":{\"title\":\"hi\"}}"
                        }
                    }]
                }
            }]
        })
        .to_string(),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }).to_string(),
        "[DONE]".to_string(),
    ];
    let answer_round = vec![
        json!({ "choices": [{ "delta": { "content": "Needs your confirmation first." } }] })
            .to_string(),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string(),
        "[DONE]".to_string(),
    ];

    // 1. Bot Mode (repo_id=None, repository_effect_access=false, allow_bot_effects=true):
    // recoverable MCP isError tool result returns structured { ok: false, error } to model without aborting.
    let (endpoint, server) = spawn_openai_rounds(vec![tool_call_round.clone(), answer_round]);
    let host = BotExtLoopHost {
        tool_calls: Mutex::new(Vec::new()),
        progress: Mutex::new(Vec::new()),
        tool_response: Mutex::new(Ok(bot_extension_error_result(
            "EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED",
        ))),
    };
    let config = json!({
        "apiProfiles": [{ "id": "bot-test", "endpoint": endpoint, "model": "test-model", "apiProtocol": "openai" }]
    });
    let (_tx, mut cancel) = tokio::sync::watch::channel(false);
    let outcome = tauri::async_runtime::block_on(run_local_api_turn_with_effects(
        &host,
        config,
        vec![json!({ "role": "user", "content": "Create a GitHub issue" })],
        None,
        None,
        "conv-bot-recoverable".into(),
        Some("api:bot-test".into()),
        None,
        false,
        true,
        &mut cancel,
    ))
    .expect("recoverable tool error should continue model turn in Bot Mode");
    assert_eq!(outcome["output"], "Needs your confirmation first.");
    let calls = host.tool_calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0]["allowEffects"], true);
    let propagated_req_id = calls[0]["arguments"]["request_id"]
        .as_str()
        .expect("effect_request_id should be propagated to mutating bot extension tool");
    assert!(propagated_req_id.starts_with("forge-desktop-api-"));
    let seen_requests = server.join().unwrap();
    assert_eq!(seen_requests.len(), 2);
    assert!(
        seen_requests[1]
            .to_string()
            .contains("EXTERNAL_MCP_MUTATION_CONFIRMATION_REQUIRED"),
        "second round must receive structured error tool result"
    );
    assert!(
        host.progress
            .lock()
            .unwrap()
            .iter()
            .any(|ev| ev["phase"] == "failed" && ev["requestId"] == propagated_req_id),
        "failed terminal progress should carry requestId"
    );

    // 2. Transport timeout on mutating bot extension tool wraps in FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED
    let (endpoint2, server2) = spawn_openai_rounds(vec![tool_call_round.clone()]);
    let host2 = BotExtLoopHost {
        tool_calls: Mutex::new(Vec::new()),
        progress: Mutex::new(Vec::new()),
        tool_response: Mutex::new(Err("FORGE_DESKTOP_RUNTIME_TIMEOUT".into())),
    };
    let config2 = json!({
        "apiProfiles": [{ "id": "bot-timeout", "endpoint": endpoint2, "model": "test-model", "apiProtocol": "openai" }]
    });
    let err = tauri::async_runtime::block_on(run_local_api_turn_with_effects(
        &host2,
        config2,
        vec![json!({ "role": "user", "content": "Create a GitHub issue" })],
        None,
        None,
        "conv-bot-timeout".into(),
        Some("api:bot-timeout".into()),
        None,
        false,
        true,
        &mut cancel,
    ))
    .unwrap_err();
    assert!(
        err.starts_with("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:forge-desktop-api-")
            && err.ends_with(":FORGE_DESKTOP_RUNTIME_TIMEOUT"),
        "unexpected reconciliation error: {err}"
    );
    assert!(
        host2
            .progress
            .lock()
            .unwrap()
            .iter()
            .any(|ev| ev["phase"] == "unknown"),
        "timeout must emit unknown progress phase"
    );
    server2.join().unwrap();

    // 3. Explicit allow_effects=false blocks mutating bot extension tool in both Repo Mode and Bot Mode
    for (repo_id, checkout_id, conv_id) in [
        (
            Some("repo_1".to_string()),
            Some("chk_1".to_string()),
            "conv-repo-ro",
        ),
        (None, None, "conv-bot-ro"),
    ] {
        let (ep, srv) = spawn_openai_rounds(vec![tool_call_round.clone()]);
        let h = BotExtLoopHost {
            tool_calls: Mutex::new(Vec::new()),
            progress: Mutex::new(Vec::new()),
            tool_response: Mutex::new(Ok(json!({ "ok": true, "result": {} }))),
        };
        let cfg = json!({
            "apiProfiles": [{ "id": "ro-test", "endpoint": ep, "model": "test-model", "apiProtocol": "openai" }]
        });
        let blocked_err = tauri::async_runtime::block_on(run_local_api_turn_with_effects(
            &h,
            cfg,
            vec![json!({ "role": "user", "content": "Create a GitHub issue" })],
            repo_id,
            checkout_id,
            conv_id.into(),
            Some("api:ro-test".into()),
            None,
            false,
            false,
            &mut cancel,
        ))
        .unwrap_err();
        assert_eq!(blocked_err, "FORGE_DESKTOP_API_TOOL_NOT_AUTHORIZED");
        assert!(h.tool_calls.lock().unwrap().is_empty());
        let reqs = srv.join().unwrap();
        let advertised = reqs[0]["tools"].as_array().unwrap();
        assert!(
            advertised
                .iter()
                .any(|t| t.pointer("/function/name").and_then(Value::as_str)
                    == Some("forge_mcp_servers")),
            "read-only bot extension tools must stay available when allow_effects=false"
        );
        assert!(
            !advertised
                .iter()
                .any(|t| t.pointer("/function/name").and_then(Value::as_str)
                    == Some("forge_mcp_call_tool")),
            "mutating bot extension tools must be omitted when allow_effects=false"
        );
    }
}

#[test]
fn local_api_turn_extracts_bot_requirement_admission_across_non_codex_providers() {
    use std::{
        collections::VecDeque,
        io::{Read, Write},
        net::TcpListener,
        sync::Mutex,
        thread,
        time::Duration,
    };

    struct QueuedToolHost {
        responses: Mutex<VecDeque<Result<Value, String>>>,
    }

    impl LocalApiHost for QueuedToolHost {
        fn packaged_tool_script(&self) -> Result<PathBuf, String> {
            Err("unused".into())
        }
        fn emit_tool_progress(&self, _payload: Value) {}
        fn emit_model_progress(&self, _payload: Value) {}
        fn execute_test_tool(&self, _payload: &Value) -> Option<Result<Value, String>> {
            Some(
                self.responses
                    .lock()
                    .unwrap()
                    .pop_front()
                    .expect("queued test tool response"),
            )
        }
    }

    fn spawn_sse_rounds(rounds: Vec<String>) -> (String, thread::JoinHandle<Vec<Value>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let mut seen = Vec::new();
            for payload in rounds {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 4096];
                let header_end = loop {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                    if let Some(index) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        break index + 4;
                    }
                };
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                let length = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|v| v.trim().parse::<usize>().ok())
                    })
                    .unwrap();
                while bytes.len() - header_end < length {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                }
                let req: Value =
                    serde_json::from_slice(&bytes[header_end..header_end + length]).unwrap();
                seen.push(req);
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            payload.len()
                        )
                        .as_bytes(),
                    )
                    .unwrap();
                socket.write_all(payload.as_bytes()).unwrap();
            }
            seen
        });
        (format!("http://127.0.0.1:{port}/v1"), handle)
    }

    let sse_data = |frames: Vec<String>| -> String {
        frames
            .into_iter()
            .map(|f| format!("data: {f}\r\n\r\n"))
            .collect::<String>()
    };

    let (_tx, mut cancel) = tokio::sync::watch::channel(false);

    // 1. OpenAI provider: forge_task_admit populates requirementId and requirementAdmission
    let openai_admit_round = sse_data(vec![
        json!({
            "choices": [{
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_admit_1",
                        "type": "function",
                        "function": {
                            "name": "forge_task_admit",
                            "arguments": "{\"title\":\"Track release\",\"outcome\":\"Keep release green\"}"
                        }
                    }]
                }
            }]
        })
        .to_string(),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }).to_string(),
        "[DONE]".to_string(),
    ]);
    let openai_final_round = sse_data(vec![
        json!({ "choices": [{ "delta": { "content": "Registered requirement." } }] }).to_string(),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string(),
        "[DONE]".to_string(),
    ]);
    let (ep1, srv1) = spawn_sse_rounds(vec![openai_admit_round, openai_final_round]);
    let host1 = QueuedToolHost {
        responses: Mutex::new(VecDeque::from([Ok(json!({
            "ok": true,
            "result": {
                "requirement": { "requirementId": "req_bot_764_1", "title": "Track release" },
                "requirementCreated": true,
                "admissionDecision": "create",
                "semanticRevision": 1
            }
        }))])),
    };
    let cfg1 = json!({
        "apiProfiles": [{ "id": "openai-admit", "endpoint": ep1, "model": "test-model", "apiProtocol": "openai" }]
    });
    let out1 = tauri::async_runtime::block_on(run_local_api_turn_with_effects(
        &host1,
        cfg1,
        vec![json!({ "role": "user", "content": "Track release" })],
        None,
        None,
        "conv-openai-admit".into(),
        Some("api:openai-admit".into()),
        None,
        false,
        true,
        &mut cancel,
    ))
    .expect("openai turn with forge_task_admit should succeed");
    assert_eq!(out1["requirementId"], "req_bot_764_1");
    assert_eq!(out1["requirementAdmission"]["operation"], "create_or_reuse");
    assert_eq!(out1["requirementAdmission"]["requirementCreated"], true);
    assert_eq!(out1["requirementAdmission"]["admissionDecision"], "create");
    assert_eq!(out1["requirementAdmission"]["semanticRevision"], 1);
    srv1.join().unwrap();

    // 2. Anthropic provider: admit -> revise keeps the latest revision admission
    let anthropic_event =
        |event: &str, data: Value| -> String { format!("event: {event}\r\ndata: {data}\r\n\r\n") };
    let anthropic_tool_round = |tool_id: &str, name: &str, input_json: &str| -> String {
        format!(
            "{}{}{}{}{}{}",
            anthropic_event(
                "message_start",
                json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10 } } })
            ),
            anthropic_event(
                "content_block_start",
                json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "tool_use", "id": tool_id, "name": name, "input": {} } })
            ),
            anthropic_event(
                "content_block_delta",
                json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "input_json_delta", "partial_json": input_json } })
            ),
            anthropic_event(
                "content_block_stop",
                json!({ "type": "content_block_stop", "index": 0 })
            ),
            anthropic_event(
                "message_delta",
                json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 5 } })
            ),
            anthropic_event("message_stop", json!({ "type": "message_stop" })),
        )
    };
    let anthropic_text_round = format!(
        "{}{}{}{}{}{}",
        anthropic_event(
            "message_start",
            json!({ "type": "message_start", "message": { "usage": { "input_tokens": 12 } } })
        ),
        anthropic_event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } })
        ),
        anthropic_event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "Revised requirement." } })
        ),
        anthropic_event(
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": 0 })
        ),
        anthropic_event(
            "message_delta",
            json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 6 } })
        ),
        anthropic_event("message_stop", json!({ "type": "message_stop" })),
    );
    let (ep2, srv2) = spawn_sse_rounds(vec![
        anthropic_tool_round("toolu_1", "forge_task_admit", "{\"title\":\"V1\",\"outcome\":\"O1\"}"),
        anthropic_tool_round("toolu_2", "forge_task_revise", "{\"requirementId\":\"req_bot_764_2\",\"expectedRevision\":1,\"title\":\"V2\",\"outcome\":\"O2\"}"),
        anthropic_text_round,
    ]);
    let host2 = QueuedToolHost {
        responses: Mutex::new(VecDeque::from([
            Ok(json!({
                "ok": true,
                "result": {
                    "requirement": { "requirementId": "req_bot_764_2", "title": "V1" },
                    "requirementCreated": true,
                    "admissionDecision": "create",
                    "semanticRevision": 1
                }
            })),
            Ok(json!({
                "ok": true,
                "result": {
                    "requirement": { "requirementId": "req_bot_764_2", "title": "V2" },
                    "expectedRevision": 1,
                    "semanticRevision": 2
                }
            })),
        ])),
    };
    let cfg2 = json!({
        "apiProfiles": [{ "id": "anthropic-revise", "endpoint": ep2, "model": "claude-test", "apiProtocol": "anthropic" }]
    });
    let out2 = tauri::async_runtime::block_on(run_local_api_turn_with_effects(
        &host2,
        cfg2,
        vec![json!({ "role": "user", "content": "Create and refine task" })],
        None,
        None,
        "conv-anthropic-revise".into(),
        Some("api:anthropic-revise".into()),
        None,
        false,
        true,
        &mut cancel,
    ))
    .expect("anthropic turn with admit+revise should succeed");
    assert_eq!(out2["output"], "Revised requirement.");
    assert_eq!(out2["requirementId"], "req_bot_764_2");
    assert_eq!(out2["requirementAdmission"]["operation"], "revise");
    assert_eq!(out2["requirementAdmission"]["expectedRevision"], 1);
    assert_eq!(out2["requirementAdmission"]["semanticRevision"], 2);
    srv2.join().unwrap();

    // 3. Failed forge_task_admit (ok: false) must not attach requirementId or requirementAdmission
    let openai_fail_round = sse_data(vec![
        json!({
            "choices": [{
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_admit_fail",
                        "type": "function",
                        "function": {
                            "name": "forge_task_admit",
                            "arguments": "{\"title\":\"\",\"outcome\":\"x\"}"
                        }
                    }]
                }
            }]
        })
        .to_string(),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }).to_string(),
        "[DONE]".to_string(),
    ]);
    let openai_fail_answer = sse_data(vec![
        json!({ "choices": [{ "delta": { "content": "Need a valid title." } }] }).to_string(),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string(),
        "[DONE]".to_string(),
    ]);
    let (ep3, srv3) = spawn_sse_rounds(vec![openai_fail_round, openai_fail_answer]);
    let host3 = QueuedToolHost {
        responses: Mutex::new(VecDeque::from([Ok(bot_extension_error_result(
            "FORGE_DESKTOP_BOT_TASK_TITLE_REQUIRED",
        ))])),
    };
    let cfg3 = json!({
        "apiProfiles": [{ "id": "openai-fail", "endpoint": ep3, "model": "test-model", "apiProtocol": "openai" }]
    });
    let out3 = tauri::async_runtime::block_on(run_local_api_turn_with_effects(
        &host3,
        cfg3,
        vec![json!({ "role": "user", "content": "Create empty task" })],
        None,
        None,
        "conv-openai-fail".into(),
        Some("api:openai-fail".into()),
        None,
        false,
        true,
        &mut cancel,
    ))
    .expect("recoverable error should complete turn");
    assert!(out3.get("requirementId").is_none());
    assert!(out3.get("requirementAdmission").is_none());
    srv3.join().unwrap();
}
