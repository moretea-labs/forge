use super::*;

pub(crate) fn has_repository_or_project_scope(
    repo_id: Option<&String>,
    project_id: Option<&String>,
) -> bool {
    repo_id.is_some_and(|value| !value.trim().is_empty())
        || project_id.is_some_and(|value| !value.trim().is_empty())
}

/// Build a `rh_project` scope object that omits empty identifiers instead of
/// forwarding them as nulls. Read-only Project/Repository listings use this so
/// an absent placement never becomes an explicit `null` scope argument.
pub(crate) fn semantic_project_scope(
    project_id: Option<String>,
    repo_id: Option<String>,
    error_code: &str,
) -> Result<Value, String> {
    let project_id = project_id
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let repo_id = repo_id
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err(error_code.to_string());
    }
    let mut scope = json!({});
    if let Some(project_id) = project_id {
        scope["project_id"] = json!(project_id);
    }
    if let Some(repo_id) = repo_id {
        scope["repo_id"] = json!(repo_id);
    }
    Ok(scope)
}

/// Confirm a `requirement_create` receipt echoes the exact requested semantic
/// fields. Returns the field-specific `*_NOT_CONFIRMED` error, or `None` when
/// the receipt matches the request.
pub(crate) fn requirement_create_receipt_error(
    data: &Value,
    requirement_id: &str,
    project_id: Option<&str>,
    task_status: Option<&str>,
    priority: Option<&str>,
    assignee: Option<&str>,
    dependencies: Option<&[String]>,
    parent_requirement_id: Option<&str>,
    expected_root_requirement_id: Option<&str>,
    is_project_root: bool,
) -> Option<&'static str> {
    if data
        .pointer("/requirement/requirementId")
        .and_then(Value::as_str)
        != Some(requirement_id)
    {
        return Some("FORGE_DESKTOP_REQUIREMENT_CREATE_NOT_CONFIRMED: refresh before retrying");
    }
    if let Some(project_id) = project_id {
        if data
            .pointer("/requirement/projectId")
            .and_then(Value::as_str)
            != Some(project_id)
        {
            return Some(
                "FORGE_DESKTOP_REQUIREMENT_PROJECT_NOT_CONFIRMED: refresh before retrying",
            );
        }
    }
    if let Some(status) = task_status {
        if data.pointer("/requirement/status").and_then(Value::as_str) != Some(status) {
            return Some(
                "FORGE_DESKTOP_REQUIREMENT_TASK_STATUS_NOT_CONFIRMED: refresh before retrying",
            );
        }
    }
    if let Some(priority) = priority {
        if data
            .pointer("/requirement/priority")
            .and_then(Value::as_str)
            .unwrap_or("")
            != priority
        {
            return Some(
                "FORGE_DESKTOP_REQUIREMENT_PRIORITY_NOT_CONFIRMED: refresh before retrying",
            );
        }
    }
    if let Some(assignee) = assignee {
        if data
            .pointer("/requirement/assignee")
            .and_then(Value::as_str)
            .unwrap_or("")
            != assignee.trim()
        {
            return Some(
                "FORGE_DESKTOP_REQUIREMENT_ASSIGNEE_NOT_CONFIRMED: refresh before retrying",
            );
        }
    }
    if let Some(expected) = dependencies {
        let actual = data
            .pointer("/requirement/dependsOnRequirementIds")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>())
            .unwrap_or_default();
        if actual != expected.iter().map(String::as_str).collect::<Vec<_>>() {
            return Some(
                "FORGE_DESKTOP_REQUIREMENT_DEPENDENCIES_NOT_CONFIRMED: refresh before retrying",
            );
        }
    }
    if is_project_root || parent_requirement_id.is_some() {
        let parent = data
            .pointer("/requirement/parentRequirementId")
            .and_then(Value::as_str);
        let root = data
            .pointer("/requirement/rootRequirementId")
            .and_then(Value::as_str);
        let expected_root = if is_project_root {
            Some(requirement_id)
        } else {
            expected_root_requirement_id
        };
        if parent != parent_requirement_id || root != expected_root || root.is_none() {
            return Some(
                "FORGE_DESKTOP_REQUIREMENT_HIERARCHY_NOT_CONFIRMED: refresh before retrying",
            );
        }
    }
    None
}

