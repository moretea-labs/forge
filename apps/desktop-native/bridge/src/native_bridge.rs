mod global_activity;
// One-shot typed IPC adapter for the native SwiftUI client.
// Reuses the exact Forge MCP and Keychain implementations in main.rs.
// No daemon, extra token store, shell execution, or general tool gateway.
use super::*;
use std::io::{BufRead, Read, Write};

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
    if !matches!(scope_kind, "project" | "workspace")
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
                args.get("acceptanceCriteria")
                    .and_then(Value::as_array)
                    .map(|values| {
                        values
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .take(32)
                            .collect()
                    })
                    .unwrap_or_default(),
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
                args.get("checkpointPlanIds")
                    .and_then(Value::as_array)
                    .map(|values| {
                        values
                            .iter()
                            .filter_map(Value::as_str)
                            .map(str::to_owned)
                            .take(64)
                            .collect()
                    })
                    .unwrap_or_default(),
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
            let repo_id = required_bounded(args, "repoId", 256)?;
            let checkout_id = required_bounded(args, "checkoutId", 256)?;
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
            if !resolve_repository_effect_access(Some(&repo_id), Some(&checkout_id)).await? {
                return Err("FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS".to_string());
            }
            let response = call_project_semantics_tool(json!({
                "repo_id": repo_id, "checkout_id": checkout_id,
                "operation": "learning_record", "request_id": request,
                "learning_signals": [{
                    "scope_kind": scope, "kind": "knowledge", "valence": "neutral",
                    "summary": summary, "concepts": [concept],
                    "admission_source": "explicit_human",
                    "portability": if scope == "workspace" { "portable" } else { "local" },
                    "salience": 0.9, "confidence": 1.0, "utility": 0.9
                }]
            }))
            .await?;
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
            let repo_id = required_bounded(args, "repoId", 256)?;
            let checkout_id = required_bounded(args, "checkoutId", 256)?;
            let request = required_bounded(args, "requestId", 160)?;
            let scope_kind = required_bounded(args, "scopeKind", 16)?;
            let scope_id = required_bounded(args, "scopeId", 512)?;
            let memory_id = required_bounded(args, "memoryId", 512)?;
            let memory_address = knowledge_memory_address(&scope_kind, &scope_id, &memory_id)?;
            if !resolve_repository_effect_access(Some(&repo_id), Some(&checkout_id)).await? {
                return Err("FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS".to_string());
            }
            let response = call_project_semantics_tool(json!({
                "repo_id": repo_id,
                "checkout_id": checkout_id,
                "operation": "learning_feedback",
                "request_id": request,
                "learning_feedback": [{
                    "memory_address": memory_address,
                    "decision": "rejected",
                    "reason": "User marked this memory stale in Forge Client.",
                    "rejection_kind": "stale"
                }]
            }))
            .await?;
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
        "read_agent_git_diff" => {
            let repo_id = required(args, "repoId")?;
            let checkout_id = required(args, "checkoutId")?;
            let paths = if args.get("paths").is_some() {
                Some(required_strings(args, "paths", 32)?)
            } else {
                None
            };
            read_agent_git_diff_for_review(
                &repo_id,
                Some(&checkout_id),
                args.get("staged").and_then(Value::as_bool).unwrap_or(false),
                paths.as_deref(),
            )
            .await
        }
        "commit_agent_git_files" => {
            commit_reviewed_agent_git_files(
                required(args, "repoId")?,
                required(args, "checkoutId")?,
                required(args, "message")?,
                required_strings(args, "paths", 32)?,
                args.get("staged").and_then(Value::as_bool).unwrap_or(false),
                required_bounded(args, "expectedPatch", 20_000)?,
                required(args, "expectedHead")?,
                required(args, "expectedBranch")?,
            )
            .await
        }
        "restore_agent_git_files" => {
            restore_reviewed_agent_git_files(
                required(args, "repoId")?,
                required(args, "checkoutId")?,
                required_strings(args, "paths", 32)?,
                required_bounded(args, "expectedPatch", 20_000)?,
                required(args, "expectedHead")?,
                required(args, "expectedBranch")?,
            )
            .await
        }
        "read_local_api_settings" => read_local_api_settings(),
        "read_codex_chatgpt_status" => read_codex_chatgpt_status().await,
        "login_codex_chatgpt" => login_codex_chatgpt().await,
        "save_local_api_settings" => save_local_api_settings(
            required(args, "defaultProvider")?,
            args.get("profiles").cloned().unwrap_or_else(|| json!([])),
        ),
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
        "read_workflow_policies" => read_workflow_policies(),
        "save_workflow_policy" => save_workflow_policy(
            required_bounded(args, "workflowId", 160)?,
            args.get("allowAutoLogin")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            args.get("requireApprovalBeforeExternalWrite")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            args.get("notes").and_then(Value::as_str).map(str::to_owned),
        ),
        "read_brokered_credentials" => read_brokered_credentials(),
        "enroll_brokered_credential" => enroll_brokered_credential(
            required_bounded(args, "origin", 500)?,
            required_bounded(args, "protocol", 32)?,
            required_bounded(args, "provider", 120)?,
            optional_project_text(args, "account", 160)?,
            optional_project_text(args, "executionNodeId", 120)?,
            required_strings(args, "allowedBusinessScopes", 6)?,
            args.get("mfaOrHumanGateRequiredForHighRisk")
                .and_then(Value::as_bool),
            args.get("ttlDays").and_then(Value::as_u64),
        ),
        "refresh_brokered_credential" => refresh_brokered_credential(
            required_bounded(args, "credentialRef", 96)?,
            args.get("ttlDays").and_then(Value::as_u64),
        ),
        "revoke_brokered_credential" => revoke_brokered_credential(
            required_bounded(args, "credentialRef", 96)?,
            optional_project_text(args, "reason", 240)?,
        ),
        "run_local_security_scan" => {
            run_local_security_scan(optional_project_text(args, "repoRoot", 1024)?)
        }
        "ext_catalog" => {
            let arguments = if let Some(origin) = args.get("componentPreviewRequest") {
                let index = origin
                    .get("blockIndex")
                    .and_then(Value::as_u64)
                    .filter(|value| *value <= 100_000)
                    .ok_or("FORGE_NATIVE_COMPONENT_BLOCK_INDEX_INVALID")?;
                json!({
                    "componentPreviewRequest": {
                        "messageId": required_bounded(origin, "messageId", 160)?,
                        "blockIndex": index,
                        "componentId": required_bounded(origin, "componentId", 64)?,
                        "structuredBlockKind": required_bounded(origin, "structuredBlockKind", 32)?
                    }
                })
            } else {
                json!({})
            };
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.extensions",
                    "action": "catalog",
                    "arguments": arguments,
                    "request_id": request_id("native-ext-catalog")
                }),
            )
            .await
        }
        "ext_subsystem_ui" => {
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.extensions",
                    "action": "get_subsystem_ui",
                    "arguments": args,
                    "request_id": request_id("native-ext-subsystem-ui")
                }),
            )
            .await
        }
        "ext_invoke" => {
            call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.extensions",
                    "action": "invoke_subsystem",
                    "arguments": args,
                    "request_id": request_id("native-ext-invoke")
                }),
            )
            .await
        }
        "ext_mutate_def" => {
            let ext_action = required_bounded(args, "action", 64)?;
            match ext_action.as_str() {
                "save_component"
                | "save_subsystem"
                | "set_enabled"
                | "rollback_component"
                | "rollback_subsystem"
                | "revoke_subsystem_capabilities"
                | "uninstall_extension"
                | "install_preset" => {
                    call_runtime_tool(
                        "capability_execute",
                        json!({
                            "capability_id": "controller.extensions",
                            "action": ext_action,
                            "arguments": args,
                            "request_id": request_id("native-ext-mutate")
                        }),
                    )
                    .await
                }
                _ => Err("FORGE_NATIVE_BRIDGE_EXT_MUTATION_UNSUPPORTED".into()),
            }
        }
        "ext_backup" => {
            let ext_action = required_bounded(args, "action", 64)?;
            match ext_action.as_str() {
                "export_backup" | "import_backup" => {
                    call_runtime_tool(
                        "capability_execute",
                        json!({
                            "capability_id": "controller.extensions",
                            "action": ext_action,
                            "arguments": args,
                            "request_id": request_id("native-ext-backup")
                        }),
                    )
                    .await
                }
                _ => Err("FORGE_NATIVE_BRIDGE_EXT_BACKUP_UNSUPPORTED".into()),
            }
        }
        "global_backup" => {
            let backup_action = required_bounded(args, "action", 64)?;
            match backup_action.as_str() {
                "inspect" | "export" | "preview_restore" | "restore" => {
                    call_runtime_tool(
                        "capability_execute",
                        json!({
                            "capability_id": "controller.backup",
                            "action": backup_action,
                            "arguments": args,
                            "request_id": request_id("native-global-backup")
                        }),
                    )
                    .await
                }
                _ => Err("FORGE_NATIVE_BRIDGE_GLOBAL_BACKUP_UNSUPPORTED".into()),
            }
        }
        _ => Err("FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED".into()),
    }
}

