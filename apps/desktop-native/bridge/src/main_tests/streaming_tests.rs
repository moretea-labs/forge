use super::*;

#[test]
fn completed_stream_round_ignores_trailing_frames() {
    for protocol in ["openai", "anthropic", "responses"] {
        let host = RecordingStreamHost::default();
        let mut round = StreamedModelRound::default();
        let initial = match protocol {
            "openai" => vec![
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"original",
                    "function":{"name":"git_status","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}).to_string(),
                "[DONE]".into(),
            ],
            "anthropic" => vec![
                json!({"type":"content_block_start","index":0,"content_block":{
                    "type":"tool_use","id":"original","name":"git_status","input":{}}}).to_string(),
                json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}).to_string(),
                json!({"type":"message_stop"}).to_string(),
            ],
            _ => vec![json!({"type":"response.completed","response":{"output":[{
                "type":"function_call","call_id":"original","name":"git_status","arguments":"{}"
            }]}}).to_string()],
        };
        for frame in initial { round.consume(protocol, &frame, &host, "conv-terminal").unwrap(); }
        let late_tool = match protocol {
            "openai" => json!({"choices":[{"delta":{"tool_calls":[{"index":1,"id":"late",
                "function":{"name":"run_command","arguments":"{}"}}]}}]}),
            "anthropic" => json!({"type":"content_block_start","index":1,"content_block":{
                "type":"tool_use","id":"late","name":"run_command","input":{}}}),
            _ => json!({"type":"response.completed","response":{"output":[{
                "type":"function_call","call_id":"late","name":"run_command","arguments":"{}"
            }]}}),
        };
        round.consume(protocol, &late_tool.to_string(), &host, "conv-terminal").unwrap();
        let late_text = match protocol {
            "openai" => json!({"choices":[{"delta":{"content":"late text"}}]}),
            "anthropic" => json!({"type":"content_block_delta","index":2,
                "delta":{"type":"text_delta","text":"late text"}}),
            _ => json!({"type":"response.output_text.delta","delta":"late text"}),
        }.to_string();
        for frame in ["not-json", r#"{"error":{"message":"late error"}}"#, &late_text] {
            round.consume(protocol, frame, &host, "conv-terminal").unwrap();
        }
        let output = round.finish(protocol).unwrap();
        let calls = provider_tool_calls(protocol, &output).unwrap();
        assert_eq!(calls.len(), 1, "{protocol}: terminal output is immutable");
        assert_eq!(calls[0].0, "original", "{protocol}: late frames cannot replace tools");
        assert!(host.events.lock().unwrap().is_empty(), "no progress after terminal");
    }
}