#[tauri::command]
pub(crate) async fn read_requirement_detail(
    repo_id: Option<String>,
    project_id: Option<String>,
    requirement_id: String,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_REQUIREMENT_DETAIL_SCOPE_REQUIRED".to_string());
    }
    if requirement_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_REQUIREMENT_DETAIL_ARGUMENT_REQUIRED".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "requirement_get",
        "requirement_id": requirement_id,
        "detail_level": "detail",
        "request_id": request_id("requirement-detail")
    }))
    .await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn read_plan_detail(
    repo_id: Option<String>,
    project_id: Option<String>,
    plan_id: String,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_PLAN_DETAIL_SCOPE_REQUIRED".to_string());
    }
    if plan_id.trim().is_empty() {
        return Err("FORGE_DESKTOP_PLAN_DETAIL_ARGUMENT_REQUIRED".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "plan_get",
        "plan_id": plan_id,
        "detail_level": "detail",
        "request_id": request_id("plan-detail")
    }))
    .await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn create_requirement(
    repo_id: Option<String>,
    project_id: Option<String>,
    requirement_id: String,
    title: String,
    outcome: String,
    acceptance_criteria: Vec<String>,
    dependencies: Option<Vec<String>>,
    task_status: Option<String>,
    priority: Option<String>,
    assignee: Option<String>,
    parent_requirement_id: Option<String>,
    expected_root_requirement_id: Option<String>,
    is_project_root: Option<bool>,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_SCOPE_REQUIRED".to_string());
    }
    if requirement_id.trim().is_empty() || title.trim().is_empty() || outcome.trim().is_empty() {
        return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_ARGUMENT_REQUIRED".to_string());
    }
    if task_status
        .as_deref()
        .is_some_and(|value| !matches!(value, "planned" | "active" | "waiting_for_user"))
        || priority
            .as_deref()
            .is_some_and(|value| !matches!(value, "urgent" | "high" | "normal" | "low"))
        || assignee
            .as_ref()
            .is_some_and(|value| value.trim().encode_utf16().count() > 160)
        || acceptance_criteria.len() > 50
        || acceptance_criteria.iter().any(|item| item.len() > 500)
        || dependencies
            .as_ref()
            .is_some_and(|items| items.len() > 50 || items.iter().any(|id| id.len() > 160))
    {
        return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID".to_string());
    }
    let is_project_root = is_project_root.unwrap_or(false);
    let invalid_id = |value: &String| {
        value.trim().is_empty() || value.trim() != value || value.encode_utf16().count() > 160
    };
    if parent_requirement_id.as_ref().is_some_and(invalid_id)
        || expected_root_requirement_id
            .as_ref()
            .is_some_and(invalid_id)
        || (is_project_root
            && (parent_requirement_id.is_some() || expected_root_requirement_id.is_some()))
        || (!is_project_root
            && parent_requirement_id.is_some() != expected_root_requirement_id.is_some())
        || parent_requirement_id.as_deref() == Some(requirement_id.as_str())
        || expected_root_requirement_id.as_deref() == Some(requirement_id.as_str())
        || ((is_project_root || parent_requirement_id.is_some()) && project_id.is_none())
    {
        return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_HIERARCHY_INVALID".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "requirement_create",
        "requirement_id": requirement_id,
        "requirement_title": title,
        "requirement_outcome": outcome,
        "requirement_acceptance_criteria": acceptance_criteria,
        "requirement_status": task_status,
        "requirement_priority": priority,
        "requirement_assignee": assignee,
        "requirement_dependencies": dependencies,
        "requirement_parent_id": parent_requirement_id,
        "requirement_is_project_root": is_project_root,
        "request_id": request_id("requirement-create")
    }))
    .await?;
    let data = semantic_facade_data(result);
    if let Some(error) = requirement_create_receipt_error(
        &data,
        &requirement_id,
        project_id.as_deref(),
        task_status.as_deref(),
        priority.as_deref(),
        assignee.as_deref(),
        dependencies.as_deref(),
        parent_requirement_id.as_deref(),
        expected_root_requirement_id.as_deref(),
        is_project_root,
    ) {
        return Err(error.to_string());
    }
    Ok(data)
}

#[derive(Default, Clone, Debug)]
pub(crate) struct RequirementGovernanceRevision {
    pub triage_stage: Option<String>,
    pub journey_tag: Option<Option<String>>,
    pub verification_state: Option<String>,
    pub deferred_until: Option<Option<String>>,
    pub defer_reason: Option<Option<String>>,
}