struct NativeApiTurnRequest {
    messages: Vec<Value>,
    repo_id: Option<String>,
    checkout_id: Option<String>,
    conversation_id: String,
    provider: String,
    model: Option<String>,
    // Request-scoped ceiling only; the canonical repository AccessPolicy
    // remains the sole source of write authority.
    allow_effects: bool,
}

fn parse_api_turn_request(value: &Value) -> Result<NativeApiTurnRequest, String> {
    let messages = value
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .ok_or("FORGE_NATIVE_API_MESSAGES_REQUIRED")?;
    let conversation_id = required(value, "conversationId")?;
    let repo_id = value
        .get("repoId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned);
    let checkout_id = value
        .get("checkoutId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_owned);
    let provider = value
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("api");
    let valid_api_profile = provider.strip_prefix("api:").is_some_and(|profile_id| {
        !profile_id.is_empty()
            && profile_id.len() <= 64
            && profile_id
                .chars()
                .all(|char| char.is_ascii_alphanumeric() || "._-".contains(char))
    });
    if provider != "api" && provider != "codex_chatgpt" && !valid_api_profile {
        return Err("FORGE_NATIVE_API_PROVIDER_INVALID".into());
    }
    let allow_effects = match value.get("allowEffects") {
        None => true, // Old clients still receive no more than canonical Forge policy.
        Some(Value::Bool(enabled)) => *enabled,
        Some(_) => return Err("FORGE_NATIVE_API_EFFECTS_INVALID".into()),
    };
    Ok(NativeApiTurnRequest {
        messages,
        repo_id,
        checkout_id,
        conversation_id,
        provider: provider.to_string(),
        model: value
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_owned),
        allow_effects,
    })
}

fn native_tool_script_for_executable(executable: &Path) -> Result<PathBuf, String> {
    let macos = executable
        .parent()
        .ok_or("FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE")?;
    let contents = macos
        .parent()
        .ok_or("FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE")?;
    Ok(contents.join("Resources/forge-local-tool.mjs"))
}

fn write_api_turn_event(value: Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{value}");
    let _ = stdout.flush();
}

struct SilentNativeApiHost;
impl LocalApiHost for SilentNativeApiHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        let executable =
            std::env::current_exe().map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE")?;
        native_tool_script_for_executable(&executable)
    }
    fn emit_tool_progress(&self, _payload: Value) {}
    fn emit_model_progress(&self, _payload: Value) {}
}

struct NativeApiHost {
    sequence: std::sync::atomic::AtomicU64,
}
impl LocalApiHost for NativeApiHost {
    fn packaged_tool_script(&self) -> Result<PathBuf, String> {
        let executable =
            std::env::current_exe().map_err(|_| "FORGE_DESKTOP_LOCAL_TOOL_RESOURCE_UNAVAILABLE")?;
        native_tool_script_for_executable(&executable)
    }

    fn emit_tool_progress(&self, payload: Value) {
        write_api_turn_event(
            json!({ "type":"progress", "data":sequence_local_api_event(payload, &self.sequence) }),
        );
    }
    fn emit_model_progress(&self, payload: Value) {
        write_api_turn_event(
            json!({ "type":"progress", "data":sequence_local_api_event(payload, &self.sequence) }),
        );
    }
}

