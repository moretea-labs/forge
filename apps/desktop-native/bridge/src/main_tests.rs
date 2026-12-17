use super::*;

#[test]
fn project_knowledge_runtime_contract_uses_current_cognition_get_path() {
    let recall = project_knowledge_runtime_arguments(
        Some("repo_1"), "QQ Mail App Store Connect", true, Some("checkout_1"),
    );
    assert_eq!(recall["operation"], "get");
    assert_eq!(recall["repo_id"], "repo_1");
    assert_eq!(recall["checkout_id"], "checkout_1");
    assert_eq!(recall["include_learning_recall"], true);
    assert!(recall.get("known_paths").is_none());
    assert!(recall.get("search_terms").is_none());
    assert!(recall.get("max_files").is_none());
    assert!(recall.get("max_snippets").is_none());

    let repo_free_recall = project_knowledge_runtime_arguments(
        None, "继续优化 药准时", true, Some("checkout_1"),
    );
    assert_eq!(repo_free_recall["operation"], "get");
    assert_eq!(repo_free_recall["query"], "继续优化 药准时");
    assert_eq!(repo_free_recall["include_learning_recall"], true);
    assert!(repo_free_recall.get("repo_id").is_none());
    assert!(repo_free_recall.get("checkout_id").is_none());

    let audit = project_knowledge_runtime_arguments(Some("repo_1"), "", false, None);
    assert_eq!(audit["operation"], "get");
    assert_eq!(audit["knowledge_query"], "*");
    assert_eq!(audit["knowledge_limit"], 24);
    assert_eq!(audit["include_learning_recall"], false);
    assert!(audit.get("query").is_none());
    assert!(audit.get("search_terms").is_none());
}

#[test]
fn project_rows_accepts_legacy_repository_arrays_and_rejects_invalid_shapes() {
    let missing = json!({});
    assert_eq!(project_rows(&missing).unwrap_err(), "FORGE_DESKTOP_PROJECT_LIST_INVALID");
    let malformed = json!({ "repositories": "not-an-array" });
    assert_eq!(project_rows(&malformed).unwrap_err(), "FORGE_DESKTOP_PROJECT_LIST_INVALID");
    let empty = json!({ "repositories": [] });
    assert!(project_rows(&empty).unwrap().is_empty());
}

#[test]
fn project_rows_flattens_source_installations_from_current_registry_contract() {
    let source_first = json!({
        "sourceCount": 2,
        "repositoryCount": 3,
        "repositoriesOmitted": true,
        "sources": [
            {
                "displayName": "Forge",
                "installations": [{
                    "repoId": "repo_forge",
                    "checkoutId": "checkout_forge",
                    "canonicalRoot": "/workspace/forge"
                }]
            },
            {
                "displayName": "Forge Design",
                "installations": [
                    {
                        "repoId": "repo_design_a",
                        "checkoutId": "checkout_design_a",
                        "canonicalRoot": "/workspace/design-a"
                    },
                    {
                        "repoId": "repo_design_b",
                        "checkoutId": "checkout_design_b",
                        "canonicalRoot": "/workspace/design-b"
                    }
                ]
            }
        ]
    });

    let rows = project_rows(&source_first).unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["repoId"], "repo_forge");
    assert_eq!(rows[0]["displayName"], "Forge");
    assert_eq!(rows[0]["canonicalRoot"], "/workspace/forge");
    assert_eq!(rows[0]["localRoot"], "/workspace/forge");
    assert_eq!(rows[0]["checkoutId"], "checkout_forge");
    assert_eq!(rows[1]["displayName"], "Forge Design");
    assert_eq!(rows[2]["repoId"], "repo_design_b");
    assert_eq!(rows[2]["localRoot"], "/workspace/design-b");
}

#[test]
fn project_rows_uses_repo_id_when_source_display_name_is_missing() {
    let source_first = json!({
        "sources": [{
            "installations": [{"repoId": "repo_without_source_name"}]
        }]
    });
    let rows = project_rows(&source_first).unwrap();
    assert_eq!(rows[0]["displayName"], "repo_without_source_name");
    assert!(rows[0]["localRoot"].is_null());
}

