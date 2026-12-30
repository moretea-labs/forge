use super::*;

pub(crate) fn project_rows(result: &Value) -> Result<Vec<Value>, String> {
    if let Some(repositories) = result.get("repositories").and_then(Value::as_array) {
        return Ok(repositories.clone());
    }

    let sources = result.get("sources").and_then(Value::as_array)
        .ok_or_else(|| "FORGE_DESKTOP_PROJECT_LIST_INVALID".to_string())?;
    let mut repositories = Vec::new();

    for source in sources {
        let installations = source.get("installations").and_then(Value::as_array)
            .ok_or_else(|| "FORGE_DESKTOP_PROJECT_LIST_INVALID".to_string())?;
        let source_display_name = source.get("displayName").and_then(Value::as_str)
            .map(|name| name.trim())
            .filter(|name| !name.is_empty());

        for installation in installations {
            let repo_id = installation.get("repoId").and_then(Value::as_str)
                .map(|id| id.trim())
                .filter(|id| !id.is_empty())
                .ok_or_else(|| "FORGE_DESKTOP_PROJECT_LIST_INVALID".to_string())?;
            let display_name = installation.get("displayName").and_then(Value::as_str)
                .map(|name| name.trim())
                .filter(|name| !name.is_empty())
                .or(source_display_name)
                .unwrap_or(repo_id);
            let canonical_root = installation.get("canonicalRoot").and_then(Value::as_str)
                .or_else(|| installation.get("localRoot").and_then(Value::as_str));

            repositories.push(json!({
                "repoId": repo_id,
                "displayName": display_name,
                "canonicalRoot": canonical_root,
                "localRoot": canonical_root,
                "checkoutId": installation.get("checkoutId").and_then(Value::as_str),
                "remoteUrl": installation.get("remoteUrl").and_then(Value::as_str)
                    .or_else(|| source.get("remoteUrl").and_then(Value::as_str)),
                "defaultBranch": installation.get("defaultBranch").and_then(Value::as_str)
                    .or_else(|| source.get("defaultBranch").and_then(Value::as_str))
            }));
        }
    }

    Ok(repositories)
}

#[tauri::command]
pub(crate) async fn read_projects() -> Result<Value, String> {
    let config = runtime_config()?;
    let result = call_runtime_tool("repository_list", json!({
        "include_removed": false,
        "request_id": request_id("projects-list")
    })).await?;
    let rows = project_rows(&result)?;
    let preferred_repo_id = config.repository_root.as_deref().and_then(|repository_root| {
        rows.iter().find_map(|repository| {
            let root_matches = repository.get("canonicalRoot").and_then(Value::as_str) == Some(repository_root)
                || repository.get("localRoot").and_then(Value::as_str) == Some(repository_root);
            root_matches.then(|| repository.get("repoId").and_then(Value::as_str)).flatten()
        })
    });
    let repositories = rows.iter().map(|repository| json!({
        "repoId": repository.get("repoId").and_then(Value::as_str),
        "displayName": repository.get("displayName").and_then(Value::as_str),
        "localRoot": repository.get("localRoot").and_then(Value::as_str),
        "checkoutId": repository.get("checkoutId").and_then(Value::as_str),
        "remoteUrl": repository.get("remoteUrl").and_then(Value::as_str),
        "defaultBranch": repository.get("defaultBranch").and_then(Value::as_str)
    })).collect::<Vec<_>>();
    Ok(json!({ "repositories": repositories, "preferredRepoId": preferred_repo_id }))
}

#[tauri::command]
pub(crate) async fn read_repository_access(repo_id: String) -> Result<Value, String> {
    let repo_id = repo_id.trim().to_string();
    if repo_id.is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".into()); }
    call_runtime_tool("rh_access", json!({
        "operation":"get",
        "repo_id":repo_id,
        "request_id":request_id("desktop-repository-access")
    })).await
}