#[test]
fn streamed_openai_reassembles_answer_and_tool_arguments_without_leaking_private_reasoning() {
    let host = RecordingStreamHost::default();
    let mut round = StreamedModelRound::default();
    let frames = vec![
        json!({"choices":[{"delta":{"reasoning_content":"Checking facts"}}]}).to_string(),
        json!({"choices":[{"delta":{"content":"I will ","tool_calls":[{
            "index":0,"id":"call-1","function":{"name":"read_","arguments":r#"{"path":"#}
        }]}}]}).to_string(),
        json!({"choices":[{"delta":{"content":"inspect.","tool_calls":[{
            "index":0,"function":{"name":"file","arguments":r#""AGENTS.md"}"#}
        }]}}]}).to_string(),
        json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
        json!({"choices":[],"usage":{"total_tokens":10}}).to_string(),
        "[DONE]".to_string(),
    ];
    for data in frames {
        round.consume("openai",&data,&host,"conv-1").expect("stream frame");
    }
    let output = round.finish("openai").expect("finished model round");
    assert_eq!(output["choices"][0]["message"]["content"],"I will inspect.");
    let calls = provider_tool_calls("openai",&output).expect("complete tool invocation");
    assert_eq!(calls.len(),1);
    assert_eq!(calls[0].1,"read_file");
    assert_eq!(calls[0].2["path"],"AGENTS.md");
    let events = host.events.lock().unwrap();
    assert!(!events.iter().any(|event| event["kind"] == "reasoning_summary_delta"),
        "private Chat Completions reasoning must not be emitted as a summary");
    assert!(events.iter().any(|event| event["kind"] == "text_delta"));
}

#[test]
fn streamed_http_delivers_first_delta_before_round_finishes_for_all_protocols() {
    use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};

    for protocol in ["openai", "anthropic", "responses"] {
        let listener = TcpListener::bind("127.0.0.1:0").expect("mock SSE endpoint");
        let port = listener.local_addr().unwrap().port();
        let protocol = protocol.to_string();
        let server_protocol = protocol.clone();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut bytes = Vec::new();
            let mut chunk = [0u8; 4096];
            let header_end = loop {
                let n = socket.read(&mut chunk).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&chunk[..n]);
                if let Some(pos) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let headers = String::from_utf8_lossy(&bytes[..header_end]);
            let length = headers.lines().find_map(|line| {
                line.to_ascii_lowercase().strip_prefix("content-length:")
                    .and_then(|number| number.trim().parse::<usize>().ok())
            }).expect("request Content-Length");
            while bytes.len() - header_end < length {
                let n = socket.read(&mut chunk).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&chunk[..n]);
            }
            let request: Value = serde_json::from_slice(&bytes[header_end..header_end+length]).unwrap();
            assert_eq!(request["stream"],true, "{server_protocol}: request must stream");

            let (first_frames, rest_frames) = match server_protocol.as_str() {
                "openai" => (
                    vec![json!({"choices":[{"delta":{"content":"first "}}]}).to_string()],
                    vec![
                        json!({"choices":[{"delta":{"content":"second"},"finish_reason":"stop"}]}).to_string(),
                        "[DONE]".to_string(),
                    ],
                ),
                "anthropic" => (
                    vec![
                        json!({"type":"message_start","message":{"usage":{"input_tokens":1}}}).to_string(),
                        json!({"type":"content_block_start","index":0,
                            "content_block":{"type":"text","text":""}}).to_string(),
                        json!({"type":"content_block_delta","index":0,
                            "delta":{"type":"text_delta","text":"first "}}).to_string(),
                    ],
                    vec![
                        json!({"type":"content_block_delta","index":0,
                            "delta":{"type":"text_delta","text":"second"}}).to_string(),
                        json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}).to_string(),
                        json!({"type":"message_stop"}).to_string(),
                    ],
                ),
                "responses" => (
                    vec![json!({"type":"response.output_text.delta","delta":"first "}).to_string()],
                    vec![
                        json!({"type":"response.output_text.delta","delta":"second"}).to_string(),
                        json!({"type":"response.completed","response":{"output":[{
                            "type":"message","content":[{"type":"output_text","text":"first second"}]
                        }]}}).to_string(),
                    ],
                ),
                _ => unreachable!("known provider protocol"),
            };
            let first = first_frames.into_iter()
                .map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
            let rest = rest_frames.into_iter()
                .map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                first.len() + rest.len()
            );
            socket.write_all(response.as_bytes()).unwrap();
            socket.write_all(first.as_bytes()).unwrap();
            socket.flush().unwrap();
            thread::sleep(Duration::from_millis(180));
            socket.write_all(rest.as_bytes()).unwrap();
            socket.flush().unwrap();
        });

        let host = RecordingStreamHost::default();
        let output = tauri::async_runtime::block_on(async {
            let client = reqwest::Client::new();
            let endpoint = format!("http://127.0.0.1:{port}/v1");
            let body = if protocol == "responses" {
                json!({"stream":true,"model":"mock","input":[]})
            } else if protocol == "anthropic" {
                json!({"stream":true,"model":"mock","max_tokens":16,"messages":[]})
            } else {
                json!({"stream":true,"model":"mock","messages":[]})
            };
            let round = request_local_api_round_stream(
                &host,"conv-http",&client,&endpoint,&protocol,None,&body
            );
            tokio::pin!(round);
            let first_delta = async {
                tokio::time::timeout(Duration::from_millis(120), async {
                    loop {
                        if host.events.lock().unwrap().iter().any(|item|
                            item["kind"] == "text_delta" && item["delta"] == "first "
                        ) {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                }).await.expect("first SSE delta must reach UI while the response remains open");
            };
            tokio::select! {
                _ = first_delta => {},
                result = &mut round => panic!("{protocol}: round finished before its first text delta: {result:?}"),
            }
            round.await.expect("SSE round completed")
        });
        let answer = match protocol.as_str() {
            "openai" => output.pointer("/choices/0/message/content").and_then(Value::as_str),
            "anthropic" => output.pointer("/content/0/text").and_then(Value::as_str),
            "responses" => output.pointer("/output/0/content/0/text").and_then(Value::as_str),
            _ => unreachable!("known provider protocol"),
        }.expect("final provider text");
        assert_eq!(answer, "first second", "{protocol}: complete answer must preserve both deltas");
        let timing = &output["_forgeProviderTiming"];
        let first_token_ms = timing["timeToFirstTokenMs"].as_f64()
            .expect("visible streamed text must record TTFT");
        let round_duration_ms = timing["roundDurationMs"].as_f64()
            .expect("streamed round must record total duration");
        assert!(first_token_ms >= 0.0 && first_token_ms < round_duration_ms,
            "{protocol}: TTFT must precede terminal round duration: {first_token_ms} vs {round_duration_ms}");
        assert!(round_duration_ms >= 150.0,
            "{protocol}: terminal duration must include the server's delayed tail");
        assert_eq!(timing["firstContentKind"], "text");
        let deltas = host.events.lock().unwrap().iter()
            .filter(|item| item["kind"] == "text_delta")
            .filter_map(|item| item["delta"].as_str().map(str::to_owned))
            .collect::<Vec<_>>();
        assert_eq!(deltas, vec!["first ".to_string(), "second".to_string()],
            "{protocol}: UI must receive text deltas in provider order");
        server.join().unwrap();
    }
}

