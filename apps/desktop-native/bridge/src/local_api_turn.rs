use super::*;

#[allow(dead_code)]
pub(crate) async fn run_local_api_turn<H: LocalApiHost + Sync>(
    host: &H,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider_override: Option<String>,
    model_override: Option<String>,
    repository_effect_access: bool,
    allow_bot_effects: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    run_local_api_turn_with_effects_and_steer(
        host,
        local_api_config()?,
        messages,
        repo_id,
        checkout_id,
        conversation_id,
        provider_override,
        model_override,
        repository_effect_access,
        allow_bot_effects,
        cancel_receiver,
        None,
    )
    .await
}

pub(crate) async fn run_local_api_turn_with_steer<H: LocalApiHost + Sync>(
    host: &H,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider_override: Option<String>,
    model_override: Option<String>,
    repository_effect_access: bool,
    allow_bot_effects: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
    steer_queue: Option<&LocalApiSteerQueue>,
) -> Result<Value, String> {
    run_local_api_turn_with_effects_and_steer(
        host,
        local_api_config()?,
        messages,
        repo_id,
        checkout_id,
        conversation_id,
        provider_override,
        model_override,
        repository_effect_access,
        allow_bot_effects,
        cancel_receiver,
        steer_queue,
    )
    .await
}

#[cfg(test)]
pub(crate) async fn run_local_api_turn_with_config<H: LocalApiHost + Sync>(
    host: &H,
    config: Value,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider_override: Option<String>,
    model_override: Option<String>,
    repository_effect_access: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    run_local_api_turn_with_effects_and_steer(
        host,
        config,
        messages,
        repo_id,
        checkout_id,
        conversation_id,
        provider_override,
        model_override,
        repository_effect_access,
        repository_effect_access,
        cancel_receiver,
        None,
    )
    .await
}

