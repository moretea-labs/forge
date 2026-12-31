use super::*;

pub(super) async fn read(operation: &str, args: &Value) -> Result<Value, String> {
    if args.get("projectId").is_some() || args.get("repoId").is_some() {
        return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT".into());
    }
    match operation {
        "read_global_requirements" => {
            let limit = project_pagination_value(args, "limit", 100, 1, 100)?;
            let offset = project_pagination_value(args, "offset", 0, 0, 100000)?;
            let mut list_args = json!({
                "limit": limit, "offset": offset,
                "sort_by": "updated_at", "sort_order": "desc"
            });
            if let Some(priority) = args
                .get("priority")
                .or_else(|| args.get("priorityFilter"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            {
                if !matches!(priority, "low" | "normal" | "high" | "urgent") {
                    return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_FILTER_INVALID".into());
                }
                list_args["requirement_priority"] = json!(priority);
            }
            if let Some(triage) = args
                .get("triageStage")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            {
                if !matches!(triage, "inbox" | "ready") {
                    return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_FILTER_INVALID".into());
                }
                list_args["requirement_triage_stage"] = json!(triage);
            }
            if let Some(journey) = args
                .get("journeyTag")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            {
                if journey.encode_utf16().count() > 120 {
                    return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_FILTER_INVALID".into());
                }
                list_args["requirement_journey_tag"] = json!(journey);
            }
            if let Some(verif) = args
                .get("verificationState")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            {
                if !matches!(verif, "none" | "awaiting_verification" | "verified") {
                    return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_FILTER_INVALID".into());
                }
                list_args["requirement_verification_state"] = json!(verif);
            }
            if let Some(deferred) = args
                .get("deferred")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
            {
                if !matches!(deferred, "deferred" | "active") {
                    return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_FILTER_INVALID".into());
                }
                list_args["requirement_deferred"] = json!(deferred);
            }
            if let Some(query) = args
                .get("searchQuery")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if query.encode_utf16().count() > 200 {
                    return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_FILTER_INVALID".into());
                }
                list_args["search_query"] = json!(query);
            }
            let response = call_runtime_tool(
                "capability_execute",
                json!({
                    "capability_id": "controller.project_semantics",
                    "action": "requirement_list",
                    "arguments": list_args,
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

pub(super) async fn create(args: &Value) -> Result<Value, String> {
    if args.get("projectId").is_some() || args.get("repoId").is_some() {
        return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT".into());
    }
    let id = required_bounded(args, "requirementId", 160)?;
    let title = required_bounded(args, "title", 240)?;
    let outcome = required_bounded(args, "outcome", 4000)?;
    let criteria: Vec<String> = match args.get("acceptanceCriteria") {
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
    };
    let mut action_args = json!({
        "requirement_id": id,
        "requirement_title": title,
        "requirement_outcome": outcome,
        "requirement_acceptance_criteria": criteria,
    });
    if let Some(status) = args
        .get("taskStatus")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !matches!(
            status,
            "planned" | "active" | "waiting_for_user" | "blocked"
        ) {
            return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID".into());
        }
        action_args["requirement_status"] = json!(status);
    }
    if let Some(priority) = args
        .get("priority")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !matches!(priority, "low" | "normal" | "high" | "urgent") {
            return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID".into());
        }
        action_args["requirement_priority"] = json!(priority);
    }
    if let Some(assignee) = args
        .get("assignee")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if assignee.encode_utf16().count() > 160 {
            return Err("FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID".into());
        }
        action_args["requirement_assignee"] = json!(assignee);
    }
    let response = call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "controller.project_semantics",
            "action": "requirement_create",
            "arguments": action_args,
            "request_id": request_id("global-requirement-create")
        }),
    )
    .await?;
    let data = semantic_facade_data(response);
    if data
        .pointer("/requirement/requirementId")
        .and_then(Value::as_str)
        != Some(id.as_str())
    {
        return Err(
            "FORGE_DESKTOP_REQUIREMENT_CREATE_NOT_CONFIRMED: refresh before retrying".into(),
        );
    }
    Ok(data)
}

pub(super) async fn revise(args: &Value) -> Result<Value, String> {
    if args.get("projectId").is_some() || args.get("repoId").is_some() {
        return Err("FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT".into());
    }
    let id = required_bounded(args, "requirementId", 160)?;
    let expected_revision = args
        .get("expectedRevision")
        .and_then(Value::as_u64)
        .filter(|rev| *rev > 0)
        .ok_or("FORGE_NATIVE_BRIDGE_EXPECTED_REVISION_REQUIRED")?;
    let title = required_bounded(args, "title", 240)?;
    let outcome = required_bounded(args, "outcome", 4000)?;
    let criteria: Vec<String> = args
        .get("acceptanceCriteria")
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
        .collect();
    let mut action_args = json!({
        "requirement_id": id,
        "expected_revision": expected_revision,
        "requirement_title": title,
        "requirement_outcome": outcome,
        "requirement_acceptance_criteria": criteria,
    });
    if let Some(state) = args
        .get("state")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        action_args["requirement_state"] = json!(state);
    }
    if let Some(status) = args
        .get("taskStatus")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !matches!(
            status,
            "planned" | "active" | "waiting_for_user" | "blocked" | "done" | "cancelled"
        ) {
            return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
        }
        action_args["requirement_status"] = json!(status);
    }
    if let Some(priority) = args
        .get("priority")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !matches!(priority, "low" | "normal" | "high" | "urgent") {
            return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
        }
        action_args["requirement_priority"] = json!(priority);
    }
    if let Some(assignee) = args
        .get("assignee")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if assignee.encode_utf16().count() > 160 {
            return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
        }
        action_args["requirement_assignee"] = json!(assignee);
    }
    if let Some(evidence_value) = args.get("acceptedEvidenceRefs").filter(|v| !v.is_null()) {
        let refs: Vec<String> = evidence_value
            .as_array()
            .filter(|items| {
                items.len() <= 100
                    && items
                        .iter()
                        .all(|item| item.as_str().is_some_and(|text| text.len() <= 512))
            })
            .ok_or("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID")?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        action_args["requirement_accepted_evidence_refs"] = json!(refs);
    }
    if let Some(remaining_value) = args.get("remainingWork").filter(|v| !v.is_null()) {
        let items: Vec<String> = remaining_value
            .as_array()
            .filter(|items| {
                items.len() <= 50
                    && items
                        .iter()
                        .all(|item| item.as_str().is_some_and(|text| text.len() <= 500))
            })
            .ok_or("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID")?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        action_args["requirement_remaining_work"] = json!(items);
    }
    if let Some(reconcile_required) = args.get("reconcileRequired").and_then(Value::as_bool) {
        action_args["requirement_reconcile_required"] = json!(reconcile_required);
    }
    if let Some(triage) = args
        .get("triageStage")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !matches!(triage, "inbox" | "ready") {
            return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
        }
        action_args["requirement_triage_stage"] = json!(triage);
    }
    if let Some(val) = args.get("journeyTag") {
        if val.is_null() {
            action_args["requirement_journey_tag"] = Value::Null;
        } else if let Some(s) = val.as_str() {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                action_args["requirement_journey_tag"] = Value::Null;
            } else if trimmed.encode_utf16().count() > 120 {
                return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
            } else {
                action_args["requirement_journey_tag"] = json!(trimmed);
            }
        } else {
            return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
        }
    }
    if let Some(verif) = args
        .get("verificationState")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !matches!(verif, "none" | "awaiting_verification" | "verified") {
            return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
        }
        action_args["requirement_verification_state"] = json!(verif);
    }
    if let Some(val) = args.get("deferredUntil") {
        if val.is_null() {
            action_args["requirement_deferred_until"] = Value::Null;
        } else if let Some(s) = val.as_str() {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                action_args["requirement_deferred_until"] = Value::Null;
            } else if trimmed.len() > 64 {
                return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
            } else {
                action_args["requirement_deferred_until"] = json!(trimmed);
            }
        } else {
            return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
        }
    }
    if let Some(val) = args.get("deferReason") {
        if val.is_null() {
            action_args["requirement_defer_reason"] = Value::Null;
        } else if let Some(s) = val.as_str() {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                action_args["requirement_defer_reason"] = Value::Null;
            } else if trimmed.encode_utf16().count() > 500 {
                return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
            } else {
                action_args["requirement_defer_reason"] = json!(trimmed);
            }
        } else {
            return Err("FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID".into());
        }
    }
    let response = call_runtime_tool(
        "capability_execute",
        json!({
            "capability_id": "controller.project_semantics",
            "action": "requirement_revise",
            "arguments": action_args,
            "request_id": request_id("global-requirement-revise")
        }),
    )
    .await?;
    let data = semantic_facade_data(response);
    if data
        .pointer("/requirement/requirementId")
        .and_then(Value::as_str)
        != Some(id.as_str())
        || data
            .pointer("/requirement/revision")
            .and_then(Value::as_u64)
            != expected_revision.checked_add(1)
    {
        return Err(
            "FORGE_DESKTOP_REQUIREMENT_REVISE_NOT_CONFIRMED: refresh before retrying".into(),
        );
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn global_activity_rejects_implicit_project_and_repository_filters() {
        for op in [
            "read_global_requirements",
            "read_global_requirement_detail",
            "create_global_requirement",
            "revise_global_requirement",
        ] {
            for args in [json!({"repoId":"r"}), json!({"projectId":"p"})] {
                let result = tauri::async_runtime::block_on(dispatch(op, &args));
                assert_eq!(
                    result.unwrap_err(),
                    "FORGE_DESKTOP_GLOBAL_REQUIREMENT_SCOPE_CONFLICT"
                );
            }
        }
    }

    #[test]
    fn global_requirement_list_rejects_invalid_funnel_and_priority_filters() {
        for bad_args in [
            json!({"priority": "critical"}),
            json!({"triageStage": "archived"}),
            json!({"verificationState": "pending"}),
            json!({"deferred": "maybe"}),
        ] {
            let res =
                tauri::async_runtime::block_on(dispatch("read_global_requirements", &bad_args));
            assert_eq!(
                res.unwrap_err(),
                "FORGE_DESKTOP_GLOBAL_REQUIREMENT_FILTER_INVALID"
            );
        }
    }

    #[test]
    fn global_requirement_revise_validates_governance_fields() {
        for extra in [
            json!({"triageStage": "invalid"}),
            json!({"verificationState": "invalid"}),
            json!({"journeyTag": 123}),
            json!({"deferredUntil": 123}),
            json!({"deferReason": 123}),
        ] {
            let mut body = json!({
                "requirementId": "REQ-STANDALONE-1",
                "expectedRevision": 1,
                "title": "Check",
                "outcome": "Goal",
                "acceptanceCriteria": []
            });
            for (k, v) in extra.as_object().unwrap() {
                body[k] = v.clone();
            }
            let res = tauri::async_runtime::block_on(dispatch("revise_global_requirement", &body));
            assert_eq!(
                res.unwrap_err(),
                "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
            );
        }
    }

    #[test]
    fn global_requirement_create_and_revise_validate_inputs_before_runtime_call() {
        let bad_priority = tauri::async_runtime::block_on(dispatch(
            "create_global_requirement",
            &json!({
                "requirementId": "REQ-STANDALONE-1",
                "title": "Check inbox",
                "outcome": "Summarize unread items",
                "priority": "critical"
            }),
        ));
        assert_eq!(
            bad_priority.unwrap_err(),
            "FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID"
        );

        let missing_rev = tauri::async_runtime::block_on(dispatch(
            "revise_global_requirement",
            &json!({
                "requirementId": "REQ-STANDALONE-1",
                "expectedRevision": 0,
                "title": "Check inbox",
                "outcome": "Summarize unread items",
                "acceptanceCriteria": []
            }),
        ));
        assert_eq!(
            missing_rev.unwrap_err(),
            "FORGE_NATIVE_BRIDGE_EXPECTED_REVISION_REQUIRED"
        );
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