#[test]
fn streamed_anthropic_and_responses_preserve_provider_tool_contracts() {
    let host = RecordingStreamHost::default();
    let mut claude = StreamedModelRound::default();
    let frames = vec![
        json!({"type":"content_block_start","index":0,
            "content_block":{"type":"text","text":""}}).to_string(),
        json!({"type":"content_block_delta","index":0,
            "delta":{"type":"text_delta","text":"Checking"}}).to_string(),
        json!({"type":"content_block_start","index":2,
            "content_block":{"type":"thinking","thinking":"","signature":""}}).to_string(),
        json!({"type":"content_block_delta","index":2,
            "delta":{"type":"thinking_delta","thinking":"private thought"}}).to_string(),
        json!({"type":"content_block_delta","index":2,
            "delta":{"type":"signature_delta","signature":"opaque-signature"}}).to_string(),
        json!({"type":"content_block_start","index":1,
            "content_block":{"type":"tool_use","id":"tool-1","name":"git_status","input":{}}}).to_string(),
        json!({"type":"content_block_delta","index":1,
            "delta":{"type":"input_json_delta","partial_json":"{}"}}).to_string(),
        json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}).to_string(),
        json!({"type":"message_stop"}).to_string(),
    ];
    for data in frames {
        claude.consume("anthropic",&data,&host,"conv-2").expect("Anthropic stream frame");
    }
    let output = claude.finish("anthropic").expect("Anthropic finished");
    assert_eq!(output["content"][0]["text"],"Checking");
    assert_eq!(output["content"][2], json!({"type":"thinking",
        "thinking":"private thought","signature":"opaque-signature"}));
    assert_eq!(provider_tool_calls("anthropic",&output).unwrap()[0].1,"git_status");
    assert!(!host.events.lock().unwrap().iter().any(|event| event["kind"] == "reasoning_summary_delta"),
        "Anthropic thinking_delta must remain private");

    let mut responses = StreamedModelRound::default();
    let completed = json!({"output":[{"type":"message","content":[
        {"type":"output_text","text":"Final answer"}
    ]}]});
    responses.consume("responses",&json!({
        "type":"response.reasoning_summary_text.delta","delta":"Checked two sources."
    }).to_string(),&host,"conv-3").expect("provider summary delta");
    responses.consume("responses",&json!({
        "type":"response.completed","response":completed
    }).to_string(),&host,"conv-3").expect("Responses complete");
    let response = responses.finish("responses").unwrap();
    assert_eq!(response["output"], completed["output"]);
    assert!(response["_forgeProviderTiming"].is_object(),
        "provider timing is an internal receipt and must not alter the Responses output contract");
    assert!(host.events.lock().unwrap().iter().any(|event|
        event["kind"] == "reasoning_summary_delta" && event["delta"] == "Checked two sources."));

    assert_eq!(
        StreamedModelRound::default().finish("openai").unwrap_err(),
        "FORGE_DESKTOP_API_STREAM_INCOMPLETE"
    );
}