#[test]
fn provider_round_timing_aggregate_keeps_final_ttft_and_total_duration() {
    let mut timings = LocalProviderTimingTotals::default();
    timings.observe(&json!({"_forgeProviderTiming":{
        "timeToFirstTokenMs":120.0,"roundDurationMs":400.0,"firstContentKind":"text"
    }}));
    timings.observe(&json!({"_forgeProviderTiming":{
        "timeToFirstTokenMs":80.0,"roundDurationMs":300.0,"firstContentKind":"text"
    }}));
    assert_eq!(timings.summary(), json!({
        "totalRounds":2,
        "totalDurationMs":700.0,
        "firstTokenReportedRounds":2,
        "finalRoundTimeToFirstTokenMs":80.0,
        "finalRoundDurationMs":300.0,
        "slowestTimeToFirstTokenMs":120.0,
    }));
}

#[test]
fn provider_token_usage_counts_only_complete_real_receipts() {
    let mut totals = LocalTokenTotals::default();
    totals.observe(&json!({"usage":{"prompt_tokens":100,"completion_tokens":50}}),"openai");
    totals.observe(&json!({"usage":{"input_tokens":25,"output_tokens":10}}),"anthropic");
    totals.observe(&json!({"usage":{"input_tokens":999}}),"responses");
    assert_eq!(totals.summary(),json!({
        "inputTokens":125,"outputTokens":60,"totalTokens":185,
        "reportedRounds":2,"totalRounds":3
    }));
    assert_eq!(LocalTokenTotals::default().summary(),Value::Null);
}

#[derive(Default)]
struct RecordingStreamHost {
    events: std::sync::Mutex<Vec<Value>>,
}
impl LocalApiHost for RecordingStreamHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        Err("not needed in model streaming tests".into())
    }
    fn emit_tool_progress(&self, _: Value) {}
    fn emit_model_progress(&self, event: Value) {
        self.events.lock().unwrap().push(event);
    }
}

#[derive(Default)]
struct ScriptedAgentLoopHost {
    sequence: std::sync::atomic::AtomicU64,
    events: std::sync::Mutex<Vec<Value>>,
    tool_calls: std::sync::Mutex<Vec<Value>>,
    cancel_on_tool_start: std::sync::Mutex<Option<(String, tokio::sync::watch::Sender<bool>)>>,
}
impl LocalApiHost for ScriptedAgentLoopHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        Err("scripted loop uses the test tool executor".into())
    }
    fn emit_tool_progress(&self, payload: Value) {
        let tool_started = payload["phase"] == "started";
        let tool_name = payload["name"].as_str().map(str::to_owned);
        self.events.lock().unwrap().push(json!({
            "channel":"tool", "payload":sequence_local_api_event(payload, &self.sequence)
        }));
        if tool_started {
            let mut cancel = self.cancel_on_tool_start.lock().unwrap();
            if cancel.as_ref().is_some_and(|(name, _)| Some(name.as_str()) == tool_name.as_deref()) {
                if let Some((_, sender)) = cancel.take() {
                    let _ = sender.send(true);
                }
            }
        }
    }
    fn emit_model_progress(&self, payload: Value) {
        self.events.lock().unwrap().push(json!({
            "channel":"model", "payload":sequence_local_api_event(payload, &self.sequence)
        }));
    }
    fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
        self.tool_calls.lock().unwrap().push(payload.clone());
        let name = payload.get("tool").and_then(Value::as_str).unwrap_or("");
        let result = match name {
            "read_file" => json!({"ok":true,"result":{
                "content":"before",
                "responseMeta":{
                    "serverDurationMs":12.5,
                    "canonicalServerDurationMs":8.0
                }
            }}),
            "apply_patch" => {
                assert_eq!(payload.pointer("/arguments/operations/0/path").and_then(Value::as_str),Some("fixture.txt"));
                json!({"ok":true,"result":{"status":"applied"}})
            }
            "run_command" => {
                assert!(local_verification_command(&payload["arguments"]));
                json!({"ok":true,"result":{
                    "accepted":true,"status":"succeeded","exitCode":0,"ok":true,
                    "timedOut":false,"stdoutTail":"tests passed\n".repeat(400),
                    "stderrTail":"diagnostic output"
                }})
            }
            _ => json!({"ok":false,"error":"LOCAL_FORGE_TOOL_NOT_ALLOWED"}),
        };
        Some(Ok(result))
    }
}


