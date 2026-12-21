use super::*;

#[test]
fn local_api_compaction_preserves_latest_user_task_across_tool_rounds() {
    let mut history = vec![
        json!({"role":"user","content":"old task: add feature A"}),
        json!({"role":"assistant","content":"done"}),
        json!({"role":"user","content":"new task: fix bug B"}),
    ];
    for index in 0..14 {
        history.push(json!({"role":"assistant","tool_calls":[{
            "id":format!("call-{index}"),"type":"function",
            "function":{"name":"search_code","arguments":"{}"}
        }]}));
        history.push(json!({"role":"tool","tool_call_id":format!("call-{index}"),
            "content":"actual Forge receipt"}));
    }
    assert!(compact_local_api_history(&mut history));
    assert_eq!(history[0]["content"], "old task: add feature A");
    assert_eq!(history[1]["content"], "new task: fix bug B");
    assert!(history[2]["content"]
        .as_str()
        .unwrap()
        .contains("supersedes"));
    assert_eq!(history.last().unwrap()["tool_call_id"], "call-13");
}

#[test]
fn anthropic_compaction_does_not_keep_orphan_tool_results_as_user_instructions() {
    let mut history = vec![
        json!({"role":"user","content":"old task"}),
        json!({"role":"assistant","content":[{"type":"text","text":"ready"}]}),
        json!({"role":"user","content":"latest human task"}),
    ];
    for index in 0..14 {
        let id = format!("toolu_{index}");
        history.push(json!({"role":"assistant","content":[{
            "type":"tool_use","id":id,"name":"read_file","input":{}
        }]}));
        history.push(json!({"role":"user","content":[{
            "type":"tool_result","tool_use_id":id,"content":"Forge read receipt"
        }]}));
    }
    assert!(compact_local_api_history(&mut history));
    assert_eq!(history[0]["content"], "old task");
    assert_eq!(history[1]["content"], "latest human task");
    assert!(history[2]["content"]
        .as_str()
        .unwrap()
        .contains("compacted"));
    for (index, entry) in history.iter().enumerate() {
        let Some(blocks) = entry.get("content").and_then(Value::as_array) else {
            continue;
        };
        for block in blocks {
            if block["type"] != "tool_result" {
                continue;
            }
            assert!(index > 0, "orphan Anthropic tool result");
            let id = block["tool_use_id"].as_str().unwrap();
            assert_eq!(history[index - 1]["role"], "assistant");
            assert!(
                history[index - 1]["content"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|tool| tool["type"] == "tool_use" && tool["id"] == id),
                "tool result requires its matching tool_use"
            );
        }
    }
    assert_eq!(
        history
            .iter()
            .filter(|item| item.get("content").and_then(Value::as_str).is_some())
            .count(),
        3
    );
}

#[test]
fn anthropic_compaction_preserves_multimodal_human_request() {
    let multimodal = json!([
        {"type":"text","text":"inspect this screenshot"},
        {"type":"image","source":{"type":"base64","media_type":"image/png","data":"aGVsbG8="}}
    ]);
    let mut history = vec![
        json!({"role":"user","content":"first task"}),
        json!({"role":"assistant","content":[{"type":"text","text":"ready"}]}),
        json!({"role":"user","content":multimodal.clone()}),
    ];
    for index in 0..14 {
        let id = format!("toolu_{index}");
        history.push(json!({"role":"assistant","content":[{
            "type":"tool_use","id":id,"name":"read_file","input":{}
        }]}));
        history.push(json!({"role":"user","content":[{
            "type":"tool_result","tool_use_id":id,"content":"read result"
        }]}));
    }
    assert!(compact_local_api_history(&mut history));
    assert_eq!(
        history[1]["content"], multimodal,
        "real user image context should survive compaction"
    );
    assert!(history[2]["content"]
        .as_str()
        .unwrap()
        .contains("compacted"));
}