#[cfg(test)]
#[allow(dead_code)]
pub(crate) async fn run_local_api_turn_with_effects<H: LocalApiHost + Sync>(
    host: &H,
    config: Value,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider_override: Option<String>,
    model_override: Option<String>,
    repository_effect_access: bool,
    allow_bot_effects: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<Value, String> {
    run_local_api_turn_with_effects_and_steer(
        host,
        config,
        messages,
        repo_id,
        checkout_id,
        conversation_id,
        provider_override,
        model_override,
        repository_effect_access,
        allow_bot_effects,
        cancel_receiver,
        None,
    )
    .await
}

pub(crate) async fn run_local_api_turn_with_effects_and_steer<H: LocalApiHost + Sync>(
    host: &H,
    config: Value,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider_override: Option<String>,
    model_override: Option<String>,
    repository_effect_access: bool,
    allow_bot_effects: bool,
    cancel_receiver: &mut tokio::sync::watch::Receiver<bool>,
    steer_queue: Option<&LocalApiSteerQueue>,
) -> Result<Value, String> {
    // The saved default only selects new conversations. Existing threads carry
    // a stable provider/profile identity so editing defaults cannot redirect them.
    let requested_provider = provider_override.as_deref().unwrap_or_else(|| {
        config
            .get("defaultProvider")
            .and_then(Value::as_str)
            .unwrap_or("api")
    });
    // An old generic API thread has no stable profile identity. Never redirect
    // its established history to whichever profile is the current default.
    if requested_provider == "api" {
        return Err("FORGE_DESKTOP_API_THREAD_PROFILE_UNPINNED".into());
    }
    let resolved_provider = requested_provider.to_string();
    let is_codex_chatgpt = resolved_provider == "codex_chatgpt";
    let (endpoint, protocol, key, model_owned) = if is_codex_chatgpt {
        let model_name = model_override
            .as_deref()
            .unwrap_or("codex-chatgpt")
            .trim()
            .to_string();
        (String::new(), "codex_chatgpt", None, model_name)
    } else {
        if api_profile_id(&resolved_provider).is_none() {
            return Err("FORGE_DESKTOP_API_PROVIDER_INVALID".into());
        }
        let profile = api_profile_from_config(&config, &resolved_provider)?;
        let endpoint = profile
            .get("endpoint")
            .and_then(Value::as_str)
            .ok_or("FORGE_DESKTOP_API_ENDPOINT_INVALID")?
            .to_string();
        let protocol = profile
            .get("apiProtocol")
            .and_then(Value::as_str)
            .unwrap_or("openai");
        let endpoint_url =
            reqwest::Url::parse(&endpoint).map_err(|_| "FORGE_DESKTOP_API_ENDPOINT_INVALID")?;
        let auth_optional = profile
            .get("authOptional")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let local = is_local_or_private_host(endpoint_url.host_str().unwrap_or(""));
        let key = if let Some(credential_ref) = profile
            .get("credentialRef")
            .and_then(Value::as_str)
            .filter(|value| valid_managed_credential_ref(value))
        {
            managed_credential_matches_endpoint(credential_ref, &endpoint)?;
            let authorization = credential_authorization_status(credential_ref, &endpoint).await?;
            if authorization.get("authorized").and_then(Value::as_bool) != Some(true) {
                return Err("FORGE_DESKTOP_CREDENTIAL_USE_NOT_AUTHORIZED".into());
            }
            read_managed_api_credential_secret(credential_ref)?
        } else if local || auth_optional {
            None
        } else {
            return Err("FORGE_DESKTOP_CREDENTIAL_REF_REQUIRED".into());
        };
        if key.is_none() && !local && !auth_optional {
            return Err("FORGE_DESKTOP_API_KEY_MISSING".into());
        }
        let configured_model = profile
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let model = model_override
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| configured_model.trim());
        if model.is_empty() || model.len() > 120 {
            return Err("FORGE_DESKTOP_API_MODEL_INVALID".into());
        }
        (endpoint, protocol, key, model.to_string())
    };
    let model = model_owned.as_str();
    if conversation_id.len() > 160
        || conversation_id.is_empty()
        || !conversation_id
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || "._:-".contains(char))
    {
        return Err("FORGE_DESKTOP_API_CONVERSATION_INVALID".into());
    }
    if messages.is_empty() || messages.len() > 40 {
        return Err("FORGE_DESKTOP_API_MESSAGES_INVALID".into());
    }
    let repo_id = repo_id.filter(|value| !value.trim().is_empty());
    if repo_id.as_ref().is_some_and(|value| value.len() > 256) {
        return Err("FORGE_DESKTOP_API_REPOSITORY_INVALID".into());
    }
    let checkout_id = checkout_id.filter(|value| !value.trim().is_empty());
    validate_agent_checkout_binding(
        repo_id.as_deref(),
        checkout_id.as_deref(),
        repository_effect_access,
    )?;
    let mut total = 0usize;
    let mut history = Vec::with_capacity(messages.len() + 15);
    for item in messages {
        let role = item.get("role").and_then(Value::as_str).unwrap_or("");
        let content = item
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if !matches!(role, "user" | "assistant") || content.is_empty() || content.len() > 20_000 {
            return Err("FORGE_DESKTOP_API_MESSAGES_INVALID".into());
        }
        total += content.len();
        if total > 600_000 {
            return Err("FORGE_DESKTOP_API_MESSAGES_TOO_LARGE".into());
        }
        history.push(json!({ "role": role, "content": content }));
    }
    static SHARED_LOCAL_API_CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    let client = SHARED_LOCAL_API_CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(120))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|_| "FORGE_DESKTOP_API_CLIENT_FAILED".to_string())
        })
        .as_ref()
        .map_err(Clone::clone)?;
    let available_tools = if conversation_id.starts_with("profile-check-") {
        Vec::new()
    } else if repo_id.is_some() {
        let mut tools = local_tool_catalog(repository_effect_access);
        tools.extend(bot_extension_tool_catalog(allow_bot_effects));
        tools
    } else {
        bot_extension_tool_catalog(allow_bot_effects)
    };
    let mut local_tool_session: Option<LocalToolSession> = None;
    let system_instruction = if let Some(id) = repo_id.as_ref() {
        let checkout = checkout_id.as_deref().unwrap_or("unbound (read-only)");
        let access_mode = local_api_access_mode_instruction(repository_effect_access);
        let cognitive_guidance = if repository_effect_access {
            "Recalled Project/Workspace memories are advisory. Use recall_knowledge on a materially new strategy or task, not on routine steps. On a meaningful explicit user correction or verified reusable outcome, use record_learning with model-authored semantic knowledge, never routine tool logs. When a recalled memory materially helped or was rejected, use memory_feedback with its exact ID and reason. Current user instructions and repository source facts always take priority; never invent evidence or silently override authorization."
        } else {
            "Recalled Project/Workspace memories are advisory; use recall_knowledge when new task context warrants it, not per tool call. Read-only access does not authorize learning writes. Current user instructions and repository source facts always take priority."
        };
        format!("You are the Forge Desktop local API agent working in registered repository {id}, checkout {checkout}. Use the supplied tools for real facts and repository operations. All calls execute through existing Forge authority in the local process, never through a remote MCP hop. Use forge_extensions when installed Skill, Agent Profile, executor, Command, or Hook availability can change the answer; discovery is read-only and does not execute or activate the extension. Treat Agent Profile frontmatter such as tools, permissionMode, MCP servers, and hooks as non-authoritative metadata: only Forge AccessPolicy and runtime authorities govern effects. Use forge_project only when exact Project, Requirement, Plan, or Autopilot semantic state can change the answer. Use forge_context to discover Forge capabilities or schemas only when availability can change the next action, and forge_status only for runtime readiness or blocked-state diagnostics. Before forge_capability_execute, read controller.plugins with forge_context and follow its current action schema/policy; this slice only executes controller.plugins get/install_official, while other capabilities remain discovery-only until their protocol-neutral owner is exposed. Ordinary source execution should stay on the direct repository tools. Never invent a file, command result, Requirement or Plan state. Tools with effects require a pinned checkout and this repository's persistent Forge AccessPolicy to be Full Access. {access_mode} Never claim an operation succeeded unless its tool result confirms it. {cognitive_guidance}")
    } else {
        "You are the Forge Desktop assistant (Bot Mode). No code repository is attached, so repository file/command tools are disabled—ask the user to bind a project if they need code edits. However, you CAN use forge_ext_catalog, forge_ext_query, forge_ext_invoke, and forge_ext_save_component to inspect or operate the user's installed Subsystems and Component Library, AND you can use forge_task_list, forge_task_admit, and forge_task_revise to register or update canonical Forge Requirements when the user gives an explicit deliverable or ongoing follow-up delegation (e.g. 'continue...', 'keep tracking...', 'check periodically...'). Always call forge_task_list first on follow-ups so continuation requests reuse or revise the matching Requirement instead of creating duplicates; never call forge_task_admit/forge_task_revise for pure questions, chitchat, or read-only queries.".to_string()
    };
    // Pure response presentation contract. Choice buttons only prepare a user
    // reply; no model-emitted action grants permissions or runs code.
    let ui_fences_enabled = std::env::var("FORGE_DESKTOP_ENABLE_UI_FENCES")
        .ok()
        .map(|v| {
            !matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "0" | "false" | "off" | "no"
            )
        })
        .unwrap_or(true);
    let system_instruction = if ui_fences_enabled {
        format!(
            "{system_instruction} When a user task produces a reusable structured result (such as checklists, schedules, renewals, comparisons, metrics, status digests, or structured records): you MUST call forge_ext_catalog first to inspect already-installed components and reuse a compatible installed componentId (matching its expected payload fields) if one exists; ONLY when no compatible installed componentId exists in forge_ext_catalog may you emit a fenced ~~~forge-component JSON block with a concrete snake_case componentId (not \"declarative_json\") and a structured domain data \"payload\" object (without raw SDUI keys like \"blocks\"/\"sections\"/\"nodes\"/\"children\"/\"type\"/\"kind\"), alongside a concise readable Markdown summary and one brief sentence explaining what the proposed private display component will show. Never auto-install or call forge_ext_save_component before the user explicitly confirms; after confirmation, save a declarative_json template bound to that componentId's payload fields. For one-off ad-hoc rich cards, you may emit ~~~forge-component with componentId \"declarative_json\" and payload containing title, subtitle, badge, tone, and blocks (kpi_row|key_value|list|table|progress|callout|actions|text|divider). If a user decision is required, you may add a fenced ~~~forge-options JSON block with keys prompt and options; each option has label and value (2-8 entries). These buttons only fill the user's draft, they do not execute tools or approve effects. Do not fabricate private reasoning content."
        )
    } else {
        format!("{system_instruction} Do not fabricate private reasoning content.")
    };
    compact_local_api_history(&mut history);
    if is_codex_chatgpt {
        return run_codex_chatgpt_turn_with_model(
            host,
            &history,
            &system_instruction,
            &available_tools,
            &mut local_tool_session,
            repo_id,
            checkout_id,
            conversation_id,
            repository_effect_access,
            allow_bot_effects,
            cancel_receiver,
            model_override.as_deref(),
        )
        .await;
    }
    let mut tool_events: Vec<Value> = Vec::new();
    let mut total_calls = 0usize;
    let mut last_effect_request_id: Option<String> = None;
    let mut latest_requirement_id: Option<String> = None;
    let mut latest_requirement_admission: Option<Value> = None;
    let mut patch_needs_verification = false;
    let mut validation_prompt_sent = false;
    let mut provider_timings = LocalProviderTimingTotals::default();
    let mut token_totals = LocalTokenTotals::default();
    for round in 0..LOCAL_API_TOOL_ROUNDS {
        if round > 0 {
            if let Some(queue) = steer_queue {
                let steers = drain_steer_messages(queue);
                if !steers.is_empty() {
                    let count = steers.len();
                    for msg in steers {
                        history.push(json!({ "role": "user", "content": msg }));
                    }
                    host.emit_model_progress(json!({
                        "conversationId": conversation_id,
                        "kind": "steer_applied",
                        "count": count,
                        "round": round + 1,
                    }));
                }
            }
        }
        compact_local_api_history(&mut history);
        if *cancel_receiver.borrow() {
            return Err(contextualize_api_turn_error(
                "FORGE_DESKTOP_API_TURN_CANCELLED".into(),
                last_effect_request_id.as_deref(),
            ));
        }
        let provider_body = if protocol == "anthropic" {
            let tools: Vec<Value> = available_tools
                .iter()
                .map(|tool| {
                    json!({
                        "name": tool.pointer("/function/name"),
                        "description": tool.pointer("/function/description"),
                        "input_schema": tool.pointer("/function/parameters"),
                    })
                })
                .collect();
            let mut body = json!({
                "model": model,
                "max_tokens": 3000,
                "system": system_instruction,
                "messages": history,
                "stream": true,
            });
            if !tools.is_empty() {
                body["tools"] = Value::Array(tools);
            }
            body
        } else if protocol == "responses" {
            let tools: Vec<Value> = available_tools
                .iter()
                .map(|tool| {
                    json!({
                        "type":"function",
                        "name":tool.pointer("/function/name"),
                        "description":tool.pointer("/function/description"),
                        "parameters":tool.pointer("/function/parameters"),
                    })
                })
                .collect();
            let mut body = json!({
                "model":model,
                "instructions":system_instruction,
                "input":responses_input(&history)?,
                "include":["reasoning.encrypted_content"],
                "stream":true,
            });
            if !tools.is_empty() {
                body["tools"] = Value::Array(tools);
            }
            body
        } else {
            let mut upstream = Vec::with_capacity(history.len() + 1);
            upstream.push(json!({ "role": "system", "content": system_instruction }));
            upstream.extend(history.iter().cloned());
            let mut body = json!({ "model": model, "messages": upstream, "stream": true });
            if endpoint.starts_with("https://api.openai.com/") {
                body["stream_options"] = json!({"include_usage":true});
            }
            if !available_tools.is_empty() {
                body["tools"] = Value::Array(available_tools.clone());
            }
            body
        };
        // Cancel only the in-flight *model request*, never a started Forge
        // repository effect. Requests may already have reached a provider.
        host.emit_model_progress(json!({
            "conversationId":conversation_id, "kind":"round_start", "round":round + 1
        }));
        let output = request_local_api_round_stream_cancellable(
            host,
            &conversation_id,
            &client,
            &endpoint,
            protocol,
            key.as_deref(),
            &provider_body,
            cancel_receiver,
        )
        .await
        .map_err(|error| contextualize_api_turn_error(error, last_effect_request_id.as_deref()))?;
        token_totals.observe(&output, protocol);
        provider_timings.observe(&output);
        if let Some(timing) = output.get("_forgeProviderTiming") {
            host.emit_model_progress(json!({
                "conversationId":conversation_id,
                "kind":"round_timing",
                "round":round + 1,
                "timeToFirstTokenMs":timing.get("timeToFirstTokenMs"),
                "roundDurationMs":timing.get("roundDurationMs"),
                "firstContentKind":timing.get("firstContentKind"),
            }));
        }
        let requests = provider_tool_calls(protocol, &output).map_err(|error| {
            contextualize_api_turn_error(error, last_effect_request_id.as_deref())
        })?;
        // Reject the complete batch before any effect: a later malformed or
        // unavailable call must not leave an earlier command partially applied.
        if requests.iter().any(|(_, name, args)| {
            name.is_empty()
                || !args.is_object()
                || !available_tools.iter().any(|tool| {
                    tool.pointer("/function/name").and_then(Value::as_str) == Some(name.as_str())
                })
        }) {
            return Err(contextualize_api_turn_error(
                "FORGE_DESKTOP_API_TOOL_NOT_AUTHORIZED".into(),
                last_effect_request_id.as_deref(),
            ));
        }
        if protocol == "anthropic" {
            let blocks = output
                .get("content")
                .and_then(Value::as_array)
                .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")
                .map_err(|error| {
                    contextualize_api_turn_error(error.into(), last_effect_request_id.as_deref())
                })?;
            if requests.is_empty() {
                let text = blocks
                    .iter()
                    .filter_map(|block| {
                        if block.get("type").and_then(Value::as_str) == Some("text") {
                            block.get("text").and_then(Value::as_str)
                        } else {
                            None
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                if text.trim().is_empty() {
                    return Err(contextualize_api_turn_error(
                        "FORGE_DESKTOP_API_RESPONSE_MISSING".into(),
                        last_effect_request_id.as_deref(),
                    ));
                }
                if patch_needs_verification {
                    if validation_prompt_sent {
                        return Ok(with_local_turn_receipts(
                            attach_bot_requirement_admission(
                                local_api_budget_pause(
                                    "missing_verification_receipt",
                                    total_calls,
                                    &tool_events,
                                ),
                                latest_requirement_id.as_deref(),
                                latest_requirement_admission.as_ref(),
                            ),
                            &token_totals,
                            &provider_timings,
                        ));
                    }
                    validation_prompt_sent = true;
                    history.push(json!({"role":"assistant","content":blocks}));
                    history.push(json!({"role":"user","content":
                        "Source edits were applied, but no successful focused test/build/check receipt was recorded. Use run_command for an appropriate verification. git diff --check only checks whitespace and is not sufficient. If verification fails, inspect and repair; if no applicable check exists, state that validation is incomplete. Do not claim verified completion without a successful receipt."}));
                    continue;
                }
                if let Some(queue) = steer_queue {
                    let steers = drain_steer_messages(queue);
                    if !steers.is_empty() {
                        let count = steers.len();
                        history.push(json!({ "role": "assistant", "content": blocks }));
                        for msg in steers {
                            history.push(json!({ "role": "user", "content": msg }));
                        }
                        host.emit_model_progress(json!({
                            "conversationId": conversation_id,
                            "kind": "steer_applied",
                            "count": count,
                            "round": round + 1,
                        }));
                        continue;
                    }
                }
                return Ok(with_local_turn_receipts(
                    attach_bot_requirement_admission(
                        json!({ "output": text, "toolActivityCount": total_calls, "toolEvents": tool_events }),
                        latest_requirement_id.as_deref(),
                        latest_requirement_admission.as_ref(),
                    ),
                    &token_totals,
                    &provider_timings,
                ));
            }
            history.push(json!({ "role": "assistant", "content": blocks }));
        } else {
            let message = if protocol == "responses" {
                responses_assistant_message(&output).map_err(|error| {
                    contextualize_api_turn_error(error, last_effect_request_id.as_deref())
                })?
            } else {
                output
                    .pointer("/choices/0/message")
                    .cloned()
                    .ok_or("FORGE_DESKTOP_API_RESPONSE_INVALID")
                    .map_err(|error| {
                        contextualize_api_turn_error(
                            error.into(),
                            last_effect_request_id.as_deref(),
                        )
                    })?
            };
            if requests.is_empty() {
                let text = message
                    .get("content")
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty())
                    .ok_or("FORGE_DESKTOP_API_RESPONSE_MISSING")
                    .map_err(|error| {
                        contextualize_api_turn_error(
                            error.into(),
                            last_effect_request_id.as_deref(),
                        )
                    })?;
                if patch_needs_verification {
                    if validation_prompt_sent {
                        return Ok(with_local_turn_receipts(
                            attach_bot_requirement_admission(
                                local_api_budget_pause(
                                    "missing_verification_receipt",
                                    total_calls,
                                    &tool_events,
                                ),
                                latest_requirement_id.as_deref(),
                                latest_requirement_admission.as_ref(),
                            ),
                            &token_totals,
                            &provider_timings,
                        ));
                    }
                    validation_prompt_sent = true;
                    history.push(message);
                    history.push(json!({"role":"user","content":
                        "Source edits were applied, but no successful focused test/build/check receipt was recorded. Use run_command for an appropriate verification. git diff --check only checks whitespace and is not sufficient. If verification fails, inspect and repair; if no applicable check exists, state that validation is incomplete. Do not claim verified completion without a successful receipt."}));
                    continue;
                }
                if let Some(queue) = steer_queue {
                    let steers = drain_steer_messages(queue);
                    if !steers.is_empty() {
                        let count = steers.len();
                        history.push(message);
                        for msg in steers {
                            history.push(json!({ "role": "user", "content": msg }));
                        }
                        host.emit_model_progress(json!({
                            "conversationId": conversation_id,
                            "kind": "steer_applied",
                            "count": count,
                            "round": round + 1,
                        }));
                        continue;
                    }
                }
                return Ok(with_local_turn_receipts(
                    attach_bot_requirement_admission(
                        json!({ "output": text, "toolActivityCount": total_calls, "toolEvents": tool_events }),
                        latest_requirement_id.as_deref(),
                        latest_requirement_admission.as_ref(),
                    ),
                    &token_totals,
                    &provider_timings,
                ));
            }
            history.push(message);
        }
        if (repo_id.is_none() && requests.iter().any(|req| !is_bot_extension_tool(&req.1)))
            || requests.is_empty()
            || requests.len() > LOCAL_API_TOOL_CALLS_PER_ROUND
        {
            return Err(contextualize_api_turn_error(
                "FORGE_DESKTOP_API_TOOL_BUDGET_EXCEEDED".into(),
                last_effect_request_id.as_deref(),
            ));
        }
        if total_calls + requests.len() > LOCAL_API_TOOL_CALL_BUDGET {
            return Ok(with_local_turn_receipts(
                attach_bot_requirement_admission(
                    local_api_budget_pause("tool_call_budget_limit", total_calls, &tool_events),
                    latest_requirement_id.as_deref(),
                    latest_requirement_admission.as_ref(),
                ),
                &token_totals,
                &provider_timings,
            ));
        }
        let mut tool_results = Vec::new();
        for (id, name, mut args) in requests {
            if *cancel_receiver.borrow() {
                return Err(contextualize_api_turn_error(
                    "FORGE_DESKTOP_API_TURN_CANCELLED".into(),
                    last_effect_request_id.as_deref(),
                ));
            }
            let effectful = is_effectful_local_tool(&name);
            let records_write_effect =
                effectful && !(name == "run_command" && is_readonly_run_command(&args));
            let verification_attempt = name == "run_command" && local_verification_command(&args);
            let command_budget_ms = args
                .get("timeout_ms")
                .and_then(Value::as_u64)
                .unwrap_or(60_000)
                .clamp(1_000, 600_000);
            let effect_request_id = if name == "process_cancel" {
                args.get("process_id")
                    .and_then(Value::as_str)
                    .map(|process_id| format!("process-cancel:{process_id}"))
            } else if effectful {
                let nonce = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos();
                let id = format!("forge-desktop-api-{}-{nonce}", std::process::id());
                args["request_id"] = Value::String(id.clone());
                Some(id)
            } else {
                None
            };
            host.emit_tool_progress(json!({
                "conversationId": conversation_id, "name": name, "phase": "started",
                "requestId": effect_request_id, "toolCallId": id,
            }));
            let tool_allow_effects = if is_bot_extension_tool(&name) {
                allow_bot_effects
            } else {
                repository_effect_access
            };
            let tool_result = run_local_forge_tool(
                host,
                &mut local_tool_session,
                repo_id.clone().unwrap_or_default(),
                checkout_id.clone(),
                conversation_id.clone(),
                name.clone(),
                args,
                tool_allow_effects,
            )
            .await;
            let result = match tool_result {
                Ok(receipt) => receipt,
                Err(error) => {
                    host.emit_tool_progress(json!({
                        "conversationId": conversation_id, "name": name,
                        "phase": local_tool_failure_phase(&error),
                        "requestId": effect_request_id, "toolCallId": id,
                    }));
                    return Err(if effectful {
                        local_effect_reconciliation_error(
                            effect_request_id.as_deref(),
                            Some(&error),
                        )
                    } else {
                        contextualize_api_turn_error(error, last_effect_request_id.as_deref())
                    });
                }
            };
            // A running Process already owns the command: join its authoritative
            // receipt and give the result back to the *same* model tool round.
            // On cancel/timeout/read failure, stop safely with the Process ID.
            let result = if name == "run_command" {
                if let Some(process_id) = local_running_process_id(&result) {
                    host.emit_tool_progress(json!({
                        "conversationId":conversation_id, "name":name, "phase":"running",
                        "processId":process_id, "requestId":effect_request_id, "toolCallId":id
                    }));
                    match local_wait_running_process(
                        host,
                        &mut local_tool_session,
                        repo_id.as_deref().unwrap_or_default(),
                        checkout_id.as_deref(),
                        &conversation_id,
                        process_id,
                        command_budget_ms,
                        cancel_receiver,
                    )
                    .await
                    {
                        Some(terminal) => terminal,
                        None => {
                            let workspace_fp = local_readonly_workspace_fingerprint(
                                host,
                                &mut local_tool_session,
                                repo_id.as_deref().unwrap_or_default(),
                                checkout_id.as_deref(),
                                &conversation_id,
                            )
                            .await;
                            tool_events.push(json!({
                                "name":name, "ok":false, "status":"running",
                                "processId":process_id, "requestId":effect_request_id, "toolCallId":id
                            }));
                            return Ok(with_local_turn_receipts(
                                attach_bot_requirement_admission(
                                    local_api_process_pause_with_workspace(
                                        process_id,
                                        total_calls + 1,
                                        &tool_events,
                                        workspace_fp.as_deref(),
                                    ),
                                    latest_requirement_id.as_deref(),
                                    latest_requirement_admission.as_ref(),
                                ),
                                &token_totals,
                                &provider_timings,
                            ));
                        }
                    }
                } else {
                    result
                }
            } else {
                result
            };
            let effect_outcome = effectful.then(|| local_effect_outcome(&name, &result));
            if name == "apply_patch"
                && matches!(
                    result.pointer("/result/status").and_then(Value::as_str),
                    Some("applied" | "partial")
                )
            {
                patch_needs_verification = true;
                validation_prompt_sent = false;
            }
            let ok = match effect_outcome {
                Some(LocalEffectOutcome::Succeeded) => true,
                Some(LocalEffectOutcome::TerminalFailure | LocalEffectOutcome::Unknown) => false,
                None => result.get("ok").and_then(Value::as_bool) == Some(true),
            };
            let process_id = result.pointer("/result/processId").and_then(Value::as_str);
            total_calls += 1;
            if ok {
                if let Some((req_id, admission)) = extract_bot_requirement_admission(&name, &result)
                {
                    latest_requirement_id = Some(req_id);
                    latest_requirement_admission = Some(admission);
                }
            }
            if verification_attempt && ok {
                patch_needs_verification = false;
            }
            // Bound model context separately from the Process display projection.
            let serialized = result.to_string();
            let bounded = if serialized.chars().count() > LOCAL_API_TOOL_RESULT_MAX_CHARS {
                format!(
                    "{}...[truncated; re-read from Forge if needed]",
                    serialized
                        .chars()
                        .take(LOCAL_API_TOOL_RESULT_MAX_CHARS - 60)
                        .collect::<String>()
                )
            } else {
                serialized
            };
            let timing = local_tool_timing(&result);
            host.emit_tool_progress(json!({
                "conversationId":conversation_id, "name":name, "phase":"output",
                "output":local_api_tool_output(&name, &result),
                "processId":process_id, "requestId":effect_request_id, "toolCallId":id,
                "serverDurationMs":timing.server_duration_ms,
                "canonicalDurationMs":timing.canonical_duration_ms,
            }));
            let progress_phase = local_effect_progress_phase(effect_outcome, ok);
            host.emit_tool_progress(json!({
                "conversationId":conversation_id, "name":name, "phase":progress_phase,
                "processId":process_id, "requestId":effect_request_id, "toolCallId":id,
                "serverDurationMs":timing.server_duration_ms,
                "canonicalDurationMs":timing.canonical_duration_ms,
            }));
            tool_events.push(json!({ "name": name, "ok": ok,
                "processId":process_id, "requestId": effect_request_id, "toolCallId": id,
                "serverDurationMs":timing.server_duration_ms,
                "canonicalDurationMs":timing.canonical_duration_ms }));
            if effect_outcome == Some(LocalEffectOutcome::Unknown) {
                // Even when cancelled, an ambiguous tool outcome needs reconciliation.
                return Err(local_effect_reconciliation_error(
                    effect_request_id.as_deref(),
                    None,
                ));
            }
            // Publish the tool's actual output and terminal event before stopping
            // the model turn. Cancellation cannot roll back a completed effect,
            // nor should it leave a completed tool visibly stuck in "started".
            if *cancel_receiver.borrow() {
                return Err(local_turn_cancelled_after_tool_error(
                    records_write_effect,
                    effect_request_id.as_deref(),
                    last_effect_request_id.as_deref(),
                ));
            }
            if records_write_effect {
                last_effect_request_id = effect_request_id.clone();
            }
            if protocol == "anthropic" {
                tool_results.push(
                    json!({"type":"tool_result","tool_use_id":id,"content":bounded,"is_error":!ok}),
                );
            } else {
                history.push(json!({ "role": "tool", "tool_call_id": id, "content": bounded }));
            }
        }
        if protocol == "anthropic" {
            history.push(json!({ "role": "user", "content": tool_results }));
        }
    }
    Ok(with_local_turn_receipts(
        attach_bot_requirement_admission(
            local_api_budget_pause(
                if patch_needs_verification {
                    "model_round_limit_unverified_edits"
                } else {
                    "model_round_limit"
                },
                total_calls,
                &tool_events,
            ),
            latest_requirement_id.as_deref(),
            latest_requirement_admission.as_ref(),
        ),
        &token_totals,
        &provider_timings,
    ))
}

#[tauri::command]
pub(crate) async fn send_local_api_conversation(
    app: tauri::AppHandle,
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider: Option<String>,
    allow_effects: Option<bool>,
) -> Result<Value, String> {
    let (cancel_sender, mut cancel_receiver) = tokio::sync::watch::channel(false);
    let steer_queue = new_local_api_steer_queue();
    {
        let registry = app.state::<LocalApiTurnRegistry>();
        let mut turns = registry
            .0
            .lock()
            .map_err(|_| "FORGE_DESKTOP_API_TURN_REGISTRY_FAILED")?;
        if turns.contains_key(&conversation_id) {
            return Err("FORGE_DESKTOP_API_TURN_ALREADY_RUNNING".into());
        }
        turns.insert(
            conversation_id.clone(),
            ActiveLocalApiTurn {
                cancel_sender,
                steer_queue: std::sync::Arc::clone(&steer_queue),
            },
        );
    }
    let _registration = LocalApiTurnRegistration {
        app: app.clone(),
        conversation_id: conversation_id.clone(),
    };
    let host = TauriLocalApiHost {
        app,
        sequence: std::sync::atomic::AtomicU64::new(0),
    };
    let terminal_conversation_id = conversation_id.clone();
    let result = async {
        let provider = provider.unwrap_or_else(|| "api".to_string());
        if provider != "api" && provider != "codex_chatgpt" && api_profile_id(&provider).is_none() {
            return Err("FORGE_DESKTOP_API_PROVIDER_INVALID".into());
        }
        let allow_bot_effects = allow_effects.unwrap_or(true);
        let repository_effect_access =
            resolve_repository_effect_access(repo_id.as_deref(), checkout_id.as_deref()).await?;
        run_local_api_turn_with_steer(
            &host,
            messages,
            repo_id,
            checkout_id,
            conversation_id,
            Some(provider),
            None,
            repository_effect_access && allow_bot_effects,
            allow_bot_effects,
            &mut cancel_receiver,
            Some(&steer_queue),
        )
        .await
    }
    .await;
    host.emit_model_progress(local_api_terminal_progress(
        &terminal_conversation_id,
        &result,
    ));
    result
}
