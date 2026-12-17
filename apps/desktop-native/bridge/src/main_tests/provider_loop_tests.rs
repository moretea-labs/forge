use super::*;

#[test]
fn stateless_profile_connection_roundtrips_all_provider_protocols_without_tools() {
    use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};
    for (id, protocol) in [
        ("probe-chat", "openai"),
        ("probe-responses", "responses"),
        ("probe-anthropic", "anthropic"),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut bytes = Vec::new();
            let mut chunk = [0u8; 4096];
            let header_end = loop {
                let n = socket.read(&mut chunk).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&chunk[..n]);
                if let Some(index) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                    break index + 4;
                }
            };
            let headers = String::from_utf8_lossy(&bytes[..header_end]);
            let length = headers.lines().find_map(|line|
                line.to_ascii_lowercase().strip_prefix("content-length:")
                    .and_then(|value| value.trim().parse::<usize>().ok())
            ).unwrap();
            while bytes.len() - header_end < length {
                let n = socket.read(&mut chunk).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&chunk[..n]);
            }
            let request: Value = serde_json::from_slice(&bytes[header_end..header_end+length]).unwrap();
            assert_eq!(request["model"], "test-model");
            assert_eq!(request["stream"], true);
            assert!(request.get("tools").is_none());
            assert!(request.to_string().contains("Reply with OK."));
            let frames = match protocol {
                "responses" => vec![json!({"type":"response.completed","response":{
                    "output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}],
                    "usage":{"input_tokens":6,"output_tokens":1}
                }}).to_string()],
                "anthropic" => vec![
                    json!({"type":"message_start","message":{"usage":{"input_tokens":6}}}).to_string(),
                    json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}).to_string(),
                    json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}).to_string(),
                    json!({"type":"message_delta","usage":{"output_tokens":1}}).to_string(),
                    json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}).to_string(),
                    json!({"type":"message_stop"}).to_string()
                ],
                _ => vec![
                    json!({"choices":[{"delta":{"content":"OK"}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
                    "[DONE]".to_string()
                ]
            };
            let payload = frames.into_iter().map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", payload.len()).as_bytes()).unwrap();
            socket.write_all(payload.as_bytes()).unwrap();
        });
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"defaultProvider":format!("api:{id}"),
            "apiProfiles":[{"id":id,"endpoint":format!("http://127.0.0.1:{port}/v1"),
                "model":"test-model","apiProtocol":protocol}]});
        let (_sender, mut receiver) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Reply with OK."})],
            None, None, format!("profile-check-{id}"), Some(format!("api:{id}")),
            Some("test-model".into()), false, &mut receiver
        )).expect("stateless native API probe");
        assert_eq!(result["output"], "OK");
        assert_eq!(result["toolActivityCount"], 0);
        assert!(host.tool_calls.lock().unwrap().is_empty());
        server.join().unwrap();
    }
}