#[tauri::command]
pub(crate) async fn set_repository_access(repo_id: String, mode: String) -> Result<Value, String> {
    let repo_id = repo_id.trim().to_string();
    if repo_id.is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".into()); }
    if !matches!(mode.as_str(), "request" | "full_access") {
        return Err("FORGE_DESKTOP_REPOSITORY_ACCESS_MODE_INVALID".into());
    }
    call_runtime_tool("rh_access", json!({
        "operation":"set",
        "repo_id":repo_id,
        "mode":mode,
        "request_id":request_id("desktop-repository-access-set")
    })).await
}

pub(crate) fn repository_access_allows_effects(value: &Value, expected_repo_id: &str) -> bool {
    value.pointer("/repository/repoId").and_then(Value::as_str) == Some(expected_repo_id)
        && value.pointer("/repositoryPolicy/repoId").and_then(Value::as_str) == Some(expected_repo_id)
        && value.pointer("/repositoryPolicy/mode").and_then(Value::as_str) == Some("full_access")
}

pub(crate) async fn resolve_repository_effect_access(
    repo_id: Option<&str>,
    checkout_id: Option<&str>,
) -> Result<bool, String> {
    let (Some(repo_id), Some(_checkout_id)) = (repo_id, checkout_id) else { return Ok(false); };
    let value = read_repository_access(repo_id.to_string()).await?;
    Ok(repository_access_allows_effects(&value, repo_id))
}


#[tauri::command]
pub(crate) async fn read_github_project_items(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    // GitHub Project status is provided by the existing repository-scoped
    // GitHub plugin. No second credential, cache, CLI or status writer here.
    let receipt = call_runtime_tool("plugin_action_execute", json!({
        "repo_id":repo_id,
        "plugin_id":"github",
        "action_id":"list_project_items",
        "arguments":{"limit":100},
        "request_id":request_id("zen-project-items")
    })).await?;
    let data = receipt.pointer("/result/result").or_else(|| receipt.get("result")).ok_or("FORGE_DESKTOP_PROJECT_ITEMS_RESULT_MISSING")?;
    if data.get("configured").and_then(Value::as_bool).is_none()
        || !data.get("items").is_some_and(Value::is_array) {
        return Err("FORGE_DESKTOP_PROJECT_ITEMS_SHAPE_INVALID".to_string());
    }
    Ok(data.clone())
}

#[tauri::command]
pub(crate) async fn read_project_overview(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string()); }
    call_runtime_tool("rh_status", json!({
        "repo_id": repo_id,
        "operation": "list",
        "detail_level": "summary",
        "request_id": request_id("project-overview")
    })).await
}

#[tauri::command]
pub(crate) async fn read_project_repository(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() { return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string()); }
    let result = call_runtime_tool("repository_get", json!({
        "repo_id": repo_id,
        "detail_level": "detail",
        "request_id": request_id("project-repository")
    })).await?;
    let repository = result.get("repository").and_then(Value::as_object)
        .ok_or_else(|| "FORGE_DESKTOP_REPOSITORY_DETAIL_INVALID".to_string())?;
    if repository.get("repoId").and_then(Value::as_str) != Some(repo_id.as_str()) {
        return Err("FORGE_DESKTOP_REPOSITORY_ID_NOT_CONFIRMED".into());
    }
    let active_checkout_id = repository.get("activeCheckoutId").and_then(Value::as_str)
        .ok_or_else(|| "FORGE_DESKTOP_REPOSITORY_ACTIVE_CHECKOUT_MISSING".to_string())?;
    let all_checkouts = repository.get("checkouts").and_then(Value::as_array)
        .ok_or_else(|| "FORGE_DESKTOP_REPOSITORY_CHECKOUTS_INVALID".to_string())?;
    let active_checkout_count = all_checkouts.iter().filter(|checkout| {
        checkout.get("lifecycle").and_then(Value::as_str).unwrap_or("active") == "active"
    }).count();
    let checkouts = all_checkouts.iter().filter(|checkout| {
        let checkout_id = checkout.get("checkoutId").and_then(Value::as_str).unwrap_or("");
        checkout_id == active_checkout_id
            || checkout.get("lifecycle").and_then(Value::as_str).unwrap_or("active") == "active"
    }).take(40).map(|checkout| {
        let checkout_id = checkout.get("checkoutId").and_then(Value::as_str).unwrap_or("");
        json!({
            "checkoutId": checkout_id,
            "path": checkout.get("localRoot").and_then(Value::as_str),
            "branch": checkout.get("branch").and_then(Value::as_str),
            "worktree": checkout.get("worktree").and_then(Value::as_bool).unwrap_or(false),
            "lifecycle": checkout.get("lifecycle").and_then(Value::as_str).unwrap_or("active"),
            "active": checkout_id == active_checkout_id
        })
    }).collect::<Vec<_>>();
    Ok(json!({
        "repository": {
            "repoId": repo_id,
            "activeCheckoutId": active_checkout_id,
            "checkoutCount": all_checkouts.len(),
            "activeCheckoutCount": active_checkout_count,
            "checkouts": checkouts,
            "truncated": active_checkout_count > checkouts.len()
        },
        "sourcePolicy": result.get("sourcePolicy").cloned().unwrap_or(Value::Null)
    }))
}

