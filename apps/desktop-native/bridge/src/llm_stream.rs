use super::*;

// Provider-specific tool-call envelope parsing. Execution remains a single
// canonical Forge path independent of the remote model protocol.
pub(crate) fn responses_assistant_message(output: &Value) -> Result<Value, String> {
    let items = output.get("output").and_then(Value::as_array)
        .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")?;
    let mut texts = Vec::new();
    let mut calls = Vec::new();
    for item in items {
        match item.get("type").and_then(Value::as_str) {
            Some("message") => {
                if let Some(blocks) = item.get("content").and_then(Value::as_array) {
                    for block in blocks {
                        if block.get("type").and_then(Value::as_str) == Some("output_text") {
                            if let Some(text) = block.get("text").and_then(Value::as_str)
                                .filter(|value| !value.trim().is_empty()) {
                                texts.push(text.to_string());
                            }
                        }
                    }
                }
            }
            Some("function_call") => {
                let call_id = item.get("call_id").and_then(Value::as_str)
                    .unwrap_or("");
                let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                let arguments = item.get("arguments").and_then(Value::as_str)
                    .ok_or("FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID")?;
                if arguments.len() > 64 * 1024 {
                    return Err("FORGE_DESKTOP_API_TOOL_ARGUMENTS_TOO_LARGE".into());
                }
                calls.push(json!({
                    "id":call_id,
                    "type":"function",
                    "function":{"name":name,"arguments":arguments}
                }));
            }
            _ => {}
        }
    }
    if texts.is_empty() && calls.is_empty() {
        return Err("FORGE_DESKTOP_API_RESPONSE_MISSING".into());
    }
    let mut message = json!({
        "role":"assistant",
        "content":if texts.is_empty(){Value::Null}else{Value::String(texts.join("\n"))}
    });
    if !calls.is_empty() { message["tool_calls"] = Value::Array(calls); }
    // Keep provider context and item identity intact across tool rounds. The
    // normalized fields above serve dispatch/presentation, not reconstruction.
    message["responses_output"] = Value::Array(items.clone());
    Ok(message)
}

pub(crate) fn responses_input(history: &[Value]) -> Result<Vec<Value>, String> {
    let mut input = Vec::new();
    for item in history {
        match item.get("role").and_then(Value::as_str) {
            Some(role @ ("user" | "assistant")) => {
                if role == "assistant" {
                    if let Some(output) = item.get("responses_output").and_then(Value::as_array) {
                        input.extend(output.iter().cloned());
                        continue;
                    }
                }
                if let Some(content) = item.get("content").and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty()) {
                    input.push(json!({"role":role,"content":content}));
                }
                if role == "assistant" {
                    if let Some(calls) = item.get("tool_calls").and_then(Value::as_array) {
                        for call in calls {
                            input.push(json!({
                                "type":"function_call",
                                "call_id":call.get("id").and_then(Value::as_str).unwrap_or(""),
                                "name":call.pointer("/function/name").and_then(Value::as_str).unwrap_or(""),
                                "arguments":call.pointer("/function/arguments").and_then(Value::as_str).unwrap_or("{}"),
                            }));
                        }
                    }
                }
            }
            Some("tool") => input.push(json!({
                "type":"function_call_output",
                "call_id":item.get("tool_call_id").and_then(Value::as_str).unwrap_or(""),
                "output":item.get("content").and_then(Value::as_str).unwrap_or(""),
            })),
            _ => return Err("FORGE_DESKTOP_API_MESSAGES_INVALID".into()),
        }
    }
    Ok(input)
}