#[test]
fn native_provider_loop_executes_real_adapter_for_all_api_protocols() {
    for (profile_id, protocol) in [("openai-real-adapter", "openai"), ("anthropic-real-adapter", "anthropic"), ("responses-real-adapter", "responses")] {
        let fixture = native_provider_tool_fixture();
        let (endpoint, server) = spawn_scripted_agent_provider(protocol, fixture.bun.to_str().unwrap(), None);
        let host = NativeProviderToolHost::new(&fixture);
        let config = json!({"defaultProvider":format!("api:{profile_id}"),"apiProfiles":[{"id":profile_id,"endpoint":endpoint,"model":"test-model","apiProtocol":protocol}]});
        let (_cancel_sender, mut cancel_receiver) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(&host, config, vec![json!({"role":"user","content":"Read fixture.txt, edit it, run its test, and report the result."})], Some(fixture.repo_id.clone()), Some(fixture.checkout_id.clone()), format!("conv-{profile_id}"), Some(format!("api:{profile_id}")), None, true, &mut cancel_receiver)).expect("real non-MCP provider loop");
        assert_eq!(result["output"], "Read, edited and verified.");
        assert_eq!(result["toolActivityCount"], 3);
        assert_eq!(result["usage"], json!({
            "inputTokens":46,"outputTokens":14,"totalTokens":60,
            "reportedRounds":4,"totalRounds":4
        }));
        assert_eq!(std::fs::read_to_string(fixture.repo_root.join("fixture.txt")).unwrap(), "after\n");
        // Single-file text edits use sessionless CAS, so they intentionally
        // do not create the legacy repository-relative edit-session directory.
        // The Repository Registry must still resolve from this caller's Controller Home.
        let repository_registry = fixture.controller_home.join("repositories.json");
        let registry: Value = serde_json::from_str(
            &std::fs::read_to_string(&repository_registry)
                .expect("caller Controller Home repository registry"),
        ).expect("valid caller Controller Home Repository Registry");
        let canonical_repo_root = fixture.repo_root.canonicalize()
            .expect("canonical fixture repository");
        let registered_repository = registry["repositories"].as_array()
            .and_then(|repositories| repositories.iter().find(|record|
                record["repoId"].as_str() == Some(fixture.repo_id.as_str())
            ))
            .expect("registered repository in caller Controller Home");
        assert_eq!(
            registered_repository["canonicalRoot"].as_str(),
            canonical_repo_root.to_str(),
            "native provider tools must resolve the exact repository through the caller's Controller Home Registry",
        );
        let calls = host.tool_calls.lock().unwrap();
        assert_eq!(calls.iter().take(3).map(|call| call["tool"].as_str().unwrap()).collect::<Vec<_>>(), vec!["read_file", "apply_patch", "run_command"]);
        assert!(calls.iter().take(3).all(|call| call["repoId"] == fixture.repo_id && call["checkoutId"] == fixture.checkout_id && call["allowEffects"] == true));
        let events = host.events.lock().unwrap();
        let sequences = events.iter().map(|event| event.pointer("/payload/sequence").and_then(Value::as_u64).unwrap()).collect::<Vec<_>>();
        assert!(sequences.windows(2).all(|pair| pair[0] < pair[1]));
        for call_id in ["call-read", "call-patch", "call-test"] { let phases = events.iter().filter(|event| event["channel"] == "tool" && event["payload"]["toolCallId"] == call_id).map(|event| event["payload"]["phase"].as_str().unwrap()).collect::<Vec<_>>(); assert_eq!(phases.first(), Some(&"started")); assert!(phases.contains(&"output")); assert_eq!(phases.last(), Some(&"completed")); }
        let requests = server.join().expect("mock provider joined");
        assert_eq!(requests.len(), 4);
        assert!(requests[1].to_string().contains("before"));
        assert!(requests[2].to_string().contains("applied"));
        assert!(requests[3].to_string().contains("1 pass"));
        if protocol == "responses" {
            for (round, request) in requests[1..].iter().enumerate() {
                let input = request["input"].as_array().unwrap();
                let index = input.iter().position(|item| item["id"] == format!("reasoning-{round}"))
                    .expect("tool continuation must retain its original reasoning item");
                assert_eq!(input[index], json!({
                    "type":"reasoning", "id":format!("reasoning-{round}"),
                    "summary":[], "encrypted_content":"opaque-fixture-context"
                }));
                assert_eq!(input[index + 1]["id"], format!("function-{round}"));
                assert_eq!(input[index + 1]["status"], "completed");
                assert_eq!(input[index + 2]["type"], "function_call_output");
                assert_eq!(input[index + 1]["call_id"], input[index + 2]["call_id"]);
                assert_eq!(request["include"], json!(["reasoning.encrypted_content"]));
            }
            assert!(!events.iter().any(|event| event["payload"].to_string().contains("opaque-fixture-context")));
        }
        if protocol == "anthropic" {
            for request in &requests[1..] {
                let assistant = request["messages"].as_array().unwrap().iter().rev()
                    .find(|message| message["role"] == "assistant").unwrap();
                assert_eq!(assistant["content"][0], json!({
                    "type":"thinking", "thinking":"Private provider context.",
                    "signature":"fixture-signature"
                }), "tool continuation must preserve the signed provider block");
                assert_eq!(assistant["content"][1]["type"], "tool_use");
            }
            assert!(!events.iter().any(|event| event["channel"] == "model"
                && event["payload"].to_string().contains("Private provider context.")),
                "internal thinking must never become visible model progress");
            assert!(!result["output"].as_str().unwrap().contains("Private provider context."));
        }
    }
}