#[test]
fn streamed_provider_usage_receipts_survive_all_three_protocol_adapters() {
    let host = RecordingStreamHost::default();

    let mut openai = StreamedModelRound::default();
    openai.consume("openai", &json!({"choices":[{"delta":{"content":"done"}}]}).to_string(), &host, "usage-openai").unwrap();
    openai.consume("openai", &json!({"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7}}).to_string(), &host, "usage-openai").unwrap();
    openai.consume("openai", &json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(), &host, "usage-openai").unwrap();
    openai.consume("openai", "[DONE]", &host, "usage-openai").unwrap();
    let mut openai_totals = LocalTokenTotals::default();
    openai_totals.observe(&openai.finish("openai").unwrap(), "openai");
    assert_eq!(openai_totals.summary(), json!({"inputTokens":11,"outputTokens":7,"totalTokens":18,"reportedRounds":1,"totalRounds":1}));

    let mut anthropic = StreamedModelRound::default();
    anthropic.consume("anthropic", &json!({"type":"message_start","message":{"usage":{"input_tokens":23,"output_tokens":0}}}).to_string(), &host, "usage-anthropic").unwrap();
    anthropic.consume("anthropic", &json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}).to_string(), &host, "usage-anthropic").unwrap();
    anthropic.consume("anthropic", &json!({"type":"message_delta","usage":{"output_tokens":12}}).to_string(), &host, "usage-anthropic").unwrap();
    anthropic.consume("anthropic", &json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}).to_string(), &host, "usage-anthropic").unwrap();
    anthropic.consume("anthropic", &json!({"type":"message_stop"}).to_string(), &host, "usage-anthropic").unwrap();
    let mut anthropic_totals = LocalTokenTotals::default();
    anthropic_totals.observe(&anthropic.finish("anthropic").unwrap(), "anthropic");
    assert_eq!(anthropic_totals.summary(), json!({"inputTokens":23,"outputTokens":12,"totalTokens":35,"reportedRounds":1,"totalRounds":1}));

    let mut responses = StreamedModelRound::default();
    responses.consume("responses", &json!({"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"done"}]}],"usage":{"input_tokens":31,"output_tokens":13}}}).to_string(), &host, "usage-responses").unwrap();
    let mut responses_totals = LocalTokenTotals::default();
    responses_totals.observe(&responses.finish("responses").unwrap(), "responses");
    assert_eq!(responses_totals.summary(), json!({"inputTokens":31,"outputTokens":13,"totalTokens":44,"reportedRounds":1,"totalRounds":1}));

    let mut zero_output = LocalTokenTotals::default();
    zero_output.observe(&json!({"usage":{"input_tokens":23,"output_tokens":0}}), "anthropic");
    assert_eq!(zero_output.summary(), json!({"inputTokens":23,"outputTokens":0,"totalTokens":23,"reportedRounds":1,"totalRounds":1}), "a provider-reported zero is valid, unlike a missing field");

    let mut incomplete = StreamedModelRound::default();
    incomplete.consume("anthropic", &json!({"type":"message_start","message":{"usage":{"input_tokens":23}}}).to_string(), &host, "usage-incomplete").unwrap();
    incomplete.consume("anthropic", &json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}).to_string(), &host, "usage-incomplete").unwrap();
    incomplete.consume("anthropic", &json!({"type":"message_stop"}).to_string(), &host, "usage-incomplete").unwrap();
    let mut incomplete_totals = LocalTokenTotals::default();
    incomplete_totals.observe(&incomplete.finish("anthropic").unwrap(), "anthropic");
    assert_eq!(incomplete_totals.summary(), Value::Null, "missing output usage must remain unknown");
}

#[test]
fn native_progress_events_share_a_monotonic_per_turn_sequence() {
    let sequence = std::sync::atomic::AtomicU64::new(0);
    let first = sequence_local_api_event(json!({"kind":"text_delta","delta":"a"}), &sequence);
    let second = sequence_local_api_event(json!({"kind":"started"}), &sequence);
    let terminal = sequence_local_api_event(json!({"kind":"terminal"}), &sequence);
    assert_eq!(first["sequence"], 1);
    assert_eq!(second["sequence"], 2);
    assert_eq!(terminal["sequence"], 3);
    assert_eq!(first["eventSeq"], 1);
    assert_eq!(second["eventSeq"], 2);
    assert_eq!(terminal["eventSeq"], 3);
}

#[test]
fn local_api_terminal_progress_distinguishes_pause_cancel_and_error() {
    assert_eq!(local_api_terminal_progress("c1", &Ok(json!({"incomplete":true}))) ["status"], "paused");
    assert_eq!(local_api_terminal_progress("c1", &Ok(json!({"incomplete":false}))) ["status"], "completed");
    assert_eq!(local_api_terminal_progress("c1", &Err("FORGE_DESKTOP_API_TURN_CANCELLED".into())) ["kind"], "cancelled");
    assert_eq!(local_api_terminal_progress("c1", &Err("provider failed".into())) ["kind"], "error");
}

