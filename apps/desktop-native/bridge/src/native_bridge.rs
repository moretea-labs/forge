mod api_turn;
mod extensions;
mod global_activity;
// One-shot typed IPC adapter for the native SwiftUI client.
// Reuses the exact Forge MCP and Keychain implementations in main.rs.
// No daemon, extra token store, shell execution, or general tool gateway.
use super::*;
pub use api_turn::run_api_turn;
use api_turn::SilentNativeApiHost;
#[cfg(test)]
use api_turn::{native_tool_script_for_executable, parse_api_turn_request};
use std::io::Read;

fn required_bounded(arguments: &Value, field: &str, max_len: usize) -> Result<String, String> {
    let value = arguments
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("FORGE_NATIVE_BRIDGE_{field}_REQUIRED"))?;
    if value.len() > max_len {
        return Err(format!("FORGE_NATIVE_BRIDGE_{field}_TOO_LONG"));
    }
    Ok(value.to_owned())
}

fn required(arguments: &Value, field: &str) -> Result<String, String> {
    required_bounded(arguments, field, 4096)
}

fn knowledge_memory_address(
    scope_kind: &str,
    scope_id: &str,
    memory_id: &str,
) -> Result<String, String> {
    if !matches!(scope_kind, "project" | "workspace" | "requirement")
        || scope_id.trim().is_empty()
        || memory_id.trim().is_empty()
    {
        return Err("FORGE_NATIVE_KNOWLEDGE_FEEDBACK_INPUT_INVALID".to_string());
    }
    Ok(json!([scope_kind, scope_id, memory_id]).to_string())
}

const PLUGIN_AUTHORIZATION_RESULT_MAX_BYTES: usize = 4 * 1024 * 1024;

mod plugin_authorizations;
#[cfg(test)]
use plugin_authorizations::project_plugin_authorizations;
use plugin_authorizations::read_plugin_authorizations;

fn required_strings(
    arguments: &Value,
    field: &str,
    max_items: usize,
) -> Result<Vec<String>, String> {
    let values = arguments
        .get(field)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("FORGE_NATIVE_BRIDGE_{field}_REQUIRED"))?;
    if values.is_empty() || values.len() > max_items {
        return Err(format!("FORGE_NATIVE_BRIDGE_{field}_INVALID"));
    }
    values
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|entry| !entry.is_empty())
                .map(str::to_owned)
                .ok_or_else(|| format!("FORGE_NATIVE_BRIDGE_{field}_INVALID"))
        })
        .collect()
}

#[cfg(test)]
fn optional_strings(
    arguments: &Value,
    field: &str,
    max_items: usize,
) -> Result<Option<Vec<String>>, String> {
    match arguments.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(_) => required_strings(arguments, field, max_items).map(Some),
    }
}

fn parse_checkpoint_plan_ids(arguments: &Value) -> Result<Vec<String>, String> {
    match arguments.get("checkpointPlanIds") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(values)) => {
            if values.len() > 64 {
                return Err("FORGE_NATIVE_BRIDGE_checkpointPlanIds_INVALID".to_string());
            }
            values
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .filter(|entry| !entry.is_empty())
                        .map(str::to_owned)
                        .ok_or_else(|| "FORGE_NATIVE_BRIDGE_checkpointPlanIds_INVALID".to_string())
                })
                .collect()
        }
        Some(_) => Err("FORGE_NATIVE_BRIDGE_checkpointPlanIds_INVALID".to_string()),
    }
}