#[test]
fn same_native_agent_loop_runs_read_edit_and_test_for_openai_and_anthropic() {
    for (profile_id, protocol) in [("openai-test", "openai"), ("anthropic-test", "anthropic")] {
        let (endpoint, server) = spawn_scripted_agent_provider(protocol, "bun", None);
        let host = ScriptedAgentLoopHost::default();
        let config = json!({
            "defaultProvider":format!("api:{profile_id}"),
            "apiProfiles":[{"id":profile_id,"endpoint":endpoint,"model":"test-model","apiProtocol":protocol}]
        });
        let (_cancel_sender, mut cancel_receiver) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Read fixture.txt, edit it, run its test, and report the result."})],
            Some("repo_test".into()), Some("checkout_test".into()), format!("conv-{profile_id}"),
            Some(format!("api:{profile_id}")), None, true, &mut cancel_receiver,
        )).expect("native provider-neutral Agent loop");
        assert_eq!(result["output"], "Read, edited and verified.");
        assert_eq!(result["toolActivityCount"], 3);
        assert_eq!(result["providerTiming"]["totalRounds"], 4);
        assert!(result["providerTiming"]["totalDurationMs"].as_f64().is_some_and(|value| value > 0.0));
        assert!(result["providerTiming"]["finalRoundTimeToFirstTokenMs"].as_f64()
            .is_some_and(|value| value >= 0.0));
        let calls = host.tool_calls.lock().unwrap();
        assert_eq!(calls.iter().map(|call| call["tool"].as_str().unwrap()).collect::<Vec<_>>(),
            vec!["read_file", "apply_patch", "run_command"]);
        assert!(calls.iter().all(|call| call["repoId"] == "repo_test"
            && call["checkoutId"] == "checkout_test" && call["allowEffects"] == true));
        let events = host.events.lock().unwrap();
        let sequences = events.iter().map(|event| event.pointer("/payload/sequence").and_then(Value::as_u64).unwrap()).collect::<Vec<_>>();
        assert!(sequences.windows(2).all(|pair| pair[0] < pair[1]), "native progress sequence must be monotonic");
        assert!(events.iter().any(|event| event["channel"] == "model" && event["payload"]["kind"] == "text_delta"));
        assert_eq!(events.iter().filter(|event|
            event["channel"] == "model" && event["payload"]["kind"] == "round_timing"
        ).count(), 4);
        assert_eq!(events.iter().filter(|event| event["channel"] == "tool" && event["payload"]["phase"] == "completed").count(), 3);
        let read_completed = events.iter().find(|event| event["channel"] == "tool"
            && event["payload"]["toolCallId"] == "call-read"
            && event["payload"]["phase"] == "completed").expect("read terminal event");
        assert_eq!(read_completed["payload"]["serverDurationMs"], 12.5);
        assert_eq!(read_completed["payload"]["canonicalDurationMs"], 8.0);
        let read_receipt = result["toolEvents"].as_array().unwrap().iter()
            .find(|event| event["toolCallId"] == "call-read").expect("read tool receipt");
        assert_eq!(read_receipt["serverDurationMs"], 12.5);
        assert_eq!(read_receipt["canonicalDurationMs"], 8.0);
        for call_id in ["call-read", "call-patch", "call-test"] {
            let phases = events.iter()
                .filter(|event| event["channel"] == "tool" && event["payload"]["toolCallId"] == call_id)
                .map(|event| event["payload"]["phase"].as_str().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(phases, vec!["started", "output", "completed"],
                "one stable tool-call identity must reconcile its complete visible lifecycle");
        }
        let command_output = events.iter().find(|event| event["channel"] == "tool"
            && event["payload"]["toolCallId"] == "call-test"
            && event["payload"]["phase"] == "output").unwrap();
        let output = command_output["payload"]["output"].as_str().unwrap();
        assert!(output.chars().count() <= 2_000);
        let display: Value = serde_json::from_str(output).expect("live Process output JSON");
        assert_eq!(display["result"]["status"], "succeeded");
        assert_eq!(display["result"]["exitCode"], 0);
        assert_eq!(display["result"]["outputTruncated"], true);
        assert!(display["result"]["stderrTail"].as_str().unwrap().contains("diagnostic output"));
        let requests = server.join().expect("provider server joined");
        assert_eq!(requests.len(), 4);
        assert!(requests.iter().all(|body| body["tools"].as_array().is_some_and(|tools| tools.len() >= 3)));
        assert!(requests[1].to_string().contains("before"), "read receipt must return to the same model loop");
        assert!(requests[2].to_string().contains("applied"), "edit receipt must return to the same model loop");
        assert!(requests[3].to_string().contains("tests passed"), "test receipt must return to the same model loop");
    }
}