pub(crate) fn provider_tool_calls(protocol: &str, output: &Value) -> Result<Vec<(String, String, Value)>, String> {
    let mut requests = Vec::new();
    if protocol == "anthropic" {
        let blocks = output.get("content").and_then(Value::as_array)
            .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")?;
        for block in blocks {
            if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                requests.push((
                    block.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                    block.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    block.get("input").cloned().unwrap_or(Value::Null)
                ));
            }
        }
    } else {
        let message = if protocol == "responses" {
            responses_assistant_message(output)?
        } else {
            output.pointer("/choices/0/message").cloned()
                .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")?
        };
        if let Some(calls) = message.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let arguments = call.pointer("/function/arguments").and_then(Value::as_str)
                    .ok_or("FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID")?;
                if arguments.len() > 64 * 1024 { return Err("FORGE_DESKTOP_API_TOOL_ARGUMENTS_TOO_LARGE".into()); }
                requests.push((
                    call.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                    call.pointer("/function/name").and_then(Value::as_str).unwrap_or("").to_string(),
                    serde_json::from_str(arguments)
                        .map_err(|_| "FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID")?,
                ));
            }
        }
    }
    // Validate the whole round before dispatch: each provider call must have
    // one unambiguous receipt identity, including across distinct output items.
    let mut ids = std::collections::HashSet::new();
    for (id, _, _) in &requests {
        if id.trim().is_empty() || !ids.insert(id.as_str()) {
            return Err("FORGE_DESKTOP_API_TOOL_CALL_ID_INVALID".into());
        }
    }
    Ok(requests)
}

// One transient cancel + steer control handle per active native API conversation.
// Execution control only: Forge remains the sole Process / repository owner.
pub(crate) type LocalApiSteerQueue = std::sync::Arc<Mutex<std::collections::VecDeque<String>>>;

pub(crate) const LOCAL_API_MAX_PENDING_STEERS: usize = 16;

pub(crate) fn new_local_api_steer_queue() -> LocalApiSteerQueue {
    std::sync::Arc::new(Mutex::new(std::collections::VecDeque::new()))
}

pub(crate) fn enqueue_steer_message(queue: &LocalApiSteerQueue, content: &str) -> Result<usize, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() || trimmed.len() > 20_000 {
        return Err("FORGE_DESKTOP_API_STEER_INVALID".into());
    }
    let mut guard = queue.lock().map_err(|_| "FORGE_DESKTOP_API_TURN_REGISTRY_FAILED")?;
    if guard.len() >= LOCAL_API_MAX_PENDING_STEERS {
        return Err("FORGE_DESKTOP_API_STEER_QUEUE_FULL".into());
    }
    guard.push_back(trimmed.to_string());
    Ok(guard.len())
}

pub(crate) fn drain_steer_messages(queue: &LocalApiSteerQueue) -> Vec<String> {
    let Ok(mut guard) = queue.lock() else { return Vec::new(); };
    guard.drain(..).collect()
}

pub(crate) struct ActiveLocalApiTurn {
    pub(crate) cancel_sender: tokio::sync::watch::Sender<bool>,
    pub(crate) steer_queue: LocalApiSteerQueue,
}

#[derive(Default)]
pub(crate) struct LocalApiTurnRegistry(pub(crate) Mutex<HashMap<String, ActiveLocalApiTurn>>);

pub(crate) struct LocalApiTurnRegistration {
    pub(crate) app: tauri::AppHandle,
    pub(crate) conversation_id: String,
}
impl Drop for LocalApiTurnRegistration {
    fn drop(&mut self) {
        if let Ok(mut turns) = self.app.state::<LocalApiTurnRegistry>().0.lock() {
            turns.remove(&self.conversation_id);
        }
    }
}

#[tauri::command]
pub(crate) async fn cancel_local_api_conversation(
    app: tauri::AppHandle, conversation_id: String,
) -> Result<Value, String> {
    let registry = app.state::<LocalApiTurnRegistry>();
    let turns = registry.0.lock().map_err(|_| "FORGE_DESKTOP_API_TURN_REGISTRY_FAILED")?;
    let active = turns.get(&conversation_id)
        .ok_or("FORGE_DESKTOP_API_TURN_NOT_ACTIVE")?;
    active.cancel_sender.send(true).map_err(|_| "FORGE_DESKTOP_API_TURN_NOT_ACTIVE")?;
    Ok(json!({"requested":true,"conversationId":conversation_id}))
}