impl RequirementGovernanceRevision {
    pub(crate) fn apply_to(
        &self,
        payload: &mut serde_json::Map<String, Value>,
    ) -> Result<(), String> {
        if let Some(triage) = self
            .triage_stage
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !matches!(triage, "inbox" | "ready") {
                return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".to_string());
            }
            payload.insert("requirement_triage_stage".to_string(), json!(triage));
        }
        if let Some(journey) = &self.journey_tag {
            match journey.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                None => {
                    payload.insert("requirement_journey_tag".to_string(), Value::Null);
                }
                Some(tag) if tag.encode_utf16().count() <= 120 => {
                    payload.insert("requirement_journey_tag".to_string(), json!(tag));
                }
                _ => return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".to_string()),
            }
        }
        if let Some(verif) = self
            .verification_state
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !matches!(verif, "none" | "awaiting_verification" | "verified") {
                return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".to_string());
            }
            payload.insert("requirement_verification_state".to_string(), json!(verif));
        }
        if let Some(until) = &self.deferred_until {
            match until.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                None => {
                    payload.insert("requirement_deferred_until".to_string(), Value::Null);
                }
                Some(iso) if iso.len() <= 64 => {
                    payload.insert("requirement_deferred_until".to_string(), json!(iso));
                }
                _ => return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".to_string()),
            }
        }
        if let Some(reason) = &self.defer_reason {
            match reason.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                None => {
                    payload.insert("requirement_defer_reason".to_string(), Value::Null);
                }
                Some(text) if text.encode_utf16().count() <= 500 => {
                    payload.insert("requirement_defer_reason".to_string(), json!(text));
                }
                _ => return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".to_string()),
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn revise_requirement(
    repo_id: Option<String>,
    project_id: Option<String>,
    requirement_id: String,
    expected_revision: u64,
    title: String,
    outcome: String,
    acceptance_criteria: Vec<String>,
    state: Option<String>,
    accepted_evidence_refs: Option<Vec<String>>,
    remaining_work: Option<Vec<String>>,
    dependencies: Option<Vec<String>>,
    task_status: Option<String>,
    priority: Option<String>,
    assignee: Option<String>,
    reconcile_required: Option<bool>,
) -> Result<Value, String> {
    revise_requirement_with_governance(
        repo_id,
        project_id,
        requirement_id,
        expected_revision,
        title,
        outcome,
        acceptance_criteria,
        state,
        accepted_evidence_refs,
        remaining_work,
        dependencies,
        task_status,
        priority,
        assignee,
        reconcile_required,
        RequirementGovernanceRevision::default(),
    )
    .await
}

pub(crate) async fn revise_requirement_with_governance(
    repo_id: Option<String>,
    project_id: Option<String>,
    requirement_id: String,
    expected_revision: u64,
    title: String,
    outcome: String,
    acceptance_criteria: Vec<String>,
    state: Option<String>,
    accepted_evidence_refs: Option<Vec<String>>,
    remaining_work: Option<Vec<String>>,
    dependencies: Option<Vec<String>>,
    task_status: Option<String>,
    priority: Option<String>,
    assignee: Option<String>,
    reconcile_required: Option<bool>,
    governance: RequirementGovernanceRevision,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_SCOPE_REQUIRED".to_string());
    }
    if requirement_id.trim().is_empty()
        || expected_revision == 0
        || title.trim().is_empty()
        || outcome.trim().is_empty()
        || acceptance_criteria.len() > 50
        || acceptance_criteria.iter().any(|item| item.len() > 500)
        || state
            .as_deref()
            .is_some_and(|value| !matches!(value, "open" | "completed" | "cancelled"))
        || task_status.as_deref().is_some_and(|value| {
            !matches!(
                value,
                "planned" | "active" | "waiting_for_user" | "done" | "cancelled"
            )
        })
        || priority
            .as_deref()
            .is_some_and(|value| !matches!(value, "urgent" | "high" | "normal" | "low"))
        || assignee
            .as_ref()
            .is_some_and(|value| value.trim().encode_utf16().count() > 160)
        || remaining_work
            .as_ref()
            .is_some_and(|items| items.len() > 50 || items.iter().any(|item| item.len() > 500))
        || dependencies
            .as_ref()
            .is_some_and(|items| items.len() > 50 || items.iter().any(|id| id.len() > 160))
        || accepted_evidence_refs.as_ref().is_some_and(|refs| {
            refs.len() > 100 || refs.iter().any(|reference| reference.len() > 512)
        })
    {
        return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".to_string());
    }
    let mut payload = json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "requirement_revise",
        "requirement_id": requirement_id,
        "expected_revision": expected_revision,
        "requirement_title": title,
        "requirement_outcome": outcome,
        "requirement_acceptance_criteria": acceptance_criteria,
        "requirement_state": state,
        "requirement_status": task_status,
        "requirement_priority": priority,
        "requirement_assignee": assignee,
        "requirement_accepted_evidence_refs": accepted_evidence_refs,
        "requirement_remaining_work": remaining_work,
        "requirement_dependencies": dependencies,
        "requirement_reconcile_required": reconcile_required,
        "request_id": request_id("requirement-revise")
    });
    if let Some(obj) = payload.as_object_mut() {
        governance.apply_to(obj)?;
    }
    let result = call_project_semantics_tool(payload).await?;
    let data = semantic_facade_data(result);
    let revision = data
        .pointer("/requirement/revision")
        .and_then(Value::as_u64);
    if revision != expected_revision.checked_add(1) {
        return Err(
            "FORGE_DESKTOP_REQUIREMENT_REVISE_NOT_CONFIRMED: refresh before retrying".to_string(),
        );
    }
    if let Some(status) = task_status.as_deref() {
        if data.pointer("/requirement/status").and_then(Value::as_str) != Some(status) {
            return Err(
                "FORGE_DESKTOP_REQUIREMENT_TASK_STATUS_NOT_CONFIRMED: refresh before retrying"
                    .to_string(),
            );
        }
    }
    if let Some(priority) = priority.as_deref() {
        let actual = data
            .pointer("/requirement/priority")
            .and_then(Value::as_str)
            .unwrap_or("");
        if actual != priority {
            return Err(
                "FORGE_DESKTOP_REQUIREMENT_PRIORITY_NOT_CONFIRMED: refresh before retrying"
                    .to_string(),
            );
        }
    }
    if let Some(assignee) = assignee.as_deref() {
        let actual = data
            .pointer("/requirement/assignee")
            .and_then(Value::as_str)
            .unwrap_or("");
        if actual != assignee.trim() {
            return Err(
                "FORGE_DESKTOP_REQUIREMENT_ASSIGNEE_NOT_CONFIRMED: refresh before retrying"
                    .to_string(),
            );
        }
    }
    if let Some(project_id) = project_id.as_deref() {
        if data
            .pointer("/requirement/projectId")
            .and_then(Value::as_str)
            != Some(project_id)
        {
            return Err(
                "FORGE_DESKTOP_REQUIREMENT_PROJECT_NOT_CONFIRMED: refresh before retrying"
                    .to_string(),
            );
        }
    }
    if let Some(remaining_work) = remaining_work.as_ref() {
        let actual = data
            .pointer("/requirement/remainingWork")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>())
            .unwrap_or_default();
        if actual
            != remaining_work
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>()
        {
            return Err(
                "FORGE_DESKTOP_REQUIREMENT_REMAINING_WORK_NOT_CONFIRMED: refresh before retrying"
                    .to_string(),
            );
        }
    }
    if let Some(dependencies) = dependencies.as_ref() {
        let actual = data
            .pointer("/requirement/dependsOnRequirementIds")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect::<Vec<_>>())
            .unwrap_or_default();
        if actual != dependencies.iter().map(String::as_str).collect::<Vec<_>>() {
            return Err(
                "FORGE_DESKTOP_REQUIREMENT_DEPENDENCIES_NOT_CONFIRMED: refresh before retrying"
                    .to_string(),
            );
        }
    }
    Ok(data)
}