#[test]
fn cancelled_native_tool_turn_emits_terminal_before_stop() {
    for protocol in ["openai", "anthropic", "responses"] {
        let (endpoint, server) = spawn_scripted_agent_provider(
            protocol, "bun", Some("cancel-after-tool")
        );
        let host = ScriptedAgentLoopHost::default();
        let (sender, mut receiver) = tokio::sync::watch::channel(false);
        *host.cancel_on_tool_start.lock().unwrap() = Some(("read_file".into(), sender));
        let config = json!({"apiProfiles":[{
            "id":"cancel-test", "endpoint":endpoint,
            "model":"test-model", "apiProtocol":protocol
        }]});
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
            Some("repo_test".into()), Some("checkout_test".into()),
            format!("conv-cancel-{protocol}"), Some("api:cancel-test".into()),
            None, true, &mut receiver,
        ));
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TURN_CANCELLED",
            "{protocol} must cancel the turn without cancelling a completed read");
        assert_eq!(server.join().unwrap().len(), 1, "{protocol}: no extra model round");
        assert_eq!(host.tool_calls.lock().unwrap().len(), 1);
        let events = host.events.lock().unwrap();
        let lifecycle = events.iter().filter(|event|
            event["channel"] == "tool" && event["payload"]["toolCallId"] == "call-read"
        ).collect::<Vec<_>>();
        assert_eq!(lifecycle.iter().map(|event|
            event["payload"]["phase"].as_str().unwrap()
        ).collect::<Vec<_>>(), vec!["started", "output", "completed"],
            "{protocol}: cancellation cannot orphan the tool's terminal event");
        let sequences = events.iter().filter_map(|event|
            event.pointer("/payload/sequence").and_then(Value::as_u64)
        ).collect::<Vec<_>>();
        assert!(sequences.windows(2).all(|items| items[0] < items[1]));
    }
}