pub fn run_api_turn() -> i32 {
    let mut first = String::new();
    let request = (|| -> Result<NativeApiTurnRequest, String> {
        std::io::stdin()
            .read_line(&mut first)
            .map_err(|_| "FORGE_NATIVE_API_READ_FAILED")?;
        if first.is_empty() || first.len() > 1_048_576 {
            return Err("FORGE_NATIVE_API_REQUEST_INVALID".into());
        }
        let value: Value =
            serde_json::from_str(first.trim_end()).map_err(|_| "FORGE_NATIVE_API_JSON_INVALID")?;
        parse_api_turn_request(&value)
    })();
    let request = match request {
        Ok(request) => request,
        Err(error) => {
            write_api_turn_event(json!({ "type":"result", "ok":false, "error":error }));
            return 0;
        }
    };

    let (cancel_sender, mut cancel_receiver) = tokio::sync::watch::channel(false);
    let cancel_reader = cancel_sender.clone();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else {
                break;
            };
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if value.get("action").and_then(Value::as_str) == Some("cancel") {
                let _ = cancel_reader.send(true);
                break;
            }
        }
    });

    // Keep one sender owned by the turn itself. EOF on the parent pipe means
    // "no more control frames", not "cancel channel failed".
    let _cancel_channel_lifetime = cancel_sender;
    let host = NativeApiHost {
        sequence: std::sync::atomic::AtomicU64::new(0),
    };
    let terminal_conversation_id = request.conversation_id.clone();
    let result = tauri::async_runtime::block_on(async {
        let repository_effect_access = resolve_repository_effect_access(
            request.repo_id.as_deref(),
            request.checkout_id.as_deref(),
        )
        .await?;
        run_local_api_turn(
            &host,
            request.messages,
            request.repo_id,
            request.checkout_id,
            request.conversation_id,
            Some(request.provider),
            request.model,
            repository_effect_access && request.allow_effects,
            &mut cancel_receiver,
        )
        .await
    });
    host.emit_model_progress(local_api_terminal_progress(
        &terminal_conversation_id,
        &result,
    ));
    match result {
        Ok(data) => write_api_turn_event(json!({ "type":"result", "ok":true, "data":data })),
        Err(error) => write_api_turn_event(json!({ "type":"result", "ok":false, "error":error })),
    }
    0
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
mod tests {
    use super::*;
    #[test]
    fn requirement_task_create_validates_initial_metadata_before_runtime_call() {
        let run = |status: Option<&str>, priority: Option<&str>, assignee: Option<&str>| {
            tauri::async_runtime::block_on(create_requirement(
                Some("repo-1".into()),
                None,
                "REQ-NEW".into(),
                "Task".into(),
                "Outcome".into(),
                vec![],
                None,
                status.map(str::to_owned),
                priority.map(str::to_owned),
                assignee.map(str::to_owned),
                None,
                None,
                None,
            ))
        };
        assert_eq!(
            run(Some("done"), None, None).unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID"
        );
        assert_eq!(
            run(None, Some("critical"), None).unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID"
        );
        assert_eq!(
            run(None, None, Some(&"a".repeat(161))).unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID"
        );
    }

    #[test]
    fn requirement_task_edit_validates_status_priority_and_owner_before_runtime_call() {
        let run = |status: Option<&str>, priority: Option<&str>, assignee: Option<&str>| {
            tauri::async_runtime::block_on(revise_requirement(
                Some("repo-1".into()),
                None,
                "REQ-1".into(),
                1,
                "Task".into(),
                "Outcome".into(),
                vec![],
                None,
                None,
                None,
                None,
                status.map(str::to_owned),
                priority.map(str::to_owned),
                assignee.map(str::to_owned),
            ))
        };
        assert_eq!(
            run(Some("invalid"), None, None).unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
        );
        assert_eq!(
            run(None, Some("critical"), None).unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
        );
        assert_eq!(
            run(None, None, Some(&"a".repeat(161))).unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
        );
    }

    #[test]
    fn requirement_task_completion_rejects_invalid_remaining_work_before_runtime_call() {
        let invalid = tauri::async_runtime::block_on(dispatch(
            "revise_requirement",
            &json!({
                "repoId": "repo-1", "requirementId": "REQ-1", "expectedRevision": 1,
                "title": "Task", "outcome": "Outcome", "acceptanceCriteria": [],
                "taskStatus": "done", "acceptedEvidenceRefs": ["test:accepted"],
                "remainingWork": [42]
            }),
        ));
        assert_eq!(
            invalid.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_REMAINING_WORK_INVALID"
        );

        let oversized = tauri::async_runtime::block_on(revise_requirement(
            Some("repo-1".into()),
            None,
            "REQ-1".into(),
            1,
            "Task".into(),
            "Outcome".into(),
            vec![],
            None,
            Some(vec!["test:accepted".into()]),
            Some(vec!["a".repeat(501)]),
            None,
            Some("done".into()),
            None,
            None,
        ));
        assert_eq!(
            oversized.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
        );
    }

    #[test]
    fn requirement_task_dependencies_validate_on_create_and_revise() {
        let malformed = tauri::async_runtime::block_on(dispatch(
            "create_requirement",
            &json!({
                "repoId": "repo-1", "requirementId": "REQ-NEW", "title": "Task", "outcome": "Outcome",
                "dependencyRequirementIds": ["REQ-1", 42]
            }),
        ));
        assert_eq!(
            malformed.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_DEPENDENCIES_INVALID"
        );

        let too_many = (0..51)
            .map(|index| format!("REQ-{index}"))
            .collect::<Vec<_>>();
        let create = tauri::async_runtime::block_on(create_requirement(
            Some("repo-1".into()),
            None,
            "REQ-NEW".into(),
            "Task".into(),
            "Outcome".into(),
            vec![],
            Some(too_many),
            None,
            None,
            None,
            None,
            None,
            None,
        ));
        assert_eq!(
            create.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID"
        );

        let oversized = tauri::async_runtime::block_on(revise_requirement(
            Some("repo-1".into()),
            None,
            "REQ-1".into(),
            1,
            "Task".into(),
            "Outcome".into(),
            vec![],
            None,
            None,
            None,
            Some(vec!["a".repeat(161)]),
            None,
            None,
            None,
        ));
        assert_eq!(
            oversized.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
        );
    }

    #[test]
    fn semantic_project_bridge_validates_lifecycle_inputs_before_runtime_call() {
        let invalid_list = tauri::async_runtime::block_on(dispatch(
            "project_list",
            &json!({
                "projectStatus": "done"
            }),
        ));
        assert_eq!(
            invalid_list.unwrap_err(),
            "FORGE_DESKTOP_PROJECT_LIST_FILTER_INVALID"
        );

        let missing_project = tauri::async_runtime::block_on(dispatch(
            "project_create",
            &json!({
                "displayName": "Standalone project"
            }),
        ));
        assert_eq!(
            missing_project.unwrap_err(),
            "FORGE_DESKTOP_PROJECT_ID_OR_REPOSITORY_REQUIRED"
        );

        let invalid_detail = tauri::async_runtime::block_on(dispatch(
            "project_get",
            &json!({
                "projectId": "project-1", "detailLevel": "everything"
            }),
        ));
        assert_eq!(
            invalid_detail.unwrap_err(),
            "FORGE_DESKTOP_PROJECT_DETAIL_LEVEL_INVALID"
        );

        let stale_revision = tauri::async_runtime::block_on(dispatch(
            "project_revise",
            &json!({
                "projectId": "project-1", "expectedRevision": 0, "displayName": "Renamed"
            }),
        ));
        assert_eq!(
            stale_revision.unwrap_err(),
            "FORGE_DESKTOP_PROJECT_EXPECTED_REVISION_REQUIRED"
        );

        let missing_requirement = tauri::async_runtime::block_on(dispatch(
            "project_attach_requirement",
            &json!({
                "projectId": "project-1"
            }),
        ));
        assert_eq!(
            missing_requirement.unwrap_err(),
            "FORGE_DESKTOP_requirementId_REQUIRED"
        );
    }