struct NativeProviderToolFixture {
    root: PathBuf,
    controller_home: PathBuf,
    repo_root: PathBuf,
    source_root: PathBuf,
    script: PathBuf,
    bun: PathBuf,
    repo_id: String,
    checkout_id: String,
}

impl Drop for NativeProviderToolFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn native_provider_tool_fixture() -> NativeProviderToolFixture {
    use std::process::Command;
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH)
        .expect("test clock").as_nanos();
    let root = std::env::temp_dir().join(format!(
        "forge-native-provider-e2e-{}-{nonce}", std::process::id()
    ));
    let controller_home = root.join("controller");
    let repo_root = root.join("repo");
    std::fs::create_dir_all(&repo_root).expect("fixture repository");
    std::fs::create_dir_all(repo_root.join("tests")).expect("fixture tests");
    std::fs::write(repo_root.join("fixture.txt"), "before\n").expect("fixture source");
    std::fs::write(repo_root.join("tests/fixture.test.ts"), [
        "import { expect, test } from 'bun:test';",
        "import { readFileSync } from 'node:fs';",
        "test('the native Agent edit is visible to Forge Process', () => {",
        "  expect(readFileSync(new URL('../fixture.txt', import.meta.url), 'utf8')).toContain('after');",
        "});",
        "",
    ].join("\n")).expect("fixture test");
    for args in [
        vec!["init", "-q", "-b", "main"],
        vec!["config", "user.name", "Forge Native E2E"],
        vec!["config", "user.email", "forge-native-e2e@example.com"],
        vec!["add", "."],
        vec!["commit", "-q", "-m", "native provider fixture"],
    ] {
        let output = Command::new("git").args(&args).current_dir(&repo_root).output()
            .expect("git fixture command");
        assert!(output.status.success(), "git fixture failed: {}",
            String::from_utf8_lossy(&output.stderr));
    }

    let source_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..").canonicalize().expect("source root");
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let script = manifest_dir.join("resources/forge-local-tool.mjs");
    let bun = dirs::home_dir().map(|home| home.join(".bun/bin/bun"))
        .filter(|candidate| candidate.is_file()).unwrap_or_else(|| PathBuf::from("bun"));
    let setup = r#"
        const { join } = await import('node:path');
        const { pathToFileURL } = await import('node:url');
        const root = process.cwd();
        const load = (path) => import(pathToFileURL(join(root, path)).href);
        const controllerHome = process.env.FORGE_TEST_CONTROLLER_HOME;
        const repoRoot = process.env.FORGE_TEST_REPOSITORY_ROOT;
        const { ensureControllerHome } = await load('src/effects/controller-home.ts');
        const { registerRepository } = await load('src/runtime/repositories/registry.ts');
        const { ensureForgeInstanceIdentity } = await load('packages/kernel/identity/api/index.ts');
        const {
          writeWorkspaceIdentity, writeProjectIdentity, writeProjectPlacement,
        } = await load('src/runtime/control-plane/workspace/workspace-store.ts');
        ensureControllerHome(controllerHome);
        const repository = registerRepository({
          path: repoRoot, controllerHome, displayName: 'Native Provider E2E',
        });
        const instance = ensureForgeInstanceIdentity({
          controllerHome, preferredInstanceId: 'forge-native-provider-e2e',
          now: () => new Date().toISOString(), label: 'Native Provider E2E',
        });
        writeWorkspaceIdentity({ controllerHome, value: {
          workspaceId: 'workspace-native-provider-e2e', title: 'Native Provider E2E',
        }});
        writeProjectIdentity({ controllerHome, value: {
          projectId: 'project-native-provider-e2e',
          workspaceId: 'workspace-native-provider-e2e',
          displayName: 'Native Provider E2E',
        }});
        writeProjectPlacement({ controllerHome, value: {
          projectId: 'project-native-provider-e2e',
          forgeInstanceId: instance.instanceId,
          repositoryId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
        }});
        process.stdout.write(JSON.stringify({
          repoId: repository.repoId, checkoutId: repository.activeCheckoutId,
        }));
    "#;
    let output = Command::new(&bun).arg("-e").arg(setup).current_dir(&source_root)
        .env("FORGE_TEST_CONTROLLER_HOME", &controller_home)
        .env("FORGE_TEST_REPOSITORY_ROOT", &repo_root)
        .output().expect("Bun repository fixture setup");
    assert!(output.status.success(), "Bun fixture setup failed: {}",
        String::from_utf8_lossy(&output.stderr));
    let registry: Value = serde_json::from_slice(&output.stdout)
        .expect("registered fixture identity");
    NativeProviderToolFixture {
        root, controller_home, repo_root, source_root, script, bun,
        repo_id: registry["repoId"].as_str().expect("repo id").to_string(),
        checkout_id: registry["checkoutId"].as_str().expect("checkout id").to_string(),
    }
}