#[tauri::command]
pub(crate) async fn create_plan(
    repo_id: Option<String>,
    project_id: Option<String>,
    plan_id: String,
    objective: String,
    requirement_id: Option<String>,
    parent_plan_id: Option<String>,
    expected_requirement_revision: Option<u64>,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_PLAN_CREATE_SCOPE_REQUIRED".to_string());
    }
    if project_id
        .as_deref()
        .is_none_or(|value| value.trim().is_empty())
    {
        return Err("FORGE_NATIVE_BRIDGE_projectId_REQUIRED".to_string());
    }
    if plan_id.trim().is_empty() || objective.trim().is_empty() {
        return Err("FORGE_DESKTOP_PLAN_CREATE_ARGUMENT_REQUIRED".to_string());
    }
    if project_id.is_some()
        && requirement_id
            .as_ref()
            .is_none_or(|value| value.trim().is_empty())
    {
        return Err("FORGE_DESKTOP_PLAN_REQUIREMENT_REQUIRED".to_string());
    }
    if let Some(revision) = expected_requirement_revision {
        if revision == 0
            || requirement_id
                .as_ref()
                .is_none_or(|value| value.trim().is_empty())
        {
            return Err("FORGE_DESKTOP_PLAN_REQUIREMENT_REVISION_INVALID".to_string());
        }
    }
    let scope_key = project_id.as_deref().unwrap_or(&plan_id);
    let mut arguments = json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "plan_create",
        "plan_id": plan_id,
        "requirement_id": requirement_id,
        "parent_plan_id": parent_plan_id,
        "scope_key": scope_key,
        "objective": objective,
        "plan_items": [],
        "request_id": request_id("plan-create")
    });
    if let Some(revision) = expected_requirement_revision {
        arguments["expected_requirement_revision"] = json!(revision);
    }
    let result = call_project_semantics_tool(arguments).await?;
    Ok(semantic_facade_data(result))
}