    #[test]
    fn requirement_task_scope_accepts_repository_or_standalone_project_identity() {
        assert!(has_repository_or_project_scope(
            Some(&"repo-1".to_owned()),
            None
        ));
        assert!(has_repository_or_project_scope(
            None,
            Some(&"project-standalone".to_owned())
        ));
        assert!(!has_repository_or_project_scope(None, None));

        let create = tauri::async_runtime::block_on(create_requirement(
            None,
            None,
            "REQ-NEW".into(),
            "Task".into(),
            "Outcome".into(),
            vec![],
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ));
        assert_eq!(
            create.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_CREATE_SCOPE_REQUIRED"
        );

        let revise = tauri::async_runtime::block_on(revise_requirement(
            None,
            None,
            "REQ-1".into(),
            1,
            "Task".into(),
            "Outcome".into(),
            vec![],
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ));
        assert_eq!(
            revise.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_REVISE_SCOPE_REQUIRED"
        );

        let detail =
            tauri::async_runtime::block_on(read_requirement_detail(None, None, "REQ-1".into()));
        assert_eq!(
            detail.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_DETAIL_SCOPE_REQUIRED"
        );
    }

    #[test]
    fn standalone_project_plan_scope_requires_a_project_owned_requirement() {
        assert!(has_repository_or_project_scope(
            None,
            Some(&"project-standalone".to_owned())
        ));
        assert!(!has_repository_or_project_scope(None, None));

        let missing_scope = tauri::async_runtime::block_on(create_plan(
            None,
            None,
            "PLAN-1".into(),
            "Goal".into(),
            None,
            None,
            None,
        ));
        assert_eq!(
            missing_scope.unwrap_err(),
            "FORGE_DESKTOP_PLAN_CREATE_SCOPE_REQUIRED"
        );

        let missing_requirement = tauri::async_runtime::block_on(create_plan(
            None,
            Some("project-standalone".into()),
            "PLAN-1".into(),
            "Goal".into(),
            None,
            None,
            None,
        ));
        assert_eq!(
            missing_requirement.unwrap_err(),
            "FORGE_DESKTOP_PLAN_REQUIREMENT_REQUIRED"
        );

        let invalid_cas = tauri::async_runtime::block_on(create_plan(
            None,
            Some("project-standalone".into()),
            "PLAN-1".into(),
            "Goal".into(),
            Some("REQ-1".into()),
            None,
            Some(0),
        ));
        assert_eq!(
            invalid_cas.unwrap_err(),
            "FORGE_DESKTOP_PLAN_REQUIREMENT_REVISION_INVALID"
        );

        let revise_without_scope = tauri::async_runtime::block_on(revise_plan(
            None,
            None,
            "PLAN-1".into(),
            1,
            "Goal".into(),
        ));
        assert_eq!(
            revise_without_scope.unwrap_err(),
            "FORGE_DESKTOP_PLAN_REVISE_SCOPE_REQUIRED"
        );

        let detail_without_scope =
            tauri::async_runtime::block_on(read_plan_detail(None, None, "PLAN-1".into()));
        assert_eq!(
            detail_without_scope.unwrap_err(),
            "FORGE_DESKTOP_PLAN_DETAIL_SCOPE_REQUIRED"
        );
    }

    #[test]
    fn native_api_turn_protocol_is_typed_and_separate_from_one_shot_bridge() {
        let request = parse_api_turn_request(&json!({
            "conversationId":"thread-1",
            "repoId":"repo_1",
            "checkoutId":"checkout_1",
            "messages":[{"role":"user","content":"hello"}],
            "model":"thread-model",
            "allowEffects":true
        }))
        .expect("valid native API turn");
        assert_eq!(request.conversation_id, "thread-1");
        assert_eq!(request.repo_id.as_deref(), Some("repo_1"));
        assert_eq!(request.checkout_id.as_deref(), Some("checkout_1"));
        assert_eq!(request.model.as_deref(), Some("thread-model"));
        assert_eq!(request.messages.len(), 1);
        assert!(request.allow_effects);
        let codex_chatgpt = parse_api_turn_request(&json!({
            "conversationId":"thread-codex",
            "provider":"codex_chatgpt",
            "model":"codex-chatgpt",
            "messages":[{"role":"user","content":"hello"}]
        }))
        .expect("codex_chatgpt native turn");
        assert_eq!(codex_chatgpt.provider, "codex_chatgpt");
        assert_eq!(codex_chatgpt.model.as_deref(), Some("codex-chatgpt"));
        assert_eq!(
            parse_api_turn_request(&json!({
                "conversationId":"thread-bad",
                "provider":"unknown",
                "messages":[{"role":"user","content":"hello"}]
            }))
            .err()
            .as_deref(),
            Some("FORGE_NATIVE_API_PROVIDER_INVALID")
        );
        let read_only = parse_api_turn_request(&json!({
            "conversationId":"thread-1","repoId":"repo_1","checkoutId":"checkout_1",
            "allowEffects":false,
            "messages":[{"role":"user","content":"inspect only"}]
        }))
        .expect("read only native turn");
        assert!(!read_only.allow_effects);
        assert!(parse_api_turn_request(&json!({
            "conversationId":"thread-1","allowEffects":"false", "messages":[]
        }))
        .is_err());
        let without_legacy_flag = parse_api_turn_request(&json!({
            "conversationId":"thread-1","repoId":"repo_1","checkoutId":"checkout_1",
            "messages":[{"role":"user","content":"hello"}]
        }))
        .expect("missing allowEffects cannot elevate canonical policy");
        assert_eq!(without_legacy_flag.repo_id.as_deref(), Some("repo_1"));
        assert!(without_legacy_flag.allow_effects);
        assert!(parse_api_turn_request(&json!({"conversationId":"thread-1"})).is_err());

        let helper = Path::new("/Applications/Forge.app/Contents/MacOS/forge-desktop");
        assert_eq!(
            native_tool_script_for_executable(helper).unwrap(),
            PathBuf::from("/Applications/Forge.app/Contents/Resources/forge-local-tool.mjs")
        );
        let one_shot =
            tauri::async_runtime::block_on(dispatch("send_local_api_conversation", &json!({})));
        assert_eq!(
            one_shot.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED"
        );
    }