#[test]
fn agent_git_inspector_forwards_exact_staged_selection() {
    assert_eq!(agent_git_diff_arguments(false), json!({"max_bytes": MAX_AGENT_GIT_DIFF_BYTES, "staged": false}));
    assert_eq!(agent_git_diff_arguments(true), json!({"max_bytes": MAX_AGENT_GIT_DIFF_BYTES, "staged": true}));
}

#[test]
fn agent_untracked_review_evidence_is_bounded_and_path_scoped() {
    let status = json!({"untracked":["new-a.txt","nested/new-b.txt","other.txt"]});
    assert_eq!(agent_untracked_paths(&status, None), vec![
        "new-a.txt".to_string(), "nested/new-b.txt".to_string(), "other.txt".to_string()
    ]);
    assert_eq!(agent_untracked_paths(&status, Some(&["nested/new-b.txt".to_string()])),
        vec!["nested/new-b.txt".to_string()]);
    assert!(agent_untracked_paths(&json!({}), None).is_empty());
}

#[test]
fn native_commit_requires_explicit_safe_paths() {
    let review = json!({"patch":"diff --git a/src/lib.rs b/src/lib.rs","head":"abcdef",
        "branch":"work/task-1","checkoutId":"checkout_a","staged":false,"truncated":false,"nameOnly":["src/lib.rs"]});
    assert!(reviewed_commit_scope_matches(&review, &["src/lib.rs".into()],
        "diff --git a/src/lib.rs b/src/lib.rs", "abcdef", "work/task-1", "checkout_a", false));
    assert!(!reviewed_commit_scope_matches(&review, &["other.rs".into()],
        "diff --git a/src/lib.rs b/src/lib.rs", "abcdef", "work/task-1", "checkout_a", false));
    assert!(!reviewed_commit_scope_matches(&review, &["src/lib.rs".into()],
        "diff --git a/src/lib.rs b/src/lib.rs", "abcdef", "work/task-1", "checkout_b", false));
    assert!(!reviewed_commit_scope_matches(&review, &["src/lib.rs".into()],
        "diff --git a/src/lib.rs b/src/lib.rs", "abcdef", "work/task-1", "checkout_a", true));
    assert!(native_reviewed_paths_valid(&["src/lib.rs".into()]));
    assert!(!native_reviewed_paths_valid(&[]));
    assert!(!native_reviewed_paths_valid(&["../outside".into()]));
    assert!(!native_reviewed_paths_valid(&["/tmp/file".into()]));
    assert!(native_commit_paths_valid(&["src/lib.rs".into()], "fix: update"));
    assert!(!native_commit_paths_valid(&[], "fix"));
    assert!(!native_commit_paths_valid(&["src/lib.rs".into()], ""));
    assert!(!native_commit_paths_valid(&["../outside".into()], "fix"));
    assert!(!native_commit_paths_valid(&["/tmp/file".into()], "fix"));
    let committed = json!({
        "checkoutId":"checkout_a",
        "commit":{"ok":true,"after":{"head":"deadbeef","branch":"work/task-1"}}
    });
    assert_eq!(reviewed_commit_head(&committed, "checkout_a").as_deref(), Some("deadbeef"));
    assert!(reviewed_commit_head(&committed, "checkout_b").is_none());
    assert!(reviewed_commit_head(&json!({
        "checkoutId":"checkout_a","error":{"code":"NO_SELECTED_CHANGES"},
        "commit":{"ok":true,"after":{"head":"deadbeef"}}
    }), "checkout_a").is_none());
}

#[test]
fn api_effects_require_exact_valid_checkout_binding() {
    assert!(validate_agent_checkout_binding(Some("repo_a"), Some("checkout_1"), true).is_ok());
    assert!(validate_agent_checkout_binding(Some("repo_a"), None, false).is_ok());
    assert!(validate_agent_checkout_binding(Some("repo_a"), None, true).is_err());
    assert!(validate_agent_checkout_binding(None, Some("checkout_1"), false).is_err());
    assert!(validate_agent_checkout_binding(Some("repo_a"), Some("../other"), true).is_err());
}