#[tauri::command]
pub(crate) async fn revise_plan(
    repo_id: Option<String>,
    project_id: Option<String>,
    plan_id: String,
    expected_revision: u64,
    objective: String,
) -> Result<Value, String> {
    if !has_repository_or_project_scope(repo_id.as_ref(), project_id.as_ref()) {
        return Err("FORGE_DESKTOP_PLAN_REVISE_SCOPE_REQUIRED".to_string());
    }
    if project_id
        .as_deref()
        .is_none_or(|value| value.trim().is_empty())
    {
        return Err("FORGE_NATIVE_BRIDGE_projectId_REQUIRED".to_string());
    }
    if plan_id.trim().is_empty() || expected_revision == 0 || objective.trim().is_empty() {
        return Err("FORGE_DESKTOP_PLAN_REVISE_ARGUMENT_INVALID".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "project_id": project_id,
        "operation": "plan_revise",
        "plan_id": plan_id,
        "expected_revision": expected_revision,
        "objective": objective,
        "request_id": request_id("plan-revise")
    }))
    .await?;
    let data = semantic_facade_data(result);
    let revision = data.pointer("/plan/revision").and_then(Value::as_u64);
    if revision != expected_revision.checked_add(1) {
        return Err("FORGE_DESKTOP_PLAN_REVISE_NOT_CONFIRMED: refresh before retrying".to_string());
    }
    Ok(data)
}

pub(crate) async fn read_project_autopilot_statuses(
    repo_id: String,
    checkout_id: String,
    requirement_ids: Vec<String>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty()
        || checkout_id.trim().is_empty()
        || requirement_ids.is_empty()
        || requirement_ids.len() > 100
    {
        return Err("FORGE_DESKTOP_AUTOPILOT_STATUS_ARGUMENT_INVALID".to_string());
    }
    let mut unique_ids = Vec::with_capacity(requirement_ids.len());
    let mut seen = std::collections::HashSet::with_capacity(requirement_ids.len());
    for requirement_id in requirement_ids {
        if requirement_id.trim().is_empty() || requirement_id.len() > 256 {
            return Err("FORGE_DESKTOP_AUTOPILOT_STATUS_ARGUMENT_INVALID".to_string());
        }
        if seen.insert(requirement_id.clone()) {
            unique_ids.push(requirement_id);
        }
    }
    match call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "requirement_ids": unique_ids,
        "operation": "autopilot_statuses",
        "request_id": request_id("project-autopilot-statuses-batch")
    }))
    .await
    {
        Ok(batch_result) => {
            let data = semantic_facade_data(batch_result);
            if data.get("statuses").is_some_and(Value::is_object) {
                return Ok(data);
            }
        }
        Err(err)
            if err.contains("TIMEOUT")
                || err.contains("UNREACHABLE")
                || err.contains("_HTTP_5")
                || err.contains("_HTTP_401") =>
        {
            return Err(err);
        }
        Err(_) => {}
    }
    let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(8));
    let mut join_set = tokio::task::JoinSet::new();
    for requirement_id in unique_ids {
        let permit_sem = semaphore.clone();
        let repo_id = repo_id.clone();
        let checkout_id = checkout_id.clone();
        join_set.spawn(async move {
            let _permit = permit_sem.acquire_owned().await.ok();
            let status = match call_project_semantics_tool(json!({
                "repo_id": repo_id,
                "checkout_id": checkout_id,
                "requirement_id": requirement_id.clone(),
                "operation": "autopilot_status",
                "request_id": request_id("project-autopilot-status")
            }))
            .await
            {
                Ok(value) => semantic_facade_data(value),
                Err(error) => json!({ "error": error }),
            };
            (requirement_id, status)
        });
    }
    let mut statuses = serde_json::Map::new();
    while let Some(joined) = join_set.join_next().await {
        if let Ok((requirement_id, status)) = joined {
            statuses.insert(requirement_id, status);
        }
    }
    Ok(json!({ "statuses": statuses }))
}