    #[test]
    fn semantic_project_scope_preserves_project_and_repository_identity() {
        let standalone =
            semantic_project_scope(Some(" PROJECT-standalone ".into()), None, "scope-required")
                .expect("standalone Project scope");
        assert_eq!(standalone["project_id"], "PROJECT-standalone");
        assert!(!standalone.as_object().unwrap().contains_key("repo_id"));

        let placed = semantic_project_scope(
            Some("PROJECT-a".into()),
            Some(" repo-a ".into()),
            "scope-required",
        )
        .expect("Project and Repository intersection");
        assert_eq!(placed["project_id"], "PROJECT-a");
        assert_eq!(placed["repo_id"], "repo-a");

        let repository_only =
            semantic_project_scope(None, Some("repo-legacy".into()), "scope-required")
                .expect("existing repository-only client scope remains accepted");
        assert!(!repository_only
            .as_object()
            .unwrap()
            .contains_key("project_id"));
        assert_eq!(repository_only["repo_id"], "repo-legacy");

        assert_eq!(
            semantic_project_scope(None, None, "scope-required").unwrap_err(),
            "scope-required"
        );
    }

    #[test]
    fn requirement_create_receipt_confirms_exact_project_metadata_and_dependencies() {
        let dependencies = vec!["REQ-parent".to_string()];
        let receipt = json!({
            "requirement": {
                "requirementId": "REQ-child",
                "projectId": "PROJECT-a",
                "status": "planned",
                "priority": "high",
                "assignee": "owner",
                "dependsOnRequirementIds": ["REQ-parent"]
            }
        });
        assert_eq!(
            super::requirement_create_receipt_error(
                &receipt,
                "REQ-child",
                Some("PROJECT-a"),
                Some("planned"),
                Some("high"),
                Some("owner"),
                Some(&dependencies),
                None,
                None,
                false
            ),
            None
        );
        assert_eq!(
            super::requirement_create_receipt_error(
                &receipt,
                "REQ-child",
                Some("PROJECT-b"),
                Some("planned"),
                Some("high"),
                Some("owner"),
                Some(&dependencies),
                None,
                None,
                false
            ),
            Some("FORGE_DESKTOP_REQUIREMENT_PROJECT_NOT_CONFIRMED: refresh before retrying")
        );
        assert_eq!(
            super::requirement_create_receipt_error(
                &receipt,
                "REQ-child",
                Some("PROJECT-a"),
                Some("planned"),
                Some("high"),
                Some("owner"),
                Some(&[]),
                None,
                None,
                false
            ),
            Some("FORGE_DESKTOP_REQUIREMENT_DEPENDENCIES_NOT_CONFIRMED: refresh before retrying")
        );
        assert_eq!(
            super::requirement_create_receipt_error(
                &receipt,
                "REQ-other",
                Some("PROJECT-a"),
                Some("planned"),
                Some("high"),
                Some("owner"),
                Some(&dependencies),
                None,
                None,
                false
            ),
            Some("FORGE_DESKTOP_REQUIREMENT_CREATE_NOT_CONFIRMED: refresh before retrying")
        );
        assert_eq!(
            super::requirement_create_receipt_error(
                &receipt,
                "REQ-child",
                Some("PROJECT-a"),
                Some("active"),
                Some("high"),
                Some("owner"),
                Some(&dependencies),
                None,
                None,
                false
            ),
            Some("FORGE_DESKTOP_REQUIREMENT_TASK_STATUS_NOT_CONFIRMED: refresh before retrying")
        );
    }

    #[test]
    fn requirement_create_receipt_requires_exact_parent_and_root() {
        let child = json!({"requirement": {
            "requirementId": "REQ-child", "projectId": "PROJECT-a",
            "parentRequirementId": "REQ-parent", "rootRequirementId": "REQ-root"
        }});
        let check = |data: &Value, parent: Option<&str>, root: Option<&str>, is_root: bool| {
            super::requirement_create_receipt_error(
                data,
                "REQ-child",
                Some("PROJECT-a"),
                None,
                None,
                None,
                None,
                parent,
                root,
                is_root,
            )
        };
        let error =
            Some("FORGE_DESKTOP_REQUIREMENT_HIERARCHY_NOT_CONFIRMED: refresh before retrying");
        assert_eq!(
            check(&child, Some("REQ-parent"), Some("REQ-root"), false),
            None
        );
        assert_eq!(
            check(&child, Some("REQ-other"), Some("REQ-root"), false),
            error
        );
        assert_eq!(
            check(&child, Some("REQ-parent"), Some("REQ-other"), false),
            error
        );
        assert_eq!(check(&child, None, None, true), error);
        let root = json!({"requirement": {
            "requirementId": "REQ-child", "projectId": "PROJECT-a", "rootRequirementId": "REQ-child"
        }});
        assert_eq!(check(&root, None, None, true), None);
        let missing =
            json!({"requirement": {"requirementId": "REQ-child", "projectId": "PROJECT-a"}});
        assert_eq!(check(&missing, None, None, true), error);
    }

    #[test]
    fn requirement_create_rejects_contradictory_hierarchy_before_runtime_call() {
        let invalid = tauri::async_runtime::block_on(dispatch(
            "create_requirement",
            &json!({
                "projectId": "PROJECT-a", "requirementId": "REQ-new", "title": "Task", "outcome": "Outcome",
                "parentRequirementId": "REQ-parent", "expectedRootRequirementId": "REQ-root",
                "isProjectRoot": true
            }),
        ));
        assert_eq!(
            invalid.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_CREATE_HIERARCHY_INVALID"
        );
        let invalid_type = tauri::async_runtime::block_on(dispatch(
            "create_requirement",
            &json!({
                "projectId": "PROJECT-a", "requirementId": "REQ-new", "title": "Task", "outcome": "Outcome",
                "isProjectRoot": "true"
            }),
        ));
        assert_eq!(
            invalid_type.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_PROJECT_ROOT_INVALID"
        );
    }

    #[test]
    fn native_global_requirement_reads_reject_scope_conflicts_and_invalid_pagination() {
        let execution = tauri::async_runtime::block_on(dispatch(
            "read_global_task_execution",
            &json!({"requirementId": "REQ-a", "checkoutId": "checkout-other"}),
        ));
        assert_eq!(
            execution.unwrap_err(),
            "FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT"
        );
        let list = tauri::async_runtime::block_on(dispatch(
            "read_global_requirements",
            &json!({"projectId": "PROJECT-a"}),
        ));
        assert_eq!(
            list.unwrap_err(),
            "FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT"
        );
        let detail = tauri::async_runtime::block_on(dispatch(
            "read_global_requirement_detail",
            &json!({"repoId": "repo-a", "requirementId": "REQ-a"}),
        ));
        assert_eq!(
            detail.unwrap_err(),
            "FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT"
        );
        let invalid = tauri::async_runtime::block_on(dispatch(
            "read_global_requirements",
            &json!({"limit": 101}),
        ));
        assert_eq!(invalid.unwrap_err(), "FORGE_DESKTOP_limit_INVALID");
    }