#[tauri::command]
pub(crate) async fn steer_local_api_conversation(
    app: tauri::AppHandle, conversation_id: String, content: String,
) -> Result<Value, String> {
    let queue = {
        let registry = app.state::<LocalApiTurnRegistry>();
        let turns = registry.0.lock().map_err(|_| "FORGE_DESKTOP_API_TURN_REGISTRY_FAILED")?;
        turns.get(&conversation_id)
            .map(|active| std::sync::Arc::clone(&active.steer_queue))
            .ok_or("FORGE_DESKTOP_API_TURN_NOT_ACTIVE")?
    };
    let queued = enqueue_steer_message(&queue, &content)?;
    let _ = app.emit("forge-agent-model-progress", json!({
        "conversationId": conversation_id,
        "kind": "steer_queued",
        "queuedCount": queued,
    }));
    Ok(json!({"queued":true,"queuedCount":queued,"conversationId":conversation_id}))
}

pub(crate) fn build_local_api_request(
    client: &reqwest::Client,
    endpoint: &str,
    protocol: &str,
    key: Option<&str>,
    body: &Value,
) -> Result<reqwest::RequestBuilder, String> {
    let route = match protocol {
        "anthropic" => "messages",
        "openai" => "chat/completions",
        "responses" => "responses",
        _ => return Err("FORGE_DESKTOP_API_PROTOCOL_INVALID".into()),
    };
    let request_url = format!("{}/{}", endpoint.trim_end_matches('/'), route);
    let mut request = client.post(request_url).json(body);
    if protocol == "anthropic" {
        request = request.header("anthropic-version", "2023-06-01");
    }
    if let Some(key) = key.filter(|key| !key.trim().is_empty()) {
        request = if protocol == "anthropic" {
            request.header("x-api-key", key)
        } else {
            request.bearer_auth(key)
        };
    }
    Ok(request)
}


// One stream reducer per model round. It reconstructs the provider's canonical
// assistant/tool message; UI deltas are previews and never become tool authority.
#[derive(Default)]
pub(crate) struct StreamToolCall {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) arguments: String,
}
// Provider-reported usage only. Missing or partial streaming usage is never
// synthesized from message length or presented as the complete turn cost.
#[derive(Default)]
pub(crate) struct LocalTokenTotals {
    pub(crate) input: u64,
    pub(crate) output: u64,
    pub(crate) reported_rounds: u32,
    pub(crate) rounds: u32,
}
impl LocalTokenTotals {
    pub(crate) fn observe(&mut self, response: &Value, protocol: &str) {
        self.rounds += 1;
        let usage = &response["usage"];
        let input = if protocol == "openai" {
            usage.get("prompt_tokens").and_then(Value::as_u64)
        } else { usage.get("input_tokens").and_then(Value::as_u64) };
        let output = if protocol == "openai" {
            usage.get("completion_tokens").and_then(Value::as_u64)
        } else { usage.get("output_tokens").and_then(Value::as_u64) };
        if let (Some(input), Some(output)) = (input, output) {
            self.input = self.input.saturating_add(input);
            self.output = self.output.saturating_add(output);
            self.reported_rounds += 1;
        }
    }
    pub(crate) fn summary(&self) -> Value {
        if self.reported_rounds == 0 { return Value::Null; }
        json!({
            "inputTokens":self.input,
            "outputTokens":self.output,
            "totalTokens":self.input.saturating_add(self.output),
            "reportedRounds":self.reported_rounds,
            "totalRounds":self.rounds,
        })
    }
}
#[derive(Default)]
pub(crate) struct LocalProviderTimingTotals {
    pub(crate) total_rounds: u32,
    pub(crate) total_duration_ms: f64,
    pub(crate) first_token_reported_rounds: u32,
    pub(crate) final_round_time_to_first_token_ms: Option<f64>,
    pub(crate) final_round_duration_ms: Option<f64>,
    pub(crate) slowest_time_to_first_token_ms: Option<f64>,
}
impl LocalProviderTimingTotals {
    pub(crate) fn observe(&mut self, response: &Value) {
        let timing = &response["_forgeProviderTiming"];
        let duration = timing.get("roundDurationMs").and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0);
        let first_token = timing.get("timeToFirstTokenMs").and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0);
        if duration.is_none() && first_token.is_none() { return; }
        self.total_rounds = self.total_rounds.saturating_add(1);
        if let Some(duration) = duration {
            self.total_duration_ms += duration;
            self.final_round_duration_ms = Some(duration);
        }
        self.final_round_time_to_first_token_ms = first_token;
        if let Some(first_token) = first_token {
            self.first_token_reported_rounds = self.first_token_reported_rounds.saturating_add(1);
            self.slowest_time_to_first_token_ms = Some(
                self.slowest_time_to_first_token_ms.map_or(first_token, |current| current.max(first_token))
            );
        }
    }
    pub(crate) fn summary(&self) -> Value {
        if self.total_rounds == 0 { return Value::Null; }
        json!({
            "totalRounds":self.total_rounds,
            "totalDurationMs":self.total_duration_ms,
            "firstTokenReportedRounds":self.first_token_reported_rounds,
            "finalRoundTimeToFirstTokenMs":self.final_round_time_to_first_token_ms,
            "finalRoundDurationMs":self.final_round_duration_ms,
            "slowestTimeToFirstTokenMs":self.slowest_time_to_first_token_ms,
        })
    }
}
pub(crate) fn with_local_turn_receipts(
    mut reply: Value,
    tokens: &LocalTokenTotals,
    timings: &LocalProviderTimingTotals,
) -> Value {
    reply["usage"] = tokens.summary();
    reply["providerTiming"] = timings.summary();
    reply
}
#[derive(Default)]
pub(crate) struct StreamedModelRound {
    pub(crate) text: String,
    pub(crate) tool_calls: std::collections::BTreeMap<usize, StreamToolCall>,
    pub(crate) anthropic_blocks: std::collections::BTreeMap<usize, Value>,
    pub(crate) anthropic_json: std::collections::BTreeMap<usize, String>,
    pub(crate) completed_response: Option<Value>,
    pub(crate) openai_finish_reason: Option<String>,
    pub(crate) anthropic_stop_reason: Option<String>,
    pub(crate) usage: Option<Value>,
    pub(crate) started_at: Option<tokio::time::Instant>,
    pub(crate) first_token_ms: Option<f64>,
    pub(crate) first_content_kind: Option<String>,
    pub(crate) finished: bool,
}