#[tauri::command]
pub(crate) async fn autopilot_control(
    repo_id: String,
    checkout_id: String,
    requirement_id: String,
    operation: String,
    confirm_authorization: bool,
    expected_requirement_revision: Option<u64>,
    model: Option<String>,
    max_total_tokens: Option<u64>,
    max_turns: Option<u64>,
    max_tool_calls: Option<u64>,
    checkpoint_plan_ids: Vec<String>,
    approved_checkpoint_run_id: Option<String>,
    approved_checkpoint_plan_id: Option<String>,
    expires_in_minutes: Option<u64>,
    reason: Option<String>,
) -> Result<Value, String> {
    if repo_id.trim().is_empty()
        || checkout_id.trim().is_empty()
        || requirement_id.trim().is_empty()
    {
        return Err("FORGE_DESKTOP_AUTOPILOT_ARGUMENT_REQUIRED".to_string());
    }
    if !matches!(
        operation.as_str(),
        "status" | "authorize" | "start" | "pause" | "resume" | "revoke"
    ) {
        return Err("FORGE_DESKTOP_AUTOPILOT_OPERATION_UNSUPPORTED".to_string());
    }
    if operation == "authorize"
        && !expected_requirement_revision.is_some_and(|revision| revision > 0)
    {
        return Err("FORGE_DESKTOP_AUTOPILOT_EXPECTED_REQUIREMENT_REVISION_REQUIRED".to_string());
    }
    let result = call_project_semantics_tool(json!({
        "repo_id": repo_id,
        "checkout_id": checkout_id,
        "requirement_id": requirement_id,
        "operation": format!("autopilot_{operation}"),
        "confirm_authorization": confirm_authorization,
        "expected_requirement_revision": expected_requirement_revision,
        "model": model,
        "max_total_tokens": max_total_tokens,
        "max_turns": max_turns,
        "max_tool_calls": max_tool_calls,
        "checkpoint_plan_ids": checkpoint_plan_ids,
        "approved_checkpoint_run_id": approved_checkpoint_run_id,
        "approved_checkpoint_plan_id": approved_checkpoint_plan_id,
        "expires_in_minutes": expires_in_minutes,
        "reason": reason,
        "request_id": request_id("autopilot-control")
    }))
    .await?;
    Ok(semantic_facade_data(result))
}