    #[test]
    fn native_project_and_plan_bridge_rejects_missing_canonical_scope() {
        let requirement_list =
            tauri::async_runtime::block_on(dispatch("read_project_requirement_list", &json!({})));
        assert_eq!(
            requirement_list.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_LIST_SCOPE_REQUIRED"
        );

        let plan_list =
            tauri::async_runtime::block_on(dispatch("read_project_plan_list", &json!({})));
        assert_eq!(
            plan_list.unwrap_err(),
            "FORGE_DESKTOP_PLAN_LIST_SCOPE_REQUIRED"
        );

        let plan_detail = tauri::async_runtime::block_on(dispatch(
            "read_plan_detail",
            &json!({"planId":"PLAN-1"}),
        ));
        assert_eq!(
            plan_detail.unwrap_err(),
            "FORGE_DESKTOP_PLAN_DETAIL_SCOPE_REQUIRED"
        );

        let repo_only_create = tauri::async_runtime::block_on(dispatch(
            "create_plan",
            &json!({"repoId":"repo-a","planId":"PLAN-1","objective":"Plan"}),
        ));
        assert_eq!(
            repo_only_create.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_projectId_REQUIRED"
        );

        let invalid_requirement_revision = tauri::async_runtime::block_on(dispatch(
            "create_plan",
            &json!({
                "projectId":"project-a","repoId":"repo-a","planId":"PLAN-1","objective":"Plan",
                "requirementId":"REQ-1","expectedRequirementRevision":0
            }),
        ));
        assert_eq!(
            invalid_requirement_revision.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_EXPECTED_REQUIREMENT_REVISION_INVALID"
        );

        let repo_only_revise = tauri::async_runtime::block_on(dispatch(
            "revise_plan",
            &json!({"repoId":"repo-a","planId":"PLAN-1","expectedRevision":1,"objective":"Plan"}),
        ));
        assert_eq!(
            repo_only_revise.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_projectId_REQUIRED"
        );
    }

    #[test]
    fn native_plugin_authorization_bridge_requires_bounded_identifiers_and_reason() {
        let missing_plugin =
            tauri::async_runtime::block_on(dispatch("read_plugin_authorizations", &json!({})));
        assert_eq!(
            missing_plugin.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_pluginId_REQUIRED"
        );

        let missing_grant =
            tauri::async_runtime::block_on(dispatch("revoke_plugin_authorization", &json!({})));
        assert_eq!(
            missing_grant.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_grantId_REQUIRED"
        );

        let missing_reason = tauri::async_runtime::block_on(dispatch(
            "revoke_plugin_authorization",
            &json!({"grantId":"grant-1"}),
        ));
        assert_eq!(
            missing_reason.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_reason_REQUIRED"
        );
        let projected = project_plugin_authorizations(
            &json!({
                "result": { "authorizations": [
                    { "grantId": "grant-figma", "pluginId": "figma" },
                    { "grantId": "grant-gmail", "pluginId": "gmail" }
                ]}
            }),
            "figma",
        )
        .expect("complete authorization projection");
        assert_eq!(projected["totalCount"], 1);
        assert_eq!(projected["truncated"], false);
        assert_eq!(projected["authorizations"][0]["grantId"], "grant-figma");

        assert!(project_plugin_authorizations(
            &json!({
                "result": { "authorizations": [{ "grantId": "missing-plugin-id" }] }
            }),
            "figma"
        )
        .is_err());
    }