impl StreamedModelRound {
    pub(crate) fn emit_delta<H: LocalApiHost + Sync>(
        &mut self, host: &H, conversation_id: &str, kind: &str, delta: &str,
    ) {
        if !delta.is_empty() {
            if self.first_token_ms.is_none() {
                if let Some(started_at) = self.started_at {
                    self.first_token_ms = Some(started_at.elapsed().as_secs_f64() * 1_000.0);
                    self.first_content_kind = Some(
                        if kind == "reasoning_summary_delta" { "reasoning_summary" } else { "text" }.to_string()
                    );
                }
            }
            host.emit_model_progress(json!({
                "conversationId":conversation_id, "kind":kind, "delta":delta
            }));
        }
    }

    pub(crate) fn consume<H: LocalApiHost + Sync>(
        &mut self, protocol: &str, data: &str, host: &H, conversation_id: &str,
    ) -> Result<(), String> {
        // A terminal receipt freezes this round, independent of HTTP chunking.
        if self.finished { return Ok(()); }
        if data == "[DONE]" {
            // This sentinel belongs to Chat Completions only. In particular,
            // it cannot promote an unfinished Anthropic tool preview to authority.
            if protocol != "openai" {
                return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
            }
            if !matches!(self.openai_finish_reason.as_deref(), Some("stop" | "tool_calls")) {
                return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
            }
            self.finished = true;
            return Ok(());
        }
        let value: Value = serde_json::from_str(data)
            .map_err(|_| "FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
        if value.get("error").is_some() || value.get("type").and_then(Value::as_str) == Some("error") {
            return Err("FORGE_DESKTOP_API_STREAM_PROVIDER_ERROR".into());
        }
        if protocol == "openai" {
            if value.get("usage").is_some_and(Value::is_object) {
                self.usage = value.get("usage").cloned();
            }
        } else if protocol == "anthropic" {
            match value.get("type").and_then(Value::as_str) {
                Some("message_start") => self.usage = value.pointer("/message/usage").cloned(),
                Some("message_delta") => {
                    if let Some(output) = value.pointer("/usage/output_tokens").and_then(Value::as_u64) {
                        self.usage.get_or_insert_with(|| json!({}))["output_tokens"] = json!(output);
                    }
                }
                _ => {}
            }
        }
        match protocol {
            "openai" => {
                // A transport terminator cannot turn truncated/filtered output
                // into an authoritative answer or executable tool request.
                if let Some(reason) = value.pointer("/choices/0/finish_reason").and_then(Value::as_str) {
                    if !matches!(reason, "stop" | "tool_calls") {
                        return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
                    }
                    self.openai_finish_reason = Some(reason.to_string());
                }
                let delta = &value["choices"][0]["delta"];
                if let Some(text) = delta.get("content").and_then(Value::as_str) {
                    self.text.push_str(text);
                    self.emit_delta(host, conversation_id, "text_delta", text);
                }
                // Chat Completions reasoning_content is a private reasoning channel,
                // not a provider-declared summary; never forward it to the UI.
                if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                    for call in calls {
                        let index = call.get("index").and_then(Value::as_u64)
                            .ok_or("FORGE_DESKTOP_API_STREAM_TOOL_INVALID")? as usize;
                        if index >= 32 { return Err("FORGE_DESKTOP_API_STREAM_TOOL_INVALID".into()); }
                        let entry = self.tool_calls.entry(index).or_default();
                        if let Some(id) = call.get("id").and_then(Value::as_str) {
                            entry.id.push_str(id);
                        }
                        if let Some(name) = call.pointer("/function/name").and_then(Value::as_str) {
                            entry.name.push_str(name);
                        }
                        if let Some(args) = call.pointer("/function/arguments").and_then(Value::as_str) {
                            entry.arguments.push_str(args);
                            if entry.arguments.len() > 64 * 1024 {
                                return Err("FORGE_DESKTOP_API_TOOL_ARGUMENTS_TOO_LARGE".into());
                            }
                        }
                    }
                }
            }
            "responses" => match value.get("type").and_then(Value::as_str) {
                Some("response.output_text.delta") => {
                    if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                        self.emit_delta(host, conversation_id, "text_delta", delta);
                    }
                }
                Some("response.reasoning_summary_text.delta") => {
                    if let Some(delta) = value.get("delta").and_then(Value::as_str) {
                        self.emit_delta(host, conversation_id, "reasoning_summary_delta", delta);
                    }
                }
                Some("response.completed") => {
                    self.completed_response = value.get("response").cloned();
                    self.finished = true;
                }
                Some("response.failed" | "response.incomplete") =>
                    return Err("FORGE_DESKTOP_API_STREAM_PROVIDER_ERROR".into()),
                _ => {}
            },
            "anthropic" => match value.get("type").and_then(Value::as_str) {
                Some("content_block_start") => {
                    let index = value.get("index").and_then(Value::as_u64)
                        .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")? as usize;
                    if index >= 128 { return Err("FORGE_DESKTOP_API_STREAM_EVENT_INVALID".into()); }
                    // An index identifies one content block for the entire round.
                    // Reuse must not replace a call's identity or accumulated input.
                    if self.anthropic_blocks.contains_key(&index) {
                        return Err("FORGE_DESKTOP_API_STREAM_EVENT_INVALID".into());
                    }
                    if let Some(block) = value.get("content_block") {
                        self.anthropic_blocks.insert(index, block.clone());
                    }
                }
                Some("content_block_delta") => {
                    let index = value.get("index").and_then(Value::as_u64)
                        .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")? as usize;
                    let delta = &value["delta"];
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                let block = self.anthropic_blocks.entry(index)
                                    .or_insert_with(|| json!({"type":"text","text":""}));
                                let content = block.get("text").and_then(Value::as_str).unwrap_or("");
                                block["text"] = Value::String(format!("{content}{text}"));
                                self.emit_delta(host, conversation_id, "text_delta", text);
                            }
                        }
                        // Keep signed provider context intact for tool continuation,
                        // without forwarding this private channel as UI progress.
                        Some("thinking_delta") => {
                            if let Some(thinking) = delta.get("thinking").and_then(Value::as_str) {
                                let block = self.anthropic_blocks.get_mut(&index)
                                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("thinking"))
                                    .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
                                let previous = block.get("thinking").and_then(Value::as_str).unwrap_or("");
                                block["thinking"] = Value::String(format!("{previous}{thinking}"));
                            }
                        }
                        Some("signature_delta") => {
                            if let Some(signature) = delta.get("signature").and_then(Value::as_str) {
                                let block = self.anthropic_blocks.get_mut(&index)
                                    .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
                                let previous = block.get("signature").and_then(Value::as_str).unwrap_or("");
                                block["signature"] = Value::String(format!("{previous}{signature}"));
                            }
                        }
                        Some("input_json_delta") => {
                            // Input belongs to an already identified tool block,
                            // never to a future block or another content type.
                            self.anthropic_blocks.get(&index)
                                .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
                                .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
                            if let Some(partial) = delta.get("partial_json").and_then(Value::as_str) {
                                let json = self.anthropic_json.entry(index).or_default();
                                json.push_str(partial);
                                if json.len() > 64 * 1024 {
                                    return Err("FORGE_DESKTOP_API_TOOL_ARGUMENTS_TOO_LARGE".into());
                                }
                            }
                        }
                        _ => {}
                    }
                }
                Some("message_delta") => {
                    if let Some(reason) = value.pointer("/delta/stop_reason").and_then(Value::as_str) {
                        if !matches!(reason, "end_turn" | "stop_sequence" | "tool_use") {
                            return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
                        }
                        self.anthropic_stop_reason = Some(reason.to_string());
                    }
                }
                Some("message_stop") => {
                    if self.anthropic_stop_reason.is_none() {
                        return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into());
                    }
                    self.finished = true;
                }
                _ => {}
            },
            _ => return Err("FORGE_DESKTOP_API_PROTOCOL_INVALID".into()),
        }
        if self.text.len() > 1_000_000 {
            return Err("FORGE_DESKTOP_API_RESPONSE_TOO_LARGE".into());
        }
        Ok(())
    }

    pub(crate) fn finish(mut self, protocol: &str) -> Result<Value, String> {
        if !self.finished { return Err("FORGE_DESKTOP_API_STREAM_INCOMPLETE".into()); }
        let round_duration_ms = self.started_at
            .map(|started_at| started_at.elapsed().as_secs_f64() * 1_000.0);
        let timing = json!({
            "timeToFirstTokenMs":self.first_token_ms,
            "roundDurationMs":round_duration_ms,
            "firstContentKind":self.first_content_kind,
        });
        let mut result = match protocol {
            "responses" => self.completed_response.ok_or("FORGE_DESKTOP_API_STREAM_INCOMPLETE")?,
            "anthropic" => {
                for (index, input) in &self.anthropic_json {
                    let value: Value = serde_json::from_str(input)
                        .map_err(|_| "FORGE_DESKTOP_API_TOOL_ARGUMENTS_INVALID")?;
                    let block = self.anthropic_blocks.get_mut(index)
                        .ok_or("FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
                    block["input"] = value;
                }
                let mut result = json!({"content":self.anthropic_blocks.into_values().collect::<Vec<_>>()});
                if let Some(usage) = self.usage { result["usage"] = usage; }
                result
            }
            "openai" => {
                let calls = self.tool_calls.into_values().map(|call| json!({
                    "id":call.id, "type":"function",
                    "function":{"name":call.name,"arguments":call.arguments}
                })).collect::<Vec<_>>();
                let mut result = json!({"choices":[{"message":{
                    "role":"assistant",
                    "content":if self.text.is_empty(){Value::Null}else{Value::String(self.text)},
                    "tool_calls":calls
                }}]});
                if let Some(usage) = self.usage { result["usage"] = usage; }
                result
            }
            _ => return Err("FORGE_DESKTOP_API_PROTOCOL_INVALID".into()),
        };
        result["_forgeProviderTiming"] = timing;
        Ok(result)
    }
}