pub(crate) fn semantic_facade_data(result: Value) -> Value {
    result.get("data").cloned().unwrap_or(result)
}

pub(crate) fn optional_project_text(args: &Value, field: &str, max_len: usize) -> Result<Option<String>, String> {
    match args.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let normalized = value.trim();
            if normalized.is_empty() {
                Ok(None)
            } else if normalized.encode_utf16().count() <= max_len {
                Ok(Some(normalized.to_owned()))
            } else {
                Err(format!("FORGE_DESKTOP_{field}_TOO_LONG"))
            }
        },
        Some(_) => Err(format!("FORGE_DESKTOP_{field}_INVALID")),
    }
}

pub(crate) fn required_project_text(args: &Value, field: &str, max_len: usize) -> Result<String, String> {
    optional_project_text(args, field, max_len)?
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("FORGE_DESKTOP_{field}_REQUIRED"))
}

pub(crate) fn project_pagination_value(
    args: &Value,
    field: &str,
    default: u64,
    minimum: u64,
    maximum: u64,
) -> Result<u64, String> {
    let value = match args.get(field) {
        None => default,
        Some(value) => value.as_u64().ok_or_else(|| format!("FORGE_DESKTOP_{field}_INVALID"))?,
    };
    if value < minimum || value > maximum {
        return Err(format!("FORGE_DESKTOP_{field}_INVALID"));
    }
    Ok(value)
}