#[test]
fn parse_mcp_json_and_sse_replies() {
    let reply = json!({"jsonrpc":"2.0", "id":1, "result":{"ok":true}});
    let encoded = reply.to_string();
    assert_eq!(parse_mcp_payload(&encoded, "application/json", "TEST").unwrap(), reply);
    let event = format!("event: message\ndata: {}\n\n", encoded);
    assert_eq!(parse_mcp_payload(&event, "text/event-stream", "TEST").unwrap(), reply);
    // Multi-event SSE with progress notification before final result + mixed-case Content-Type
    let multi = format!(
        "event: message\ndata: {{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{{}}}}\n\nevent: message\ndata: {}\n\n",
        encoded
    );
    assert_eq!(parse_mcp_payload(&multi, "Text/Event-Stream; charset=utf-8", "TEST").unwrap(), reply);
    assert!(parse_mcp_payload("event: heartbeat\n\n", "text/event-stream", "TEST").is_err());

    // Concurrent request_ids within the same millisecond must remain unique
    let a = request_id("unit");
    let b = request_id("unit");
    assert_ne!(a, b);

    // Idempotency classifier protects mutating MCP calls from blind session-retry replay
    assert!(mcp_client::is_idempotent_mcp_call("repository_list", &json!({})));
    assert!(mcp_client::is_idempotent_mcp_call(
        "capability_execute",
        &json!({"capability_id": "controller.project_semantics", "action": "requirement_list"})
    ));
    assert!(!mcp_client::is_idempotent_mcp_call(
        "capability_execute",
        &json!({"capability_id": "controller.project_semantics", "action": "requirement_create"})
    ));
    assert!(!mcp_client::is_idempotent_mcp_call(
        "rh_inbox",
        &json!({"operation": "resolve"})
    ));
    assert!(mcp_client::is_idempotent_mcp_call(
        "rh_inbox",
        &json!({"operation": "list"})
    ));
    for action in [
        "list_mcp_servers",
        "list_mcp_tools",
        "probe_mcp_server",
        "query_subsystem",
    ] {
        assert!(
            mcp_client::is_idempotent_mcp_call(
                "capability_execute",
                &json!({"capability_id": "controller.extensions", "action": action})
            ),
            "expected controller.extensions.{action} to be idempotent"
        );
    }
    for action in ["call_mcp_tool", "invoke_subsystem"] {
        assert!(
            !mcp_client::is_idempotent_mcp_call(
                "capability_execute",
                &json!({"capability_id": "controller.extensions", "action": action})
            ),
            "expected controller.extensions.{action} to be non-idempotent"
        );
    }
}

#[test]
fn extract_mcp_error_detail_preserves_codes_and_surfaces_external_diagnostics() {
    // Preserves exact /structuredContent/error/code unchanged
    let coded = json!({
        "isError": true,
        "structuredContent": {
            "error": { "code": "FORGE_APPROVAL_REQUIRED", "message": "Human approval needed" }
        }
    });
    assert_eq!(
        mcp_client::extract_mcp_error_detail(&coded, "FORGE_DESKTOP_RUNTIME"),
        "FORGE_APPROVAL_REQUIRED"
    );

    // Extracts remote external MCP text diagnostics from structuredContent.content with id.toolName
    let external = json!({
        "isError": true,
        "structuredContent": {
            "id": "vercel",
            "toolName": "get_project",
            "readOnly": true,
            "isError": true,
            "content": [
                { "type": "text", "text": "Project not found" },
                { "type": "text", "text": "Check teamId" }
            ]
        },
        "content": [{ "type": "text", "text": "{\"raw\":\"ignored when structuredContent.content exists\"}" }]
    });
    assert_eq!(
        mcp_client::extract_mcp_error_detail(&external, "FORGE_DESKTOP_RUNTIME"),
        "FORGE_DESKTOP_RUNTIME_TOOL_FAILED (vercel.get_project): Project not found; Check teamId"
    );

    // Falls back to structuredContent.error.message and structuredContent.message
    let err_msg = json!({
        "isError": true,
        "structuredContent": { "error": { "message": "Upstream timeout" } }
    });
    assert_eq!(
        mcp_client::extract_mcp_error_detail(&err_msg, "FORGE_DESKTOP_RUNTIME"),
        "FORGE_DESKTOP_RUNTIME_TOOL_FAILED: Upstream timeout"
    );
    let top_msg = json!({
        "isError": true,
        "structuredContent": { "message": "Rate limit exceeded" }
    });
    assert_eq!(
        mcp_client::extract_mcp_error_detail(&top_msg, "FORGE_DESKTOP_RUNTIME"),
        "FORGE_DESKTOP_RUNTIME_TOOL_FAILED: Rate limit exceeded"
    );

    // Falls back to top-level result.content when structuredContent has no diagnostics
    let top_content = json!({
        "isError": true,
        "content": [{ "type": "text", "text": "Invalid query syntax" }]
    });
    assert_eq!(
        mcp_client::extract_mcp_error_detail(&top_content, "FORGE_DESKTOP_RUNTIME"),
        "FORGE_DESKTOP_RUNTIME_TOOL_FAILED: Invalid query syntax"
    );

    // Bounds oversized diagnostics cleanly on char boundaries
    let huge = "x".repeat(800);
    let bounded = mcp_client::extract_mcp_error_detail(
        &json!({ "isError": true, "content": [{ "type": "text", "text": huge }] }),
        "FORGE_DESKTOP_RUNTIME",
    );
    assert!(bounded.starts_with("FORGE_DESKTOP_RUNTIME_TOOL_FAILED: "));
    assert!(bounded.ends_with("..."));
    assert!(bounded.len() < 600);

    // Empty fallback preserves bare prefix
    assert_eq!(
        mcp_client::extract_mcp_error_detail(&json!({ "isError": true }), "FORGE_DESKTOP_RUNTIME"),
        "FORGE_DESKTOP_RUNTIME_TOOL_FAILED"
    );
}