pub(crate) fn project_knowledge_runtime_arguments_with_options(
    repo_id: Option<&str>,
    query: &str,
    recall: bool,
    checkout_id: Option<&str>,
    limit: Option<u64>,
    offset: Option<u64>,
    layer: Option<&str>,
    collapse_derived: Option<bool>,
) -> Value {
    let normalized_repo = repo_id.map(str::trim).filter(|value| !value.is_empty());
    let mut arguments = if recall {
        let mut payload = json!({
            "operation": "get",
            "query": query.trim(),
            "include_learning_recall": true
        });
        if let Some(repo_id) = normalized_repo {
            payload["repo_id"] = json!(repo_id);
        }
        payload
    } else {
        let bounded_limit = limit.unwrap_or(50).clamp(1, 100);
        let mut payload = json!({
            "operation": "get",
            "include_learning_recall": false,
            "knowledge_query": if query.trim().is_empty() { "*" } else { query.trim() },
            "knowledge_limit": bounded_limit
        });
        if let Some(repo_id) = normalized_repo {
            payload["repo_id"] = json!(repo_id);
        }
        if let Some(offset_value) = offset.filter(|value| *value > 0) {
            payload["knowledge_offset"] = json!(offset_value);
        }
        if let Some(layer_value) = layer.filter(|value| matches!(*value, "memory" | "knowledge")) {
            payload["knowledge_layer"] = json!(layer_value);
        }
        if collapse_derived == Some(true) {
            payload["knowledge_collapse_derived"] = json!(true);
        }
        payload
    };
    if let Some(checkout_id) = checkout_id.map(str::trim).filter(|value| !value.is_empty()) {
        if arguments.get("repo_id").is_some() {
            arguments["checkout_id"] = json!(checkout_id);
        }
    }
    arguments
}

#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn project_knowledge_runtime_arguments(
    repo_id: Option<&str>,
    query: &str,
    recall: bool,
    checkout_id: Option<&str>,
) -> Value {
    project_knowledge_runtime_arguments_with_options(
        repo_id,
        query,
        recall,
        checkout_id,
        Some(24),
        None,
        None,
        None,
    )
}

#[tauri::command]
pub(crate) async fn read_project_knowledge(
    repo_id: Option<String>,
    query: String,
    recall: Option<bool>,
    checkout_id: Option<String>,
    limit: Option<u64>,
    offset: Option<u64>,
    layer: Option<String>,
    collapse_derived: Option<bool>,
) -> Result<Value, String> {
    let normalized_repo = repo_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if normalized_repo.is_some_and(|value| value.len() > 256) || query.chars().count() > 160 {
        return Err("FORGE_DESKTOP_KNOWLEDGE_ARGUMENT_INVALID".to_string());
    }
    if recall == Some(true) && query.trim().is_empty() {
        return Err("FORGE_DESKTOP_KNOWLEDGE_RECALL_QUERY_REQUIRED".to_string());
    }

    // rh_context source search was retired. Cognitive reads use the current
    // bounded get contract; repository guidance is resolved independently
    // by the Agent source/context path rather than hidden inside memory recall.
    let arguments = project_knowledge_runtime_arguments_with_options(
        normalized_repo,
        &query,
        recall == Some(true),
        checkout_id.as_deref(),
        limit,
        offset,
        layer.as_deref(),
        collapse_derived,
    );
    let result = call_runtime_tool("rh_context", arguments).await?;

    if recall == Some(true) {
        return result
            .pointer("/data/learningRecall")
            .filter(|value| value.get("advisoryOnly").and_then(Value::as_bool) == Some(true))
            .cloned()
            .ok_or_else(|| "FORGE_DESKTOP_KNOWLEDGE_UNAVAILABLE".to_string());
    }

    result
        .pointer("/data/cognitionAudit")
        .filter(|value| value.get("readonly").and_then(Value::as_bool) == Some(true))
        .cloned()
        .ok_or_else(|| "FORGE_DESKTOP_KNOWLEDGE_UNAVAILABLE".to_string())
}

#[tauri::command]
pub(crate) async fn read_memory_overview(
    repo_id: Option<String>,
    checkout_id: Option<String>,
    force_refresh: Option<bool>,
) -> Result<Value, String> {
    let normalized_repo = repo_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if normalized_repo.is_some_and(|value| value.len() > 256) {
        return Err("FORGE_DESKTOP_KNOWLEDGE_ARGUMENT_INVALID".to_string());
    }
    let mut arguments = json!({
        "operation": "get",
        "include_memory_overview": true,
        "include_learning_recall": false,
        "memory_overview_force_refresh": force_refresh == Some(true)
    });
    if let Some(repo_id) = normalized_repo {
        arguments["repo_id"] = json!(repo_id);
        if let Some(checkout_id) = checkout_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            arguments["checkout_id"] = json!(checkout_id);
        }
    }
    let result = call_runtime_tool("rh_context", arguments).await?;
    result
        .pointer("/data/memoryOverview")
        .filter(|value| value.is_object())
        .cloned()
        .ok_or_else(|| "FORGE_DESKTOP_MEMORY_OVERVIEW_UNAVAILABLE".to_string())
}