struct NativeProviderToolHost {
    sequence: std::sync::atomic::AtomicU64,
    events: std::sync::Mutex<Vec<Value>>,
    tool_calls: std::sync::Mutex<Vec<Value>>,
    controller_home: PathBuf,
    source_root: PathBuf,
    script: PathBuf,
    bun: PathBuf,
}

impl NativeProviderToolHost {
    fn new(fixture: &NativeProviderToolFixture) -> Self {
        Self {
            sequence: std::sync::atomic::AtomicU64::new(0),
            events: std::sync::Mutex::new(Vec::new()),
            tool_calls: std::sync::Mutex::new(Vec::new()),
            controller_home: fixture.controller_home.clone(),
            source_root: fixture.source_root.clone(),
            script: fixture.script.clone(),
            bun: fixture.bun.clone(),
        }
    }
}

impl LocalApiHost for NativeProviderToolHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        Ok(self.script.clone())
    }
    fn emit_tool_progress(&self, payload: Value) {
        self.events.lock().unwrap().push(json!({
            "channel":"tool", "payload":sequence_local_api_event(payload, &self.sequence)
        }));
    }
    fn emit_model_progress(&self, payload: Value) {
        self.events.lock().unwrap().push(json!({
            "channel":"model", "payload":sequence_local_api_event(payload, &self.sequence)
        }));
    }
    fn execute_test_tool(&self, payload: &Value) -> Option<Result<Value, String>> {
        use std::io::Write;
        use std::process::Stdio;
        use std::process::Command;
        self.tool_calls.lock().unwrap().push(payload.clone());
        let mut request = payload.clone();
        request["controllerHome"] = Value::String(self.controller_home.to_string_lossy().to_string());
        request["sourceRoot"] = Value::String(self.source_root.to_string_lossy().to_string());
        let mut child = match Command::new(&self.bun).arg(&self.script)
            .current_dir(&self.source_root)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn() {
                Ok(child) => child,
                Err(error) => return Some(Err(format!("native tool runner spawn: {error}"))),
            };
        let input = request.to_string();
        if let Some(mut stdin) = child.stdin.take() {
            if let Err(error) = stdin.write_all(input.as_bytes()) {
                return Some(Err(format!("native tool runner input: {error}")));
            }
        }
        let output = match child.wait_with_output() {
            Ok(output) => output,
            Err(error) => return Some(Err(format!("native tool runner wait: {error}"))),
        };
        if !output.status.success() {
            return Some(Err(format!("native tool runner failed: {}",
                String::from_utf8_lossy(&output.stderr))));
        }
        Some(serde_json::from_slice(&output.stdout)
            .map_err(|error| format!("native tool runner result: {error}")))
    }
}
fn spawn_scripted_agent_provider(
    protocol: &'static str, bun_executable: &str, stop_reason: Option<&'static str>,
) -> (String, std::thread::JoinHandle<Vec<Value>>) {
    use std::{io::{Read, Write}, net::TcpListener, thread, time::Duration};
    let listener = TcpListener::bind("127.0.0.1:0").expect("mock provider socket");
    let port = listener.local_addr().unwrap().port();
    let bun_executable = bun_executable.to_string();
    let server = thread::spawn(move || {
        let mut requests = Vec::new();
        for round in 0..4 {
            let (mut socket, _) = listener.accept().expect("provider request");
            socket.set_read_timeout(Some(Duration::from_secs(8))).unwrap();
            let mut request = Vec::new();
            let mut temp = [0u8; 4096];
            let header_end = loop {
                let n = socket.read(&mut temp).expect("provider headers");
                assert!(n > 0 && request.len() < 128 * 1024);
                request.extend_from_slice(&temp[..n]);
                if let Some(end) = request.windows(4).position(|item| item == b"\r\n\r\n") {
                    break end + 4;
                }
            };
            let headers = String::from_utf8_lossy(&request[..header_end]).to_string();
            let expected_path = match protocol { "anthropic" => "/v1/messages", "responses" => "/v1/responses", _ => "/v1/chat/completions" };
            assert!(headers.starts_with(&format!("POST {expected_path} HTTP/1.1")));
            let length = headers.lines().find_map(|line| {
                line.to_ascii_lowercase().strip_prefix("content-length:")
                    .and_then(|value| value.trim().parse::<usize>().ok())
            }).expect("provider request Content-Length");
            while request.len() - header_end < length {
                let n = socket.read(&mut temp).expect("provider request body");
                assert!(n > 0);
                request.extend_from_slice(&temp[..n]);
            }
            let body: Value = serde_json::from_slice(&request[header_end..header_end + length]).unwrap();
            assert_eq!(body["stream"], true);
            assert_eq!(body["model"], "test-model");
            if protocol == "responses" {
                assert_eq!(body["input"][0]["role"], "user");
                assert!(body["tools"].as_array().is_some_and(|tools| tools.len() >= 3));
            }
            if protocol == "anthropic" {
                assert!(headers.to_ascii_lowercase().contains("anthropic-version: 2023-06-01"));
            }
            requests.push(body);

            let mut frames = Vec::new();
            if protocol == "responses" {
                let mut response = if round < 3 {
                    let (id, name, arguments) = match round {
                        0 => ("call-read", "read_file", json!({"path":"fixture.txt","start_line":1,"end_line":3})),
                        1 => ("call-patch", "apply_patch", json!({
                            "purpose":"fixture edit",
                            "operations":[{"type":"replace","path":"fixture.txt","replacements":[{"old_text":"before","new_text":"after"}]}],
                            "allowed_paths":["fixture.txt"]
                        })),
                        _ => ("call-test", "run_command", json!({
                            "command":[bun_executable.as_str(),"test","tests/fixture.test.ts"],"timeout_ms":1000
                        })),
                    };
                    json!({"output":[
                        {"type":"reasoning","id":format!("reasoning-{round}"),"summary":[],"encrypted_content":"opaque-fixture-context"},
                        {"type":"function_call","id":format!("function-{round}"),"status":"completed","call_id":id,"name":name,"arguments":arguments.to_string()}
                    ]})
                } else {
                    json!({"output":[{"type":"message","content":[{"type":"output_text","text":"Read, edited and verified."}]}]})
                };
                response["usage"] = json!({
                    "input_tokens":10 + round as u64,
                    "output_tokens":2 + round as u64
                });
                if round == 3 {
                    frames.push(json!({"type":"response.output_text.delta","delta":"Read, edited and verified."}).to_string());
                }
                frames.push(json!({"type":"response.completed","response":response}).to_string());
            } else if round < 3 {
                let (id, name, arguments) = match round {
                    0 => ("call-read", "read_file", json!({"path":"fixture.txt","start_line":1,"end_line":3})),
                    1 => ("call-patch", "apply_patch", json!({
                        "purpose":"fixture edit",
                        "operations":[{"type":"replace","path":"fixture.txt","replacements":[{"old_text":"before","new_text":"after"}]}],
                        "allowed_paths":["fixture.txt"]
                    })),
                    _ => ("call-test", "run_command", json!({
                        "command":[bun_executable.as_str(),"test","tests/fixture.test.ts"],"timeout_ms":1000
                    })),
                };
                if protocol == "anthropic" {
                    frames.push(json!({"type":"message_start","message":{"usage":{"input_tokens":10 + round as u64}}}).to_string());
                    frames.push(json!({"type":"content_block_start","index":0,"content_block":{
                        "type":"thinking","thinking":"","signature":""
                    }}).to_string());
                    for thinking in ["Private ", "provider context."] {
                        frames.push(json!({"type":"content_block_delta","index":0,"delta":{
                            "type":"thinking_delta","thinking":thinking
                        }}).to_string());
                    }
                    frames.push(json!({"type":"content_block_delta","index":0,"delta":{
                        "type":"signature_delta","signature":"fixture-signature"
                    }}).to_string());
                    frames.push(json!({"type":"content_block_start","index":1,"content_block":{
                        "type":"tool_use","id":id,"name":name,"input":{}
                    }}).to_string());
                    frames.push(json!({"type":"content_block_delta","index":1,"delta":{
                        "type":"input_json_delta","partial_json":arguments.to_string()
                    }}).to_string());
                    frames.push(json!({"type":"message_delta","usage":{"output_tokens":2 + round as u64}}).to_string());
                    frames.push(json!({"type":"message_stop"}).to_string());
                } else {
                    frames.push(json!({"choices":[{"delta":{"tool_calls":[{
                        "index":0,"id":id,"type":"function",
                        "function":{"name":name,"arguments":arguments.to_string()}
                    }]}}]}).to_string());
                    frames.push(json!({"choices":[],"usage":{"prompt_tokens":10 + round as u64,"completion_tokens":2 + round as u64}}).to_string());
                    frames.push("[DONE]".into());
                }
            } else if protocol == "anthropic" {
                frames.push(json!({"type":"message_start","message":{"usage":{"input_tokens":10 + round as u64}}}).to_string());
                frames.push(json!({"type":"content_block_start","index":0,"content_block":{
                    "type":"text","text":""
                }}).to_string());
                frames.push(json!({"type":"content_block_delta","index":0,"delta":{
                    "type":"text_delta","text":"Read, edited and verified."
                }}).to_string());
                frames.push(json!({"type":"message_delta","usage":{"output_tokens":2 + round as u64}}).to_string());
                frames.push(json!({"type":"message_stop"}).to_string());
            } else {
                frames.push(json!({"choices":[{"delta":{"content":"Read, edited and verified."}}]}).to_string());
                frames.push(json!({"choices":[],"usage":{"prompt_tokens":10 + round as u64,"completion_tokens":2 + round as u64}}).to_string());
                frames.push("[DONE]".into());
            }
            if matches!(stop_reason, Some("duplicate-tools" | "invalid-tool-name" | "invalid-tool-args")) {
                let args = json!({"command":["bun","test","tests/fixture.test.ts"],"timeout_ms":1000});
                let calls = (0..2).map(|index| {
                    let id = if stop_reason == Some("duplicate-tools") { "duplicate".into() }
                        else { format!("call-{index}") };
                    let name = if index == 1 && stop_reason == Some("invalid-tool-name") {
                        "unavailable_tool"
                    } else { "run_command" };
                    let arguments = if index == 1 && stop_reason == Some("invalid-tool-args") {
                        json!([])
                    } else { args.clone() };
                    (id, name, arguments)
                }).collect::<Vec<_>>();
                frames = match protocol {
                    "responses" => vec![json!({"type":"response.completed","response":{"output":(0..2)
                        .map(|index| json!({"type":"function_call","id":format!("item-{index}"),
                            "call_id":calls[index].0,"name":calls[index].1,"arguments":calls[index].2.to_string()}))
                        .collect::<Vec<_>>()}}).to_string()],
                    "anthropic" => (0..2).map(|index| json!({"type":"content_block_start","index":index,
                        "content_block":{"type":"tool_use","id":calls[index].0,"name":calls[index].1,"input":calls[index].2}}).to_string())
                        .chain(std::iter::once(json!({"type":"message_stop"}).to_string())).collect(),
                    _ => vec![json!({"choices":[{"delta":{"tool_calls":(0..2)
                        .map(|index| json!({"index":index,"id":calls[index].0,"function":{
                            "name":calls[index].1,"arguments":calls[index].2.to_string()}})).collect::<Vec<_>>()}}]}).to_string(), "[DONE]".into()],
                };
            }
            if matches!(stop_reason, Some("missing-wire-args" | "null-wire-args" | "object-wire-args"
                | "missing-call-id" | "null-call-id" | "object-call-id" | "number-call-id")) {
                let args = json!({"command":["bun","test","tests/fixture.test.ts"],"timeout_ms":1000});
                let malformed = match stop_reason {
                    Some("object-wire-args") => json!({}),
                    _ => Value::Null,
                };
                let mut calls = (0..2).map(|index| json!({
                    "type":"function_call", "id":format!("item-{index}"),
                    "call_id":format!("call-{index}"), "name":if index == 0 { "run_command" } else { "git_status" },
                    "arguments":args.to_string(),
                })).collect::<Vec<_>>();
                if stop_reason == Some("missing-wire-args") {
                    calls[1].as_object_mut().unwrap().remove("arguments");
                } else if stop_reason == Some("missing-call-id") {
                    calls[1].as_object_mut().unwrap().remove("call_id");
                } else if matches!(stop_reason, Some("null-call-id" | "object-call-id" | "number-call-id")) {
                    calls[1]["call_id"] = match stop_reason {
                        Some("object-call-id") => json!({}),
                        Some("number-call-id") => json!(42),
                        _ => Value::Null,
                    };
                } else { calls[1]["arguments"] = malformed; }
                frames = vec![json!({"type":"response.completed","response":{"output":calls}}).to_string()];
            }
            if stop_reason == Some("duplicate-block-index") {
                // A second start silently replaces the original tool block.
                frames = vec![
                    json!({"type":"content_block_start","index":0,
                        "content_block":{"type":"tool_use","id":"original-call",
                            "name":"git_status","input":{}}}).to_string(),
                    json!({"type":"content_block_start","index":0,
                        "content_block":{"type":"tool_use","id":"replacement-call",
                            "name":"run_command","input":{"command":["bun","test","tests/fixture.test.ts"],"timeout_ms":1000}}}).to_string(),
                    json!({"type":"message_stop"}).to_string(),
                ];
            }
            if stop_reason == Some("orphan-tool-input") {
                // Arguments arriving before the tool block must never be
                // attached retroactively to a later command at that index.
                frames = vec![
                    json!({"type":"content_block_delta","index":0,
                        "delta":{"type":"input_json_delta","partial_json":json!({
                            "command":["bun","test","tests/fixture.test.ts"],"timeout_ms":1000
                        }).to_string()}}).to_string(),
                    json!({"type":"content_block_start","index":0,
                        "content_block":{"type":"tool_use","id":"late-call",
                            "name":"run_command","input":{}}}).to_string(),
                    json!({"type":"message_stop"}).to_string(),
                ];
            }
            if stop_reason == Some("foreign-done") {
                // A proxy terminates an Anthropic preview using OpenAI's sentinel.
                frames.pop();
                frames.push("[DONE]".into());
            } else if protocol != "responses" && stop_reason != Some("missing-finish") {
                let reason = stop_reason.filter(|reason| !matches!(*reason, "duplicate-tools" | "invalid-tool-name" | "invalid-tool-args" | "duplicate-block-index" | "orphan-tool-input" | "cancel-after-tool" | "cancel-after-edit")).unwrap_or(if round < 3 {
                    if protocol == "anthropic" { "tool_use" } else { "tool_calls" }
                } else if protocol == "anthropic" { "end_turn" } else { "stop" });
                let terminal = if protocol == "anthropic" {
                    json!({"type":"message_delta","delta":{"stop_reason":reason}})
                } else {
                    json!({"choices":[{"delta":{},"finish_reason":reason}]})
                };
                frames.insert(frames.len() - 1, terminal.to_string());
            }
            let payload = frames.into_iter().map(|frame| format!("data: {frame}\r\n\r\n")).collect::<String>();
            socket.write_all(format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload.len()
            ).as_bytes()).unwrap();
            socket.write_all(payload.as_bytes()).unwrap();
            if stop_reason.is_some() && (stop_reason != Some("cancel-after-edit") || round == 1) {
                break;
            }
        }
        requests
    });
    (format!("http://127.0.0.1:{port}/v1"), server)
}


mod provider_loop_tests;
mod streaming_tests;
mod process_tests;