pub(crate) async fn request_local_api_round_stream<H: LocalApiHost + Sync>(
    host: &H, conversation_id: &str,
    client: &reqwest::Client, endpoint: &str, protocol: &str,
    key: Option<&str>, body: &Value,
) -> Result<Value, String> {
    let round_started_at = tokio::time::Instant::now();
    let mut response = build_local_api_request(client, endpoint, protocol, key, body)?
        .header("Accept", "text/event-stream")
        .send().await.map_err(|_| "FORGE_DESKTOP_API_REQUEST_FAILED")?;
    if !response.status().is_success() {
        return Err(format!("FORGE_DESKTOP_API_HTTP_{}", response.status().as_u16()));
    }
    let content_type = response.headers().get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok()).unwrap_or("");
    if !content_type.contains("text/event-stream") {
        return Err("FORGE_DESKTOP_API_STREAM_UNSUPPORTED".into());
    }
    let mut stream = StreamedModelRound {
        started_at: Some(round_started_at),
        ..Default::default()
    };
    let mut buffer = Vec::new();
    let mut data = Vec::new();
    let mut total_bytes = 0usize;
    while let Some(chunk) = response.chunk().await
        .map_err(|_| "FORGE_DESKTOP_API_STREAM_INTERRUPTED")? {
        total_bytes += chunk.len();
        if total_bytes > 8 * 1024 * 1024 {
            return Err("FORGE_DESKTOP_API_RESPONSE_TOO_LARGE".into());
        }
        buffer.extend_from_slice(&chunk);
        while let Some(end) = buffer.iter().position(|byte| *byte == b'\n') {
            let line = buffer.drain(..=end).collect::<Vec<_>>();
            let line = String::from_utf8(line)
                .map_err(|_| "FORGE_DESKTOP_API_STREAM_EVENT_INVALID")?;
            let line = line.trim_end_matches(['\n','\r']);
            if line.is_empty() {
                if !data.is_empty() {
                    stream.consume(protocol, &data.join("\n"), host, conversation_id)?;
                    if stream.finished { return stream.finish(protocol); }
                    data.clear();
                }
            } else if let Some(value) = line.strip_prefix("data:") {
                data.push(value.trim_start().to_string());
            }
        }
        if buffer.len() > 256 * 1024 {
            return Err("FORGE_DESKTOP_API_STREAM_EVENT_TOO_LARGE".into());
        }
    }
    if !data.is_empty() {
        stream.consume(protocol, &data.join("\n"), host, conversation_id)?;
    }
    stream.finish(protocol)
}

