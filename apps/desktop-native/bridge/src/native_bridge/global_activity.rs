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
                        "sort_by": "created_at", "sort_order": "asc"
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