fn runtime_cleanup_arguments(arguments: &Value, apply: bool) -> Result<Value, String> {
    let repo_id = required_bounded(arguments, "repoId", 256)?;
    let min_age_minutes = arguments
        .get("minAgeMinutes")
        .and_then(Value::as_u64)
        .unwrap_or(60);
    if min_age_minutes > 525_600 {
        return Err("FORGE_NATIVE_BRIDGE_CLEANUP_MIN_AGE_INVALID".to_string());
    }
    let max_candidates = arguments
        .get("maxCandidates")
        .and_then(Value::as_u64)
        .unwrap_or(100);
    if !(1..=200).contains(&max_candidates) {
        return Err("FORGE_NATIVE_BRIDGE_CLEANUP_MAX_CANDIDATES_INVALID".to_string());
    }
    let mut payload = json!({
        "repo_id": repo_id,
        "min_age_minutes": min_age_minutes,
        "include_temp_dirs": arguments
            .get("includeTempDirs")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        "include_terminal_local_jobs": arguments
            .get("includeTerminalLocalJobs")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "include_legacy_runs": arguments
            .get("includeLegacyRuns")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "include_historical_attention": arguments
            .get("includeHistoricalAttention")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "max_candidates": max_candidates,
        "apply_mode": "async",
        "interactive_wait_ms": 0
    });
    if apply {
        if arguments.get("confirmCleanup").and_then(Value::as_bool) != Some(true) {
            return Err("FORGE_NATIVE_BRIDGE_CLEANUP_CONFIRMATION_REQUIRED".to_string());
        }
        payload["confirm_cleanup"] = json!(true);
        payload["request_id"] = json!(required_bounded(arguments, "requestId", 160)?);
    } else {
        payload["request_id"] = json!(request_id("native-runtime-cleanup-preview"));
    }
    Ok(payload)
}