#[test]
fn resolve_mcp_request_timeout_derives_and_clamps_bounds() {
    use std::time::Duration;
    assert_eq!(
        mcp_client::resolve_mcp_request_timeout(&json!({})),
        Duration::from_secs(90)
    );
    assert_eq!(
        mcp_client::resolve_mcp_request_timeout(&json!({ "arguments": { "timeoutMs": 30_000 } })),
        Duration::from_secs(90)
    );
    assert_eq!(
        mcp_client::resolve_mcp_request_timeout(&json!({ "arguments": { "timeoutMs": 120_000 } })),
        Duration::from_secs(130)
    );
    assert_eq!(
        mcp_client::resolve_mcp_request_timeout(&json!({ "timeoutMs": 95_000 })),
        Duration::from_secs(105)
    );
    assert_eq!(
        mcp_client::resolve_mcp_request_timeout(&json!({ "timeout_ms": 100_000 })),
        Duration::from_secs(110)
    );
    assert_eq!(
        mcp_client::resolve_mcp_request_timeout(&json!({ "wait_ms": 110_000 })),
        Duration::from_secs(120)
    );
    assert_eq!(
        mcp_client::resolve_mcp_request_timeout(&json!({ "arguments": { "timeoutMs": 300_000 } })),
        Duration::from_secs(135)
    );
}


#[test]
fn streamed_provider_http_paths_and_tools_use_one_streaming_transport() {
    use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};
    for (protocol, expected_path, mut frames, expected_tool) in [
        ("openai", "/v1/chat/completions", vec![
            json!({"choices":[{"delta":{"tool_calls":[{
                "index":0,"id":"tool-1","function":{"name":"git_status","arguments":"{}"}
            }]}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            "[DONE]".to_string()
        ], "git_status"),
        ("anthropic", "/v1/messages", vec![
            json!({"type":"content_block_start","index":0,"content_block":{
                "type":"tool_use","id":"toolu-1","name":"read_file","input":{"path":"README.md"}
            }}).to_string(),
            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}).to_string(),
            json!({"type":"message_stop"}).to_string()
        ], "read_file"),
        ("responses", "/v1/responses", vec![
            json!({"type":"response.completed","response":{"output":[{
                "type":"function_call","status":"completed","call_id":"call-1",
                "name":"git_status","arguments":"{}"
            }]}}).to_string()
        ], "git_status"),
    ] {
        // One HTTP write can coalesce terminal and late frames into one chunk.
        frames.push(if protocol == "openai" {
            json!({"choices":[{"delta":{"tool_calls":[{"index":1,"id":"late",
                "function":{"name":"run_command","arguments":"{}"}}]}}]}).to_string()
        } else {
            json!({"type":"content_block_start","index":1,"content_block":{
                "type":"tool_use","id":"late","name":"run_command","input":{}}}).to_string()
        });
        frames.push("not-json".into());
        let listener = TcpListener::bind("127.0.0.1:0").expect("mock SSE socket");
        let port = listener.local_addr().unwrap().port();
        let expected_path = expected_path.to_string();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("mock connection");
            socket.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
            let mut request = Vec::new();
            let mut temp = [0u8; 2048];
            let header_end = loop {
                let n = socket.read(&mut temp).expect("headers");
                assert!(n > 0 && request.len() < 128 * 1024);
                request.extend_from_slice(&temp[..n]);
                if let Some(end) = request.windows(4).position(|item| item == b"\r\n\r\n") {
                    break end + 4;
                }
            };
            let headers = String::from_utf8_lossy(&request[..header_end]).to_string();
            assert!(headers.starts_with(&format!("POST {expected_path} HTTP/1.1")));
            assert!(headers.to_ascii_lowercase().contains("accept: text/event-stream"));
            let length = headers.lines().find_map(|line| {
                line.to_ascii_lowercase().strip_prefix("content-length:")
                    .and_then(|value| value.trim().parse::<usize>().ok())
            }).expect("Content-Length");
            while request.len() - header_end < length {
                let n = socket.read(&mut temp).expect("request body");
                assert!(n > 0);
                request.extend_from_slice(&temp[..n]);
            }
            let body: Value = serde_json::from_slice(&request[header_end..header_end+length]).unwrap();
            assert_eq!(body["stream"],true);
            assert_eq!(body["model"],"test-model");
            if expected_path == "/v1/responses" {
                assert_eq!(body["input"][0]["role"],"user");
            } else {
                assert_eq!(body["messages"][0]["role"],"user");
            }
            if protocol == "anthropic" {
                assert!(headers.to_ascii_lowercase().contains("anthropic-version: 2023-06-01"));
                assert!(headers.to_ascii_lowercase().contains("x-api-key: fixture-api-key"));
            } else {
                assert!(headers.to_ascii_lowercase().contains("authorization: bearer fixture-api-key"));
            }
            let payload = frames.into_iter().map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
            socket.write_all(format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload.len()
            ).as_bytes()).unwrap();
            socket.write_all(payload.as_bytes()).unwrap();
        });
        let host = RecordingStreamHost::default();
        let client = reqwest::Client::new();
        let endpoint = format!("http://127.0.0.1:{port}/v1");
        let body = if protocol == "responses" {
            json!({"stream":true,"model":"test-model",
                "input":[{"role":"user","content":"check repo"}]})
        } else {
            json!({"stream":true,"model":"test-model",
                "messages":[{"role":"user","content":"check repo"}]})
        };
        let output = tauri::async_runtime::block_on(request_local_api_round_stream(
            &host, "conv-path", &client, &endpoint, protocol, Some("fixture-api-key"), &body
        )).expect("streamed model response");
        let calls = provider_tool_calls(protocol,&output).expect("parsed tools");
        assert_eq!(calls.len(),1);
        assert_eq!(calls[0].1,expected_tool);
        server.join().unwrap();
    }
}