#[test]
fn cancellation_after_file_edit_reports_completed_effect_before_stopping() {
    for protocol in ["openai", "anthropic", "responses"] {
        let (endpoint, server) = spawn_scripted_agent_provider(
            protocol, "bun", Some("cancel-after-edit")
        );
        let host = ScriptedAgentLoopHost::default();
        let (sender, mut receiver) = tokio::sync::watch::channel(false);
        *host.cancel_on_tool_start.lock().unwrap() = Some(("apply_patch".into(), sender));
        let config = json!({"apiProfiles":[{
            "id":"cancel-edit", "endpoint":endpoint, "model":"test-model",
            "apiProtocol":protocol
        }]});
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Edit fixture.txt"})],
            Some("repo_test".into()), Some("checkout_test".into()),
            format!("conv-cancel-edit-{protocol}"), Some("api:cancel-edit".into()),
            None, true, &mut receiver,
        ));
        let error = result.unwrap_err();
        assert!(error.starts_with("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:forge-desktop-api-"),
            "{protocol}: a completed edit must keep its effect identity: {error}");
        assert_eq!(server.join().unwrap().len(), 2, "{protocol}: no post-cancel model request");
        assert_eq!(host.tool_calls.lock().unwrap().len(), 2);
        let events = host.events.lock().unwrap();
        let edit_events = events.iter().filter(|event|
            event["channel"] == "tool" && event["payload"]["toolCallId"] == "call-patch"
        ).collect::<Vec<_>>();
        assert_eq!(edit_events.iter().map(|event|
            event["payload"]["phase"].as_str().unwrap()
        ).collect::<Vec<_>>(), vec!["started", "output", "completed"],
            "{protocol}: completed edit must not remain visibly running");
        let request_id = edit_events.last().unwrap()["payload"]["requestId"].as_str().unwrap();
        assert!(error.ends_with(request_id), "{protocol}: cancellation retains the same effect ID");
    }
}

#[test]
fn duplicate_tool_call_ids_never_dispatch_commands() {
    for protocol in ["openai", "anthropic", "responses"] {
        let (endpoint, server) = spawn_scripted_agent_provider(protocol, "bun", Some("duplicate-tools"));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"duplicate-test","endpoint":endpoint,"model":"test-model","apiProtocol":protocol
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-duplicate".into(),
            Some("api:duplicate-test".into()), None, true, &mut cancellation,
        ));
        let requests = server.join().unwrap();
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "{protocol}: ambiguous call identity must be rejected before either command dispatch");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID");
        assert_eq!(requests.len(), 1, "no automatic retry");
    }
}

#[test]
fn invalid_tool_batch_never_dispatches_commands() {
    for protocol in ["openai", "anthropic", "responses"] {
        for fault in ["invalid-tool-name", "invalid-tool-args"] {
            let (endpoint, server) = spawn_scripted_agent_provider(protocol, "bun", Some(fault));
            let host = ScriptedAgentLoopHost::default();
            let config = json!({"apiProfiles":[{
                "id":"invalid-batch-test","endpoint":endpoint,"model":"test-model","apiProtocol":protocol
            }]});
            let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
            let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
                &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
                Some("repo_test".into()), Some("checkout_test".into()), "conv-invalid-batch".into(),
                Some("api:invalid-batch-test".into()), None, true, &mut cancellation,
            ));
            let requests = server.join().unwrap();
            assert!(host.tool_calls.lock().unwrap().is_empty(),
                "{protocol}: invalid batch must be rejected before the first command dispatch");
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_NOT_AUTHORIZED");
            assert_eq!(requests.len(), 1, "no automatic retry");
        }
    }
}

#[test]
fn malformed_wire_arguments_never_dispatch_commands() {
    for fault in ["missing-wire-args", "null-wire-args", "object-wire-args"] {
        let (endpoint, server) = spawn_scripted_agent_provider("responses", "bun", Some(fault));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"wire-test","endpoint":endpoint,"model":"test-model","apiProtocol":"responses"
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-wire".into(),
            Some("api:wire-test".into()), None, true, &mut cancellation,
        ));
        let requests = server.join().unwrap();
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "{fault}: malformed wire arguments must reject the batch before any dispatch");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID");
        assert_eq!(requests.len(), 1, "no automatic retry");
    }
}

#[test]
fn anthropic_duplicate_block_index_never_dispatches_commands() {
    let (endpoint, server) = spawn_scripted_agent_provider("anthropic", "bun", Some("duplicate-block-index"));
    let host = ScriptedAgentLoopHost::default();
    let config = json!({"apiProfiles":[{
        "id":"block-index-test","endpoint":endpoint,"model":"test-model","apiProtocol":"anthropic"
    }]});
    let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
    let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
        &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
        Some("repo_test".into()), Some("checkout_test".into()), "conv-block-index".into(),
        Some("api:block-index-test".into()), None, true, &mut cancellation,
    ));
    let requests = server.join().unwrap();
    assert!(host.tool_calls.lock().unwrap().is_empty(),
        "a reused content-block index must not overwrite identity and authorize a command");
    assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_EVENT_INVALID");
    assert_eq!(requests.len(), 1, "no automatic retry");
}