async fn dispatch(operation: &str, args: &Value) -> Result<Value, String> {
    match operation {
        "project_list"
        | "project_create"
        | "project_get"
        | "project_resolve"
        | "project_revise"
        | "project_attach_requirement" => semantic_project_operation(operation, args).await,
        "runtime_cleanup_preview" => {
            let cleanup_args = runtime_cleanup_arguments(args, false)?;
            call_runtime_tool("runtime_cleanup_preview", cleanup_args).await
        }
        "runtime_cleanup_apply" => {
            let cleanup_args = runtime_cleanup_arguments(args, true)?;
            call_runtime_tool("runtime_cleanup_apply", cleanup_args).await
        }
        "runtime_process_wait" => {
            call_runtime_tool(
                "process_wait",
                json!({
                    "repo_id": required_bounded(args, "repoId", 256)?,
                    "process_id": required_bounded(args, "processId", 256)?,
                    "timeout_ms": args
                        .get("timeoutMs")
                        .and_then(Value::as_u64)
                        .unwrap_or(5_000)
                        .clamp(1, 5_000)
                }),
            )
            .await
        }
        "runtime_process_logs" => {
            let mut payload = json!({
                "process_id": required_bounded(args, "processId", 256)?,
                "max_bytes": args
                    .get("maxBytes")
                    .and_then(Value::as_u64)
                    .unwrap_or(8_192)
                    .clamp(1_024, 32_768)
            });
            if let Some(repo_id) = optional_project_text(args, "repoId", 256)? {
                payload["repo_id"] = json!(repo_id);
            }
            call_runtime_tool("process_logs", payload).await
        }
        "runtime_process_cancel" => {
            let mut payload = json!({
                "process_id": required_bounded(args, "processId", 256)?
            });
            if let Some(repo_id) = optional_project_text(args, "repoId", 256)? {
                payload["repo_id"] = json!(repo_id);
            }
            call_runtime_tool("process_cancel", payload).await
        }
        "read_projects" => read_projects().await,
        "register_project" => {
            call_runtime_tool(
                "repository_register",
                json!({
                    "path": required(args, "path")?
                }),
            )
            .await
        }
        "read_project_repository" => read_project_repository(required(args, "repoId")?).await,
        "read_repository_access" => read_repository_access(required(args, "repoId")?).await,
        "set_repository_access" => {
            set_repository_access(required(args, "repoId")?, required(args, "mode")?).await
        }
        "set_repository_checkout_policy" => {
            let repo_id = required_bounded(args, "repoId", 256)?;
            let checkout_id = required_bounded(args, "checkoutId", 256)?;
            let policy = required_bounded(args, "checkoutPolicy", 32)?;
            if !matches!(policy.as_str(), "current" | "adaptive" | "isolated") {
                return Err("FORGE_NATIVE_BRIDGE_CHECKOUT_POLICY_INVALID".to_string());
            }
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "repository.source_policy",
                    "action": "set",
                    "repo_id": repo_id,
                    "checkout_id": checkout_id,
                    "request_id": request_id("native-checkout-policy-set"),
                    "arguments": {
                        "checkout_id": checkout_id,
                        "checkout_policy": policy
                    }
                }),
            )
            .await
        }
        "read_project_overview" => read_project_overview(required(args, "repoId")?).await,
        "read_github_project_items" => read_github_project_items(required(args, "repoId")?).await,
        "read_global_requirements" | "read_global_requirement_detail" => {
            global_activity::read(operation, args).await
        }
        "create_global_requirement" => global_activity::create(args).await,
        "revise_global_requirement" => global_activity::revise(args).await,
        "read_global_task_execution" => global_activity::execution(args).await,
        "read_project_requirement_list" => {
            read_project_requirement_list(
                optional_project_text(args, "projectId", 512)?,
                optional_project_text(args, "repoId", 256)?,
            )
            .await
        }
        "read_project_plan_list" => {
            read_project_plan_list(
                optional_project_text(args, "projectId", 512)?,
                optional_project_text(args, "repoId", 256)?,
            )
            .await
        }
        "read_project_schedules" => read_project_schedules(required(args, "repoId")?).await,
        "control_project_schedule" => {
            control_project_schedule(
                required(args, "repoId")?,
                required(args, "scheduleId")?,
                required(args, "action")?,
            )
            .await
        }
        "create_project_schedule" => {
            create_project_schedule(
                required(args, "repoId")?,
                optional_project_text(args, "name", 256)?.unwrap_or_default(),
                required(args, "workflowId")?,
                optional_project_text(args, "projectId", 256)?,
                optional_project_text(args, "triggerType", 64)?.unwrap_or_else(|| "interval".to_string()),
                args.get("everyMinutes").and_then(Value::as_i64),
                optional_project_text(args, "cronExpression", 128)?,
                args.get("enabled").and_then(Value::as_bool),
            )
            .await
        }
        "update_project_schedule" => {
            update_project_schedule(
                required(args, "repoId")?,
                required(args, "scheduleId")?,
                optional_project_text(args, "name", 256)?,
                optional_project_text(args, "triggerType", 64)?,
                args.get("everyMinutes").and_then(Value::as_i64),
                optional_project_text(args, "cronExpression", 128)?,
                args.get("enabled").and_then(Value::as_bool),
                optional_project_text(args, "workflowId", 256)?,
                optional_project_text(args, "projectId", 256)?,
            )
            .await
        }
        "read_project_plugins" => read_project_plugins(required(args, "repoId")?).await,
        "read_project_autopilot_statuses" => {
            read_project_autopilot_statuses(
                required(args, "repoId")?,
                required(args, "checkoutId")?,
                required_strings(args, "requirementIds", 100)?,
            )
            .await
        }
        "read_user_requests" => {
            read_user_requests(
                args.get("repoId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
            .await
        }
        "control_user_request" => {
            control_user_request(
                required_bounded(args, "requestId", 256)?,
                required(args, "action")?,
                args.get("decision")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            )
            .await
        }
        "read_requirement_detail" => {
            read_requirement_detail(
                optional_project_text(args, "repoId", 256)?,
                optional_project_text(args, "projectId", 512)?,
                required_bounded(args, "requirementId", 160)?,
            )
            .await
        }
        "read_plan_detail" => {
            read_plan_detail(
                optional_project_text(args, "repoId", 256)?,
                optional_project_text(args, "projectId", 512)?,
                required_bounded(args, "planId", 160)?,
            )
            .await
        }
        "create_requirement" => {
            create_requirement(
                optional_project_text(args, "repoId", 256)?,
                optional_project_text(args, "projectId", 512)?,
                required_bounded(args, "requirementId", 160)?,
                required_bounded(args, "title", 240)?,
                required_bounded(args, "outcome", 4000)?,
                match args.get("acceptanceCriteria") {
                    None | Some(Value::Null) => Vec::new(),
                    Some(value) => value
                        .as_array()
                        .filter(|items| {
                            items.len() <= 50
                                && items
                                    .iter()
                                    .all(|item| item.as_str().is_some_and(|text| text.len() <= 500))
                        })
                        .ok_or("FORGE_NATIVE_BRIDGE_ACCEPTANCE_CRITERIA_INVALID")?
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                },
                args.get("dependencyRequirementIds")
                    .map(|value| {
                        value
                            .as_array()
                            .filter(|items| {
                                items.len() <= 50
                                    && items
                                        .iter()
                                        .all(|item| item.as_str().is_some_and(|id| id.len() <= 160))
                            })
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect::<Vec<String>>()
                            })
                            .ok_or("FORGE_NATIVE_BRIDGE_DEPENDENCIES_INVALID")
                    })
                    .transpose()?,
                args.get("taskStatus")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("priority")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("assignee")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                optional_project_text(args, "parentRequirementId", 160)?,
                optional_project_text(args, "expectedRootRequirementId", 160)?,
                match args.get("isProjectRoot") {
                    None | Some(Value::Null) => None,
                    Some(Value::Bool(value)) => Some(*value),
                    Some(_) => return Err("FORGE_NATIVE_BRIDGE_PROJECT_ROOT_INVALID".into()),
                },
            )
            .await
        }
        "create_plan" => {
            create_plan(
                optional_project_text(args, "repoId", 256)?,
                optional_project_text(args, "projectId", 512)?,
                required_bounded(args, "planId", 160)?,
                required_bounded(args, "objective", 4000)?,
                args.get("requirementId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("parentPlanId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("expectedRequirementRevision")
                    .map(|value| {
                        value
                            .as_u64()
                            .filter(|revision| *revision > 0)
                            .ok_or("FORGE_NATIVE_BRIDGE_EXPECTED_REQUIREMENT_REVISION_INVALID")
                    })
                    .transpose()?,
            )
            .await
        }
        "revise_requirement" => {
            revise_requirement(
                optional_project_text(args, "repoId", 256)?,
                optional_project_text(args, "projectId", 512)?,
                required_bounded(args, "requirementId", 160)?,
                args.get("expectedRevision")
                    .and_then(Value::as_u64)
                    .filter(|revision| *revision > 0)
                    .ok_or("FORGE_NATIVE_BRIDGE_EXPECTED_REVISION_REQUIRED")?,
                required_bounded(args, "title", 240)?,
                required_bounded(args, "outcome", 4000)?,
                args.get("acceptanceCriteria")
                    .and_then(Value::as_array)
                    .filter(|items| {
                        items.len() <= 50
                            && items
                                .iter()
                                .all(|item| item.as_str().is_some_and(|text| text.len() <= 500))
                    })
                    .ok_or("FORGE_NATIVE_BRIDGE_ACCEPTANCE_CRITERIA_INVALID")?
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect(),
                args.get("state").and_then(Value::as_str).map(str::to_owned),
                args.get("acceptedEvidenceRefs")
                    .map(|value| {
                        value
                            .as_array()
                            .filter(|items| {
                                items.len() <= 100
                                    && items.iter().all(|item| {
                                        item.as_str().is_some_and(|text| text.len() <= 512)
                                    })
                            })
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect::<Vec<String>>()
                            })
                            .ok_or("FORGE_NATIVE_BRIDGE_EVIDENCE_REFS_INVALID")
                    })
                    .transpose()?,
                args.get("remainingWork")
                    .map(|value| {
                        value
                            .as_array()
                            .filter(|items| {
                                items.len() <= 50
                                    && items.iter().all(|item| {
                                        item.as_str().is_some_and(|text| text.len() <= 500)
                                    })
                            })
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect::<Vec<String>>()
                            })
                            .ok_or("FORGE_NATIVE_BRIDGE_REMAINING_WORK_INVALID")
                    })
                    .transpose()?,
                args.get("dependencyRequirementIds")
                    .map(|value| {
                        value
                            .as_array()
                            .filter(|items| {
                                items.len() <= 50
                                    && items
                                        .iter()
                                        .all(|item| item.as_str().is_some_and(|id| id.len() <= 160))
                            })
                            .map(|items| {
                                items
                                    .iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect::<Vec<String>>()
                            })
                            .ok_or("FORGE_NATIVE_BRIDGE_DEPENDENCIES_INVALID")
                    })
                    .transpose()?,
                args.get("taskStatus")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("priority")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("assignee")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("reconcileRequired").and_then(Value::as_bool),
            )
            .await
        }
        "revise_plan" => {
            revise_plan(
                optional_project_text(args, "repoId", 256)?,
                optional_project_text(args, "projectId", 512)?,
                required_bounded(args, "planId", 160)?,
                args.get("expectedRevision")
                    .and_then(Value::as_u64)
                    .filter(|revision| *revision > 0)
                    .ok_or("FORGE_NATIVE_BRIDGE_EXPECTED_REVISION_REQUIRED")?,
                required_bounded(args, "objective", 4000)?,
            )
            .await
        }
        "autopilot_control" => {
            autopilot_control(
                required(args, "repoId")?,
                required(args, "checkoutId")?,
                required(args, "requirementId")?,
                required(args, "operation")?,
                args.get("confirmAuthorization")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                args.get("expectedRequirementRevision")
                    .and_then(Value::as_u64)
                    .filter(|revision| *revision > 0),
                args.get("model").and_then(Value::as_str).map(str::to_owned),
                args.get("maxTotalTokens").and_then(Value::as_u64),
                args.get("maxTurns").and_then(Value::as_u64),
                args.get("maxToolCalls").and_then(Value::as_u64),
                parse_checkpoint_plan_ids(args)?,
                args.get("approvedCheckpointRunId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("approvedCheckpointPlanId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("expiresInMinutes").and_then(Value::as_u64),
                args.get("reason")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
            .await
        }
        "record_user_knowledge" => {
            let request = required_bounded(args, "requestId", 160)?;
            let scope = required_bounded(args, "scope", 16)?;
            let summary = required_bounded(args, "summary", 8000)?;
            let concept = required_bounded(args, "concept", 128)?;
            let summary = summary.trim();
            let concept = concept.trim();
            if !matches!(scope.as_str(), "project" | "workspace")
                || summary.chars().count() > 2000
                || !concept
                    .as_bytes()
                    .first()
                    .is_some_and(|c| c.is_ascii_lowercase())
                || !concept.bytes().all(|c| {
                    c.is_ascii_lowercase()
                        || c.is_ascii_digit()
                        || c == b'.'
                        || c == b'-'
                        || c == b'_'
                })
            {
                return Err("FORGE_NATIVE_KNOWLEDGE_INPUT_INVALID".to_string());
            }
            let repo_id = if scope == "project" {
                Some(required_bounded(args, "repoId", 256)?)
            } else {
                optional_project_text(args, "repoId", 256)?
            };
            let checkout_id = if scope == "project" {
                Some(required_bounded(args, "checkoutId", 256)?)
            } else {
                optional_project_text(args, "checkoutId", 256)?
            };
            if repo_id.is_some() || checkout_id.is_some() {
                if !resolve_repository_effect_access(repo_id.as_deref(), checkout_id.as_deref())
                    .await?
                {
                    return Err("FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS".to_string());
                }
            }
            let mut payload = json!({
                "operation": "learning_record", "request_id": request,
                "learning_signals": [{
                    "scope_kind": scope, "kind": "knowledge", "valence": "neutral",
                    "summary": summary, "concepts": [concept],
                    "admission_source": "explicit_human",
                    "portability": if scope == "workspace" { "portable" } else { "local" },
                    "salience": 0.9, "confidence": 1.0, "utility": 0.9
                }]
            });
            if let Some(repo_id) = repo_id {
                payload["repo_id"] = json!(repo_id);
            }
            if let Some(checkout_id) = checkout_id {
                payload["checkout_id"] = json!(checkout_id);
            }
            let response = call_project_semantics_tool(payload).await?;
            let ids = response
                .pointer("/data/storedMemoryIds")
                .and_then(Value::as_array)
                .filter(|ids| !ids.is_empty())
                .ok_or_else(|| "FORGE_NATIVE_KNOWLEDGE_WRITE_UNCONFIRMED".to_string())?;
            if response.get("status").and_then(Value::as_str) != Some("ok")
                || response.pointer("/data/recorded").and_then(Value::as_bool) != Some(true)
            {
                return Err("FORGE_NATIVE_KNOWLEDGE_WRITE_UNCONFIRMED".to_string());
            }
            Ok(json!({"storedMemoryIds": ids}))
        }
        "record_knowledge_feedback" => {
            let repo_id = optional_project_text(args, "repoId", 256)?;
            let checkout_id = optional_project_text(args, "checkoutId", 256)?;
            let request = required_bounded(args, "requestId", 160)?;
            let scope_kind = required_bounded(args, "scopeKind", 16)?;
            let scope_id = required_bounded(args, "scopeId", 512)?;
            let memory_id = required_bounded(args, "memoryId", 512)?;
            let memory_address = knowledge_memory_address(&scope_kind, &scope_id, &memory_id)?;
            if repo_id.is_some() || checkout_id.is_some() {
                if !resolve_repository_effect_access(repo_id.as_deref(), checkout_id.as_deref())
                    .await?
                {
                    return Err("FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS".to_string());
                }
            }
            let mut payload = json!({
                "operation": "learning_feedback",
                "request_id": request,
                "learning_feedback": [{
                    "memory_address": memory_address,
                    "decision": "rejected",
                    "reason": "User marked this memory stale in Forge Client.",
                    "rejection_kind": "stale"
                }]
            });
            if let Some(repo_id) = repo_id {
                payload["repo_id"] = json!(repo_id);
            }
            if let Some(checkout_id) = checkout_id {
                payload["checkout_id"] = json!(checkout_id);
            }
            let response = call_project_semantics_tool(payload).await?;
            let observation_ids = response
                .pointer("/data/observationIds")
                .and_then(Value::as_array)
                .filter(|ids| !ids.is_empty())
                .ok_or_else(|| "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_UNCONFIRMED".to_string())?;
            if response.get("status").and_then(Value::as_str) != Some("ok")
                || response.pointer("/data/recorded").and_then(Value::as_bool) != Some(true)
            {
                return Err("FORGE_NATIVE_KNOWLEDGE_FEEDBACK_UNCONFIRMED".to_string());
            }
            Ok(json!({"recorded": true, "observationIds": observation_ids}))
        }
        "read_project_knowledge" => {
            read_project_knowledge(
                args.get("repoId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("query")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                args.get("recall").and_then(Value::as_bool),
                args.get("checkoutId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("limit").and_then(Value::as_u64),
                args.get("offset").and_then(Value::as_u64),
                args.get("layer").and_then(Value::as_str).map(str::to_owned),
                args.get("collapseDerived").and_then(Value::as_bool),
            )
            .await
        }
        "read_memory_overview" => {
            read_memory_overview(
                args.get("repoId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("checkoutId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("forceRefresh").and_then(Value::as_bool),
            )
            .await
        }
        "read_recovery_status" => read_recovery_status().await,
        "verify_recovery_runtime" => verify_recovery_runtime().await,
        "read_connection_status" => read_connection_status().await,
        "configure_initial_connection" => {
            configure_initial_connection(required(args, "controller")?, required(args, "tunnel")?)
                .await
        }
        "repair_connection" => repair_connection().await,
        "read_plugin_management" => read_plugin_management().await,
        "read_tool_surface" => {
            read_tool_surface(
                args.get("repoId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("checkoutId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
            .await
        }
        "read_agent_extensions" => {
            let host = SilentNativeApiHost;
            read_agent_extensions_with_host(
                &host,
                required_bounded(args, "repoId", 256)?,
                optional_project_text(args, "checkoutId", 256)?,
            )
            .await
        }
        "read_agent_profile" => {
            let host = SilentNativeApiHost;
            read_agent_profile_with_host(
                &host,
                required_bounded(args, "repoId", 256)?,
                optional_project_text(args, "checkoutId", 256)?,
                required_bounded(args, "profileId", 128)?,
            )
            .await
        }
        "read_invoked_agent_command" => {
            let host = SilentNativeApiHost;
            read_invoked_agent_command_with_host(
                &host,
                required_bounded(args, "repoId", 256)?,
                optional_project_text(args, "checkoutId", 256)?,
                required_bounded(args, "commandName", 160)?,
                args.get("invocationArguments")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            )
            .await
        }
        "read_selected_agent_skills" => {
            let host = SilentNativeApiHost;
            let skill_ids = args
                .get("skillIds")
                .and_then(Value::as_array)
                .ok_or_else(|| "FORGE_NATIVE_BRIDGE_skillIds_REQUIRED".to_string())?
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| "FORGE_NATIVE_BRIDGE_skillIds_INVALID".to_string())
                })
                .collect::<Result<Vec<String>, String>>()?;
            read_selected_agent_skills_with_host(
                &host,
                required_bounded(args, "repoId", 256)?,
                optional_project_text(args, "checkoutId", 256)?,
                skill_ids,
            )
            .await
        }
        "install_official_plugin" => install_official_plugin(required(args, "pluginId")?).await,
        "read_plugin_authorizations" => {
            read_plugin_authorizations(required_bounded(args, "pluginId", 64)?).await
        }
        "revoke_plugin_authorization" => {
            call_runtime_tool(
                "plugin_action_execute",
                json!({
                    "plugin_id": "plugin_management",
                    "action_id": "revoke_capability_authorization",
                    "arguments": {
                        "grant_id": required_bounded(args, "grantId", 256)?,
                        "reason": required_bounded(args, "reason", 240)?
                    },
                    "request_id": request_id("plugin-authorization-revoke")
                }),
            )
            .await
        }
        "read_agent_git_diff"
        | "stage_agent_git_files"
        | "unstage_agent_git_files"
        | "commit_agent_git_files"
        | "restore_agent_git_files" => {
            dispatch_native_git_bridge_command(operation, args)
                .await
                .unwrap_or_else(|| Err("FORGE_NATIVE_BRIDGE_METHOD_UNSUPPORTED".to_string()))
        }
        "read_local_api_settings" => tokio::task::spawn_blocking(read_local_api_settings)
            .await
            .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?,
        "read_codex_chatgpt_status" => read_codex_chatgpt_status().await,
        "login_codex_chatgpt" => login_codex_chatgpt().await,
        "save_local_api_settings" => {
            let default_provider = required(args, "defaultProvider")?;
            let profiles = args.get("profiles").cloned().unwrap_or_else(|| json!([]));
            tokio::task::spawn_blocking(move || save_local_api_settings(default_provider, profiles))
                .await
                .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?
        }
        "list_provider_models" => {
            list_provider_models(
                args.get("providerId")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("endpoint")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("apiProtocol")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("credentialRef")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("apiKey")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("authOptional").and_then(Value::as_bool),
            )
            .await
        }
        "managed_api_credential_control" => {
            managed_api_credential_control(
                required(args, "operation")?,
                args.get("credentialRef")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("endpoint")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                args.get("label").and_then(Value::as_str).map(str::to_owned),
                args.get("confirmAuthorization").and_then(Value::as_bool),
                args.get("secret")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
            .await
        }
        "read_workflow_catalog" => {
            read_workflow_catalog(optional_project_text(args, "projectId", 512)?).await
        }
        "execute_workflow" => {
            execute_workflow(
                required_bounded(args, "workflowId", 160)?,
                optional_project_text(args, "projectId", 512)?,
                args.get("inputs").cloned(),
            )
            .await
        }
        "set_workflow_lifecycle" => {
            set_workflow_lifecycle(
                required_bounded(args, "workflowId", 160)?,
                required_bounded(args, "action", 32)?,
                optional_project_text(args, "projectId", 512)?,
                args.get("expectedRevision").and_then(Value::as_u64),
            )
            .await
        }
        "uninstall_workflow" => {
            uninstall_workflow(
                required_bounded(args, "workflowId", 160)?,
                optional_project_text(args, "projectId", 512)?,
                args.get("expectedRevision").and_then(Value::as_u64),
            )
            .await
        }
        "install_workflow_package" => {
            install_workflow_package(
                args.get("bundle").cloned().unwrap_or(Value::Null),
                optional_project_text(args, "projectId", 512)?,
            )
            .await
        }
        "read_workflow_config" => {
            read_workflow_config(
                required_bounded(args, "workflowId", 160)?,
                optional_project_text(args, "projectId", 512)?,
            )
            .await
        }
        "save_workflow_config" => {
            save_workflow_config(
                required_bounded(args, "workflowId", 160)?,
                args.get("values").cloned(),
                args.get("bindings").cloned(),
                optional_project_text(args, "projectId", 512)?,
            )
            .await
        }
        "read_event_rules" => read_event_rules(args.get("limit").and_then(Value::as_u64)).await,
        "read_workflow_policies" => tokio::task::spawn_blocking(read_workflow_policies)
            .await
            .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?,
        "save_workflow_policy" => {
            let workflow_id = required_bounded(args, "workflowId", 160)?;
            let allow_auto_login = args
                .get("allowAutoLogin")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let require_approval = args
                .get("requireApprovalBeforeExternalWrite")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let notes = args.get("notes").and_then(Value::as_str).map(str::to_owned);
            tokio::task::spawn_blocking(move || {
                save_workflow_policy(workflow_id, allow_auto_login, require_approval, notes)
            })
            .await
            .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?
        }
        "read_brokered_credentials" => tokio::task::spawn_blocking(read_brokered_credentials)
            .await
            .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?,
        "enroll_brokered_credential" => {
            let origin = required_bounded(args, "origin", 500)?;
            let protocol = required_bounded(args, "protocol", 32)?;
            let provider = required_bounded(args, "provider", 120)?;
            let account = optional_project_text(args, "account", 160)?;
            let execution_node_id = optional_project_text(args, "executionNodeId", 120)?;
            let allowed_business_scopes = required_strings(args, "allowedBusinessScopes", 6)?;
            let mfa_or_human_gate = args
                .get("mfaOrHumanGateRequiredForHighRisk")
                .and_then(Value::as_bool);
            let ttl_days = args.get("ttlDays").and_then(Value::as_u64);
            tokio::task::spawn_blocking(move || {
                enroll_brokered_credential(
                    origin,
                    protocol,
                    provider,
                    account,
                    execution_node_id,
                    allowed_business_scopes,
                    mfa_or_human_gate,
                    ttl_days,
                )
            })
            .await
            .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?
        }
        "refresh_brokered_credential" => {
            let credential_ref = required_bounded(args, "credentialRef", 96)?;
            let ttl_days = args.get("ttlDays").and_then(Value::as_u64);
            tokio::task::spawn_blocking(move || {
                refresh_brokered_credential(credential_ref, ttl_days)
            })
            .await
            .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?
        }
        "revoke_brokered_credential" => {
            let credential_ref = required_bounded(args, "credentialRef", 96)?;
            let reason = optional_project_text(args, "reason", 240)?;
            tokio::task::spawn_blocking(move || revoke_brokered_credential(credential_ref, reason))
                .await
                .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?
        }
        "read_local_vault_state" | "local_vault_control" => {
            crate::local_vault::dispatch(operation, args).await
        }
        "run_local_security_scan" => {
            let repo_root = optional_project_text(args, "repoRoot", 1024)?;
            tokio::task::spawn_blocking(move || run_local_security_scan(repo_root))
                .await
                .map_err(|_| "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED".to_string())?
        }
        "ext_catalog" | "ext_subsystem_ui" | "ext_invoke" | "ext_mutate_def" | "ext_backup"
        | "global_backup" => extensions::dispatch(operation, args).await,
        "bot_control" => {
            let action = required_bounded(args, "action", 64)?;
            if !matches!(
                action.as_str(),
                "list"
                    | "get"
                    | "upsert"
                    | "set_governance"
                    | "delete"
                    | "rollback_profile"
                    | "gc_specialists"
                    | "get_repo_policy"
                    | "set_repo_policy"
                    | "project_bots"
            ) {
                return Err("FORGE_NATIVE_BRIDGE_BOT_CONTROL_ACTION_UNSUPPORTED".to_string());
            }
            let arguments = match args.get("arguments") {
                Some(Value::Object(map)) => Value::Object(map.clone()),
                None | Some(Value::Null) => json!({}),
                _ => return Err("FORGE_NATIVE_BRIDGE_BOT_CONTROL_ARGUMENTS_INVALID".to_string()),
            };
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "bot.control",
                    "action": action,
                    "arguments": arguments,
                    "request_id": request_id("native-bot-control")
                }),
            )
            .await
        }
        _ => Err("FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED".into()),
    }
}

pub fn run() -> i32 {
    let result = (|| -> Result<Value, String> {
        let mut input = String::new();
        std::io::stdin()
            .take(1_048_577)
            .read_to_string(&mut input)
            .map_err(|_| "FORGE_NATIVE_BRIDGE_READ_FAILED")?;
        if input.len() > 1_048_576 {
            return Err("FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE".into());
        }
        let value: Value =
            serde_json::from_str(&input).map_err(|_| "FORGE_NATIVE_BRIDGE_JSON_INVALID")?;
        let operation = required(&value, "operation")?;
        let args = value.get("arguments").unwrap_or(&Value::Null);
        tauri::async_runtime::block_on(dispatch(&operation, args))
    })();
    let envelope = match result {
        Ok(data) => json!({ "ok": true, "data": data }),
        Err(error) => json!({ "ok": false, "error": error }),
    };
    println!("{envelope}");
    0
}

mod worker;
pub use worker::run_worker;

#[cfg(test)]
mod tests;