#[test]
fn local_verification_requires_focused_command_evidence() {
    assert!(local_verification_command(
        &json!({"command":["cargo","test","--manifest-path","x"]})
    ));
    assert!(local_verification_command(
        &json!({"command":["swift","test"]})
    ));
    assert!(local_verification_command(
        &json!({"command":["bash","-lc","cd app && npm run check"]})
    ));
    assert!(local_verification_command(
        &json!({"command":["./verify.sh"]})
    ));
    assert!(local_verification_command(
        &json!({"command":["./scripts/check-release.sh","--focused"]})
    ));
    assert!(local_verification_command(
        &json!({"command":["./tests/test_unit.sh"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["verify.sh"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["./scripts/build.sh"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["./scripts/../verify.sh"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["./verify.py"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["./verify.sh","--help"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["git","diff","--check"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["bash","-lc","git diff --check"]})
    ));
    assert!(local_verification_command(
        &json!({"command":["npm","run","check","--prefix","apps/desktop"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["npm","config","get","test"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["cargo","metadata","--features","test"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["swift","package","describe","build"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["python3","-m","pytest","--collect-only"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["pytest","--collect-only"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["bash","-lc","npm run check --silent; true"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["bash","-lc","npm run check || true"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["bash","-lc","echo \"fake && npm run check && output\""]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["bash","-lc","echo fake # && npm run check"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["bash","-lc","echo fake && npm run check"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["cargo","test","--help"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["xcodebuild","-destination","build","-showBuildSettings"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["xcodebuild","-scheme","build","-showBuildSettings"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["git","status"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["echo","tests passed"]})
    ));
    assert!(!local_verification_command(
        &json!({"command":["bash","-lc","echo cargo test"]})
    ));
    assert!(!local_verification_command(&json!({"command":[]})));
}

#[test]
fn local_api_access_mode_instruction_matches_repository_policy() {
    let readonly = local_api_access_mode_instruction(false);
    let full_access = local_api_access_mode_instruction(true);
    assert!(readonly.contains("read-only"));
    assert!(!readonly.contains("Full Access"));
    assert!(full_access.contains("Full Access"));
    assert!(!full_access.contains("read-only"));
}

#[test]
fn local_api_budget_pause_is_explicit_and_keeps_effect_receipt() {
    let events = [json!({"name":"apply_patch","ok":true,"requestId":"effect-123"})];
    let value = local_api_budget_pause("tool_call_budget_limit", 40, &events);
    assert_eq!(value["incomplete"], true);
    assert_eq!(value["pauseCode"], "tool_call_budget_limit");
    assert_eq!(value["pauseParams"]["totalCalls"], 40);
    assert_eq!(value["toolActivityCount"], 40);
    assert_eq!(value["toolEvents"][0]["requestId"], "effect-123");
    assert!(value["output"].as_str().unwrap().contains("not confirmed"));
}

#[test]
fn local_tool_adapter_matches_provider_catalog_and_effect_gates() {
    let source = include_str!("../resources/forge-local-tool.mjs");
    let adapter_body = source
        .split_once("const tools = Object.freeze({")
        .expect("direct adapter catalog")
        .1
        .split_once("\n});")
        .expect("direct adapter catalog end")
        .0;
    let mut adapters = std::collections::BTreeMap::new();
    for line in adapter_body.lines() {
        let line = line.trim().trim_end_matches(',');
        let Some((name, definition)) = line.split_once(": { name: '") else {
            continue;
        };
        let (canonical_name, effect) = definition
            .split_once("', effect: ")
            .expect("adapter entry has canonical tool and effect");
        let effect = effect.strip_suffix(" }").expect("adapter entry end");
        adapters.insert(
            name.to_string(),
            (canonical_name.to_string(), effect == "true"),
        );
    }
    let names = |items: &[Value]| {
        items
            .iter()
            .filter_map(|item| {
                item.pointer("/function/name")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .collect::<std::collections::BTreeSet<_>>()
    };
    let all_catalog = local_tool_catalog(true);
    let all = names(&all_catalog);
    let readonly_catalog = local_tool_catalog(false);
    let readonly = names(&readonly_catalog);
    assert_eq!(
        adapters
            .keys()
            .cloned()
            .collect::<std::collections::BTreeSet<_>>(),
        all,
        "the provider-facing catalog and direct adapter must expose the same tool names"
    );
    for (name, (canonical_name, effect)) in adapters {
        assert!(
            !canonical_name.is_empty(),
            "{name} must resolve to a canonical Forge tool"
        );
        assert_eq!(
            effect,
            !readonly.contains(&name),
            "effect grant mismatch for {name}"
        );
    }
    assert!(source.contains("repository-tool-dispatch.ts"));
    assert!(source.contains("callRepositoryTool(controllerHome, tool.name"));
    assert!(
        source.contains("callProcessTool"),
        "managed Process controls use their canonical dispatcher"
    );
    assert!(
        !source.contains("adapters/mcp/"),
        "local Agent tools must stay below transport adapters"
    );
    assert!(
        source.contains("capability-registry.ts"),
        "Forge capability discovery uses the protocol-neutral registry"
    );
    assert!(
        source.contains("runtime-status-client.ts"),
        "Forge status uses the protocol-neutral runtime observer"
    );
    assert!(
        source.contains("requirement-store.ts"),
        "Forge project context reads canonical semantic stores"
    );
    assert!(
        source.contains("agent-extension-discovery.ts"),
        "extension discovery uses the protocol-neutral inventory owner"
    );
}

#[test]
fn local_tool_catalog_exposes_read_only_forge_semantics_without_mutators() {
    let catalog = local_tool_catalog(false);
    let tool = catalog
        .iter()
        .find(|item| {
            item.pointer("/function/name").and_then(Value::as_str) == Some("forge_project")
        })
        .expect("forge_project tool");
    let operations = tool
        .pointer("/function/parameters/properties/operation/enum")
        .and_then(Value::as_array)
        .expect("semantic operation enum")
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    assert!(operations.contains(&"project_get"));
    assert!(operations.contains(&"requirement_get"));
    assert!(operations.contains(&"autopilot_status"));
    assert!(operations.contains(&"plan_get"));
    assert!(!operations.contains(&"requirement_revise"));
    assert!(!operations.contains(&"autopilot_start"));
    assert!(!operations.contains(&"plan_create"));
}

#[test]
fn local_tool_forge_capability_execution_is_effect_gated_and_request_identity_is_host_owned() {
    let readonly = local_tool_catalog(false);
    assert!(readonly.iter().all(
        |item| item.pointer("/function/name").and_then(Value::as_str)
            != Some("forge_capability_execute")
    ));
    let full = local_tool_catalog(true);
    let tool = full
        .iter()
        .find(|item| {
            item.pointer("/function/name").and_then(Value::as_str)
                == Some("forge_capability_execute")
        })
        .expect("effectful Forge capability tool");
    let properties = tool
        .pointer("/function/parameters/properties")
        .and_then(Value::as_object)
        .expect("capability schema properties");
    assert!(properties.contains_key("capability_id"));
    assert!(properties.contains_key("action"));
    assert!(properties.contains_key("arguments"));
    let capability_ids = properties
        .get("capability_id")
        .and_then(|value| value.get("enum"))
        .and_then(Value::as_array)
        .expect("neutralized capability id enum");
    assert_eq!(
        capability_ids,
        &vec![Value::String("controller.plugins".to_string())]
    );
    let actions = properties
        .get("action")
        .and_then(|value| value.get("enum"))
        .and_then(Value::as_array)
        .expect("neutralized action enum");
    assert!(actions.contains(&Value::String("get".to_string())));
    assert!(actions.contains(&Value::String("install_official".to_string())));
    assert!(
        !properties.contains_key("request_id"),
        "request identity is injected by the Client"
    );
    assert!(tool
        .pointer("/function/description")
        .and_then(Value::as_str)
        .unwrap()
        .contains("forge_context"));
}

#[test]
fn local_tool_catalog_requires_user_grant_for_effects() {
    let readonly = local_tool_catalog(false);
    let names = |items: &[Value]| {
        items
            .iter()
            .filter_map(|item| {
                item.pointer("/function/name")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>()
    };
    let readonly_names = names(&readonly);
    assert!(readonly_names.contains(&"read_file".to_string()));
    assert!(readonly_names.contains(&"search_code".to_string()));
    assert!(readonly_names.contains(&"recall_knowledge".to_string()));
    assert!(readonly_names.contains(&"git_status".to_string()));
    assert!(readonly_names.contains(&"forge_project".to_string()));
    assert!(readonly_names.contains(&"forge_context".to_string()));
    assert!(readonly_names.contains(&"forge_status".to_string()));
    assert!(readonly_names.contains(&"forge_extensions".to_string()));
    assert!(!readonly_names.contains(&"selected_skill_context".to_string()));
    let extension_tool = readonly
        .iter()
        .find(|item| {
            item.pointer("/function/name").and_then(Value::as_str) == Some("forge_extensions")
        })
        .expect("forge_extensions tool");
    let extension_properties = extension_tool
        .pointer("/function/parameters/properties")
        .and_then(Value::as_object)
        .expect("forge_extensions properties");
    assert!(
        !extension_properties.contains_key("selected_skill_ids"),
        "selected Skill content remains Native-client-only"
    );
    assert!(
        !extension_properties.contains_key("invoked_command"),
        "Command template expansion remains Native-client-only"
    );
    assert!(
        !extension_properties.contains_key("selected_agent_profile_id"),
        "Agent Profile instructions remain Native-client-only"
    );
    assert!(!readonly_names.contains(&"forge_capability_execute".to_string()));
    assert!(!readonly_names.contains(&"run_command".to_string()));
    assert!(!readonly_names.contains(&"apply_patch".to_string()));
    assert!(!readonly_names.contains(&"process_cancel".to_string()));
    assert!(!readonly_names.contains(&"record_learning".to_string()));
    assert!(!readonly_names.contains(&"memory_feedback".to_string()));
    let with_permission_catalog = local_tool_catalog(true);
    let with_permission = names(&with_permission_catalog);
    assert!(with_permission.contains(&"record_learning".to_string()));
    assert!(with_permission.contains(&"recall_knowledge".to_string()));
    assert!(with_permission.contains(&"memory_feedback".to_string()));
    assert!(with_permission.contains(&"forge_capability_execute".to_string()));
    assert!(with_permission.contains(&"run_command".to_string()));
    assert!(with_permission.contains(&"apply_patch".to_string()));
    assert!(with_permission.contains(&"process_cancel".to_string()));
}

#[test]
fn local_tool_timeout_matches_tool_budget_and_effect_safety() {
    assert_eq!(
        local_tool_execution_timeout("read_file", &json!({})).as_secs(),
        90
    );
    assert_eq!(
        local_tool_execution_timeout("run_command", &json!({"timeout_ms":1000})).as_secs(),
        61
    );
    assert_eq!(
        local_tool_execution_timeout("run_command", &json!({})).as_secs(),
        120
    );
    assert_eq!(
        local_tool_execution_timeout("run_command", &json!({"timeout_ms":300_000})).as_secs(),
        120
    );
    assert_eq!(
        local_tool_execution_timeout("apply_patch", &json!({})).as_secs(),
        180
    );
    assert_eq!(
        local_tool_timeout_error("git_status"),
        "FORGE_DESKTOP_LOCAL_TOOL_TIMEOUT"
    );
    assert_eq!(
        local_tool_timeout_error("apply_patch"),
        "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"
    );
    assert_eq!(
        local_tool_timeout_error("forge_capability_execute"),
        "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"
    );
    assert_eq!(
        local_tool_timeout_error("process_cancel"),
        "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"
    );
}

#[test]
fn local_tool_failure_phase_distinguishes_unknown_results_from_terminal_failures() {
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_DELIVERY_UNKNOWN"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_FAILED"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_RESULT_TOO_LARGE"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_RESULT_INVALID"),
        "unknown"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_RUNNER_UNAVAILABLE"),
        "failed"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_ARGUMENTS_INVALID"),
        "failed"
    );
    assert_eq!(
        local_tool_failure_phase("FORGE_DESKTOP_LOCAL_TOOL_TIMEOUT"),
        "failed"
    );
}

#[test]
fn repository_access_policy_is_the_effect_authority() {
    let full = json!({
        "repository":{"repoId":"repo_a"},
        "repositoryPolicy":{"repoId":"repo_a","mode":"full_access"}
    });
    assert!(repository_access_allows_effects(&full, "repo_a"));
    let request = json!({
        "repository":{"repoId":"repo_a"},
        "repositoryPolicy":{"repoId":"repo_a","mode":"request"}
    });
    assert!(!repository_access_allows_effects(&request, "repo_a"));
    assert!(!repository_access_allows_effects(&full, "repo_b"));
}

#[test]
fn managed_credential_metadata_never_contains_secret_material() {
    let row = json!({
        "credentialRef":"cred_fixture",
        "label":"Fixture",
        "endpoint":"https://api.example.com/v1",
        "createdAtMs":1,
        "updatedAtMs":2
    });
    let metadata = managed_credential_metadata(&row, true);
    assert_eq!(
        metadata.get("credentialRef").and_then(Value::as_str),
        Some("cred_fixture")
    );
    assert_eq!(
        metadata.get("hasSecret").and_then(Value::as_bool),
        Some(true)
    );
    assert_eq!(
        metadata
            .get("credentialMaterialReturned")
            .and_then(Value::as_bool),
        Some(false)
    );
    let serialized = metadata.to_string();
    assert!(!serialized.contains("apiKey"));
    assert!(!serialized.contains("secretValue"));
    assert!(!serialized.contains("tokenValue"));
}

#[test]
fn local_tool_catalog_has_no_work_context_tool() {
    let catalog = local_tool_catalog(false);
    let names = catalog
        .iter()
        .filter_map(|tool| tool.pointer("/function/name").and_then(Value::as_str))
        .collect::<Vec<_>>();
    assert!(!names.contains(&"read_work_context"));
}

#[test]
fn api_profile_schema_migrates_single_slot_and_supports_multiple_profiles() {
    let legacy = normalize_local_api_config(json!({
        "provider":"api",
        "endpoint":"https://api.example.com/v1",
        "model":"legacy-model",
        "apiProtocol":"openai"
    }))
    .unwrap();
    assert_eq!(legacy["schemaVersion"], LOCAL_API_CONFIG_SCHEMA_VERSION);
    assert_eq!(legacy["defaultProvider"], "api:legacy-api");
    assert_eq!(legacy["apiProfiles"][0]["id"], "legacy-api");
    assert_eq!(legacy["apiProfiles"][0]["model"], "legacy-model");

    let multi = normalize_local_api_config(json!({
        "schemaVersion":2,
        "defaultProvider":"api:primary",
        "apiProfiles":[
            {
                "id":"primary","label":"Primary","endpoint":"https://api-one.example.com/v1",
                "model":"model-a","apiProtocol":"openai"
            },
            {
                "id":"secondary","label":"Secondary","endpoint":"https://api-two.example.com/v1",
                "model":"model-b","apiProtocol":"responses"
            }
        ]
    }))
    .unwrap();
    assert_eq!(multi["apiProfiles"].as_array().unwrap().len(), 2);
    assert_eq!(
        api_profile_from_config(&multi, "api:primary").unwrap()["model"],
        "model-a"
    );
    assert_eq!(
        api_profile_from_config(&multi, "api:secondary").unwrap()["apiProtocol"],
        "responses"
    );
    assert!(api_profile_from_config(&multi, "api:missing").is_err());
}

#[test]
fn legacy_codex_default_migrates_to_native_api_provider() {
    assert_eq!(default_local_api_config()["defaultProvider"], "api");
    let migrated = normalize_local_api_config(json!({
        "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
        "defaultProvider": "codex",
        "apiProfiles": []
    }))
    .unwrap();
    assert_eq!(migrated["defaultProvider"], "api");
}

#[test]
fn codex_chatgpt_provider_is_preserved_without_api_profiles() {
    let normalized = normalize_local_api_config(json!({
        "schemaVersion": LOCAL_API_CONFIG_SCHEMA_VERSION,
        "defaultProvider": "codex_chatgpt",
        "apiProfiles": []
    }))
    .unwrap();
    assert_eq!(normalized["defaultProvider"], "codex_chatgpt");
}

#[test]
fn deleting_managed_credential_clears_all_profile_references_and_default_provider() {
    let mut config = json!({
        "defaultProvider": "api:primary",
        "apiProfiles": [
            { "id": "primary", "credentialRef": "cred_fixture" },
            { "id": "shared", "credentialRef": "cred_fixture" },
            { "id": "openai", "credentialRef": "cred_other" }
        ]
    });
    assert!(clear_managed_credential_references(
        &mut config,
        "cred_fixture"
    ));
    assert_eq!(config["defaultProvider"], "api");
    let profiles = config["apiProfiles"].as_array().unwrap();
    assert!(profiles[..2]
        .iter()
        .all(|row| row["credentialRef"].is_null()));
    assert_eq!(profiles[2]["credentialRef"], "cred_other");
    assert!(!clear_managed_credential_references(
        &mut config,
        "cred_fixture"
    ));
}

#[test]
fn api_endpoint_readiness_requires_key_only_for_remote_endpoints() {
    assert!(local_api_endpoint_ready("http://127.0.0.1:11434/v1", false, false));
    assert!(local_api_endpoint_ready("http://[::1]:11434/v1", false, false));
    assert!(local_api_endpoint_ready("https://api.example.com/v1", true, false));
    assert!(!local_api_endpoint_ready(
        "https://api.example.com/v1",
        false,
        false
    ));
    assert!(!local_api_endpoint_ready("http://api.example.com/v1", true, false));
    assert!(local_api_endpoint_ready("http://192.168.1.10:11434/v1", false, false));
    assert!(local_api_endpoint_ready("https://api.example.com/v1", false, true));
}

#[test]
fn restrict_api_endpoints_to_https_or_loopback_http() {
    assert_eq!(
        validated_local_api_endpoint("https://api.example.com/v1").unwrap(),
        "https://api.example.com/v1"
    );
    assert_eq!(
        validated_local_api_endpoint("http://127.0.0.1:11434/v1").unwrap(),
        "http://127.0.0.1:11434/v1"
    );
    assert!(validated_local_api_endpoint("http://api.example.com/v1").is_err());
    assert!(validated_local_api_endpoint("https://alice:secret@api.example.com/v1").is_err());
    assert!(validated_local_api_endpoint("https://api.example.com/v1?key=secret").is_err());
    assert!(validated_local_api_endpoint("https://api.example.com/v1#token").is_err());
}

#[test]
fn derives_complete_recovery_mutation_identity_from_status() {
    let status = json!({
        "identity": {
            "host": "machine.test",
            "platform": "darwin",
            "controllerHome": "/tmp/forge-recovery-test/controller",
            "recovery": { "releaseRevision": "recovery-revision" },
            "targetRuntime": { "id": "launchd:forge-runtime:release" }
        }
    });
    let arguments =
        recovery_mutation_arguments(&status, "test-recovery").expect("identity should derive");
    assert_eq!(
        arguments.get("expected_host").and_then(Value::as_str),
        Some("machine.test")
    );
    assert_eq!(
        arguments.get("expected_platform").and_then(Value::as_str),
        Some("darwin")
    );
    assert_eq!(
        arguments
            .get("expected_controller_home")
            .and_then(Value::as_str),
        Some("/tmp/forge-recovery-test/controller")
    );
    assert_eq!(
        arguments
            .get("expected_recovery_release")
            .and_then(Value::as_str),
        Some("recovery-revision")
    );
    assert_eq!(
        arguments
            .get("expected_target_runtime")
            .and_then(Value::as_str),
        Some("launchd:forge-runtime:release")
    );
    assert!(arguments
        .get("request_id")
        .and_then(Value::as_str)
        .is_some());
}

#[test]
fn restart_runtime_requires_and_transmits_the_exact_active_authority_fence() {
    let status = json!({
        "running": true,
        "ready": true,
        "snapshot": { "runtimeInstanceId": "runtime-current-12345678" },
        "identity": {
            "host": "machine.test",
            "platform": "darwin",
            "controllerHome": "controller-test-home",
            "recovery": { "releaseRevision": "revision-recovery" },
            "targetRuntime": {
                "id": "launchd:runtime:release-current",
                "activeReleaseId": "release-current",
                "authorityRevision": 990
            }
        }
    });
    let restart = recovery_mutation_arguments(&status, "restart-runtime").expect("fenced restart");
    assert_eq!(restart["expected_active_release_id"], "release-current");
    assert_eq!(restart["expected_authority_revision"], 990);
    assert_eq!(restart["force_healthy_restart"], true);
    assert_eq!(
        restart["expected_runtime_instance_id"],
        "runtime-current-12345678"
    );
    let mut stopped_status = status.clone();
    stopped_status["running"] = json!(false);
    stopped_status["ready"] = json!(false);
    let start = recovery_mutation_arguments(&stopped_status, "restart-runtime")
        .expect("start from stopped state");
    assert!(start.get("force_healthy_restart").is_none());
    assert!(start.get("expected_runtime_instance_id").is_none());
    let recovery =
        recovery_mutation_arguments(&status, "recover-runtime").expect("recovery keeps old schema");
    assert!(recovery.get("force_healthy_restart").is_none());
    assert!(recovery.get("expected_authority_revision").is_none());
    let missing = json!({
        "identity": {
            "host": "machine.test",
            "platform": "darwin",
            "controllerHome": "controller-test-home",
            "recovery": { "releaseRevision": "revision-recovery" },
            "targetRuntime": { "id": "launchd:runtime:release-current" }
        }
    });
    assert_eq!(
        recovery_mutation_arguments(&missing, "restart-runtime").unwrap_err(),
        "FORGE_DESKTOP_RECOVERY_ACTIVE_RELEASE_UNAVAILABLE"
    );
}

#[test]
fn validate_provided_credential_secret_trims_and_rejects_invalid() {
    assert_eq!(
        validate_provided_credential_secret("  sk-test-12345  ").unwrap(),
        "sk-test-12345"
    );
    assert!(validate_provided_credential_secret("   ").is_err());
    assert!(validate_provided_credential_secret("sk-bad\nkey").is_err());
    assert!(validate_provided_credential_secret(&"a".repeat(8193)).is_err());
}


#[test]
fn steer_queue_enqueues_validates_and_drains_in_order() {
    let queue = new_local_api_steer_queue();
    assert!(enqueue_steer_message(&queue, "   ").is_err());
    assert_eq!(enqueue_steer_message(&queue, "  Switch to read-only check  ").unwrap(), 1);
    assert_eq!(enqueue_steer_message(&queue, "Focus on auth.rs").unwrap(), 2);
    let drained = drain_steer_messages(&queue);
    assert_eq!(drained, vec!["Switch to read-only check", "Focus on auth.rs"]);
    assert!(drain_steer_messages(&queue).is_empty());
}

#[test]
fn fold_older_tool_results_preserves_latest_round_and_folds_old_large_outputs() {
    let big_old = serde_json::json!({
        "ok": true,
        "result": {
            "status": "succeeded",
            "exitCode": 0,
            "path": "src/main.rs",
            "stdout": "x".repeat(2500)
        }
    }).to_string();
    let big_latest = serde_json::json!({
        "ok": true,
        "result": {
            "status": "succeeded",
            "stdout": "y".repeat(2500)
        }
    }).to_string();
    let mut history = vec![
        serde_json::json!({ "role": "user", "content": "Investigate" }),
        serde_json::json!({ "role": "assistant", "content": "Checking" }),
        serde_json::json!({ "role": "tool", "tool_call_id": "old-1", "content": big_old }),
        serde_json::json!({ "role": "assistant", "content": "Now checking latest" }),
        serde_json::json!({ "role": "tool", "tool_call_id": "new-1", "content": big_latest }),
    ];
    assert!(fold_older_tool_results(&mut history));
    let old_text = history[2]["content"].as_str().unwrap();
    assert!(old_text.starts_with("[folded older tool result:"));
    assert!(old_text.contains("ok=true"));
    assert!(old_text.contains("status=succeeded"));
    assert!(old_text.contains("exitCode=0"));
    assert!(old_text.contains("path=src/main.rs"));
    let latest_text = history[4]["content"].as_str().unwrap();
    assert!(!latest_text.starts_with("[folded older tool result:"));
    assert_eq!(latest_text, big_latest);
}