pub(crate) async fn request_local_api_round_stream_cancellable<H: LocalApiHost + Sync>(
    host: &H, conversation_id: &str,
    client: &reqwest::Client, endpoint: &str, protocol: &str,
    key: Option<&str>, body: &Value,
    cancellation: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    if *cancellation.borrow() { return Err("FORGE_DESKTOP_API_TURN_CANCELLED".into()); }
    tokio::select! {
        biased;
        changed = cancellation.changed() => {
            if changed.is_ok() && *cancellation.borrow() {
                Err("FORGE_DESKTOP_API_TURN_CANCELLED".into())
            } else {
                Err("FORGE_DESKTOP_API_CANCEL_CHANNEL_CLOSED".into())
            }
        }
        value = request_local_api_round_stream(
            host, conversation_id, client, endpoint, protocol, key, body
        ) => value,
    }
}

pub(crate) fn validate_agent_checkout_binding(
    repo_id: Option<&str>, checkout_id: Option<&str>, allow_effects: bool,
) -> Result<(), String> {
    if checkout_id.is_some_and(|id| id.len() > 256 || id.is_empty()
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c)))
        || (checkout_id.is_some() && repo_id.is_none()) {
        return Err("FORGE_DESKTOP_API_CHECKOUT_INVALID".into());
    }
    if allow_effects && (repo_id.is_none() || checkout_id.is_none()) {
        return Err("FORGE_DESKTOP_API_EFFECT_CHECKOUT_REQUIRED".into());
    }
    Ok(())
}

pub(crate) fn contextualize_api_turn_error(error: String, last_effect_request_id: Option<&str>) -> String {
    if error.starts_with("FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:")
        || error.starts_with("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:")
        || error.starts_with("FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:") {
        return error;
    }
    let Some(request_id) = last_effect_request_id else { return error; };
    if error == "FORGE_DESKTOP_API_TURN_CANCELLED" {
        return format!("FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:{request_id}");
    }
    format!("FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:{request_id}:{error}")
}