/// Native bridge for the existing semantic Project identity API. Repository
/// Registry operations remain separate; this never creates a second Project owner.
pub(crate) async fn semantic_project_operation(operation: &str, args: &Value) -> Result<Value, String> {
    let mut request = json!({ "operation": operation });
    match operation {
        "project_list" => {
            let workspace_id = optional_project_text(args, "workspaceId", 512)?;
            let status = optional_project_text(args, "projectStatus", 32)?;
            let sort_by = optional_project_text(args, "projectSortBy", 32)?.unwrap_or_else(|| "updated_at".into());
            let sort_order = optional_project_text(args, "sortOrder", 8)?.unwrap_or_else(|| "desc".into());
            let search_query = optional_project_text(args, "searchQuery", 512)?;
            if status.as_deref().is_some_and(|value| value != "active" && value != "archived")
                || !matches!(sort_by.as_str(), "updated_at" | "display_name" | "status")
                || !matches!(sort_order.as_str(), "asc" | "desc") {
                return Err("FORGE_DESKTOP_PROJECT_LIST_FILTER_INVALID".into());
            }
            request["limit"] = json!(project_pagination_value(args, "limit", 50, 1, 100)?);
            request["offset"] = json!(project_pagination_value(args, "offset", 0, 0, 100_000)?);
            request["project_sort_by"] = json!(sort_by);
            request["sort_order"] = json!(sort_order);
            if let Some(value) = workspace_id { request["workspace_id"] = json!(value); }
            if let Some(value) = status { request["project_status"] = json!(value); }
            if let Some(value) = search_query { request["search_query"] = json!(value); }
        }
        "project_create" => {
            let project_id = optional_project_text(args, "projectId", 512)?;
            let repo_id = optional_project_text(args, "repoId", 256)?;
            if project_id.is_none() && repo_id.is_none() {
                return Err("FORGE_DESKTOP_PROJECT_ID_OR_REPOSITORY_REQUIRED".into());
            }
            request["project_display_name"] = json!(required_project_text(args, "displayName", 512)?);
            if let Some(value) = project_id { request["project_id"] = json!(value); }
            if let Some(value) = repo_id { request["repo_id"] = json!(value); }
            if let Some(value) = optional_project_text(args, "workspaceId", 512)? {
                request["workspace_id"] = json!(value);
            }
        }
        "project_resolve" => {
            request["project_query"] = json!(required_project_text(args, "query", 2000)?);
        }
        "project_get" => {
            request["project_id"] = json!(required_project_text(args, "projectId", 512)?);
            let detail = optional_project_text(args, "detailLevel", 16)?.unwrap_or_else(|| "summary".into());
            if detail != "summary" && detail != "detail" {
                return Err("FORGE_DESKTOP_PROJECT_DETAIL_LEVEL_INVALID".into());
            }
            request["detail_level"] = json!(detail);
            request["limit"] = json!(project_pagination_value(args, "limit", 100, 1, 100)?);
            request["offset"] = json!(project_pagination_value(args, "offset", 0, 0, 100_000)?);
            if let Some(value) = optional_project_text(args, "workspaceId", 512)? {
                request["workspace_id"] = json!(value);
            }
        }
        "project_revise" => {
            request["project_id"] = json!(required_project_text(args, "projectId", 512)?);
            let expected_revision = args.get("expectedRevision").and_then(Value::as_u64)
                .filter(|revision| *revision > 0)
                .ok_or("FORGE_DESKTOP_PROJECT_EXPECTED_REVISION_REQUIRED")?;
            request["expected_revision"] = json!(expected_revision);
            let display_name = optional_project_text(args, "displayName", 512)?;
            let status = optional_project_text(args, "projectStatus", 32)?;
            if display_name.as_deref().is_none_or(|value| value.trim().is_empty()) && status.is_none() {
                return Err("FORGE_DESKTOP_PROJECT_REVISION_EMPTY".into());
            }
            if status.as_deref().is_some_and(|value| value != "active" && value != "archived") {
                return Err("FORGE_DESKTOP_PROJECT_STATUS_INVALID".into());
            }
            if let Some(value) = display_name { request["project_display_name"] = json!(value); }
            if let Some(value) = status { request["project_status"] = json!(value); }
            if let Some(value) = optional_project_text(args, "workspaceId", 512)? {
                request["workspace_id"] = json!(value);
            }
        }
        "project_attach_requirement" => {
            request["project_id"] = json!(required_project_text(args, "projectId", 512)?);
            request["requirement_id"] = json!(required_project_text(args, "requirementId", 160)?);
            if let Some(value) = optional_project_text(args, "workspaceId", 512)? {
                request["workspace_id"] = json!(value);
            }
            if let Some(value) = optional_project_text(args, "repoId", 256)? {
                request["repo_id"] = json!(value);
            }
        }
        _ => return Err("FORGE_DESKTOP_PROJECT_OPERATION_UNSUPPORTED".into()),
    }
    request["request_id"] = json!(request_id(match operation {
        "project_list" => "project-list",
        "project_create" => "project-create",
        "project_get" => "project-get",
        "project_resolve" => "project-resolve",
        "project_revise" => "project-revise",
        _ => "project-attach-requirement",
    }));
    let result = call_project_semantics_tool(request).await?;
    let data = semantic_facade_data(result);
    let project_id = optional_project_text(args, "projectId", 512)?;
    match operation {
        "project_list" if !data.get("projects").is_some_and(Value::is_array) => {
            return Err("FORGE_DESKTOP_PROJECT_LIST_READBACK_INVALID".into());
        }
        "project_create" => {
            let project = data.get("project").ok_or("FORGE_DESKTOP_PROJECT_CREATE_READBACK_INVALID")?;
            if project.pointer("/projectId").and_then(Value::as_str).is_none()
                || project.pointer("/displayName").and_then(Value::as_str)
                    != optional_project_text(args, "displayName", 512)?.as_deref() {
                return Err("FORGE_DESKTOP_PROJECT_CREATE_NOT_CONFIRMED".into());
            }
            if let Some(expected_id) = project_id.as_deref() {
                if project.pointer("/projectId").and_then(Value::as_str) != Some(expected_id) {
                    return Err("FORGE_DESKTOP_PROJECT_CREATE_ID_MISMATCH".into());
                }
            }
        }
        "project_get" => {
            if data.pointer("/project/projectId").and_then(Value::as_str) != project_id.as_deref() {
                return Err("FORGE_DESKTOP_PROJECT_DETAIL_NOT_CONFIRMED".into());
            }
        }
        "project_revise" => {
            let expected = args.get("expectedRevision").and_then(Value::as_u64)
                .ok_or("FORGE_DESKTOP_PROJECT_EXPECTED_REVISION_REQUIRED")?;
            if data.pointer("/project/projectId").and_then(Value::as_str) != project_id.as_deref()
                || data.pointer("/project/revision").and_then(Value::as_u64) != expected.checked_add(1) {
                return Err("FORGE_DESKTOP_PROJECT_REVISE_NOT_CONFIRMED: refresh before retrying".into());
            }
        }
        "project_attach_requirement" => {
            let requirement_id = optional_project_text(args, "requirementId", 160)?;
            if data.pointer("/project/projectId").and_then(Value::as_str) != project_id.as_deref()
                || data.pointer("/requirement/requirementId").and_then(Value::as_str) != requirement_id.as_deref() {
                return Err("FORGE_DESKTOP_PROJECT_ATTACHMENT_NOT_CONFIRMED".into());
            }
        }
        _ => {}
    }
    Ok(data)
}