#[test]
fn anthropic_orphan_tool_input_never_dispatches_commands() {
    let (endpoint, server) = spawn_scripted_agent_provider("anthropic", "bun", Some("orphan-tool-input"));
    let host = ScriptedAgentLoopHost::default();
    let config = json!({"apiProfiles":[{
        "id":"orphan-input-test","endpoint":endpoint,"model":"test-model","apiProtocol":"anthropic"
    }]});
    let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
    let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
        &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
        Some("repo_test".into()), Some("checkout_test".into()), "conv-orphan-input".into(),
        Some("api:orphan-input-test".into()), None, true, &mut cancellation,
    ));
    let requests = server.join().unwrap();
    assert!(host.tool_calls.lock().unwrap().is_empty(),
        "orphan arguments must not bind retroactively and authorize a command");
    assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_EVENT_INVALID");
    assert_eq!(requests.len(), 1, "no automatic retry");
}

#[test]
fn anthropic_input_deltas_require_an_existing_tool_block() {
    for block in [None, Some(json!({"type":"text","text":""})),
        Some(json!({"type":"thinking","thinking":"","signature":""}))] {
        let host = RecordingStreamHost::default();
        let mut round = StreamedModelRound::default();
        if let Some(block) = block {
            round.consume("anthropic", &json!({"type":"content_block_start","index":0,
                "content_block":block}).to_string(), &host, "conv-input").unwrap();
        }
        let result = round.consume("anthropic", &json!({"type":"content_block_delta","index":0,
            "delta":{"type":"input_json_delta","partial_json":"{}"}}).to_string(), &host, "conv-input");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_EVENT_INVALID");
        assert!(round.anthropic_json.is_empty(), "invalid input must not enter round context");
    }
}

#[test]
fn responses_item_id_cannot_authorize_a_tool_call() {
    for fault in ["missing-call-id", "null-call-id", "object-call-id", "number-call-id"] {
        let (endpoint, server) = spawn_scripted_agent_provider("responses", "bun", Some(fault));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"call-id-test","endpoint":endpoint,"model":"test-model","apiProtocol":"responses"
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Run the focused test"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-call-id".into(),
            Some("api:call-id-test".into()), None, true, &mut cancellation,
        ));
        let requests = server.join().unwrap();
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "{fault}: an item ID cannot substitute for call identity or admit earlier commands");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID");
        assert_eq!(requests.len(), 1, "no automatic retry");
    }
}

#[test]
fn responses_tool_identity_requires_explicit_call_id() {
    for call_id in [None, Some(Value::Null), Some(json!({})), Some(json!(42)),
        Some(json!("")), Some(json!("  ")), Some(json!("call-1"))] {
        let mut item = json!({"type":"function_call","id":"item-1",
            "name":"git_status","arguments":"{}"});
        if let Some(value) = &call_id { item["call_id"] = value.clone(); }
        let result = provider_tool_calls("responses", &json!({"output":[item]}));
        if call_id == Some(json!("call-1")) {
            assert_eq!(result.unwrap(), vec![("call-1".into(), "git_status".into(), json!({}))]);
        } else {
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID", "{call_id:?}");
        }
    }
}