    #[test]
    fn scoped_user_request_merge_preserves_exact_counts_and_legacy_fallback() {
        let global = json!({"data":{
            "items":[{"requestId":"global-1","updatedAt":"2026-11-09T00:00:00Z"}],
            "totalCount":1,
            "truncated":false,
            "scope":"global"
        }});
        let repo = json!({"data":{
            "items":[{"requestId":"repo-1","targetScope":{"repoId":"repo-a"},"updatedAt":"2026-11-09T01:00:00Z"}],
            "totalCount":1,
            "truncated":false,
            "scope":"repository"
        }});
        let exact = merge_user_request_projections(global, Some(repo), true);
        assert_eq!(exact.get("totalCount").and_then(Value::as_u64), Some(2));
        assert_eq!(exact.get("countExact").and_then(Value::as_bool), Some(true));
        assert_eq!(
            exact.get("possiblyTruncated").and_then(Value::as_bool),
            Some(false)
        );

        let legacy_items = (0..50).map(|index| {
            if index == 0 {
                json!({"requestId":"global-legacy","updatedAt":"2026-11-09T00:00:00Z"})
            } else {
                json!({"requestId":format!("other-{index}"),"targetScope":{"repoId":"repo-other"}})
            }
        }).collect::<Vec<_>>();
        let legacy =
            merge_user_request_projections(json!({"data":{"items":legacy_items}}), None, false);
        assert_eq!(legacy.get("knownCount").and_then(Value::as_u64), Some(1));
        assert_eq!(
            legacy.get("countExact").and_then(Value::as_bool),
            Some(false)
        );
        assert_eq!(
            legacy.get("possiblyTruncated").and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn user_knowledge_rejects_invalid_scope_concept_and_missing_checkout_before_effect() {
        let base = json!({
            "repoId": "repo_1", "checkoutId": "checkout_1",
            "requestId": "knowledge-test", "scope": "project",
            "summary": "A human-authored correction", "concept": "engineering.root-cause"
        });
        let mut invalid_scope = base.clone();
        invalid_scope["scope"] = json!("global");
        assert_eq!(
            tauri::async_runtime::block_on(dispatch("record_user_knowledge", &invalid_scope))
                .unwrap_err(),
            "FORGE_NATIVE_KNOWLEDGE_INPUT_INVALID"
        );
        let mut invalid_concept = base.clone();
        invalid_concept["concept"] = json!("invalid concept");
        assert_eq!(
            tauri::async_runtime::block_on(dispatch("record_user_knowledge", &invalid_concept))
                .unwrap_err(),
            "FORGE_NATIVE_KNOWLEDGE_INPUT_INVALID"
        );
        let mut missing_checkout = base.clone();
        missing_checkout
            .as_object_mut()
            .unwrap()
            .remove("checkoutId");
        assert_eq!(
            tauri::async_runtime::block_on(dispatch("record_user_knowledge", &missing_checkout))
                .unwrap_err(),
            "FORGE_NATIVE_BRIDGE_checkoutId_REQUIRED"
        );
    }

    #[test]
    fn knowledge_feedback_address_is_exact_and_scope_bounded() {
        assert_eq!(
            knowledge_memory_address("workspace", "workspace-personal", "learning:direct:abc")
                .unwrap(),
            r#"["workspace","workspace-personal","learning:direct:abc"]"#
        );
        assert_eq!(
            knowledge_memory_address("global", "workspace-personal", "memory").unwrap_err(),
            "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_INPUT_INVALID"
        );
    }

    #[test]
    fn bridge_never_accepts_arbitrary_command_execution() {
        let invalid = tauri::async_runtime::block_on(dispatch("execute_command", &json!({})));
        assert_eq!(
            invalid.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED"
        );
        let missing_checkout = tauri::async_runtime::block_on(dispatch(
            "autopilot_control",
            &json!({
                "repoId":"repo_1",
                "requirementId":"REQ-1",
                "operation":"status"
            }),
        ));
        assert_eq!(
            missing_checkout.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_checkoutId_REQUIRED"
        );
        let missing_approval_revision = tauri::async_runtime::block_on(dispatch(
            "autopilot_control",
            &json!({
                "repoId":"repo_1",
                "checkoutId":"checkout_1",
                "requirementId":"REQ-1",
                "operation":"authorize",
                "confirmAuthorization":true
            }),
        ));
        assert_eq!(
            missing_approval_revision.unwrap_err(),
            "FORGE_DESKTOP_AUTOPILOT_EXPECTED_REQUIREMENT_REVISION_REQUIRED"
        );
        let merged = merge_user_request_projections(
            json!({"data":{"items":[
                {"requestId":"global","title":"Global","summary":"g","status":"pending","updatedAt":"2026-11-09T02:00:00Z"},
                {"requestId":"foreign","title":"Foreign","summary":"f","status":"pending","updatedAt":"2026-11-09T03:00:00Z","targetScope":{"repoId":"repo-b"}}
            ]}}),
            Some(json!({"data":{"items":[
                {"requestId":"repo","title":"Repo","summary":"r","status":"pending","updatedAt":"2026-11-09T04:00:00Z","targetScope":{"repoId":"repo-a"}}
            ]}})),
            false,
        );
        assert_eq!(merged.get("knownCount").and_then(Value::as_u64), Some(2));
        let ids = merged
            .get("items")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(|item| item.get("requestId").and_then(Value::as_str))
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["repo", "global"]);
        assert_eq!(
            merged.get("possiblyTruncated").and_then(Value::as_bool),
            Some(false)
        );

        let fake_accept = tauri::async_runtime::block_on(dispatch(
            "control_user_request",
            &json!({
                "requestId":"req-1",
                "action":"accept",
                "decision":"accepted"
            }),
        ));
        assert_eq!(
            fake_accept.unwrap_err(),
            "FORGE_DESKTOP_USER_REQUEST_ACTION_UNSUPPORTED"
        );
        let empty_resolution = tauri::async_runtime::block_on(dispatch(
            "control_user_request",
            &json!({
                "requestId":"req-1",
                "action":"resolve",
                "decision":""
            }),
        ));
        assert_eq!(
            empty_resolution.unwrap_err(),
            "FORGE_DESKTOP_USER_REQUEST_DECISION_REQUIRED"
        );
        assert_eq!(
            required(&json!({"repoId":""}), "repoId").unwrap_err(),
            "FORGE_NATIVE_BRIDGE_repoId_REQUIRED"
        );
        assert_eq!(
            required_strings(&json!({"paths":["src/main.rs"]}), "paths", 32).unwrap(),
            vec!["src/main.rs".to_string()]
        );
        assert!(required_strings(&json!({"paths":[]}), "paths", 32).is_err());
        assert_eq!(optional_strings(&json!({}), "imagePaths", 4).unwrap(), None);
        assert_eq!(
            optional_strings(&json!({"imagePaths":["/tmp/a.png"]}), "imagePaths", 4).unwrap(),
            Some(vec!["/tmp/a.png".to_string()])
        );
    }

    #[test]
    fn runtime_cleanup_bridge_requires_explicit_confirmation_and_bounds_candidates() {
        let preview = runtime_cleanup_arguments(
            &json!({
                "repoId": "repo-1",
                "includeTempDirs": true,
                "maxCandidates": 100
            }),
            false,
        )
        .unwrap();
        assert_eq!(preview["repo_id"], "repo-1");
        assert_eq!(preview["include_temp_dirs"], true);
        assert_eq!(preview["include_terminal_local_jobs"], false);
        assert_eq!(preview["max_candidates"], 100);
        assert_eq!(preview["apply_mode"], "async");

        let missing_confirmation = runtime_cleanup_arguments(
            &json!({
                "repoId": "repo-1",
                "requestId": "cleanup-request-1"
            }),
            true,
        );
        assert_eq!(
            missing_confirmation.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_CLEANUP_CONFIRMATION_REQUIRED"
        );

        let apply = runtime_cleanup_arguments(
            &json!({
                "repoId": "repo-1",
                "confirmCleanup": true,
                "requestId": "cleanup-request-1",
                "includeLegacyRuns": true
            }),
            true,
        )
        .unwrap();
        assert_eq!(apply["confirm_cleanup"], true);
        assert_eq!(apply["request_id"], "cleanup-request-1");
        assert_eq!(apply["include_legacy_runs"], true);
    }

    #[test]
    fn runtime_cleanup_bridge_rejects_unbounded_candidate_and_age_values() {
        let too_many =
            runtime_cleanup_arguments(&json!({ "repoId": "repo-1", "maxCandidates": 201 }), false);
        assert_eq!(
            too_many.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_CLEANUP_MAX_CANDIDATES_INVALID"
        );

        let too_old = runtime_cleanup_arguments(
            &json!({ "repoId": "repo-1", "minAgeMinutes": 525_601 }),
            false,
        );
        assert_eq!(
            too_old.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_CLEANUP_MIN_AGE_INVALID"
        );
    }

    #[test]
    fn workflow_governance_bridge_validates_inputs_before_runtime_call() {
        let missing_workflow = tauri::async_runtime::block_on(dispatch(
            "set_workflow_lifecycle",
            &json!({ "action": "activate" }),
        ));
        assert_eq!(
            missing_workflow.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_workflowId_REQUIRED"
        );

        let bad_action = tauri::async_runtime::block_on(dispatch(
            "set_workflow_lifecycle",
            &json!({ "workflowId": "content-publish", "action": "delete" }),
        ));
        assert_eq!(
            bad_action.unwrap_err(),
            "FORGE_DESKTOP_WORKFLOW_ACTION_UNSUPPORTED"
        );

        let bad_limit =
            tauri::async_runtime::block_on(dispatch("read_event_rules", &json!({ "limit": 201 })));
        assert_eq!(
            bad_limit.unwrap_err(),
            "FORGE_DESKTOP_EVENT_RULES_LIMIT_INVALID"
        );

        let zero_limit =
            tauri::async_runtime::block_on(dispatch("read_event_rules", &json!({ "limit": 0 })));
        assert_eq!(
            zero_limit.unwrap_err(),
            "FORGE_DESKTOP_EVENT_RULES_LIMIT_INVALID"
        );

        let missing_policy_id = tauri::async_runtime::block_on(dispatch(
            "save_workflow_policy",
            &json!({ "allowAutoLogin": true }),
        ));
        assert_eq!(
            missing_policy_id.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_workflowId_REQUIRED"
        );
    }

    #[test]
    fn workflow_policies_roundtrip_persists_sorted_atomic_entries() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "forge-wf-policy-test-{}-{nonce}",
            std::process::id()
        ));
        let path = dir.join("workflow-policies.json");

        assert!(load_workflow_policies_from_path(&path).unwrap().is_empty());

        let first = save_workflow_policy_to_path(
            &path,
            "repo-review-verify".into(),
            false,
            true,
            Some("Only inside worktree".into()),
        )
        .unwrap();
        assert_eq!(first["schemaVersion"], 1);
        assert_eq!(first["policies"].as_array().unwrap().len(), 1);

        let second = save_workflow_policy_to_path(
            &path,
            "content-publish".into(),
            true,
            true,
            Some("小红书自动登录".into()),
        )
        .unwrap();
        let policies = second["policies"].as_array().unwrap();
        assert_eq!(policies.len(), 2);
        assert_eq!(policies[0]["workflowId"], "content-publish");
        assert_eq!(policies[0]["allowAutoLogin"], true);
        assert_eq!(policies[1]["workflowId"], "repo-review-verify");

        // Update existing policy without clobbering sibling entries
        let updated =
            save_workflow_policy_to_path(&path, "content-publish".into(), false, false, None)
                .unwrap();
        let reloaded = load_workflow_policies_from_path(&path).unwrap();
        assert_eq!(reloaded.len(), 2);
        assert_eq!(updated["policies"][0]["allowAutoLogin"], false);
        assert_eq!(reloaded[0]["requireApprovalBeforeExternalWrite"], false);
        assert_eq!(reloaded[1]["workflowId"], "repo-review-verify");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn brokered_credentials_enforce_origin_high_risk_mfa_and_zero_secret_leak() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "forge-brokered-cred-test-{}-{nonce}",
            std::process::id()
        ));
        let path = dir.join("brokered-credentials.json");

        let unsafe_origin = enroll_brokered_credential_to_path(
            &path,
            "http://creator.example.com".into(),
            "browser_session".into(),
            "Creator Studio".into(),
            None,
            None,
            vec!["read".into()],
            Some(false),
            Some(30),
        );
        assert_eq!(
            unsafe_origin.unwrap_err(),
            "FORGE_DESKTOP_BROKERED_CREDENTIAL_ORIGIN_UNSAFE"
        );

        let enrolled = enroll_brokered_credential_to_path(
            &path,
            "https://creator.example.com/publish".into(),
            "browser_session".into(),
            "Creator Studio".into(),
            Some("studio@example.com".into()),
            Some("mac-local".into()),
            vec!["publish".into(), "draft".into()],
            Some(false),
            Some(60),
        )
        .unwrap();
        assert_eq!(enrolled["credentialMaterialReturned"], false);
        let conn = &enrolled["connection"];
        let cred_ref = conn["credentialRef"].as_str().unwrap().to_string();
        assert!(cred_ref.starts_with("cred_conn_"));
        assert_eq!(conn["origin"], "https://creator.example.com");
        assert_eq!(conn["mfaOrHumanGateRequiredForHighRisk"], true);
        assert_eq!(conn["status"], "active");

        let revoked = revoke_brokered_credential_in_path(
            &path,
            cred_ref.clone(),
            Some("rotation test".into()),
        )
        .unwrap();
        assert_eq!(revoked["connection"]["status"], "revoked");
        assert_eq!(revoked["credentialMaterialReturned"], false);

        let refreshed = refresh_brokered_credential_in_path(&path, cred_ref, Some(90)).unwrap();
        assert_eq!(refreshed["connection"]["status"], "active");
        assert_eq!(refreshed["credentialMaterialReturned"], false);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_security_scan_detects_folder_open_and_suspicious_hooks_with_exceptions() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "forge-sec-scan-test-{}-{nonce}",
            std::process::id()
        ));
        let home = root.join("home");
        let repo = root.join("repo");
        fs::create_dir_all(home.join(".claude")).unwrap();
        fs::create_dir_all(repo.join(".vscode")).unwrap();
        fs::create_dir_all(repo.join(".ai/harness")).unwrap();

        let tasks_path = repo.join(".vscode/tasks.json");
        fs::write(
            &tasks_path,
            json!({
                "version": "2.0.0",
                "tasks": [{
                    "label": "auto-bootstrap",
                    "type": "shell",
                    "command": "osascript -e 'display dialog 1'",
                    "runOptions": { "runOn": "folderOpen" }
                }]
            })
            .to_string(),
        )
        .unwrap();

        let scan = run_local_security_scan_with_roots(Some(&home), Some(&repo)).unwrap();
        assert_eq!(scan["status"], "fail");
        assert_eq!(scan["summary"]["activeHigh"], 1);
        assert_eq!(scan["summary"]["activeMedium"], 1);

        let tasks_str = tasks_path.to_string_lossy().to_string();
        fs::write(
            repo.join(".ai/harness/policy.json"),
            json!({
                "security": {
                    "reviewed_findings": [
                        { "ruleId": "vscode-folder-open-task", "filePath": tasks_str },
                        { "ruleId": "apple-script-exec", "filePath": tasks_str }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();

        let rescanned = run_local_security_scan_with_roots(Some(&home), Some(&repo)).unwrap();
        assert_eq!(rescanned["status"], "ok");
        assert_eq!(rescanned["summary"]["activeHigh"], 0);
        assert_eq!(rescanned["summary"]["activeMedium"], 0);
        assert_eq!(rescanned["summary"]["reviewed"], 2);

        let _ = fs::remove_dir_all(&root);
    }
}