#[tauri::command]
pub(crate) async fn read_project_requirement_list(
    project_id: Option<String>,
    repo_id: Option<String>,
) -> Result<Value, String> {
    let mut arguments = semantic_project_scope(
        project_id, repo_id, "FORGE_DESKTOP_REQUIREMENT_LIST_SCOPE_REQUIRED"
    )?;
    arguments["operation"] = json!("requirement_list");
    arguments["limit"] = json!(100);
    arguments["request_id"] = json!(request_id("project-requirement-list"));
    let result = call_project_semantics_tool(arguments).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn read_project_plan_list(
    project_id: Option<String>,
    repo_id: Option<String>,
) -> Result<Value, String> {
    let mut arguments = semantic_project_scope(
        project_id, repo_id, "FORGE_DESKTOP_PLAN_LIST_SCOPE_REQUIRED"
    )?;
    arguments["operation"] = json!("plan_list");
    arguments["limit"] = json!(100);
    arguments["request_id"] = json!(request_id("project-plan-list"));
    let result = call_project_semantics_tool(arguments).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn read_project_schedules(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    let result = call_project_semantics_tool(json!({
            "repo_id": repo_id,
            "operation": "schedule_list",
            "include_occurrences": false,
            "limit": 100,
            "request_id": request_id("project-schedule-list")
    }))
    .await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn control_project_schedule(
    repo_id: String,
    schedule_id: String,
    action: String,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    if schedule_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_SCHEDULE_REQUIRED".to_string());
    }
    let operation = match action.as_str() {
        "pause" => "schedule_pause",
        "resume" => "schedule_resume",
        "trigger" => "schedule_trigger",
        "delete" => "schedule_delete",
        _ => return Err("FORGE_DESKTOP_SCHEDULE_ACTION_UNSUPPORTED".to_string()),
    };
    let result = call_project_semantics_tool(json!({
            "repo_id": repo_id,
            "operation": operation,
            "schedule_id": schedule_id,
            "request_id": request_id("project-schedule-control")
    }))
    .await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn create_project_schedule(
    repo_id: String,
    name: String,
    workflow_id: String,
    project_id: Option<String>,
    trigger_type: String,
    every_minutes: Option<i64>,
    cron_expression: Option<String>,
    enabled: Option<bool>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    let wf_id = workflow_id.trim();
    if wf_id.is_empty() {
        return Err("FORGE_DESKTOP_WORKFLOW_ID_REQUIRED".to_string());
    }
    let mut arguments = json!({
        "repo_id": repo_id.trim(),
        "operation": "schedule_create",
        "schedule_mode": "workflow_invoke",
        "workflow_id": wf_id,
        "schedule_name": if name.trim().is_empty() { format!("Workflow: {wf_id}") } else { name.trim().to_string() },
        "trigger_type": trigger_type.trim(),
        "enabled": enabled.unwrap_or(true),
        "request_id": request_id("project-schedule-create")
    });
    if let Some(pid) = project_id.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        arguments["project_id"] = Value::String(pid);
    }
    if let Some(mins) = every_minutes.filter(|v| *v > 0) {
        arguments["every_minutes"] = json!(mins);
    }
    if let Some(cron) = cron_expression.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        arguments["cron_expression"] = Value::String(cron);
    }
    let result = call_project_semantics_tool(arguments).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn update_project_schedule(
    repo_id: String,
    schedule_id: String,
    name: Option<String>,
    trigger_type: Option<String>,
    every_minutes: Option<i64>,
    cron_expression: Option<String>,
    enabled: Option<bool>,
    workflow_id: Option<String>,
    project_id: Option<String>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    if schedule_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_SCHEDULE_REQUIRED".to_string());
    }
    let mut arguments = json!({
        "repo_id": repo_id.trim(),
        "operation": "schedule_update",
        "schedule_id": schedule_id.trim(),
        "request_id": request_id("project-schedule-update")
    });
    if let Some(n) = name.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        arguments["schedule_name"] = Value::String(n);
    }
    if let Some(tt) = trigger_type.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        arguments["trigger_type"] = Value::String(tt);
    }
    if let Some(mins) = every_minutes.filter(|v| *v > 0) {
        arguments["every_minutes"] = json!(mins);
    }
    if let Some(cron) = cron_expression.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        arguments["cron_expression"] = Value::String(cron);
    }
    if let Some(en) = enabled {
        arguments["enabled"] = Value::Bool(en);
    }
    if let Some(wf) = workflow_id.map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        arguments["workflow_id"] = Value::String(wf);
    }
    if let Some(pid) = project_id {
        arguments["project_id"] = Value::String(pid.trim().to_string());
    }
    let result = call_project_semantics_tool(arguments).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn read_project_plugins(repo_id: String) -> Result<Value, String> {
    if repo_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REPOSITORY_REQUIRED".to_string());
    }
    let receipt = call_runtime_tool(
        "plugin_action_execute",
        json!({
            "plugin_id": "plugin_management",
            "action_id": "list_plugins",
            "repo_id": repo_id,
            "arguments": {
                "kind": "all",
                "probe": false
            },
            "request_id": request_id("project-plugin-list")
        }),
    )
    .await?;
    let result = receipt
        .pointer("/result/result")
        .or_else(|| receipt.get("result"))
        .unwrap_or(&receipt);
    let plugins = result
        .get("plugins")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(100)
                .map(|plugin| {
                    let lifecycle = plugin.get("lifecycle").and_then(Value::as_object);
                    let health = plugin.get("health").and_then(Value::as_object);
                    let health_state = plugin
                        .get("healthState")
                        .and_then(Value::as_str)
                        .or_else(|| health.and_then(|value| value.get("state")).and_then(Value::as_str));
                    let lifecycle_state = plugin
                        .get("lifecycleState")
                        .and_then(Value::as_str)
                        .or_else(|| lifecycle.and_then(|value| value.get("state")).and_then(Value::as_str));
                    let ready = health
                        .and_then(|value| value.get("ready"))
                        .and_then(Value::as_bool)
                        .or_else(|| health_state.map(|state| state == "ready"))
                        .unwrap_or(false);
                    let capability_titles = plugin
                        .get("capabilities")
                        .and_then(Value::as_array)
                        .map(|values| {
                            values
                                .iter()
                                .take(8)
                                .filter_map(|value| {
                                    value
                                        .get("title")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned)
                                        .or_else(|| {
                                            value
                                                .get("capabilityId")
                                                .and_then(Value::as_str)
                                                .map(str::to_owned)
                                        })
                                })
                                .collect::<Vec<_>>()
                        })
                        .or_else(|| {
                            plugin
                                .get("capabilityIds")
                                .and_then(Value::as_array)
                                .map(|values| {
                                    values
                                        .iter()
                                        .take(8)
                                        .filter_map(|value| value.as_str().map(str::to_owned))
                                        .collect::<Vec<_>>()
                                })
                        })
                        .unwrap_or_default();
                    let action_count = plugin
                        .get("actionCount")
                        .and_then(Value::as_u64)
                        .map(|value| value as usize)
                        .or_else(|| {
                            plugin
                                .get("actions")
                                .and_then(Value::as_array)
                                .map(|values| values.len())
                        })
                        .unwrap_or(0);
                    json!({
                        "pluginId": plugin.get("pluginId").and_then(Value::as_str),
                        "displayName": plugin.get("displayName").and_then(Value::as_str),
                        "pluginVersion": plugin.get("pluginVersion").and_then(Value::as_str),
                        "provider": plugin
                            .get("provider")
                            .and_then(Value::as_str)
                            .or_else(|| plugin.get("kind").and_then(Value::as_str)),
                        "enabled": plugin.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                        "lifecycle": lifecycle_state,
                        "health": health_state,
                        "ready": ready,
                        "capabilities": capability_titles,
                        "actionCount": action_count
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(json!({
        "repositoryId": result
            .get("repositoryId")
            .and_then(Value::as_str)
            .unwrap_or(repo_id.as_str()),
        "plugins": plugins
    }))
}

pub(crate) fn merge_user_request_projections(
    global_result: Value,
    repo_result: Option<Value>,
    global_scope_supported: bool,
) -> Value {
    struct Projection {
        items: Vec<Value>,
        total_count: Option<usize>,
        truncated: bool,
    }
    fn projection(result: Value) -> Projection {
        let data = semantic_facade_data(result);
        let items = data.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
        let total_count = data.get("totalCount").and_then(Value::as_u64).map(|value| value as usize);
        let truncated = data.get("truncated").and_then(Value::as_bool).unwrap_or(items.len() >= 50);
        Projection { items, total_count, truncated }
    }

    let global_projection = projection(global_result);
    let global_items = if global_scope_supported {
        global_projection.items.clone()
    } else {
        global_projection.items.iter()
            .filter(|item| item.get("targetScope").is_none())
            .cloned()
            .collect::<Vec<_>>()
    };
    let global_count_exact = if global_scope_supported {
        global_projection.total_count.is_some() || !global_projection.truncated
    } else {
        !global_projection.truncated
    };
    let global_total = if global_scope_supported {
        global_projection.total_count.unwrap_or(global_items.len())
    } else {
        global_items.len()
    };

    let mut merged = global_items;
    let mut exact_total = global_total;
    let mut count_exact = global_count_exact;
    let mut list_truncated = global_projection.truncated;

    if let Some(repo_result) = repo_result {
        let repo_projection = projection(repo_result);
        let repo_count_exact = repo_projection.total_count.is_some() || !repo_projection.truncated;
        let repo_total = repo_projection.total_count.unwrap_or(repo_projection.items.len());
        exact_total += repo_total;
        count_exact &= repo_count_exact;
        list_truncated |= repo_projection.truncated;
        for item in repo_projection.items {
            let request_id = item.get("requestId").and_then(Value::as_str).unwrap_or_default();
            if request_id.is_empty()
                || merged.iter().any(|current| current.get("requestId").and_then(Value::as_str) == Some(request_id)) {
                continue;
            }
            merged.push(item);
        }
    }

    merged.sort_by(|left, right| {
        right.get("updatedAt").and_then(Value::as_str).unwrap_or_default()
            .cmp(left.get("updatedAt").and_then(Value::as_str).unwrap_or_default())
    });
    json!({
        "items": merged,
        "knownCount": merged.len(),
        "totalCount": if count_exact { exact_total } else { merged.len() },
        "countExact": count_exact,
        "possiblyTruncated": !count_exact || list_truncated,
        "listTruncated": list_truncated,
        "globalScopeSupported": global_scope_supported
    })
}

#[tauri::command]
pub(crate) async fn read_user_requests(repo_id: Option<String>) -> Result<Value, String> {
    let normalized_repo = repo_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let global_fut = call_runtime_tool(
        "rh_inbox",
        json!({
            "operation": "list",
            "scope": "global",
            "detail_level": "summary",
            "limit": 100,
            "request_id": request_id("user-requests-global-list")
        }),
    );
    let repo_fut = async {
        match normalized_repo {
            Some(ref rid) => Some(
                call_runtime_tool(
                    "rh_inbox",
                    json!({
                        "repo_id": rid,
                        "operation": "list",
                        "detail_level": "summary",
                        "limit": 100,
                        "request_id": request_id("user-requests-repository-list")
                    }),
                )
                .await,
            ),
            None => None,
        }
    };
    let (global_scoped, repo_outcome) = tokio::join!(global_fut, repo_fut);
    let (global_result, global_scope_supported) = match global_scoped {
        Ok(result)
            if semantic_facade_data(result.clone())
                .get("scope")
                .and_then(Value::as_str)
                == Some("global") =>
        {
            (result, true)
        }
        Err(ref err)
            if err.contains("TIMEOUT")
                || err.contains("UNREACHABLE")
                || err.contains("_HTTP_5")
                || err.contains("_HTTP_401") =>
        {
            return Err(err.clone());
        }
        Ok(_) | Err(_) => (
            call_runtime_tool(
                "rh_inbox",
                json!({
                    "operation": "list",
                    "detail_level": "summary",
                    "limit": 100,
                    "request_id": request_id("user-requests-legacy-list")
                }),
            )
            .await?,
            false,
        ),
    };
    let repo_result = match repo_outcome {
        Some(res) => Some(res?),
        None => None,
    };
    Ok(merge_user_request_projections(global_result, repo_result, global_scope_supported))
}

#[tauri::command]
pub(crate) async fn control_user_request(
    handoff_id: String,
    operation: String,
    decision: String,
) -> Result<Value, String> {
    if handoff_id.trim().is_empty() || handoff_id.len() > 256 {
        return Err("FORGE_DESKTOP_USER_REQUEST_ID_INVALID".to_string());
    }
    if operation != "resolve" && operation != "dismiss" {
        return Err("FORGE_DESKTOP_USER_REQUEST_ACTION_UNSUPPORTED".to_string());
    }
    if operation == "resolve" && decision.trim().is_empty() {
        return Err("FORGE_DESKTOP_USER_REQUEST_DECISION_REQUIRED".to_string());
    }
    call_runtime_tool("rh_inbox", json!({
        "operation": operation,
        "handoff_id": handoff_id,
        "decision": decision,
        "detail_level": "summary",
        "request_id": request_id("user-request-control")
    })).await
}


pub(crate) mod records;
pub(crate) use records::*;
