use super::*;

pub(super) async fn run_bot_task_tool(tool_name: &str, arguments: Value) -> Result<Value, String> {
    match tool_name {
        "forge_task_list" => {
            let limit = arguments
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(20)
                .clamp(1, 50);
            let query = arguments
                .get("query")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let mut list_args = json!({
                "limit": limit,
                "offset": 0,
                "sort_by": "updated_at",
                "sort_order": "desc"
            });
            if let Some(ref q) = query {
                list_args["search_query"] = json!(q);
            }
            let receipt = call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.project_semantics",
                    "action": "requirement_list",
                    "arguments": list_args,
                    "request_id": request_id("bot-task-list"),
                }),
            )
            .await?;
            let data = semantic_facade_data(receipt);
            let rows = data
                .get("requirements")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let query_lower = query.as_deref().map(str::to_lowercase);
            let filtered: Vec<Value> = rows
                .into_iter()
                .filter(|row| {
                    let Some(ref q) = query_lower else {
                        return true;
                    };
                    let id = row
                        .get("requirementId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase();
                    let title = row
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase();
                    let outcome = row
                        .get("outcomeStatement")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase();
                    id.contains(q) || title.contains(q) || outcome.contains(q)
                })
                .take(limit as usize)
                .map(|row| {
                    json!({
                        "requirementId": row.get("requirementId"),
                        "title": row.get("title"),
                        "status": row.get("status"),
                        "state": row.get("state"),
                        "revision": row.get("revision"),
                        "projectId": row.get("projectId"),
                        "outcomeStatement": row.get("outcomeStatement"),
                    })
                })
                .collect();
            Ok(
                json!({ "ok": true, "result": { "requirements": filtered, "count": filtered.len() } }),
            )
        }
        "forge_task_admit" => {
            let title = arguments
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("FORGE_DESKTOP_BOT_TASK_TITLE_REQUIRED")?;
            let outcome = arguments
                .get("outcome")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("FORGE_DESKTOP_BOT_TASK_OUTCOME_REQUIRED")?;
            let req_id = arguments
                .get("requirementId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| {
                    let unique = request_id("bot");
                    format!("REQ-BOT-{unique}")
                });
            let mut action_args = json!({
                "requirement_id": req_id,
                "requirement_title": title,
                "requirement_outcome": outcome,
                "requirement_acceptance_criteria": arguments.get("acceptanceCriteria").cloned().unwrap_or_else(|| json!([])),
                "requirement_status": arguments.get("taskStatus").and_then(Value::as_str).unwrap_or("planned"),
            });
            if let Some(pid) = arguments
                .get("projectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                action_args["project_id"] = json!(pid);
            }
            if let Some(pri) = arguments.get("priority").and_then(Value::as_str) {
                action_args["requirement_priority"] = json!(pri);
            }
            let receipt = call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.project_semantics",
                    "action": "requirement_create",
                    "arguments": action_args,
                    "request_id": request_id("bot-task-admit"),
                }),
            )
            .await?;
            let data = semantic_facade_data(receipt);
            if data
                .pointer("/requirement/requirementId")
                .and_then(Value::as_str)
                != Some(req_id.as_str())
            {
                return Err("FORGE_DESKTOP_BOT_TASK_ADMIT_NOT_CONFIRMED".to_string());
            }
            Ok(json!({ "ok": true, "result": data }))
        }
        "forge_task_revise" => {
            let req_id = arguments
                .get("requirementId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("FORGE_DESKTOP_BOT_TASK_ID_REQUIRED")?;
            let expected_rev = arguments
                .get("expectedRevision")
                .and_then(Value::as_u64)
                .filter(|r| *r > 0)
                .ok_or("FORGE_DESKTOP_BOT_TASK_REVISION_REQUIRED")?;
            let title = arguments
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("FORGE_DESKTOP_BOT_TASK_TITLE_REQUIRED")?;
            let outcome = arguments
                .get("outcome")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("FORGE_DESKTOP_BOT_TASK_OUTCOME_REQUIRED")?;
            let mut action_args = json!({
                "requirement_id": req_id,
                "expected_revision": expected_rev,
                "requirement_title": title,
                "requirement_outcome": outcome,
                "requirement_acceptance_criteria": arguments.get("acceptanceCriteria").cloned().unwrap_or_else(|| json!([])),
            });
            if let Some(st) = arguments.get("taskStatus").and_then(Value::as_str) {
                action_args["requirement_status"] = json!(st);
            }
            if let Some(pri) = arguments.get("priority").and_then(Value::as_str) {
                action_args["requirement_priority"] = json!(pri);
            }
            let receipt = call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.project_semantics",
                    "action": "requirement_revise",
                    "arguments": action_args,
                    "request_id": request_id("bot-task-revise"),
                }),
            )
            .await?;
            let data = semantic_facade_data(receipt);
            if data
                .pointer("/requirement/requirementId")
                .and_then(Value::as_str)
                != Some(req_id)
                || data
                    .pointer("/requirement/revision")
                    .and_then(Value::as_u64)
                    != expected_rev.checked_add(1)
            {
                return Err("FORGE_DESKTOP_BOT_TASK_REVISE_NOT_CONFIRMED".to_string());
            }
            Ok(json!({ "ok": true, "result": data }))
        }
        _ => Err("FORGE_DESKTOP_LOCAL_TOOL_UNSUPPORTED".to_string()),
    }
}

pub(super) fn extract_bot_requirement_admission(
    tool_name: &str,
    result: &Value,
) -> Option<(String, Value)> {
    if tool_name != "forge_task_admit" && tool_name != "forge_task_revise" {
        return None;
    }
    let data = result.get("result")?;
    let req = data.get("requirement")?;
    let req_id = req
        .get("requirementId")
        .and_then(Value::as_str)?
        .to_string();
    let admission = json!({
        "operation": if tool_name == "forge_task_admit" { "create_or_reuse" } else { "revise" },
        "requirement": req,
        "requirementCreated": data.get("requirementCreated"),
        "admissionDecision": data.get("admissionDecision"),
        "expectedRevision": data.get("expectedRevision"),
        "semanticRevision": data.get("semanticRevision"),
    });
    Some((req_id, admission))
}