#[test]
fn parses_openai_and_anthropic_tool_invocations() {
    let openai = json!({"choices":[{"message":{"role":"assistant","tool_calls":[{
        "id":"call-1","type":"function",
        "function":{"name":"read_file","arguments":json!({"path":"README.md"}).to_string()}
    }]}}]});
    let openai_calls = provider_tool_calls("openai", &openai).expect("OpenAI function calls");
    assert_eq!(openai_calls.len(), 1);
    assert_eq!(openai_calls[0].1, "read_file");
    assert_eq!(openai_calls[0].2["path"], "README.md");

    let claude = json!({"content":[{"type":"text","text":"Looking up the project."},{
        "type":"tool_use","id":"toolu-1","name":"git_status","input":{}
    }]});
    let claude_calls = provider_tool_calls("anthropic", &claude).expect("Anthropic tool use");
    assert_eq!(claude_calls.len(), 1);
    assert_eq!(claude_calls[0].1, "git_status");
    assert_eq!(claude_calls[0].2, json!({}));

    let broken = json!({"choices":[{"message":{"tool_calls":[{"id":"bad",
        "function":{"name":"read_file","arguments":"{"}}]}}]});
    assert!(provider_tool_calls("openai", &broken).is_err());
}

#[test]
fn tool_call_identity_validation_preserves_distinct_calls_and_rejects_blank_ids() {
    for protocol in ["openai", "anthropic", "responses"] {
        for second_id in ["second", "", "   "] {
            let calls = ["first", second_id].into_iter().map(|id| match protocol {
                "anthropic" => json!({"type":"tool_use","id":id,"name":"git_status","input":{}}),
                "responses" => json!({"type":"function_call","call_id":id,"name":"git_status","arguments":"{}"}),
                _ => json!({"id":id,"type":"function","function":{"name":"git_status","arguments":"{}"}}),
            }).collect::<Vec<_>>();
            let output = match protocol {
                "anthropic" => json!({"content":calls}),
                "responses" => json!({"output":calls}),
                _ => json!({"choices":[{"message":{"tool_calls":calls}}]}),
            };
            let result = provider_tool_calls(protocol, &output);
            if second_id == "second" {
                assert_eq!(result.unwrap().iter().map(|call| call.0.as_str()).collect::<Vec<_>>(),
                    vec!["first", "second"]);
            } else {
                assert_eq!(result.unwrap_err(), "FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID");
            }
        }
    }
}

