use super::*;

pub(super) async fn read(operation: &str, args: &Value) -> Result<Value, String> {
    if args.get("projectId").is_some() || args.get("repoId").is_some() {
        return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT".into());
    }
    match operation {
        "read_global_requirements" => {
            let limit = project_pagination_value(args, "limit", 100, 1, 100)?;
            let offset = project_pagination_value(args, "offset", 0, 0, 100000)?;
            let response = call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.project_semantics",
                    "action": "requirement_list",
                    "arguments": {
                        "limit": limit, "offset": offset,
                        "sort_by": "updated_at", "sort_order": "desc"
                    },
                    "request_id": request_id("global-requirements")
                }),
            )
            .await?;
            Ok(semantic_facade_data(response))
        }
        "read_global_requirement_detail" => {
            let id = required_bounded(args, "requirementId", 160)?;
            let response = call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.project_semantics",
                    "action": "requirement_get",
                    "arguments": {"requirement_id": id},
                    "request_id": request_id("global-requirement-detail")
                }),
            )
            .await?;
            let data = semantic_facade_data(response);
            if data
                .pointer("/requirement/requirementId")
                .and_then(Value::as_str)
                != Some(id.as_str())
            {
                return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_ID_NOT_CONFIRMED".into());
            }
            Ok(data)
        }
        _ => Err("FORGE_DESKTOP_GLOBAL_OPERATION_INVALID".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn global_activity_rejects_implicit_project_and_repository_filters() {
        for op in ["read_global_requirements", "read_global_requirement_detail"] {
            for args in [json!({"repoId":"r"}), json!({"projectId":"p"})] {
                let result = tauri::async_runtime::block_on(dispatch(op, &args));
                assert_eq!(
                    result.unwrap_err(),
                    "FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT"
                );
            }
        }
    }
}

pub(super) async fn execution(args: &Value) -> Result<Value, String> {
    if args.get("checkoutId").is_some() {
        return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT".into());
    }
    let detail = read("read_global_requirement_detail", args).await?;
    let id = required_bounded(args, "requirementId", 160)?;
    let requirement = detail
        .get("requirement")
        .and_then(Value::as_object)
        .ok_or_else(|| "FORGE_DESKTOP_GLOBAL_REQUIREMENT_ID_NOT_CONFIRMED".to_string())?;
    let revision = requirement
        .get("revision")
        .and_then(Value::as_u64)
        .filter(|r| *r > 0)
        .ok_or_else(|| "FORGE_DESKTOP_GLOBAL_REQUIREMENT_REVISION_NOT_CONFIRMED".to_string())?;
    let Some(repo_id) = requirement
        .get("repoId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return Ok(json!({"requirementId": id, "requirementRevision": revision,
                    "scope": "standalone", "requirementDetail": detail}));
    };
    let repository = read_project_repository(repo_id.to_owned()).await?;
    let checkout_id = repository
        .pointer("/repository/activeCheckoutId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "FORGE_DESKTOP_GLOBAL_TASK_CHECKOUT_NOT_CONFIRMED".to_string())?;
    let active = repository
        .pointer("/repository/checkouts")
        .and_then(Value::as_array)
        .is_some_and(|rows| {
            rows.iter().any(|row| {
                row.get("checkoutId").and_then(Value::as_str) == Some(checkout_id)
                    && row.get("lifecycle").and_then(Value::as_str) == Some("active")
            })
        });
    if !active {
        return Err("FORGE_DESKTOP_GLOBAL_TASK_CHECKOUT_NOT_CONFIRMED".into());
    }
    let response = call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "controller.project_semantics", "action": "autopilot_status",
            "repo_id": repo_id, "checkout_id": checkout_id,
            "arguments": {"requirement_id": id},
            "request_id": request_id("global-task-execution-status")
        }),
    )
    .await?;
    let status = semantic_facade_data(response);
    if status.get("requirementRevision").and_then(Value::as_u64) != Some(revision) {
        return Err("FORGE_DESKTOP_GLOBAL_TASK_EXECUTION_REVISION_CHANGED".into());
    }
    Ok(
        json!({"requirementId": id, "requirementRevision": revision, "scope": "repository",
                "repoId": repo_id, "checkoutId": checkout_id, "status": status,
                "requirementDetail": detail}),
    )
}
