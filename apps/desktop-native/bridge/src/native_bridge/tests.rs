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
fn requirement_create_and_revise_reject_oversized_acceptance_criteria_before_runtime_call() {
    let too_many: Vec<String> = (1..=51).map(|i| format!("c-{i}")).collect();
    let too_long = vec!["a".repeat(501)];

    let create_many = tauri::async_runtime::block_on(create_requirement(
        Some("repo-1".into()),
        None,
        "REQ-NEW".into(),
        "Task".into(),
        "Outcome".into(),
        too_many.clone(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    ));
    assert_eq!(
        create_many.unwrap_err(),
        "FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID"
    );

    let create_long = tauri::async_runtime::block_on(create_requirement(
        Some("repo-1".into()),
        None,
        "REQ-NEW".into(),
        "Task".into(),
        "Outcome".into(),
        too_long.clone(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    ));
    assert_eq!(
        create_long.unwrap_err(),
        "FORGE_DESKTOP_REQUIREMENT_CREATE_METADATA_INVALID"
    );

    let revise_long = tauri::async_runtime::block_on(revise_requirement(
        Some("repo-1".into()),
        None,
        "REQ-1".into(),
        1,
        "Task".into(),
        "Outcome".into(),
        too_long,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    ));
    assert_eq!(
        revise_long.unwrap_err(),
        "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
    );
}

#[test]
fn global_requirement_revise_rejects_oversized_evidence_and_remaining_work_instead_of_truncating() {
    let base = |extra: serde_json::Value| {
        let mut obj = serde_json::json!({
            "requirementId": "REQ-GLOBAL-1",
            "expectedRevision": 1,
            "title": "Global Task",
            "outcome": "Outcome",
            "acceptanceCriteria": ["ok"],
        });
        if let (Some(map), Some(extra_map)) = (obj.as_object_mut(), extra.as_object()) {
            for (k, v) in extra_map {
                map.insert(k.clone(), v.clone());
            }
        }
        obj
    };

    let too_many_refs: Vec<String> = (1..=101).map(|i| format!("ref-{i}")).collect();
    assert_eq!(
        tauri::async_runtime::block_on(super::global_activity::revise(&base(
            serde_json::json!({ "acceptedEvidenceRefs": too_many_refs })
        )))
        .unwrap_err(),
        "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
    );

    let too_long_ref = vec!["r".repeat(513)];
    assert_eq!(
        tauri::async_runtime::block_on(super::global_activity::revise(&base(
            serde_json::json!({ "acceptedEvidenceRefs": too_long_ref })
        )))
        .unwrap_err(),
        "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
    );

    let too_many_remaining: Vec<String> = (1..=51).map(|i| format!("rem-{i}")).collect();
    assert_eq!(
        tauri::async_runtime::block_on(super::global_activity::revise(&base(
            serde_json::json!({ "remainingWork": too_many_remaining })
        )))
        .unwrap_err(),
        "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
    );

    let too_long_remaining = vec!["w".repeat(501)];
    assert_eq!(
        tauri::async_runtime::block_on(super::global_activity::revise(&base(
            serde_json::json!({ "remainingWork": too_long_remaining })
        )))
        .unwrap_err(),
        "FORGE_DESKTOP_REQUIREMENT_REVISE_ARGUMENT_INVALID"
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
            None,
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

    let revise_without_scope =
        tauri::async_runtime::block_on(revise_plan(None, None, "PLAN-1".into(), 1, "Goal".into()));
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
    let error = Some("FORGE_DESKTOP_REQUIREMENT_HIERARCHY_NOT_CONFIRMED: refresh before retrying");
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
    let missing = json!({"requirement": {"requirementId": "REQ-child", "projectId": "PROJECT-a"}});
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

    let plan_list = tauri::async_runtime::block_on(dispatch("read_project_plan_list", &json!({})));
    assert_eq!(
        plan_list.unwrap_err(),
        "FORGE_DESKTOP_PLAN_LIST_SCOPE_REQUIRED"
    );

    let plan_detail =
        tauri::async_runtime::block_on(dispatch("read_plan_detail", &json!({"planId":"PLAN-1"})));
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
    let oversized_plugin = tauri::async_runtime::block_on(dispatch(
        "read_plugin_authorizations",
        &json!({"pluginId": "p".repeat(65)}),
    ));
    assert_eq!(oversized_plugin.unwrap_err(), "FORGE_NATIVE_BRIDGE_pluginId_TOO_LONG");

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
        Some("figma"),
    )
    .expect("complete authorization projection");
    assert_eq!(projected["totalCount"], 1);
    assert_eq!(projected["truncated"], false);
    assert_eq!(projected["authorizations"][0]["grantId"], "grant-figma");

    assert!(project_plugin_authorizations(
        &json!({
            "result": { "authorizations": [{ "grantId": "missing-plugin-id" }] }
        }),
        Some("figma")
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

    let legacy_items = (0..50)
        .map(|index| {
            if index == 0 {
                json!({"requestId":"global-legacy","updatedAt":"2026-11-09T00:00:00Z"})
            } else {
                json!({"requestId":format!("other-{index}"),"targetScope":{"repoId":"repo-other"}})
            }
        })
        .collect::<Vec<_>>();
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
        knowledge_memory_address("workspace", "workspace-personal", "learning:direct:abc").unwrap(),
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
        save_workflow_policy_to_path(&path, "content-publish".into(), false, false, None).unwrap();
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

    let revoked =
        revoke_brokered_credential_in_path(&path, cred_ref.clone(), Some("rotation test".into()))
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
    fs::create_dir_all(home.join(".forge")).unwrap();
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
    let reviewed_policy = json!({
        "security": {
            "reviewed_findings": [
                { "ruleId": "vscode-folder-open-task", "filePath": tasks_str },
                { "ruleId": "apple-script-exec", "filePath": tasks_str }
            ]
        }
    })
    .to_string();

    // Untrusted repo-local policy files must NOT suppress security findings.
    fs::write(repo.join(".ai/harness/policy.json"), &reviewed_policy).unwrap();
    let repo_policy_scan = run_local_security_scan_with_roots(Some(&home), Some(&repo)).unwrap();
    assert_eq!(repo_policy_scan["status"], "fail");
    assert_eq!(repo_policy_scan["summary"]["activeHigh"], 1);
    assert_eq!(repo_policy_scan["summary"]["activeMedium"], 1);

    // Only user-home ~/.forge/config.json exceptions are trusted.
    fs::write(home.join(".forge/config.json"), &reviewed_policy).unwrap();
    let rescanned = run_local_security_scan_with_roots(Some(&home), Some(&repo)).unwrap();
    assert_eq!(rescanned["status"], "ok");
    assert_eq!(rescanned["summary"]["activeHigh"], 0);
    assert_eq!(rescanned["summary"]["activeMedium"], 0);
    assert_eq!(rescanned["summary"]["reviewed"], 2);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn parse_checkpoint_plan_ids_fails_closed_on_oversized_or_invalid_entries() {
    assert_eq!(
        parse_checkpoint_plan_ids(&json!({})).unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(
        parse_checkpoint_plan_ids(&json!({ "checkpointPlanIds": [] })).unwrap(),
        Vec::<String>::new()
    );
    let ok_ids: Vec<String> = (0..64).map(|i| format!("plan-{i}")).collect();
    assert_eq!(
        parse_checkpoint_plan_ids(&json!({ "checkpointPlanIds": ok_ids }))
            .unwrap()
            .len(),
        64
    );
    let too_many: Vec<String> = (0..65).map(|i| format!("plan-{i}")).collect();
    assert_eq!(
        parse_checkpoint_plan_ids(&json!({ "checkpointPlanIds": too_many })).unwrap_err(),
        "FORGE_NATIVE_BRIDGE_checkpointPlanIds_INVALID"
    );
    assert_eq!(
        parse_checkpoint_plan_ids(&json!({ "checkpointPlanIds": ["plan-1", 42] })).unwrap_err(),
        "FORGE_NATIVE_BRIDGE_checkpointPlanIds_INVALID"
    );
    assert_eq!(
        parse_checkpoint_plan_ids(&json!({ "checkpointPlanIds": ["plan-1", ""] })).unwrap_err(),
        "FORGE_NATIVE_BRIDGE_checkpointPlanIds_INVALID"
    );
    assert_eq!(
        parse_checkpoint_plan_ids(&json!({ "checkpointPlanIds": "plan-1" })).unwrap_err(),
        "FORGE_NATIVE_BRIDGE_checkpointPlanIds_INVALID"
    );
}

#[test]
fn push_event_frame_formats_only_supported_events() {
    let payload = json!({ "operation": "create_requirement" });
    let frame = worker::format_push_event_frame("task.updated", &payload).unwrap();
    let parsed: Value = serde_json::from_str(&frame).unwrap();
    assert_eq!(parsed["event"], "task.updated");
    assert!(parsed.get("id").is_none());
    assert!(worker::format_push_event_frame("decision.created", &payload).is_some());
    assert!(worker::format_push_event_frame("autopilot.changed", &payload).is_some());
    assert!(worker::format_push_event_frame("unknown.event", &payload).is_none());
}