#[test]
fn tool_arguments_require_explicit_json_strings() {
    for protocol in ["openai", "responses"] {
        for arguments in [None, Some(Value::Null), Some(json!({})), Some(json!([])), Some(json!(42)), Some(json!(true)), Some(json!("{}"))] {
            let mut call = json!({"id":"call-1","type":"function","function":{"name":"git_status"}});
            let mut item = json!({"id":"item-1","type":"function_call","call_id":"call-1","name":"git_status"});
            if let Some(value) = &arguments {
                call["function"]["arguments"] = value.clone();
                item["arguments"] = value.clone();
            }
            let output = if protocol == "responses" { json!({"output":[item]}) }
                else { json!({"choices":[{"message":{"tool_calls":[call]}}]}) };
            let result = provider_tool_calls(protocol, &output);
            if arguments == Some(json!("{}")) {
                assert_eq!(result.unwrap(), vec![("call-1".into(), "git_status".into(), json!({}))]);
            } else {
                assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID",
                    "{protocol}: {arguments:?}");
            }
        }
    }
}

#[test]
fn truncated_provider_round_never_dispatches_tools() {
    for (protocol, reason) in [
        ("openai", "length"), ("openai", "content_filter"),
        ("anthropic", "max_tokens"), ("anthropic", "model_context_window_exceeded"),
    ] {
        let (endpoint, server) = spawn_scripted_agent_provider(protocol, "bun", Some(reason));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"truncated-test","endpoint":endpoint,"model":"test-model","apiProtocol":protocol
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-truncated".into(),
            Some("api:truncated-test".into()), None, true, &mut cancellation,
        ));
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "{protocol}/{reason}: truncated tool requests must never execute");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert_eq!(server.join().unwrap().len(), 1, "no automatic retry");
    }
}

#[test]
fn anthropic_unfinished_round_never_dispatches_tools() {
    for reason in ["missing-finish", "pause_turn", "refusal", "unknown"] {
        let (endpoint, server) = spawn_scripted_agent_provider("anthropic", "bun", Some(reason));
        let host = ScriptedAgentLoopHost::default();
        let config = json!({"apiProfiles":[{
            "id":"unfinished-test","endpoint":endpoint,"model":"test-model","apiProtocol":"anthropic"
        }]});
        let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
        let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
            &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
            Some("repo_test".into()), Some("checkout_test".into()), "conv-unfinished".into(),
            Some("api:unfinished-test".into()), None, true, &mut cancellation,
        ));
        let requests = server.join().unwrap();
        assert!(host.tool_calls.lock().unwrap().is_empty(),
            "Anthropic {reason} must not authorize tool previews");
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert_eq!(requests.len(), 1, "no automatic retry");
    }
}

#[test]
fn anthropic_text_requires_supported_model_stop_evidence() {
    for reason in [Value::Null, json!("pause_turn"), json!("refusal"), json!("unknown"),
        json!("end_turn"), json!("stop_sequence")] {
        let host = RecordingStreamHost::default();
        let mut round = StreamedModelRound::default();
        round.consume("anthropic", &json!({"type":"content_block_delta","index":0,
            "delta":{"type":"text_delta","text":"Preview"}}).to_string(), &host, "conv-stop").unwrap();
        let result = round.consume("anthropic", &json!({"type":"message_delta",
            "delta":{"stop_reason":reason}}).to_string(), &host, "conv-stop")
            .and_then(|()| round.consume("anthropic", &json!({"type":"message_stop"}).to_string(), &host, "conv-stop"))
            .and_then(|()| round.finish("anthropic"));
        if matches!(reason.as_str(), Some("end_turn" | "stop_sequence")) {
            assert_eq!(result.unwrap()["content"][0]["text"], "Preview");
        } else {
            assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        }
        assert!(host.events.lock().unwrap().iter().any(|event| event["delta"] == "Preview"));
    }
}

#[test]
fn openai_missing_finish_reason_never_dispatches_tools() {
    let (endpoint, server) = spawn_scripted_agent_provider("openai", "bun", Some("missing-finish"));
    let host = ScriptedAgentLoopHost::default();
    let config = json!({"apiProfiles":[{
        "id":"missing-finish-test","endpoint":endpoint,"model":"test-model","apiProtocol":"openai"
    }]});
    let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
    let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
        &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
        Some("repo_test".into()), Some("checkout_test".into()), "conv-missing-finish".into(),
        Some("api:missing-finish-test".into()), None, true, &mut cancellation,
    ));
    assert!(host.tool_calls.lock().unwrap().is_empty(),
        "a transport sentinel must not authorize tools without model finish evidence");
    assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
    assert_eq!(server.join().unwrap().len(), 1, "no automatic retry");
}

