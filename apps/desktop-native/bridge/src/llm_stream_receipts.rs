use super::*;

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
        } else {
            usage.get("input_tokens").and_then(Value::as_u64)
        };
        let output = if protocol == "openai" {
            usage.get("completion_tokens").and_then(Value::as_u64)
        } else {
            usage.get("output_tokens").and_then(Value::as_u64)
        };
        if let (Some(input), Some(output)) = (input, output) {
            self.input = self.input.saturating_add(input);
            self.output = self.output.saturating_add(output);
            self.reported_rounds += 1;
        }
    }
    pub(crate) fn summary(&self) -> Value {
        if self.reported_rounds == 0 {
            return Value::Null;
        }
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
        let duration = timing
            .get("roundDurationMs")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0);
        let first_token = timing
            .get("timeToFirstTokenMs")
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite() && *value >= 0.0);
        if duration.is_none() && first_token.is_none() {
            return;
        }
        self.total_rounds = self.total_rounds.saturating_add(1);
        if let Some(duration) = duration {
            self.total_duration_ms += duration;
            self.final_round_duration_ms = Some(duration);
        }
        self.final_round_time_to_first_token_ms = first_token;
        if let Some(first_token) = first_token {
            self.first_token_reported_rounds = self.first_token_reported_rounds.saturating_add(1);
            self.slowest_time_to_first_token_ms = Some(
                self.slowest_time_to_first_token_ms
                    .map_or(first_token, |current| current.max(first_token)),
            );
        }
    }
    pub(crate) fn summary(&self) -> Value {
        if self.total_rounds == 0 {
            return Value::Null;
        }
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

fn is_retryable_api_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 429 | 502 | 503 | 504)
}

pub(crate) async fn send_local_api_stream_with_retry(
    client: &reqwest::Client,
    endpoint: &str,
    protocol: &str,
    key: Option<&str>,
    body: &Value,
) -> Result<reqwest::Response, String> {
    const RETRY_DELAYS_MS: [u64; 2] = [300, 900];
    let mut last_error: Option<String> = None;
    for attempt in 0..=RETRY_DELAYS_MS.len() {
        if attempt > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(
                RETRY_DELAYS_MS[attempt - 1],
            ))
            .await;
        }
        let sent = build_local_api_request(client, endpoint, protocol, key, body)?
            .header("Accept", "text/event-stream")
            .send()
            .await;
        match sent {
            Ok(resp) if resp.status().is_success() => return Ok(resp),
            Ok(resp) => {
                let status = resp.status();
                let err = format!("FORGE_DESKTOP_API_HTTP_{}", status.as_u16());
                if attempt < RETRY_DELAYS_MS.len() && is_retryable_api_status(status) {
                    last_error = Some(err);
                    continue;
                }
                return Err(err);
            }
            Err(_) => {
                let err = "FORGE_DESKTOP_API_REQUEST_FAILED".to_string();
                if attempt < RETRY_DELAYS_MS.len() {
                    last_error = Some(err);
                    continue;
                }
                return Err(err);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| "FORGE_DESKTOP_API_REQUEST_FAILED".into()))
}