#[test]
fn openai_transport_end_does_not_complete_unfinished_text() {
    for reason in [Value::Null, json!("unknown"), json!("function_call")] {
        let host = RecordingStreamHost::default();
        let mut round = StreamedModelRound::default();
        round.consume("openai", &json!({"choices":[{"delta":{"content":"Preview"}}]})
            .to_string(), &host, "conv-unfinished").unwrap();
        let result = round.consume("openai", &json!({"choices":[{"delta":{},"finish_reason":reason}]})
            .to_string(), &host, "conv-unfinished")
            .and_then(|()| round.consume("openai", "[DONE]", &host, "conv-unfinished"));
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert_eq!(round.finish("openai").unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert!(host.events.lock().unwrap().iter().any(|event| event["delta"] == "Preview"));
    }
}

#[test]
fn anthropic_foreign_terminator_never_dispatches_tools() {
    let (endpoint, server) = spawn_scripted_agent_provider("anthropic", "bun", Some("foreign-done"));
    let host = ScriptedAgentLoopHost::default();
    let config = json!({"apiProfiles":[{
        "id":"foreign-done-test","endpoint":endpoint,"model":"test-model","apiProtocol":"anthropic"
    }]});
    let (_sender, mut cancellation) = tokio::sync::watch::channel(false);
    let result = tauri::async_runtime::block_on(run_local_api_turn_with_config(
        &host, config, vec![json!({"role":"user","content":"Read fixture.txt"})],
        Some("repo_test".into()), Some("checkout_test".into()), "conv-foreign-done".into(),
        Some("api:foreign-done-test".into()), None, true, &mut cancellation,
    ));
    assert!(host.tool_calls.lock().unwrap().is_empty(),
        "OpenAI's sentinel must not authorize an unfinished Anthropic tool preview");
    assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
    assert_eq!(server.join().unwrap().len(), 1, "no automatic retry");
}

#[test]
fn anthropic_foreign_terminator_does_not_complete_text_preview() {
    let host = RecordingStreamHost::default();
    let mut round = StreamedModelRound::default();
    round.consume("anthropic", &json!({
        "type":"content_block_delta","index":0,
        "delta":{"type":"text_delta","text":"Partial answer"}
    }).to_string(), &host, "conv-foreign-text").unwrap();
    assert_eq!(round.consume("anthropic", "[DONE]", &host, "conv-foreign-text").unwrap_err(),
        "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
    assert_eq!(round.finish("anthropic").unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
    assert!(host.events.lock().unwrap().iter().any(|event| event["delta"] == "Partial answer"));
}

#[test]
fn truncated_provider_text_is_not_a_completed_answer() {
    for (protocol, reason) in [("openai", "length"), ("anthropic", "max_tokens")] {
        let host = RecordingStreamHost::default();
        let mut round = StreamedModelRound::default();
        let frames = if protocol == "openai" {
            vec![json!({"choices":[{"delta":{"content":"Partial answer"}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":reason}]}).to_string(),
                "[DONE]".to_string()]
        } else {
            vec![json!({"type":"content_block_delta","index":0,
                "delta":{"type":"text_delta","text":"Partial answer"}}).to_string(),
                json!({"type":"message_delta","delta":{"stop_reason":reason}}).to_string(),
                json!({"type":"message_stop"}).to_string()]
        };
        let result = frames.iter().try_for_each(|frame| round.consume(protocol, frame, &host, "conv-text"))
            .and_then(|()| round.finish(protocol));
        assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_STREAM_INCOMPLETE");
        assert!(host.events.lock().unwrap().iter().any(|event| event["delta"] == "Partial answer"),
            "text previews remain visible without becoming completion receipts");
    }
}

